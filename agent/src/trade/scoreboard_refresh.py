"""The one track-scoreboard recompute path: the POST route and the scheduled job both start it here.

The walk-forward takes minutes, so it runs on its own thread, one at a time per process. A second
start while one runs returns the running job (`started: False`) instead of queueing another.
"""

from __future__ import annotations

import contextvars
import logging
import threading
from datetime import datetime, timezone
from typing import Any

from src.api.helpers import redacted_error_detail

logger = logging.getLogger(__name__)

MANUAL_BUDGET_MS = 5_400_000  # the measured 50 min recompute plus margin (the release drain caps its wait at 2 h)

_LOCK = threading.Lock()
_JOB: dict[str, Any] = {}  # latest recompute: {job_id, state, ticker, started_at, finished_at, error}
_THREAD: threading.Thread | None = None


def current_job() -> dict[str, Any] | None:
    return dict(_JOB) or None


def running_manual_jobs() -> list[dict[str, Any]]:
    """The recompute, in the scheduled-job list shape, while it runs. A release promotion reads this next to
    the scheduled executor's running list (stack_scheduler_running_jobs) so it waits instead of killing
    a browser-started recompute; a finished one is no longer listed."""
    job = dict(_JOB)
    if job.get("state") != "running":
        return []
    started = datetime.fromisoformat(job["started_at"])
    return [{
        "id": job["job_id"],
        "status": "running",
        "last_run_at": int(started.timestamp() * 1000),
        "config": {"dispatch_timeout_ms": MANUAL_BUDGET_MS},
    }]


def history_days(key: str, days: int) -> int:
    """A refresh must never silently shrink an already-cached wider window back to the 730-day floor
    ([[2026-08-29-strategy-promotion-default-history-window-too-short-for-low-frequency-candidates]]):
    a wide window (an explicit `days=5000` run for a low-frequency strategy) is sticky."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.dataflows.index_research.prediction_algorithms.evaluator.scoreboard import load_scoreboard

    cached_history_days = int((load_scoreboard(key) or {}).get("history_days") or 0)
    return max(days, 730, cached_history_days)


def _run(job: dict[str, Any], key: str, days: int, horizon_days: int | None, eval_step: int) -> None:
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.index_research.prediction_algorithms.factor_signals import FACTOR_GROUPS
        from trade_integrations.dataflows.index_research.prediction_algorithms.evaluator.walk_forward import (
            run_factor_group_walk_forward,
            run_strategy_walk_forward,
            run_track_walk_forward,
        )

        track = run_track_walk_forward(ticker=key, days=days, horizon_days=horizon_days, eval_step=eval_step)
        strategy = run_strategy_walk_forward(ticker=key, days=days, horizon_days=horizon_days)
        groups = [run_factor_group_walk_forward(group=g, ticker=key, days=days, horizon_days=horizon_days)
                  for g in FACTOR_GROUPS]
        # a walk-forward that could not run answers {"status": "error"} instead of raising
        errors = [str(r.get("message")) for r in (track, strategy, *groups) if isinstance(r, dict) and r.get("status") == "error"]
        job["state"] = "failed" if errors else "done"
        job["error"] = "; ".join(dict.fromkeys(errors)) or None
    except Exception as exc:  # the job's state is the only place a background failure can surface
        logger.exception("track-scoreboard recompute failed for %s", key)
        job["state"] = "failed"
        job["error"] = redacted_error_detail(exc)
        if type(exc).__name__ == "PipelineCancelledError":
            job["cancelled"] = exc.reason
    finally:
        job["finished_at"] = datetime.now(timezone.utc).isoformat()
        _LOCK.release()


def start_refresh(
    key: str, days: int = 365, horizon_days: int | None = None, eval_step: int = 5
) -> tuple[bool, dict[str, Any]]:
    """Start the recompute unless one runs. Returns (started, job); poll `current_job()` for `state`."""
    global _THREAD
    if not _LOCK.acquire(blocking=False):
        return False, dict(_JOB)
    try:
        # Validate disk-backed history before replacing the last truthful job state.
        effective_days = history_days(key, days)
        previous_job = dict(_JOB)
        previous_thread = _THREAD
        try:
            _JOB.clear()
            _JOB.update(
                {
                    "job_id": f"scoreboard-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')}",
                    "state": "running",
                    "ticker": key,
                    "started_at": datetime.now(timezone.utc).isoformat(),
                    "finished_at": None,
                    "error": None,
                }
            )
            _THREAD = threading.Thread(
                # the caller's context carries a scheduled job's cancel scope into the walk-forward
                target=contextvars.copy_context().run,
                args=(_run, _JOB, key, effective_days, horizon_days, eval_step),
                name="track-scoreboard-refresh",
                daemon=True,
            )
            _THREAD.start()
        except Exception:
            _JOB.clear()
            _JOB.update(previous_job)
            _THREAD = previous_thread
            raise
    except Exception:
        _LOCK.release()
        raise
    return True, dict(_JOB)


def refresh_and_wait(key: str, days: int = 365, horizon_days: int | None = None, eval_step: int = 5) -> dict[str, Any]:
    """The scheduled job's entry: the same `start_refresh`, then block until the run ends. Raises when it
    failed, so the scheduler records a failed run. A run already in flight is reported, not duplicated.
    Unlike the operator's Recompute (`start_refresh`), it reuses a saved report computed from exactly today's
    input and configuration."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.dataflows.index_research.prediction_algorithms.evaluator.walk_forward import (
        track_scoreboard_is_current,
    )

    if track_scoreboard_is_current(key, history_days(key, days), horizon_days, eval_step):
        return {"status": "skipped", "reason": "scoreboard_current"}
    started, job = start_refresh(key, days, horizon_days, eval_step)
    if not started:
        return {"status": "skipped", "reason": "refresh_in_flight", "job": job}
    thread = _THREAD
    if thread is not None:
        thread.join()
    final = current_job() or job
    if final.get("cancelled"):  # the user's Cancel, not a failure: the executor records it as cancelled
        from trade_integrations.dataflows.index_research.pipeline_cancel import PipelineCancelledError

        raise PipelineCancelledError(final["cancelled"])
    if final.get("state") != "done":
        raise RuntimeError(f"track-scoreboard recompute for {key} {final.get('state')}: {final.get('error')}")
    return {"status": "ok", "job": final}
