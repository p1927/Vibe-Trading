"""A collection job that slept through several slots says so on its record and in the issue ledger."""

from __future__ import annotations

import asyncio

from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.run_outcome import LAST_RESULT_CONFIG_KEY
from src.scheduled_research.store import ScheduledResearchJobStore

_DAY = 24 * 60 * 60 * 1000


def _run(tmp_path, monkeypatch, *, job_type: str, overdue_ms: int, ran_before: bool = True):
    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    now = 1_800_000_000_000
    store.create(
        ScheduledResearchJob(
            id="snap", prompt="snapshot", schedule=str(_DAY), next_run_at=now - overdue_ms,
            status=JobStatus.PENDING, created_at=0, config={"job_type": job_type},
            last_run_at=now - overdue_ms - _DAY if ran_before else None,
        )
    )

    async def dispatch(job):
        return None

    asyncio.run(ScheduledResearchExecutor(store, dispatch, now_fn=lambda: now).tick(now))
    return store.get("snap"), [e for e in events if e["event"] == "scheduled_runs_missed"], now


def test_missed_days_are_recorded_and_raised(tmp_path, monkeypatch) -> None:
    job, issues, now = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=3 * _DAY + 5)

    assert job.status == JobStatus.COMPLETED
    assert job.config["_missed_runs"] == {"count": 3, "from": now - 3 * _DAY - 5, "until": now}
    assert issues[0]["level"] == "error"
    assert "3 scheduled run(s)" in issues[0]["detail"]["message"]


def test_a_late_run_with_no_later_slot_gone_is_not_a_gap(tmp_path, monkeypatch) -> None:
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=_DAY // 2)

    assert "_missed_runs" not in job.config and not issues


def test_a_job_that_never_ran_has_no_missed_runs(tmp_path, monkeypatch) -> None:
    """Fresh install: the executor stays paused after boot until a human resumes it; nothing was "missed" yet."""
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=3 * _DAY, ran_before=False)

    assert job.status == JobStatus.COMPLETED
    assert "_missed_runs" not in job.config and not issues


def test_non_collection_jobs_are_not_reported(tmp_path, monkeypatch) -> None:
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="options_position_monitor", overdue_ms=3 * _DAY)

    assert "_missed_runs" not in job.config and not issues


def test_a_skipped_run_is_rolled_up_as_skipped(tmp_path, monkeypatch) -> None:
    rollups: list = []
    monkeypatch.setattr(
        "trade_integrations.observability.emitter.emit_job_rollup", lambda rollup, **_: rollups.append(rollup)
    )
    monkeypatch.setattr("trade_integrations.observability.emitter.emit", lambda *a, **k: None)
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    store.create(
        ScheduledResearchJob(
            id="snap", prompt="snapshot", schedule=str(_DAY), next_run_at=1, status=JobStatus.PENDING,
            created_at=0, config={"job_type": "oi_snapshot"},
        )
    )

    async def dispatch(job):
        job.config[LAST_RESULT_CONFIG_KEY] = {"skipped": True, "reason": "session_running"}

    asyncio.run(ScheduledResearchExecutor(store, dispatch, now_fn=lambda: 2).tick(2))

    assert [r.status for r in rollups] == ["skipped"]
    assert not rollups[0].silent_failure()
