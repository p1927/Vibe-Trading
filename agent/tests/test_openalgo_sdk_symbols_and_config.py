"""OpenAlgo connector: one symbol authority, and the config the caller passed is the one used.

* ``_resolve_india`` kept a hand copy of Trade's alias table as a silent ``except Exception``
  fallback; it lacked the registry's NSE renames (``TATAMOTORS -> TMPV``).
* ``get_historical_bars`` handed US symbols to ``_us_history``, which re-loaded the saved config
  instead of using the ``config`` argument (wrong host / key / profile).
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from src.trading.connectors.openalgo import sdk as oa


@pytest.fixture(autouse=True)
def _offline_market_detection(monkeypatch: pytest.MonkeyPatch) -> None:
    """``detect_market`` probes OpenAlgo's search for a plain ticker (30 s of retries when it is
    down). The suffix / index guards and the config plumbing are what is under test here."""
    from trade_integrations.dataflows.company_research import market

    monkeypatch.setattr(market, "detect_market", lambda raw: market.Market.US if raw == "AAPL" else market.Market.IN)


def test_resolver_is_the_registry() -> None:
    assert oa._resolve_india("NIFTY") == ("NIFTY", "NSE_INDEX")
    assert oa._resolve_india("^NSEI") == ("NIFTY", "NSE_INDEX")
    assert oa._resolve_india("RELIANCE.NS") == ("RELIANCE", "NSE")


def test_resolver_applies_the_registry_nse_renames() -> None:
    """The deleted fallback table did not know renames (TATAMOTORS -> TMPV)."""
    assert oa._resolve_india("TATAMOTORS") == ("TMPV", "NSE")


def test_resolver_failure_is_not_masked(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(_symbol):
        raise RuntimeError("registry down")

    monkeypatch.setattr("trade_integrations.openalgo.symbols.resolve_openalgo_symbol", broken)
    with pytest.raises(RuntimeError):
        oa._resolve_india("NIFTY")


@pytest.mark.parametrize(
    "symbol, expected",
    [("AAPL", True), ("RELIANCE", False), ("RELIANCE.NS", False), ("NIFTY", False), ("^NSEI", False), ("BANKNIFTY", False)],
)
def test_us_symbol_detection(symbol: str, expected: bool) -> None:
    assert oa._is_us_symbol(symbol) is expected


def test_unmappable_symbol_is_an_error_envelope_not_a_raise() -> None:
    cfg = _paper()
    assert oa.get_quote("^NOSUCHINDEX", config=cfg)["status"] == "error"
    assert oa.get_historical_bars("^NOSUCHINDEX", config=cfg)["status"] == "error"
    assert oa.place_order(cfg, symbol="^NOSUCHINDEX", side="buy", quantity=1)["status"] == "error"


def _paper():
    return oa.OpenAlgoConfig.from_mapping({"profile": "paper", "api_key": "k", "host_url": "http://127.0.0.1:5001"})


def test_us_history_uses_the_config_it_was_given(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list = []

    def post(cfg, endpoint, params=None):
        seen.append((cfg, endpoint, params["exchange"]))
        return {"data": [{"timestamp": 1767225600, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "volume": 10}]}

    monkeypatch.setattr(oa, "_post", post)
    monkeypatch.setattr(oa, "load_config", lambda: pytest.fail("must not re-load the saved config"))
    cfg = _paper()

    out = oa.get_historical_bars("AAPL", config=cfg, period="1d", limit=5)

    assert out["status"] == "ok" and len(out["bars"]) == 1
    assert seen == [(cfg, "history", "NASDAQ")]


@pytest.mark.parametrize("data", [None, {}, "oops", {"message": "x"}])
def test_unrecognised_book_reply_is_an_error_not_an_empty_book(monkeypatch: pytest.MonkeyPatch, data) -> None:
    """A positionbook/orderbook reply with no records list used to read as a flat, order-free account."""
    monkeypatch.setattr(oa, "_post", lambda *a, **k: {"status": "success", "data": data, "mode": "analyze"})
    with pytest.raises(oa.OpenAlgoAPIError):
        oa.get_positions(_paper())
    with pytest.raises(oa.OpenAlgoAPIError):
        oa.get_open_orders(_paper())


def test_recognised_book_replies_still_parse(monkeypatch: pytest.MonkeyPatch) -> None:
    books = {
        "positionbook": [{"symbol": "X", "exchange": "NSE", "quantity": 1}],
        "holdings": {"holdings": []},
        "orderbook": {"orders": []},
    }
    monkeypatch.setattr(oa, "_post", lambda cfg, endpoint, params=None: {"data": books[endpoint], "mode": "analyze"})
    positions = oa.get_positions(_paper())
    assert positions["profile"] == "paper" and positions["net_positions"][0]["symbol"] == "X"
    assert oa.get_open_orders(_paper())["open_orders"] == []


def test_a_profile_refuses_the_other_modes_book(monkeypatch: pytest.MonkeyPatch) -> None:
    """A paper profile never presents a live broker book, even with no analyzer pre-check."""
    monkeypatch.setattr(oa, "_post", lambda cfg, endpoint, params=None: {"data": {"availablecash": "1"}})
    result = oa.get_account_snapshot(_paper())
    assert result["status"] == "error" and "Analyze mode is OFF" in result["error"] and "funds" not in result
