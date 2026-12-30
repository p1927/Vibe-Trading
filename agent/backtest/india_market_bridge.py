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


def is_india_index(code: str) -> bool:
    """Whether ``code`` names an India index (``^NSEI``, ``NIFTY``), which has no traded volume of its own."""
    from backtest.engines._market_hooks import strip_local_prefix

    code = strip_local_prefix(code)
    if code.startswith("^"):
        return is_india_equity(code)
    if not is_india_equity(code):
        return False
    from trade_integrations.dataflows.entity_registry import india_index_tickers

    return code.strip().upper().removesuffix(".NS").removesuffix(".BO") in india_index_tickers()


def _option_root(underlying: str) -> str:
    """The exchange's option root of a backtest code (``^NSEI`` -> ``NIFTY``)."""
    from backtest.engines._market_hooks import strip_local_prefix

    root = strip_local_prefix(underlying).upper().removesuffix(".NS").removesuffix(".BO").lstrip("^")
    if root == "BSESN":
        return "SENSEX"
    return {"NSEI": "NIFTY", "NIFTY50": "NIFTY", "NSEBANK": "BANKNIFTY"}.get(root, root)


def option_lot_size(underlying: str, expiry) -> int | None:
    """Lot of the Indian contract expiring on ``expiry``; None when Trade's dated table has no cited lot."""
    from trade_integrations.stock_simulator.lot_sizes import LotSizeUnavailable, lot_size

    try:
        return lot_size(_option_root(underlying), expiry=expiry)
    except LotSizeUnavailable:
        return None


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


def cash_intraday_rates(day) -> dict | None:
    """STT and stamp rates of an intraday (MIS) cash trade on ``day``, from Trade's charge presets.

    None keeps the delivery schedule: no day, a day before the presets' first cited rate, or a
    standalone checkout without the Trade stack.
    """
    if day is None:
        return None
    from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

    if trade_repo_root() is None:
        return None
    ensure_trade_stack_path()
    from trade_integrations.dataflows.broker_charges.calculate import statutory_rates

    try:
        return statutory_rates("nse_equity", day)["MIS"]
    except ValueError:  # before the first cited row
        return None


def cash_broker_fees(notional: float, product: str) -> tuple[float, float]:
    """Brokerage and delivery-sale DP fee (both before GST) of Trade's default broker preset on one cash order.

    Args:
        notional: Traded value in INR.
        product: ``CNC`` (delivery) or ``MIS`` (intraday).

    Returns:
        ``(brokerage, dp)``; zeros in a standalone checkout without the Trade stack, which has no preset.
    """
    from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

    if trade_repo_root() is None:
        return 0.0, 0.0
    ensure_trade_stack_path()
    from trade_integrations.dataflows.broker_charges.calculate import equity_broker_fees

    return equity_broker_fees(notional, product=product)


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
    from trade_integrations.dataflows.broker_charges.calculate import calculate_leg_charges, seed_freeze_quantity

    code = underlying.upper()
    bse_index = next((name for name in ("BANKEX", "SENSEX") if name in code), "SENSEX" if "BSESN" in code else None)
    exchange = "BFO" if bse_index or code.endswith(".BO") else "NFO"
    root = _option_root(code)
    from trade_integrations.stock_simulator.lot_sizes import LotSizeUnavailable, lot_size

    try:
        lot = lot_size(bse_index or root, day)  # sizes the slices a large order is sent as
    except LotSizeUnavailable:
        lot = None
    leg = {
        "symbol": bse_index or code,
        "exchange": exchange,
        "lot_size": lot,
        # above this the order is sent, and billed, as several
        "freeze_qty": seed_freeze_quantity(bse_index or root, exchange, day),
        "side": side,
        "price": premium,
        "quantity": units,
        "segment": "OPTION",
    }
    return calculate_leg_charges(leg, as_of=day)["total_charges"]


def option_fill_price(side: str, theoretical: float) -> float:
    """What an Indian option order fills at around a theoretical premium: the one-tick book of the simulator
    (``stock_simulator.quotes``), which paper replay fills against and the advisor's replay chain quotes. A BUY
    pays the ask, a SELL gets the bid. No percentage is added: no spread is recorded (D799).

    Args:
        side: ``BUY`` or ``SELL``.
        theoretical: Model premium per unit, taken as the last traded price.
    """
    from trade_integrations.stock_simulator.quotes import tick_bid_ask, to_tick

    bid, ask = tick_bid_ask(to_tick(theoretical))
    return ask if side == "BUY" else bid


def option_exercise_stt_rate(day) -> float:
    """STT rate on the intrinsic value of an Indian option exercised on ``day``."""
    from trade_integrations.dataflows.broker_charges.calculate import statutory_rates

    return statutory_rates("nse_options", day)["stt_exercise_rate"]


def option_exercise_stt(intrinsic: float, units: float, day) -> float:
    """STT the purchaser pays when an Indian option is exercised, on its intrinsic value."""
    return round(intrinsic * units * option_exercise_stt_rate(day), 2)
