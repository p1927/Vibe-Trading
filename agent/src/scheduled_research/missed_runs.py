"""Say which scheduled collection runs never happened (stack down, executor paused, job paused).

Fork-only sidecar for ``executor.py`` (docs/FORK_CONVENTIONS.md). An overdue job runs once and moves on to the
next slot from now, so three missed days of a daily job looked like one normal run. Snapshot collections cannot
refetch those days, so the gap is left on the record (``config["_missed_runs"]``) and raised as a UI issue.
"""

from __future__ import annotations

from datetime import datetime, timezone

from src.scheduled_research.job_tier_policy import is_collection_job
from src.scheduled_research.models import ScheduledResearchJob
from src.scheduling.triggers import next_due

MISSED_RUNS_CONFIG_KEY = "_missed_runs"
#: A job this late with a later slot already gone missed runs; less is queueing behind other jobs.
MISSED_AFTER_MS = 60 * 60 * 1000
# ponytail: the count stops here (a 5-minute job over 3.5 days); the from/until span stays exact.
MAX_COUNTED = 1000


def record_missed_runs(job: ScheduledResearchJob, now_ms: int) -> int:
    """Record and report the slots of *job* that passed before this dispatch; return how many."""
    due = job.next_run_at
    job_type = str(job.config.get("job_type") or "")
    # A job that never ran has no collection to have a gap in (fresh install: the executor is paused until resumed).
    if not is_collection_job(job_type) or job.last_run_at is None or now_ms - due < MISSED_AFTER_MS:
        return 0
    missed, slot = 0, due
    try:
        while missed < MAX_COUNTED:
            slot = next_due(job.schedule, slot, job.timezone)
            if slot > now_ms:
                break
            missed += 1
    except ValueError:
        return 0  # an unreadable schedule is failed by the executor's own validation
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
