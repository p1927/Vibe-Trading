"""The evening maintenance job takes both nightly backups, so another failing step must not pause it (Trade backlog 2026-12-30-backup-job-pauses-with-other-steps)."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.hub_calibration_jobs import register_default_hub_calibration_jobs
from src.scheduled_research.models import ScheduledResearchJob
from src.scheduled_research.store import ScheduledResearchJobStore

_ID = "hub-evening-maintenance"
_DAY_MS = 86_400_000


def _fail_nightly(store: ScheduledResearchJobStore, nights: int) -> int:
    calls = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal calls
        calls += job.id == _ID
        raise RuntimeError("steps.scenario_autogen: provider down")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, retry_base_delay_ms=0, retry_max_delay_ms=0)
        for _ in range(nights):
            await executor.tick(store.get(_ID).next_run_at + _DAY_MS)

    asyncio.run(scenario())
    return calls


def _registered(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ScheduledResearchJobStore:
    monkeypatch.setattr(
        "src.scheduled_research.hub_calibration_jobs.is_hub_calibration_scheduler_enabled", lambda: True
    )
    monkeypatch.setenv("STACK_PROFILE", "release")  # the job dispatches on release only
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    register_default_hub_calibration_jobs(store)
    return store


def test_a_failing_step_never_stops_the_backup_job(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = _registered(tmp_path, monkeypatch)

    assert _fail_nightly(store, 6) == 6
    saved = store.get(_ID)
    assert saved.paused is False and saved.consecutive_failures == 6


@pytest.mark.parametrize(
    ("reason", "resumed"),
    [("auto-paused: 3 consecutive dispatch failures (last: RuntimeError: x)", True), (None, False)],
)
def test_an_older_record_gets_the_threshold_and_only_a_failure_pause_is_lifted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reason: str | None, resumed: bool
) -> None:
    store = _registered(tmp_path, monkeypatch)
    old = store.get(_ID)
    old.config = {"job_type": "hub_evening_maintenance"}
    old.paused, old.auto_paused_reason = True, reason
    store.upsert(old)

    register_default_hub_calibration_jobs(store)

    assert store.get(_ID).paused is not resumed
    assert store.get(_ID).config["failure_threshold"] > 1000
