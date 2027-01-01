"""Every failed scheduled run must leave `failure_kind` and `consecutive_failures` set.

D32's failed-jobs check (`.claude/check_dev_ports.py`) reads only those two fields. Regression for
.claude/backlog/items/2026-09-11-job-errors-recorded-as-success.md. Four paths recorded a failed
run as success, or not at all:

(a) stale-watchdog recovery reset the job to PENDING with no failure. The real timeout's own
    failure write was then refused, because the record was no longer RUNNING. Two job types also
    had a watchdog window shorter than their dispatch timeout.
(b) a resume kept an old `last_error`, and the next run's start did not clear it.
(c) shutdown/boot recovery marked no failure, and wrote its note only when `last_error` was empty.
(d) the eval handlers returned `had_errors: True` instead of raising, so the run was `completed`.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from src.scheduled_research import dst_eval_jobs, index_jobs
from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.lifecycle import recover_persisted_scheduler_jobs
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.executor import is_due
from src.scheduled_research.pause_control import cancel_running_job, set_job_enabled
from src.scheduled_research.run_outcome import JobRunHadErrorsError
from src.scheduled_research.staleness import dispatch_timeout_ms_for, stale_running_ms_for
from src.scheduled_research.store import ScheduledResearchJobStore

OLD_ERROR = "MlflowException: Detected out-of-date database schema (found version b7e2c1a4d9f3)"


@pytest.fixture(autouse=True)
def _isolated_cancel_root(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    # The dispatchers bind a job-scoped cancel flag under TRADE_STACK_ROOT/log; keep it in tmp.
    monkeypatch.setenv("TRADE_STACK_ROOT", str(tmp_path))


def _store(tmp_path: Path) -> ScheduledResearchJobStore:
    return ScheduledResearchJobStore(path=tmp_path / "jobs.json")


def _job(job_id: str = "job-1", **fields) -> ScheduledResearchJob:
    fields.setdefault("status", JobStatus.PENDING)
    fields.setdefault("schedule", "1000")
    fields.setdefault("next_run_at", 0)
    fields.setdefault("config", {})
    return ScheduledResearchJob(id=job_id, prompt="p", created_at=0, **fields)


async def _ok(job: ScheduledResearchJob) -> None:
    return None


def _assert_recorded_failure(saved: ScheduledResearchJob, *, streak: int, error_contains: str) -> None:
    assert saved.status == JobStatus.PENDING
    assert saved.failure_kind == "dispatch"
    assert saved.consecutive_failures == streak
    assert error_contains in (saved.last_error or "")
    assert OLD_ERROR not in (saved.last_error or ""), "an older run's error survived"


# --- (a) stale watchdog -------------------------------------------------------------------------


def test_stale_watchdog_recovery_records_the_run_as_failed(tmp_path: Path) -> None:
    store = _store(tmp_path)
    job = _job(status=JobStatus.RUNNING, last_run_at=1000, last_error=OLD_ERROR,
               config={"job_type": "index_calibration"})
    store.upsert(job)
    executor = ScheduledResearchExecutor(store, _ok)

    now = 1000 + stale_running_ms_for(job) + 1
    assert executor.recover_stale_running(now) == 1
    _assert_recorded_failure(store.get("job-1"), streak=1, error_contains="stale")


def test_startup_recovery_records_the_interrupted_run_as_failed(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.RUNNING, last_run_at=1000, consecutive_failures=1,
                      failure_kind="dispatch", last_error=OLD_ERROR))
    executor = ScheduledResearchExecutor(store, _ok)

    assert executor.recover_stale_running(2000, startup=True) == 1
    _assert_recorded_failure(store.get("job-1"), streak=1, error_contains="executor start")


@pytest.mark.parametrize(
    ("job_type", "schedule"),
    [("index_plan_refresh", "60000"), ("autonomous_agent_watch", "60000"), ("hub_news_ingest", "1000")],
)
def test_watchdog_never_fires_before_the_dispatch_timeout(job_type: str, schedule: str) -> None:
    """Both short-window types used to return early, unfloored. A 60 s watch got a 120 s stale
    window against its 5-minute timeout, so the watchdog recovered it mid-run."""
    job = _job(schedule=schedule, config={"job_type": job_type})
    assert stale_running_ms_for(job) > dispatch_timeout_ms_for(job)


# --- (b) stale last_error -----------------------------------------------------------------------


def test_a_resumed_jobs_old_error_does_not_survive_into_its_next_run(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(consecutive_failures=3, failure_kind="dispatch", last_error=OLD_ERROR,
                      paused=True, auto_paused_reason="auto-paused: 3 consecutive dispatch failures"))
    set_job_enabled("job-1", True, store=store)
    # Resume keeps the error as history (deliberate; see test_scheduled_research_lifecycle).
    assert store.get("job-1").last_error == OLD_ERROR
    assert store.get("job-1").failure_kind is None

    seen_while_running: list[str | None] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        seen_while_running.append(store.get(job.id).last_error)

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(1500))

    assert seen_while_running == [None], "the resumed job's old error was written back with RUNNING"
    saved = store.get("job-1")
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_error is None and saved.failure_kind is None and saved.consecutive_failures == 0


def test_a_live_failures_error_stays_visible_while_the_retry_runs(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(consecutive_failures=1, failure_kind="dispatch",
                      last_error="TimeoutError: dispatch timed out after 1800000ms"))
    seen: list[str | None] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        seen.append(store.get(job.id).last_error)

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(1500))
    assert seen == ["TimeoutError: dispatch timed out after 1800000ms"]
    assert store.get("job-1").last_error is None, "a successful run must clear last_error"


# --- (c) shutdown / boot recovery ---------------------------------------------------------------


def test_executor_shutdown_recovery_records_a_failure_over_an_older_error(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.RUNNING, next_run_at=10, last_error=OLD_ERROR))
    executor = ScheduledResearchExecutor(store, _ok)

    assert executor.recover_all_running_on_shutdown(5000) == 1
    _assert_recorded_failure(store.get("job-1"), streak=0, error_contains="recovered on executor shutdown")


@pytest.mark.parametrize(
    ("mode", "reason"),
    [("all_running", "recovered on stack shutdown"), ("stale", "recovered on stack boot (stale running)")],
)
def test_stack_recovery_records_a_failure_over_an_older_error(tmp_path: Path, mode: str, reason: str) -> None:
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.RUNNING, last_run_at=1, last_error=OLD_ERROR))

    assert recover_persisted_scheduler_jobs(store, mode=mode, reason=reason, auto_pause=True) == 1
    _assert_recorded_failure(store.get("job-1"), streak=0, error_contains=reason)


# --- (d) handler summaries that report had_errors -----------------------------------------------


def test_news_eval_had_errors_is_a_failed_run_end_to_end(tmp_path: Path, monkeypatch) -> None:
    """The exact release shape: the handler swallows the MLflow error into its summary."""
    monkeypatch.setattr(
        index_jobs, "run_news_quality_eval_job",
        lambda config: {"status": "error", "error": "No Experiment with id=2 exists", "had_errors": True},
    )
    store = _store(tmp_path)
    store.upsert(_job("nifty-news-quality-eval", config={"job_type": "news_quality_eval"}))

    async def dispatch(job: ScheduledResearchJob) -> None:
        index_jobs.dispatch_index_job_sync(job)

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(1500))

    saved = store.get("nifty-news-quality-eval")
    assert saved.status == JobStatus.PENDING
    assert saved.failure_kind == "dispatch"
    assert saved.consecutive_failures == 1
    assert "No Experiment with id=2 exists" in saved.last_error
    assert "JobRunHadErrorsError" in saved.last_error
    # The failing run's own summary is kept, not the previous run's.
    assert (saved.last_result_summary or {}).get("status") == "error"


def test_news_eval_partial_or_ok_summary_is_not_a_failure(monkeypatch) -> None:
    for summary in ({"status": "ok"}, {"status": "partial", "skipped_case_count": 2}):
        monkeypatch.setattr(index_jobs, "run_news_quality_eval_job", lambda config, s=summary: s)
        index_jobs.dispatch_index_job_sync(_job(config={"job_type": "news_quality_eval"}))


def test_dst_eval_had_errors_raises_with_each_sub_evals_error(monkeypatch) -> None:
    monkeypatch.setattr(
        dst_eval_jobs, "run_index_research_eval_job",
        lambda config: {
            "status": "error",
            "had_errors": True,
            "results": {
                "extractor": {"status": "error", "error": "Detected out-of-date database schema"},
                "prediction_ledger": {"status": "ok"},
            },
        },
    )
    job = _job("dst-eval-index-research", config={"job_type": "index_research_eval"})
    with pytest.raises(JobRunHadErrorsError, match="extractor: Detected out-of-date database schema"):
        dst_eval_jobs.dispatch_dst_eval_job_sync(job)
    summary = job.config["_last_result_summary"]
    assert summary["had_errors"] is True
    assert summary["results"]["extractor"]["status"] == "error"
    assert summary["results"]["prediction_ledger"] == {"status": "ok"}


def test_dst_eval_ok_summary_is_not_a_failure(monkeypatch) -> None:
    monkeypatch.setattr(dst_eval_jobs, "run_recorder_dst_job", lambda config: {"status": "ok", "had_errors": False})
    job = _job("dst-eval-recorder-dst", config={"job_type": "recorder_dst"})
    dst_eval_jobs.dispatch_dst_eval_job_sync(job)
    assert job.config["_last_result_summary"]["status"] == "ok"


def test_dst_lite_job_runs_every_other_declared_dst_marker_with_sockets_blocked(monkeypatch) -> None:
    """The `dst_lite` job's markers come from Trade's pyproject.toml (the one list), so none of
    the six DST-lite markers excluded from the default run is left without a scheduled home."""
    from src.trade.hub_bridge import trade_repo_root

    markers = dst_eval_jobs.dst_lite_markers(trade_repo_root())
    assert {"autonomous_agents_dst", "watch_registry_dst", "execution_advisor_dst", "sim_clock_dst",
            "news_impact_engine_dst", "news_resolver_dst"} <= set(markers)
    assert "recorder_dst" not in markers  # it keeps its own job

    seen = {}
    monkeypatch.setattr(dst_eval_jobs, "_run_pytest",
                        lambda label, args, timeout: seen.update(args=args) or {"status": "error", "had_errors": True})
    job = _job("dst-eval-dst-lite", config={"job_type": "dst_lite"})
    with pytest.raises(JobRunHadErrorsError):
        dst_eval_jobs.dispatch_dst_eval_job_sync(job)
    assert seen["args"][seen["args"].index("-m") + 1] == " or ".join(markers)
    assert "--disable-socket" in seen["args"]



def test_a_failed_pytest_run_says_why_in_last_error(monkeypatch) -> None:
    """A dst-eval pytest run's failure lines reach `last_error` (it read "no error detail in the
    summary": the tails were in the summary but `run_error_detail` reads `error`)."""
    import subprocess

    out = ("....F\n=========================== short test summary info ============================\n"
           "FAILED tests/test_recorder_dst_lite.py::test_no_category_silently_starved - assert 3 == 4\n"
           "!!!!!!!!!!!!!!!!!!! Interrupted: 5 errors during collection !!!!!!!!!!!!!!!!!!!!\n")
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 1, out, ""))
    job = _job("dst-eval-recorder-dst", config={"job_type": "recorder_dst"})
    with pytest.raises(JobRunHadErrorsError, match="test_no_category_silently_starved - assert 3 == 4"):
        dst_eval_jobs.dispatch_dst_eval_job_sync(job)
    assert "Interrupted: 5 errors during collection" in job.config["_last_result_summary"]["error"]

    usage = "ERROR: usage: python -m pytest [options] [file_or_dir]\nERROR: unrecognized arguments: --x\n"
    detail = dst_eval_jobs.pytest_failure_detail(4, "", usage)
    assert detail.startswith("pytest exit 4: ") and "unrecognized arguments: --x" in detail
    assert dst_eval_jobs.pytest_failure_detail(1, "", "Segmentation fault\n") == "pytest exit 1: Segmentation fault"

# --- D86 (2026-09-17 revision): every index_jobs branch now fails loud -------------------------
#
# The maintainer originally decided (D86, 2026-09-16) that whether a given branch's `had_errors`
# counts as a job failure would be a per-branch judgment call, deliberately not a blanket rule.
# That was revisited on 2026-09-17: silently recording `status: completed` for a run that reported
# errors gives a false sense of things being fine, so EVERY branch now raises
# `JobRunHadErrorsError` on `had_errors` (or a bare `status == "error"` with no `had_errors` key at
# all -- a second, inconsistent convention a few handlers used instead, e.g.
# constituent-volume-snapshot's "no active broker session" path). This makes failure always
# visible (`failure_kind`, `consecutive_failures`, `last_error`, UI/logs) and auto-pause-eligible
# by default. What stays a per-branch decision, per the revised D86, is whether a job type should
# ALSO get an exemption from auto-pause for well-evidenced, genuinely routine partial-vendor noise
# -- the way `hub_news_ingest`'s `barren_collection` already is. No branch has been given that
# exemption yet; it is added only when real evidence shows a job type is being wrongly auto-paused
# for routine noise, not speculatively. See
# .claude/backlog/items/2026-09-11-index-job-handlers-ignore-had-errors.md and docs/DECISIONS.md.


@pytest.mark.parametrize(
    ("job_type", "handler_name"),
    [
        ("index_calibration", "run_index_calibration_job"),
        ("forecast_platform_retrain", "run_forecast_platform_retrain_job"),
        ("quantile_forecast_ledger_push", "run_quantile_forecast_ledger_push_job"),
        ("company_research_archive", "run_company_research_archive_job"),
        ("index_prediction_post_close", "run_index_prediction_post_close_job"),
        ("hub_news_entity", "run_hub_news_entity_job"),
        ("stock_history_coverage_sweep", "run_stock_history_coverage_sweep_job"),
        ("global_macro_eod_refresh", "run_global_macro_eod_refresh_job"),
        ("oi_snapshot", "run_oi_snapshot_job"),
        ("pump_dump_proxy", "run_pump_dump_proxy_job"),
        ("futures_positioning", "run_futures_positioning_job"),
        ("max_pain_bhavcopy", "run_max_pain_bhavcopy_job"),
        ("reinference_tick", "run_reinference_tick_job"),
        ("constituent_volume_snapshot", "run_constituent_volume_snapshot_job"),
    ],
)
def test_every_index_job_branch_now_raises_on_had_errors(
    monkeypatch, job_type: str, handler_name: str
) -> None:
    monkeypatch.setattr(
        index_jobs, handler_name,
        lambda config: {"status": "error", "error": "boom", "had_errors": True},
    )
    job = _job(f"{job_type}-had-errors", config={"job_type": job_type})

    with pytest.raises(JobRunHadErrorsError):
        index_jobs.dispatch_index_job_sync(job)

    summary = job.config["_last_result_summary"]
    assert summary["had_errors"] is True


@pytest.mark.parametrize(
    ("job_type", "handler_name"),
    [
        ("index_calibration", "run_index_calibration_job"),
        ("forecast_platform_retrain", "run_forecast_platform_retrain_job"),
        ("quantile_forecast_ledger_push", "run_quantile_forecast_ledger_push_job"),
        ("company_research_archive", "run_company_research_archive_job"),
        ("index_prediction_post_close", "run_index_prediction_post_close_job"),
        ("hub_news_entity", "run_hub_news_entity_job"),
        ("stock_history_coverage_sweep", "run_stock_history_coverage_sweep_job"),
        ("global_macro_eod_refresh", "run_global_macro_eod_refresh_job"),
        ("oi_snapshot", "run_oi_snapshot_job"),
        ("pump_dump_proxy", "run_pump_dump_proxy_job"),
        ("futures_positioning", "run_futures_positioning_job"),
        ("max_pain_bhavcopy", "run_max_pain_bhavcopy_job"),
        ("reinference_tick", "run_reinference_tick_job"),
        ("constituent_volume_snapshot", "run_constituent_volume_snapshot_job"),
    ],
)
def test_every_index_job_branch_still_ok_without_errors(
    monkeypatch, job_type: str, handler_name: str
) -> None:
    monkeypatch.setattr(index_jobs, handler_name, lambda config: {"status": "ok", "had_errors": False})
    job = _job(f"{job_type}-ok", config={"job_type": job_type})

    index_jobs.dispatch_index_job_sync(job)

    summary = job.config["_last_result_summary"]
    assert summary["status"] == "ok"
    assert "warning" not in summary


def test_news_entity_completion_is_saved_without_logging_the_summary(monkeypatch) -> None:
    summary = {"status": "ok", "staging": {"processed": 2, "created": 1}}
    monkeypatch.setattr(index_jobs, "run_hub_news_entity_job", lambda config: summary)

    def broken_logger(*args, **kwargs):
        raise BrokenPipeError("injected during oversize completion log")

    monkeypatch.setattr(index_jobs.logger, "info", broken_logger)
    job = _job("news-drain", config={"job_type": "hub_news_entity"})
    index_jobs.dispatch_index_job_sync(job)
    assert job.config["_last_result_summary"] == summary


def test_status_error_with_no_had_errors_key_also_raises(monkeypatch) -> None:
    """The exact constituent-volume-snapshot shape: `status: "error"` with no `had_errors` key
    at all (e.g. "no active broker session"). `raise_if_run_had_errors` must catch this second,
    inconsistent convention too, not just the `had_errors` one."""
    monkeypatch.setattr(
        index_jobs, "run_constituent_volume_snapshot_job",
        lambda config: {"status": "error", "error": "no active broker session", "rows_added": 0},
    )
    job = _job("constituent-volume-snapshot-no-broker", config={"job_type": "constituent_volume_snapshot"})

    with pytest.raises(JobRunHadErrorsError, match="no active broker session"):
        index_jobs.dispatch_index_job_sync(job)


def test_restart_artifact_does_not_count_toward_auto_pause():
    from src.scheduled_research.models import ScheduledResearchJob
    from src.scheduled_research.run_outcome import record_interrupted_run

    job = ScheduledResearchJob(id="j", prompt="p", schedule="every 1h", consecutive_failures=1)
    record_interrupted_run(job, "recovered on executor shutdown", restart_artifact=True)
    assert job.consecutive_failures == 1 and job.failure_kind == "dispatch"
    assert job.last_error == "recovered on executor shutdown"
    record_interrupted_run(job, "recovered stale: hang")
    assert job.consecutive_failures == 2


def test_nested_part_errors_reach_last_error() -> None:
    """The global-macro EOD refresh's summary names each failed part as `{status: error, reason}`
    under `series.<name>` and `factors.factors.<market/key>`; both reach the error text
    (.claude/backlog/items/2026-09-23-global-macro-eod-refresh-error-detail-lost.md)."""
    from src.scheduled_research.run_outcome import run_error_detail

    summary = {"status": "error", "had_errors": True,
               "series": {"vix_daily": {"status": "error", "series": "vix_daily", "reason": "Too Many Requests"},
                          "gold": {"status": "ok", "rows": 3}},
               "factors": {"status": "error", "had_errors": True,
                           "factors": {"GLOBAL/dxy": {"status": "error", "reason": "BackfillExhaustedError: x"}}},
               "results": {"part": {"error": "boom"}}}
    detail = run_error_detail(summary)
    assert "series.vix_daily: Too Many Requests" in detail
    assert "factors.factors.GLOBAL/dxy: BackfillExhaustedError: x" in detail
    assert "results.part: boom" in detail and "gold" not in detail
    many = {"factors": {f"k{i}": {"status": "error", "reason": "r"} for i in range(20)}}
    assert run_error_detail(many).endswith("(+12 more)")


# --- R9: hub-news ingest crash, a cancelled run's schedule, a mid-run config edit ----------------


def test_hub_news_ingest_crash_is_a_failed_run_not_completed(monkeypatch) -> None:
    """`run_hub_news_ingest_job` turns a raised ingest into `{status: error, had_errors: True}`; the ingest branch
    read only `blocked`/`pipeline_paused`, so a crashed ingest was recorded `completed` with no failure state."""
    monkeypatch.setattr(
        index_jobs, "run_hub_news_ingest_job",
        lambda config, **kw: {"status": "error", "error": "boom", "mode": "full", "had_errors": True},
    )
    job = _job("ingest-crash", config={"job_type": "hub_news_ingest"})

    with pytest.raises(JobRunHadErrorsError, match="boom"):
        index_jobs.dispatch_index_job_sync(job)
    assert job.config["_last_result_summary"]["had_errors"] is True


def test_hub_news_ingest_clean_run_still_completes(monkeypatch) -> None:
    summary = {"totals": {"queued": 3}, "sources": {"rss": {"queued": 3}}, "sources_empty": []}
    monkeypatch.setattr(index_jobs, "run_hub_news_ingest_job", lambda config, **kw: dict(summary))
    job = _job("ingest-ok", config={"job_type": "hub_news_ingest"})

    index_jobs.dispatch_index_job_sync(job)

    assert job.config["_last_result_summary"]["totals"] == {"queued": 3}


def test_a_run_cancelled_mid_flight_does_not_end_the_jobs_schedule(tmp_path: Path) -> None:
    """`cancel_running_job` sets status CANCELLED while the dispatch still runs to its end. The completion write
    was then refused (record no longer RUNNING) and CANCELLED is never due, so cancelling one run killed a
    recurring job for good, with nothing reporting it (stuck_jobs excludes CANCELLED)."""
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000"))

    async def dispatch(job: ScheduledResearchJob) -> None:
        cancel_running_job(job.id, store=store)  # the route's write lands while the run is in flight

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(1500))

    saved = store.get("job-1")
    assert saved.status == JobStatus.COMPLETED
    assert saved.next_run_at == 2500
    # the cancel stays visible as the run's note, and does not read as if the run had been stopped
    assert saved.last_error == "cancel did not stop this run: it ran to the end"
    assert "_cancel_requested" not in saved.config
    assert is_due(saved, 3000)


def test_executor_start_revives_a_cancelled_job_left_by_a_dead_process(tmp_path: Path) -> None:
    """A process that died between the cancel and the run's own completion leaves CANCELLED behind: no dispatch
    of the new process can be in flight, so start() puts the job back on its schedule."""
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.CANCELLED, next_run_at=10, last_error="cancelled by user",
                      config={"_cancel_requested": True}))

    ScheduledResearchExecutor(store, _ok).recover_stale_running(5000, startup=True)

    saved = store.get("job-1")
    assert saved.status == JobStatus.PENDING and saved.next_run_at == 6000
    assert saved.last_error == "cancelled by user" and saved.failure_kind is None


def test_a_config_edit_made_during_a_run_survives_its_completion_write(tmp_path: Path) -> None:
    """The completion write put back the whole config snapshot taken at dispatch start, reverting a Hub settings
    save (`sync_scheduled_jobs_from_config` edits `sources`/`lookback_days`) made while a 90-minute ingest ran."""
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000", config={"job_type": "x", "sources": "rss", "lookback_days": 1}))

    async def dispatch(job: ScheduledResearchJob) -> None:
        edited = store.get(job.id)
        edited.config = {**edited.config, "sources": "rss,web_search", "lookback_days": 3}
        store.update_run_state(job.id, config=edited.config)
        job.config["_last_result_summary"] = {"status": "ok"}  # executor scratch rides the same write

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(1500))

    saved = store.get("job-1")
    assert saved.config["sources"] == "rss,web_search" and saved.config["lookback_days"] == 3
    assert saved.last_result_summary == {"status": "ok"}
    assert "_last_result_summary" not in saved.config
    assert "_recent_durations_ms" in saved.config  # scratch the run itself wrote still lands
