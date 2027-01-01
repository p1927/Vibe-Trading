"""Executor for persisted scheduled research jobs.

The executor polls :class:`ScheduledResearchJobStore`, dispatches due jobs via
an injected async callable, and persists lifecycle/next-run updates after each
attempt. Schedule math is intentionally pure and clock-injected so tests can
exercise it without sleeping or reading wall-clock time.

Loop machinery — the tick loop, wakeup event, start/stop lifecycle and retry
backoff — is delegated to :class:`src.scheduling.kernel.SchedulerKernel`
(scheduler unification). This module keeps the scheduled-research domain: the
tick composition (stale recovery, expiry, due dispatch, delivery sweep), the
job state machine, the delivery outbox and verdict recording.

``executor_kind == "internal"`` jobs are dispatched non-blockingly through
:class:`src.scheduled_research.internal_dispatch.InternalRunSupervisor`:
registry-resolved callables run in fire-and-forget background tasks (sync
ones off the loop via ``asyncio.to_thread``) that own the terminal write, so
an hours-long internal run never freezes the serialized tick.

The fork's behaviour (slot pools, operational tier, watchdog, timeouts, collection
gate, liveness, shutdown recovery) lives in :mod:`src.scheduled_research.executor_fork`.
"""

from __future__ import annotations

import asyncio
import json
from hashlib import sha256
import logging
import time
from typing import Awaitable, Callable, Optional

from src.config.accessor import get_env_config
from src.channels.bus.events import DeliveryReceipt
from src.scheduled_research.internal_dispatch import (
    InternalDispatchCallback,
    InternalRunSupervisor,
)
from src.scheduled_research.models import (
    DeliveryRecord,
    DeliveryStatus,
    JobStatus,
    ScheduledResearchJob,
    validate_schedule,
)
from src.scheduled_research.executor_fork import (
    DEFAULT_SHUTDOWN_DRAIN_GRACE_MS,
    ForkExecutorBehaviour,
    _collection_dispatch_blocked,
    _is_no_live_spot,
    is_user_research,
    _PROCESS_STARTED_MS,
)
from src.scheduled_research.index_jobs import HubNewsIngestCollectedNothingError
from src.scheduled_research.job_tier_policy import is_operational_tier_job
from src.scheduled_research.missed_runs import record_missed_runs
from src.scheduled_research.run_outcome import LAST_RESULT_CONFIG_KEY as LAST_RESULT_CONFIG_KEY
# Stale-run detection lives in staleness.py and is re-exported for external importers.
from src.scheduled_research.staleness import (
    _failure_threshold_for,
    _startup_grace_ms,
    defer_fresh_registrations as defer_fresh_registrations,
    dispatch_concurrency_for_job_type as dispatch_concurrency_for_job_type,
    dispatch_timeout_ms_for as dispatch_timeout_ms_for,
    is_job_stale_running as is_job_stale_running,
    stale_running_ms_for as stale_running_ms_for,
)
from src.scheduled_research.store import ScheduledResearchJobStore
from src.trade.recording_wait_scheduler import JOB_TYPE_RECORDING_WAKE
from src.scheduled_research.verdict import (
    VerdictRecord,
    outcome_of,
    parse_verdict_section,
)
from src.scheduling.kernel import SchedulerKernel

from dataclasses import replace as _dc_replace
from src.tools.redaction import redact_internal_paths, redact_text

# --- Schedule math, moved to src.scheduling.triggers (scheduler unification) ---
# Re-exported here so existing ``from src.scheduled_research.executor import ...``
# keeps working (same convention as src/agent/loop.py's llm_usage re-export).
from src.scheduling.triggers import (
    CRON_BOUNDS as CRON_BOUNDS,
    CRON_SEARCH_LIMIT_DAYS as CRON_SEARCH_LIMIT_DAYS,
    day_matches as day_matches,
    local_wall_time_to_epoch_ms as local_wall_time_to_epoch_ms,
    next_cron_due as next_cron_due,
    next_due as next_due,
    parse_cron_field as parse_cron_field,
    validate_timezone as validate_timezone,
)

logger = logging.getLogger(__name__)

DEFAULT_TICK_INTERVAL_MS = 60 * 1000
_MAX_PERSISTED_ERROR_CHARS = 1000

#: A send that has not returned within this long is assumed to belong to a
#: process that is no longer running.
DEFAULT_DELIVERY_LEASE_MS = 5 * 60 * 1000

NowFn = Callable[[], int]
# A dispatcher may return the session id it enqueued into. Returning None keeps
# the pre-delivery contract working unchanged.
DispatchCallback = Callable[[ScheduledResearchJob], Awaitable[Optional[str]]]
#: session_id -> (terminal status, briefing text), or None while in flight.
BriefingReader = Callable[[str], Optional[tuple[str, str]]]
#: (channel, target, text[, delivery_format]) -> delivered.
ChannelSender = Callable[..., Awaitable[DeliveryReceipt | None]]

_TRUE_VALUES = {"1", "true", "yes", "on"}

#: What one run cycle writes back onto the stored record.
_RUN_OUTCOME_FIELDS = (
    "status", "next_run_at", "last_run_at", "consecutive_failures", "last_error", "failure_kind",
    "delivery", "last_verdict", "last_result_summary", "last_stage_log", "execution_result",
    "run_history",
)


def _now_ms() -> int:
    """Return current wall-clock time in epoch milliseconds."""
    return int(time.time() * 1000)


def scheduler_enabled_from_env(value: str | None = None) -> bool:
    """Return whether the scheduled-research executor should run.

    Explicit false disables this host. Pass *value* in tests to avoid mutating
    process environment.
    """
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    return get_env_config().agent_tuning.vibe_trading_enable_scheduler


def _pending_filing(job: ScheduledResearchJob) -> bool:
    """Only the active firing may use its original project attachment."""
    return bool(
        job.project_id and job.project_id == job.delivery.project_id and job.delivery.session_id
        and job.run_history and job.run_history[0].get("session_id") == job.delivery.session_id
        and job.run_history[0].get("project_filing") == "pending"
    )


def is_due(job: ScheduledResearchJob, now_ms: int) -> bool:
    """Return whether *job* should fire at ``now_ms``.

    Cancelled and failed jobs are terminal and never re-dispatched; a failed
    job in particular keeps its old ``next_run_at`` (advancement may itself be
    what failed), so excluding it here prevents a re-dispatch loop every tick.
    Already-running jobs are left alone during live polling. Executor startup
    recovers stale persisted ``RUNNING`` jobs separately.

    An outstanding local project filing also retains the firing until saved
    or its bounded retries finish. A pending or sending outbox has the same rule:
    dispatch returns once the run is accepted, not once it is delivered, so a
    schedule shorter than that gap would otherwise re-dispatch onto the same
    row and overwrite it, orphaning the briefing a sweep still owes.
    """
    if job.paused or _pending_filing(job):
        return False
    # A recording wake has ONE dispatcher, the 30 s poller (recording_wait_scheduler), which runs
    # unconditionally; this executor boots stopped until Resume, so it must never fire one.
    if (job.config or {}).get("job_type") == JOB_TYPE_RECORDING_WAKE:
        return False
    if job.status in {
        JobStatus.CANCELLED,
        JobStatus.RUNNING,
        JobStatus.FAILED,
        JobStatus.EXPIRED,
    }:
        return False
    if job.end_at is not None and now_ms > job.end_at:
        return False
    if job.delivery.status in {DeliveryStatus.PENDING, DeliveryStatus.SENDING}:
        return False
    return job.next_run_at <= now_ms


def _persisted_error(exc: Exception) -> str:
    """Return a bounded, redaction-safe error for durable job state."""
    message = f"{type(exc).__name__}: {exc}"
    safe = redact_text(redact_internal_paths(message)).replace("\x00", "")
    if len(safe) <= _MAX_PERSISTED_ERROR_CHARS:
        return safe
    return f"{safe[: _MAX_PERSISTED_ERROR_CHARS - 3]}..."


class ScheduledResearchExecutor(ForkExecutorBehaviour):
    """Background poller that dispatches due scheduled research jobs.

    The tick loop, wakeup, start/stop lifecycle and retry backoff live in a
    :class:`~src.scheduling.kernel.SchedulerKernel` instance; this class
    supplies the kernel's ``on_tick`` composition (stale recovery → expiry →
    due-job dispatch with per-job isolation → delivery sweep) and owns every
    scheduled-research semantic (job state machine, delivery outbox, verdict
    recording).
    """

    def __init__(
        self,
        store: ScheduledResearchJobStore,
        dispatch: DispatchCallback,
        *,
        tick_interval_ms: int = DEFAULT_TICK_INTERVAL_MS,
        now_fn: NowFn = _now_ms,
        enabled: bool = True,
        max_consecutive_failures: int | None = None,
        retry_base_delay_ms: int | None = None,
        retry_max_delay_ms: int | None = None,
        briefing_reader: "BriefingReader | None" = None,
        usage_reader: Callable[[str], int | None] | None = None,
        channel_sender: "ChannelSender | None" = None,
        delivery_lease_ms: int = DEFAULT_DELIVERY_LEASE_MS,
        internal_dispatcher: "InternalDispatchCallback | None" = None,
        dispatch_concurrency: int | None = None,
        shutdown_drain_grace_ms: int = DEFAULT_SHUTDOWN_DRAIN_GRACE_MS,
    ) -> None:
        """Initialize the executor.

        Args:
            store: Durable scheduled job store.
            dispatch: Async callable invoked once for each due job.
            tick_interval_ms: Poll interval for the background loop.
            now_fn: Injectable wall-clock source returning epoch milliseconds.
            enabled: When false, :meth:`start` and :meth:`stop` are no-ops.
            max_consecutive_failures: Dispatch failures allowed before a job
                becomes terminal. Defaults to environment configuration.
            retry_base_delay_ms: Base delay for exponential retry backoff.
            retry_max_delay_ms: Upper bound for exponential retry backoff.
            usage_reader: Optional session token reader for completed research.
            briefing_reader: Callable returning ``(terminal_status, text)`` for
                a session, or ``None`` while its run is still in flight. Both
                collaborators are injected rather than imported so the outbox
                can be driven in a test without a session runtime or a network.
            channel_sender: Async callable delivering one briefing.
            delivery_lease_ms: How long a claimed row stays claimed before a
                later sweep may take it over. Too short duplicates a slow
                send; too long strands a briefing behind a dead process.
            internal_dispatcher: Callable resolving one ``executor_kind ==
                "internal"`` job to its registered zero-arg callable — in
                production the exact-key allowlist lookup in
                :mod:`src.scheduling.registry`. ``None`` (the default) keeps
                internal jobs fail-closed: their firings take the existing
                dispatch-failure path. The resolved callable never runs on
                the tick loop; :class:`InternalRunSupervisor` owns the
                non-blocking run and its terminal write.
            dispatch_concurrency: Max due jobs dispatched at once per loop.
                Defaults to environment configuration.
            shutdown_drain_grace_ms: How long ``stop()`` lets in-flight
                dispatches finish before cancelling them.

        Raises:
            ValueError: If the retry policy is invalid.
        """
        tuning = None
        if None in (max_consecutive_failures, retry_base_delay_ms, retry_max_delay_ms, dispatch_concurrency):
            tuning = get_env_config().agent_tuning
        self._store = store
        self._dispatch = dispatch
        self._internal_dispatcher = internal_dispatcher
        self._usage_reader = usage_reader
        self._briefing_reader = briefing_reader
        # A custom sender is the legacy embedding contract. Production hands
        # every firing to the durable notification owner before releasing it.
        self._outbox = channel_sender is None
        self._channel_sender = channel_sender
        self._delivery_lease_ms = delivery_lease_ms
        self._loop: asyncio.AbstractEventLoop | None = None
        self._sweep_task: asyncio.Task | None = None
        self._now_fn = now_fn
        self._enabled = enabled
        self._max_consecutive_failures = (
            max_consecutive_failures
            if max_consecutive_failures is not None
            else tuning.vibe_trading_scheduler_max_consecutive_failures
        )
        self._retry_base_delay_ms = (
            retry_base_delay_ms
            if retry_base_delay_ms is not None
            else tuning.vibe_trading_scheduler_retry_base_delay_ms
        )
        self._retry_max_delay_ms = (
            retry_max_delay_ms
            if retry_max_delay_ms is not None
            else tuning.vibe_trading_scheduler_retry_max_delay_ms
        )
        # The kernel validates the resolved retry policy; its ValueError
        # messages are byte-identical to the ones this constructor raised
        # before the loop machinery moved there. The kernel never reads the
        # environment — the resolved plain numbers above are the only source.
        self._kernel = SchedulerKernel(
            tick_interval_ms=tick_interval_ms,
            now_fn=now_fn,
            enabled=enabled,
            max_consecutive_failures=self._max_consecutive_failures,
            retry_base_delay_ms=self._retry_base_delay_ms,
            retry_max_delay_ms=self._retry_max_delay_ms,
            on_tick=self._on_kernel_tick,
            task_name="scheduled-research-executor",
        )
        self._internal = InternalRunSupervisor(
            store=store,
            dispatcher=internal_dispatcher,
            finish_run=self._finish_run,
            now_fn=now_fn,
        )
        self._recovered_stale_running = False
        self._dispatch_lock = None
        self._init_fork_state(
            dispatch_concurrency=(
                dispatch_concurrency
                if dispatch_concurrency is not None
                else tuning.vibe_trading_scheduler_dispatch_concurrency
            ),
            drain_grace_ms=shutdown_drain_grace_ms,
            kernel_policy=dict(
                tick_interval_ms=tick_interval_ms,
                now_fn=now_fn,
                enabled=enabled,
                max_consecutive_failures=self._max_consecutive_failures,
                retry_base_delay_ms=self._retry_base_delay_ms,
                retry_max_delay_ms=self._retry_max_delay_ms,
            ),
        )
        self._tick_interval_ms = tick_interval_ms

    @property
    def is_running(self) -> bool:
        """Return whether the background loop task is active."""
        return self._kernel.is_running

    def _acquire_lease(self):
        """Take the process lease, or return None when another server holds it."""
        import sqlite3

        # Separate file so the process lease never blocks job CRUD.
        self._store.path.parent.mkdir(parents=True, exist_ok=True)
        lock = sqlite3.connect(self._store.path.with_suffix(".lock"), timeout=0, check_same_thread=False)
        try:
            lock.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as exc:
            lock.close()
            if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
            return None
        return lock

    def start(self) -> None:
        """Start the background loop.

        Idempotent. When disabled, this is a no-op.
        """
        self._dispatch_quiesced = False
        if not self._enabled or self.is_running:
            return
        lock = self._acquire_lease()
        if lock is None:
            logger.warning("Another API server owns scheduled research")
            return
        self._dispatch_lock = lock
        self._stopping = False
        self._shutdown_recovery_done = False
        self._start_count += 1
        self._last_started_ms = int(time.time() * 1000)
        try:
            self.recover_stale_running(startup=True)
            self._kernel.start()
            self._start_fork_loops()
        except BaseException:
            if self._dispatch_lock:
                self._dispatch_lock.close()
                self._dispatch_lock = None
            raise

    async def stop(self, *, auto_pause_reason: str | None = None) -> None:
        """Stop the background loops and wait for them to finish.

        Idempotent. In-flight dispatches get a bounded drain, then are
        cancelled; whatever is still RUNNING afterwards is recovered. Internal
        runs are cancelled at the asyncio-task level only and stay RUNNING for
        the next start (:mod:`src.scheduled_research.internal_dispatch`).

        Args:
            auto_pause_reason: Set for a process-restart shutdown: interrupted
                jobs are paused with this reason. ``None`` for a user pause.
        """
        if not self._enabled:
            return
        self._stopping = True
        await self._stop_fork_loops()
        await self._kernel.stop()
        await self._internal.cancel_all()
        # Recovery only under the lease (also when never started): without it the RUNNING rows
        # are another server's.
        lease = self._dispatch_lock or self._acquire_lease()
        if lease is not None:
            self._shutdown_recovery_done = True
            self.recover_all_running_on_shutdown(auto_pause_reason=auto_pause_reason)
            lease.close()
            self._dispatch_lock = None
        self._stopping = False
        self._recovered_stale_running = False
        self._startup_backlog_deferred = False

    async def tick(self, now_ms: int | None = None, *, wait: bool = True) -> None:
        """Run one poll/dispatch pass.

        Args:
            now_ms: Optional explicit reference time. Defaults to ``now_fn``.
            wait: Return only once the offered jobs finished. The background
                loop passes ``False`` so a long dispatch never blocks a tick.
        """
        now = self._now_fn() if now_ms is None else now_ms
        self._executor_tick_count += 1
        self._last_tick_started_ms = now
        self._emit_tick_heartbeat()
        self.recover_stale_running(now, startup=True)
        self.recover_stale_running(now, startup=False)
        self._expire_elapsed_jobs(now)
        records = self._store.load().values()
        # The research concurrency cap counts paid agent runs still waiting on their session.
        capacity = get_env_config().agent_tuning.vibe_trading_research_concurrency - sum(
            job.execution_result == "queued" for job in records if is_user_research(job)
        )
        jobs = []
        for job in sorted((job for job in records if is_due(job, now)), key=lambda job: job.next_run_at):
            # The operational tier dispatches on its own loop.
            if _collection_dispatch_blocked(job) or is_operational_tier_job(str(job.config.get("job_type") or "")):
                continue
            if is_user_research(job):
                if capacity <= 0 or job.execution_result == "queued":
                    continue
                capacity -= 1
            jobs.append(job)
        await self._dispatch_due_jobs(
            jobs, now, in_flight=self._in_flight_job_ids, pool=self._dispatch_pool, wait=wait
        )

        # The sweep is what makes delivery correct; the event hook only makes
        # it prompt. A briefing whose hook was lost to a restart, a crash
        # between "run finished" and "message sent", or a transient send error
        # is picked up here on the next tick.
        await self.sweep_deliveries()
        self._last_tick_completed_ms = self._now_fn()

    def _expire_elapsed_jobs(self, now_ms: int) -> int:
        """Persist jobs whose configured end boundary has elapsed."""
        jobs = self._store.load()
        changed = 0
        for job in jobs.values():
            if job.end_at is None or now_ms <= job.end_at:
                continue
            if job.status in {
                JobStatus.CANCELLED,
                JobStatus.FAILED,
                JobStatus.EXPIRED,
                JobStatus.RUNNING,
            }:
                continue
            job.status = JobStatus.EXPIRED
            changed += int(self._commit_outcome(job))
        return changed

    def _terminal(self, job, result):
        if not self._outbox:
            return self._store.update_current(job, validate=False)
        from src.notifications.briefings import prepare

        return self._store.update_current(job, validate=False, notification=prepare(job, result))

    def _dispatch_failure(self, job, status):
        if self._outbox:
            event = (f"dispatch:{job.created_at}:{job.last_run_at}:{job.next_run_at}", status, {"created": job.created_at})
            return self._store.update_current(job, validate=False, notification=event)
        return self._store.update_current(job, validate=False)

    async def _on_kernel_tick(self, now_ms: int) -> None:
        """Run one executor tick as the kernel's ``on_tick`` callback.

        Exceptions are isolated here (rather than left to the kernel's generic
        handler) so the log message stays the executor's own; a failing tick
        never kills the loop and ``asyncio.CancelledError`` propagates so
        :meth:`stop` stays bounded.
        """
        # Captured here rather than at construction: the executor is built
        # before the server's loop exists, and request_sweep needs a loop that
        # is actually running to schedule onto.
        self._loop = asyncio.get_running_loop()
        try:
            if not self._startup_backlog_deferred:
                # Let the API serve health checks before the first dispatch.
                await asyncio.sleep(_startup_grace_ms() / 1000.0)
                self.defer_startup_backlog()
                now_ms = self._now_fn()
            await self.tick(now_ms, wait=False)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.error("scheduled research executor tick failed", exc_info=True)

    async def _on_operational_tick(self, now_ms: int) -> None:
        """The operational tier's kernel tick; same isolation and startup grace."""
        try:
            if not self._operational_tick_count:
                await asyncio.sleep(_startup_grace_ms() / 1000.0)
                now_ms = self._now_fn()
            await self._operational_tick(now_ms, wait=False)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.error("scheduled research operational-tier tick failed", exc_info=True)

    async def _run_job(self, job: ScheduledResearchJob, now_ms: int) -> None:
        # The tick snapshot may be stale by the time we reach this job (an
        # earlier dispatch was awaited). Re-read and confirm identity before
        # marking it RUNNING so a job the user deleted or replaced in the
        # meantime is not resurrected or dispatched.
        current = self._store.get(job.id)
        if current is None or not self._same_record(current, job) or not is_due(current, now_ms):
            return
        job = current
        if is_user_research(job) and self._store.research_paused:
            return
        if is_user_research(job) and not job.consecutive_failures:
            # Skip stale briefings after downtime, never replay an entire backlog.
            if now_ms - job.next_run_at > get_env_config().agent_tuning.vibe_trading_research_grace_ms:
                try:
                    job.next_run_at = next_due(job.schedule, now_ms, job.timezone)
                except ValueError:
                    pass
                else:
                    job.execution_result = "skipped"
                    self._store.update_current(job, validate=False, dispatch=True)
                    return
        record_missed_runs(job, now_ms)  # fork: missed_runs.py (persisted by the RUNNING write below)

        # A persisted schedule the current grammar rejects (an older release
        # accepted a form since narrowed) must surface as a failed job, not as
        # an exception on the way to dispatch: that would leave the record
        # PENDING and due, retrying on every tick forever with nothing visible
        # to the user.
        try:
            validate_schedule(job.schedule)
        except ValueError as exc:
            logger.error("scheduled research job %s has an invalid schedule", job.id, exc_info=True)
            job.status = JobStatus.FAILED
            job.failure_kind = "schedule"
            job.last_error = _persisted_error(exc)
            job.last_run_at = now_ms
            self._persist_completion(job)
            return

        if job.executor_kind == "internal":
            # Non-blocking internal dispatch: resolve → RUNNING → a
            # fire-and-forget background task owns the callable and the
            # terminal write. Awaiting the run here would freeze the
            # serialized tick loop for hours (see internal_dispatch.py).
            self._internal.launch(job, now_ms)
            return

        # A ``last_error`` with no failure state behind it is history (a resume keeps it on
        # purpose); it must not survive into this run's record.
        if job.last_error and not job.failure_kind:
            job.last_error = None
        job.status = JobStatus.RUNNING
        # Stamped before the await so the stale watchdog sees a fresh start time.
        job.last_run_at = now_ms
        if job.executor_kind == "prompt":
            # The previous receipt remains in the durable notification history.
            job.delivery = DeliveryRecord()
            job.execution_result = None
        # Lifecycle writes bypass validation: this record is already persisted,
        # and a write that cannot land would strand the job mid-flight.
        if not self._store.update_current(job, validate=False, dispatch=is_user_research(job)):
            return

        job.project_attachment_failed = False
        session_id, dispatch_error, was_cancelled = await self._dispatch_with_budget(job)
        attached = None if job.project_attachment_failed else job.project_id
        if isinstance(session_id, str) and session_id:
            job.execution_result = "queued"
            if job.delivery_channel:
                # Arm the outbox in the same write that records the firing.
                # The row exists before anything can be sent, so a crash can
                # only ever lose the *speed* of delivery, never the fact that
                # one is owed.
                job.delivery = DeliveryRecord(
                    status=DeliveryStatus.PENDING,
                    session_id=session_id,
                    project_id=attached,
                    key=f"{job.id}:{session_id}:{job.delivery_channel}",
                    updated_at=now_ms,
                )
            else:
                # No delivery owed, but the verdict sweep still needs the
                # link from this job to its run: the session id rides the
                # record with an explicit NONE so the outbox never picks it.
                job.delivery = DeliveryRecord(
                    status=DeliveryStatus.NONE,
                    session_id=session_id,
                    project_id=attached,
                    updated_at=now_ms,
                )
        if dispatch_error is None:
            job.consecutive_failures = 0
        else:
            job.consecutive_failures += 1

        self._finish_run(job, dispatch_error, now_ms, was_cancelled=was_cancelled)

    def _finish_run(
        self, job: ScheduledResearchJob, dispatch_error: Exception | None, now_ms: int,
        *, was_cancelled: bool = False,
    ) -> None:
        """Record one attempt's outcome and persist the terminal state.

        Shared by the prompt path — *now_ms* is the firing time, dispatch
        returns at enqueue — and the internal background path, which passes
        the COMPLETION time so a run longer than its own schedule interval
        advances past completion instead of re-firing immediately.
        """
        job.last_run_at = now_ms
        if was_cancelled:  # a run the user stopped did not complete; the job stays on its schedule
            job.execution_result = "cancelled"
        elif dispatch_error:
            job.execution_result = "failed"
            # A failed dispatch has no session. Earlier delegated receipts
            # remain available from notification history.
            job.delivery = DeliveryRecord()
        elif job.executor_kind == "internal":
            job.execution_result = "completed"
        job.run_history = [dict(at=now_ms, result=job.execution_result,
                                session_id=None if dispatch_error else job.delivery.session_id,
                                tokens=None), *job.run_history[:9]]
        if not dispatch_error and job.project_id and job.project_attachment_failed:
            job.run_history[0]["project_attachment_failed"] = True
        try:
            scheduled_next_run = next_due(job.schedule, now_ms, job.timezone)
        except Exception as exc:
            logger.error("scheduled research schedule advancement failed for job %s", job.id, exc_info=True)
            job.status = JobStatus.FAILED
            job.failure_kind = "schedule"
            job.last_error = _persisted_error(exc)
            self._persist_completion(job)
            return

        job.next_run_at = scheduled_next_run
        if dispatch_error is None:
            job.status = (
                JobStatus.EXPIRED
                if job.end_at is not None and scheduled_next_run > job.end_at
                else JobStatus.PENDING if was_cancelled
                else JobStatus.COMPLETED
            )
            job.failure_kind = None
            if not was_cancelled:
                job.last_error = None
        else:
            # A barren collection (a shut gate stopped a hub-news ingest) and a missing live spot
            # are recorded failures that retry on the schedule and never disable the job.
            barren = isinstance(dispatch_error, HubNewsIngestCollectedNothingError)
            job.failure_kind = "barren_collection" if barren else "dispatch"
            job.last_error = _persisted_error(dispatch_error)
            threshold = _failure_threshold_for(job, self._max_consecutive_failures)
            exhausted = job.consecutive_failures >= threshold
            if exhausted and job.executor_kind == "internal":
                job.status = JobStatus.FAILED
            elif exhausted and not (barren or _is_no_live_spot(dispatch_error)):
                # A recurring job must not go terminal: FAILED is never due again, so a passing
                # outage would become permanent silence. Pause it, visibly and resumably.
                job.status = JobStatus.PENDING
                job.paused = True
                job.auto_paused_reason = (
                    f"auto-paused: {job.consecutive_failures} consecutive "
                    f"dispatch failures (last: {job.last_error})"
                )
                logger.error("scheduled research job %s %s", job.id, job.auto_paused_reason)
            else:
                job.status = JobStatus.PENDING
                retry_delay = self._retry_delay_ms(job.consecutive_failures)
                job.next_run_at = max(scheduled_next_run, now_ms + retry_delay)
                if job.end_at is not None and job.next_run_at > job.end_at:
                    job.status = JobStatus.EXPIRED
                logger.warning(
                    "scheduled research job %s will retry after failure %d/%d at %d",
                    job.id,
                    job.consecutive_failures,
                    threshold,
                    job.next_run_at,
                )
        self._persist_completion(job)

    def _delivery_is_eligible(self, job: ScheduledResearchJob, now_ms: int) -> bool:
        """Whether this row is a sweep's to take.

        PENDING is owed. SENDING is claimed, and the claim is a lease rather
        than a lock: a process that died inside the send call would otherwise
        hold the row forever, so once the lease has expired the row is owed
        again. The idempotency key remains the backstop for the window that
        leaves.

        Args:
            job: The job whose outbox row is being considered.
            now_ms: Reference time in epoch milliseconds.

        Returns:
            True when a sweep should attempt this row now.
        """
        status = job.delivery.status
        if status is DeliveryStatus.PENDING:
            return True
        if status is not DeliveryStatus.SENDING:
            return False
        claimed_at = job.delivery.updated_at
        return claimed_at is None or now_ms - claimed_at >= self._delivery_lease_ms

    def request_sweep(self) -> None:
        """Ask for a delivery sweep as soon as the loop is free.

        Called from the session event listener, so it runs on whichever thread
        published the event and must not block. Sweeps coalesce: one already in
        flight covers anything that arrived while it was running, and the claim
        makes an overlap harmless in any case. Without a running loop this is a
        no-op — the periodic tick is what makes delivery correct, and this only
        makes it prompt. The kernel wake shortens the loop's current sleep so
        the next full tick (which ends in a sweep) follows promptly too; it
        coalesces and is a no-op without a running kernel loop.
        """
        self._kernel.request_wake()
        loop = self._loop
        if loop is None or not loop.is_running():
            return
        if self._sweep_task is not None and not self._sweep_task.done():
            return

        def _schedule() -> None:
            if self._sweep_task is not None and not self._sweep_task.done():
                return
            self._sweep_task = loop.create_task(self._sweep_quietly())

        try:
            loop.call_soon_threadsafe(_schedule)
        except RuntimeError:
            # The loop closed between the check and the call; the next tick
            # picks the row up.
            pass

    async def _sweep_quietly(self) -> None:
        """Run a sweep whose failure must not escape into the event path."""
        try:
            await self.sweep_deliveries()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.error("requested delivery sweep failed", exc_info=True)

    async def sweep_deliveries(self) -> int:
        """Deliver every briefing whose run has reached a terminal state.

        Idempotent and restart-safe: the outbox row is the only source of
        truth, a row already ``SENT`` is never re-sent, and a row whose run is
        still in flight is left for a later sweep.

        Returns:
            The number of rows whose state changed.
        """
        if self._briefing_reader is None:
            return 0

        changed = 0
        jobs = self._store.load()
        for job_id in tuple(jobs):
            job = jobs.get(job_id)
            if job is None or not job.delivery.session_id:
                continue
            now = self._now_fn()
            if job.status == JobStatus.RUNNING:
                continue  # The previous session must not overwrite a fresh claim.
            result = None
            if job.execution_result == "queued":
                try:
                    result = self._briefing_reader(job.delivery.session_id)
                except Exception:
                    result = None
                if result:
                    job.execution_result = result[0]
                    if job.run_history:
                        job.run_history[0]["result"] = result[0]
                        if (result[0] == "completed" and job.project_id == job.delivery.project_id
                                and job.project_id and job.run_history[0].get("session_id") == job.delivery.session_id):
                            # Persist the obligation with the terminal result, before
                            # a pause or restart can expose the next scheduled run.
                            job.run_history[0]["project_filing"] = "pending"
                            job.run_history[0]["briefing_observed_at"] = now
                            job.delivery.briefing_sha256 = sha256(result[1].encode()).hexdigest()
                            from src.projects.scheduled import capture_review

                            job._review_snapshot = capture_review(job, result[1])
                        if self._usage_reader:
                            try:
                                job.run_history[0]["tokens"] = self._usage_reader(job.delivery.session_id)
                            except Exception:
                                logger.debug("Scheduled research usage unavailable", exc_info=True)
                    if not self._terminal(job, result):
                        continue
                elif job.last_run_at and now - job.last_run_at > get_env_config().agent_tuning.vibe_trading_research_timeout_ms:
                    # Unknown execution outcome must not trigger another paid run.
                    job.execution_result = "interrupted"
                    if job.run_history:
                        job.run_history[0]["result"] = "interrupted"
                    job.paused = True
                    if job.delivery.status == DeliveryStatus.PENDING:
                        job.delivery.status = DeliveryStatus.FAILED
                        job.delivery.error = "Scheduled run timed out without a confirmed briefing."
                    if not self._terminal(job, ("interrupted", "")):
                        continue
                else:
                    continue  # Still running. Do not read the same thread twice in one sweep.
            if self._outbox and job.delivery.status in (DeliveryStatus.PENDING, DeliveryStatus.SENDING):
                # Pre-upgrade SQLite firing. A send already in progress must
                # be reviewed, even after its old lease expires.
                try:
                    result = self._briefing_reader(job.delivery.session_id)
                except Exception:
                    continue
                if not result or not self._terminal(job, result):
                    continue
                changed += 1
            if job.paused:
                continue
            if _pending_filing(job) and now >= job.run_history[0].get("filing_retry_at", 0):
                if result is None:
                    try:
                        result = self._briefing_reader(job.delivery.session_id)
                    except Exception:
                        logger.warning("Project briefing unavailable for job %s", job.id)
                self._file_review(job, result, now)
                if not self._store.update_current(job, validate=False):
                    continue
                changed += 1
            if job.delivery.status is DeliveryStatus.NONE:
                if job.run_history and job.run_history[0].get("project_filing"):
                    continue  # The local filing path owns this verdict, even during backoff.
                # No briefing is owed to a channel, but this sweep is the only
                # terminal-observer a channel-less monitor has: read the run's
                # end state here and persist its verdict once it lands.
                changed += self._record_verdict_if_terminal(job, now, result)
                continue
            if not job.delivery_channel:
                continue
            if not self._delivery_is_eligible(job, now):
                continue
            if self._channel_sender is None:
                if job.delivery.briefing_sha256:
                    continue  # The local filing path already owns this verdict.
                if job.project_id and job.project_id == job.delivery.project_id:
                    changed += self._record_verdict_if_terminal(job, now, result)
                continue
            try:
                outcome = result or self._briefing_reader(job.delivery.session_id)
            except Exception as exc:
                logger.error("briefing read failed for job %s", job.id, exc_info=True)
                self._mark_delivery_failed(job, exc, retryable=True)
                changed += 1
                continue
            if outcome is None:
                continue  # still running; a later sweep will find it

            status, text = outcome
            if status != "completed":
                # A failed or cancelled run has no briefing to deliver. Record
                # why rather than leaving the row pending forever.
                self._mark_delivery_failed(
                    job, RuntimeError(f"run {status}"), retryable=False
                )
                changed += 1
                continue

            expected = job.delivery.briefing_sha256
            if expected and sha256(text.encode()).hexdigest() != expected:
                self._mark_delivery_failed(
                    job, RuntimeError("The original project briefing changed. Inspect the session."), retryable=False
                )
                changed += 1
                continue

            # Claim the row BEFORE the network call. A re-read alone would not
            # help: while the first send is in flight the row still reads
            # PENDING, so a concurrent sweep or the event hook would deliver
            # the same briefing again.
            current = self._store.get(job.id)
            if current is None or current.delivery.key != job.delivery.key:
                continue
            now = self._now_fn()
            if current.paused or not self._delivery_is_eligible(current, now):
                continue
            # Save a completed local review with the delivery claim. Network
            # failure or a later retry must not lose or duplicate the revision.
            if (current.project_id and current.project_id == current.delivery.project_id
                    and (current.last_verdict is None or current.last_verdict.session_id != current.delivery.session_id)):
                self._record_verdict_on(current, current.delivery.session_id, text, now)
            current.delivery.status = DeliveryStatus.SENDING
            current.delivery.updated_at = now
            if not self._store.update_current(current, validate=False):
                continue

            receipt = None
            send_error: Exception | None = None
            try:
                if current.protect_pdf:
                    receipt = await self._channel_sender(
                        current.delivery_channel,
                        current.delivery_target,
                        text,
                        current.delivery_format,
                        True,
                    )
                elif current.delivery_format is None:
                    receipt = await self._channel_sender(
                        current.delivery_channel, current.delivery_target, text
                    )
                else:
                    receipt = await self._channel_sender(
                        current.delivery_channel,
                        current.delivery_target,
                        text,
                        current.delivery_format,
                    )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.error("briefing delivery failed for job %s", job.id, exc_info=True)
                send_error = exc

            # The catalog may have changed while the send yielded control.
            # Refresh both this delivery and the remaining jobs in this sweep.
            jobs = self._store.load()
            latest = jobs.get(job_id)
            if (
                latest is None
                or latest.delivery.key != current.delivery.key
                or latest.delivery.status is not DeliveryStatus.SENDING
                or latest.delivery.updated_at != current.delivery.updated_at
            ):
                continue
            current = latest
            if send_error is not None:
                self._mark_delivery_failed(current, send_error, retryable=True)
                changed += 1
                continue
            if receipt is None:
                # Compatibility for pre-receipt injected senders used by
                # embedders and older tests. Production adapters always return
                # an explicit receipt through BaseChannel.send_with_receipt.
                current.delivery.status = DeliveryStatus.SENT
                current.delivery.provider_message_id = None
            elif receipt.status == "sent":
                current.delivery.status = DeliveryStatus.SENT
                current.delivery.provider_message_id = receipt.provider_message_id
            else:
                current.delivery.status = DeliveryStatus.ACCEPTED
                current.delivery.provider_message_id = receipt.provider_message_id
            current.delivery.error = None
            current.delivery.updated_at = self._now_fn()
            # The verdict rides the same write as the terminal delivery state,
            # never a second pass over the job (#1140's clobbering lesson).
            if (
                current.last_verdict is None
                or current.last_verdict.session_id != current.delivery.session_id
            ):
                self._record_verdict_on(current, current.delivery.session_id, text, now)
            changed += int(self._store.update_current(current, validate=False))
        return changed

    def _file_review(self, job, result, now):
        """Retry only local filing, preserving the original reply and verdict."""
        from src.projects.scheduled import file_briefing, recover_briefing

        entry = job.run_history[0]
        attempts = entry.get("filing_attempts", 0) + 1
        entry["filing_attempts"] = attempts
        entry.pop("filing_retry_at", None)
        if result and result[0] == "completed" and sha256(result[1].encode()).hexdigest() == job.delivery.briefing_sha256:
            session = job.delivery.session_id
            if not job.last_verdict or job.last_verdict.session_id != session:
                self._record_verdict_on(job, session, result[1], now)
            revision = file_briefing(job, session, result[1], entry.get("briefing_observed_at", now), frozen=True)
        else:
            revision = recover_briefing(job)
            if revision and (not job.last_verdict or job.last_verdict.session_id != revision.session_id):
                self._record_verdict_on(job, revision.session_id, revision.content, now)
        if revision:
            job.project_note_id = revision.note_id
            job._last_project_revision = revision.filed_reference
            entry["filed_project_id"] = revision.project_id
            entry["project_revision"] = revision.filed_reference
            entry["project_filing"] = "filed"
            job._review_snapshot = None
            return
        if attempts >= self._max_consecutive_failures:
            entry["project_filing"] = "failed"
            job._review_snapshot = None
        else:
            entry["filing_retry_at"] = now + self._retry_delay_ms(attempts)

    def _record_verdict_on(
        self, job: ScheduledResearchJob, session_id: str, text: str, now_ms: int
    ) -> None:
        """Write the run's verdict record onto ``job``, shifting the prior one.

        The previous record embeds one level only: a verdict chain any deeper
        is noise for the list view.
        """
        parse, items = parse_verdict_section(text)
        previous = job.last_verdict
        if previous is not None:
            previous = _dc_replace(previous, previous=None)
        job.last_verdict = VerdictRecord(
            session_id=session_id,
            recorded_at=now_ms,
            parse=parse,
            outcome=outcome_of(items),
            items=items,
            previous=previous,
        )
        # Legacy jobs without a per-run filing record still file on the first verdict.
        if (job.project_id and job.project_id == job.delivery.project_id
                and not (job.run_history and job.run_history[0].get("project_filing"))):
            from src.projects.scheduled import save_briefing

            job.project_note_id = save_briefing(job, session_id, text, now_ms) or job.project_note_id

    def _record_verdict_if_terminal(
        self, job: ScheduledResearchJob, now_ms: int, result: tuple[str, str] | None = None
    ) -> int:
        """Persist the run's verdict once its session reaches a terminal state.

        Channel-less jobs have no outbox, so this sweep is the only place their
        terminal briefing is ever read. In-flight runs return ``None`` from the
        briefing reader and are left for a later pass; failed or cancelled runs
        produce no briefing, so the prior verdict simply stays visible as stale.

        Returns:
            1 when the job record changed, else 0.
        """
        session_id = job.delivery.session_id
        if not session_id:
            return 0
        if job.last_verdict is not None and job.last_verdict.session_id == session_id:
            return 0  # this firing is already recorded
        try:
            outcome = result or (self._briefing_reader(session_id) if self._briefing_reader else None)
        except Exception:
            logger.error("verdict read failed for job %s", job.id, exc_info=True)
            return 0
        if outcome is None:
            return 0
        status, text = outcome
        if status != "completed":
            return 0
        self._record_verdict_on(job, session_id, text, now_ms)
        return int(self._store.update_current(job, validate=False))

    def _mark_delivery_failed(
        self, job: ScheduledResearchJob, exc: Exception, *, retryable: bool
    ) -> None:
        """Record a delivery failure without losing which firing it belonged to.

        Args:
            job: The job whose outbox row failed.
            exc: The failure, persisted through the same redaction the dispatch
                path uses.
            retryable: Whether a later sweep could still succeed. A channel
                outage is; a run that finished FAILED or CANCELLED is not,
                because no briefing will ever exist for it.
        """
        job.delivery.error = _persisted_error(exc)
        job.delivery.updated_at = self._now_fn()
        if retryable:
            job.delivery.attempts += 1
            if job.delivery.attempts < self._max_consecutive_failures:
                job.delivery.status = DeliveryStatus.PENDING
                self._store.update_current(job, validate=False)
                return
        job.delivery.status = DeliveryStatus.FAILED
        self._store.update_current(job, validate=False)

    def _retry_delay_ms(self, consecutive_failures: int) -> int:
        """Return bounded exponential backoff for a dispatch failure count."""
        return self._kernel.retry_delay_ms(consecutive_failures)

    @staticmethod
    def _same_record(current: ScheduledResearchJob, job: ScheduledResearchJob) -> bool:
        """Return whether *current* is the same scheduled run we started.

        ``created_at`` is assigned once at creation, so a replacement POST for
        the same id (which the API stamps with a fresh ``created_at``) is
        distinguishable even when the schedule is unchanged.
        """
        return current.id == job.id and current.created_at == job.created_at

    def _persist_completion(self, job: ScheduledResearchJob) -> None:
        """Write a finished job back, unless it was changed during dispatch.

        Dispatch is awaited, so a concurrent DELETE or POST for the same id can
        land while a run is in flight. Reload first: if the record is gone the
        user cancelled it (do not resurrect), and if it is a different record
        (replaced via POST) let the new definition own its lifecycle. Only
        persist our completion when it still refers to the same scheduled run.
        """
        if self._shutdown_recovery_done:
            logger.info("scheduled research job %s finished after shutdown recovery; skipping completion write", job.id)
            return
        current = self._store.get(job.id)
        if current is None:
            logger.info("scheduled research job %s deleted during dispatch; skipping completion write", job.id)
            return
        if not self._same_record(current, job):
            logger.info("scheduled research job %s replaced during dispatch; skipping completion write", job.id)
            return
        started_row = getattr(job, "_stored_row", None)
        dispatched = bool(started_row) and json.loads(started_row).get("status") == JobStatus.RUNNING.value
        if current.status == JobStatus.CANCELLED:
            # A cancel does not preempt the dispatch; it meant this one run, so the job stays on
            # its schedule. A run that reached no checkpoint went on to the end: the record says so.
            if not job.last_error and job.execution_result not in ("cancelled", "failed"):
                job.last_error = "cancel did not stop this run: it ran to the end"
            job.last_error = job.last_error or current.last_error
        elif dispatched and current.status != JobStatus.RUNNING:
            logger.info("scheduled research job %s already recovered; skipping completion write", job.id)
            return
        # Only the run-state this cycle owns is copied onto the fresh record, so a pause or a
        # settings edit made while the dispatch was in flight survives.
        for name in _RUN_OUTCOME_FIELDS:
            setattr(current, name, getattr(job, name))
        current.config = {
            **{k: v for k, v in current.config.items() if not k.startswith("_")},
            **{k: v for k, v in job.config.items() if k.startswith("_")},
        }
        if job.paused and job.auto_paused_reason:
            current.paused, current.auto_paused_reason = True, job.auto_paused_reason
        self._commit_outcome(current)

    def _commit_outcome(self, job: ScheduledResearchJob) -> bool:
        # Even below the retry threshold, expiry makes a failed dispatch
        # terminal. This also covers downtime spanning the final retry slot.
        if job.status == JobStatus.FAILED or (
            job.paused and job.auto_paused_reason and job.execution_result == "failed"
        ) or (
            job.status == JobStatus.EXPIRED
            and job.failure_kind == "dispatch"
            and job.execution_result == "failed"
        ) or (
            # A barren ingest never pauses or goes terminal, so it is announced once per failure
            # streak, at the count where another job would have paused.
            job.failure_kind == "barren_collection"
            and job.execution_result == "failed"
            and job.consecutive_failures == _failure_threshold_for(job, self._max_consecutive_failures)
        ):
            return self._dispatch_failure(job, "failed")
        return self._store.update_current(job, validate=False)
