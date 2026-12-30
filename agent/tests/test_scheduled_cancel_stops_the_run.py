"""Cancel on a running scheduled job must reach the run, not only the job record (Prediction tab)."""

from __future__ import annotations

import pytest

from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.pause_control import cancel_running_job
from src.scheduled_research.store import ScheduledResearchJobStore
from trade_integrations.dataflows.index_research import pipeline_cancel as pc


def test_cancel_raises_the_flag_the_running_dispatch_polls(tmp_path, monkeypatch):
    monkeypatch.setattr(pc, "_jobs_root", lambda: tmp_path / "flags")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    job = ScheduledResearchJob(id="nifty-index-plan-refresh", prompt="x", schedule="0 1 * * *", config={})
    store.upsert(job)
    store.update_run_state(job.id, status=JobStatus.RUNNING)

    cancel_running_job(job.id, store=store)

    pc.set_pipeline_job_id(job.id)
    try:
        with pytest.raises(pc.PipelineCancelledError):
            pc.check_pipeline_cancel()
    finally:
        pc.set_pipeline_job_id(None)


def test_a_cancelled_run_is_not_recorded_completed(tmp_path):
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    job = ScheduledResearchJob(id="j", prompt="x", schedule="0 1 * * *", config={})
    store.upsert(job)
    job = store.get("j")
    executor = ScheduledResearchExecutor(store, dispatch=lambda _job: None)

    executor._finish_run(job, None, 1_000, was_cancelled=True)

    saved = store.get("j")
    assert (saved.status, saved.execution_result) == (JobStatus.PENDING, "cancelled")
