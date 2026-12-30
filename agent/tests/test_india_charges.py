"""India charges in the backtest and paper engines (Trade fork).

Rates are the published ones recorded in Trade's ``broker_charges/presets.json``; every expected
figure is written out here, not read from the code under test.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

import pandas as pd
import pytest

from backtest.engines.india_equity import IndiaEquityEngine
from backtest.engines.options_portfolio import bs_price, run_options_backtest
from src.paper import fees
from src.quantlib.options import INR_RISK_FREE_RATE

_DATES = pd.bdate_range("2026-06-01", periods=4)
_CLOSES = [24000.0, 24000.0, 24100.0, 24500.0]
_BARS = pd.DataFrame(
    {"open": _CLOSES, "high": _CLOSES, "low": _CLOSES, "close": _CLOSES, "volume": [1] * 4},
    index=_DATES,
)


class _Loader:
    name = "stock_simulator"

    def fetch(self, codes, start_date, end_date):  # noqa: ANN001
        return {"^NSEI": _BARS.copy()}


class _Signal:
    def __init__(self, *instructions):
        self.instructions = instructions

    def generate(self, data_map):  # noqa: ANN001
        return [
            {"date": str(day.date()), "action": action, "underlying": "^NSEI",
             "legs": [{"type": "call", "strike": 24000.0, "expiry": str(_DATES[3].date()), "qty": qty}]}
            for day, action, qty in self.instructions
        ]


def _run(tmp_path: Path, *instructions) -> pd.DataFrame:
    run_options_backtest(
        {"codes": ["^NSEI"], "start_date": "2026-06-01", "end_date": "2026-06-04", "source": "stock_simulator",
         "engine": "options", "initial_cash": 1_000_000, "commission": 0.001,
         "options_config": {"default_iv": 0.15, "iv_source": "constant", "same_day_fill": True}},
        _Loader(), _Signal(*instructions), tmp_path,
    )
    return pd.read_csv(tmp_path / "artifacts" / "equity.csv")


def _premium(day: int) -> float:
    years = max((_DATES[3] - _DATES[day]).days / 365.0, 0.001)
    return bs_price(_CLOSES[day], 24000.0, years, INR_RISK_FREE_RATE, 0.15, "call")


def _fill(day: int, side: str) -> float:
    """The order's price: one tick (0.05) through the premium on its tick, the simulator's book under Rs 500."""
    tick = round(_premium(day) / 0.05) * 0.05
    return tick + 0.05 if side == "BUY" else tick - 0.05


def _order(turnover: float, side: str) -> float:
    """One executed NSE option order: Rs 20, sale STT 0.15%, 0.03553% exchange, Rs 10/crore SEBI,
    0.003% stamp on a buy, 18% GST on brokerage + exchange + SEBI."""
    exchange, sebi = turnover * 0.0003553, turnover * 0.000001
    stt = turnover * 0.0015 if side == "SELL" else 0.0
    stamp = turnover * 0.00003 if side == "BUY" else 0.0
    return round(20 + stt + exchange + sebi + stamp + 0.18 * (20 + exchange + sebi), 2)


def test_nifty_option_round_trip_pays_indian_charges(tmp_path: Path) -> None:
    equity = _run(tmp_path, (_DATES[0], "open", 65), (_DATES[2], "close", 65))

    bought, sold = _fill(0, "BUY") * 65, _fill(2, "SELL") * 65
    expected = 1_000_000 - bought + sold - _order(bought, "BUY") - _order(sold, "SELL")
    assert equity["equity"].iloc[-1] == pytest.approx(expected, abs=0.01)


def test_long_option_exercised_at_expiry_pays_stt_on_intrinsic(tmp_path: Path) -> None:
    equity = _run(tmp_path, (_DATES[0], "open", 65))

    bought = _fill(0, "BUY") * 65
    intrinsic = (24500.0 - 24000.0) * 65  # 32,500; STT 0.15% = 48.75
    expected = 1_000_000 - bought - _order(bought, "BUY") + intrinsic - 48.75
    assert equity["equity"].iloc[-1] == pytest.approx(expected, abs=0.01)


def test_short_option_assigned_at_expiry_pays_no_exercise_stt(tmp_path: Path) -> None:
    equity = _run(tmp_path, (_DATES[0], "open", -65))

    sold = _fill(0, "SELL") * 65
    expected = 1_000_000 + sold - _order(sold, "SELL") - 500.0 * 65
    assert equity["equity"].iloc[-1] == pytest.approx(expected, abs=0.01)


def test_backtest_equity_charges_the_current_nse_exchange_rate() -> None:
    engine = IndiaEquityEngine({"initial_cash": 1_000_000, "in_brokerage": 0.0, "in_dp_charge": 0.0})
    # Rs 1,00,000 sale: STT 100, exchange 3.07, SEBI 0.10, GST 18% of 3.17
    assert engine.calc_commission(100, 1000.0, 1, is_open=False) == pytest.approx(100 + 3.07 + 0.10 + 0.5706)


@pytest.mark.parametrize(("day", "exchange"), [(date(2025, 6, 2), "2.97"), (date(2026, 3, 2), "3.07")])
def test_paper_equity_exchange_rate_follows_the_fill_date(day: date, exchange: str) -> None:
    fee = fees.calculate(fees.snapshot("engine", "in", {}), "in", day, "sell", 100, Decimal("1000"))

    assert fee.breakdown["exchange_txn"] == Decimal(exchange)


@pytest.mark.parametrize(("day", "exchange_charge"), [("2026-12-31", "3.75"), ("2027-01-01", "3.00")])
def test_a_bse_share_is_charged_the_bse_rate_of_its_day(day: str, exchange_charge: str) -> None:
    """Rs 1,00,000 of a .BO share: BSE 0.00375%, 0.003% from 2027 (BSE notice of 2026-12-17)."""
    engine = IndiaEquityEngine({})
    engine._active_symbol, engine._bar_ts = "500325.BO", pd.Timestamp(day)
    fee = fees.calculate(fees.snapshot("engine", "in", {}), "in", date.fromisoformat(day), "sell",
                         100, Decimal("1000"), symbol="500325.BO")

    assert fee.breakdown["exchange_txn"] == Decimal(exchange_charge)
    assert engine.calc_commission(100, 1000.0, 1, is_open=False) == pytest.approx(float(sum(fee.breakdown.values())))


@pytest.mark.parametrize("day,rate", [("2024-03-15", 0.0000325), ("2024-08-01", 0.0000322), ("2024-12-02", 0.0000297),
                                      ("2026-03-02", 0.0000307)])
def test_nse_equity_exchange_charge_is_the_rate_of_the_fill_day(day: str, rate: float) -> None:
    engine = IndiaEquityEngine({"initial_cash": 1_000_000, "in_brokerage": 0.0, "in_dp_charge": 0.0})
    engine._bar_ts, engine._active_symbol = pd.Timestamp(day), "RELIANCE.NS"
    turnover = 100.0 * 1000.0
    expected = turnover * (0.001 + rate * 1.18 + 0.000001 * 1.18 + 0.00015)
    assert engine.calc_commission(100.0, 1000.0, 1, is_open=True) == pytest.approx(expected, abs=1e-6)

    terms = fees.effective_terms(fees.snapshot("engine", "in", {}), "in", date.fromisoformat(day), "RELIANCE.NS")
    assert float(terms["in_exchange_txn"]) == pytest.approx(rate)


def test_option_orders_are_sliced_at_the_freeze_limit_of_the_trade_day(monkeypatch):
    from datetime import date

    from trade_integrations.dataflows.broker_charges import calculate
    from trade_integrations.stock_simulator.lot_sizes import freeze_quantity

    seen: list[int] = []
    monkeypatch.setattr(calculate, "calculate_leg_charges",
                        lambda leg, **_kw: seen.append(leg["freeze_qty"]) or {"total_charges": 0.0})
    from backtest.india_market_bridge import option_order_charges

    day = date(2026, 10, 6)  # NIFTY's raised limit, cut again in November

    option_order_charges("^NSEI", "BUY", 100.0, 65, day)

    assert seen == [freeze_quantity("NIFTY", "NFO", day)] != [freeze_quantity("NIFTY", "NFO", date(2026, 12, 30))]


def test_an_indian_leg_beside_a_us_code_still_pays_indian_charges(tmp_path):
    """A second, non-Indian code used to price the NIFTY order at mid with the flat US commission."""

    class _TwoMarkets(_Loader):
        def fetch(self, codes, start_date, end_date):  # noqa: ANN001
            return {code: _BARS.copy() for code in codes}

    def cash(codes, out):
        run_options_backtest(
            {"codes": codes, "start_date": "2026-06-01", "end_date": "2026-06-04", "engine": "options",
             "initial_cash": 1_000_000, "commission": 0.001,
             "options_config": {"default_iv": 0.15, "iv_source": "constant", "same_day_fill": True,
                                "risk_free_rate": INR_RISK_FREE_RATE}},
            _TwoMarkets(), _Signal((_DATES[0], "open", 65), (_DATES[1], "close", 65)), out,
        )
        return pd.read_csv(out / "artifacts" / "equity.csv")["cash"].iloc[-1]

    assert cash(["^NSEI", "SPY"], tmp_path / "mixed") == pytest.approx(cash(["^NSEI"], tmp_path / "india"))


def test_an_indian_leg_beside_a_us_code_still_trades_whole_lots_only(tmp_path):
    class _TwoMarkets(_Loader):
        def fetch(self, codes, start_date, end_date):  # noqa: ANN001
            return {code: _BARS.copy() for code in codes}

    run_options_backtest(
        {"codes": ["^NSEI", "SPY"], "start_date": "2026-06-01", "end_date": "2026-06-04", "engine": "options",
         "initial_cash": 1_000_000,
         "options_config": {"default_iv": 0.15, "iv_source": "constant", "same_day_fill": True}},
        _TwoMarkets(), _Signal((_DATES[0], "open", 10)), tmp_path,
    )

    assert "not a whole number of lots" in (tmp_path / "artifacts" / "trades.csv").read_text()


def test_a_mixed_run_prices_nifty_at_the_inr_rate_and_says_it_adds_currencies(tmp_path):
    class _TwoMarkets(_Loader):
        def fetch(self, codes, start_date, end_date):  # noqa: ANN001
            return {code: _BARS.copy() for code in codes}

    def run(codes, out, **options):
        run_options_backtest(
            {"codes": codes, "start_date": "2026-06-01", "end_date": "2026-06-04", "engine": "options",
             "initial_cash": 1_000_000,
             "options_config": {"default_iv": 0.15, "iv_source": "constant", "same_day_fill": True, **options}},
            _TwoMarkets(), _Signal((_DATES[0], "open", 65), (_DATES[1], "close", 65)), out,
        )
        return pd.read_csv(out / "artifacts" / "equity.csv")["cash"].iloc[-1], (out / "run_card.json").read_text()

    mixed, card = run(["^NSEI", "SPY"], tmp_path / "mixed")
    alone, alone_card = run(["^NSEI"], tmp_path / "india")
    assert mixed == pytest.approx(alone)
    assert "INR, USD" in card and "INR, USD" not in alone_card
    with pytest.raises(ValueError, match="risk_free_rate"):  # portfolio margin prices everything at one rate
        run(["^NSEI", "SPY"], tmp_path / "portfolio", margin_model="portfolio")
