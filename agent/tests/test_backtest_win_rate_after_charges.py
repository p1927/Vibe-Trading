"""A backtest trade that made less than it paid in charges is a loss, in both engines' statistics (D855)."""

from __future__ import annotations

import pandas as pd
import pytest

from backtest.engines.options_portfolio import _calc_options_metrics
from backtest.metrics import by_symbol_stats, win_rate_and_stats
from backtest.models import TradeRecord


def _trade(pnl: float, commission: float) -> TradeRecord:
    ts = pd.Timestamp("2026-01-05")
    return TradeRecord("RELIANCE.NS", 1, 100.0, 100.4, ts, ts, 65, 1.0, pnl, 0.0, "signal", 1, commission)


def test_a_gain_smaller_than_its_charges_is_a_loss():
    # 65 shares, +0.40 each = Rs 26 gross, Rs 55 of charges = Rs -29; and one clear winner of 500 - 50 = 450.
    stats = win_rate_and_stats([_trade(26.0, 55.0), _trade(500.0, 50.0)])
    assert stats["win_rate"] == 0.5
    assert stats["profit_factor"] == pytest.approx(450 / 29, abs=1e-4)
    by_symbol = by_symbol_stats([_trade(26.0, 55.0)])["RELIANCE.NS"]
    assert (by_symbol["win_rate"], by_symbol["total_pnl"]) == (0.0, -29.0)


def test_an_option_trade_is_judged_after_its_charges():
    equity = pd.Series([1000.0, 971.0], index=pd.to_datetime(["2026-01-05", "2026-01-06"]))
    trades = [{"side": "buy", "pnl": 0.0}, {"side": "close", "pnl": 26.0, "charges": 55.0}]
    metrics = _calc_options_metrics(equity, 1000.0, trades)
    assert metrics["win_rate"] == 0.0


def test_validation_reads_the_charges_back_from_trades_csv(tmp_path):
    from backtest.validation import _load_trades, monte_carlo_test

    (tmp_path / "artifacts").mkdir()
    (tmp_path / "artifacts" / "trades.csv").write_text(
        "timestamp,code,side,price,qty,reason,pnl,commission,event\n"
        + "2026-01-05,RELIANCE.NS,sell,100.4,65,signal,26,55,exit\n" * 3
    )
    trades = _load_trades(tmp_path)
    # three trades of Rs -29 each: the path the trades walk ends Rs 87 down, not Rs 78 up
    path = monte_carlo_test(trades, initial_capital=1000.0, n_simulations=10)["equity_paths"]["actual"]
    assert path[-1] == 913.0
