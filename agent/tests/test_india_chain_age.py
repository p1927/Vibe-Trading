"""The recorded-archive chain says which session it is from, and no probabilities are priced off an old one
(.claude/backlog/items/2026-12-30-nifty-option-recommendations-correctness.md)."""

from __future__ import annotations

import json
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from src.tools import india_options_chain_tool as tool

_NOW = datetime(2026, 12, 23, 11, 0, tzinfo=ZoneInfo("Asia/Kolkata"))


def _data(monkeypatch, recorded_day: str) -> dict:
    monkeypatch.setattr(tool, "_listing_now", lambda _source: _NOW)
    monkeypatch.setattr(tool, "_lot_size_for", lambda *a, **k: 65)
    chain = {"underlying_ltp": 24100.0, "expiry_date": "2026-12-29", "as_of": recorded_day,
             "chain": [{"strike": 24100.0, "ce": {"ltp": 100.0}, "pe": {"ltp": 90.0}}]}
    return json.loads(tool._success("NIFTY", "stock_simulator", chain, underlying="NIFTY"))["data"]


def test_an_old_recorded_session_is_stamped_with_its_day_and_flagged(monkeypatch: pytest.MonkeyPatch) -> None:
    data = _data(monkeypatch, "2026-12-15")  # it was stamped with the read time, i.e. "now"
    assert data["as_of"].startswith("2026-12-15T15:30:00")
    assert data["stale"] is True and "2026-12-15" in data["stale_reason"]


@pytest.mark.parametrize("day", ["2026-12-22", "2026-12-23"])
def test_the_last_completed_or_running_session_is_not_stale(monkeypatch: pytest.MonkeyPatch, day: str) -> None:
    data = _data(monkeypatch, day)
    assert data["as_of"].startswith(day) and "stale" not in data


def test_missing_at_the_money_rows_explain_why_the_chain_is_unusable() -> None:
    stamp = tool._snapshot_stamp("stock_simulator", {"quality_flags": ["no_session_rows"]}, _NOW)
    assert stamp == {
        "as_of": _NOW.isoformat(),
        "stale": True,
        "stale_reason": "No recorded at-the-money option data for this expiry at the selected time.",
    }


def test_pop_overlay_refuses_a_stale_chain(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.api import india_options_routes as routes

    async def envelope(*_args):
        return {"data": {"stale": True, "stale_reason": "the latest recorded option chain is from 2026-12-15"}}

    monkeypatch.setattr(routes, "_fetch_india_chain_envelope", envelope)
    app = FastAPI()
    routes.register_india_options_routes(app, lambda: None)
    response = TestClient(app).get("/options/india/pop-overlay", params={"ticker": "NIFTY"})
    assert response.status_code == 502 and "2026-12-15" in response.json()["error"]


def test_a_replay_browses_no_chain_recorded_after_its_instant(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    import backtest.loaders.stock_simulator_loader as loader
    from trade_integrations.autonomous_agents import replay_clock

    asked = {}
    history = SimpleNamespace(
        recorded_index_days=lambda **_: ["2026-09-14", "2026-09-15", "2026-09-16"],
        bar_at=lambda **_: SimpleNamespace(close=24100.0),
    )
    monkeypatch.setattr(loader, "_ensure_stock_history", lambda: history)
    monkeypatch.setattr(replay_clock, "current_replay_as_of", lambda *_: _NOW.replace(month=9, day=15, hour=10))
    monkeypatch.setattr(loader, "fetch_option_chain", lambda **kw: asked.update(kw) or {})
    result = loader.fetch_latest_option_chain(underlying="NIFTY", exchange="NSE_INDEX")
    assert result["as_of"] == "2026-09-15"  # it served the 16th, a session the replay had not reached
    assert asked["sim_now"] == _NOW.replace(month=9, day=15, hour=10)
    assert asked["expiry_anchor"].isoformat() == "2026-09-15"
