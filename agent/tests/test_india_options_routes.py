"""TestClient coverage for `india_options_routes.py`
(`GET /options/india/underlyings`, `GET /options/research`, `GET /options/india/pop-overlay`)
— previously untested.

Domain: `2026-08-21-agent-api-route-coverage-audit`. Confirmed correctly mounted (via
`register_india_options_routes()`, called from `register_options_routes()` in
`options_routes.py`, itself mounted by `api_server.py`). Both routes wrap tools that make real
market-data/vendor calls (`list_india_underlyings`, `IndiaOptionsResearchTool`) — mocked at the
module-attribute level rather than exercised live. `pop-overlay` is module 4 of the
options-profitability-prediction-platform backlog item (see
.claude/backlog/items/2026-08-22-options-profitability-pop-engine.md) wiring real chain/
forecast data into `pop_engine.compute_chain_pop_overlay`.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

import api_server
import src.api.india_options_routes as india_options_routes


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    # A hermetic F&O registry. The eligibility check reads OpenAlgo's master contract, which
    # only a checkout with a loaded OpenAlgo DB has; without it every ticker is
    # `fno_registry_unpopulated` and the selector returns 400 before the logic under test.
    from trade_integrations.dataflows.options_research import market as market_mod

    monkeypatch.setattr(market_mod, "has_listed_options", lambda symbol: symbol in {"NIFTY", "BANKNIFTY"})
    monkeypatch.setattr(market_mod, "is_india_fno_underlying", lambda symbol: symbol in {"RELIANCE"})
    return TestClient(api_server.app, client=("127.0.0.1", 50000))


def test_underlyings_returns_tool_data(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        india_options_routes,
        "list_india_underlyings",
        lambda source: {"indexes": ["NIFTY", "BANKNIFTY"], "equities": ["RELIANCE"]},
    )
    response = client.get("/options/india/underlyings")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["data"]["indexes"] == ["NIFTY", "BANKNIFTY"]


@pytest.mark.parametrize("bad", [10**18, -(10**18), 2**63])
def test_chain_with_an_absurd_expiration_epoch_is_400_not_500(bad: int) -> None:
    import asyncio

    response = asyncio.run(india_options_routes.fetch_india_chain("NIFTY", bad, None))
    assert response.status_code == 400
    assert json.loads(response.body)["ok"] is False


def test_underlyings_passes_through_source_query_param(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen = {}

    def fake_list(source):
        seen["source"] = source
        return {"indexes": [], "equities": None}

    monkeypatch.setattr(india_options_routes, "list_india_underlyings", fake_list)
    response = client.get("/options/india/underlyings", params={"source": "live"})
    assert response.status_code == 200
    assert seen["source"] == "live"


def test_underlyings_tool_error_returns_502(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(source):
        raise RuntimeError("nselib is down")

    monkeypatch.setattr(india_options_routes, "list_india_underlyings", boom)
    response = client.get("/options/india/underlyings")
    assert response.status_code == 502
    assert response.json() == {"ok": False, "error": "underlyings lookup failed"}


def test_research_requires_ticker(client: TestClient) -> None:
    response = client.get("/options/research")
    assert response.status_code == 400
    assert "ticker" in response.json()["error"]


def test_research_rejects_blank_ticker(client: TestClient) -> None:
    response = client.get("/options/research", params={"ticker": "   "})
    assert response.status_code == 400


class _FakeResearchTool:
    def execute(self, **kwargs):
        return json.dumps({"ok": True, "ticker": kwargs["ticker"], "strategies": []})


def test_research_success_returns_tool_envelope(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(india_options_routes, "IndiaOptionsResearchTool", _FakeResearchTool)
    response = client.get("/options/research", params={"ticker": "NIFTY"})
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["ticker"] == "NIFTY"


class _FakeFailingResearchTool:
    def execute(self, **kwargs):
        return json.dumps({"ok": False, "error": "no strategies found"})


def test_research_tool_reported_failure_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(india_options_routes, "IndiaOptionsResearchTool", _FakeFailingResearchTool)
    response = client.get("/options/research", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert response.json()["ok"] is False


class _FakeRaisingResearchTool:
    def execute(self, **kwargs):
        raise RuntimeError("yfinance timed out")


def test_research_tool_exception_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(india_options_routes, "IndiaOptionsResearchTool", _FakeRaisingResearchTool)
    response = client.get("/options/research", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert response.json() == {"ok": False, "error": "options research request failed"}


# --- GET /options/india/pop-overlay -----------------------------------------------------


def _future_expiry_epoch(days_ahead: int = 14) -> int:
    dt = datetime.now(timezone.utc) + timedelta(days=days_ahead)
    return int(dt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())


class _FakeChainTool:
    """Stand-in for IndiaOptionsChainTool.execute — returns a fixed envelope."""

    envelope: dict = {}

    def execute(self, **kwargs):
        return json.dumps(self.envelope)


def _chain_envelope(*, expiration: int | None, underlying_ltp: float | None = 24000.0) -> dict:
    return {
        "ok": True,
        "market": "india_equity",
        "source": "stock_simulator",
        "data": {
            "ticker": "NIFTY",
            "expiration": expiration,
            "expirations": [expiration] if expiration else [],
            "underlying_ltp": underlying_ltp,
            "lot_size": 75,
            "as_of": "2026-10-27T09:30:00+00:00",
            "calls_count": 1,
            "puts_count": 1,
            "calls": [{"strike": 24000.0, "last_price": 150.0, "implied_volatility": 0.15}],
            "puts": [{"strike": 24000.0, "last_price": 140.0, "implied_volatility": 0.16}],
        },
    }


def test_pop_overlay_requires_ticker(client: TestClient) -> None:
    response = client.get("/options/india/pop-overlay")
    assert response.status_code == 422  # FastAPI's own required-query-param rejection


def test_pop_overlay_blank_ticker_returns_400(client: TestClient) -> None:
    response = client.get("/options/india/pop-overlay", params={"ticker": "   "})
    assert response.status_code == 400


def test_pop_overlay_chain_fetch_error_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _Boom:
        def execute(self, **kwargs):
            return json.dumps({"ok": False, "error": "no chain data"})

    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", _Boom)
    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert response.json()["ok"] is False


def test_pop_overlay_missing_expiration_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=None)
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)
    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert "expiry" in response.json()["error"]


def test_pop_overlay_missing_spot_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(), underlying_ltp=None)
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)
    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert "spot" in response.json()["error"]


def test_pop_overlay_expiry_in_past_returns_400(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=-5))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)
    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 400
    assert "future" in response.json()["error"]


def test_pop_overlay_forecast_unavailable_returns_502(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch())
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    def _boom(ticker, horizon_days):
        raise RuntimeError("module 3's quantile_fusion forecast is unavailable right now")

    monkeypatch.setattr(india_options_routes, "_quantile_forecast_for_pop", _boom)
    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 502
    assert response.json()["ok"] is False


def test_pop_overlay_success_returns_scored_overlay(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    seen_forecast_args = {}

    def _fake_forecast_fn(ticker, horizon_days):
        seen_forecast_args["ticker"] = ticker
        seen_forecast_args["horizon_days"] = horizon_days
        return fake_forecast

    monkeypatch.setattr(india_options_routes, "_quantile_forecast_for_pop", _fake_forecast_fn)

    seen_overlay_kwargs = {}

    def _fake_overlay(**kwargs):
        seen_overlay_kwargs.update(kwargs)
        return [
            {"strike": 24000.0, "option_type": "CE", "pop": {"probability_of_profit": 0.5}},
            {"strike": 24000.0, "option_type": "PE", "pop": {"probability_of_profit": 0.4}},
        ]

    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", _fake_overlay)

    seen_event_window_args = {}

    def _fake_event_window(ticker, expiry_days):
        seen_event_window_args["ticker"] = ticker
        seen_event_window_args["expiry_days"] = expiry_days
        return [{"symbol": "RELIANCE", "event_type": "earnings", "days_from_now": 3}]

    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", _fake_event_window)

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "horizon_days": 7, "n_paths": 1000},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["ticker"] == "NIFTY"
    assert body["distribution_type"] == "physical"
    assert body["events_checked"] is True
    assert body["apply_liquidity_discount"] is False
    assert body["horizon_days"] == 7
    assert body["underlying_ltp"] == 24000.0
    assert body["as_of"] == "2026-10-27T09:30:00+00:00"  # passed through from the chain envelope
    assert len(body["overlay"]) == 2
    assert body["forecast_quantiles"] == {"p10": -2.0, "p50": 0.0, "p90": 2.0}
    assert body["event_risks"] == [{"symbol": "RELIANCE", "event_type": "earnings", "days_from_now": 3}]

    assert seen_forecast_args == {"ticker": "NIFTY", "horizon_days": 7}
    assert seen_overlay_kwargs["spot"] == 24000.0
    assert seen_overlay_kwargs["n_paths"] == 1000
    assert seen_overlay_kwargs["expiry_days"] > 0
    assert seen_overlay_kwargs["apply_liquidity_discount"] is False
    assert len(seen_overlay_kwargs["calls"]) == 1
    assert len(seen_overlay_kwargs["puts"]) == 1
    assert seen_event_window_args["ticker"] == "NIFTY"
    assert seen_event_window_args["expiry_days"] == seen_overlay_kwargs["expiry_days"]


def test_pop_overlay_passes_through_apply_liquidity_discount(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    seen_overlay_kwargs = {}

    def _fake_overlay(**kwargs):
        seen_overlay_kwargs.update(kwargs)
        return []

    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", _fake_overlay)
    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", lambda ticker, expiry_days: [])

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "source": "indmoney", "apply_liquidity_discount": True},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["apply_liquidity_discount"] is True
    assert seen_overlay_kwargs["apply_liquidity_discount"] is True


def test_pop_overlay_term_structure_not_armed_returns_400(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    import trade_integrations.dataflows.stock_history_bridge as bridge_mod

    monkeypatch.setattr(
        bridge_mod,
        "get_replay_multi_expiry_chains",
        lambda **kwargs: ([], "simulator not configured for replay"),
    )

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "use_iv_term_structure": True},
    )
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert "not configured for replay" in body["error"]


def test_pop_overlay_term_structure_no_points_returns_400(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    import trade_integrations.dataflows.stock_history_bridge as bridge_mod
    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    monkeypatch.setattr(
        bridge_mod, "get_replay_multi_expiry_chains", lambda **kwargs: ([{"expiry_date": "x"}], None)
    )
    monkeypatch.setattr(pop_engine_mod, "term_structure_from_chains", lambda batch, **kwargs: [])

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "use_iv_term_structure": True},
    )
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert "no usable" in body["error"].lower()


def test_pop_overlay_term_structure_success_passes_through(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    import trade_integrations.dataflows.stock_history_bridge as bridge_mod
    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    seen_batch_kwargs = {}

    def _fake_batch(**kwargs):
        seen_batch_kwargs.update(kwargs)
        return ([{"expiry_date": "2026-09-25"}], None)

    monkeypatch.setattr(bridge_mod, "get_replay_multi_expiry_chains", _fake_batch)
    monkeypatch.setattr(
        pop_engine_mod, "term_structure_from_chains", lambda batch, **kwargs: [(7.0, 0.15), (30.0, 0.18)]
    )

    seen_overlay_kwargs = {}

    def _fake_overlay(**kwargs):
        seen_overlay_kwargs.update(kwargs)
        return []

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", _fake_overlay)
    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", lambda ticker, expiry_days: [])

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "use_iv_term_structure": True},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["use_iv_term_structure"] is True
    assert body["iv_term_structure_points"] == [
        {"days_to_expiry": 7.0, "atm_iv": 0.15},
        {"days_to_expiry": 30.0, "atm_iv": 0.18},
    ]
    assert seen_overlay_kwargs["iv_term_structure"] == [(7.0, 0.15), (30.0, 0.18)]
    assert seen_batch_kwargs["underlying"] == "NIFTY"


def test_pop_overlay_passes_through_iv_decay_params(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    seen_overlay_kwargs = {}

    def _fake_overlay(**kwargs):
        seen_overlay_kwargs.update(kwargs)
        return []

    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", _fake_overlay)
    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", lambda ticker, expiry_days: [])

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "iv_decay_half_life_days": 5.0, "iv_decay_floor_fraction": 0.6},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["iv_decay_half_life_days"] == 5.0
    assert body["iv_decay_floor_fraction"] == 0.6
    assert seen_overlay_kwargs["iv_decay_half_life_days"] == 5.0
    assert seen_overlay_kwargs["iv_decay_floor_fraction"] == 0.6


def test_pop_overlay_decay_and_term_structure_together_returns_400(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "iv_decay_half_life_days": 5.0, "use_iv_term_structure": True},
    )
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert "mutually exclusive" in body["error"]


def test_term_structure_entry_from_normalized_chain_merges_by_strike() -> None:
    entry = india_options_routes._term_structure_entry_from_normalized_chain(
        {
            "calls": [{"strike": 24000.0, "implied_volatility": 0.15}, {"strike": 24100.0, "implied_volatility": None}],
            "puts": [{"strike": 24000.0, "implied_volatility": 0.16}],
        },
        expiry_date="2026-09-25",
    )
    assert entry["expiry_date"] == "2026-09-25"
    # strike 24100 has implied_volatility=None on its only leg (the call) and no put leg at
    # all — skipped entirely rather than emitting a useless strike-only row with no IV.
    assert entry["chain"] == [{"strike": 24000.0, "ce_iv": 0.15, "pe_iv": 0.16}]


def test_term_structure_entry_from_normalized_chain_empty_input() -> None:
    entry = india_options_routes._term_structure_entry_from_normalized_chain(
        {}, expiry_date="2026-09-25"
    )
    assert entry == {"expiry_date": "2026-09-25", "chain": []}


async def _run_fetch_live_multi_expiry_batch(**kwargs):
    return await india_options_routes._fetch_live_multi_expiry_batch(**kwargs)


def test_fetch_live_multi_expiry_batch_no_expirations_returns_reason() -> None:
    import asyncio

    batch, reason = asyncio.run(
        _run_fetch_live_multi_expiry_batch(ticker="NIFTY", source="indmoney", expirations=[])
    )
    assert batch == []
    assert reason is not None
    assert "no expiries" in reason


def test_fetch_live_multi_expiry_batch_one_failure_does_not_drop_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    calls = []

    async def _fake_fetch(ticker, expiry_date, source):
        calls.append(expiry_date)
        if expiry_date == "2026-09-25":
            raise RuntimeError("vendor timeout")
        return {
            "data": {
                "calls": [{"strike": 24000.0, "implied_volatility": 0.2}],
                "puts": [{"strike": 24000.0, "implied_volatility": 0.21}],
            }
        }

    monkeypatch.setattr(india_options_routes, "_fetch_india_chain_envelope", _fake_fetch)

    expirations = [
        int(datetime(2026, 9, 25, tzinfo=timezone.utc).timestamp()),
        int(datetime(2026, 10, 30, tzinfo=timezone.utc).timestamp()),
    ]
    batch, reason = asyncio.run(
        _run_fetch_live_multi_expiry_batch(ticker="NIFTY", source="indmoney", expirations=expirations)
    )
    assert reason is None
    assert len(batch) == 2
    assert batch[0]["expiry_date"] == "2026-09-25"
    assert batch[0]["chain"] is None
    assert batch[0]["error"] == "vendor timeout"
    assert batch[1]["expiry_date"] == "2026-10-30"
    assert batch[1]["chain"]["chain"] == [{"strike": 24000.0, "ce_iv": 0.2, "pe_iv": 0.21}]
    assert calls == ["2026-09-25", "2026-10-30"]


def test_pop_overlay_term_structure_live_source_uses_live_batch_not_replay(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=_future_expiry_epoch(days_ahead=14))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    import trade_integrations.dataflows.stock_history_bridge as bridge_mod
    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    def _replay_should_not_be_called(**kwargs):
        raise AssertionError("replay batch fetch must not be used for a live vendor source")

    monkeypatch.setattr(bridge_mod, "get_replay_multi_expiry_chains", _replay_should_not_be_called)

    seen_live_batch_kwargs = {}

    async def _fake_live_batch(**kwargs):
        seen_live_batch_kwargs.update(kwargs)
        return ([{"expiry_date": "x", "chain": {"expiry_date": "x", "chain": []}, "error": None}], None)

    monkeypatch.setattr(india_options_routes, "_fetch_live_multi_expiry_batch", _fake_live_batch)
    monkeypatch.setattr(
        pop_engine_mod, "term_structure_from_chains", lambda batch, **kwargs: [(7.0, 0.2)]
    )

    seen_overlay_kwargs = {}

    def _fake_overlay(**kwargs):
        seen_overlay_kwargs.update(kwargs)
        return []

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", _fake_overlay)
    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", lambda ticker, expiry_days: [])

    response = client.get(
        "/options/india/pop-overlay",
        params={"ticker": "NIFTY", "source": "indmoney", "use_iv_term_structure": True},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["use_iv_term_structure"] is True
    assert seen_overlay_kwargs["iv_term_structure"] == [(7.0, 0.2)]
    assert seen_live_batch_kwargs["ticker"] == "NIFTY"
    assert seen_live_batch_kwargs["source"] == "indmoney"


# --- GET /options/india/selector --------------------------------------------------------


def _fake_stage_result(*, expiry_date: str | None, underlying_ltp: float | None = 24000.0):
    from datetime import datetime as _dt
    from datetime import timezone as _tz

    from trade_integrations.dataflows.company_research.models import StageResult

    if expiry_date is None:
        return StageResult(
            stage="chain", status="error", vendor="stock_simulator",
            fetched_at=_dt.now(_tz.utc), errors=["no live option chain for NIFTY"],
        )
    return StageResult(
        stage="chain",
        status="ok",
        vendor="stock_simulator",
        fetched_at=_dt(2026, 10, 27, 9, 30, tzinfo=_tz.utc),
        data={
            "underlying": "NIFTY",
            "underlying_ltp": underlying_ltp,
            "expiry_date": expiry_date,
            "atm_strike": 24000.0,
            "chain": [{"strike": 24000.0, "ce": {"ltp": 150.0, "iv": 15.0}, "pe": {"ltp": 140.0, "iv": 15.0}}],
            "source": "indmoney",
        },
    )


def _future_expiry_date_str(days_ahead: int = 14) -> str:
    from datetime import datetime as _dt
    from datetime import timedelta as _td
    from datetime import timezone as _tz

    return (_dt.now(_tz.utc) + _td(days=days_ahead)).date().isoformat()


def _patch_chain_stage(monkeypatch, result):
    import trade_integrations.dataflows.options_research.sources.chain_openalgo as chain_mod

    monkeypatch.setattr(chain_mod, "fetch_chain_stage", lambda instrument, **kw: result)


def test_selector_requires_ticker(client: TestClient) -> None:
    response = client.get("/options/india/selector", params={"target_profit": 500})
    assert response.status_code == 422  # FastAPI's own required-query-param rejection


def test_selector_requires_target_profit(client: TestClient) -> None:
    response = client.get("/options/india/selector", params={"ticker": "NIFTY"})
    assert response.status_code == 422


def test_selector_blank_ticker_returns_400(client: TestClient) -> None:
    response = client.get(
        "/options/india/selector", params={"ticker": "   ", "target_profit": 500}
    )
    assert response.status_code == 400


def test_selector_ineligible_ticker_returns_400(client: TestClient) -> None:
    response = client.get(
        "/options/india/selector", params={"ticker": "AAPL", "target_profit": 500}
    )
    assert response.status_code == 400
    assert response.json()["ok"] is False


def test_selector_chain_fetch_error_returns_502(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain_stage(monkeypatch, _fake_stage_result(expiry_date=None))
    response = client.get(
        "/options/india/selector", params={"ticker": "NIFTY", "target_profit": 500}
    )
    assert response.status_code == 502
    assert response.json()["ok"] is False


def test_selector_missing_spot_returns_502(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain_stage(
        monkeypatch,
        _fake_stage_result(expiry_date=_future_expiry_date_str(), underlying_ltp=None),
    )
    response = client.get(
        "/options/india/selector", params={"ticker": "NIFTY", "target_profit": 500}
    )
    assert response.status_code == 502
    assert "spot" in response.json()["error"]


def test_selector_expiry_in_past_returns_400(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain_stage(monkeypatch, _fake_stage_result(expiry_date=_future_expiry_date_str(days_ahead=-5)))
    response = client.get(
        "/options/india/selector", params={"ticker": "NIFTY", "target_profit": 500}
    )
    assert response.status_code == 400
    assert "future" in response.json()["error"]


def test_selector_no_candidates_returns_502(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_chain_stage(monkeypatch, _fake_stage_result(expiry_date=_future_expiry_date_str()))

    import trade_integrations.dataflows.options_research.candidate_generator as cg_mod

    monkeypatch.setattr(cg_mod, "generate_candidates", lambda instrument, chain_snapshot: [])
    response = client.get(
        "/options/india/selector", params={"ticker": "NIFTY", "target_profit": 500}
    )
    assert response.status_code == 502
    assert "candidates" in response.json()["error"]


def test_selector_success_returns_ranked_candidates(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_chain_stage(monkeypatch, _fake_stage_result(expiry_date=_future_expiry_date_str(days_ahead=14)))

    import trade_integrations.dataflows.options_research.candidate_generator as cg_mod

    fake_candidate = {
        "name": "long_call",
        "legs": [
            {
                "side": "BUY", "option_type": "CE", "strike": 24000.0, "price": 150.0,
                "quantity": 50, "iv": 15.0,
            }
        ],
        "rationale": "test",
    }
    monkeypatch.setattr(cg_mod, "generate_candidates", lambda instrument, chain_snapshot: [fake_candidate])

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    seen_select_kwargs = {}

    import trade_integrations.dataflows.options_research.options_selector as selector_mod
    from trade_integrations.dataflows.options_research.options_selector import SelectorCandidateResult

    def _fake_select_candidates(candidates, **kwargs):
        seen_select_kwargs.update(kwargs)
        return [
            SelectorCandidateResult(
                name="long_call", legs=fake_candidate["legs"], max_profit=1000.0, max_loss=-7500.0,
                probability_of_profit=0.4, expected_pnl=100.0, entry_iv=0.15,
                risk_reward_ratio=15.0, pop_per_risk=0.00005, meets_target=True,
            )
        ]

    monkeypatch.setattr(selector_mod, "select_candidates", _fake_select_candidates)

    from trade_integrations.dataflows.index_research.horizon import resolve_horizon
    from trade_integrations.dataflows.index_research.models import ConstituentSignal
    from trade_integrations.dataflows.index_research.prediction_algorithms.types import TrackContext

    fake_ctx = TrackContext(
        ticker="NIFTY",
        spot=24000.0,
        horizon=resolve_horizon(7),
        macro_factors={"india_vix": 14.0},
        signals=[ConstituentSignal(symbol="RELIANCE", weight=0.1)],
    )
    monkeypatch.setattr(
        "trade_integrations.dataflows.index_research.prediction_algorithms.context_builder.context_from_hub",
        lambda ticker, horizon_days=None: fake_ctx,
    )

    response = client.get(
        "/options/india/selector",
        params={"ticker": "NIFTY", "target_profit": 500, "horizon_days": 7, "n_paths": 1000, "rank_by": "pop_per_risk"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["ticker"] == "NIFTY"
    assert body["chain_source"] == "indmoney"
    assert body["target_profit"] == 500
    assert body["rank_by"] == "pop_per_risk"
    assert body["as_of"] == "2026-10-27T09:30:00+00:00"  # the chain's own read time, not "now"
    assert body["distribution_type"] == "physical"
    assert len(body["candidates"]) == 1
    assert body["candidates"][0]["name"] == "long_call"
    assert body["candidates"][0]["meets_target"] is True

    assert seen_select_kwargs["spot"] == 24000.0
    assert seen_select_kwargs["target_profit"] == 500
    assert seen_select_kwargs["n_paths"] == 1000
    assert seen_select_kwargs["rank_by"] == "pop_per_risk"
    assert seen_select_kwargs["expiry_days"] > 0
    # event-window wiring: signals/macro_factors now reach select_candidates instead of
    # always being None (previously the route never passed them at all).
    assert seen_select_kwargs["signals"] == fake_ctx.signals
    assert seen_select_kwargs["macro_factors"] == fake_ctx.macro_factors


def test_selector_degrades_gracefully_without_hub_context(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No cached hub doc for the ticker -> signals/macro_factors stay None, matching
    select_candidates' own no-event-risks default, not a request failure."""
    _patch_chain_stage(monkeypatch, _fake_stage_result(expiry_date=_future_expiry_date_str(days_ahead=14)))

    import trade_integrations.dataflows.options_research.candidate_generator as cg_mod

    fake_candidate = {
        "name": "long_call",
        "legs": [
            {
                "side": "BUY", "option_type": "CE", "strike": 24000.0, "price": 150.0,
                "quantity": 50, "iv": 15.0,
            }
        ],
        "rationale": "test",
    }
    monkeypatch.setattr(cg_mod, "generate_candidates", lambda instrument, chain_snapshot: [fake_candidate])

    from trade_integrations.dataflows.options_research.pop_engine import QuantileForecast

    fake_forecast = QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(
        india_options_routes, "_quantile_forecast_for_pop", lambda ticker, horizon_days: fake_forecast
    )

    seen_select_kwargs = {}

    import trade_integrations.dataflows.options_research.options_selector as selector_mod
    from trade_integrations.dataflows.options_research.options_selector import SelectorCandidateResult

    def _fake_select_candidates(candidates, **kwargs):
        seen_select_kwargs.update(kwargs)
        return [
            SelectorCandidateResult(
                name="long_call", legs=fake_candidate["legs"], max_profit=1000.0, max_loss=-7500.0,
                probability_of_profit=0.4, expected_pnl=100.0, entry_iv=0.15,
                risk_reward_ratio=15.0, pop_per_risk=0.00005, meets_target=True,
            )
        ]

    monkeypatch.setattr(selector_mod, "select_candidates", _fake_select_candidates)
    monkeypatch.setattr(
        "trade_integrations.dataflows.index_research.prediction_algorithms.context_builder.context_from_hub",
        lambda ticker, horizon_days=None: None,
    )

    response = client.get(
        "/options/india/selector",
        params={"ticker": "NIFTY", "target_profit": 500, "horizon_days": 7},
    )
    assert response.status_code == 200
    assert seen_select_kwargs["signals"] is None
    assert seen_select_kwargs["macro_factors"] is None


def test_selector_invalid_rank_by_returns_422(client: TestClient) -> None:
    response = client.get(
        "/options/india/selector",
        params={"ticker": "NIFTY", "target_profit": 500, "rank_by": "not_a_real_mode"},
    )
    assert response.status_code == 422


# --- POST /options/india/selector/prepare-widget ---
# 2026-08-25-selector-driven-manual-orders-invisible-to-outcome-ledger: builds a widget
# directly from a selector candidate's own legs (not a ticker+name lookup against a
# different pipeline's ranked_strategies) so the frontend can hand its widget_id to the
# existing POST /trade/execute-basket for real outcome_ledger visibility.

_SELECTOR_CANDIDATE = {
    "name": "long_call",
    "legs": [
        {
            "side": "BUY",
            "option_type": "CE",
            "strike": 24000.0,
            "price": 120.0,
            "symbol": "NIFTY31JUL25C24000",
            "lot_size": 25,
            "lots": 1,
            "quantity": 25,
        }
    ],
    "max_profit": 5000.0,
    "max_loss": -3000.0,
    "probability_of_profit": 0.45,
    "expected_pnl": 200.0,
    "entry_iv": 0.15,
    "risk_reward_ratio": 1.6,
    "pop_per_risk": 0.00015,
    "meets_target": True,
    "event_risks": [],
    "rationale": None,
}


def test_prepare_widget_builds_orders_from_the_exact_candidate_legs(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    import trade_integrations.trade_widgets.store as widget_store

    monkeypatch.setattr(widget_store, "trade_widget_dir", lambda: tmp_path)

    response = client.post(
        "/options/india/selector/prepare-widget",
        json={"ticker": "nifty", "candidate": _SELECTOR_CANDIDATE},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["widget_id"].startswith("tp_NIFTY_")
    assert body["orders"] == [
        {
            "symbol": "NIFTY31JUL25C24000",
            "exchange": "NFO",
            "action": "BUY",
            "quantity": "25",
            "pricetype": "MARKET",
            "product": "NRML",
        }
    ]

    loaded = widget_store.load_trade_widget(body["widget_id"])
    assert loaded is not None
    assert loaded["underlying"] == "NIFTY"
    assert loaded["recommended"]["legs"] == _SELECTOR_CANDIDATE["legs"]
    assert loaded["recommended"]["max_loss"] == -3000.0


def test_prepare_widget_rejects_missing_legs(client: TestClient) -> None:
    response = client.post(
        "/options/india/selector/prepare-widget",
        json={"ticker": "NIFTY", "candidate": {"name": "empty", "legs": []}},
    )
    assert response.status_code == 400


def test_chain_tool_envelope_carries_a_read_time() -> None:
    from src.tools.india_options_chain_tool import _success

    chain = {"underlying_ltp": 24000.0, "expiry_date": "2099-01-29", "chain": [], "strikes": []}
    data = json.loads(_success("NIFTY", "stock_simulator", chain, underlying="NIFTY"))["data"]
    assert datetime.fromisoformat(data["as_of"]).tzinfo is not None


@pytest.mark.parametrize(
    ("inferred_at", "reused"),
    [
        ("2026-10-27T09:00:00+00:00", True),
        ("2026-10-24T09:00:00+00:00", False),  # the tick stopped days ago
        ("2026-10-27T11:00:00+00:00", False),  # live snapshot seen from a replayed past
        (None, False),
    ],
)
def test_pop_forecast_reuses_only_a_current_snapshot(
    monkeypatch: pytest.MonkeyPatch, inferred_at: str | None, reused: bool
) -> None:
    from datetime import datetime, timezone

    from trade_integrations.autonomous_agents import replay_clock
    from trade_integrations.dataflows.index_research.prediction_algorithms import (
        context_builder,
        reinference_trigger,
    )

    snapshot = {"inferred_at": inferred_at, "horizon_days": 7, "forecast": {"quantiles": {"p50": 1.0}}}
    monkeypatch.setattr(reinference_trigger, "load_reinference_snapshot", lambda ticker: snapshot)
    monkeypatch.setattr(replay_clock, "current_utc", lambda *a, **k: datetime(2026, 10, 27, 10, 0, tzinfo=timezone.utc))
    monkeypatch.setattr(context_builder, "context_from_hub", lambda *a, **k: None)

    if reused:
        assert india_options_routes._quantile_forecast_for_pop("NIFTY", 7).quantiles == {"p50": 1.0}
    else:  # falls through to a fresh run, which has no hub context here
        with pytest.raises(RuntimeError, match="no cached forecast context"):
            india_options_routes._quantile_forecast_for_pop("NIFTY", 7)


def test_research_with_no_chain_is_an_error_with_its_reason_not_an_empty_ranking(monkeypatch):
    from types import SimpleNamespace

    from trade_integrations.dataflows.options_research import aggregator
    from src.tools.india_options_research_tool import IndiaOptionsResearchTool

    stage = SimpleNamespace(stage="chain", status="error", errors=["no chain for NIFTY"])
    doc = SimpleNamespace(ranked_strategies=[], chain_snapshot={}, stages=[stage])
    monkeypatch.setattr(aggregator, "run_options_research", lambda *a, **k: doc)
    assert json.loads(IndiaOptionsResearchTool().execute(ticker="NIFTY")) == {"ok": False, "error": "no chain for NIFTY"}


def test_pop_overlay_counts_days_to_expiry_from_the_replayed_day(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """During a replay "today" is the replayed day: the wall clock called every recorded expiry past."""
    monkeypatch.setattr(
        "trade_integrations.autonomous_agents.replay_clock.current_utc",
        lambda market="IN", **_: datetime(2024, 8, 21, 5, 0, tzinfo=timezone.utc),
    )
    tool = _FakeChainTool()
    tool.envelope = _chain_envelope(expiration=int(datetime(2024, 8, 29, tzinfo=timezone.utc).timestamp()))
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", lambda: tool)
    import trade_integrations.dataflows.options_research.pop_engine as pop_engine_mod

    forecast = pop_engine_mod.QuantileForecast(horizon_days=7, quantiles={"p10": -2.0, "p50": 0.0, "p90": 2.0})
    monkeypatch.setattr(india_options_routes, "_quantile_forecast_for_pop", lambda *_: forecast)

    monkeypatch.setattr(pop_engine_mod, "compute_chain_pop_overlay", lambda **_: [])
    monkeypatch.setattr(pop_engine_mod, "event_window_for_ticker", lambda *_: None)

    response = client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})

    assert response.status_code == 200, response.json()
    assert response.json()["expiry_days"] == 8


def test_pop_overlay_passes_the_chain_lot_size_so_charges_are_per_order(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    from trade_integrations.dataflows.options_research import pop_engine

    class _Chain(_FakeChainTool):
        envelope = _chain_envelope(expiration=_future_expiry_epoch())

    seen: dict = {}
    monkeypatch.setattr(india_options_routes, "IndiaOptionsChainTool", _Chain)
    monkeypatch.setattr(india_options_routes, "_quantile_forecast_for_pop",
                        lambda *a: SimpleNamespace(quantiles={}))
    monkeypatch.setattr(pop_engine, "event_window_for_ticker", lambda *a, **k: None)
    monkeypatch.setattr(pop_engine, "term_structure_from_chains", lambda *a, **k: None)
    monkeypatch.setattr(pop_engine, "compute_chain_pop_overlay", lambda **kw: seen.update(kw) or {})

    client.get("/options/india/pop-overlay", params={"ticker": "NIFTY"})

    assert seen.get("lot_size") == 75


def test_ineligible_reasons_are_worded_for_every_code():
    from trade_integrations.dataflows.options_research.market import INELIGIBLE_REASON_TEXT

    assert set(INELIGIBLE_REASON_TEXT) == {"fno_registry_unpopulated", "not_fno_eligible", "us_market"}
    assert not any("_" in text for text in INELIGIBLE_REASON_TEXT.values())
