"""NSE/BSE paper accounts: symbols, fees, IST sessions, T+1 and circuit band."""

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pandas as pd
import pytest

from backtest.engines.india_equity import IndiaEquityEngine
from src.paper.calendar import PROBES, execution_time, session
from src.paper.fees import calculate, snapshot
from src.paper.fill import decide
from src.paper.ledger import Ledger
from src.paper.orders import submit
from src.paper.prices import Bar, Instrument, InstrumentError, Prices, normalize
from src.paper.settle import settle

SHARE = Instrument("RELIANCE.NS", "in", "INR", None, False)


def test_symbols_and_session():
    assert normalize("reliance.ns") == ("RELIANCE.NS", "in")
    assert normalize("M&M.NS") == ("M&M.NS", "in")
    assert normalize("500325.BO") == ("500325.BO", "in")
    assert normalize("AAPL") == ("AAPL.US", "us")
    with pytest.raises(InstrumentError):
        normalize("RELIANCE.XX")
    current = session("in", date(2026, 12, 28))
    assert (current.opens.hour, current.opens.minute) == (3, 45)  # 09:15 IST
    assert (current.closes.hour, current.closes.minute) == (10, 0)  # 15:30 IST
    assert session("in", date(2026, 12, 25)) is None  # Christmas
    # Past calendar coverage the session is tentative, not invented as confirmed.
    assert session("in", date(2027, 3, 1)).scheduled is False
    # After 15:00 IST the closing average is already forming: next open.
    late = execution_time("in", datetime(2026, 12, 28, 9, 40, tzinfo=UTC))
    assert (late.session.day, late.phase) == (date(2026, 12, 29), "open")


@pytest.mark.parametrize("side,direction,is_open", [("buy", 1, True), ("sell", 1, False)])
def test_paper_fee_equals_backtest_engine(side, direction, is_open):
    params = snapshot("engine", "in", {})
    fee = calculate(params, "in", date(2026, 12, 28), side, 100, Decimal("2500"))
    engine = IndiaEquityEngine({})
    assert float(fee.total) == pytest.approx(engine.calc_commission(100, 2500.0, direction, is_open), abs=0.005)
    assert fee.breakdown["stt"] == Decimal("250")


def test_circuit_band_and_tick():
    previous = Bar(date(2026, 12, 24), *map(Decimal, ("100", "100", "100", "100", "10")), "t")
    locked = Bar(date(2026, 12, 28), *map(Decimal, ("120", "120", "120", "120", "10")), "t")
    assert decide(SHARE, "buy", "open", None, locked, previous).reason == "limit_up"
    assert decide(SHARE, "sell", "open", None, locked, previous).price == Decimal("120")


def test_order_settles_in_inr_and_delivery_is_t_plus_1(tmp_path):
    days = [date(2026, 12, 23), date(2026, 12, 24), date(2026, 12, 28), date(2026, 12, 29)]

    def fetch(codes, **_):
        frame = pd.DataFrame(
            [dict(trade_date=d.isoformat(), open=100.0, high=101.0, low=99.0, close=100.5, volume=1000)
             for d in days]
        ).set_index("trade_date")
        frame.attrs["adjustment"] = "raw"
        return {**{c: frame for c in codes}, "_provenance": {c: {"source": "fixture"} for c in codes}}

    def metadata(symbol, market, deadline):
        return Instrument(symbol, market, "INR", None, symbol == PROBES["in"])

    submitted = datetime(2026, 12, 28, 2, 0, tzinfo=UTC)  # 07:30 IST
    with Ledger.open(tmp_path / "paper.db") as ledger:
        account = ledger.create("India", "INR", 100000, submitted - timedelta(minutes=1), request_id="in-1")
        prices = Prices(ledger, fetch)
        bought = submit(ledger, prices, account, symbol="RELIANCE.NS", side="buy", qty=10,
                        client_order_id="b1", as_of=submitted, metadata=metadata)
        assert bought.status == "open", bought.reason
        assert settle(ledger, prices, account, datetime(2026, 12, 28, 12, tzinfo=UTC)).status == "settled"
        position = ledger.connection.execute("SELECT * FROM positions").fetchone()
        assert (position["qty"], position["currency"], position["restricted_on"]) == (10, "INR", "2026-12-28")
        fill = ledger.connection.execute("SELECT * FROM fills").fetchone()
        assert Decimal(fill["price"]) == 100
        assert ledger.cash(account, "INR") == Decimal(100000) - 1000 - Decimal(fill["fee"])


def test_daily_strategy_binds_and_trades_in_inr(tmp_path, monkeypatch):
    import json

    from src.paper.binding import prepare

    monkeypatch.setenv("VIBE_TRADING_HOME", str(tmp_path))
    run = tmp_path / "runs" / "india"
    (run / "code").mkdir(parents=True)
    (run / "code/signal_engine.py").write_text(
        "class SignalEngine:\n"
        "    def generate(self, data_map):\n"
        "        return {c: (f['close'] > 10).astype(float) for c, f in data_map.items()}\n"
    )
    (run / "config.json").write_text(json.dumps(
        {"start_date": "2026-12-23", "end_date": "2026-12-23", "codes": ["TCS.NS"], "in_dp_charge": 15.34}
    ))

    def fetch(**kwargs):
        frame = pd.DataFrame(
            [dict(date=d, open=100, high=100, low=100, close=100, volume=1000)
             for d in ("2026-12-23", "2026-12-24", "2026-12-28")
             if kwargs["start_date"] <= d <= kwargs["end_date"]]
        )
        frame.attrs["adjustment"] = "raw"
        return {**{c: frame for c in kwargs["codes"]},
                "_provenance": {c: {"source": "fixture"} for c in kwargs["codes"]}}

    start = datetime(2026, 12, 23, 14, tzinfo=UTC)
    with Ledger.open(tmp_path / "paper.db") as ledger:
        prices = Prices(ledger, fetch)
        opening = prepare(prices, run, start, metadata=lambda s, m, d: Instrument(s, m, "INR", None, False))
        assert opening.differences["market"] == "in"
        assert opening.differences["backtest_slippage"] == 0.001
        account = ledger.create("Strategy", "INR", 100000, start, request_id="s", opening=opening)
        overrides = ledger.account(account)["fee_overrides"]
        assert json.loads(overrides)["in"] == {"in_dp_charge": "15.34"}
        result = settle(ledger, prices, account, datetime(2026, 12, 24, 12, tzinfo=UTC))
        assert result.status == "settled", result
        fill = ledger.connection.execute("SELECT * FROM fills").fetchone()
        assert fill["session_date"] == "2026-12-24" and fill["qty"] > 900


def test_yahoo_bonus_issue_is_booked_in_native_shares(monkeypatch):
    from backtest.loaders import yahoo_client
    from src.paper.corporate import yahoo_history

    def stamp(day):
        return int(datetime(2026, 12, day, 4, tzinfo=UTC).timestamp())

    def chart(symbol, *, meta_out, **_):
        meta_out.update(symbol=symbol, events={"splits": {"x": dict(date=stamp(28), numerator=2, denominator=1)}})
        rows = [dict(trade_date=stamp(d), open=50, high=50, low=50, close=50, volume=200) for d in (24, 28)]
        return rows, "INR"

    monkeypatch.setattr(yahoo_client, "get_chart", chart)
    bars, events = yahoo_history("INFY.NS", "in", date(2026, 12, 24), date(2026, 12, 28),
                                 datetime(2026, 12, 29, tzinfo=UTC))
    assert (bars[date(2026, 12, 24)].close, bars[date(2026, 12, 28)].close) == (100, 50)
    assert events == {date(2026, 12, 28): (2, 0)}
