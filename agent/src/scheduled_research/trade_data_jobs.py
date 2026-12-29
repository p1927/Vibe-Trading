"""Scheduled hub trade-data jobs (fills export, ledger materialization)."""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from src.config.accessor import get_env_config
from src.scheduled_research.child_dispatch import on_research_clock
from src.scheduled_research.models import JobStatus, ScheduledResearchJob, validate_schedule, DEFAULT_JOB_TIMEZONE
from src.scheduled_research.run_outcome import finish_run
from src.scheduled_research.store import ScheduledResearchJobStore
from src.trade.hub_bridge import ensure_trade_stack_path

logger = logging.getLogger(__name__)

TRADE_DATA_ENABLE_SCHEDULER_ENV = "TRADE_DATA_ENABLE_SCHEDULER"
TRADE_FILLS_EXPORT_CRON_ENV = "TRADE_FILLS_EXPORT_CRON"
RESEARCH_HISTORY_ARCHIVE_CRON_ENV = "RESEARCH_HISTORY_ARCHIVE_CRON"
DEFAULT_FILLS_EXPORT_CRON = "0 19 * * *"
DEFAULT_RESEARCH_HISTORY_ARCHIVE_CRON = "35 18 * * *"
DEFAULT_NSE_MACRO_REFRESH_CRON = "15 6 * * *"
DEFAULT_NSE_REPO_CONSISTENCY_CRON = "30 5 * * *"
NSE_MACRO_REFRESH_CRON_ENV = "NSE_MACRO_REFRESH_CRON"
NSE_REPO_CONSISTENCY_CRON_ENV = "NSE_REPO_CONSISTENCY_CRON"

JOB_TYPE_TRADE_FILLS_EXPORT = "trade_fills_export"
JOB_TYPE_RESEARCH_HISTORY_ARCHIVE = "research_history_archive"
JOB_TYPE_NSE_MACRO_REFRESH = "nse_macro_refresh"
JOB_TYPE_NSE_REPO_CONSISTENCY = "nse_repo_consistency"

TRADE_DATA_JOB_TYPES = frozenset({
    JOB_TYPE_TRADE_FILLS_EXPORT,
    JOB_TYPE_RESEARCH_HISTORY_ARCHIVE,
    JOB_TYPE_NSE_MACRO_REFRESH,
    JOB_TYPE_NSE_REPO_CONSISTENCY,
})

_TRUE_VALUES = {"1", "true", "yes", "on"}


def is_trade_data_scheduler_enabled(value: str | None = None) -> bool:
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    explicit = get_env_config().trade.trade_data_enable_scheduler.strip().lower()
    if explicit in _TRUE_VALUES:
        return True
    if explicit in {"0", "false", "no", "off"}:
        return False
    from src.scheduled_research.index_jobs import is_index_scheduler_enabled

    return is_index_scheduler_enabled()


def _ensure_trade_integrations_on_path() -> None:
    ensure_trade_stack_path()


def run_research_history_archive_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    _ensure_trade_integrations_on_path()
    from trade_integrations.context.hub import archive_options_stock_snapshots

    cfg = config or {}
    as_of_date = cfg.get("as_of_date") or None  # unset: the archive keys by the market day itself (D445)
    summary = archive_options_stock_snapshots(as_of_date=as_of_date)
    logger.info("research history archive: %s", summary)
    return summary


def run_trade_fills_export_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    _ensure_trade_integrations_on_path()
    from trade_integrations.env import load_trade_env
    from trade_integrations.hub_storage.openalgo_fills_export import export_openalgo_fills

    load_trade_env()
    cfg = config or {}
    summary = export_openalgo_fills(dry_run=bool(cfg.get("dry_run")))
    logger.info("trade fills export: %s", summary)
    return summary


def run_nse_macro_refresh_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    _ensure_trade_integrations_on_path()
    from trade_integrations.nse_browser.repository import ingest_repository_to_hub, sync_light_repo_seed_layers

    cfg = config or {}
    from tradingagents.dataflows.errors import VendorUnavailableError

    seed_error = ""
    try:
        counts = sync_light_repo_seed_layers(allow_live_fetch=bool(cfg.get("allow_live_fetch", True)))
    except VendorUnavailableError as exc:  # one flow vendor down must not stop the repo -> hub mirror
        counts, seed_error = {}, str(exc)
    repo_counts = ingest_repository_to_hub(skip_repo_sync=True, allow_live_fetch=False)
    # The scheduler fails a run only on `had_errors` / `status == "error"`: a mirror that ingested no row must say so, or it ends
    # `completed`. An unchanged-fingerprint skip (`hub_mirror_skipped`) is the mirror already being current, not an outage.
    ingested = sum(int(v) for k, v in repo_counts.items() if k != "hub_mirror_skipped")
    summary: dict[str, Any] = {"status": "ok", "seed_layers": counts, "repository": repo_counts}
    if ingested <= 0 and not repo_counts.get("hub_mirror_skipped"):
        summary.update(status="no_data", had_errors=True, error="nse macro refresh ingested 0 repository rows")
    if seed_error:
        summary.update(status="error", had_errors=True, error=f"flow source unavailable: {seed_error}")
    logger.info("nse macro refresh: %s", summary)
    return summary


def run_nse_repo_consistency_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    _ensure_trade_integrations_on_path()
    from trade_integrations.nse_browser.repo_consistency import run_repo_consistency_check

    cfg = config or {}
    summary = run_repo_consistency_check(
        trigger_reingest_on_drift=bool(cfg.get("trigger_reingest_on_drift", True)),
    )
    logger.info("nse repo consistency: %s", summary.get("status"))
    return summary


@on_research_clock
def dispatch_trade_data_job_sync(job: ScheduledResearchJob) -> None:
    job_type = str(job.config.get("job_type") or "")
    if job_type == JOB_TYPE_TRADE_FILLS_EXPORT:
        finish_run(job, run_trade_fills_export_job(job.config), "trade fills export")
        return
    if job_type == JOB_TYPE_RESEARCH_HISTORY_ARCHIVE:
        finish_run(job, run_research_history_archive_job(job.config), "research history archive")
        return
    if job_type == JOB_TYPE_NSE_MACRO_REFRESH:
        finish_run(job, run_nse_macro_refresh_job(job.config), "nse macro refresh")
        return
    if job_type == JOB_TYPE_NSE_REPO_CONSISTENCY:
        finish_run(job, run_nse_repo_consistency_job(job.config), "nse repo consistency")
        return
    raise ValueError(f"unsupported trade_data job_type: {job_type!r}")


async def dispatch_trade_data_job(job: ScheduledResearchJob) -> None:
    # The two NSE repository jobs run in a supervised child process (Trade D244): usually seconds,
    # but each has hung to its 2700 s timeout, and a hung thread cannot be stopped.
    from src.scheduled_research.child_dispatch import in_child
    from src.scheduled_research.run_log_buffer import run_logged

    heavy = str(job.config.get("job_type") or "") in {JOB_TYPE_NSE_MACRO_REFRESH, JOB_TYPE_NSE_REPO_CONSISTENCY}
    await run_logged(job, in_child(dispatch_trade_data_job_sync) if heavy else dispatch_trade_data_job_sync)


def register_default_trade_data_jobs(store: ScheduledResearchJobStore) -> int:
    """Register the daily trade-data jobs.

    When the unified hub calibration jobs are on, they subsume the fills export
    (morning) and the options/stock research-history archive (evening), so only
    those two jobs are skipped. The NSE browser jobs (``nse-macro-refresh``,
    ``nse-repo-consistency``) are not covered by the unified path and are always
    registered — a whole-function early return here once left ``nse_browser/*``
    with no daily writer (2026-09-11-nse-browser-jobs-never-registered).

    D80: the whole function used to early-return when ``TRADE_DATA_ENABLE_SCHEDULER``
    was off, leaving every job below unregistered and invisible to the Scheduled UI.
    It now always registers; that switch instead decides whether newly-created jobs
    start paused (docs/DECISIONS.md D80), same as every other job family.
    """
    enabled = is_trade_data_scheduler_enabled()

    from src.scheduled_research.hub_calibration_jobs import (
        is_hub_calibration_scheduler_enabled,
        is_hub_unified_calibration_enabled,
    )
    from src.scheduled_research.job_tier_policy import collection_job_dispatch_enabled, current_stack_profile

    subsumed: list[tuple[str, str]] = []
    if is_hub_calibration_scheduler_enabled() and is_hub_unified_calibration_enabled():
        subsumed.append(("hub-research-history-archive", JOB_TYPE_RESEARCH_HISTORY_ARCHIVE))
        # The unified morning job is collection work and dispatches on release only, while every tier has its
        # own sandbox DB: off release the per-tier fills export stays the thing that reads it.
        if collection_job_dispatch_enabled(current_stack_profile()):
            subsumed.append(("hub-trade-fills-export", JOB_TYPE_TRADE_FILLS_EXPORT))

    created = 0
    now_ms = int(time.time() * 1000)

    # Registration only adds; rows persisted before the gate existed would keep running the
    # work the unified jobs already do. Registration stays the one source of truth.
    for job_id, job_type in subsumed:
        job = store.get(job_id)
        if job is not None and job.config.get("job_type") == job_type:
            store.delete(job_id)
            logger.info("removed %s: subsumed by the unified hub calibration jobs", job_id)
    created += _register_fills_and_archive_jobs(store, now_ms, enabled, skip={job_id for job_id, _ in subsumed})
    created += _register_nse_browser_jobs(store, now_ms, enabled)
    return created


def _register_fills_and_archive_jobs(
    store: ScheduledResearchJobStore, now_ms: int, enabled: bool, *, skip: set[str]
) -> int:
    created = 0
    reason = None if enabled else "TRADE_DATA_ENABLE_SCHEDULER disabled (D80)"
    fills_cron = get_env_config().trade.trade_fills_export_cron.strip()
    validate_schedule(fills_cron)
    fills_job_id = "hub-trade-fills-export"
    if fills_job_id not in skip and store.get(fills_job_id) is None:
        store.upsert(
            ScheduledResearchJob(
                id=fills_job_id,
                prompt="Export OpenAlgo sandbox fills and sync execution parquet",
                schedule=fills_cron,
                timezone=DEFAULT_JOB_TIMEZONE,
                next_run_at=now_ms,
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_TRADE_FILLS_EXPORT},
                paused=not enabled,
                auto_paused_reason=reason,
            )
        )
        logger.info("registered default trade data job %s (%s, paused=%s)", fills_job_id, fills_cron, not enabled)
        created += 1

    archive_cron = get_env_config().trade.research_history_archive_cron.strip()
    validate_schedule(archive_cron)
    archive_job_id = "hub-research-history-archive"
    if archive_job_id not in skip and store.get(archive_job_id) is None:
        store.upsert(
            ScheduledResearchJob(
                id=archive_job_id,
                prompt="Archive options and stock research snapshots to history/",
                schedule=archive_cron,
                timezone=DEFAULT_JOB_TIMEZONE,
                next_run_at=now_ms,
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_RESEARCH_HISTORY_ARCHIVE},
                paused=not enabled,
                auto_paused_reason=reason,
            )
        )
        logger.info("registered default trade data job %s (%s, paused=%s)", archive_job_id, archive_cron, not enabled)
        created += 1
    return created


def _register_nse_browser_jobs(store: ScheduledResearchJobStore, now_ms: int, enabled: bool) -> int:
    created = 0
    reason = None if enabled else "TRADE_DATA_ENABLE_SCHEDULER disabled (D80)"
    nse_cron = get_env_config().trade.nse_macro_refresh_cron.strip()
    validate_schedule(nse_cron)
    nse_job_id = "nse-macro-refresh"
    if store.get(nse_job_id) is None:
        store.upsert(
            ScheduledResearchJob(
                id=nse_job_id,
                prompt="Refresh NSE browser repo seed layers and hub macro datasets",
                schedule=nse_cron,
                timezone=DEFAULT_JOB_TIMEZONE,
                next_run_at=now_ms,
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_NSE_MACRO_REFRESH},
                paused=not enabled,
                auto_paused_reason=reason,
            )
        )
        logger.info("registered default trade data job %s (%s, paused=%s)", nse_job_id, nse_cron, not enabled)
        created += 1

    consistency_cron = get_env_config().trade.nse_repo_consistency_cron.strip()
    validate_schedule(consistency_cron)
    consistency_job_id = "nse-repo-consistency"
    if store.get(consistency_job_id) is None:
        store.upsert(
            ScheduledResearchJob(
                id=consistency_job_id,
                prompt="Daily NSE repo vs hub consistency check with light repair on drift",
                schedule=consistency_cron,
                timezone=DEFAULT_JOB_TIMEZONE,
                next_run_at=now_ms,
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={
                    "job_type": JOB_TYPE_NSE_REPO_CONSISTENCY,
                    "trigger_reingest_on_drift": True,
                },
                paused=not enabled,
                auto_paused_reason=reason,
            )
        )
        logger.info("registered default trade data job %s (%s, paused=%s)", consistency_job_id, consistency_cron, not enabled)
        created += 1

    return created
