"""NSE sectoral indices (Nifty Bank, Nifty IT, ...) are benchable Alpha Zoo universes.

Mirrors ``test_alpha_bench_universe_metadata.py``'s style: monkeypatch the
network-touching internals (constituent CSV fetch, per-symbol OHLCV fetch) and
assert on the panel shape / ``_meta`` disclosure, rather than hitting the network.
"""

from __future__ import annotations

import pandas as pd
import pytest

from src.factors.universes import nse_sectors
from src.factors.universes.registry import BENCH_UNIVERSES
from trade_integrations.dataflows.index_research import constituents as constituents_mod
from trade_integrations.dataflows.index_research.alpha_bridge import india_ohlcv as india_ohlcv_mod
from trade_integrations.dataflows.index_research.models import ConstituentRow


def _ohlcv_frame() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "date": ["2024-01-02", "2024-01-03"],
            "open": [100.0, 101.0],
            "high": [102.0, 103.0],
            "low": [99.0, 100.0],
            "close": [101.0, 102.0],
            "volume": [1000.0, 1100.0],
        }
    )


def test_all_sector_indices_registered_with_equity_in_market() -> None:
    """Every NSE sectoral index resolves in BENCH_UNIVERSES as equity_in."""
    for index_id in nse_sectors._NSE_SECTOR_INDICES:
        spec = BENCH_UNIVERSES[index_id]
        assert spec.metadata_tag == "equity_in"
        assert spec.key == index_id


@pytest.mark.parametrize("index_id", sorted(nse_sectors._NSE_SECTOR_INDICES))
def test_sector_panel_loader_returns_nonempty_panel(
    monkeypatch: pytest.MonkeyPatch, index_id: str
) -> None:
    """Each registered sector universe's panel_loader is callable and returns data."""
    monkeypatch.setattr(
        constituents_mod,
        "load_nse_sector_index_constituents",
        lambda _method_name: [
            ConstituentRow(symbol="FAKESYM1", name="FAKESYM1", weight=0.5, sector="", market="IN"),
            ConstituentRow(symbol="FAKESYM2", name="FAKESYM2", weight=0.5, sector="", market="IN"),
        ],
    )
    monkeypatch.setattr(
        india_ohlcv_mod,
        "load_symbol_ohlcv",
        lambda _symbol, **_kwargs: _ohlcv_frame(),
    )

    panel_loader = BENCH_UNIVERSES[index_id].load
    panel = panel_loader("2024-01-01", "2024-01-31")

    assert "close" in panel
    assert not panel["close"].empty
    assert set(panel["close"].columns) == {"FAKESYM1", "FAKESYM2"}
    assert panel["_meta"] == {
        "universe": index_id,
        "survivorship_bias": True,
        "constituent_source": "niftyindices_constituents",
        "constituent_count": 2,
    }


def test_sector_panel_raises_when_every_constituent_source_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The constituent chain answers [] when every vendor failed: the loader names that cause."""
    monkeypatch.setattr(constituents_mod, "load_nse_sector_index_constituents", lambda _method_name: [])

    with pytest.raises(RuntimeError, match="no constituents for niftybank_equity_list"):
        nse_sectors._load_nse_sector_panel("niftybank", "niftybank_equity_list", "2024-01-01", "2024-01-31")


def test_sector_panel_propagates_internal_constituent_error(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bug in the constituent load (here a TypeError) is not turned into an empty roster."""

    def broken(_method_name):
        raise TypeError("ConstituentRow.__init__() missing 1 required argument: 'market'")

    monkeypatch.setattr(constituents_mod, "load_nse_sector_index_constituents", broken)

    with pytest.raises(TypeError):
        nse_sectors._load_nse_sector_panel("niftybank", "niftybank_equity_list", "2024-01-01", "2024-01-31")


def test_sector_panel_drops_vendor_failed_symbol_but_propagates_bug(monkeypatch: pytest.MonkeyPatch) -> None:
    """A vendor error drops that one symbol (WARNING); a programming error propagates."""
    monkeypatch.setattr(
        constituents_mod,
        "load_nse_sector_index_constituents",
        lambda _method_name: [
            ConstituentRow(symbol="FAKESYM1", name="FAKESYM1", weight=0.5, sector="", market="IN"),
            ConstituentRow(symbol="FAKESYM2", name="FAKESYM2", weight=0.5, sector="", market="IN"),
        ],
    )

    def vendor_down(symbol, **_kwargs):
        if symbol == "FAKESYM2":
            raise RuntimeError("yfinance unreachable")
        return _ohlcv_frame()

    monkeypatch.setattr(india_ohlcv_mod, "load_symbol_ohlcv", vendor_down)
    panel = nse_sectors._load_nse_sector_panel("niftybank", "niftybank_equity_list", "2024-01-01", "2024-01-31")
    assert set(panel["close"].columns) == {"FAKESYM1"}

    def bug(_symbol, **_kwargs):
        raise AttributeError("'NoneType' object has no attribute 'empty'")

    monkeypatch.setattr(india_ohlcv_mod, "load_symbol_ohlcv", bug)
    with pytest.raises(AttributeError):
        nse_sectors._load_nse_sector_panel("niftybank", "niftybank_equity_list", "2024-01-01", "2024-01-31")


def _stub_nifty50(monkeypatch: pytest.MonkeyPatch, loader) -> None:
    from src.factors.universes import nifty50 as n50
    from trade_integrations.dataflows.index_research.alpha_bridge import panel as panel_mod

    monkeypatch.setattr(panel_mod, "_stored_rosters", lambda end: [])  # no dated membership: today's list
    monkeypatch.setattr(
        constituents_mod,
        "load_nifty50_constituents",
        lambda: [ConstituentRow(symbol=s, name=s, weight=0.5, sector="", market="IN") for s in ("AAA", "BBB", "CCC")],
    )
    monkeypatch.setattr(n50, "_load_nifty50_stock_simulator", lambda code, start, end: None)
    monkeypatch.setattr(india_ohlcv_mod, "load_symbol_ohlcv", loader)


def test_nifty50_panel_shares_the_sector_builder_and_drops_a_failed_vendor_symbol(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def loader(symbol, **_kw):
        if symbol == "BBB":
            raise RuntimeError("yfinance 429")
        return _ohlcv_frame()

    _stub_nifty50(monkeypatch, loader)
    with caplog.at_level("WARNING"):
        panel = BENCH_UNIVERSES["nifty50"].load("2024-01-01", "2024-01-31")
    assert set(panel["close"].columns) == {"AAA", "CCC"}
    assert panel["_meta"] == {
        "universe": "nifty50",
        "survivorship_bias": True,
        "constituent_source": "nifty50_constituents",
        "constituent_count": 2,
        "stock_simulator_hits": 0,
        "roster": "current",
        "pit_membership": False,
        "members_without_prices": ["BBB"],
    }
    assert any("BBB" in r.getMessage() and "dropped" in r.getMessage() for r in caplog.records)  # was debug-only


def test_nifty50_panel_raises_on_a_programming_error_not_a_thinner_universe(monkeypatch: pytest.MonkeyPatch) -> None:
    def loader(symbol, **_kw):
        raise TypeError("bug in the loader")

    _stub_nifty50(monkeypatch, loader)
    with pytest.raises(TypeError, match="bug in the loader"):
        BENCH_UNIVERSES["nifty50"].load("2024-01-01", "2024-01-31")


def test_nifty50_constituent_programming_error_is_not_masked_by_the_fallback_roster(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def broken():
        raise AttributeError("renamed field")

    monkeypatch.setattr(constituents_mod, "load_nifty50_constituents", broken)
    with pytest.raises(AttributeError, match="renamed field"):
        BENCH_UNIVERSES["nifty50"].load("2024-01-01", "2024-01-31")


def test_nifty50_fallback_is_the_declared_roster(monkeypatch: pytest.MonkeyPatch) -> None:
    from trade_integrations.factors.universes import NIFTY50_DECLARED_SYMBOLS

    seen: list[str] = []

    def loader(code, **_kw):
        seen.append(code)
        return pd.DataFrame([{"date": "2024-01-02", "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0}])

    def down():
        raise RuntimeError("vendor down")

    _stub_nifty50(monkeypatch, loader)
    monkeypatch.setattr(constituents_mod, "load_nifty50_constituents", down)

    BENCH_UNIVERSES["nifty50"].load("2024-01-01", "2024-01-31")

    assert set(seen) == set(NIFTY50_DECLARED_SYMBOLS)


def test_nifty50_panel_masks_each_day_to_that_days_members(monkeypatch: pytest.MonkeyPatch) -> None:
    """A company that has since left is benched on its member days; a later joiner is blank before it joined."""
    from trade_integrations.dataflows.index_research.alpha_bridge import panel as panel_mod

    _stub_nifty50(monkeypatch, lambda symbol, **_kw: _ohlcv_frame())  # today's list: AAA, BBB, CCC
    day = pd.to_datetime(_ohlcv_frame()["date"]).sort_values()
    monkeypatch.setattr(panel_mod, "_stored_rosters", lambda end: [
        ("2023-12-29", {"AAA", "LEFT"}), (day.iloc[-1].date().isoformat(), {"AAA", "BBB"})])

    panel = BENCH_UNIVERSES["nifty50"].load("2024-01-01", "2024-01-31")

    first, last = panel["close"].iloc[0], panel["close"].iloc[-1]
    assert first.notna()[["AAA", "LEFT"]].all() and pd.isna(first["BBB"])
    assert last.notna()[["AAA", "BBB"]].all() and pd.isna(last["LEFT"])
    assert panel["_meta"]["roster"] == "point_in_time" and panel["_meta"]["survivorship_bias"] is False
