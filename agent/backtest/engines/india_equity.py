"""India equity (NSE / BSE) backtest engine.

Models the Indian cash-equity **delivery** segment on daily bars. Intraday
(MIS) mechanics are not represented by a daily-bar engine, so the defaults
reflect overnight delivery rules; the knobs below let advanced users approximate
intraday behaviour.

Market rules:
  - T+1 settlement: shares bought today cannot be sold the same bar (delivery).
  - No short selling by default. ``allow_short=True`` models intraday (MIS)
    shorting: a short is bought back at the close of its session's last bar.
  - Circuit bands: per-scrip price bands vary (2/5/10/20%); the exact band is
    not derivable from the symbol alone, so a single configurable band applies
    (default ±20%, the widest common band). Set ``price_limit`` to ``0`` /
    ``None`` to disable.
  - Lot size: 1 share for cash equity (F&O lot sizes are not modelled here).

Cost stack (delivery; all config-driven). NOTE: SEBI/
exchange tariffs change periodically — verify ``in_*`` rates against a current
broker schedule before relying on absolute cost figures:
  - Brokerage: Trade's default broker preset, per order     [in_brokerage, a fraction of value]
  - STT: 0.1% on buy + 0.1% on sell (bilateral)             [in_stt]
  - Exchange transaction charge: NSE 0.00307% with the
    investor protection levy, from 2026-03-01 (bilateral)     [in_exchange_txn]
    Unless ``in_exchange_txn`` is configured, a bar pays the NSE (``.BO``: BSE) rate of its own day
  - SEBI turnover fee: ₹10/crore = 0.0001% (bilateral)      [in_sebi_fee]
  - Stamp duty: 0.015% on buy only                          [in_stamp_duty]
  - A short (intraday) pays the MIS rates of Trade's presets instead: STT 0.025% on the sale
    only, stamp 0.003% on the cover (a configured ``in_stt`` / ``in_stamp_duty`` wins)
  - GST: 18% on (brokerage + exchange txn + SEBI fee)       [in_gst]
  - DP charge: flat on a delivery sale, the preset's plus
    GST; a short (``allow_short``) takes none from demat      [in_dp_charge, GST included]
The preset is ``broker_charges/presets.json`` (``default_broker``); a checkout without the Trade stack has none.
"""

from __future__ import annotations

import math

import pandas as pd

from backtest.engines.base import BaseEngine, bar_date as _bar_date
from backtest.engines.china_a import _blocked_by_limit
from backtest.india_market_bridge import cash_broker_fees, cash_exchange_txn, cash_intraday_rates

# The tick Trade's simulator master gives a cash share (``_equity_row``, D687): NSE's finest.
# ponytail: higher price bands tick coarser, and the repo holds no dated band table.
INDIA_CASH_TICK = 0.01


class IndiaEquityEngine(BaseEngine):
    """NSE / BSE cash-equity (delivery) engine.

    Config keys (all optional; defaults shown in the module docstring):
      - allow_short: bool, default False
      - price_limit: float fraction or None, default 0.20
      - slippage: default 0.001
      - in_brokerage / in_stt / in_exchange_txn / in_sebi_fee /
        in_stamp_duty / in_gst / in_dp_charge
    """

    def __init__(self, config: dict):
        config = {**config, "leverage": 1.0}  # cash delivery: no leverage
        super().__init__(config)
        self.allow_short: bool = bool(config.get("allow_short", False))
        self.price_limit = config.get("price_limit", 0.20)
        self.slippage_rate: float = config.get("slippage", 0.001)
        # Cost stack
        self.in_brokerage: float | None = config.get("in_brokerage")
        self.in_stt: float = config.get("in_stt", 0.001)
        self.in_exchange_txn: float = config.get("in_exchange_txn", 0.0000307)
        self.in_sebi_fee: float = config.get("in_sebi_fee", 0.000001)
        self.in_stamp_duty: float = config.get("in_stamp_duty", 0.00015)
        self.in_gst: float = config.get("in_gst", 0.18)
        self.in_dp_charge: float | None = config.get("in_dp_charge")
        self._txn_configured: bool = "in_exchange_txn" in config

    def can_execute(self, symbol: str, direction: int, bar: pd.Series) -> bool:
        """India delivery execution rules.

        Args:
            symbol: NSE/BSE symbol (e.g. ``RELIANCE.NS``).
            direction: 1 (buy), -1 (short), 0 (sell/close).
            bar: Current bar (needs ``close`` + ``pre_close``/``pct_chg`` for
                circuit checks).

        Returns:
            True if the trade is allowed.
        """
        return india_can_execute(self, self, symbol, direction, bar)

    def after_rebalance_bar(self, timestamp, data_map, codes) -> bool:
        """Square off intraday shorts, then run the shared post-fill hooks."""
        square_off_india_shorts(self, list(self.positions), timestamp, data_map)
        return super().after_rebalance_bar(timestamp, data_map, codes)

    def round_size(self, raw_size: float, price: float) -> float:
        """Cash equity trades in 1-share lots."""
        return float(max(int(raw_size), 0))

    def calc_commission(self, size: float, price: float, direction: int, is_open: bool) -> float:
        """India delivery cost stack (see module docstring).

        Stamp duty and the DP charge follow the actual trade side rather than
        open/close: with ``allow_short`` an opening short is a sale and its
        cover is the purchase. ``BaseEngine`` passes the position direction on
        both hooks, so the side is derivable.
        """
        is_buy = (direction > 0) if is_open else (direction < 0)
        rates = {key: getattr(self, key) for key in INDIA_FEE_KEYS}
        day = self._bar_ts.date() if self._bar_ts is not None else None
        if not self._txn_configured and (dated := cash_exchange_txn(self._active_symbol, day)) is not None:
            rates["in_exchange_txn"] = dated
        short = direction < 0  # a short is intraday (MIS), squared off the same session
        if short and (mis := cash_intraday_rates(day)):
            if "in_stt" not in self.config:
                rates["in_stt"] = mis["stt_buy_rate" if is_buy else "stt_sell_rate"]
            if "in_stamp_duty" not in self.config:
                rates["in_stamp_duty"] = mis["stamp_buy_rate"]
        return sum(india_fee_components(rates, size * price, is_buy, short=short).values())

    def apply_slippage(self, price: float, direction: int) -> float:
        """India slippage (configurable), on the tick grid and never better than the slipped price:
        a buy rounds up, a sell down."""
        slipped = price * (1 + direction * self.slippage_rate)
        if not (math.isfinite(slipped) and slipped > 0):
            return slipped
        steps = round(slipped / INDIA_CASH_TICK, 6)  # 100.35 / 0.01 is 10034.999999999998
        ticks = math.ceil(steps) if direction > 0 else math.floor(steps)
        return round(max(ticks, 1) * INDIA_CASH_TICK, 2)


# ── Helpers ──


INDIA_FEE_KEYS = (
    "in_brokerage", "in_stt", "in_exchange_txn", "in_sebi_fee", "in_stamp_duty", "in_gst", "in_dp_charge",
)


def india_fee_components(rates, notional, is_buy: bool, *, short: bool = False) -> dict:
    """NSE/BSE delivery cost stack, shared by the backtest engine and paper fills.

    Args:
        rates: Values for :data:`INDIA_FEE_KEYS`, in the numeric type of ``notional``
            (float in the engine, ``Decimal`` in the paper ledger). ``in_brokerage`` or
            ``in_dp_charge`` of None takes the broker preset's.
        notional: Traded value in INR.
        is_buy: Whether the fill is a purchase.
        short: The fill opens or covers a short, which is priced as intraday brokerage with no DP fee.

    Returns:
        Charge per component.
    """
    number = type(notional)
    fee, dp = None, rates["in_dp_charge"]
    if rates["in_brokerage"] is None or dp is None:
        fee, preset_dp = cash_broker_fees(float(notional), "MIS" if short else "CNC")
        if dp is None:
            dp = number(str(preset_dp)) * (1 + rates["in_gst"])
    brokerage = number(str(fee)) if rates["in_brokerage"] is None else notional * rates["in_brokerage"]
    exchange_txn = notional * rates["in_exchange_txn"]    # bilateral
    sebi_fee = notional * rates["in_sebi_fee"]            # bilateral
    parts = {
        "commission": brokerage,
        "exchange_txn": exchange_txn,
        "sebi_fee": sebi_fee,
        "gst": (brokerage + exchange_txn + sebi_fee) * rates["in_gst"],
        "stt": notional * rates["in_stt"],                # bilateral (delivery)
    }
    if is_buy:
        parts["stamp_duty"] = notional * rates["in_stamp_duty"]   # buy-only
    elif not short:
        parts["dp_charge"] = dp                                   # delivery sale only, flat
    return parts


def india_can_execute(state, rules, symbol: str, direction: int, bar: pd.Series) -> bool:
    """India delivery rules read against ``state`` with params from ``rules``.

    Composite runs pass the composite engine as ``state`` (shared positions
    and close panel) and the India sub-engine as ``rules`` (``allow_short``,
    ``price_limit``, slippage); a single-market run passes the same engine
    for both. Without this the composite evaluated T+1 against the
    sub-engine's always-empty positions and let same-day sells through
    (#1292).
    """
    # 1. Short selling: blocked unless explicitly modelling intraday (MIS).
    if direction == -1 and not rules.allow_short:
        return False

    # 2. T+1: can't sell shares bought today (delivery). A short is covered the same day.
    pos = state.positions.get(symbol) if direction == 0 else None
    if pos is not None and pos.direction == 1:
        bar_date = _bar_date(bar)
        entry_date = pos.entry_time.date() if hasattr(pos.entry_time, "date") else None
        if bar_date is not None and entry_date is not None and bar_date == entry_date:
            return False

    # 3. Circuit bands, tested at execution time (see _blocked_by_limit).
    # position_direction tells _blocked_by_limit which band a close is really
    # testing: closing a short is a buy, blocked at the upper band, not the
    # lower band a long-side sell would use. Without it a short-covering buy
    # locked at the upper circuit (no sellers to buy from) was wrongly let
    # through, tested against the wrong band with sell-side slippage.
    if rules.price_limit and _blocked_by_limit(
        state,
        symbol,
        direction,
        bar,
        float(rules.price_limit),
        position_direction=pos.direction if pos is not None else None,
    ):
        return False

    return True


def square_off_india_shorts(state, symbols, ts: pd.Timestamp, data_map) -> None:
    """Buy back the NSE/BSE cash shorts among ``symbols`` at the close of their session's last bar.

    A cash short cannot be carried overnight. ``state`` is the engine holding the positions.
    """
    for symbol in symbols:
        pos = state.positions.get(symbol)
        frame = data_map.get(symbol)
        if pos is None or pos.direction != -1 or frame is None or ts not in frame.index:
            continue
        later = frame.index.searchsorted(ts, side="right")
        if later < len(frame.index) and frame.index[later].date() == ts.date():
            continue
        state._active_symbol = symbol
        price = state._execution_price(float(frame.at[ts, "close"]), 1)
        state._close_position(symbol, price, ts, "intraday_square_off")
