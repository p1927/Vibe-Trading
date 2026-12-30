"""Say which scheduled collection runs never happened (stack down, executor paused, job paused).

Fork-only sidecar for ``executor.py`` (docs/FORK_CONVENTIONS.md). An overdue job runs once and moves on to the
next slot from now, so three missed days of a daily job looked like one normal run. Snapshot collections cannot
refetch those days, so the gap is left on the record (``config["_missed_runs"]``) and raised as a UI issue.
"""

from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from src.config.accessor import get_env_config
from src.scheduled_research.job_tier_policy import (
    collection_job_dispatch_enabled,
    current_stack_profile,
    is_collection_job,
    is_monitor_job,
)
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.staleness import _failure_threshold_for
from src.scheduling.triggers import next_due

MISSED_RUNS_CONFIG_KEY = "_missed_runs"
#: A job this late with a later slot already gone missed runs; less is queueing behind other jobs.
MISSED_AFTER_MS = 60 * 60 * 1000
# ponytail: the count stops here (a 5-minute job over 3.5 days); the from/until span stays exact.
MAX_COUNTED = 1000
#: The row's note goes at the first dispatch this long after the gap ended; the issue ledger keeps the gap.
NOTE_KEPT_MS = 7 * 24 * 60 * 60 * 1000


def _nse_holiday_slot(job: ScheduledResearchJob, slot_ms: int) -> bool:
    """A weekday-only IST cron is a market-session job: its slot on an NSE holiday had no session to collect."""
    # ponytail: weekday-only means the literal "1-5" every code default uses; another spelling counts holidays.
    if job.timezone != "Asia/Kolkata" or job.schedule.split()[4:] != ["1-5"]:
        return False
    try:
        from nautilus_openalgo_bridge.config import is_nse_trading_holiday
    except ImportError:  # standalone vibetrading install: no calendar, count every slot
        return False
    return is_nse_trading_holiday(datetime.fromtimestamp(slot_ms / 1000, ZoneInfo(job.timezone)).date())


def _missed_slots(job: ScheduledResearchJob, now_ms: int) -> int:
    """How many later slots of an overdue collection job have also gone by; 0 when it is not behind."""
    due = job.next_run_at
    # A job that never ran has no collection to have a gap in (fresh install: the executor is paused until resumed).
    if not is_collection_job(str(job.config.get("job_type") or "")) or job.last_run_at is None:
        return 0
    if now_ms - due < MISSED_AFTER_MS:
        return 0
    missed, slot = 0, due
    try:
        while missed < MAX_COUNTED:
            slot = next_due(job.schedule, slot, job.timezone)
            if slot > now_ms:
                break
            missed += not _nse_holiday_slot(job, slot)
    except ValueError:
        return 0  # an unreadable schedule is failed by the executor's own validation
    return missed


#: An unchanged list is written to the ledger again only this often (the phone itself sends once a day).
_REPEAT_MS = 60 * 60 * 1000
_told: tuple[tuple[str, ...], int] = ((), 0)


_silent: tuple[tuple[str, ...], int] = ((), 0)


def _writing_nothing(jobs, now_ms: int) -> tuple[str, ...]:
    """Jobs that succeed while their every-session dataset stands still (`hub_freshness`), asked hourly."""
    global _silent
    if _silent[1] and now_ms - _silent[1] < _REPEAT_MS:
        return _silent[0]
    try:
        from trade_integrations.context.hub import get_hub_dir
        from trade_integrations.observability.hub_freshness import jobs_writing_nothing
    except ImportError:  # standalone vibetrading install: no hub to look at
        return ()
    succeeded = {
        job.id: job.last_run_at / 1000
        for job in jobs
        if is_collection_job(str(job.config.get("job_type") or "")) and not job.paused
        and job.last_run_at and job.status == JobStatus.COMPLETED
    }
    _silent = (tuple(jobs_writing_nothing(get_hub_dir(), succeeded)), now_ms)
    return _silent[0]


def tell_stopped_collectors(store, now_ms: int) -> None:
    """Raise (phone, D796) the collectors that are not collecting: auto-paused, failing, or overdue.

    Called by the job watchdog, which runs from boot: the executor starts paused, and a paused executor records
    nothing itself. A job a person paused or a switch turned off (D80) is not listed. Release only: no other tier
    dispatches collection jobs.
    """
    global _told
    if not collection_job_dispatch_enabled(current_stack_profile()):
        return
    default = get_env_config().agent_tuning.vibe_trading_scheduler_max_consecutive_failures
    stopped: dict[str, str] = {}
    jobs = list(store.load().values())
    for job in jobs:
        job_type = str(job.config.get("job_type") or "")
        monitor = is_monitor_job(job_type)  # the stale-input alert runs inside the factor health job
        if not (monitor or is_collection_job(job_type)):
            continue
        if job.paused:
            if str(job.auto_paused_reason or "").startswith("auto-paused:"):
                stopped[job.id] = "auto-paused"
        # A job exempt from auto-pause (a huge threshold of its own) is still told about at the default count.
        elif job.status == JobStatus.FAILED or job.consecutive_failures >= min(_failure_threshold_for(job, default), default):
            stopped[job.id] = "keeps failing"
        elif job.status != JobStatus.RUNNING and _missed_slots(job, now_ms):
            stopped[job.id] = "overdue"
        if monitor and job.id in stopped:
            stopped[job.id] = f"health check {stopped[job.id]}"
    for job_id in _writing_nothing(jobs, now_ms):
        stopped.setdefault(job_id, "succeeds but writes nothing")
    names = tuple(sorted(stopped))
    if not names or (names == _told[0] and now_ms - _told[1] < _REPEAT_MS):
        return
    try:
        from trade_integrations.observability.hooks import safe_emit
    except ImportError:  # standalone vibetrading install: no phone to ring
        return
    _told = (names, now_ms)
    listed = ", ".join(f"{name} ({stopped[name]})" for name in names[:4])
    more = f" and {len(names) - 4} more" if len(names) > 4 else ""
    safe_emit(
        "schedule", "collectors_not_running", level="error",
        detail={"jobs": list(names), "message": f"Data is not being collected: {listed}{more}. See Scheduled runs."},
    )


def record_missed_runs(job: ScheduledResearchJob, now_ms: int) -> int:
    """Record and report the slots of *job* that passed before this dispatch; return how many."""
    due = job.next_run_at
    note = job.config.get(MISSED_RUNS_CONFIG_KEY)
    if note and now_ms - note["until"] >= NOTE_KEPT_MS:
        del job.config[MISSED_RUNS_CONFIG_KEY]
    job_type = str(job.config.get("job_type") or "")
    missed = _missed_slots(job, now_ms)
    if not missed:
        return 0
    job.config[MISSED_RUNS_CONFIG_KEY] = {"count": missed, "from": due, "until": now_ms}
    try:
        from trade_integrations.observability.hooks import safe_emit
    except ImportError:  # standalone vibetrading install: the record above is the report
        return missed
    first, last = (datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M") for ms in (due, now_ms))
    count = f"{missed}+" if missed >= MAX_COUNTED else str(missed)
    safe_emit(
        "schedule", "scheduled_runs_missed", level="error", job_id=job.id,
        detail={
            "job_id": job.id, "job_type": job_type, "missed": missed,
            "message": f"{job.id}: {count} scheduled run(s) did not happen between {first} and {last} UTC",
        },
    )
    return missed
