"""The nightly track scoreboard's walk-forward runs far longer than the index default budget (Trade)."""

from __future__ import annotations

from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.staleness import dispatch_timeout_ms_for, stale_running_ms_for


def test_the_scoreboard_has_room_for_its_measured_run():
    job = ScheduledResearchJob(
        id="nifty-track-scoreboard-refresh", prompt="p", schedule="45 20 * * 1-5", next_run_at=0,
        status=JobStatus.PENDING, created_at=0, config={"job_type": "index_track_scoreboard"},
    )
    assert dispatch_timeout_ms_for(job) == 90 * 60 * 1000  # measured 50 min (3002 s) over 730 days
    assert stale_running_ms_for(job) > dispatch_timeout_ms_for(job)
