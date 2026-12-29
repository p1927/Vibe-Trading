"""NSE sectoral-index (NIFTY Bank, NIFTY IT, ...) bench universes.

Fork-only universe module (docs/FORK_CONVENTIONS.md), listed in
``src.factors.universes.registry``.
"""

from __future__ import annotations

import functools
import logging
from typing import Any

import pandas as pd

from src.factors.universes._panel import wide_from_fetched
from src.factors.universes.spec import BenchUniverse

logger = logging.getLogger(__name__)

# NSE sectoral indices, benchable via the same shape as nifty50: universe id ->
# the `bulk_history_persist._NIFTYINDICES_CSV` method_name key that resolves its
# constituent CSV. Verified live against niftyindices.com/IndexConstituent/ on
# 2026-08-21 (see load_nse_sector_index_constituents). NIFTY FINANCIAL SERVICES
# and NIFTY PRIVATE BANK use irregular file-name slugs (ind_niftyfinancelist.csv,
# ind_nifty_privatebanklist.csv) that don't follow the other indices' plain
# ``ind_nifty<sector>list.csv`` pattern.
_NSE_SECTOR_INDICES: dict[str, str] = {
    "niftyauto": "niftyauto_equity_list",
    "niftybank": "niftybank_equity_list",
    "niftyfinancialservices": "niftyfinancialservices_equity_list",
    "niftyfmcg": "niftyfmcg_equity_list",
    "niftyit": "niftyit_equity_list",
    "niftymedia": "niftymedia_equity_list",
    "niftymetal": "niftymetal_equity_list",
    "niftypharma": "niftypharma_equity_list",
    "niftypsubank": "niftypsubank_equity_list",
    "niftyprivatebank": "niftyprivatebank_equity_list",
    "niftyrealty": "niftyrealty_equity_list",
    "niftyhealthcare": "niftyhealthcare_equity_list",
    "niftyconsumerdurables": "niftyconsumerdurables_equity_list",
    "niftyoilgas": "niftyoilgas_equity_list",
}


def build_ohlcv_panel(
    symbols: list[str],
    start: str,
    end: str,
    *,
    label: str,
    load_frame: Any,
    meta: dict[str, Any],
) -> dict[str, Any]:
    """Per-symbol OHLCV frames -> the wide Alpha Bench panel (the one builder; nifty50 uses it too).

    ``load_frame(code)`` returns a frame with ``date`` + ``close`` (or None). A vendor failure drops that
    symbol with a WARNING; a programming error propagates (Trade D36), so a bug never reads as a
    thinner universe.
    """
    from trade_integrations.autonomous_agents.agent_issues import PROGRAMMING_ERRORS

    fetched: dict[str, pd.DataFrame] = {}
    for code in symbols:
        try:
            frame = load_frame(code)
        except PROGRAMMING_ERRORS:
            raise
        except Exception as exc:  # noqa: BLE001 — a vendor tier (yfinance, OpenAlgo) failed
            logger.warning("%s: OHLCV fetch failed for %s, dropped from the panel: %s", label, code, exc)
            continue
        if frame is None or frame.empty or "close" not in frame.columns:
            continue
        df = frame.copy()
        df["date"] = pd.to_datetime(df["date"])
        df = df.set_index("date").sort_index()
        mask = (df.index >= pd.Timestamp(start)) & (df.index <= pd.Timestamp(end))
        df = df.loc[mask]
        if df.empty:
            continue
        for col in ("open", "high", "low", "close", "volume"):
            if col in df.columns:
                df[col] = pd.to_numeric(df[col], errors="coerce")
        keep = [c for c in ("open", "high", "low", "close", "volume") if c in df.columns]
        trimmed = df[keep].dropna(subset=["close"])
        if not trimmed.empty:
            fetched[code] = trimmed

    panel = wide_from_fetched(fetched, include_amount=False)
    if all(k in panel for k in ("open", "high", "low", "close")):
        panel["vwap"] = (panel["open"] + panel["high"] + panel["low"] + panel["close"]) / 4.0
    panel["_meta"] = {
        "universe": label,
        "survivorship_bias": True,
        **meta,
        "constituent_count": len(fetched),
    }
    return panel


def _load_nse_sector_panel(
    index_id: str, method_name: str, start: str, end: str
) -> dict[str, pd.DataFrame]:
    """Generic NSE sectoral-index panel: niftyindices.com constituents + per-symbol OHLCV.

    Mirrors ``_load_nifty50_panel``'s shape, parameterized by index. There is
    no hand-picked fallback roster here (unlike nifty50) — these indices don't
    have a hardcoded survivor list, so an empty roster raises here, naming the
    constituent sources, rather than silently benching a fabricated basket.
    """
    from trade_integrations.dataflows.index_research.constituents import (
        load_nse_sector_index_constituents,
    )

    # The constituent chain absorbs its own vendor failures (each logged as a WARNING) and
    # answers [] when every source failed; anything it raises is a bug and propagates (Trade D36).
    rows = load_nse_sector_index_constituents(method_name)
    symbols = [row.symbol.upper().strip() for row in rows if row.symbol]
    if not symbols:
        raise RuntimeError(
            f"{index_id}: no constituents for {method_name} — niftyindices.com and "
            "archives.nseindia.com both failed (see the warnings above)"
        )

    from trade_integrations.dataflows.index_research.alpha_bridge.india_ohlcv import (
        load_symbol_ohlcv,
    )

    return build_ohlcv_panel(
        symbols,
        start,
        end,
        label=index_id,
        load_frame=lambda code: load_symbol_ohlcv(code, start_date=start, end_date=end),
        meta={"constituent_source": "niftyindices_constituents"},
    )


UNIVERSES: tuple[BenchUniverse, ...] = tuple(
    BenchUniverse(
        key=index_id,
        label=index_id,
        metadata_tag="equity_in",
        readiness=lambda: {"ready": True, "reason": "public_data"},
        load=functools.partial(_load_nse_sector_panel, index_id, method_name),
    )
    for index_id, method_name in _NSE_SECTOR_INDICES.items()
)
