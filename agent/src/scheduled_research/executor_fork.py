"""Fork behaviour of the scheduled-research executor.

Fork-only sidecar for ``executor.py`` (an upstream file), per docs/FORK_CONVENTIONS.md:
slot-pool dispatch with per-type caps (``dispatch_admission.py``, D11), the separate
operational-tier loop, the stale watchdog, the release-tier collection gate, dispatch
timeouts with their observability, interrupted-run recording, shutdown drain/recovery,
startup backlog deferral and the liveness report.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Optional

from src.scheduled_research import stuck_jobs
from src.scheduled_research.dispatch_admission import DispatchPool, record_dispatch_duration
from src.scheduled_research.job_tier_policy import (
    collection_job_dispatch_enabled,
    current_stack_profile,
    defer_reason,
    is_collection_job,
    is_operational_tier_job,
)
from src.scheduled_research.missed_runs import record_missed_runs
from src.scheduled_research.models import DeliveryRecord, JobStatus, ScheduledResearchJob
from src.scheduled_research.run_outcome import (
    LAST_RESULT_CONFIG_KEY,
    record_interrupted_run,
    store_result_summary,
)
from src.scheduled_research.staleness import (
    _autonomous_watch_target_running,
    _request_pipeline_cancel_on_dispatch_timeout,
    _watchdog_interval_ms,
    dispatch_timeout_ms_for,
    is_job_stale_running,
    stale_running_ms_for,
)
from src.scheduling.kernel import SchedulerKernel
from src.scheduling.triggers import next_due

try:  # sidecar (docs/FORK_CONVENTIONS.md): Trade owns the budget mechanism, this fork calls it
    from trade_integrations.job_deadline import job_deadline as _job_dispatch_budget
except ImportError:  # pragma: no cover - standalone vibetrading install, outside the monorepo
    from contextlib import contextmanager as _contextmanager

    @_contextmanager
    def _job_dispatch_budget(seconds):  # type: ignore[misc]
        """No-op when this agent runs outside the Trade monorepo (its packaged CLI does)."""
        yield


# The executor's own logger: one place to read a run's lines, whichever half wrote them.
logger = logging.getLogger("src.scheduled_research.executor")

DEFAULT_SHUTDOWN_DRAIN_GRACE_MS = 5_000

#: Wall-clock ms when this process imported the executor, i.e. when it booted. Reported by
#: ``liveness()`` so a caller can tell "never resumed since this process started" from "resumed,
#: then reset by a restart".
_PROCESS_STARTED_MS = int(time.time() * 1000)


def _job_type(job: ScheduledResearchJob) -> str:
    return str((job.config or {}).get("job_type") or "")


def is_user_research(job: ScheduledResearchJob) -> bool:
    """A user-authored prompt job: a paid agent run, as opposed to a code-registered job type."""
    return job.executor_kind == "prompt" and not _job_type(job)


def _collection_dispatch_blocked(job: ScheduledResearchJob) -> bool:
    """True if *job* is a data-collection job type and this process isn't
    ``STACK_PROFILE=release``: release is the sole active collector. Read once per call, not
    cached, so a STACK_PROFILE change takes effect without a process restart."""
    if not is_collection_job(_job_type(job)):
        return False
    return not collection_job_dispatch_enabled(current_stack_profile())


def _is_no_live_spot(exc: BaseException) -> bool:
    try:
        from trade_integrations.dataflows.index_research.spot_fetch import is_no_live_spot_error
    except ImportError:
        return False
    return is_no_live_spot_error(exc)


class ForkExecutorBehaviour:
    """Mixed into ``ScheduledResearchExecutor``; uses its store, clock, kernel and dispatcher."""

    def _init_fork_state(self, *, dispatch_concurrency: int, drain_grace_ms: int, kernel_policy: dict) -> None:
        if dispatch_concurrency < 1:
            raise ValueError("dispatch_concurrency must be at least 1")
        self._dispatch_concurrency = dispatch_concurrency
        self._shutdown_drain_grace_ms = drain_grace_ms
        self._stopping = False
        # Dispatch-only quiesce: no new admission, running jobs keep their ownership (release drain).
        self._dispatch_quiesced = False
        self._shutdown_recovery_done = False
        self._startup_backlog_deferred = False
        self._watchdog_task: asyncio.Task | None = None
        # The operational tier's own loop over the same store: a long collection dispatch on the
        # main loop can never hold an agent's watch/news/strategy-review cadence hostage.
        self._operational_kernel = SchedulerKernel(
            on_tick=self._on_operational_tick,
            task_name="scheduled-research-executor-operational",
            **kernel_policy,
        )
        self._executor_tick_count = 0
        self._start_count = 0
        self._last_started_ms: int | None = None
        # Evidence that the loops progress, not merely live; see ``liveness()``.
        self._last_tick_started_ms: int | None = None
        self._last_tick_completed_ms: int | None = None
        self._in_flight_job_ids: set[str] = set()
        self._operational_tick_count = 0
        self._last_operational_tick_started_ms: int | None = None
        self._last_operational_tick_completed_ms: int | None = None
        self._operational_in_flight_job_ids: set[str] = set()
        # D11: one persistent slot pool per loop, so a tick offers its due jobs and returns.
        self._dispatch_pool = DispatchPool(
            global_cap=lambda: self._dispatch_concurrency, stopping=lambda: self._stopping,
            next_due_fn=next_due, defer_reason=defer_reason,
        )
        self._operational_dispatch_pool = DispatchPool(
            global_cap=lambda: self._dispatch_concurrency, stopping=lambda: self._stopping, next_due_fn=next_due
        )

    @property
    def is_operational_running(self) -> bool:
        """Return whether the operational tier's own loop task is active."""
        return self._operational_kernel.is_running

    def quiesce_dispatch(self) -> None:
        """Stop admitting new jobs on both loops without touching running ones.

        Unlike :meth:`stop` nothing is cancelled or recovered, so in-flight jobs reach their own
        result. `start()` (resume) lifts it; `stop()` afterwards finds nothing left to cancel.
        """
        self._dispatch_quiesced = True

    def wake(self) -> None:
        """Wake both loops for an immediate tick (e.g. after manual job recovery)."""
        self._operational_kernel.request_wake()
        self._kernel.request_wake()

    # -- liveness -------------------------------------------------------------

    def _host_pressure_fields(self) -> dict[str, Any]:
        """The host-pressure verdict + the jobs it is holding back, for `/scheduled-runs/scheduler/status`."""
        try:
            from trade_integrations import host_pressure

            verdict = host_pressure.verdict().as_dict()
        except Exception as exc:  # status must answer; an unreadable probe is itself reported
            verdict = {"deferred": False, "reason": "", "details": [], "probe_error": str(exc)}
        return {"host_pressure": {**verdict, "deferred_jobs": self._dispatch_pool.deferred}}

    def liveness(self, now_ms: int | None = None) -> dict[str, Any]:
        """Evidence that the dispatch loop is progressing, not merely alive.

        ``max_overdue_seconds`` rises whether a tick stalled or the executor stopped; it is
        computed only over jobs this tier may dispatch. ``stuck_jobs`` is the complement: terminal
        or paused jobs that ``is_due`` will never offer again (see stuck_jobs.py).

        ``start_count == 0`` with ``running: false`` means nobody resumed the executor since this
        process started.
        """
        from src.scheduled_research.executor import is_due

        now = self._now_fn() if now_ms is None else now_ms
        overdue = {False: (0, ""), True: (0, "")}  # keyed by "is operational tier"
        stuck: list[dict[str, Any]] = []
        # Held back by the host-pressure gate on purpose: reported under `host_pressure`, not as a stall.
        deferred_ids = set(self._dispatch_pool.deferred)
        try:
            for job in self._store.load().values():
                if _collection_dispatch_blocked(job):
                    continue
                if stuck_jobs.is_stuck(job, now):
                    stuck.append(stuck_jobs.stuck_row(job, now))
                if not is_due(job, now) or str(job.id) in deferred_ids:
                    continue
                late = now - int(job.next_run_at or now)
                tier = is_operational_tier_job(_job_type(job))
                if late > overdue[tier][0]:
                    overdue[tier] = (late, str(job.id))
            readable = True
        except Exception:
            # Store read failure must not take down the health endpoint, but it must not
            # be reported as "nothing overdue" either: None is distinguishable from 0.
            logger.warning("liveness store read failed", exc_info=True)
            readable = False
        return {
            "process_started_at": _PROCESS_STARTED_MS,
            "start_count": self._start_count,
            "last_started_at": self._last_started_ms,
            **self._host_pressure_fields(),
            "running": self.is_running,
            "dispatch_quiesced": self._dispatch_quiesced,
            "tick_count": self._executor_tick_count,
            "last_tick_started_at": self._last_tick_started_ms,
            "last_tick_completed_at": self._last_tick_completed_ms,
            "in_flight": sorted(self._in_flight_job_ids),
            "max_overdue_seconds": round(overdue[False][0] / 1000.0, 1) if readable else None,
            "max_overdue_job_id": overdue[False][1] if readable else "",
            **(stuck_jobs.summarize(stuck) if readable else stuck_jobs.UNKNOWN),
            "operational": {
                "running": self.is_operational_running,
                "tick_count": self._operational_tick_count,
                "last_tick_started_at": self._last_operational_tick_started_ms,
                "last_tick_completed_at": self._last_operational_tick_completed_ms,
                "in_flight": sorted(self._operational_in_flight_job_ids),
                "max_overdue_seconds": round(overdue[True][0] / 1000.0, 1) if readable else None,
                "max_overdue_job_id": overdue[True][1] if readable else "",
            },
        }

    # -- lifecycle ------------------------------------------------------------

    def _start_fork_loops(self) -> None:
        self._operational_kernel.start()
        self._watchdog_task = asyncio.get_running_loop().create_task(
            self._stale_watchdog(), name="scheduled-research-stale-watchdog"
        )

    async def _stop_fork_loops(self) -> None:
        """Drain first, recover last (the caller recovers): a run finishing during the bounded
        drain keeps its own verdict instead of being filed as interrupted."""
        await self._drain_in_flight_dispatches()
        # Dispatches are pool tasks, not children of a loop task (D11): cancel them explicitly.
        await self._dispatch_pool.shutdown()
        await self._operational_dispatch_pool.shutdown()
        watchdog, self._watchdog_task = self._watchdog_task, None
        if watchdog is not None:
            watchdog.cancel()
            try:
                await watchdog
            except asyncio.CancelledError:
                pass
        await self._operational_kernel.stop()

    async def _drain_in_flight_dispatches(self) -> None:
        """Give already-dispatched jobs a bounded moment to finish before shutdown."""
        grace_s = self._shutdown_drain_grace_ms / 1000.0
        if grace_s <= 0:
            return
        deadline = time.monotonic() + grace_s
        while self._in_flight_job_ids or self._operational_in_flight_job_ids:
            if time.monotonic() >= deadline:
                logger.info(
                    "scheduled research shutdown: cancelling dispatch(es) still in flight after %dms (%s)",
                    self._shutdown_drain_grace_ms,
                    ", ".join(sorted(self._in_flight_job_ids | self._operational_in_flight_job_ids)),
                )
                return
            await asyncio.sleep(0.01)

    # -- recovery -------------------------------------------------------------

    def _recover_interrupted(
        self, job: ScheduledResearchJob, now: int, reason: str, *, restart_artifact: bool,
        auto_pause_reason: str | None = None, advance: bool = True, hold_research: bool = True,
    ) -> bool:
        """Reset one job that was left RUNNING and never wrote its own outcome.

        A user research run is paused so a paid run is never repeated unasked; a code-registered
        job goes to its next schedule slot. Both are recorded as a failed run (run_outcome.py).
        """
        job.status = JobStatus.PENDING
        record_interrupted_run(job, reason, restart_artifact=restart_artifact)
        if hold_research and is_user_research(job):
            job.paused = True
            job.execution_result = "interrupted"
            job.delivery = DeliveryRecord()
        if advance or not is_user_research(job):
            record_missed_runs(job, now)  # before the advance, which would hide the slots of an outage
            try:
                job.next_run_at = next_due(job.schedule, now, job.timezone)
            except Exception:
                logger.warning("could not advance schedule for recovered job %s", job.id, exc_info=True)
                job.next_run_at = now + self._tick_interval_ms
        if auto_pause_reason and not job.auto_paused_reason:
            job.paused = True
            job.auto_paused_reason = auto_pause_reason
        return bool(self._dispatch_failure(job, "interrupted"))

    def recover_stale_running(self, now_ms: int | None = None, *, startup: bool | None = None) -> int:
        """Reset jobs left ``RUNNING`` after a crash or hung dispatch.

        ``startup=True`` recovers every ``RUNNING`` job once per executor instance (jobs that
        start running afterwards are live work). ``startup=False`` (watchdog) recovers only those
        past :func:`stale_running_ms_for`; internal runs are supervised in-process and skipped.
        ``startup=None`` means startup when no ``now_ms`` is given, else the watchdog.
        """
        if startup is None:
            startup = now_ms is None
        if startup and self._recovered_stale_running:
            return 0
        now = self._now_fn() if now_ms is None else now_ms
        recovered = 0
        for job in self._store.load().values():
            if (
                startup and job.status == JobStatus.CANCELLED and job.executor_kind != "internal"
                and (_job_type(job) or job.config.get("_cancel_requested"))
            ):
                # A cancelled run whose completion write never came: the cancel meant that one
                # run, so the job goes back on its schedule. No failure recorded.
                job.status = JobStatus.PENDING
                job.config.pop("_cancel_requested", None)
                record_missed_runs(job, now)
                try:
                    job.next_run_at = next_due(job.schedule, now, job.timezone)
                except Exception:
                    job.next_run_at = now + self._tick_interval_ms
                recovered += int(self._store.update_current(job, validate=False))
                continue
            if job.status != JobStatus.RUNNING:
                continue
            if startup:
                reason = "recovered on executor start: run was still RUNNING when the previous process ended"
            else:
                if job.executor_kind == "internal" or not is_job_stale_running(job, now):
                    continue
                started_at = job.last_run_at if job.last_run_at is not None else job.created_at
                reason = (
                    f"recovered stale: no outcome {now - started_at}ms after dispatch start "
                    f"(watchdog threshold {stale_running_ms_for(job)}ms)"
                )
            if self._recover_interrupted(job, now, reason, restart_artifact=startup, advance=not startup):
                recovered += 1
                logger.warning("recovered scheduled research job %s from running (%s)", job.id, reason)
        if startup:
            self._recovered_stale_running = True
        return recovered

    def recover_all_running_on_shutdown(
        self, now_ms: int | None = None, *, auto_pause_reason: str | None = None
    ) -> int:
        """Reset every RUNNING prompt job for a clean executor shutdown.

        Internal runs stay RUNNING for the next start (internal_dispatch.py). ``auto_pause_reason``
        marks a process-restart interruption; ``None`` is a plain user-initiated pause.
        """
        now = self._now_fn() if now_ms is None else now_ms
        recovered = 0
        for job in self._store.load().values():
            if job.status != JobStatus.RUNNING or job.executor_kind == "internal":
                continue
            recovered += int(self._recover_interrupted(
                job, now, "recovered on executor shutdown", restart_artifact=True,
                auto_pause_reason=auto_pause_reason, hold_research=False,
            ))
        return recovered

    def defer_startup_backlog(self, now_ms: int | None = None) -> int:
        """Push overdue jobs that cannot dispatch now to their next slot (once per process).

        Jobs this tier may dispatch stay overdue so the next tick runs them under the usual caps.
        A blocked collection job, or a watch whose agent is not running, is pushed forward.
        """
        if self._startup_backlog_deferred:
            return 0
        now = self._now_fn() if now_ms is None else now_ms
        deferred = 0
        for job in self._store.load().values():
            if job.status != JobStatus.PENDING or job.next_run_at > now:
                continue
            if _job_type(job) == "autonomous_agent_watch":
                if _autonomous_watch_target_running(job):
                    continue
                job.next_run_at = now + self._tick_interval_ms
            elif not _collection_dispatch_blocked(job):
                continue
            else:
                try:
                    job.next_run_at = next_due(job.schedule, now, job.timezone)
                except Exception:
                    job.next_run_at = now + self._tick_interval_ms
            if self._store.update_current(job, validate=False):
                deferred += 1
                logger.info("deferring overdue scheduled job %s on startup (next_run_at=%s)", job.id, job.next_run_at)
        self._startup_backlog_deferred = True
        return deferred

    async def _stale_watchdog(self) -> None:
        """Recover hung RUNNING jobs on a timer independent of tick completion."""
        interval_ms = _watchdog_interval_ms()
        while not self._stopping:
            await asyncio.sleep(interval_ms / 1000.0)
            if self._stopping:
                break
            try:
                if self.recover_stale_running(self._now_fn(), startup=False):
                    self.wake()
            except Exception:
                logger.error("scheduled research stale watchdog failed", exc_info=True)

    # -- dispatch -------------------------------------------------------------

    async def _operational_tick(self, now_ms: int | None = None, *, wait: bool = True) -> None:
        """Dispatch the operational tier only; store-wide maintenance stays on the main tick.

        Also sweeps running simulation agents for a crossed replay-pass boundary: this loop's
        job-independent cadence is why it was picked for that.
        """
        from src.scheduled_research.executor import is_due

        now = self._now_fn() if now_ms is None else now_ms
        self._operational_tick_count += 1
        self._last_operational_tick_started_ms = now
        self._check_simulation_boundaries()
        jobs = sorted(
            (job for job in self._store.load().values() if is_due(job, now) and is_operational_tier_job(_job_type(job))),
            key=lambda job: job.next_run_at,
        )
        await self._dispatch_due_jobs(
            jobs, now, in_flight=self._operational_in_flight_job_ids,
            pool=self._operational_dispatch_pool, wait=wait,
        )
        self._last_operational_tick_completed_ms = self._now_fn()

    def _check_simulation_boundaries(self) -> None:
        """Catch a completed simulation replay pass for every running agent (Trade owns it)."""
        try:
            from trade_integrations.autonomous_agents.simulation_lifecycle import (
                check_all_simulation_boundaries,
            )
        except ImportError:  # standalone vibetrading install: no simulation concept
            return
        try:
            check_all_simulation_boundaries()
        except Exception:
            logger.error("simulation boundary sweep failed", exc_info=True)

    async def _dispatch_due_jobs(
        self, jobs: list[ScheduledResearchJob], now: int, *, in_flight: set[str], pool: DispatchPool,
        wait: bool = True,
    ) -> None:
        """Offer due, tier-eligible jobs to this loop's slot pool (dispatch_admission.py, D11)."""
        if self._dispatch_quiesced:
            return

        async def _dispatch_one(job: ScheduledResearchJob, admit_now: int) -> None:
            # One job's unexpected persistence/lifecycle error must not starve every other job.
            in_flight.add(str(job.id))
            try:
                await self._run_job(job, admit_now)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.error("scheduled research job %s failed its run cycle", job.id, exc_info=True)
            finally:
                in_flight.discard(str(job.id))

        await pool.submit(jobs, now, run=_dispatch_one, population=self._store.load().values(), wait=wait)

    async def _dispatch_with_budget(
        self, job: ScheduledResearchJob
    ) -> tuple[Optional[str], Optional[Exception], bool]:
        """Dispatch one job under its timeout budget and record what happened.

        Returns ``(session_id, error, was_cancelled)``. A cancellation of this task propagates:
        shutdown recovery owns the record then.
        """
        from src.api.runtime_activity import finish_named_task, register_named_task
        from src.scheduled_research.stage_log import stage_log_for_run

        timeout_ms = dispatch_timeout_ms_for(job)
        job_type = _job_type(job) or "unknown"
        task_id = register_named_task(f"scheduled:{job.id}:{job_type}")
        logger.info("scheduled research dispatch start job=%s type=%s timeout_ms=%s", job.id, job_type, timeout_ms)
        started = time.monotonic()
        session_id: Optional[str] = None
        error: Optional[Exception] = None
        was_cancelled = False
        interrupted = False
        try:
            # The budget bounds every LLM retry ladder underneath: wait_for abandons the await on
            # timeout but cannot stop work running in an ``asyncio.to_thread`` worker.
            with _job_dispatch_budget(timeout_ms / 1000.0):
                session_id = await asyncio.wait_for(self._dispatch(job), timeout=timeout_ms / 1000.0)
        except asyncio.TimeoutError:
            logger.error("scheduled research dispatch timed out for job %s after %sms", job.id, timeout_ms)
            _request_pipeline_cancel_on_dispatch_timeout(job.id, job_type)
            job.config["_timed_out"] = True
            error = TimeoutError(f"dispatch timed out after {timeout_ms}ms")
        except asyncio.CancelledError:
            interrupted = True
            raise
        except Exception as exc:
            try:
                from trade_integrations.dataflows.index_research.pipeline_cancel import (
                    PipelineCancelledError,
                )
            except ImportError:
                PipelineCancelledError = None  # type: ignore[misc, assignment]
            if PipelineCancelledError is not None and isinstance(exc, PipelineCancelledError):
                logger.warning("scheduled research dispatch cancelled for job %s: %s", job.id, exc.reason)
                job.last_error = f"cancelled: {exc.reason}"
                was_cancelled = True
            else:
                logger.error("scheduled research dispatch failed for job %s", job.id, exc_info=True)
                error = exc
        else:
            job.config.pop("_timed_out", None)
        finally:
            finish_named_task(task_id)
            elapsed_ms = int((time.monotonic() - started) * 1000)
            record_dispatch_duration(job, elapsed_ms)  # D11 expected-runtime history
            job.last_stage_log = stage_log_for_run(job.id, ended_at_ms=int(time.time() * 1000))
            if interrupted or was_cancelled:
                final = JobStatus.CANCELLED
            else:
                final = JobStatus.COMPLETED if error is None else JobStatus.FAILED
            logger.info(
                "scheduled research dispatch done job=%s type=%s status=%s (%.1fs)",
                job.id, job_type, final.value, elapsed_ms / 1000.0,
            )
            self._emit_dispatch_done(job, job_type, final, error, elapsed_ms)
        # A handler that attached its summary and then failed leaves that summary on the record.
        store_result_summary(job)
        return session_id, error, was_cancelled

    def _emit_dispatch_done(self, job, job_type: str, final: JobStatus, error, elapsed_ms: int) -> None:
        try:
            from trade_integrations.observability.emitter import emit, emit_job_rollup
            from trade_integrations.observability.rollup import JobRollup
        except ImportError:
            return
        detail = str(error) if error else ""
        # A run that says it did nothing is not a success: `completed` would resolve the job's failure issue.
        summary = job.config.get(LAST_RESULT_CONFIG_KEY)
        skipped = error is None and isinstance(summary, dict) and (
            summary.get("skipped") is True or summary.get("status") == "skipped"
        )
        emit_job_rollup(
            JobRollup(
                status="skipped" if skipped else final.value, had_errors=error is not None,
                had_work=error is None or bool(job.last_error), job_type=job_type, job_id=job.id,
                detail={"last_error": detail},
            ),
            module="schedule",
        )
        emit(
            "schedule", "job_dispatch_done", level="warn" if error else "info", job_id=job.id,  # the rollup owns the one issue

            duration_ms=elapsed_ms,
            detail={"job_type": job_type, "final_status": final.value, "last_error": detail},
        )

    def _emit_tick_heartbeat(self) -> None:
        if self._executor_tick_count % 60:
            return
        try:
            from trade_integrations.observability.hooks import safe_emit
        except ImportError:
            return
        safe_emit("schedule", "scheduler_tick_heartbeat", detail={"tick_count": self._executor_tick_count})
