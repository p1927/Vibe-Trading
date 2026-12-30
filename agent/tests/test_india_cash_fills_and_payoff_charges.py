"""India cash fills land on the tick, a cash short pays intraday taxes, and a payoff of an Indian
underlying pays Indian option charges (Trade fork).

Every expected figure is written out here from the published rates in Trade's ``broker_charges/presets.json``.
"""

from __future__ import annotations

import json

import pandas as pd
import pytest

from backtest.engines.india_equity import IndiaEquityEngine
from src.tools.options_payoff_tool import OptionsPayoffTool


def _engine(**config) -> IndiaEquityEngine:
    # brokerage is zeroed: these tests are about the taxes
    engine = IndiaEquityEngine({"initial_cash": 1_000_000, "in_brokerage": 0.0, **config})
    engine._active_symbol = "RELIANCE.NS"
    engine._bar_ts = pd.Timestamp("2026-06-01")
    return engine


@pytest.mark.parametrize(
    "price,direction,slippage,fill",
    [(150.0333, 1, 0.001, 150.19), (150.0333, -1, 0.001, 149.88), (100.35, 1, 0.0, 100.35),
     (100.35, -1, 0.0, 100.35)],
)
def test_a_cash_fill_is_on_the_tick_and_never_better_than_the_slipped_price(price, direction, slippage, fill):
    assert _engine(slippage=slippage).apply_slippage(price, direction) == fill


def test_the_cash_tick_is_the_one_the_simulator_master_gives_a_share():
    from backtest.engines.india_equity import INDIA_CASH_TICK
    from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

    if trade_repo_root() is None:
        pytest.skip("standalone checkout: no Trade stack")
    ensure_trade_stack_path()
    from trade_integrations.stock_simulator.master_contract import _equity_row

    assert INDIA_CASH_TICK == _equity_row("RELIANCE")["tick_size"]


# Rs 1,00,000 on NSE, 2026-06-01: exchange 0.00307% = 3.07, SEBI 0.10, GST 18% of both = 0.5706.
def test_a_cash_short_pays_intraday_stt_and_stamp():
    engine = _engine(allow_short=True, in_dp_charge=20.0)
    assert engine.calc_commission(100, 1000.0, -1, True) == pytest.approx(25.0 + 3.7406)   # STT 0.025% on the sale
    assert engine.calc_commission(100, 1000.0, -1, False) == pytest.approx(3.0 + 3.7406)   # stamp 0.003% on the cover


def test_a_long_still_pays_delivery_charges():
    engine = _engine(in_dp_charge=20.0)
    assert engine.calc_commission(100, 1000.0, 1, True) == pytest.approx(100.0 + 15.0 + 3.7406)
    assert engine.calc_commission(100, 1000.0, 1, False) == pytest.approx(100.0 + 20.0 + 3.7406)


def test_a_configured_rate_still_overrides_the_short():
    engine = _engine(allow_short=True, in_stt=0.0, in_stamp_duty=0.0)
    assert engine.calc_commission(100, 1000.0, -1, True) == pytest.approx(3.7406)
    assert engine.calc_commission(100, 1000.0, -1, False) == pytest.approx(3.7406)


# ── Payoff: a NIFTY bull call spread of one 65-lot, bought 2026-12-01 ──

_SPREAD = {
    "legs": [{"option_type": "call", "strike": 25000, "qty": 1, "premium": 200},
             {"option_type": "call", "strike": 25200, "qty": -1, "premium": 100}],
    "entry_spot": 25000, "expiry_days": 7, "multiplier": 65, "price_as_of": "2026-12-01",
    "expiry_spot_values": [26000],
}
# Buy 13,000: Rs 20 + 0.03553% + SEBI + 0.003% stamp + 18% GST = 29.46. Sell 6,500: Rs 20 + STT 0.15% + ... = 36.08.
_ENTRY = 29.46 + 36.08
# Exercise STT 0.15% of the long call's intrinsic value.
_AT_UPPER_STRIKE = 200 * 65 * 0.0015
_AT_26000 = 1000 * 65 * 0.0015


def _payoff(**extra) -> dict:
    return json.loads(OptionsPayoffTool().execute(**_SPREAD, **extra))


def test_a_nifty_payoff_pays_indian_order_charges_and_exercise_stt():
    result = _payoff(underlying="NIFTY")
    summary = result["summary"]
    assert summary["entry_commission"] == pytest.approx(_ENTRY)
    assert summary["max_profit"] == pytest.approx(200 * 65 - 100 * 65 - _ENTRY - _AT_UPPER_STRIKE)
    assert summary["max_loss"] == pytest.approx(-100 * 65 - _ENTRY)
    assert not summary["profit_unbounded"] and not summary["loss_unbounded"]  # D817
    assert result["expiry_scenarios"][0]["pnl"] == pytest.approx(200 * 65 - 100 * 65 - _ENTRY - _AT_26000)
    assert result["inputs"]["commission_rate"] is None


def test_another_underlying_keeps_the_commission_fraction():
    result = _payoff(underlying="AAPL")
    assert result["summary"]["entry_commission"] == pytest.approx((200 + 100) * 65 * 0.001)
    assert result["inputs"]["commission_rate"] == 0.001


def test_the_payoff_route_and_time_surface_charge_the_same():
    from src.api import options_routes

    request = options_routes.PayoffRequest(**_SPREAD, underlying="NIFTY")
    assert options_routes._tool_params(request)["underlying"] == "NIFTY"
    surface = options_routes._time_surface(request)
    spots = surface["spots"]
    at_expiry = surface["strategies"][0]["pnl"][-1]
    top = spots[-1]
    expected = 200 * 65 - 100 * 65 - _ENTRY - (top - 25000) * 65 * 0.0015
    assert at_expiry[-1] == pytest.approx(expected, abs=0.01)
