"""Single mutation path for a scheduled job's enabled/paused state.

The generic scheduler routes (``api/scheduled_routes.py``) and the
prediction-jobs panel (``trade/index_prediction_jobs.py``) both control the
same underlying jobs. Before this module existed they each mutated a
different field to represent "paused" (``paused`` vs. overloading
``status``), so a job visible in both surfaces could show contradictory
pause state depending on which one touched it last. Every pause/resume call
site must go through :func:`set_job_enabled` so that can't happen again.
"""

from __future__ import annotations

import time
from typing import Optional

from .job_tier_policy import collection_job_dispatch_enabled, current_stack_profile, is_collection_job
from .models import JobStatus, ScheduledResearchJob
from .store import ScheduledResearchJobStore


class JobNotRunningError(ValueError):
    """Raised when a cancel is attempted on a job that isn't RUNNING."""


class JobPausedError(ValueError):
    """Raised when trigger-now is attempted on a paused job."""


class JobAlreadyRunningError(ValueError):
    """Raised when trigger-now is attempted on a job already RUNNING."""


class JobCollectionDispatchBlockedError(ValueError):
    """Raised when trigger-now is attempted on a release-exclusive collection
    job outside the release tier (see job_tier_policy.py). Distinct from
    JobPausedError/JobAlreadyRunningError: setting next_run_at to "now" here
    would silently never fire — the executor's tick loop excludes this job
    type on this profile entirely (executor.py's _collection_dispatch_blocked),
    with no error and no log line, so the caller needs a real signal instead
    of a 200 that looks like it worked."""


def set_job_enabled(
    job_id: str,
    enabled: bool,
    *,
    store: ScheduledResearchJobStore,
) -> Optional[ScheduledResearchJob]:
    """Enable or disable a job's recurring schedule.

    Disabling sets ``paused = True`` and clears ``auto_paused_reason`` without
    touching ``status`` or ``next_run_at``, so a live run is unaffected and
    the original cadence resumes unchanged on resume. Clearing the reason on
    disable (not just on enable) matters because a deliberate operator pause
    must always replace any stale system-pause reason a prior shutdown/boot
    recovery left behind — otherwise ``resume_jobs_auto_paused_by_shutdown``
    at the next boot reads that leftover reason and silently un-pauses a job
    the operator explicitly turned off. See
    `.claude/backlog/items/2026-09-11-operator-pause-overridden-by-boot-resume.md`.
    Enabling clears both ``paused`` and ``auto_paused_reason`` regardless of
    whether the pause was user- or system-initiated.

    Enabling ALWAYS clears ``consecutive_failures``/``failure_kind``, so a
    resumed job gets a genuinely clean slate. This is the whole point of a
    manual resume: the operator has looked at the failure and decided to
    try again.

    This used to be done only for terminal-``FAILED`` jobs, which silently
    stopped covering the common case once dispatch failures began
    AUTO-PAUSING instead of failing terminally (``executor.py`` sets
    ``status = PENDING`` + ``paused = True`` at
    ``max_consecutive_failures``). An auto-paused job is ``PENDING``, not
    ``FAILED``, so it was resumed still carrying
    ``consecutive_failures = 3``: the very next dispatch failure hit
    ``4 >= 3`` and re-paused it immediately, and only a *successful*
    dispatch (``executor.py``, on the clean-dispatch branch) could ever
    reset the counter. Nothing else could clear it — there was no endpoint
    or function that reset the counter on a paused+``PENDING`` job — so
    resume was effectively a no-op for exactly the jobs most in need of it.
    Live-observed 2026-09-09 on four auto-paused NIFTY jobs: see
    [[2026-09-09-nifty-jobs-auto-paused]].

    The terminal-``FAILED`` case additionally resets ``status`` to
    ``PENDING``, since ``is_due()`` excludes ``FAILED`` from ever being
    picked up again. Without that, a resumed FAILED job stayed permanently
    invisible to the scheduler — ``paused`` would read ``False`` (looking
    "resumed" in the API/UI) while ``is_due()`` silently kept excluding it
    forever. Live-observed 2026-09-02: see
    [[2026-08-30-scheduler-sequential-dispatch-drains-slowly]].

    Resuming a healthy job whose counter is already 0 is unchanged. Note
    the auto-pause guard still applies afterwards: a job that keeps failing
    is re-paused after another ``max_consecutive_failures`` dispatches, so
    clearing the counter cannot turn a persistently broken job into an
    infinite retry loop.

    Args:
        job_id: The job to update.
        enabled: ``True`` to resume, ``False`` to pause.
        store: The store the job is persisted in.

    Returns:
        The updated job, or ``None`` if no job with that id exists.
    """
    job = store.get(job_id)
    if job is None:
        return None
    # update_run_state, not upsert: this names only the fields a pause/resume owns, so it cannot
    # write a stale copy of the executor's status/next_run_at/last_result_summary back over a run
    # that finished since `get` (the reason `store.update_run_state` exists).
    fields: dict = {"paused": not enabled, "auto_paused_reason": None}
    if enabled:
        fields.update(consecutive_failures=0, failure_kind=None)
        if job.status == JobStatus.FAILED:
            fields["status"] = JobStatus.PENDING
    return store.update_run_state(job_id, **fields)


def cancel_running_job(
    job_id: str,
    *,
    store: ScheduledResearchJobStore,
) -> Optional[ScheduledResearchJob]:
    """Cancel a job's currently in-flight execution.

    Distinct from :func:`set_job_enabled`: this only affects the current run
    (sets ``status = CANCELLED``) and leaves ``paused`` untouched, so the
    job's future schedule is unaffected. It raises the job's cancel flag: a child-process dispatch is killed, an
    in-process one stops at its next ``check_pipeline_cancel()`` checkpoint (one with none ends on its own). The
    executor's completion write accepts a CANCELLED record (``_persist_completion``),
    so the job returns to its schedule; a CANCELLED record left by a process that
    died first is put back on schedule at the next executor start.

    Args:
        job_id: The job to cancel.
        store: The store the job is persisted in.

    Returns:
        The updated job, or ``None`` if no job with that id exists.

    Raises:
        JobNotRunningError: If the job exists but isn't currently RUNNING.
    """
    job = store.get(job_id)
    if job is None:
        return None
    if job.status != JobStatus.RUNNING:
        raise JobNotRunningError(
            f"job {job_id} is not running (status={job.status.value})"
        )
    # The flag the running dispatch polls (`pipeline_job_scope(job.id)`): a child process is killed, an in-process
    # one stops at its next checkpoint. Without it the record said "cancelled" while the run went on and wrote.
    from trade_integrations.dataflows.index_research.pipeline_cancel import request_pipeline_cancel

    request_pipeline_cancel(f"user_cancel:{job_id}", job_id=job_id)
    return store.update_run_state(
        job_id,
        status=JobStatus.CANCELLED,
        last_error="cancelled by user",
        config={**job.config, "_cancel_requested": True},
    )


def pull_due_now(job: ScheduledResearchJob, now_ms: Optional[int] = None) -> bool:
    """Make *job* due now without resetting its ageing; return True when ``next_run_at`` changed.

    An already-due job keeps its older ``next_run_at``: D11 ageing measures overdue-ness from it,
    so resetting it to now threw away hours of ageing and re-waited AGEING_CEILING_MS behind
    shorter jobs (.claude/backlog/items/2026-10-13-trigger-resets-ageing-of-overdue-job.md).
    Only a future/unset slot moves to now. The one place every "run it soon" path (trigger,
    resume, recover, plan-approval nudge) sets ``next_run_at``.
    """
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    if job.next_run_at and int(job.next_run_at) <= now_ms:
        return False
    job.next_run_at = now_ms
    return True


def trigger_job_now(
    job_id: str,
    *,
    store: ScheduledResearchJobStore,
) -> Optional[ScheduledResearchJob]:
    """Make a job due now, without changing its enabled/paused state.

    This does NOT fire the job immediately and grants it no dispatch
    priority: it only pulls a future ``next_run_at`` forward to now (an
    already-due job keeps its older one, so its D11 ageing survives) so the
    executor's next due-check offers it to D11 admission like any other
    due job, where it can still wait behind an overdue backlog (see
    .claude/backlog/items/2026-09-16-trigger-docstring-promises-immediate-dispatch.md).
    Distinct from :func:`set_job_enabled`: this doesn't touch ``paused``, so
    a paused job stays paused (and is refused, see below). Mirrors
    ``trade/index_prediction_jobs.trigger_index_prediction_job``'s guard
    logic, generalized to any job (no ``job_type`` gate).

    Args:
        job_id: The job to trigger.
        store: The store the job is persisted in.

    Returns:
        The updated job, or ``None`` if no job with that id exists.

    Raises:
        JobPausedError: If the job is currently paused.
        JobAlreadyRunningError: If the job is currently RUNNING.
        JobCollectionDispatchBlockedError: If this job type is release-exclusive
            and this process isn't running under STACK_PROFILE=release.
    """
    job = store.get(job_id)
    if job is None:
        return None
    if job.paused:
        raise JobPausedError(f"job {job_id} is paused; resume it before triggering")
    if job.status == JobStatus.RUNNING:
        raise JobAlreadyRunningError(f"job {job_id} is already running")
    job_type = str((job.config or {}).get("job_type") or "")
    stack_profile = current_stack_profile()
    if is_collection_job(job_type) and not collection_job_dispatch_enabled(stack_profile):
        raise JobCollectionDispatchBlockedError(
            f"job {job_id} is a data-collection job type ({job_type!r}) and cannot dispatch "
            f"on this tier (STACK_PROFILE={stack_profile!r}); trigger it against the release "
            "tier instead"
        )
    if pull_due_now(job):
        return store.update_run_state(job_id, next_run_at=job.next_run_at)
    return job
