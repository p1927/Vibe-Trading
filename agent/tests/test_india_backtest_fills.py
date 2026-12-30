"""India backtests refuse fills the exchange could not have made."""

from __future__ import annotations

import pandas as pd
import pytest

from backtest.engines.composite import CompositeEngine
from backtest.engines.india_equity import IndiaEquityEngine
from backtest.engines.options_portfolio import run_options_backtest

_DATES = pd.bdate_range("2026-12-01", periods=4)
_SYMBOL = "RELIANCE.NS"


def _bars(volume: float, price: float = 100.0) -> pd.DataFrame:
    return pd.DataFrame(
        {"open": price, "high": price, "low": price, "close": price, "volume": volume}, index=_DATES
    )


def _run(engine, volume: float, weight: float):
    closes = _bars(volume)[["close"]].rename(columns={"close": _SYMBOL})
    targets = pd.DataFrame({_SYMBOL: [0, weight, weight, weight]}, index=_DATES, dtype=float)
    engine._execute_bars(_DATES, {_SYMBOL: _bars(volume)}, closes, targets, [_SYMBOL])
    return engine


@pytest.mark.parametrize("mode", ["hold", "rebalance"])
def test_nothing_fills_on_a_stock_bar_without_volume(mode):
    engine = _run(IndiaEquityEngine({"initial_cash": 100_000, "position_adjustment": mode}), 0.0, 1.0)

    assert engine.fill_records == []


@pytest.mark.parametrize("composite", [False, True])
def test_a_cash_short_is_bought_back_the_day_it_is_sold(composite):
    config = {"initial_cash": 100_000, "allow_short": True}
    engine = CompositeEngine(config, [_SYMBOL, "TCS.NS"]) if composite else IndiaEquityEngine(config)

    _run(engine, 1e6, -0.5)

    assert [t.entry_time for t in engine.trades] == [t.exit_time for t in engine.trades]
    assert [t.exit_reason for t in engine.trades] == ["intraday_square_off"] * 3


@pytest.mark.parametrize(("qty", "sides"), [(1, ["reject"]), (65, ["buy"]), (130, ["buy"])])
def test_an_index_option_order_is_whole_lots(tmp_path, qty, sides):
    class Loader:
        def fetch(self, codes, start, end):
            return {"^NSEI": _bars(0.0, 24_000.0)}

    class Signals:
        def generate(self, data):
            leg = {"type": "call", "strike": 24_000, "expiry": "2026-12-29", "qty": qty}
            return [{"date": "2026-12-01", "action": "open", "underlying": "^NSEI", "legs": [leg]}]

    config = {"codes": ["^NSEI"], "start_date": "2026-12-01", "end_date": "2026-12-04", "initial_cash": 1e7}
    run_options_backtest(config, Loader(), Signals(), tmp_path)

    assert list(pd.read_csv(tmp_path / "artifacts" / "trades.csv").side) == sides
