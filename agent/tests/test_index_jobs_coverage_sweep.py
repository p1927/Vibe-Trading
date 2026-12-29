"""stock_history_coverage_sweep scheduled job.

Before this job existed, the only automatic trigger for the
stock_history coverage buckets was `StockHistory.supplement_today()`
(3 buckets, once per recording session — and itself a no-op until the
bucket-name mismatch fix in `stock_history/coverage.py`). Several
buckets (constituents, constituent_ohlcv, sector_index_daily,
equity_ohlcv, index_tape_banknifty/sensex) went stale for weeks to
over a year with nothing ever calling their working backfill handlers.
This job runs a full-coverage `backfill_into_week` sweep daily.
"""
from __future__ import annotations

from unittest.mock import create_autospec

import pytest

from src.scheduled_research import index_jobs
from src.scheduled_research.models import JobStatus, ScheduledResearchJob


def _autospec_stock_history(monkeypatch, *, summary=None, error=None):
    """Install a `StockSimulatorClient` (the D117 facade) whose every call binds against the REAL signatures.

    `create_autospec` replaces the hand-written doubles this file used to carry: one with an
    explicit keyword list that broke when `budget_seconds` was added (and, because the job's
    own `except Exception` swallowed the TypeError, failed on a downstream assertion), and two
    taking `**kwargs` that would have kept passing against any call at all
    ([[2026-09-07-coverage-sweep-test-double-stale-after-budget-change]]). An autospec needs no
    upkeep: a renamed or added parameter on the real method is a bind error at the call site.

    The sweep is one stock_simulator background run (D195): `start_backfill_run` returns a run that
    `get_backfill_run` reports finished with `summary` on the first poll.
    """
    index_jobs._ensure_trade_integrations_on_path()
    from trade_integrations.stock_simulator.client import StockSimulatorClient

    sh = create_autospec(StockSimulatorClient, instance=True)
    if error is not None:
        sh.start_backfill_run.side_effect = error
    else:
        sh.start_backfill_run.return_value = {"status": "ok", "run": {"run_id": "r1", "status": "running"}}
        sh.get_backfill_run.return_value = {
            "status": "ok", "run": {"run_id": "r1", "status": "done", "summary": summary}, "logs": [],
        }
    monkeypatch.setattr("src.trade.stock_simulator_facade.sim_client", lambda: sh)
    monkeypatch.setattr(
        "trade_integrations.dataflows.company_research.market.india_trading_date_iso",
        lambda: "2026-08-18T00:00:00Z",
    )
    return sh


@pytest.mark.unit
def test_run_stock_history_coverage_sweep_job_starts_one_backfill_run_for_all_weeks(monkeypatch):
    sh = _autospec_stock_history(
        monkeypatch,
        summary=dict(
            had_errors=False, ok_count=5, failed_count=0, skipped_count=1,
            results=[
                {"bucket": "macro_factors", "status": "ok", "duration_ms": 271_400, "handler_type": "inline"},
                {"bucket": "news", "status": "skipped", "duration_ms": 0, "handler_type": "noop"},
            ],
        ),
    )

    result = index_jobs.run_stock_history_coverage_sweep_job({"include_optional": True})

    # First, so a signature drift fails HERE with the real bind error in the message, not on a
    # later assertion about a result the job never produced.
    assert "error" not in result, result.get("error")
    # Budgeted inside the executor's 30-minute dispatch timeout; see
    # [[2026-09-07-coverage-sweep-times-out-and-stops-backfilling]].
    # The current week and the two before it, as ONE run
    # ([[2026-09-23-coverage-sweep-one-run-all-weeks]]): a gap from a past week (an outage, an
    # auto-pause) is still healed after the week rolls over, and work many buckets share (the
    # India factor pipeline) runs once, not once per week.
    [call] = sh.start_backfill_run.call_args_list
    assert (call.kwargs["week_start"], call.kwargs["weeks"]) == ("2026-08-18", 3)
    assert call.kwargs["include_optional"] and "buckets" not in call.kwargs and "day" not in call.kwargs
    assert call.kwargs["budget_seconds"] <= 1200.0
    assert result["status"] == "ok"
    assert result["ok_count"] == 5
    assert result["had_errors"] is False
    # Per-bucket seconds survive into the persisted job record
    # ([[2026-09-23-backfill-durations-not-persisted]]); a bucket that never ran has none.
    assert result["durations"] == {"macro_factors": 271.4}


@pytest.mark.unit
def test_the_autospec_rejects_an_argument_the_real_method_does_not_take():
    """Proves the double is not blind: the drift it guards against is a bind error."""
    index_jobs._ensure_trade_integrations_on_path()
    from trade_integrations.stock_simulator.client import StockSimulatorClient

    sh = create_autospec(StockSimulatorClient, instance=True)
    with pytest.raises(TypeError):
        sh.start_backfill_run(week_start="2026-08-18", not_a_real_parameter=1)


@pytest.mark.unit
def test_run_stock_history_coverage_sweep_job_reports_errors(monkeypatch):
    sh = _autospec_stock_history(
        monkeypatch,
        summary=dict(had_errors=True, ok_count=2, failed_count=3, skipped_count=0),
    )

    result = index_jobs.run_stock_history_coverage_sweep_job({})
    assert "error" not in result, result.get("error")
    assert sh.start_backfill_run.call_count == 1
    assert result["status"] == "error"
    assert result["failed_count"] == 3
    assert result["had_errors"] is True


@pytest.mark.unit
def test_run_stock_history_coverage_sweep_job_never_raises(monkeypatch):
    _autospec_stock_history(monkeypatch, error=RuntimeError("hub_dir unreachable"))

    result = index_jobs.run_stock_history_coverage_sweep_job({})
    assert result["status"] == "error"
    assert "hub_dir unreachable" in result["error"]
    assert result["had_errors"] is True


@pytest.mark.unit
def test_dispatch_index_job_sync_routes_coverage_sweep(monkeypatch):
    seen = {}

    def _fake_run(config):
        seen["config"] = config
        return {"status": "ok", "had_errors": False}

    monkeypatch.setattr(index_jobs, "run_stock_history_coverage_sweep_job", _fake_run)

    job = ScheduledResearchJob(
        id="stock-history-coverage-sweep",
        prompt="Daily full-coverage backfill sweep",
        schedule="0 19 * * *",
        next_run_at=0,
        status=JobStatus.PENDING,
        created_at=0,
        config={"job_type": index_jobs.JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP, "include_optional": True},
    )
    index_jobs.dispatch_index_job_sync(job)

    assert seen["config"]["job_type"] == index_jobs.JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP


@pytest.mark.unit
def test_stock_history_coverage_sweep_job_type_is_a_recognised_index_job_type():
    assert (
        index_jobs.JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP in index_jobs.INDEX_JOB_TYPES
    )


@pytest.mark.unit
def test_register_default_index_jobs_includes_coverage_sweep(monkeypatch, tmp_path):
    from src.scheduled_research.store import ScheduledResearchJobStore

    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    index_jobs.register_default_index_jobs(store)

    job = store.get("stock-history-coverage-sweep")
    assert job is not None
    assert job.config["job_type"] == index_jobs.JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP


@pytest.mark.unit
def test_sweep_names_failed_buckets_in_last_error(monkeypatch):
    from src.scheduled_research.run_outcome import JobRunHadErrorsError, raise_if_run_had_errors

    _autospec_stock_history(
        monkeypatch,
        summary=dict(
            had_errors=True, ok_count=1, failed_count=1, skipped_count=0,
            results=[
                {"bucket": "equity_ohlcv", "status": "failed", "error": "boom", "message": ""},
                {"bucket": "news", "status": "ok", "error": None, "message": ""},
            ],
        ),
    )
    result = index_jobs.run_stock_history_coverage_sweep_job({})
    job = ScheduledResearchJob(
        id="j", prompt="p", schedule="0 19 * * *", next_run_at=0, status=JobStatus.PENDING, created_at=0,
    )
    with pytest.raises(JobRunHadErrorsError, match="equity_ohlcv: boom"):
        raise_if_run_had_errors(job, result, "sweep")


@pytest.mark.unit
def test_a_truncated_sweep_names_the_buckets_it_never_reached(monkeypatch):
    """A run that ran out of budget is not a clean one: the job record says which buckets are still behind."""
    message = "sweep budget of 1200s exhausted before this bucket was reached; this run is TRUNCATED, not clean"
    _autospec_stock_history(
        monkeypatch,
        summary=dict(
            had_errors=False, ok_count=1, failed_count=0, skipped_count=2,
            results=[
                {"bucket": "news", "status": "ok", "handler_type": "inline", "duration_ms": 10},
                {"bucket": "equity_ohlcv", "status": "skipped", "handler_type": "noop", "message": message},
                {"bucket": "stream_x", "status": "skipped", "handler_type": "inline", "message": "no backfill"},
            ],
        ),
    )

    assert index_jobs.run_stock_history_coverage_sweep_job({})["truncated"] == ["equity_ohlcv"]


@pytest.mark.unit
def test_volume_snapshot_skips_outside_nse_session(monkeypatch):
    monkeypatch.setattr("nautilus_openalgo_bridge.market_hours.is_real_nse_market_open", lambda **k: False)
    result = index_jobs.run_constituent_volume_snapshot_job({})
    assert result["status"] == "skipped"


@pytest.mark.unit
def test_volume_snapshot_job_is_ist_scoped(tmp_path):
    from src.scheduled_research.store import ScheduledResearchJobStore

    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    index_jobs.register_default_index_jobs(store)
    assert store.get("nifty50-constituent-volume-snapshot").timezone == "Asia/Kolkata"


@pytest.mark.unit
def test_sweep_relays_run_log_waits_out_409_and_cancels_run_on_job_cancel(monkeypatch, tmp_path):
    """[[2026-09-23-backfill-stage-events-lost-across-http]]: the run's log lines (emitted in the
    stock_simulator process) reach the job's own stage sink; a user run already active (409) is
    waited out; a scheduled-job cancel cancels the stock_simulator run and propagates."""
    monkeypatch.setenv("TRADE_STACK_ROOT", str(tmp_path))
    monkeypatch.setattr(index_jobs, "_BACKFILL_RUN_POLL_SECONDS", 0)
    from trade_integrations.dataflows.index_research import pipeline_cancel as pc
    from trade_integrations.stock_simulator.client import StockSimulatorClientError

    sh = _autospec_stock_history(monkeypatch)
    sh.start_backfill_run.side_effect = [
        StockSimulatorClientError("a backfill run is already active", status_code=409),
        {"status": "ok", "run": {"run_id": "r1", "status": "running"}},
    ]
    polls = iter([
        {"run": {"run_id": "r1", "status": "running"}, "logs": [{"seq": 1, "message": "stage backfill[a]: starting"}]},
        {"run": {"run_id": "r1", "status": "running"}, "logs": [{"seq": 2, "message": "stage backfill[a]: done"}]},
    ])

    def _poll(run_id, *, since_seq=0):
        body = next(polls, None)
        if body is None:  # third poll: the user cancels the scheduled job
            pc.request_pipeline_cancel("user_cancel", job_id="sweep")
            return {"run": {"run_id": "r1", "status": "running"}, "logs": []}
        return body

    sh.get_backfill_run.side_effect = _poll
    lines: list[str] = []
    with pc.pipeline_job_scope("sweep"):
        pc.set_stage_sink(lines.append)
        try:
            with pytest.raises(pc.PipelineCancelledError):
                index_jobs.run_stock_history_coverage_sweep_job({})
        finally:
            pc.set_stage_sink(None)

    assert "stage backfill[a]: starting" in lines and "stage backfill[a]: done" in lines
    assert any("waiting" in line for line in lines)
    assert [c.kwargs.get("since_seq") for c in sh.get_backfill_run.call_args_list][:3] == [0, 1, 2]
    sh.cancel_backfill_run.assert_called_once_with("r1")
