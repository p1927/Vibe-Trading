"""A user's Cancel of the scheduled scoreboard job is recorded cancelled, never a failed run."""
import asyncio

from src.scheduled_research import index_jobs
from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.pause_control import cancel_running_job
from src.scheduled_research.store import ScheduledResearchJobStore
from src.trade import scoreboard_refresh
from trade_integrations.dataflows.index_research import pipeline_cancel as pc
from trade_integrations.dataflows.index_research.prediction_algorithms.evaluator import walk_forward


def test_cancelled_scoreboard_run_is_not_a_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(pc, "_jobs_root", lambda: tmp_path / "flags")
    monkeypatch.setattr(scoreboard_refresh, "history_days", lambda key, days: days)
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    job = ScheduledResearchJob(id="sb", prompt="x", schedule="0 1 * * *",
                               config={"job_type": index_jobs.JOB_TYPE_INDEX_TRACK_SCOREBOARD})
    job.next_run_at = 0
    store.upsert(job)

    def walk(**_):
        cancel_running_job("sb", store=store)  # the user presses Cancel mid-run
        pc.check_pipeline_cancel()

    monkeypatch.setattr(walk_forward, "run_track_walk_forward", walk)
    monkeypatch.setattr(walk_forward, "run_strategy_walk_forward", lambda **_: None)
    monkeypatch.setattr(walk_forward, "run_factor_group_walk_forward", lambda **_: None)

    ex = ScheduledResearchExecutor(store, dispatch=index_jobs.dispatch_index_job)
    asyncio.run(ex._run_job(store.get("sb"), 1_000))
    s = store.get("sb")
    assert (s.execution_result, s.consecutive_failures) == ("cancelled", 0), (s.status, s.last_error)
