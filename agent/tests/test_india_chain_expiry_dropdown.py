"""The Options Lab India chain dropdown lists only contracts that have not expired, for every source."""

from __future__ import annotations

import datetime as dt

import pytest

from src.tools import india_options_chain_tool as tool


@pytest.mark.parametrize(
    "source, listed, clock, expected",
    [
        # The recorded archive spells ISO and keeps every past contract.
        ("stock_simulator", ["2026-12-22", "2026-12-29", "2027-01-05"], "15:29", ["2026-12-29", "2027-01-05"]),
        ("stock_simulator", ["2026-12-22", "2026-12-29", "2027-01-05"], "15:30", ["2027-01-05"]),
        # OpenAlgo spells DD-MMM-YY, and its order is not chronological.
        ("openalgo", ["05-JAN-27", "29-DEC-26"], "09:30", ["2026-12-29", "2027-01-05"]),
    ],
)
def test_dropdown_expiries_are_upcoming_iso(monkeypatch, source, listed, clock, expected) -> None:
    monkeypatch.setattr(
        "trade_integrations.stock_simulator.client.StockSimulatorClient.get_recorded_option_expiries",
        lambda self, **_: {"data": listed},
    )
    monkeypatch.setattr("trade_integrations.openalgo.market_data.fetch_option_expiry_dates", lambda *_, **__: listed)
    monkeypatch.setattr(
        "trade_integrations.dataflows.company_research.market.india_now",
        lambda: dt.datetime.fromisoformat(f"2026-12-29T{clock}:00+05:30"),
    )
    assert tool._fetch_expiries(source, "NIFTY", "NSE_INDEX") == expected


def test_replay_dropdown_rolls_on_the_replayed_day(monkeypatch) -> None:
    """The recorded archive is read on the replayed instant: the wall clock dropped every replayed expiry."""
    monkeypatch.setattr(
        "trade_integrations.stock_simulator.client.StockSimulatorClient.get_recorded_option_expiries",
        lambda self, **_: {"data": ["2024-08-15", "2024-08-22", "2024-08-29"]},
    )
    monkeypatch.setattr(
        "trade_integrations.autonomous_agents.replay_clock.current_replay_as_of",
        lambda market="IN": dt.datetime.fromisoformat("2024-08-21T05:00:00+00:00"),
    )
    assert tool._fetch_expiries("stock_simulator", "NIFTY", "NSE_INDEX") == ["2024-08-22", "2024-08-29"]
