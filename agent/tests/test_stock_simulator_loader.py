"""stock_simulator loader: recorded-data adaptation + coverage/availability gating.

Tests inject a fake ``StockHistory``-like object via ``_ensure_stock_history`` so
no real ``trade_integrations`` cross-package import is needed — mirrors
``test_india_broker_loader.py``'s fake-SDK pattern.
"""

from __future__ import annotations

import pandas as pd
import pytest

from backtest.loaders import stock_simulator_loader as mod
from backtest.loaders.stock_simulator_loader import DataLoader, _resolve_symbol
from tests.loader_contract import assert_loader_contract


class _FakeBar:
    def __init__(self, ts_ist, trading_day, open_, high, low, close, volume):
        self.ts_ist = pd.Timestamp(ts_ist)
        self.trading_day = trading_day
        self.open = open_
        self.high = high
        self.low = low
        self.close = close
        self.volume = volume


class _FakeStockHistory:
    def __init__(self, bars_by_symbol=None, recorded_days_by_symbol=None, chain=None, latest_bar=None,
                 company_rows=None, sessions=None):
        self._company = company_rows or {}
        # Default calendar: every weekday of April 2024 (no NSE holiday in the tests' ranges).
        self._sessions = sessions if sessions is not None else [
            d.strftime("%Y-%m-%d") for d in pd.bdate_range("2024-04-01", "2024-04-30")]
        self._bars = bars_by_symbol or {}
        self._recorded = recorded_days_by_symbol or {}
        self._chain = chain
        self._latest_bar = latest_bar
        self.calls: list[dict] = []
        self.option_chain_at_calls: list[dict] = []

    def index_history(self, *, symbol, exchange, since_ist, until_ist):
        self.calls.append({"symbol": symbol, "exchange": exchange})
        return self._bars.get(symbol, [])

    def daily_bars(self, *, symbol, start, end, adjusted=False):
        if symbol == "NIFTY":  # the NSE session calendar (NIFTY 50's stored bars)
            return [{"date": d} for d in self._sessions if start <= d <= end]
        self.calls.append({"company": symbol, "start": start, "end": end})
        rows = [r for r in self._company.get(symbol, []) if start <= r["date"] <= end]
        return [{"close_adjusted": r["close"], **r} for r in rows] if adjusted else rows

    def recorded_index_days(self, *, symbol, exchange):
        return self._recorded.get(symbol, [])

    def bar_at(self, *, symbol, exchange, sim_now):
        return self._latest_bar

    # Explicit keywords, not **kwargs: a catch-all double accepts any call the loader makes and
    # so could never notice drift. `test_fake_signatures_match_the_real_stock_history` pins
    # every method here to the real one.
    def option_chain_at(
        self, *, underlying, exchange, spot, sim_now,
        expiry_date=None, strike_count=10, expiry_anchor=None,
    ):
        self.option_chain_at_calls.append({
            "underlying": underlying, "exchange": exchange, "spot": spot, "sim_now": sim_now,
            "expiry_date": expiry_date, "strike_count": strike_count,
            "expiry_anchor": expiry_anchor,
        })
        return self._chain


def _real_stock_history_class():
    """The real class, or skip: this file must still run in a standalone Vibe-Trading checkout."""
    try:
        from src.trade.stock_simulator_facade import FacadeHistory, sim_client

        sim_client()
    except Exception as exc:  # noqa: BLE001 - optional cross-repo dependency, same as the loader
        pytest.skip(f"trade_integrations not importable here: {exc}")
    return FacadeHistory


def _shape(fn):
    import inspect

    return [
        (p.name, p.kind, p.default is inspect.Parameter.empty)
        for p in inspect.signature(fn).parameters.values()
        if p.name != "self"
    ]


def test_fake_signatures_match_the_real_stock_history() -> None:
    """The hand-written fake stays (it keeps this file standalone), but it cannot drift:
    every method it defines must take exactly the real method's parameters — same names,
    same kinds, same required/optional split. A renamed or added parameter on the real
    `StockHistory` fails here instead of the loader breaking only in production
    ([[2026-09-07-coverage-sweep-test-double-stale-after-budget-change]])."""
    real = _real_stock_history_class()
    methods = [
        name for name, value in vars(_FakeStockHistory).items()
        if callable(value) and not name.startswith("_")
    ]
    assert methods, "no fake methods found"
    for name in methods:
        assert _shape(getattr(_FakeStockHistory, name)) == _shape(getattr(real, name)), name


def test_symbol_resolution() -> None:
    assert _resolve_symbol("RELIANCE.NS") == ("RELIANCE", "NSE")
    assert _resolve_symbol("500325.BO") == ("500325", "BSE")
    assert _resolve_symbol("NIFTY") == ("NIFTY", "NSE_INDEX")
    assert _resolve_symbol("BANKNIFTY") == ("BANKNIFTY", "NSE_INDEX")
    assert _resolve_symbol("SENSEX") == ("SENSEX", "BSE_INDEX")


def test_unavailable_when_no_stock_history(monkeypatch) -> None:
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: None)
    loader = DataLoader()
    assert loader.is_available() is False
    assert loader.fetch(["RELIANCE.NS"], "2024-04-01", "2024-04-02") == {}


def test_fetch_aggregates_1min_bars_into_daily_ohlcv(monkeypatch) -> None:
    bars = [
        _FakeBar("2024-04-01T09:15:00", "2024-04-01", 100, 101, 99, 100.2, 100),
        _FakeBar("2024-04-01T09:16:00", "2024-04-01", 100.2, 100.5, 100, 100.3, 50),
        _FakeBar("2024-04-02T09:15:00", "2024-04-02", 105, 106, 104, 105.5, 200),
    ]
    fake = _FakeStockHistory(
        bars_by_symbol={"NIFTY": bars},
        recorded_days_by_symbol={"NIFTY": ["2024-04-01", "2024-04-02"]},
    )
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    loader = DataLoader()
    assert loader.is_available() is True

    out = loader.fetch(["NIFTY"], "2024-04-01", "2024-04-02")
    assert "NIFTY" in out
    df = out["NIFTY"]
    assert_loader_contract(df, context="stock_simulator daily aggregate")
    assert list(df.columns) == ["open", "high", "low", "close", "volume"]
    assert df.index.name == "trade_date"
    assert len(df) == 2

    day1 = df.loc["2024-04-01"]
    assert day1["open"] == 100
    assert day1["high"] == 101
    assert day1["low"] == 99
    assert day1["close"] == 100.3
    assert day1["volume"] == 150

    day2 = df.loc["2024-04-02"]
    assert day2["open"] == 105
    assert day2["close"] == 105.5

    assert fake.calls[0]["symbol"] == "NIFTY"
    assert fake.calls[0]["exchange"] == "NSE_INDEX"


def test_company_reads_its_stored_daily_bars_not_the_tape(monkeypatch) -> None:
    """Trade D294: a company's daily frame is the close panel's bars; its 1-minute tape is never
    resampled (it holds only recorded sessions, and used to hold daily bars posing as 1-minute ones).
    A BSE listing is its own panel symbol."""
    rows = [
        {"date": "2024-04-01", "open": 100, "high": 101, "low": 99, "close": 100.3, "volume": 150, "source": "indmoney"},
        {"date": "2024-04-02", "open": 105, "high": 106, "low": 104, "close": 105.5, "volume": 200, "source": "indmoney"},
    ]
    fake = _FakeStockHistory(company_rows={"RELIANCE": rows, "500325.BO": rows[:1]})
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    out = DataLoader().fetch(["RELIANCE.NS", "500325.BO"], "2024-04-01", "2024-04-02")
    df = out["RELIANCE.NS"]
    assert list(df.columns) == ["open", "high", "low", "close", "volume"] and df.index.name == "trade_date"
    assert df.loc["2024-04-01", "close"] == 100.3 and df.loc["2024-04-02", "volume"] == 200
    assert "500325.BO" not in out  # one of two requested days: omitted, full range or nothing
    assert [c.get("company") for c in fake.calls] == ["RELIANCE", "500325.BO"]
    assert not any("exchange" in c for c in fake.calls)


def test_a_weekday_nse_holiday_is_not_a_missing_day(monkeypatch) -> None:
    """[[2026-09-24-backtest-loader-weekday-calendar]]: 2024-04-11 (Id-ul-Fitr) was an NSE weekday
    holiday. A range spanning it is full when the store holds every NSE session; with a weekday
    calendar both the company and the index were omitted and fell back to Yahoo."""
    sessions = ["2024-04-10", "2024-04-12"]
    rows = [{"date": d, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0, "source": "nselib"}
            for d in sessions]
    bars = [_FakeBar(f"{d}T09:15:00", d, 1, 1, 1, 1, 1) for d in sessions]
    fake = _FakeStockHistory(company_rows={"RELIANCE": rows}, bars_by_symbol={"NIFTY": bars},
                             recorded_days_by_symbol={"NIFTY": sessions}, sessions=sessions)
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    out = DataLoader().fetch(["RELIANCE.NS", "NIFTY"], "2024-04-10", "2024-04-12")
    assert set(out) == {"RELIANCE.NS", "NIFTY"}
    assert list(out["RELIANCE.NS"].index.strftime("%Y-%m-%d")) == sessions


def test_partial_coverage_omits_symbol(monkeypatch) -> None:
    """2024-04-01/02 are both business days; only one is recorded -> omit."""
    bars = [_FakeBar("2024-04-01T09:15:00", "2024-04-01", 100, 101, 99, 100, 10)]
    fake = _FakeStockHistory(
        bars_by_symbol={"NIFTY": bars},
        recorded_days_by_symbol={"NIFTY": ["2024-04-01"]},
    )
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    loader = DataLoader()

    out = loader.fetch(["NIFTY"], "2024-04-01", "2024-04-02")
    assert out == {}


def test_unsupported_interval_does_not_silently_fetch_daily(monkeypatch) -> None:
    fake = _FakeStockHistory()
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    loader = DataLoader()
    assert loader.fetch(["RELIANCE.NS"], "2024-04-01", "2024-04-02", interval="4H") == {}
    assert fake.calls == []


def test_fetch_option_chain_reshapes_flat_legs_to_nested() -> None:
    raw_chain = {
        "underlying": "NIFTY",
        "underlying_ltp": 22500.0,
        "expiry_date": "2024-04-25",
        "total_call_oi": 1000,
        "total_put_oi": 500,
        "source": "hf_replay",
        "chain": [
            {
                "strike": 22400.0,
                "ce_ltp": 150.0, "pe_ltp": 40.0,
                "ce_oi": 600, "pe_oi": 300,
                "ce_iv": 18.5, "pe_iv": 17.2,
                "ce_delta": 0.6, "pe_delta": -0.4,
                "ce_gamma": 0.001, "pe_gamma": 0.001,
                "ce_theta": -5.0, "pe_theta": -4.0,
                "ce_vega": 10.0, "pe_vega": 9.5,
            },
            {
                "strike": 22600.0,
                "ce_ltp": 60.0, "pe_ltp": 120.0,
                "ce_oi": 400, "pe_oi": 200,
                "ce_iv": 17.0, "pe_iv": 18.0,
                "ce_delta": 0.4, "pe_delta": -0.6,
                "ce_gamma": 0.001, "pe_gamma": 0.001,
                "ce_theta": -4.5, "pe_theta": -4.8,
                "ce_vega": 9.0, "pe_vega": 9.8,
            },
        ],
    }
    fake = _FakeStockHistory(chain=raw_chain)

    import backtest.loaders.stock_simulator_loader as loader_mod
    orig = loader_mod._ensure_stock_history
    loader_mod._ensure_stock_history = lambda: fake
    try:
        result = loader_mod.fetch_option_chain(
            underlying="NIFTY", exchange="NSE_INDEX", spot=22510.0, sim_now=None,
        )
    finally:
        loader_mod._ensure_stock_history = orig

    assert result is not None
    assert result["atm_strike"] == 22400.0 or result["atm_strike"] == 22600.0
    # 22510 is closer to 22400 (110 away) than 22600 (90 away) -> nearest is 22600
    assert result["atm_strike"] == 22600.0
    assert result["pcr"] == pytest.approx(500 / 1000)
    leg = result["chain"][0]
    assert set(leg.keys()) == {"strike", "ce", "pe"}
    assert leg["ce"]["ltp"] == 150.0
    assert leg["ce"]["iv"] == 18.5
    assert leg["ce"]["delta"] == 0.6
    assert leg["pe"]["oi"] == 300


class _FakeLatestBar:
    def __init__(self, close):
        self.close = close


# Options trade to 15:40 on this date (Trade D929), past the 15:30 cash close: the listing rolls at their close.
@pytest.mark.parametrize("clock, anchor_day", [("15:30", 27), ("15:39", 27), ("15:40", 28)])
def test_fetch_latest_option_chain_anchors_default_expiry_on_real_trading_date(monkeypatch, clock, anchor_day) -> None:
    """Regression test for the "resolved expiry is already in the past" bug: when
    `recorded_index_days`' latest day lags behind the real India trading date (recorder gap),
    `expiry_date=None`'s default "nearest expiry" must still be resolved against real
    "today" — not against the stale latest recorded day — see
    .claude/backlog/items/2026-08-27-india-chain-default-expiry-resolves-past-date.md."""
    import datetime as dt

    fake = _FakeStockHistory(
        recorded_days_by_symbol={"NIFTY": ["2026-08-19", "2026-08-25"]},
        latest_bar=_FakeLatestBar(close=24800.0),
        chain={"chain": [{"strike": 24800.0}], "expiry_date": "2026-09-01"},
    )
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)
    monkeypatch.setattr(
        "trade_integrations.dataflows.company_research.market.india_now",
        lambda: dt.datetime.fromisoformat(f"2026-08-27T{clock}:00+05:30"),
    )

    result = mod.fetch_latest_option_chain(underlying="NIFTY", exchange="NSE_INDEX")

    assert result is not None
    assert result["as_of"] == "2026-08-25"
    # From the 15:30 close today's contract has expired: the default rolls past it.
    assert fake.option_chain_at_calls[0]["expiry_anchor"] == dt.date(2026, 8, anchor_day)


def test_fetch_latest_option_chain_skips_anchor_when_expiry_date_given(monkeypatch) -> None:
    fake = _FakeStockHistory(
        recorded_days_by_symbol={"NIFTY": ["2026-08-25"]},
        latest_bar=_FakeLatestBar(close=24800.0),
        chain={"chain": [{"strike": 24800.0}], "expiry_date": "2026-08-25"},
    )
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)

    result = mod.fetch_latest_option_chain(
        underlying="NIFTY", exchange="NSE_INDEX", expiry_date="2026-08-25",
    )

    assert result is not None
    assert fake.option_chain_at_calls[0]["expiry_anchor"] is None


def test_a_split_is_not_a_fall_in_a_company_frame(monkeypatch) -> None:
    """Trade D297: a 1:5 split's print falls to a fifth; the backtest reads one share's value."""
    base = {"open": 500.0, "high": 505.0, "low": 495.0, "volume": 10.0, "source": "nselib"}
    rows = [{**base, "date": "2024-04-01", "close": 500.0, "close_adjusted": 500.0},
            {**base, "date": "2024-04-02", "close": 102.0, "close_adjusted": 510.0}]
    fake = _FakeStockHistory(company_rows={"RELIANCE": rows}, sessions=["2024-04-01", "2024-04-02"])
    monkeypatch.setattr(mod, "_ensure_stock_history", lambda: fake)

    frame = DataLoader().fetch(["RELIANCE.NS"], "2024-04-01", "2024-04-02")["RELIANCE.NS"]

    assert frame["close"].tolist() == [pytest.approx(100.0), 102.0]  # the latest close is the traded one
