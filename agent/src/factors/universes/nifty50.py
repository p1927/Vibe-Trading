"""NIFTY 50 bench universe (India equity).

Fork-only universe module (docs/FORK_CONVENTIONS.md), listed in
``src.factors.universes.registry``.
"""

from __future__ import annotations

import logging

import pandas as pd

from src.factors.universes.nse_sectors import build_ohlcv_panel
from src.factors.universes.spec import BenchUniverse

logger = logging.getLogger(__name__)

def _load_nifty50_stock_simulator(code: str, start: str, end: str) -> "pd.DataFrame | None":
    """Recorded OHLCV for one NIFTY 50 constituent via the same
    stock_simulator loader the OHLCV registry chain uses (``FALLBACK_CHAINS
    ["india_equity"]`` — stock_simulator is tried first there too), so this
    bench panel and every other India-equity consumer agree on one recorded
    source instead of each hitting stock_history a different way.

    Same full-range-or-omit coverage policy as that loader (see its own
    docstring): returns ``None`` — not a partial frame — unless every
    requested trading day is actually recorded, letting the caller fall
    through to the existing hub+yfinance path exactly as it already does for
    a source-unavailable/no-data result.
    """
    try:
        from backtest.loaders.stock_simulator_loader import DataLoader as _StockSimLoader

        result = _StockSimLoader().fetch([f"{code}.NS"], start, end)
    except Exception as exc:  # noqa: BLE001 — degrade to the existing fallback
        logger.warning("nifty50 stock_simulator fetch failed for %s: %s", code, exc)
        return None
    frame = result.get(f"{code}.NS")
    if frame is None or frame.empty:
        return None
    return frame.reset_index().rename(columns={"trade_date": "date"})


def _load_nifty50_panel(start: str, end: str) -> dict[str, pd.DataFrame]:
    """Nifty 50 panel: recorded stock_simulator data first (per constituent,
    full-range-or-omit), OpenAlgo/yfinance history for whatever it can't
    fully cover yet. Each day's cross-section is that day's members, from the
    dated weight snapshots (``alpha_bridge.panel.window_roster``); where those
    do not reach, ``_meta`` says survivorship-biased."""
    from trade_integrations.autonomous_agents.agent_issues import PROGRAMMING_ERRORS

    symbols: list[str] = []
    constituent_source = "nifty50_constituents"
    try:
        from trade_integrations.dataflows.index_research.constituents import (
            load_nifty50_constituents,
        )

        rows = load_nifty50_constituents()
        symbols = [row.symbol.upper().strip() for row in rows if row.symbol]
    except PROGRAMMING_ERRORS:
        raise
    except Exception as exc:  # noqa: BLE001 — a vendor tier failed: the declared roster below, disclosed in _meta
        logger.warning("nifty50 constituent load failed (%s); using fallback", exc)

    if not symbols:
        from trade_integrations.factors.universes import NIFTY50_DECLARED_SYMBOLS  # the one declared roster

        symbols = list(NIFTY50_DECLARED_SYMBOLS)
        constituent_source = "declared roster fallback"
        logger.warning("nifty50: using the %d-name declared roster (degraded run)", len(symbols))

    from trade_integrations.dataflows.index_research.alpha_bridge.india_ohlcv import (
        load_symbol_ohlcv,
    )

    from trade_integrations.dataflows.index_research.alpha_bridge.panel import window_roster

    member_cells = roster_label = None
    try:
        symbols, member_cells, roster_label = window_roster(start, end, set(symbols))
    except PROGRAMMING_ERRORS:
        raise
    except Exception as exc:  # noqa: BLE001 — no dated membership: today's list, disclosed in _meta
        logger.warning("nifty50: dated membership unavailable (%s); benching today's list", exc)

    stock_simulator_hits = 0

    def load_frame(code: str) -> "pd.DataFrame | None":
        nonlocal stock_simulator_hits
        frame = _load_nifty50_stock_simulator(code, start, end)
        if frame is not None:
            stock_simulator_hits += 1
            return frame
        return load_symbol_ohlcv(code, start_date=start, end_date=end)

    panel = build_ohlcv_panel(
        symbols, start, end, label="nifty50", load_frame=load_frame,
        meta={"constituent_source": constituent_source},
    )
    panel["_meta"]["stock_simulator_hits"] = stock_simulator_hits
    close = panel.get("close")
    if member_cells is not None and close is not None:
        mask = member_cells(close.index, close.columns)
        # A member with no price series at all is still missing from the days it was in the index.
        ever = member_cells(close.index, pd.Index(symbols)).any()
        unpriced = sorted(set(ever[ever].index) - set(close.columns))
        label = roster_label(close.index)
        for key, frame in panel.items():
            if isinstance(frame, pd.DataFrame):
                panel[key] = frame.where(mask)
        panel["_meta"].update(
            roster=label,
            pit_membership=label == "point_in_time",
            survivorship_bias=label != "point_in_time" or bool(unpriced),
            members_without_prices=unpriced,
        )
    return panel


UNIVERSE = BenchUniverse(
    key="nifty50",
    label="NIFTY 50",
    metadata_tag="equity_in",
    readiness=lambda: {
        "ready": True,
        "reason": "public_data",
        "description": "NIFTY 50 (NSE), each day's members from stored index weights; the run says when it is "
        "survivorship-biased. Recorded stock_simulator data first.",
    },
    load=_load_nifty50_panel,
)
