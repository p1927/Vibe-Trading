"""Scheduled index research jobs (factor snapshot + full research)."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

from src.config.accessor import get_env_config, get_env_or, get_env_value
from src.scheduled_research.child_dispatch import on_research_clock
from src.scheduled_research.models import JobStatus, ScheduledResearchJob, validate_schedule, DEFAULT_JOB_TIMEZONE
from src.scheduled_research.run_outcome import (
    LAST_RESULT_CONFIG_KEY,
    attach_summary,
    finish_run,
    raise_if_run_had_errors,
)
from src.scheduled_research.staleness import EVAL_JOB_DISPATCH_TIMEOUT_MS, dispatch_timeout_ms_for
from src.scheduled_research.store import ScheduledResearchJobStore, reconcile_default_job
from src.trade.hub_bridge import ensure_trade_stack_path

logger = logging.getLogger(__name__)

INDEX_RESEARCH_ENABLE_SCHEDULER_ENV = "INDEX_RESEARCH_ENABLE_SCHEDULER"
INDEX_RESEARCH_SNAPSHOT_CRON_ENV = "INDEX_RESEARCH_SNAPSHOT_CRON"
INDEX_RESEARCH_FULL_CRON_ENV = "INDEX_RESEARCH_FULL_CRON"
INDEX_MONITOR_ENABLE_SCHEDULER_ENV = "INDEX_MONITOR_ENABLE_SCHEDULER"
INDEX_MONITOR_POLL_CRON_ENV = "INDEX_MONITOR_POLL_CRON"
DEFAULT_SNAPSHOT_CRON = "0 18 * * *"
DEFAULT_FULL_CRON = "0 8 * * 1"
DEFAULT_INDEX_POLL_CRON = "*/5 * * * *"
STOCK_HISTORY_COVERAGE_SWEEP_CRON_ENV = "STOCK_HISTORY_COVERAGE_SWEEP_CRON"
DEFAULT_STOCK_HISTORY_COVERAGE_SWEEP_CRON = "0 19 * * *"
GLOBAL_MACRO_EOD_REFRESH_CRON_ENV = "GLOBAL_MACRO_EOD_REFRESH_CRON"
DEFAULT_GLOBAL_MACRO_EOD_REFRESH_CRON = "15 19 * * *"

JOB_TYPE_INDEX_FACTOR_SNAPSHOT = "index_factor_snapshot"
JOB_TYPE_INDEX_RESEARCH = "index_research"
JOB_TYPE_INDEX_PLAN_REFRESH = "index_plan_refresh"
JOB_TYPE_INDEX_CALIBRATION = "index_calibration"
JOB_TYPE_COMPANY_RESEARCH_ARCHIVE = "company_research_archive"

JOB_TYPE_INDEX_PREDICTION_POST_CLOSE = "index_prediction_post_close"
JOB_TYPE_HUB_NEWS_ENTITY = "hub_news_entity"
JOB_TYPE_HUB_NEWS_INGEST = "hub_news_ingest"
# Per-job dispatch_timeout_ms overrides for the heavier "full" ingest and
# "drain" entity variants, which share a job_type (and thus a default
# staleness.py timeout bucket) with a much cheaper sibling ("light" ingest,
# "maintenance" entity). Sized with headroom over the known ~52min real
# full-ingest runtime and the observed 20min entity-drain timeout failure.
# See 2026-08-27-scheduler-dispatch-timeouts.
_HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS = 90 * 60 * 1000
_HUB_NEWS_ENTITY_DRAIN_DISPATCH_TIMEOUT_MS = 40 * 60 * 1000
# "light"/"tight" ingest jobs never got their own override and fell back to
# staleness.py's generic 10-min hub_news_ingest default. Live-verified
# 2026-08-30: nifty-hub-news-ingest-tight failed 3 consecutive runs at exactly
# that 10-min cap, and per-market light-mode runs (us/jp/cn/ru) were already
# observed completing anywhere from ~1min to ~9min. "-tight" clones "-light"'s
# config verbatim but fires every 5min instead of light's slower cadence, so
# it has the least margin. Sized with 2x headroom over the observed ~9-10min
# ceiling. See 2026-08-30-hub-news-ingest-tight-light-dispatch-timeout-undersized.
_HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS = 20 * 60 * 1000
# Trade D267 maintenance split. FAST: measured 4.8-8.2 s over four runs on an APFS clone of the
# release hub (2026-09-23, load average 31-71); 5 min gives ~25x headroom, and a run that nears it
# has broken D198's 1-2 min rule and should fail visibly. SLOW keeps the old single job's hour:
# its stages stop between units at 75% of it (the job deadline), and the rest waits for the next run.
_HUB_NEWS_MAINTENANCE_FAST_DISPATCH_TIMEOUT_MS = 5 * 60 * 1000
_HUB_NEWS_MAINTENANCE_SLOW_DISPATCH_TIMEOUT_MS = 60 * 60 * 1000
# The fast half runs hourly: it costs seconds, and hindsight annotates at most 50 events a run
# (run_hindsight_causes_backfill's limit; 50 of 460 scanned were due on the release hub), so a
# daily run would take weeks to clear a backlog. A code default, not a Hub setting: the settings'
# `entity_maintenance_cron` schedules only the slow half.
HUB_NEWS_MAINTENANCE_FAST_CRON = "15 * * * *"
# Job ids a code change removed. The reconcile deletes them, so no stored copy keeps running the
# old code path. "nifty-hub-news-entity-maintenance" ran every maintenance stage under one budget
# and was split in two (Trade D267).
# "nifty-external-predictions-refresh" had its pipeline removed (external predictions are a
# user-triggered async job now); a stored copy would fail every run as an unclaimed job_type.
_RETIRED_JOB_IDS = ("nifty-hub-news-entity-maintenance", "nifty-external-predictions-refresh")
# TimesFM refresh of every recipe: runtime measured in docs/add/forecast_engine.md; the run stops
# starting new recipes at 75% of this (the job deadline) and reports the rest as deferred.
_FORECAST_ENGINE_REFRESH_DISPATCH_TIMEOUT_MS = 45 * 60 * 1000
JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP = "stock_history_coverage_sweep"
JOB_TYPE_NEWS_QUALITY_EVAL = "news_quality_eval"
JOB_TYPE_NEWS_DEDUP_QUALITY_EVAL = "news_dedup_quality_eval"
JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH = "global_macro_eod_refresh"
JOB_TYPE_OI_SNAPSHOT = "oi_snapshot"
JOB_TYPE_REINFERENCE_TICK = "reinference_tick"
JOB_TYPE_PUMP_DUMP_PROXY = "pump_dump_proxy"
JOB_TYPE_FUTURES_POSITIONING = "futures_positioning"
JOB_TYPE_MAX_PAIN_BHAVCOPY = "max_pain_bhavcopy"
JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT = "constituent_volume_snapshot"
JOB_TYPE_FORECAST_PLATFORM_RETRAIN = "forecast_platform_retrain"
JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH = "quantile_forecast_ledger_push"
JOB_TYPE_FORECAST_ENGINE_REFRESH = "forecast_engine_refresh"
JOB_TYPE_INDEX_TRACK_SCOREBOARD = "index_track_scoreboard"

INDEX_JOB_TYPES = frozenset({
    JOB_TYPE_INDEX_FACTOR_SNAPSHOT,
    JOB_TYPE_INDEX_RESEARCH,
    JOB_TYPE_INDEX_PLAN_REFRESH,
    JOB_TYPE_INDEX_CALIBRATION,
    JOB_TYPE_COMPANY_RESEARCH_ARCHIVE,
    JOB_TYPE_INDEX_PREDICTION_POST_CLOSE,
    JOB_TYPE_HUB_NEWS_ENTITY,
    JOB_TYPE_HUB_NEWS_INGEST,
    JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP,
    JOB_TYPE_NEWS_QUALITY_EVAL,
    JOB_TYPE_NEWS_DEDUP_QUALITY_EVAL,
    JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH,
    JOB_TYPE_OI_SNAPSHOT,
    JOB_TYPE_REINFERENCE_TICK,
    JOB_TYPE_PUMP_DUMP_PROXY,
    JOB_TYPE_FUTURES_POSITIONING,
    JOB_TYPE_MAX_PAIN_BHAVCOPY,
    JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT,
    JOB_TYPE_FORECAST_PLATFORM_RETRAIN,
    JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH,
    JOB_TYPE_FORECAST_ENGINE_REFRESH,
    JOB_TYPE_INDEX_TRACK_SCOREBOARD,
})

NEWS_QUALITY_EVAL_CRON_ENV = "NEWS_QUALITY_EVAL_CRON"
DEFAULT_NEWS_QUALITY_EVAL_CRON = "0 2 * * *"

_TRUE_VALUES = {"1", "true", "yes", "on"}

_POST_CLOSE_LIGHT_ENRICH_DAYS = 30


def _reraise_pipeline_cancel(exc: BaseException) -> None:
    """Re-raise cooperative pipeline cancellation so the executor can record it."""
    try:
        from trade_integrations.dataflows.index_research.pipeline_cancel import PipelineCancelledError
    except ImportError:
        return
    if isinstance(exc, PipelineCancelledError):
        raise exc


def is_index_scheduler_enabled(value: str | None = None) -> bool:
    """Return whether default index research jobs should register on startup."""
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    from src.config.accessor import get_env_config

    return bool(get_env_config().agent_tuning.index_research_enable_scheduler)


def is_index_monitor_scheduler_enabled(value: str | None = None) -> bool:
    """Return whether live index plan refresh jobs should register on startup."""
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    from src.config.accessor import get_env_config

    return bool(get_env_config().agent_tuning.index_monitor_enable_scheduler)


def _ensure_trade_integrations_on_path() -> None:
    ensure_trade_stack_path()


# Totals keys that represent real ingest progress. ``error`` is deliberately
# excluded: a run that only produced errors has still collected nothing.
_INGEST_PROGRESS_TOTALS = ("queued", "ingested", "verified", "created", "updated")


class HubNewsIngestCollectedNothingError(RuntimeError):
    """A hub-news ingest run was gated shut and collected literally nothing.

    A real failure — it must increment ``consecutive_failures``, take backoff,
    and alert — but deliberately *not* a terminal one. The executor excludes
    this kind from its auto-pause-at-``max_consecutive_failures`` disable
    (``executor.py``, ``failure_kind == "barren_collection"``), because the
    obvious way to hit it three times running is a sustained LLM-Wiki outage,
    and auto-pausing the daily ingest on the sole-collector tier for that is
    the exact terminal-silencing shape
    [[2026-09-07-nifty-ingest-jobs-terminally-failed]] was filed about,
    reached from the opposite direction. Decided 2026-09-08 — see
    .claude/backlog/items/2026-09-07-zero-total-ingest-failure-path-unobserved-in-production.md
    § Decision.

    Its own type (rather than a bare ``RuntimeError``) is what makes the case
    distinguishable downstream: the executor keys the narrowing off
    ``isinstance``, not off message text.
    """


def _hub_news_ingest_collected_nothing(summary: dict[str, Any] | None) -> bool:
    """True when an ingest run was gated shut and produced no collection at all.

    Both halves are required. ``blocked``/``pipeline_paused`` alone is not a
    failure -- distillation can legitimately defer while collection still queues
    refs -- and all-zero totals alone is not either, since a genuinely quiet
    cycle (no new headlines since the last tick) is a normal, successful result.
    It is the *conjunction* that means "a gate stopped this run before it did any
    work", which is the case that must not read as ``completed``.
    """
    if not isinstance(summary, dict):
        return False
    gated = bool(summary.get("blocked")) or bool(summary.get("pipeline_paused"))
    if not gated:
        return False
    totals = summary.get("totals")
    if not isinstance(totals, dict):
        return False
    return not any(int(totals.get(key) or 0) for key in _INGEST_PROGRESS_TOTALS)


def _index_factor_snapshot_errors(summary: dict[str, Any]) -> dict[str, Any]:
    """The summary's failing steps, `{step: its summary}`; empty when the run had none.

    The job's failure message names these. It used to print only factor_failures,
    cold_tier_finalize and factor_enrichment, so a run failed by `participant_oi` (a TypeError from a
    removed keyword) read `factor_failures={}` beside an all-ok finalize and three auto-pauses went
    by with no visible cause (release 2026-10-13)."""
    failed: dict[str, Any] = {}
    if summary.get("status") == "error":
        failed["status"] = summary.get("reason")
    # D282: a factor that failed inside the snapshot batch (the rest of it was recorded).
    if (summary.get("snapshot") or {}).get("factor_failures"):
        failed["factor_failures"] = summary["snapshot"]["factor_failures"]
    ohlcv = summary.get("ohlcv") or {}
    if isinstance(ohlcv, dict) and ohlcv.get("status") == "error":
        failed["ohlcv"] = ohlcv
    enrich = summary.get("factor_enrichment") or {}
    if enrich.get("status") == "error" or enrich.get("reason") == "no_nifty_history":
        failed["factor_enrichment"] = enrich
    for key in ("participant_oi", "macro_daily", "cache_flows", "repo_flows", "panel"):
        step = summary.get(key) or {}
        if isinstance(step, dict) and step.get("status") in {"error", "partial"}:
            failed[key] = step
    finalize = summary.get("cold_tier_finalize") or {}
    if isinstance(finalize, dict):
        if finalize.get("status") in {"partial", "error", "skipped"}:
            failed["cold_tier_finalize"] = finalize
        for step_name, step in finalize.items():
            if step_name in {"status", "failed_steps", "trading_day", "reason"}:
                continue
            if isinstance(step, dict) and step.get("status") in {"error", "partial"}:
                failed[f"cold_tier_finalize.{step_name}"] = step
    return failed


def _should_skip_cold_tier_finalize(summary: dict[str, Any]) -> tuple[bool, str]:
    if summary.get("status") == "error":
        return True, "persist_failed"
    enrich = summary.get("factor_enrichment") or {}
    if enrich.get("status") == "error":
        return True, "factor_enrichment_failed"
    if enrich.get("reason") == "no_nifty_history":
        return True, "no_nifty_history"
    return False, ""


def run_index_factor_snapshot_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Collect daily macro + constituent aggregate factors."""
    _ensure_trade_integrations_on_path()

    from trade_integrations.dataflows.index_research.pipeline_cancel import (
        check_pipeline_cancel,
        emit_stage_event,
    )

    cfg = config or {}
    ticker = str(cfg.get("ticker") or "NIFTY").strip().upper()
    from src.trade.index_prediction_run_jobs import get_active_job

    # No catch: a failing guard must fail the run (retried on its schedule), not let two runs write one document.
    active = get_active_job(ticker)
    if active and str(active.get("status") or "") in {"queued", "running"}:
        logger.info("index factor snapshot skipped: manual run active for %s", ticker)
        return {"skipped": True, "reason": "manual_run_active", "ticker": ticker}

    check_pipeline_cancel()

    snapshot_date = cfg.get("snapshot_date")
    if not snapshot_date:
        # The settled NSE session the rows describe, never India's calendar date: a run at 02:41 IST
        # on Tuesday dated Monday's values under Tuesday. While a session runs there is nothing
        # settled to describe, so the run records nothing (D56, Trade
        # 2026-09-23-snapshot-stamps-unsettled-weekday).
        from trade_integrations.stock_simulator.recorder.daily_factor_poller import last_settled_session

        snapshot_date = last_settled_session()
        if not snapshot_date:
            logger.info("index factor snapshot skipped: an NSE session is running, none settled to record")
            return {"skipped": True, "reason": "session_running", "ticker": ticker}

    emit_stage_event("stage persist_daily_hub_market_data: starting")
    stage_started = time.monotonic()
    try:
        from trade_integrations.dataflows.index_research.history_ingest import (
            persist_daily_hub_market_data,
        )

        summary = persist_daily_hub_market_data()
        emit_stage_event(
            f"stage persist_daily_hub_market_data: done in {int((time.monotonic() - stage_started) * 1000)}ms"
        )
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.warning("daily hub market persist in factor snapshot failed: %s", exc)
        emit_stage_event(
            f"stage persist_daily_hub_market_data: failed after "
            f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
        )
        summary = {"status": "error", "reason": str(exc)}

    check_pipeline_cancel()
    from trade_integrations.dataflows.index_research.snapshot import run_snapshot

    emit_stage_event("stage run_snapshot: starting")
    stage_started = time.monotonic()
    snapshot_summary = run_snapshot(
        snapshot_date=snapshot_date,
        skip_constituents=bool(cfg.get("skip_constituents")),
    )
    emit_stage_event(f"stage run_snapshot: done in {int((time.monotonic() - stage_started) * 1000)}ms")
    summary = {**summary, "snapshot": snapshot_summary}

    enrich_days = int(cfg.get("enrich_days") or 7)
    live_fetch_days = int(cfg.get("live_fetch_days") or 1)
    enrich_rolling_only = bool(cfg.get("enrich_rolling_only", False))
    emit_stage_event("stage backfill_participant_oi: starting")
    stage_started = time.monotonic()
    try:
        from trade_integrations.dataflows.index_research.participant_oi_backfill import (
            backfill_participant_oi,
        )

        # Catch-up window in sessions, not `enrich_days`: it is gap-fill only, so held days cost
        # no vendor call, and sessions missed while the scheduler was stopped are filled.
        oi_summary = backfill_participant_oi(days=60, max_days=None, skip_if_complete=True)
        summary["participant_oi"] = oi_summary
        emit_stage_event(
            f"stage backfill_participant_oi: done in {int((time.monotonic() - stage_started) * 1000)}ms"
        )
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.warning("participant OI refresh in factor snapshot failed: %s", exc)
        emit_stage_event(
            f"stage backfill_participant_oi: failed after "
            f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
        )
        summary["participant_oi"] = {"status": "error", "reason": str(exc)}

    check_pipeline_cancel()
    emit_stage_event("stage enrich_factor_history: starting")
    stage_started = time.monotonic()
    try:
        from trade_integrations.dataflows.index_research.factor_backfill_enrichment import (
            enrich_factor_history,
        )

        enrich_summary = enrich_factor_history(
            days=enrich_days,
            batch_historic=False,
            enrichment_mode="light",
            enrich_rolling_only=enrich_rolling_only,
            live_fetch_days=live_fetch_days,
        )
        summary["factor_enrichment"] = enrich_summary
        emit_stage_event(
            f"stage enrich_factor_history: done in {int((time.monotonic() - stage_started) * 1000)}ms"
        )
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.warning("factor enrichment in factor snapshot failed: %s", exc)
        emit_stage_event(
            f"stage enrich_factor_history: failed after "
            f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
        )
        summary["factor_enrichment"] = {"status": "error", "reason": str(exc)}

    check_pipeline_cancel()
    skip_finalize, skip_reason = _should_skip_cold_tier_finalize(summary)
    if skip_finalize:
        from trade_integrations.dataflows.company_research.market import india_trading_date_iso

        summary["cold_tier_finalize"] = {
            "status": "skipped",
            "reason": skip_reason,
            "trading_day": india_trading_date_iso()[:10],
        }
    else:
        emit_stage_event("stage finalize_daily_cold_tier: starting")
        stage_started = time.monotonic()
        try:
            from trade_integrations.dataflows.index_research.history_ingest import finalize_daily_cold_tier

            flow_lookback = int(cfg.get("flow_lookback_days") or 7)
            finalize_summary = finalize_daily_cold_tier(
                flow_lookback_days=flow_lookback,
                macro_lookback_days=int(cfg.get("macro_lookback_days") or 14),
            )
            summary["cold_tier_finalize"] = finalize_summary
            emit_stage_event(
                f"stage finalize_daily_cold_tier: done in {int((time.monotonic() - stage_started) * 1000)}ms"
            )
        except Exception as exc:
            _reraise_pipeline_cancel(exc)
            logger.warning("cold tier finalize in factor snapshot failed: %s", exc)
            emit_stage_event(
                f"stage finalize_daily_cold_tier: failed after "
                f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
            )
            summary["cold_tier_finalize"] = {"status": "error", "reason": str(exc)}

    if _index_factor_snapshot_errors(summary):
        summary["had_errors"] = True
    return summary


def run_index_research_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run full index research pipeline and persist to hub.

    Registers in the same job store as manual "Run analysis" (via
    ``start_job``/``run_worker``) instead of running the pipeline directly, so
    a manual run and this weekly full-refresh cannot race each other's writes
    to the same hub document, and this run is visible (with live logs) in the
    Prediction page like any other job.
    """
    _ensure_trade_integrations_on_path()
    cfg = config or {}
    ticker = str(cfg.get("ticker") or "NIFTY").strip().upper()
    if cfg.get("run_snapshot_first"):
        # Timed on its own: it is unbounded by the dispatch budget, and its duration inside this job
        # had never been measured (scheduled-run stage log, `stage_log.py`).
        from trade_integrations.dataflows.index_research.pipeline_cancel import timed_stage

        with timed_stage("snapshot_first"):
            run_index_factor_snapshot_job(cfg)

    from src.trade.index_prediction_run_jobs import (
        _STORE,
        get_active_job,
        get_job,
        mark_worker_pid,
        run_worker,
        start_job,
    )

    # No catch: a failing guard must fail the run, not let two runs write one document.
    active = get_active_job(ticker)
    if active and str(active.get("status") or "") in {"queued", "running"}:
        logger.info(
            "index research (scheduled) skipped: another run active for %s (job=%s)",
            ticker,
            active.get("job_id"),
        )
        return {
            "skipped": True,
            "reason": "run_active",
            "ticker": ticker,
            "active_job_id": active.get("job_id"),
        }

    job_id, reused = start_job(
        ticker=ticker,
        horizon_days=cfg.get("horizon_days"),
        refresh_constituents=bool(cfg.get("refresh_constituents")),
        run_forecast_lab=True,
    )
    def _run_here(run_id: str) -> None:
        mark_worker_pid(run_id, os.getpid())
        run_worker(run_id)  # blocking; dispatch_index_job already runs off the event loop

    _STORE.ensure_worker(job_id, reused, _run_here)
    final = get_job(job_id) or {}
    return {
        "skipped": False,
        "ticker": ticker,
        "job_id": job_id,
        "reused": reused,
        "status": final.get("status"),
        "error": final.get("error"),
    }


def run_index_plan_refresh_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Light refresh for NIFTY when macro drifts or material news appears.

    D80: this used to also re-check ``INDEX_MONITOR_ENABLE_SCHEDULER`` at dispatch
    time — a second on/off mechanism for the same switch that now only decides the
    job's initial ``paused`` state at registration (``register_default_index_jobs``).
    A registered job is controlled only by the scheduler's own pause; see
    docs/DECISIONS.md D80.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.light_refresh import run_index_light_refresh

    cfg = config or {}
    ticker = str(cfg.get("ticker") or "NIFTY").strip().upper()
    from src.trade.index_prediction_run_jobs import get_active_job

    active = get_active_job(ticker)
    if active and str(active.get("status") or "") in {"queued", "running"}:
        logger.info("index plan refresh skipped: manual run active for %s", ticker)
        return {"skipped": True, "reason": "manual_run_active", "ticker": ticker}
    # No catch: an error here is a failed run (failure_kind, consecutive_failures, backoff) and the
    # job stays visible to D32's failed-jobs check, instead of a refresh that wrote no ledger row
    # being recorded as a normal completed run. The executor retries it on its schedule and never
    # takes it terminal; a run with no spot (`no_live_spot`) is exempt from auto-pause.
    doc, reason = run_index_light_refresh(
        ticker,
        horizon_days=cfg.get("horizon_days"),
        force=bool(cfg.get("force")),
        poll_mode=True,
    )
    if reason in ("unchanged", "superseded_by_full_run"):
        return {"skipped": False, "ticker": ticker, "reason": reason, "refreshed": False}
    return {
        "skipped": False,
        "ticker": ticker,
        "reason": reason,
        "refreshed": True,
        "as_of": doc.as_of.isoformat() if hasattr(doc.as_of, "isoformat") else str(doc.as_of),
    }


def run_company_research_archive_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Archive latest company research JSON snapshots for prediction history."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.context.hub import archive_company_research_snapshots

    cfg = config or {}
    as_of_date = cfg.get("as_of_date") or None  # unset: the archive keys by the market day itself (D445)
    return archive_company_research_snapshots(as_of_date=as_of_date)


def run_index_prediction_post_close_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Post-close: enrich flows, backtest, counterfactual, data audit."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.factor_backfill_enrichment import enrich_factor_history
    from trade_integrations.dataflows.index_research.hub_data_audit import run_and_save_data_audit
    from trade_integrations.dataflows.index_research.backtest_runner import run_and_save_backtest
    from trade_integrations.dataflows.index_research.nse_browser_refresh import refresh_nse_browser_for_prediction
    from trade_integrations.dataflows.index_research.prediction_counterfactual import run_and_save_counterfactual
    from trade_integrations.dataflows.index_research.prediction_miss_analysis import run_and_save_miss_analysis
    from trade_integrations.dataflows.index_research.pipeline_cancel import emit_stage_event

    def _timed(name: str, fn: Any) -> Any:
        emit_stage_event(f"stage {name}: starting")
        started = time.monotonic()
        result = fn()
        emit_stage_event(f"stage {name}: done in {int((time.monotonic() - started) * 1000)}ms")
        return result

    cfg = config or {}
    enrich_days = int(cfg.get("enrich_days") or min(int(cfg.get("days") or 365), _POST_CLOSE_LIGHT_ENRICH_DAYS))
    backtest_days = int(cfg.get("days") or 365)
    horizon_days = int(cfg.get("horizon_days") or 14)
    nse_browser = _timed(
        "nse_browser",
        lambda: refresh_nse_browser_for_prediction(
            days=enrich_days,
            refresh=bool(cfg.get("refresh_nse_browser", True)),
            refresh_cookies=bool(cfg.get("refresh_cookies", False)),
        ),
    )
    factor_enrichment = _timed(
        "factor_enrichment",
        lambda: enrich_factor_history(
            days=enrich_days,
            batch_historic=False,
            enrichment_mode="light",
        ),
    )
    backtest = _timed(
        "backtest",
        lambda: run_and_save_backtest(
            days=backtest_days,
            horizon_days=horizon_days,
            include_bottom_up=bool(cfg.get("include_bottom_up")),
        ),
    )
    counterfactual = _timed(
        "counterfactual", lambda: run_and_save_counterfactual(days=backtest_days, horizon_days=horizon_days)
    )
    # the Prediction page reads it on load; computed here it is a file read there, not minutes of analysis
    miss_analysis = _timed(
        "miss_analysis", lambda: run_and_save_miss_analysis(days=backtest_days, horizon_days=horizon_days)
    )
    data_audit = _timed("data_audit", lambda: run_and_save_data_audit(days=backtest_days, horizon_days=horizon_days))
    summary = {
        "nse_browser": nse_browser,
        "factor_enrichment": factor_enrichment,
        "backtest": backtest,
        "counterfactual": counterfactual,
        "miss_analysis": miss_analysis,
        "data_audit": data_audit,
    }
    # `finish_run` reads only the top level. The vendor refresh (`nse_browser`) is left out: a vendor outage already
    # fails `nse_macro_refresh`, and failing here too would auto-pause the backtests with it.
    if any(isinstance(step, dict) and step.get("status") == "error"
           for name, step in summary.items() if name != "nse_browser"):
        summary["had_errors"] = True
    # A partial step (or a failed vendor refresh) is `degraded`: completed, reason shown on the job, no auto-pause.
    incomplete = [
        f"{name}: {step.get('error') or step.get('reason') or step['status']}"
        for name, step in summary.items()
        if isinstance(step, dict) and step.get("status") in {"partial", "degraded", "error"}
    ]
    if incomplete:
        summary["status"] = "degraded"
        summary["reason"] = "; ".join(incomplete)
    return summary


def run_index_calibration_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Reconcile ledger, update accuracy, retrain macro model on drift."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.calibration_runner import run_calibration

    cfg = config or {}
    return run_calibration(
        horizon_days=cfg.get("horizon_days"),
        force_retrain=bool(cfg.get("force_retrain")),
    )


def run_index_track_scoreboard_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Post-close recompute of the per-track scoreboard: the same single-flight path as
    `POST /index-prediction/track-scoreboard/refresh` (a GET only ever serves the cache, D198)."""
    from src.trade import scoreboard_refresh

    cfg = config or {}
    return scoreboard_refresh.refresh_and_wait(
        str(cfg.get("ticker") or "NIFTY"),
        days=int(cfg.get("days") or 365),
        horizon_days=cfg.get("horizon_days"),
        eval_step=int(cfg.get("eval_step") or 5),
    )


def run_forecast_platform_retrain_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Weekly retrain for the multi-factor causal forecast platform
    (.claude/backlog/items/2026-08-25-multi-factor-causal-forecast-platform.md): causal
    graph discovery, regime-model fitting, and quantile-forecast training, each saved as
    a new candidate version. Never auto-promotes anything — see
    `trade_integrations.forecast_platform_retrain`'s own module docstring for why that's
    a deliberate governance decision, not a gap. This job existing and being scheduled
    (see `default_index_jobs()` below) is itself the fix for a real, confirmed gap: as of
    2026-08-26 the three retrain entrypoints this calls had zero call sites anywhere in
    the repo, not even in tests — exactly the "built but never scheduled" pattern
    `.claude/backlog/items/2026-08-25-investigation-built-but-never-scheduled-pattern.md`
    already documented 4 prior instances of.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.forecast_platform_retrain import retrain_forecast_platform

    cfg = config or {}
    return retrain_forecast_platform(end=cfg.get("end"), factor_start=cfg.get("factor_start", "2020-01-01"))


def run_quantile_forecast_ledger_push_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily live push of `quantile_forecast.forecast_nifty_range()` into the index
    `prediction_ledger` (.claude/backlog/items/2026-08-25-multi-factor-causal-forecast-
    platform.md, Phase 7). Trains fresh quantile models off whatever causal graph/regime
    summary is currently *promoted* — never a saved-but-unpromoted candidate — same
    governance boundary `forecast_platform_retrain`'s job respects for its own legs.

    Deliberately held back until a real, validated walk-forward coverage number existed
    to justify pushing this signal somewhere live-facing readers see — see
    `.claude/backlog/items/2026-08-26-quantile-forecast-live-wiring-pending-real-coverage.md`
    for that number and the reasoning for finally wiring this in.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.quantile_forecast.forecast import forecast_nifty_range
    from trade_integrations.quantile_forecast.ledger_bridge import push_forecast_to_ledger

    cfg = config or {}
    try:
        result = forecast_nifty_range(as_of=cfg.get("as_of"), factor_start=cfg.get("factor_start", "2020-01-01"))
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("quantile forecast ledger push: forecast_nifty_range failed")
        return {"status": "error", "error": str(exc)}

    from trade_integrations.dataflows.index_research.pipeline_cancel import check_pipeline_cancel

    check_pipeline_cancel()  # the forecast takes a while: a cancel that arrived meanwhile writes no ledger row
    rows_appended = push_forecast_to_ledger(result)
    summary = {"status": "ok", "rows_appended": rows_appended, "as_of_date": result.get("as_of_date")}
    skipped = result.get("skipped_horizons")
    if skipped:
        summary["status"] = "degraded"
        summary["skipped_horizons"] = skipped
        summary["reason"] = "horizons skipped: " + "; ".join(f"{h}d: {why}" for h, why in skipped.items())
    return summary


def run_forecast_engine_refresh_job(
    config: dict[str, Any] | None = None, *, time_budget_s: float | None = None
) -> dict[str, Any]:
    """Daily refresh of every forecast_engine recipe's cached forecast + walk-forward evaluation
    artifacts (docs/add/forecast_engine.md rule 6: TimesFM runs here, never in a request path).
    The same `refresh_all_recipes` the manual `scripts/run_forecast_engine_latest.py` calls. A
    recipe that errors or is deferred past ``time_budget_s`` makes the summary ``had_errors`` so
    the run is recorded failed, never completed. A recipe that is merely not yet evaluable
    (``insufficient_data``, with its earliest date) makes the run ``degraded``: completed, the reason
    kept in ``last_result_summary``, never counted toward auto-pause (D402). Release only (a
    collection job type)."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.forecast_engine.refresh import refresh_all_recipes

    cfg = config or {}
    return refresh_all_recipes(
        ticker=str(cfg.get("ticker") or "NIFTY"),
        horizon=int(cfg["horizon"]) if cfg.get("horizon") else None,  # None: the headline horizon, the one the engine track serves
        lookback_days=int(cfg.get("lookback_days") or 90),
        skip_evaluation=bool(cfg.get("skip_evaluation")),
        time_budget_s=time_budget_s,
        log=logger.info,
    )


_BACKFILL_RUN_POLL_SECONDS = 2.0
# How long past its budget a run may still be finishing (its last bucket, which the budget cannot
# preempt) before the sweep cancels it -- the grace the old blocking HTTP call had as its read timeout.
_BACKFILL_RUN_GRACE_SECONDS = 300.0


def _backfill_weeks_as_run(
    sh: Any, *, week_start: str, weeks: int, include_optional: bool, deadline: float,
) -> dict[str, Any]:
    """Backfill `week_start`'s ISO week and the `weeks - 1` before it as ONE stock_simulator
    background run (D195) and return its summary. One run, not one per week: the run merges the
    weeks into one job per bucket, so work many buckets share (the ~4.5-minute India factor
    pipeline, each constituent's history) runs once per sweep
    ([[2026-09-23-coverage-sweep-one-run-all-weeks]]).

    The run executes in stock_simulator, so its per-bucket progress lands in THAT process's
    `log_buffer`; each poll fetches the new lines and re-emits them through this dispatch's stage
    sink (the job's own Scheduler-tab log). A scheduled-job cancel or dispatch timeout
    (`check_pipeline_cancel`) cancels the run before propagating. A run already active -- a user's
    panel backfill -- is waited out inside the budget (it is short and writes the same stores);
    still active when the budget is spent is a loud error, never a silent skip.
    """
    from trade_integrations.dataflows.index_research.pipeline_cancel import check_pipeline_cancel, emit_stage_event
    from trade_integrations.stock_simulator.client import StockSimulatorClientError

    span = f"{weeks} week(s) through {week_start}"
    waiting = False
    while True:
        try:
            run = sh.start_backfill_run(
                week_start=week_start, weeks=weeks, include_optional=include_optional,
                budget_seconds=max(deadline - time.monotonic(), 1.0),
            )["run"]
            break
        except StockSimulatorClientError as exc:
            if exc.status_code != 409:
                raise
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"{span}: another backfill run is still active after the sweep's budget ran out: {exc}"
                ) from exc
            if not waiting:
                emit_stage_event(f"{span}: another backfill run is active; waiting for it ({exc})")
                waiting = True
            check_pipeline_cancel()
            time.sleep(_BACKFILL_RUN_POLL_SECONDS)
    run_id = run["run_id"]
    emit_stage_event(f"{span}: stock_simulator backfill run {run_id} started")
    seq = 0
    try:
        while True:
            body = sh.get_backfill_run(run_id, since_seq=seq)
            for entry in body.get("logs") or []:
                seq = entry["seq"]
                emit_stage_event(entry["message"])
            run = body["run"]
            if run["status"] != "running":
                break
            check_pipeline_cancel()
            if time.monotonic() > deadline + _BACKFILL_RUN_GRACE_SECONDS:
                raise TimeoutError(f"{span}: backfill run {run_id} still running past its budget")
            time.sleep(_BACKFILL_RUN_POLL_SECONDS)
    except BaseException:
        try:
            sh.cancel_backfill_run(run_id)
        except Exception:
            logger.exception("coverage sweep: could not cancel backfill run %s", run_id)
        raise
    if run["status"] == "cancelled":
        raise RuntimeError(f"{span}: backfill run {run_id} was cancelled from outside the sweep")
    if run.get("summary") is None:
        raise RuntimeError(f"{span}: backfill run {run_id} failed: {run.get('error')}")
    return run["summary"]


def run_stock_history_coverage_sweep_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily full-coverage backfill sweep.

    Before this job existed, the only automatic trigger for the
    stock_history coverage buckets was the facade's `supplement_today`
    (called once per recording session for 3 macro/flow buckets only —
    and until recently that call was itself a no-op due to a bucket-
    name mismatch, see `stock_history/coverage.py`). Every other bucket
    (constituents, constituent_ohlcv, sector_index_daily, equity_ohlcv,
    index_tape_*, ...) had a working backfill handler but nothing ever
    called it, so several went stale for weeks to over a year with no
    error surfaced anywhere. This job runs `backfill_into_week` for the
    current ISO week across every registered bucket (`include_optional`
    covers the optional/soft buckets too), so gaps get caught the same
    week they appear instead of accumulating silently.

    The sweep is one stock_simulator background backfill run over all its weeks, the same
    mechanism as the coverage panel's "Backfill all" (D195), so its per-bucket progress reaches
    this job's live log instead of 20 silent minutes behind one blocking HTTP call
    ([[2026-09-23-backfill-stage-events-lost-across-http]]). The result carries each bucket's
    duration (`durations`, seconds), which the job record keeps, so a slow bucket can be found
    after the run's in-memory log is gone ([[2026-09-23-backfill-durations-not-persisted]]).
    """
    _ensure_trade_integrations_on_path()
    from src.trade.stock_simulator_facade import sim_client
    from trade_integrations.dataflows.company_research.market import india_trading_date_iso

    cfg = config or {}
    try:
        sh = sim_client()
        # Budget the sweep INSIDE the executor's dispatch timeout, so it finishes and reports
        # rather than being killed. Measured 2026-09-07: this job was failing with
        # `TimeoutError: dispatch timed out after 1800000ms` and had been for days, which is why
        # the whole global index-history vertical stopped on 2026-08-29 and nothing wrote it for
        # nine days -- a hung handler starved every bucket queued behind it, and a killed dispatch
        # writes no summary at all, so there was nothing to read afterwards either.
        #
        # 20 minutes against a 30-minute dispatch timeout leaves room for `verify_after`'s
        # coverage re-scan. Unreached buckets come back as an explicit TRUNCATED result, and the
        # sweep now runs stalest-bucket-first so a short run spends its budget on the most
        # behind data instead of always starving the same tail.
        # The sweep covers the last `lookback_weeks` ISO weeks as one run, inside the one budget.
        # A current-week-only sweep can never heal a gap once the week rolls over: the
        # 2026-09-18 auto-pause plus an unrotated vendor token left constituent daily bars missing
        # for 09-11..09-21 and nothing ever revisited them
        # ([[2026-09-22-constituent-daily-ohlc-stale-since-09-16]]).
        today = datetime.fromisoformat(india_trading_date_iso()[:10])
        lookback_weeks = max(1, int(cfg.get("lookback_weeks") or 3))
        deadline = time.monotonic() + float(cfg.get("budget_seconds") or 1200.0)
        summary = _backfill_weeks_as_run(
            sh,
            week_start=today.date().isoformat(),
            weeks=lookback_weeks,
            include_optional=bool(cfg.get("include_optional", True)),
            deadline=deadline,
        )
        # Name every failed bucket with its own error, in `run_error_detail`'s per-part `results`
        # shape, so the dispatcher's `last_error` says WHICH buckets failed and why. Before this the
        # summary carried only counts, and the job auto-paused reporting "no error detail in the
        # summary" (release, 2026-09-18).
        failed = {
            r["bucket"]: {"error": r.get("error") or r.get("message") or f"status={r['status']}"}
            for r in summary.get("results", [])
            if r.get("status") in ("failed", "partial")
        }
        return {
            "status": "error" if summary["had_errors"] else "ok",
            "ok_count": summary["ok_count"],
            "failed_count": summary["failed_count"],
            "skipped_count": summary["skipped_count"],
            "had_errors": summary["had_errors"],
            "results": failed,
            # Buckets the budget never reached: still behind, though not an error (no auto-pause).
            "truncated": [
                r["bucket"] for r in summary.get("results", []) if "TRUNCATED" in (r.get("message") or "")
            ],
            # Every bucket that ran (a budget-truncated or cancelled one is a "noop" with no time).
            "durations": {
                r["bucket"]: round(r.get("duration_ms", 0) / 1000, 1)
                for r in summary.get("results", [])
                if r.get("handler_type") != "noop"
            },
        }
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("stock_history coverage sweep failed")
        return {"status": "error", "error": str(exc), "had_errors": True}


def run_global_macro_eod_refresh_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily refresh of the stale `github_datasets`-sourced global-macro EOD
    CSVs (oil_brent_daily, oil_wti_daily, gold, us_10y, sp500) from yfinance.

    Calls `StockHistory.refresh_global_macro_eod()` once per series in
    `global_macro_store.EOD_REFRESH_SYMBOLS` — the first scheduled caller of
    that entry point, added because nothing else in the repo refreshes
    these CSVs (see the 2026-08-22 prediction-tab-data-source-consolidation
    backlog item's "Remaining follow-ups"). Each series is fetched inside
    its own try/except so one bad yfinance call (e.g. a `sp500` rate limit)
    can't block the others from refreshing.

    Then runs `StockHistory.refresh_global_macro_factors()` (D59): the unified
    engine's refresh of every global-macro factor it owns into that factor's
    declared home, which `/history/global_macro` serves for those series.
    """
    _ensure_trade_integrations_on_path()
    from src.trade.stock_simulator_facade import sim_client
    from trade_integrations.dataflows.index_research.pipeline_cancel import check_pipeline_cancel, emit_stage_event

    sh = sim_client()
    cfg = config or {}
    lookback_days = int(cfg.get("lookback_days") or 90)
    series_list = cfg.get("series") or sh.list_eod_refreshable_series()["series"]
    results: dict[str, Any] = {}
    had_errors = False
    for series in series_list:
        check_pipeline_cancel()  # outside the per-series try: a cancelled run fetches no further series
        emit_stage_event(f"stage global_macro_eod[{series}]: starting")
        stage_started = time.monotonic()
        try:
            result = sh.refresh_global_macro_eod(series=series, lookback_days=lookback_days)["data"]
            emit_stage_event(
                f"stage global_macro_eod[{series}]: done in "
                f"{int((time.monotonic() - stage_started) * 1000)}ms"
            )
        except Exception as exc:
            logger.warning("global macro EOD refresh failed for series %s: %s", series, exc)
            emit_stage_event(
                f"stage global_macro_eod[{series}]: failed after "
                f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
            )
            result = {"status": "error", "series": series, "reason": str(exc)}
        # A 90-day or full-history pull that wrote nothing is a failed fetch (yfinance answers a rate
        # limit with an empty frame), so anything but `ok` fails the run.
        status = result.get("status") if isinstance(result, dict) else None
        if status != "ok":
            had_errors = True
            if status != "error":
                result = {**(result or {}), "error": f"refresh wrote nothing: {status}"}
        results[series] = result
    # D59: the same job also runs the unified engine's scheduled refresh of the global-macro
    # factors it owns (acquire_and_persist over the lookback window, into each factor's declared
    # home). That home is what /history/global_macro now serves for those series, and before this
    # nothing refreshed it on a schedule. The legacy per-series loop above is kept (D54): it still
    # refreshes global_macro_store, which the factor bindings themselves read from the vendor.
    emit_stage_event("stage refresh_global_macro_factors: starting")
    stage_started = time.monotonic()
    try:
        factors = sh.refresh_global_macro_factors(lookback_days=lookback_days)["data"]
        emit_stage_event(
            f"stage refresh_global_macro_factors: done in {int((time.monotonic() - stage_started) * 1000)}ms"
        )
    except Exception as exc:
        logger.warning("global macro unified factor refresh failed: %s", exc)
        emit_stage_event(
            f"stage refresh_global_macro_factors: failed after "
            f"{int((time.monotonic() - stage_started) * 1000)}ms: {exc}"
        )
        factors = {"status": "error", "had_errors": True, "reason": str(exc)}
    if factors.get("had_errors"):
        had_errors = True
    return {
        "status": "error" if had_errors else "ok",
        "had_errors": had_errors,
        "series": results,
        "factors": factors,
    }


def run_oi_snapshot_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily forward-only OI/max-pain snapshot capture (module 2 step 4 of the
    options-profitability-prediction-platform backlog item — see
    .claude/backlog/items/2026-08-22-nifty-market-reversal-signal.md).

    `openalgo/services/oi_tracker_service.py::calculate_max_pain` is
    live-only and cannot be backfilled — this job's only purpose is to run
    on a daily cadence so history accumulates for later backtesting; a
    missed day is lost, not a job failure worth alerting loudly on (the
    underlying capture function already degrades to a status dict rather
    than raising for exactly this reason).

    The NIFTY run also records per-constituent PCR for the ``constituent_top_n`` heaviest names
    (default 15, 0 turns it off). An intentional skip leaves both captures alone.
    A failed constituent capture is reported as a job failure.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.oi_snapshot_store import (
        capture_and_append_oi_snapshot,
        capture_constituent_pcr_snapshots,
    )

    cfg = config or {}
    underlying = str(cfg.get("underlying") or "NIFTY")
    summary = capture_and_append_oi_snapshot(
        underlying=underlying,
        exchange=str(cfg.get("exchange") or "NSE_INDEX"),
        expiry_date=cfg.get("expiry_date"),
    )
    if summary.get("status") == "skipped":
        return summary
    top_n = int(cfg.get("constituent_top_n", 15))
    if underlying == "NIFTY" and top_n > 0:
        pcr = summary["constituent_pcr"] = capture_constituent_pcr_snapshots(top_n=top_n)
        # One symbol missing is routine; none captured (or no roster) is a failed run, not a completed one.
        if pcr.get("status") != "skipped" and (
            pcr.get("error") or (pcr.get("requested") and not pcr.get("captured"))
        ):
            summary["had_errors"] = True
    return summary


def run_pump_dump_proxy_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily post-close pump-and-dump proxy capture (module 2 step 3 of the
    options-profitability-prediction-platform backlog item — see
    .claude/backlog/items/2026-08-22-nifty-market-reversal-signal.md).

    Cadence decided 2026-08-24: run once daily after close, same shape as
    ``run_oi_snapshot_job`` — a missed/no-data day is expected (only India's
    tick recorder is always-on) and written as-is rather than skipped, so
    this accumulator's day-coverage stays honestly visible for whenever
    there's enough history to join into `reversal_hazard`'s training panel.

    Routes through ``require_factor()`` (D102) before writing, per the
    2026-09-17 registry-audit finding in
    [[2026-09-11-index-job-handlers-ignore-had-errors]]: the ``IN/pump_dump_proxy_score``
    ``SourceBinding`` already named this exact module as its source and is now wired
    (``volume_concentration.pump_dump_proxy_score_series``) — this call fails loud if the catalog
    and this job's fetch pointer ever drift apart, the same fail-loud convention
    ``factors.acquisition.fetch.acquire()`` itself uses for a bad ``fetch_module``/``fetch_function``.
    Deliberately does **not** switch this job's write onto the registry's own
    ``persist()``/``acquire_and_persist()`` path -- that needs its own real design decision
    (declaring ``backfill_owner='unified'`` and a ``StorageRef`` on the spec, and deciding whether
    this forward-only accumulator's shape even fits unified-engine storage) that is out of scope
    for this pure-wiring change; this job keeps writing its own ``_data/pump_dump_snapshots/daily``
    accumulator exactly as before.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.volume_concentration import (
        capture_and_append_pump_dump_snapshot,
    )
    from trade_integrations.factors.registry import require_factor

    require_factor("IN", "pump_dump_proxy_score")

    cfg = config or {}
    return capture_and_append_pump_dump_snapshot(
        symbol=str(cfg.get("symbol") or "NIFTY"),
        exchange=str(cfg.get("exchange") or "NSE_INDEX"),
    )


def run_futures_positioning_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily post-close raw futures-OI persistence (Phase 2 step 9 of
    [[2026-09-02-futures-positioning-factor-pipeline]]), same shape as
    ``run_max_pain_bhavcopy_job``/``run_pump_dump_proxy_job`` — a missed/
    no-data day (weekend, holiday, bhavcopy not yet published) is expected
    and persisted as-is (``status: "no_data"``) rather than skipped, so this
    accumulator's day-coverage stays honestly visible, same discipline as
    every other daily accumulator in this file.

    Persists one day's raw futures rows via
    ``futures_positioning_store.refresh_futures_history`` (never re-fetches or
    re-implements that logic here). Uses IST "today" as the default trading
    day, same convention ``run_max_pain_bhavcopy_job`` already uses, since
    NSE's F&O bhavcopy is published against IST trading days.

    Since 2026-09-17 this run's persisted row also feeds
    ``IN/nifty_futures_oi``'s registry binding: that factor's priority-1
    ``get_futures_oi_own_store`` `SourceBinding` (a CACHE_READ leg, see
    ``factors/markets/in_/positioning.py``) reads back exactly the day this
    job writes here, so a run earlier today means the registry's own
    priority-2 bhavcopy fetch doesn't re-hit NSE for the same day — closing
    the duplicate-fetch finding in
    [[2026-09-11-index-job-handlers-ignore-had-errors]]. No code change was
    needed on this side: both write to the same raw store
    (``futures_positioning_store.persist_futures_rows``'s single writer).
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.futures_positioning_store import (
        refresh_futures_history,
    )

    cfg = config or {}
    trading_day = cfg.get("trading_day") or (
        datetime.now(timezone.utc).astimezone(ZoneInfo("Asia/Kolkata")).date().isoformat()
    )
    summary = refresh_futures_history(trading_day)  # refetches recent missed sessions too

    # Warm the positioning view's per-day report cache (strike ladder, participant OI/volume), so its
    # first page load does not fetch ~40 NSE files. Only days not yet cached are fetched.
    # In-process, not through the simulator service: the service answers on its own clock, which off-hours is the
    # market-closed fallback replay, and would cap the day; this job runs on the wall clock (D585).
    from trade_integrations.dataflows.index_research.nifty_positioning import nifty_positioning

    positioning = nifty_positioning(day=trading_day)
    summary["positioning_participants_date"] = positioning.get("participants_date")

    # NSE publishes the participant report after the 18:00 factor snapshot has run, so this 20:30 run is the
    # one that records the session's FII factors. Gap-fill only: held sessions cost no vendor call.
    from trade_integrations.dataflows.index_research.participant_oi_backfill import backfill_participant_oi

    summary["participant_oi"] = backfill_participant_oi(days=60, max_days=None)
    if summary["participant_oi"].get("status") != "ok":
        summary["had_errors"] = True
    return summary


def run_max_pain_bhavcopy_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Daily post-close max-pain reconstruction from NSE's F&O bhavcopy
    (module 2 step 4's retroactive complement — see
    .claude/backlog/archive/items/2026-08-22-nifty-market-reversal-signal.md's
    2026-08-24 entries).

    Made the primary forward-going max-pain source over the live
    ``run_oi_snapshot_job`` (2026-08-24 decision): bhavcopy needs no broker
    session (the live path's own broker session was confirmed broken —
    `active_sessions` empty — during this module's own E2E verification)
    and is published well within this job's schedule margin — NSE's F&O
    bhavcopy is publicly reported to land ~30-60 min after the 15:30 IST
    close (~16:00-16:30 IST); this job runs at 17:30 IST
    (``MAX_PAIN_BHAVCOPY_CRON``, explicit ``timezone="Asia/Kolkata"`` on the
    registered job — unlike the *other* index jobs in this file, whose
    cron strings are evaluated in UTC by default since none of them set
    `timezone` explicitly, a real inaccuracy in this file's own prior
    "just after close" comments worth fixing wherever those jobs' actual
    intended wall-clock time matters). `run_oi_snapshot_job` is kept
    running alongside, not removed, as a same-day-freshness path for
    whenever a live broker session exists again.

    Each run also retries the NSE sessions of the last two weeks that have no stored value
    (``refresh_max_pain_history``): a bhavcopy that was not there yet at 17:30 IST is picked up by
    a later run instead of staying a permanent hole.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.oi_bhavcopy_history import (
        refresh_max_pain_history,
    )

    cfg = config or {}
    symbol = str(cfg.get("symbol") or "NIFTY")
    trading_day = cfg.get("trading_day") or (
        datetime.now(timezone.utc).astimezone(ZoneInfo("Asia/Kolkata")).date().isoformat()
    )
    return refresh_max_pain_history(trading_day, symbol=symbol)


def run_reinference_tick_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Frequent poll for module 3's event/heartbeat-triggered re-inference (step 5
    of the options-profitability-prediction-platform backlog item — see
    .claude/backlog/items/2026-08-22-nifty-probabilistic-forecast-engine.md).

    Cheap on a no-trigger tick (no forecast tracks run) — safe to schedule at a
    much tighter cadence than the other index jobs; `run_reinference_tick` itself
    decides per-tick whether a price move, fresh material news, or the heartbeat
    fallback actually warrants recomputing the fusion forecast.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.prediction_algorithms.reinference_trigger import (
        run_reinference_tick,
    )

    cfg = config or {}
    return run_reinference_tick(
        ticker=str(cfg.get("ticker") or "NIFTY"),
        price_materiality_pct=float(cfg.get("price_materiality_pct") or 0.5),
        news_materiality_threshold=float(cfg.get("news_materiality_threshold") or 3.0),
        heartbeat_minutes=float(cfg.get("heartbeat_minutes") or 60.0),
    )


def run_constituent_volume_snapshot_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Frequent intraday poll capturing per-constituent volume/interest snapshots (part 2
    of .claude/backlog/items/2026-08-25-options-microstructure-signal-gap.md).

    Same market-hours cadence shape as ``run_reinference_tick_job`` — this is a batch
    live-quote call (one HTTP round-trip for all NIFTY50 constituents), not a per-symbol
    fetch, so it's cheap enough to run every ~15 minutes without needing a per-tick
    materiality gate the way reinference does.

    Routed through the factor registry before dispatch (D102,
    .claude/backlog/items/2026-09-11-index-job-handlers-ignore-had-errors.md): the data this
    job produces is ``IN/volume_interest_score``, a PANEL-shaped ``SourcedFactorSpec`` per
    NIFTY50 symbol (``factors/constituent_specs.py``, same pattern as the sibling
    ``constituent_weight``). Confirming the key is still catalogued fails this job loudly if
    the registry entry is ever renamed or removed, instead of silently drifting out of catalog
    coverage. The capture call itself still writes through
    ``constituent_volume_snapshot_store``'s own accumulator, not ``factors.acquisition.persist``
    — ``PANEL`` is not one of ``persist.SUPPORTED_SHAPES`` yet (same status as
    ``constituent_weight``'s ``mcap_weights`` store), so there is no registry write path to
    swap onto here; only the catalog-presence check is new.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.constituent_volume_snapshot_store import (
        capture_and_append_constituent_volume_snapshot,
    )
    from trade_integrations.factors.registry import constituent_factor_keys_for_market

    if "volume_interest_score" not in constituent_factor_keys_for_market("IN"):
        raise ValueError(
            "IN/volume_interest_score is not in the factor registry — see "
            "factors/constituent_specs.py's _VOLUME_INTEREST_SOURCES / _FIELD_TEMPLATES"
        )
    # The cron fires on a fixed IST grid, but 9:00-9:15 and 15:45 fall outside the NSE session,
    # where there is no live volume -- an expected quiet slot, not a failure (it used to fail every
    # off-hours run and auto-pause the job).
    from nautilus_openalgo_bridge.market_hours import is_real_nse_market_open

    if not is_real_nse_market_open():
        return {"status": "skipped", "reason": "NSE market closed", "rows_added": 0}
    return capture_and_append_constituent_volume_snapshot()


def run_hub_news_entity_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Drain staging queue and optionally run heavy entity maintenance."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.news_hub_bridge import run_entity_worker_job as _fn

    try:
        summary = _fn(config)
        if summary.get("pipeline_paused") and str(summary.get("pause_reason") or "") == "llm_wiki_unavailable":
            logger.warning(
                "hub news entity job blocked: %s",
                summary.get("pause_reason"),
            )
        return summary
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("hub news entity job failed")
        return {"status": "error", "error": str(exc), "had_errors": True}


def run_hub_news_ingest_job(
    config: dict[str, Any] | None = None, *, time_budget_s: float | None = None
) -> dict[str, Any]:
    """Fetch live news from configured sources into hub staging.

    ``time_budget_s``: the run's own deadline (the dispatch passes 75% of its timeout) so the
    ingest stops itself with unfinished work deferred rather than being killed at the ceiling.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.news_hub_bridge import run_hub_news_ingest

    cfg = config or {}
    mode = str(cfg.get("mode") or "full").strip().lower()
    sources = cfg.get("sources")
    if sources is None:
        sources = "default"
    try:
        summary = run_hub_news_ingest(
            ticker=str(cfg.get("ticker") or "NIFTY"),
            market=str(cfg.get("market") or "IN"),
            sources=sources,
            mode=mode,
            lookback_days=cfg.get("lookback_days"),
            rss_limit_per_feed=int(cfg.get("rss_limit_per_feed") or 10),
            watcher_since_hours=int(cfg.get("watcher_since_hours") or 6),
            watcher_tickers=cfg.get("watcher_tickers"),
            currents_keywords=cfg.get("currents_keywords"),
            time_budget_s=time_budget_s,
        )
        if summary.get("blocked") or (
            summary.get("pipeline_paused")
            and str(summary.get("pause_reason") or "") == "llm_wiki_unavailable"
        ):
            logger.warning(
                "hub news ingest blocked: %s (%s)",
                summary.get("pause_reason"),
                summary.get("user_message") or summary.get("detail") or "llm_wiki_unavailable",
            )
        return summary
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("hub news ingest job failed (mode=%s)", mode)
        return {"status": "error", "error": str(exc), "mode": mode, "had_errors": True}


def run_news_quality_eval_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run the hub-news golden-dataset eval (real step_04/step_06 LLM calls,
    scored via MLflow Correctness + DeepEval) and log a trend metric.

    Non-blocking: this never fails the scheduler even on eval error, matching
    the ``continue-on-error`` behavior of the same eval in nightly CI.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.news_hub_bridge import run_news_golden_eval

    try:
        summary = run_news_golden_eval()
        return summary
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("news quality golden eval failed")
        return {"status": "error", "error": str(exc), "had_errors": True}


def run_news_dedup_quality_eval_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Run the semantic-dedup golden-pair eval (real embedding-based merge decisions, scored via
    MLflow accuracy/precision/recall/F1 + a DeepEval LLM-judge cross-check) and log a trend
    metric — see [[2026-08-26-dedup-golden-eval-never-scheduled-dataset-too-small]]: this eval
    existed but had zero callers outside its own test, so a regression in `cluster_threshold()`/
    `events_are_merge_candidates()` had no automatic signal.

    Non-blocking, mirroring `run_news_quality_eval_job`: never fails the scheduler on eval error.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.news_hub_bridge import run_news_dedup_golden_eval

    try:
        summary = run_news_dedup_golden_eval()
        return summary
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        logger.exception("news dedup quality golden eval failed")
        return {"status": "error", "error": str(exc), "had_errors": True}


@on_research_clock
def dispatch_index_job_sync(job: ScheduledResearchJob) -> None:
    """Execute one index scheduled job synchronously, under a job-scoped cancel flag.

    Binds this dispatch to ``job.id`` for the duration so a dispatch-timeout
    cancel aimed at *this* job (``staleness._request_pipeline_cancel_on_dispatch_timeout``)
    is the only one its ``check_pipeline_cancel()`` checkpoints can see, and so
    starting this job cannot erase a cancel aimed at some other job still
    running.

    This used to call the unscoped ``clear_pipeline_cancel()``, wiping the
    single process-wide flag on every dispatch. Since the collection tier
    dispatches near-continuously, that reliably erased a timed-out job's cancel
    seconds after it was set — the timed-out run then sailed past every later
    checkpoint and kept burning search/LLM budget and writing to the shared hub
    while the executor had already recorded it ``failed`` and scheduled a retry.
    See .claude/backlog/items/2026-09-07-dispatch-timeout-cancel-flag-cleared-by-next-job.md.

    The scoping pattern is the one ``trade/index_prediction_run_jobs.py`` already
    uses for manual runs (clear own flag, bind, run, unbind, clear own flag) —
    followed rather than reinvented. Clearing at *entry* matters as much as the
    binding: it drops a stale flag left behind by a process that died mid-run,
    which would otherwise cancel this job on every future dispatch forever.

    ``_current_job_id`` is a ``ContextVar`` and this function runs inside
    ``asyncio.to_thread`` (``run_log_buffer.run_logged``), which copies the
    context per call — so concurrent dispatches each bind their own id without
    seeing each other's.
    """
    try:
        from trade_integrations.dataflows.index_research.pipeline_cancel import (
            pipeline_job_scope,
            set_stage_sink,
        )
    except ImportError:
        _dispatch_index_job_body(job)
        return

    from src.scheduled_research.run_log_buffer import append_log

    # Clears this job's own stale flag, binds, runs, unbinds, clears its own flag again (so
    # it cannot cancel the job's *next* run); never touches the global stop-everything flag.
    # Shared with dst_eval_jobs.dispatch_dst_eval_job_sync.
    #
    # Also binds a stage-progress sink for the duration: a multi-stage handler (news_entity_
    # worker's ~20 `_safe_stage` calls) reports "stage X: starting"/"stage X: done in Yms" into
    # this job's own log buffer (already capped at 500 lines, already the Scheduler tab's
    # live-log-tail), giving real step-by-step visibility instead of a 40-minute silence between
    # "starting" and "completed"/"failed". A handler that never calls `_safe_stage` is unaffected
    # (the sink is simply never invoked). See
    # .claude/backlog/items/2026-09-07-collection-job-timeout-and-llm-deadline-hardening.md.
    with pipeline_job_scope(job.id):
        set_stage_sink(lambda message: append_log(job.id, message))
        try:
            _dispatch_index_job_body(job)
        finally:
            set_stage_sink(None)


def _dispatch_index_job_body(job: ScheduledResearchJob) -> None:
    """Route one index scheduled job to its handler. See `dispatch_index_job_sync`."""
    job_type = str(job.config.get("job_type") or "")
    if job_type == JOB_TYPE_INDEX_FACTOR_SNAPSHOT:
        summary = run_index_factor_snapshot_job(job.config)
        attach_summary(job, summary)
        logger.info("index factor snapshot completed for job %s: %s", job.id, summary)
        if summary.get("had_errors"):
            # `run_index_factor_snapshot_job` swallows every stage's own exception into
            # `summary` so one bad stage doesn't stop the others -- but that means a real
            # failure (e.g. `cold_tier_finalize` erroring on every run) was previously
            # never surfaced past this point: the executor only counts a dispatch as
            # failed when this function *raises*, so the job kept reporting
            # `status: "completed"` / `consecutive_failures: 0` forever regardless of
            # `summary["had_errors"]`. Raise here so the executor's normal
            # exception-driven failure/backoff/consecutive_failures machinery (see
            # `executor.py`'s `_dispatch` try/except) applies to this job type too. See
            # [[2026-09-07-cold-tier-finalize-crashes-on-truncated-date]].
            raise RuntimeError(
                f"index factor snapshot for job {job.id} completed with errors: "
                f"{_index_factor_snapshot_errors(summary)!r}"
            )
        return
    if job_type == JOB_TYPE_INDEX_RESEARCH:
        # The run (snapshot, constituent refresh, predict, ledger + fan) must finish INSIDE the
        # dispatch timeout: bind that budget so the constituent batch yields to cached docs in time
        # for the ledger/fan stages (see `run_worker`). Unbound, the batch's own 88-minute deadline
        # outlived the 30-minute dispatch and the run died before it wrote a single ledger row.
        _ensure_trade_integrations_on_path()
        from trade_integrations.job_deadline import job_deadline

        with job_deadline(0.75 * dispatch_timeout_ms_for(job) / 1000.0):
            summary = run_index_research_job(job.config)
        logger.info("index research completed for job %s: %s", job.id, summary)
        # The manual-run record the job started ends `error` when the pipeline raised (e.g.
        # `no_live_spot`); that must fail this scheduled run too, not be recorded as completed.
        finish_run(job, summary, "index research")
        return
    if job_type == JOB_TYPE_INDEX_PLAN_REFRESH:
        summary = run_index_plan_refresh_job(job.config)
        finish_run(job, summary, "index plan refresh")
        logger.info("index plan refresh completed for job %s: %s", job.id, summary)
        return
    if job_type == JOB_TYPE_INDEX_CALIBRATION:
        summary = run_index_calibration_job(job.config)
        logger.info("index calibration completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "index calibration")
        return
    if job_type == JOB_TYPE_INDEX_TRACK_SCOREBOARD:
        summary = run_index_track_scoreboard_job(job.config)
        logger.info("index track scoreboard completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "index track scoreboard")
        return
    if job_type == JOB_TYPE_FORECAST_PLATFORM_RETRAIN:
        summary = run_forecast_platform_retrain_job(job.config)
        logger.info("forecast platform retrain completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "forecast platform retrain")
        return
    if job_type == JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH:
        summary = run_quantile_forecast_ledger_push_job(job.config)
        logger.info("quantile forecast ledger push completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "quantile forecast ledger push")
        return
    if job_type == JOB_TYPE_COMPANY_RESEARCH_ARCHIVE:
        summary = run_company_research_archive_job(job.config)
        logger.info("company research archive completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "company research archive")
        return
    if job_type == JOB_TYPE_INDEX_PREDICTION_POST_CLOSE:
        summary = run_index_prediction_post_close_job(job.config)
        logger.info("index prediction post-close completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "index prediction post-close")
        return
    if job_type == JOB_TYPE_HUB_NEWS_ENTITY:
        summary = run_hub_news_entity_job(job.config)
        # The structured result below is the run record; the full summary can saturate the child log pipe.
        finish_run(job, summary, "hub news entity pipeline")
        return
    if job_type == JOB_TYPE_HUB_NEWS_INGEST:
        from src.scheduled_research.ingest_source_streaks import record_source_zero_streaks

        summary = run_hub_news_ingest_job(
            job.config, time_budget_s=0.75 * dispatch_timeout_ms_for(job) / 1000.0
        )
        attach_summary(job, summary)
        # A source that fetches nothing run after run is flagged (a signal, never a failure):
        # zero rows reads the same as a quiet cycle unless someone counts the repetition.
        record_source_zero_streaks(job, summary, summary_config_key=LAST_RESULT_CONFIG_KEY)
        logger.info("hub news ingest completed for job %s: %s", job.id, summary)
        # `run_hub_news_ingest_job` returns a raised ingest as `{status: error, had_errors: True}`: a crash is a
        # failed run (D86), not `completed` with consecutive_failures 0. Only that shape carries the markers; a
        # partial vendor error inside a normal summary does not, so routine source noise never trips this.
        raise_if_run_had_errors(job, summary, "hub news ingest")
        if _hub_news_ingest_collected_nothing(summary):
            # A run that was gated shut (``blocked`` / ``pipeline_paused``) and
            # collected literally nothing is not a success, but it returns a
            # normal payload rather than raising -- so the executor used to record
            # it as ``status: completed, consecutive_failures: 0``, visually
            # identical to a real ingest. That is how NIFTY's daily ``full`` job
            # reported four consecutive healthy-looking runs while collecting zero
            # articles. Raise so the executor's ordinary failure/backoff/
            # auto-pause machinery applies, exactly as the index-factor-snapshot
            # branch above does for its own swallowed-error case. A genuinely
            # quiet cycle is unaffected: it is not blocked/paused, so it does not
            # match. See [[2026-09-07-decision-04-sweeps-never-executed]].
            #
            # Its own exception type, not a bare RuntimeError: the executor
            # records this as failure_kind "barren_collection" and exempts that
            # kind from the terminal auto-pause, so a sustained gate outage
            # cannot disable the collector. See
            # HubNewsIngestCollectedNothingError above.
            raise HubNewsIngestCollectedNothingError(
                f"hub news ingest for job {job.id} collected nothing: "
                f"pause_reason={summary.get('pause_reason')!r} "
                f"blocked={summary.get('blocked')!r} totals={summary.get('totals')!r}"
            )
        return
    if job_type == JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP:
        summary = run_stock_history_coverage_sweep_job(job.config)
        logger.info("stock_history coverage sweep completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "stock_history coverage sweep")
        return
    if job_type == JOB_TYPE_NEWS_QUALITY_EVAL:
        summary = run_news_quality_eval_job(job.config)
        logger.info("news quality golden eval completed for job %s: %s", job.id, summary)
        # The handler catches its own error and *returns* had_errors. Without this raise, the
        # executor recorded the run `completed` with failure_kind None. Observed on release:
        # 09-08 (MLflow schema error) and 09-10 ("No Experiment with id=2 exists").
        # See .claude/backlog/items/2026-09-11-job-errors-recorded-as-success.md.
        finish_run(job, summary, "news quality golden eval")
        return
    if job_type == JOB_TYPE_NEWS_DEDUP_QUALITY_EVAL:
        summary = run_news_dedup_quality_eval_job(job.config)
        logger.info("news dedup quality golden eval completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "news dedup quality golden eval")
        return
    if job_type == JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH:
        summary = run_global_macro_eod_refresh_job(job.config)
        logger.info("global macro EOD refresh completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "global macro EOD refresh")
        return
    if job_type == JOB_TYPE_OI_SNAPSHOT:
        summary = run_oi_snapshot_job(job.config)
        logger.info("OI snapshot capture completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "OI snapshot capture")
        return
    if job_type == JOB_TYPE_PUMP_DUMP_PROXY:
        summary = run_pump_dump_proxy_job(job.config)
        logger.info("pump-dump proxy capture completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "pump-dump proxy capture")
        return
    if job_type == JOB_TYPE_FUTURES_POSITIONING:
        summary = run_futures_positioning_job(job.config)
        logger.info("futures positioning capture completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "futures positioning capture")
        return
    if job_type == JOB_TYPE_FORECAST_ENGINE_REFRESH:
        summary = run_forecast_engine_refresh_job(
            job.config, time_budget_s=0.75 * dispatch_timeout_ms_for(job) / 1000.0
        )
        (logger.warning if summary.get("status") == "degraded" else logger.info)(
            "forecast engine refresh completed for job %s: %s", job.id, summary
        )
        finish_run(job, summary, "forecast engine refresh")
        return
    if job_type == JOB_TYPE_MAX_PAIN_BHAVCOPY:
        summary = run_max_pain_bhavcopy_job(job.config)
        logger.info("max pain bhavcopy capture completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "max pain bhavcopy capture")
        return
    if job_type == JOB_TYPE_REINFERENCE_TICK:
        summary = run_reinference_tick_job(job.config)
        logger.info("reinference tick completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "reinference tick")
        return
    if job_type == JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT:
        summary = run_constituent_volume_snapshot_job(job.config)
        logger.info("constituent volume snapshot completed for job %s: %s", job.id, summary)
        finish_run(job, summary, "constituent volume snapshot")
        return
    raise ValueError(f"unsupported index job_type: {job_type!r}")


#: Index job types whose dispatch runs in a supervised child process (Trade D244): the CPU/LLM-heavy
#: ones, each a run of minutes that has hit its dispatch timeout on release. The rest are short
#: capture/snapshot calls that stay on an API thread. `stock_history_coverage_sweep` stays too: its
#: work already runs in the simulator's own D204 child, and this job only polls it.
CHILD_PROCESS_JOB_TYPES = frozenset({
    JOB_TYPE_HUB_NEWS_INGEST,
    JOB_TYPE_HUB_NEWS_ENTITY,
    JOB_TYPE_NEWS_QUALITY_EVAL,
    JOB_TYPE_NEWS_DEDUP_QUALITY_EVAL,
    JOB_TYPE_INDEX_RESEARCH,
    JOB_TYPE_INDEX_CALIBRATION,
    JOB_TYPE_INDEX_PREDICTION_POST_CLOSE,
    JOB_TYPE_FORECAST_PLATFORM_RETRAIN,
    JOB_TYPE_FORECAST_ENGINE_REFRESH,  # loads a 1.3 GB TimesFM checkpoint and runs inference
})


async def dispatch_index_job(job: ScheduledResearchJob) -> None:
    """Run an index job without blocking the asyncio event loop."""
    from src.scheduled_research.child_dispatch import in_child
    from src.scheduled_research.run_log_buffer import run_logged

    heavy = str(job.config.get("job_type") or "") in CHILD_PROCESS_JOB_TYPES
    await run_logged(job, in_child(dispatch_index_job_sync) if heavy else dispatch_index_job_sync)


def register_default_index_jobs(store: ScheduledResearchJobStore) -> int:
    """Register default NIFTY index jobs when missing. Returns count created."""
    _cfg = get_env_config().trade
    snapshot_cron = _cfg.index_research_snapshot_cron.strip()
    full_cron = _cfg.index_research_full_cron.strip()
    coverage_sweep_cron = _cfg.stock_history_coverage_sweep_cron.strip()
    news_quality_eval_cron = _cfg.news_quality_eval_cron.strip()
    news_dedup_quality_eval_cron = _cfg.news_dedup_quality_eval_cron.strip()
    global_macro_eod_refresh_cron = _cfg.global_macro_eod_refresh_cron.strip()
    oi_snapshot_cron = _cfg.oi_snapshot_cron.strip()
    reinference_tick_cron = _cfg.reinference_tick_cron.strip()
    pump_dump_proxy_cron = _cfg.pump_dump_proxy_cron.strip()
    futures_positioning_cron = _cfg.futures_positioning_cron.strip()
    max_pain_bhavcopy_cron = _cfg.max_pain_bhavcopy_cron.strip()
    constituent_volume_snapshot_cron = _cfg.constituent_volume_snapshot_cron.strip()
    validate_schedule(snapshot_cron)
    validate_schedule(full_cron)
    validate_schedule(coverage_sweep_cron)
    validate_schedule(news_quality_eval_cron)
    validate_schedule(news_dedup_quality_eval_cron)
    validate_schedule(global_macro_eod_refresh_cron)
    validate_schedule(oi_snapshot_cron)
    validate_schedule(reinference_tick_cron)
    validate_schedule(pump_dump_proxy_cron)
    validate_schedule(futures_positioning_cron)
    validate_schedule(max_pain_bhavcopy_cron)
    validate_schedule(constituent_volume_snapshot_cron)

    from src.scheduled_research.hub_calibration_jobs import (
        is_hub_calibration_scheduler_enabled,
        is_hub_unified_calibration_enabled,
    )

    # No try/except: an import/config error here must surface, not silently
    # change which jobs get registered.
    skip_unified_duplicates = (
        is_hub_calibration_scheduler_enabled() and is_hub_unified_calibration_enabled()
    )

    now_ms = int(time.time() * 1000)
    defaults = [
        ScheduledResearchJob(
            id="nifty-index-factor-snapshot",
            prompt="Collect daily Nifty index factor snapshot",
            schedule=snapshot_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_INDEX_FACTOR_SNAPSHOT,
                "ticker": "NIFTY",
                "enrich_days": 7,
                "enrich_rolling_only": True,
                "skip_constituents": True,
                "live_fetch_days": 1,
                "dispatch_timeout_ms": 3_600_000,
            },
        ),
        ScheduledResearchJob(
            id="nifty-index-research",
            prompt="Run full Nifty index research pipeline",
            schedule=full_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_INDEX_RESEARCH,
                "ticker": "NIFTY",
                "run_snapshot_first": True,
                "refresh_constituents": True,
                # Weekly job: its snapshot-first stage alone measured 24 min on release (2026-10-13,
                # 50 per-stock company-research runs), so the 30 min `index_` default starved the
                # predict/ledger/fan stages behind it 4 runs in 5. Same budget as the daily snapshot.
                "dispatch_timeout_ms": 3_600_000,
            },
        ),
        ScheduledResearchJob(
            id="nifty-index-calibration",
            prompt="Reconcile index prediction ledger and retrain macro model",
            schedule="0 6 * * *",
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_INDEX_CALIBRATION, "ticker": "NIFTY"},
        ),
        ScheduledResearchJob(
            id="nifty-track-scoreboard-refresh",
            prompt="Recompute the per-track prediction scoreboard after the close (walk-forward, single-flight)",
            schedule="45 20 * * 1-5",  # 20:45 IST: after the 20:30 forecast-engine refresh, markets closed
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_INDEX_TRACK_SCOREBOARD, "ticker": "NIFTY", "days": 365},
        ),
        ScheduledResearchJob(
            id="nifty-forecast-platform-retrain",
            prompt=(
                "Retrain the multi-factor causal forecast platform (causal graph, "
                "regime model, quantile forecast) — saves new candidate versions only, "
                "never auto-promotes"
            ),
            schedule="0 5 * * 1",
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_FORECAST_PLATFORM_RETRAIN, "ticker": "NIFTY"},
        ),
        ScheduledResearchJob(
            id="nifty-forecast-engine-refresh",
            prompt=(
                "Refresh every forecast_engine recipe's TimesFM forecast and walk-forward "
                "evaluation artifacts (read by the predictions UI and forecast-replay)"
            ),
            schedule="30 20 * * 1-5",  # 20:30 IST: after the 17:30 bhavcopy and the evening flow data
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_FORECAST_ENGINE_REFRESH,
                "ticker": "NIFTY",
                "dispatch_timeout_ms": _FORECAST_ENGINE_REFRESH_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="nifty-quantile-forecast-ledger-push",
            prompt=(
                "Push a live quantile-conformal Nifty range forecast into the "
                "prediction ledger for Board 1's Advisory display"
            ),
            schedule="0 9 * * 1-5",
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={"job_type": JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH, "ticker": "NIFTY"},
        ),
        ScheduledResearchJob(
            id="nifty-company-research-archive",
            prompt="Archive company research snapshots for prediction history",
            schedule="30 18 * * *",
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_COMPANY_RESEARCH_ARCHIVE, "ticker": "NIFTY"},
        ),
        ScheduledResearchJob(
            id="nifty-hub-news-ingest-full",
            prompt="Full hub news ingest (all sources, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "NIFTY",
                "sources": get_env_config().trade.hub_news_full_sources,
                "lookback_days": 3,
                # "full" ingest runs a known ~52min (observed 2026-08-27); the
                # shared hub_news_ingest job_type timeout (10min) is sized for
                # the "light" RSS-only variant. See
                # 2026-08-27-scheduler-dispatch-timeouts.
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="nifty-hub-news-ingest-light",
            prompt="Light hub news ingest (all env RSS feeds)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "NIFTY",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="nifty-hub-news-entity",
            prompt="Drain staging news refs into distilled hub events",
            schedule=get_env_config().trade.hub_news_entity_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_ENTITY,
                "mode": "drain",
                "ticker": "NIFTY",
                "batch_size": 200,
                "dispatch_timeout_ms": _HUB_NEWS_ENTITY_DRAIN_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Trade D267: maintenance split by cost, each half with its own dispatch budget, so a slow
        # LLM/web stage can never starve a cheap one (the single job timed out five runs in a row
        # and hindsight, second to last, never ran). news_entity_worker's
        # MAINTENANCE_FAST_STAGES / _SLOW_STAGES decide which stage runs where.
        ScheduledResearchJob(
            id="nifty-hub-news-entity-maintenance-fast",
            prompt="Hub news maintenance, no LLM or web stages",
            schedule=HUB_NEWS_MAINTENANCE_FAST_CRON,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_ENTITY,
                "mode": "maintenance_fast",
                "ticker": "NIFTY",
                "batch_size": 200,
                "lookback_days": 365,
                "dispatch_timeout_ms": _HUB_NEWS_MAINTENANCE_FAST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="nifty-hub-news-entity-maintenance-slow",
            prompt="Hub news maintenance, LLM and web stages",
            schedule=get_env_config().trade.hub_news_entity_maintenance_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_ENTITY,
                "mode": "maintenance_slow",
                "ticker": "NIFTY",
                "batch_size": 200,
                "lookback_days": 365,
                "dispatch_timeout_ms": _HUB_NEWS_MAINTENANCE_SLOW_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="us-hub-news-ingest-full",
            prompt="Full US market hub news ingest (SearXNG + Currents + MarketAux, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "SPX",
                "market": "US",
                # Explicit list, not "all": web_search_sector/watcher are India-only.
                # web_search_constituent sweeps this market's own constituents
                # (Trade D253: US, CN and JP; one slice of 15 queries, ~48 s).
                "sources": "rss,web_search,web_search_global,web_search_constituent,marketaux,currents",
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="us-hub-news-ingest-light",
            prompt="Light US market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "SPX",
                "market": "US",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # No dedicated "us-hub-news-entity" job: nifty-hub-news-entity already
        # auto-discovers and drains every ticker with pending staging refs
        # (news_entity_worker._tickers_with_pending_staging(), not just its own
        # "ticker" config value) — SPX's queued refs from the two jobs above get
        # distilled by that same existing job, no separate drain needed.
        ScheduledResearchJob(
            id="jp-hub-news-ingest-full",
            prompt="Full Japan market hub news ingest (SearXNG, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "NIKKEI225",
                "market": "JP",
                # No currents/marketaux: live-tested 2026-08-25, Currents'
                # country="jp" query returns 0 articles (no JP-country-tagged
                # coverage at all on this account/plan) — unlike US, there's no
                # keyword fallback wired for this yet (see this job's backlog
                # item for the open follow-up). SearXNG's market-aware query
                # widening (same _ingest_web_search_ticker/_ingest_web_search_market
                # path proven for US) is the real source here. Constituent sweep: Trade D253.
                "sources": "rss,web_search,web_search_global,web_search_constituent",
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="jp-hub-news-ingest-light",
            prompt="Light Japan market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "NIKKEI225",
                "market": "JP",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US: no dedicated "jp-hub-news-entity" job needed —
        # nifty-hub-news-entity's pending-staging auto-discovery drains NIKKEI225 too.
        ScheduledResearchJob(
            id="cn-hub-news-ingest-full",
            prompt="Full China market hub news ingest (SearXNG + Currents, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "CSI300",
                "market": "CN",
                # Currents included — unlike JP, live-tested 2026-08-25:
                # category="business" + country="cn" returns real, on-topic
                # articles (Evergrande, Alibaba share placement, Shein IPO,
                # etc.), not empty like JP's country query. No marketaux
                # (not configured/no key). Constituent sweep: Trade D253.
                "sources": "rss,web_search,web_search_global,web_search_constituent,currents",
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="cn-hub-news-ingest-light",
            prompt="Light China market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "CSI300",
                "market": "CN",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US/JP: no dedicated "cn-hub-news-entity" job needed —
        # nifty-hub-news-entity's pending-staging auto-discovery drains CSI300 too.
        ScheduledResearchJob(
            id="ru-hub-news-ingest-full",
            prompt="Full Russia market hub news ingest (RSS + Currents keyword search, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "MOEX",
                "market": "RU",
                # No searxng/web_search_global: live-tested 2026-08-25 with two
                # different query phrasings, both returned almost entirely
                # generic Russia country-profile pages (Wikipedia, Britannica,
                # Al Jazeera) or off-topic contamination (chicken-soup recipes,
                # Fortnite downloads — a worse Bing-mismatch than SPX's "S"
                # Wikipedia-page issue) with essentially no real market
                # articles, unlike every other wired market so far. Currents'
                # plain country="ru" query is also empty (same class of gap
                # as JP), but a keyword search finds real signal Currents'
                # country filter alone misses — see currents_keywords below.
                "sources": "rss,currents",
                "currents_keywords": ["MOEX", "Russia", "stock"],
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="ru-hub-news-ingest-light",
            prompt="Light Russia market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "MOEX",
                "market": "RU",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US/JP/CN: no dedicated "ru-hub-news-entity" job needed —
        # nifty-hub-news-entity's pending-staging auto-discovery drains MOEX too.
        ScheduledResearchJob(
            id="me-hub-news-ingest-full",
            prompt="Full Middle East market hub news ingest (RSS + Currents keyword search, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "TASI",
                # D53 (Trade repo): `ME` was never a region — every unprefixed `ME` factor was
                # Saudi's — so the market code is `SA` now. The job `id` is deliberately NOT
                # renamed: it is the persisted key in the scheduled-job store, and changing it
                # would orphan this job's run history and create a duplicate alongside it.
                "market": "SA",
                # No searxng: live-tested 2026-08-25, both TASI/Tadawul-themed
                # queries returned total noise (Stack Overflow questions, Las
                # Vegas Burger King locations — no relation to the query terms
                # at all). Currents' plain country="sa"/"ae" query is also
                # empty (same class of gap as JP/RU), and short bare tickers
                # (TASI/DFM/ADX) as keywords collide with unrelated content —
                # but the single precise term "Tadawul" (the exchange's own
                # name) returned real, clean Gulf-market articles.
                "sources": "rss,currents",
                "currents_keywords": ["Tadawul"],
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="me-hub-news-ingest-light",
            prompt="Light Middle East market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "TASI",
                # D53 (Trade repo): `ME` was never a region — every unprefixed `ME` factor was
                # Saudi's — so the market code is `SA` now. The job `id` is deliberately NOT
                # renamed: it is the persisted key in the scheduled-job store, and changing it
                # would orphan this job's run history and create a duplicate alongside it.
                "market": "SA",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US/JP/CN/RU: no dedicated "me-hub-news-entity" job needed —
        # nifty-hub-news-entity's pending-staging auto-discovery drains TASI too.
        ScheduledResearchJob(
            id="latam-hub-news-ingest-full",
            prompt="Full Latin America market hub news ingest (RSS + Currents keyword search, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "IBOVESPA",
                # D53 (Trade repo): `LATAM` was Brazil. Job `id` kept for the same reason as the
                # Saudi jobs above — it is a persisted store key, not a label.
                "market": "BR",
                # No searxng: live-tested 2026-08-25 — returned Reddit forum
                # content with no relation to the query terms, including
                # NSFW-adjacent results, worse than any other market's noise
                # seen so far. Currents' country="br" query returns only 1
                # article (politics, not market-specific); the bare keyword
                # "IBOVESPA" alone (not combined with "Brazil"/"stock", which
                # dilutes into football/coffee noise) returned real, clean
                # signal instead.
                "sources": "rss,currents",
                "currents_keywords": ["IBOVESPA"],
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="latam-hub-news-ingest-light",
            prompt="Light Latin America market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "IBOVESPA",
                # D53 (Trade repo): `LATAM` was Brazil. Job `id` kept for the same reason as the
                # Saudi jobs above — it is a persisted store key, not a label.
                "market": "BR",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US/JP/CN/RU/ME: no dedicated "latam-hub-news-entity" job
        # needed — nifty-hub-news-entity's pending-staging auto-discovery drains
        # IBOVESPA too.
        ScheduledResearchJob(
            id="eu-hub-news-ingest-full",
            prompt="Full Europe market hub news ingest (RSS + Currents keyword search, daily)",
            schedule=get_env_config().trade.hub_news_full_ingest_cron.strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "full",
                "ticker": "EURO_STOXX_50",
                "market": "EU",
                # No searxng: not live-tested this pass (every other market's searxng
                # attempt has failed or been skipped as redundant once a working
                # rss/currents combo was found — see RU/SA/BR's own notes above).
                # Currents' plain country="de" query is near-empty/off-topic (2
                # articles, one unrelated) same as JP/RU/ME's gap; keywords=
                # ("DAX", "stocks") live-tested 2026-08-27 returns 10/10 clean, real
                # European-market articles (ECB rate coverage, DAX/FTSE moves) —
                # no noise at all, the cleanest of any market's currents_keywords
                # result so far.
                "sources": "rss,currents",
                "currents_keywords": ["DAX", "stocks"],
                "lookback_days": 3,
                "dispatch_timeout_ms": _HUB_NEWS_FULL_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="eu-hub-news-ingest-light",
            prompt="Light Europe market hub news ingest (RSS)",
            schedule=get_env_or(
                "HUB_NEWS_LIGHT_INGEST_CRON",
                "HUB_NEWS_INGEST_CRON",
                "0 */4 * * *",
            ).strip(),
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_HUB_NEWS_INGEST,
                "mode": "light",
                "ticker": "EURO_STOXX_50",
                "market": "EU",
                "sources": get_env_config().trade.hub_news_light_sources,
                "lookback_days": 1,
                "dispatch_timeout_ms": _HUB_NEWS_LIGHT_TIGHT_INGEST_DISPATCH_TIMEOUT_MS,
            },
        ),
        # Same reasoning as US/JP/CN/RU/SA/BR: no dedicated "eu-hub-news-entity" job
        # needed — nifty-hub-news-entity's pending-staging auto-discovery drains
        # EURO_STOXX_50 too.
        ScheduledResearchJob(
            id="nifty-index-prediction-post-close",
            prompt="Weekly post-close prediction pipeline refresh (flows, backtest, counterfactual)",
            schedule="0 4 * * 6",
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_INDEX_PREDICTION_POST_CLOSE,
                "ticker": "NIFTY",
                "days": 365,
                "enrich_days": _POST_CLOSE_LIGHT_ENRICH_DAYS,
                "horizon_days": 14,
                "include_bottom_up": True,
            },
        ),
        ScheduledResearchJob(
            id="nifty-news-quality-eval",
            prompt="Score hub news enrichment quality against the golden dataset (MLflow + DeepEval)",
            schedule=news_quality_eval_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_NEWS_QUALITY_EVAL,
                "ticker": "NIFTY",
                # Pinned here, so it overrides the per-type table; reconciled into an existing
                # record on boot (see the merge below). Measured justification lives with the
                # constant. See 2026-09-11-eval-jobs-exceed-dispatch-timeout.
                "dispatch_timeout_ms": EVAL_JOB_DISPATCH_TIMEOUT_MS,
            },
        ),
        ScheduledResearchJob(
            id="nifty-news-dedup-quality-eval",
            prompt="Score hub news semantic-dedup quality against the golden pair dataset (MLflow + DeepEval)",
            schedule=news_dedup_quality_eval_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_NEWS_DEDUP_QUALITY_EVAL,
                "ticker": "NIFTY",
                "dispatch_timeout_ms": 1_800_000,
            },
        ),
        ScheduledResearchJob(
            id="stock-history-coverage-sweep",
            prompt="Daily full-coverage backfill sweep (all stock_history buckets)",
            schedule=coverage_sweep_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP,
                "include_optional": True,
                "dispatch_timeout_ms": 1_800_000,
            },
        ),
        ScheduledResearchJob(
            id="global-macro-eod-refresh",
            prompt="Daily refresh of global macro EOD series from yfinance (oil, gold, us_10y, sp500)",
            schedule=global_macro_eod_refresh_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH,
                "lookback_days": 90,
            },
        ),
        ScheduledResearchJob(
            id="nifty-oi-snapshot",
            prompt="Daily forward-only NIFTY OI/max-pain snapshot capture (accumulates history for backtesting)",
            schedule=oi_snapshot_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_OI_SNAPSHOT,
                "underlying": "NIFTY",
            },
        ),
        ScheduledResearchJob(
            id="nifty-pump-dump-proxy",
            prompt="Daily post-close NIFTY pump-and-dump proxy capture (accumulates history for backtesting)",
            schedule=pump_dump_proxy_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_PUMP_DUMP_PROXY,
                "symbol": "NIFTY",
            },
        ),
        ScheduledResearchJob(
            id="nifty-futures-positioning",
            prompt=(
                "Daily post-close raw NIFTY futures-OI persistence from NSE's F&O bhavcopy "
                "(accumulates history for the short-buildup-then-unwind detector) and collection of the "
                "positioning view's NSE reports"
            ),
            schedule=futures_positioning_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_FUTURES_POSITIONING,
            },
        ),
        ScheduledResearchJob(
            id="nifty-max-pain-bhavcopy",
            prompt="Daily post-close NIFTY max-pain reconstruction from NSE's F&O bhavcopy (primary max-pain source — no broker session needed)",
            schedule=max_pain_bhavcopy_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_MAX_PAIN_BHAVCOPY,
                "symbol": "NIFTY",
            },
        ),
        ScheduledResearchJob(
            id="nifty-reinference-tick",
            prompt=(
                "Frequent poll for module 3's event/heartbeat-triggered fusion-forecast "
                "re-inference (cheap no-op unless a price move, material news, or the "
                "heartbeat fallback actually warrants recomputing)"
            ),
            schedule=reinference_tick_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_REINFERENCE_TICK,
                "ticker": "NIFTY",
            },
        ),
        ScheduledResearchJob(
            id="nifty50-constituent-volume-snapshot",
            prompt=(
                "Frequent intraday capture of per-constituent volume/interest snapshots "
                "(relative volume vs 20d baseline) for all NIFTY50 constituents"
            ),
            schedule=constituent_volume_snapshot_cron,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            timezone=DEFAULT_JOB_TIMEZONE,
            config={
                "job_type": JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT,
            },
        ),
    ]

    if skip_unified_duplicates:
        defaults = [
            job
            for job in defaults
            if job.id not in {"nifty-index-calibration", "nifty-company-research-archive"}
        ]

    # D80: always registered (previously only appended when
    # INDEX_MONITOR_ENABLE_SCHEDULER was on, which left it unregistered/invisible
    # to the Scheduled UI when off); "off" now starts the job paused instead. See
    # docs/DECISIONS.md D80.
    index_monitor_enabled = is_index_monitor_scheduler_enabled()
    poll_cron = get_env_config().trade.index_monitor_poll_cron.strip()
    validate_schedule(poll_cron)
    defaults.append(
        ScheduledResearchJob(
            id="nifty-index-plan-refresh",
            prompt="Light refresh Nifty index prediction on news/macro drift",
            schedule=poll_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_INDEX_PLAN_REFRESH, "ticker": "NIFTY"},
            paused=not index_monitor_enabled,
            auto_paused_reason=None if index_monitor_enabled else "INDEX_MONITOR_ENABLE_SCHEDULER disabled (D80)",
        ),
    )

    # D80: INDEX_RESEARCH_ENABLE_SCHEDULER used to gate whether
    # register_default_index_jobs ran at all (scheduled_startup.py), leaving every
    # job above unregistered/invisible to the Scheduled UI when off. It now always
    # registers; the switch only decides whether newly-created jobs start paused
    # (existing jobs' `paused` is left untouched by the reconcile loop below, same
    # as every other field it doesn't own). See docs/DECISIONS.md D80.
    if not is_index_scheduler_enabled():
        defaults = [
            dataclasses.replace(
                job, paused=True, auto_paused_reason="INDEX_RESEARCH_ENABLE_SCHEDULER disabled (D80)"
            )
            for job in defaults
        ]

    # India's settings-managed hub-news jobs take their settings-owned fields from the Hub
    # news-pipeline settings, the same source sync_scheduled_jobs() applies below, so the
    # reconcile loop no longer reverts a settings edit on every boot (sidecar
    # hub_news_settings.py; 2026-09-11-light-ingest-toggle-undone-on-boot). A malformed cron in
    # the settings keeps the code defaults and is logged, as the boot-time sync already does.
    from src.scheduled_research import hub_news_settings

    _ensure_trade_integrations_on_path()
    pipeline_settings = hub_news_settings.load_pipeline_settings()
    try:
        defaults[:] = hub_news_settings.apply_pipeline_settings(defaults, pipeline_settings)
    except ValueError as exc:
        logger.error("hub news pipeline settings not applied to default jobs: %s", exc)

    # Tight-cadence variants: one per market's existing "-hub-news-ingest-light" job,
    # same config (RSS-only by default via hub_news_light_sources — no extra SearXNG
    # load), just a much shorter interval. Per-market news timeline density for
    # 2026-08-27-market-news-timeline-recording; dedup against already-drained refs
    # is handled by news_staging_store.enqueue_raw_ref's merged-ledger check.
    #
    # Default cadence widened from */5 to */15 (2026-08-30): at every-5-minutes across
    # 8 markets, runs were piling up in the executor's strictly-serial dispatch queue
    # (see 2026-08-30-scheduler-sequential-dispatch-drains-slowly) and individual runs
    # were blowing past the 10-min hub_news_ingest budget
    # (2026-08-30-hub-news-ingest-tight-light-dispatch-timeout-undersized) — raising
    # the timeout papers over the queue backup rather than fixing it, so instead this
    # reduces how often a fresh batch of 8 markets' tight jobs can become
    # simultaneously due, cutting worst-case queue depth ahead of any one run to a
    # third of what it was. Still far denser than -light's default 4-hour cadence, so
    # the tight job still serves its per-market timeline-density purpose.
    tight_cron = get_env_value("HUB_NEWS_TIGHT_INGEST_CRON", "*/15 * * * *").strip() or "*/15 * * * *"
    validate_schedule(tight_cron)
    tight_jobs = []
    for job in defaults:
        if not job.id.endswith("-hub-news-ingest-light"):
            continue
        tight_prompt = (
            job.prompt.replace("Light ", "Tight-cadence ", 1)
            if job.prompt.startswith("Light ")
            else f"Tight-cadence {job.prompt}"
        )
        tight_jobs.append(
            dataclasses.replace(
                job,
                id=job.id.replace("-hub-news-ingest-light", "-hub-news-ingest-tight"),
                prompt=tight_prompt,
                schedule=tight_cron,
                config=dict(job.config),
            )
        )
    defaults.extend(tight_jobs)

    created = 0
    try:
        _ensure_trade_integrations_on_path()
        from trade_integrations.dataflows.news_hub_bridge import sync_scheduled_jobs

        sync_scheduled_jobs()
    except Exception as exc:
        logger.warning("hub news pipeline job sync failed: %s", exc)

    for job_id in _RETIRED_JOB_IDS:
        if store.delete(job_id):
            logger.info("removed retired default index research job %s", job_id)

    # Registration only adds: `nifty-index-calibration` persisted before the unified gate existed
    # keeps running `run_calibration`, which hub-morning-calibration already runs as its
    # index_calibration step. The two ran concurrently on the same 06:00 cron and ledgers and
    # starved each other on the single MiniMax lane (release 2026-10-13: hub-morning-calibration
    # hit 2700 s). Same id+type-matched prune as trade_data_jobs; registration stays the one
    # source of truth. (`nifty-company-research-archive` is left: hub_freshness still names it as
    # the writer of corporate_actions/daily.)
    if skip_unified_duplicates:
        persisted = store.get("nifty-index-calibration")
        if persisted is not None and persisted.config.get("job_type") == JOB_TYPE_INDEX_CALIBRATION:
            store.delete("nifty-index-calibration")
            logger.info("removed nifty-index-calibration: subsumed by hub-morning-calibration")

    for job in defaults:
        existing = store.get(job.id)
        if existing is None:
            store.upsert(job)
            created += 1
            logger.info("registered default index research job %s (%s)", job.id, job.schedule)
            continue

        # A code change to an already-stored job reaches it through the one shared reconcile
        # (store.reconcile_default_job; 2026-08-31-default-job-registration-never-updates-existing-jobs).
        reconcile_default_job(store, job)
    return created
