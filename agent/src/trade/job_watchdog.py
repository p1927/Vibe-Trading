"""Shared stuck-job watchdog for every file-backed job store, plus the stop-watcher and collector checks.

``index_prediction_run_jobs.py``, ``recording_jobs.py``, and
``external_predictions_run_jobs.py`` each implement the identical
zombie/queued/stale reconciliation pattern (see each module's
``reconcile_job``/``reconcile_all_active_jobs``), but reconciliation only
ever ran when something polled ``get_active_job``/``get_job`` — a crashed
worker for a job nobody is polling (closed tab, unattended cron run) would
sit reporting "running" forever. Rather than run three near-identical
background threads (one per module), this module runs one shared loop that
hydrates and reconciles all three job stores together.
"""

from __future__ import annotations

import logging
import threading
import time

from src.config.accessor import get_env_config

logger = logging.getLogger(__name__)

_watchdog_thread: threading.Thread | None = None
_watchdog_stop = threading.Event()
_watchdog_lock = threading.RLock()


def _job_stores():
    """Every file-backed job store: the one list the watchdog reconciles (a store missing here
    reports a crashed, unpolled worker as "running" forever)."""
    from src.trade import (
        external_predictions_run_jobs,
        forecast_engine_run_jobs,
        index_prediction_run_jobs,
        recording_jobs,
    )

    return (
        index_prediction_run_jobs,
        recording_jobs,
        external_predictions_run_jobs,
        forecast_engine_run_jobs,
    )


def _hydrate_all() -> None:
    for module in _job_stores():
        try:
            module.hydrate_jobs_from_disk()
        except Exception:  # pragma: no cover - hydration must never block startup
            logger.exception("job watchdog hydration failed for %s", module.__name__)


def reconcile_all_job_stores() -> int:
    """Run reconciliation over every active job in every job store. Returns total terminalized."""
    total = 0
    for module in _job_stores():
        try:
            total += module.reconcile_all_active_jobs()
        except Exception:  # pragma: no cover - one store's failure must not skip the others
            logger.exception("job watchdog reconciliation failed for %s", module.__name__)
    return total


def check_stop_watch() -> None:
    """Phone the owner when a held position's stop watcher is down. Here because this loop runs from boot, while
    the job executor (and its watch ticks) stays paused until someone resumes it."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.proposals import tell_unwatched_positions

    tell_unwatched_positions(after_boot=False)


def send_day_reports() -> None:
    """Each agent's end-of-day phone message, once its market closed. Here for the same reason as the stop watch."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.day_report import send_day_reports as send

    send()


def check_collectors() -> None:
    """Phone the owner when a data collector stopped. Here for the same reason as the stop watch."""
    from src.scheduled_research.missed_runs import tell_stopped_collectors
    from src.scheduled_research.store import default_store

    tell_stopped_collectors(default_store(), int(time.time() * 1000))


def resend_phone_alerts() -> None:
    """Send what the phone still owes: otherwise only a process that reports something tries again."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.observability.issues import resend_unsent_phone_alerts

    resend_unsent_phone_alerts()


def _watchdog_loop(interval_seconds: float) -> None:
    _hydrate_all()
    while not _watchdog_stop.wait(interval_seconds):
        try:
            reconciled = reconcile_all_job_stores()
            if reconciled:
                logger.warning("job watchdog reconciled %d job(s)", reconciled)
        except Exception:  # pragma: no cover - watchdog must never die
            logger.exception("job watchdog iteration failed")
        try:
            check_stop_watch()
        except Exception:
            logger.exception("stop watcher check failed")
        try:
            send_day_reports()
        except Exception:
            logger.exception("end-of-day report failed")
        try:
            check_collectors()
        except Exception:
            logger.exception("collector check failed")
        try:
            resend_phone_alerts()
        except Exception:
            logger.exception("phone alert resend failed")


def start_job_watchdog(interval_seconds: float | None = None) -> None:
    """Start the shared background reconciliation loop (idempotent, safe to call repeatedly)."""
    global _watchdog_thread
    with _watchdog_lock:
        if _watchdog_thread is not None and _watchdog_thread.is_alive():
            return
        _watchdog_stop.clear()
        if interval_seconds is None:
            interval_seconds = float(get_env_config().trade.job_watchdog_interval_seconds)
        _watchdog_thread = threading.Thread(
            target=_watchdog_loop,
            args=(interval_seconds,),
            name="job-watchdog",
            daemon=True,
        )
        _watchdog_thread.start()


def stop_job_watchdog(timeout: float = 5.0) -> None:
    """Stop the shared background reconciliation loop, if running."""
    global _watchdog_thread
    _watchdog_stop.set()
    with _watchdog_lock:
        thread = _watchdog_thread
        _watchdog_thread = None
    if thread is not None:
        thread.join(timeout=timeout)
