"""Shared stuck-job watchdog for every file-backed job store, plus the stop-watcher, collector and liveness checks.

``index_prediction_run_jobs.py``, ``recording_jobs.py``, and
``external_predictions_run_jobs.py`` each implement the identical
zombie/queued/stale reconciliation pattern (see each module's
``reconcile_job``/``reconcile_all_active_jobs``), but reconciliation only
ever ran when something polled ``get_active_job``/``get_job`` — a crashed
worker for a job nobody is polling (closed tab, unattended cron run) would
sit reporting "running" forever. Rather than run three near-identical
background threads (one per module), this module runs one shared loop that
hydrates and reconciles all three job stores together.

``/health`` answers whatever the background work does, so this loop also tells the owner about work that
stopped inside a healthy process (D897): each check runs on its own thread and one that hangs holds up no
other, the boot loops leave a :func:`beat`, and OpenAlgo's price feed is asked for a WebSocket handshake.
"""

from __future__ import annotations

import logging
import socket
import threading
import time
from collections.abc import Callable
from urllib.parse import urlparse

from src.config.accessor import get_env_config

logger = logging.getLogger(__name__)

_watchdog_thread: threading.Thread | None = None
_watchdog_stop = threading.Event()
_watchdog_lock = threading.RLock()

#: how long one check, or one turn of a boot loop, may take before the owner is told
STUCK_AFTER_S = 900.0
#: how long the pass waits for a check before it goes on to the next one
_CHECK_WAIT_S = 30.0
#: a thing still stuck is written again this often (the phone rings once a day per thing anyway)
_REPEAT_S = 3600.0
_running: dict[str, tuple[threading.Thread, float]] = {}
_beats: dict[str, float] = {}
_told: dict[str, float] = {}
_feed_failures = 0


def beat(name: str, now: float | None = None) -> None:
    """A boot loop says it is turning; :func:`check_loops` tells the owner when one stops saying so."""
    _beats[name] = time.monotonic() if now is None else now


def forget(name: str) -> None:
    """The loop was stopped on purpose."""
    _beats.pop(name, None)


def _judge(name: str, problem: str | None, now: float) -> None:
    """Raise ``problem`` about ``name`` (phone), or close what was raised once there is none."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    try:
        from trade_integrations.observability.hooks import safe_emit
        from trade_integrations.observability.issues import resolve_event_issue
    except ImportError:  # standalone vibetrading install: no phone to ring
        return
    if problem is None:
        _told.pop(name, None)
        resolve_event_issue("system", "background_work_stuck", {"job_id": name})
    elif now - _told.get(name, float("-inf")) >= _REPEAT_S:
        _told[name] = now
        safe_emit("system", "background_work_stuck", level="error", detail={"job_id": name, "message": problem})


def check_loops(now: float | None = None) -> None:
    now = time.monotonic() if now is None else now
    for name, last in list(_beats.items()):
        stuck = now - last >= STUCK_AFTER_S
        _judge(name, f"{name.capitalize()} has not run for {int((now - last) // 60)} minutes. "
               "Restart the Vibe API." if stuck else None, now)


def check_price_feed() -> None:
    """OpenAlgo's WebSocket proxy is a thread of its own: its web port answers when the proxy does not."""
    global _feed_failures
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.openalgo.ws_client import ws_enabled, ws_url
    from trade_integrations.stack_ports import openalgo_host

    if not ws_enabled():
        return
    web = urlparse(openalgo_host())
    try:
        socket.create_connection((web.hostname, web.port or (443 if web.scheme == "https" else 80)), 3).close()
    except OSError:  # OpenAlgo itself is down: its own probe and alerts say so
        _feed_failures = 0
        return
    import websocket

    try:
        websocket.create_connection(ws_url(), timeout=5).close()
        _feed_failures = 0
    except (OSError, websocket.WebSocketException) as exc:
        _feed_failures += 1
        logger.warning("OpenAlgo WebSocket proxy did not answer: %s", exc)
    if _feed_failures != 1:  # one miss may be a restart in progress
        _judge("live price feed", "Live prices are not streaming: OpenAlgo is up but its WebSocket proxy does "
               "not answer. Restart OpenAlgo." if _feed_failures else None, time.monotonic())


def run_checks(checks: tuple[tuple[str, Callable[[], object]], ...], now: float | None = None,
               wait_s: float = _CHECK_WAIT_S) -> None:
    """Run each check on its own thread, never two of one at once. One that hangs is skipped, then told."""
    now = time.monotonic() if now is None else now
    for name, check in checks:
        try:
            thread, since = _running.get(name, (None, now))
            if thread is not None and thread.is_alive():
                if now - since >= STUCK_AFTER_S:
                    _judge(name, f"The {name} has been hanging for {int((now - since) // 60)} minutes. "
                           "Restart the Vibe API.", now)
                continue
            if thread is not None:
                _judge(name, None, now)
            thread = threading.Thread(target=_guarded, args=(name, check), name=f"watchdog: {name}", daemon=True)
            _running[name] = (thread, now)
            thread.start()
            thread.join(wait_s)
        except Exception:  # pragma: no cover - telling about one check must not skip the rest
            logger.exception("%s could not be run or judged", name)


def _guarded(name: str, check: Callable[[], object]) -> None:
    try:
        check()
    except Exception:
        logger.exception("%s failed", name)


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


def _reconcile() -> None:
    reconciled = reconcile_all_job_stores()
    if reconciled:
        logger.warning("job watchdog reconciled %d job(s)", reconciled)


def _watchdog_loop(interval_seconds: float) -> None:
    _hydrate_all()
    while not _watchdog_stop.wait(interval_seconds):
        run_checks((
            ("job reconciliation", _reconcile),
            ("stop watcher check", check_stop_watch),
            ("end-of-day report", send_day_reports),
            ("collector check", check_collectors),
            ("phone alert resend", resend_phone_alerts),
            ("background loop check", check_loops),
            ("price feed check", check_price_feed),
        ))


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
