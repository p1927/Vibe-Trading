"""The drain lists a running manual scoreboard recompute so a promotion waits for it instead of killing it."""

from __future__ import annotations

from datetime import datetime, timezone

from src.trade import scoreboard_refresh


def test_running_recompute_is_listed_and_finished_one_is_not(monkeypatch):
    started = datetime.now(timezone.utc)
    monkeypatch.setattr(scoreboard_refresh, "_JOB", {
        "job_id": "scoreboard-x", "state": "running", "started_at": started.isoformat(),
    })
    [job] = scoreboard_refresh.running_manual_jobs()
    assert job["id"] == "scoreboard-x" and job["status"] == "running"
    assert job["last_run_at"] == int(started.timestamp() * 1000)
    assert job["config"]["dispatch_timeout_ms"] >= 90 * 60 * 1000  # the measured 50 min run fits

    scoreboard_refresh._JOB["state"] = "done"
    assert scoreboard_refresh.running_manual_jobs() == []


def test_no_recompute_lists_nothing(monkeypatch):
    monkeypatch.setattr(scoreboard_refresh, "_JOB", {})
    assert scoreboard_refresh.running_manual_jobs() == []
