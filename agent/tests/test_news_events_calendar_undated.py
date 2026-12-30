"""The calendar route serves recently reported undated claims beside a week that has not ended."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient

import api_server

_BRIDGE = "trade_integrations.dataflows.news_hub_bridge."


def _events(start: str, end: str) -> tuple[list[str], dict]:
    now = datetime.now(timezone.utc)
    rows = [
        {"date": "", "event": "fresh claim", "source_event_ids": ["new"]},
        {"date": "", "event": "stale claim", "source_event_ids": ["old"]},
        {"date": start, "event": "dated", "source_event_ids": ["old"]},
    ]
    articles = [
        {"event_id": "new", "first_seen_at": (now - timedelta(days=2)).isoformat()},
        {"event_id": "old", "first_seen_at": (now - timedelta(days=40)).isoformat()},
    ]
    asked: dict = {}

    def fake_rows(**kwargs):
        asked.update(kwargs)
        return rows

    with patch(_BRIDGE + "list_extracted_future_events", side_effect=fake_rows), patch(
        _BRIDGE + "query_verified_news", return_value=articles
    ):
        res = TestClient(api_server.app, client=("127.0.0.1", 50000)).get(
            f"/trade/hub/news-events/calendar?start={start}&end={end}"
        )
    assert res.status_code == 200, res.text
    return [e["event"] for e in res.json()["events"]], asked


def test_the_current_week_lists_only_recently_reported_undated_claims() -> None:
    today = datetime.now(timezone.utc).date()
    names, asked = _events((today - timedelta(days=3)).isoformat(), (today + timedelta(days=3)).isoformat())
    assert asked["include_undated"] is True
    assert names == ["fresh claim", "dated"]


def test_a_past_week_lists_no_undated_claims() -> None:
    names, _ = _events("2020-01-06", "2020-01-12")
    assert names == ["dated"]


def test_only_a_confirmed_date_is_served_as_a_date() -> None:
    rows = [
        {"date": "2026-12-28", "event": status, "verification_status": status}
        for status in ("fact_check_confirmed", "calendar_corroborated", "single_source_unverified",
                       "fact_check_unconfirmed", "multi_source", "near_calendar_match")
    ]
    with patch(_BRIDGE + "list_extracted_future_events", return_value=rows), patch(
        _BRIDGE + "query_verified_news", return_value=[]
    ):
        res = TestClient(api_server.app, client=("127.0.0.1", 50000)).get("/trade/hub/news-events/calendar")
    assert res.status_code == 200, res.text
    served = {e["event"]: (e["date"], e["candidate_date"]) for e in res.json()["events"]}
    assert served.pop("fact_check_confirmed") == served.pop("calendar_corroborated") == ("2026-12-28", "")
    assert set(served.values()) == {("", "2026-12-28")}


def test_a_failing_date_check_or_drafting_job_is_said(tmp_path, monkeypatch) -> None:
    from src.scheduled_research import store as store_module
    from src.scheduled_research.models import ScheduledResearchJob

    store = store_module.ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    monkeypatch.setattr(store_module, "default_store", lambda: store)

    def message() -> str:
        with patch(_BRIDGE + "list_extracted_future_events", return_value=[]), patch(
            _BRIDGE + "query_verified_news", return_value=[]
        ):
            res = TestClient(api_server.app, client=("127.0.0.1", 50000)).get("/trade/hub/news-events/calendar")
        assert res.status_code == 200, res.text
        return res.json()["message"]

    assert message() == ""
    for job_id in ("nifty-hub-news-entity-maintenance-slow", "hub-evening-maintenance"):
        store.create(ScheduledResearchJob(id=job_id, prompt="x", schedule="1000", next_run_at=0, created_at=0,
                                          consecutive_failures=2))
    assert "web-checks event dates failed its last 2" in message()
    assert "drafts event scenarios failed its last 2" in message()
