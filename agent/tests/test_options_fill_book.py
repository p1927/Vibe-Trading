"""An Indian option backtest order fills at the one-tick book paper replay and the advisor price at (buy at the
ask, sell at the bid), and an order above the freeze quantity is billed as the several orders it is sent as."""

from __future__ import annotations

import pandas as pd
import pytest

from backtest.engines.options_portfolio import bs_price, run_options_backtest
from backtest.india_market_bridge import option_order_charges
from trade_integrations.dataflows.broker_charges.calculate import calculate_leg_charges
from trade_integrations.stock_simulator.quotes import tick_bid_ask, to_tick

_DATES = pd.bdate_range("2026-12-01", periods=5)
_BARS = pd.DataFrame({c: [24000.0] * 5 for c in ("open", "high", "low", "close")} | {"volume": [1000] * 5},
                     index=_DATES)


class _Loader:
    name = "yfinance"

    def fetch(self, codes, start_date, end_date):  # noqa: ANN001
        return {"^NSEI": _BARS.copy()}


class _OpenThenClose:
    def generate(self, data_map):  # noqa: ANN001
        leg = {"type": "call", "strike": 24000.0, "expiry": "2026-12-29", "qty": 65}
        return [{"date": day.date().isoformat(), "action": action, "underlying": "^NSEI", "legs": [dict(leg)]}
                for day, action in ((_DATES[0], "open"), (_DATES[2], "close"))]


def test_indian_option_orders_fill_at_the_one_tick_book(tmp_path):
    run_options_backtest(
        {"codes": ["^NSEI"], "start_date": "2026-12-01", "end_date": "2026-12-07", "source": "yfinance",
         "engine": "options", "options_config": {"default_iv": 0.2, "risk_free_rate": 0.0}},
        _Loader(), _OpenThenClose(), tmp_path,
    )
    trades = pd.read_csv(tmp_path / "artifacts" / "trades.csv")

    def theoretical(day):
        return to_tick(bs_price(24000.0, 24000.0, (pd.Timestamp("2026-12-29") - day).days / 365.0, 0.0, 0.2, "call"))

    buy, sell = tick_bid_ask(theoretical(_DATES[1]))[1], tick_bid_ask(theoretical(_DATES[3]))[0]
    assert list(trades["price"]) == [buy, sell]
    assert trades["pnl"].iloc[1] == pytest.approx((sell - buy) * 65, abs=1e-4)
    cash = pd.read_csv(tmp_path / "artifacts" / "equity.csv")["cash"].iloc[-1]
    charges = sum(option_order_charges("^NSEI", side, price, 65, day.date())
                  for side, price, day in (("BUY", buy, _DATES[1]), ("SELL", sell, _DATES[3])))
    assert cash == pytest.approx(1_000_000 + (sell - buy) * 65 - charges, abs=1e-4)


def test_an_order_above_the_freeze_quantity_pays_brokerage_per_slice():
    day = _DATES[0].date()
    one = {"symbol": "^NSEI", "exchange": "NFO", "side": "BUY", "price": 100.0, "segment": "OPTION"}
    whole = calculate_leg_charges({**one, "quantity": 3575}, as_of=day)

    billed = option_order_charges("^NSEI", "BUY", 100.0, 3575, day)

    # NIFTY's freeze quantity is 1800 and its lot 65: at most 27 lots (1755) an order, so 55 lots are three orders
    brokerage = whole["brokerage"]
    assert billed == pytest.approx(whole["total_charges"] + 2 * brokerage * 1.18, abs=0.02)
    assert option_order_charges("^NSEI", "BUY", 100.0, 1755, day) == calculate_leg_charges(
        {**one, "quantity": 1755}, as_of=day)["total_charges"]
