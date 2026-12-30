"""List and control index-prediction scheduled jobs."""

from __future__ import annotations

import logging
import time
from typing import Any

from src.scheduled_research.executor import is_due, is_job_stale_running
from src.scheduled_research.index_jobs import (
    INDEX_JOB_TYPES,
    JOB_TYPE_HUB_NEWS_ENTITY,
    JOB_TYPE_HUB_NEWS_INGEST,
    register_default_index_jobs,
)
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.pause_control import (
    JobAlreadyRunningError,
    JobPausedError,
    set_job_enabled,
    pull_due_now,
    trigger_job_now,
)
from src.scheduled_research.store import ScheduledResearchJobStore

JOB_LABELS: dict[str, str] = {
    "index_factor_snapshot": "Daily factor snapshot",
    "index_research": "Full index research (weekly)",
    "index_plan_refresh": "Live prediction refresh (poll)",
    "index_calibration": "Ledger reconcile + model retrain",
    "company_research_archive": "Archive company research",
    "index_prediction_post_close": "Post-close prediction refresh",
    "hub_news_entity": "Hub news entity pipeline",
    "hub_news_ingest": "Hub news ingest",
    "news_quality_eval": "Hub news quality eval",
}

JOB_DESCRIPTIONS: dict[str, str] = {
    "index_factor_snapshot": "Collects macro + constituent factors into the factor store (default 18:00 IST).",
    "index_research": "Runs full Nifty pipeline with constituent refresh (default Mon 08:00).",
    "index_plan_refresh": "Light refresh when news/macro drifts (default every 5 min when enabled).",
    "index_calibration": "Reconciles prediction ledger and retrains macro ridge (default 06:00).",
    "company_research_archive": "Copies latest company research to history/ for backtest replay (18:30).",
    "index_prediction_post_close": "Weekly flows, backtest, counterfactual, and data audit refresh.",
    "hub_news_entity": "Drains staging refs into distilled events; maintenance mode compacts and repairs.",
    "hub_news_ingest": "Fetches RSS, SearXNG, and watcher headlines into the staging queue.",
    "news_quality_eval": "Scores news enrichment quality against the golden dataset via MLflow + DeepEval (default nightly, 02:00 IST).",
}

logger = logging.getLogger(__name__)


def _job_display_label(job: ScheduledResearchJob) -> str:
    job_type = str(job.config.get("job_type") or "")
    label = JOB_LABELS.get(job_type, job_type or job.id)
    mode = str(job.config.get("mode") or "").strip().lower()
    if job_type == JOB_TYPE_HUB_NEWS_ENTITY and mode:
        label += {"drain": " (drain)", "maintenance": " (maintenance)", "full": " (full)"}.get(mode, f" ({mode})")
    elif job_type == JOB_TYPE_HUB_NEWS_INGEST and mode:
        # `-tight` is a verbatim clone of `-light` at a denser cadence (index_jobs), so only its id tells them apart.
        label += " (tight)" if job.id.endswith("-hub-news-ingest-tight") else f" ({mode})"
    # One job per market shares a label ("Hub news ingest (full)" nine times): the market tells the rows apart.
    # The India job carries no market; it is the unqualified one.
    market = str(job.config.get("market") or "").strip().upper()
    return f"{label} [{market}]" if market and market != "IN" else label


def _entity_backpressure_threshold() -> int:
    # No fallback value: a made-up 400 here read as the real threshold. The only caller,
    # _hub_news_pipeline_health, reports a failure as {"error": ...}.
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.dataflows.news_hub_bridge import entity_backpressure_threshold

    return entity_backpressure_threshold()


def _hub_news_pipeline_health() -> dict[str, Any]:
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import (
            distillation_queue_stats as pipeline_pause_status,
        )
        from trade_integrations.dataflows.news_hub_bridge import (
            load_entity_worker_last_summary,
            staging_queue_detail,
        )

        pause = pipeline_pause_status(ticker="NIFTY")
        staging = staging_queue_detail(ticker="NIFTY")
        queued = int(staging.get("queued") or 0)
        threshold = _entity_backpressure_threshold()
        worker_last = load_entity_worker_last_summary() or {}
        processed = int(worker_last.get("processed") or 0)
        drain_rate_per_hour = processed * 4.0 if processed > 0 else None
        estimated_drain_hours = None
        if drain_rate_per_hour and drain_rate_per_hour > 0 and queued > 0:
            estimated_drain_hours = round(queued / drain_rate_per_hour, 1)
        return {
            "queued": queued,
            "oldest_pending_seconds": staging.get("oldest_pending_seconds"),
            "pipeline_paused": bool(pause.get("pipeline_paused")),
            "pause_reason": str(pause.get("pause_reason") or ""),
            "user_message": str(pause.get("user_message") or ""),
            "minimax_configured": bool(pause.get("minimax_configured")),
            "generative_adapter_configured": bool(pause.get("generative_adapter_configured")),
            "worker_last": worker_last,
            "backpressure_active": queued >= threshold,
            "backpressure_threshold": threshold,
            "drain_rate_per_hour": drain_rate_per_hour,
            "estimated_drain_hours": estimated_drain_hours,
        }
    except Exception as exc:
        return {"error": str(exc)}


def _index_quote_health() -> dict[str, Any]:
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.index_research.spot_fetch import (
            check_openalgo_index_quote_health,
        )

        healthy, error = check_openalgo_index_quote_health("NIFTY")
        return {"healthy": healthy, "error": error}
    except Exception as exc:
        return {"error": str(exc)}


def _scheduler_master_enabled() -> bool:
    from src.config.accessor import get_env_config

    return bool(get_env_config().agent_tuning.vibe_trading_enable_scheduler)


def _env_flags() -> dict[str, Any]:
    from src.config.accessor import get_env_config

    tuning = get_env_config().agent_tuning
    return {
        "vibe_trading_enable_scheduler": bool(tuning.vibe_trading_enable_scheduler),
        "index_research_enable_scheduler": bool(tuning.index_research_enable_scheduler),
        "index_monitor_enable_scheduler": bool(tuning.index_monitor_enable_scheduler),
    }


def _executor_is_running() -> bool:
    if not _scheduler_master_enabled():
        return False
    try:
        from src.api.scheduled_routes import _get_scheduled_research_executor

        return bool(_get_scheduled_research_executor().is_running)
    except Exception:
        return False


def _wake_executor() -> None:
    try:
        from src.api.scheduled_routes import _get_scheduled_research_executor

        executor = _get_scheduled_research_executor()
        wake = getattr(executor, "wake", None)
        if callable(wake):
            wake()
    except Exception:
        logger.warning("scheduled executor wake failed", exc_info=True)


def _serialize_job(job: ScheduledResearchJob) -> dict[str, Any]:
    job_type = str(job.config.get("job_type") or "")
    paused = job.paused
    now_ms = int(time.time() * 1000)
    stale_running = is_job_stale_running(job, now_ms)
    return {
        "id": job.id,
        "prompt": job.prompt,
        "schedule": job.schedule,
        "timezone": job.timezone,  # the zone the cron is read in; None = UTC
        "status": job.status.value,
        "paused": paused,
        "auto_paused_reason": job.auto_paused_reason,
        "stale_running": stale_running,
        "enabled": not paused and job.status != JobStatus.FAILED,
        "job_type": job_type,
        "label": _job_display_label(job),
        "description": JOB_DESCRIPTIONS.get(job_type, ""),
        "ticker": job.config.get("ticker", "NIFTY"),
        "next_run_at": job.next_run_at,
        "last_run_at": job.last_run_at,
        "created_at": job.created_at,
        "last_error": job.last_error,
        "last_result_summary": job.last_result_summary,
        "consecutive_failures": job.consecutive_failures,
        "config": dict(job.config),
    }


def list_index_prediction_jobs(store: ScheduledResearchJobStore | None = None) -> dict[str, Any]:
    """Return index prediction cron jobs and master scheduler flags."""
    store = store or ScheduledResearchJobStore()
    register_default_index_jobs(store)
    jobs = [
        job
        for job in store.load().values()
        if str(job.config.get("job_type") or "") in INDEX_JOB_TYPES
    ]
    jobs.sort(key=lambda j: j.id)
    master_env = _scheduler_master_enabled()
    executor_running = _executor_is_running()
    return {
        "status": "ok",
        "env": _env_flags(),
        "master_scheduler_env_enabled": master_env,
        "master_scheduler_running": executor_running,
        "executor_is_running": executor_running,
        "jobs": [_serialize_job(job) for job in jobs],
        "news_pipeline": _hub_news_pipeline_health(),
        "index_quote": _index_quote_health(),
    }


def pause_index_prediction_job(job_id: str, store: ScheduledResearchJobStore | None = None) -> dict[str, Any]:
    """Pause the job's recurring schedule.

    Goes through the shared ``set_job_enabled`` mutation path (sets
    ``paused``, never ``status``) so this can never diverge from the
    generic Scheduler tab's pause/resume.
    """
    store = store or ScheduledResearchJobStore()
    job = store.get(job_id)
    if job is None or str(job.config.get("job_type") or "") not in INDEX_JOB_TYPES:
        return {"status": "error", "message": f"index job {job_id} not found"}
    job = set_job_enabled(job_id, False, store=store)
    if job is None:  # deleted between the lookup above and the mutation
        return {"status": "error", "message": f"index job {job_id} not found"}
    return {"status": "ok", "job": _serialize_job(job)}


def resume_index_prediction_job(job_id: str, store: ScheduledResearchJobStore | None = None) -> dict[str, Any]:
    """Resume the job's recurring schedule.

    Clears ``paused``/``auto_paused_reason`` via ``set_job_enabled``. If the
    job isn't currently RUNNING, this also clears any failure state and
    schedules an immediate retry (the pre-existing "resume doubles as
    recovery" behavior for a FAILED job) — but a live run is never demoted
    back to PENDING out from under itself.
    """
    store = store or ScheduledResearchJobStore()
    job = store.get(job_id)
    if job is None or str(job.config.get("job_type") or "") not in INDEX_JOB_TYPES:
        return {"status": "error", "message": f"index job {job_id} not found"}
    job = set_job_enabled(job_id, True, store=store)
    if job is None:  # deleted between the lookup above and the mutation
        return {"status": "error", "message": f"index job {job_id} not found"}
    # One transaction, field-scoped write: the whole-record `upsert` of the snapshot `set_job_enabled`
    # returned reverted any run state the executor wrote since, and could demote a run that had just started.
    with store.transaction():
        job = store.get(job_id) or job
        if job.status != JobStatus.RUNNING:
            pull_due_now(job, int(time.time() * 1000))
            job = store.update_run_state(
                job_id, status=JobStatus.PENDING, next_run_at=job.next_run_at, last_error=None, consecutive_failures=0
            ) or job
    _wake_executor()
    return {"status": "ok", "job": _serialize_job(job)}


def trigger_index_prediction_job(job_id: str, store: ScheduledResearchJobStore | None = None) -> dict[str, Any]:
    """Make this job due now; it does NOT fire it immediately.

    This is the Prediction tab's "run now" action — it does not enable a
    paused job (full schedule control lives on the Scheduler tab), so it
    errors if the job is currently paused or already running. Under the
    hood it calls the same ``trigger_job_now`` used by the generic
    ``/scheduled-runs/{id}/trigger`` route: it only sets ``next_run_at =
    now`` and grants no dispatch priority, so the job still competes under
    D11 admission and can wait behind an overdue backlog (see
    .claude/backlog/items/2026-09-16-trigger-docstring-promises-immediate-dispatch.md).
    The returned job dict's ``due_jobs_ahead`` says how many other jobs were
    due at the same moment.
    """
    store = store or ScheduledResearchJobStore()
    job = store.get(job_id)
    if job is None or str(job.config.get("job_type") or "") not in INDEX_JOB_TYPES:
        return {"status": "error", "message": f"index job {job_id} not found"}
    try:
        job = trigger_job_now(job_id, store=store)
    except JobPausedError:
        return {"status": "error", "message": f"index job {job_id} is paused; resume it in the Scheduler tab first"}
    except JobAlreadyRunningError:
        return {"status": "error", "message": f"index job {job_id} is already running"}
    _wake_executor()
    serialized = _serialize_job(job)
    now_ms = int(time.time() * 1000)
    serialized["due_jobs_ahead"] = sum(
        1 for other in store.load().values() if other.id != job.id and is_due(other, now_ms)
    )
    return {"status": "ok", "job": serialized}


def cancel_index_prediction_job(job_id: str, store: ScheduledResearchJobStore | None = None) -> dict[str, Any]:
    """Cancel the job's currently running execution without pausing its schedule."""
    from src.scheduled_research.pause_control import JobNotRunningError, cancel_running_job

    store = store or ScheduledResearchJobStore()
    job = store.get(job_id)
    if job is None or str(job.config.get("job_type") or "") not in INDEX_JOB_TYPES:
        return {"status": "error", "message": f"index job {job_id} not found"}
    try:
        job = cancel_running_job(job_id, store=store)
    except JobNotRunningError as exc:
        return {"status": "error", "message": str(exc)}
    return {"status": "ok", "job": _serialize_job(job)}
