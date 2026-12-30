"""The recording card's "% of trading day recorded" counts what was recorded, not the hour it is."""

from datetime import datetime
from zoneinfo import ZoneInfo

from src.trade.recording_jobs import _session_pct_complete

IST = ZoneInfo("Asia/Kolkata")


def _job(start: datetime, end: datetime, cycles: int) -> dict:
    return {"status": "done", "created_at": start.isoformat(), "_finished_at": end.timestamp(),
            "result": {"cycles": cycles}}


def test_a_run_that_recorded_nothing_is_zero_and_a_late_start_is_not_the_morning():
    day = lambda h, m: datetime(2026, 12, 30, h, m, tzinfo=IST)  # noqa: E731
    assert _session_pct_complete(_job(day(16, 0), day(16, 0), 0)) == 0.0
    assert _session_pct_complete(_job(day(14, 0), day(15, 30), 9)) == 0.2308  # the option session runs to 15:45 from 7 December 2026
