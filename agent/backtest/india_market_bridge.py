"""Fork-owned bridge: India ticker inference shared across backtest modules.

``correlation.py`` and ``benchmark.py`` both need to recognize India equity
codes (``.NS`` / ``.BO`` suffixes and NSE/BSE symbol conventions) as part of
their respective ``infer_market`` / ``_infer_market`` resolution chains. That
inference itself lives in the trade monorepo
(``trade_integrations.data_router.callers.infer_equity_market``), reached via
``src.trade.hub_bridge.ensure_trade_stack_path()``. Kept in one place per
docs/FORK_CONVENTIONS.md ("the same logic written twice") — both upstream
files import :func:`is_india_equity` rather than each carrying their own copy
of the try/except bridging dance.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


def is_india_equity(code: str) -> bool:
    """Delegate India ticker-suffix inference to the fork-owned sidecar.

    Deferred and defensive: a standalone Vibe-Trading checkout not co-located
    with the trade monorepo (and without ``TRADE_STACK_ROOT`` set) simply
    reports no match here, falling through to the rest of the caller's market
    inference, rather than crashing.
    """
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.data_router.callers import infer_equity_market

        return infer_equity_market(code) == "india_equity"
    except Exception as exc:  # noqa: BLE001 — optional cross-repo dependency
        logger.debug("trade_integrations bridge unavailable: %s", exc)
        return False


def cash_exchange_txn(symbol: str, day) -> float | None:
    """NSE (``.BO``: BSE) cash-segment transaction rate on ``day``, from Trade's charge presets.

    None keeps the schedule's own current rate: no day, a day before the presets' first cited
    rate, or a standalone checkout without the Trade stack.
    """
    if day is None:
        return None
    from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

    if trade_repo_root() is None:
        return None
    ensure_trade_stack_path()
    from trade_integrations.dataflows.broker_charges.calculate import dated_rates

    venue = "BSE" if symbol.upper().endswith(".BO") else "NSE"
    try:
        return dated_rates("nse_equity", exchange=venue, symbol=symbol, as_of=day)["exchange_rate"]
    except ValueError:  # before the first cited row: nothing to cite, so the configured rate stands
        return None


def option_order_charges(underlying: str, side: str, premium: float, units: float, day) -> float:
    """Charges of one executed Indian option order, at the rates of ``day``.

    The one Trade calculator (``dataflows.broker_charges``): brokerage, sale STT, exchange
    charge, SEBI fee, stamp duty and GST. Callers use it only for underlyings
    :func:`is_india_equity` accepted, so the bridge is present.

    Args:
        underlying: Backtest code of the underlying (``^NSEI``, ``RELIANCE.NS``).
        side: ``BUY`` or ``SELL``.
        premium: Premium per unit.
        units: Units traded (lots times lot size), positive.
        day: Trade date.

    Raises:
        ValueError: ``day`` is before the first cited rate, or the price or quantity is unusable.
    """
    from trade_integrations.dataflows.broker_charges.calculate import calculate_leg_charges

    code = underlying.upper()
    bse_index = next((name for name in ("BANKEX", "SENSEX") if name in code), "SENSEX" if "BSESN" in code else None)
    leg = {
        "symbol": bse_index or code,
        "exchange": "BFO" if bse_index or code.endswith(".BO") else "NFO",
        "side": side,
        "price": premium,
        "quantity": units,
        "segment": "OPTION",
    }
    return calculate_leg_charges(leg, as_of=day)["total_charges"]


def option_exercise_stt(intrinsic: float, units: float, day) -> float:
    """STT the purchaser pays when an Indian option is exercised, on its intrinsic value."""
    from trade_integrations.dataflows.broker_charges.calculate import statutory_rates

    return round(intrinsic * units * statutory_rates("nse_options", day)["stt_exercise_rate"], 2)
