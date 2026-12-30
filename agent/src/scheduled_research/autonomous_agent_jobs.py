"""Scheduled jobs for multi-instance autonomous agents."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import time
from typing import Any

from src.config.accessor import get_env_config
from src.scheduled_research.models import JobStatus, ScheduledResearchJob, validate_schedule
from src.scheduled_research.run_outcome import finish_run
from src.trade.hub_bridge import ensure_trade_stack_path

logger = logging.getLogger(__name__)

JOB_TYPE_WATCH = "autonomous_agent_watch"
JOB_TYPE_RESEARCH = "autonomous_agent_research"
JOB_TYPE_QUANT = "autonomous_agent_quant"
JOB_TYPE_INFRA_HEAL = "autonomous_agent_infra_heal"
JOB_TYPE_NEWS = "autonomous_agent_news"
JOB_TYPE_STRATEGY_REVIEW = "autonomous_agent_strategy_review"
JOB_TYPE_STRATEGY_SNAPSHOT = "autonomous_agent_strategy_snapshot"
AUTONOMOUS_JOB_TYPES = frozenset(
    {
        JOB_TYPE_WATCH,
        JOB_TYPE_RESEARCH,
        JOB_TYPE_QUANT,
        JOB_TYPE_INFRA_HEAL,
        JOB_TYPE_NEWS,
        JOB_TYPE_STRATEGY_REVIEW,
        JOB_TYPE_STRATEGY_SNAPSHOT,
    }
)

_INFRA_HEAL_MS = 60_000
_NEWS_MS_DEFAULT = 900_000
_STRATEGY_REVIEW_MS_DEFAULT = 1_800_000
# Decision grading is not a per-agent job: one tier-wide job grades every agent, live, stopped or
# deleted (Trade docs/DECISIONS.md D55) — see decision_grading_jobs.py.


def is_autonomous_scheduler_enabled() -> bool:
    raw = get_env_config().trade.autonomous_agents_enable_scheduler.strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _ensure_trade_integrations_on_path() -> None:
    ensure_trade_stack_path()


def _job_ids(agent_id: str) -> tuple[str, str, str]:
    return f"{agent_id}-watch", f"{agent_id}-research", f"{agent_id}-quant"


def _resolve_watch_job_timing(
    existing: ScheduledResearchJob | None,
    *,
    watch_ms: int,
    now_ms: int,
) -> tuple[int, int, int | None]:
    """Return (next_run_at, created_at, last_run_at) preserving overdue pending jobs."""
    default_next = now_ms + watch_ms
    if existing is None:
        return default_next, now_ms, None
    created_at = existing.created_at or now_ms
    last_run_at = existing.last_run_at
    if existing.status == JobStatus.RUNNING:
        return existing.next_run_at, created_at, last_run_at
    if str(existing.schedule) == str(watch_ms) and existing.status == JobStatus.PENDING:
        return existing.next_run_at, created_at, last_run_at
    return default_next, created_at, last_run_at


_D80_PAUSE_REASON = "autonomous scheduler disabled (D80)"


def _register_job(store, job: ScheduledResearchJob, *, scheduler_enabled: bool) -> None:
    """The one way an agent job is (re)registered: replace its definition, keep its run state.

    A restart or resume calls ``register_agent_jobs`` again; a plain ``upsert`` of a fresh record
    undid an operator pause or a failure auto-pause, zeroed the failure counters and gave the job a
    new ``created_at`` that ``_persist_completion`` reads as "replaced during dispatch" (the run in
    flight lost its result). Here an existing record keeps ``created_at``, ``last_*``, failure state
    and its pause; only the definition (prompt/schedule/config) changes, plus the due time. A run in flight is left untouched. The D80 switch still decides
    the pause of a new job, and an existing one paused *only by that switch* follows it back on.
    """
    with store.transaction():
        existing = store.get(job.id)
        if existing is None:
            job.paused = not scheduler_enabled
            job.auto_paused_reason = None if scheduler_enabled else _D80_PAUSE_REASON
            store.upsert(job)
            return
        if existing.status == JobStatus.RUNNING:
            return
        # Same cadence and still pending: keep the due time (an overdue job stays due); else the caller's first-run time.
        keep_due = existing.status == JobStatus.PENDING and str(existing.schedule) == str(job.schedule)
        next_run_at = existing.next_run_at if keep_due else job.next_run_at
        paused, reason = existing.paused, existing.auto_paused_reason
        if not scheduler_enabled:
            paused, reason = True, reason or _D80_PAUSE_REASON
        elif reason == _D80_PAUSE_REASON:
            paused, reason = False, None
        store.upsert(
            dataclasses.replace(
                existing,
                prompt=job.prompt,
                schedule=job.schedule,
                config=job.config,
                status=JobStatus.PENDING,
                next_run_at=next_run_at,
                paused=paused,
                auto_paused_reason=reason,
            )
        )


def nudge_watch_job_after_plan_approval(agent_id: str) -> None:
    """Fire the next scheduled watch tick soon after plan approval."""
    if not is_autonomous_scheduler_enabled():
        return
    from src.scheduled_research.pause_control import pull_due_now
    from src.scheduled_research.store import ScheduledResearchJobStore

    store = ScheduledResearchJobStore()
    watch_id, _, _ = _job_ids(agent_id)
    # One transaction and a field-scoped write: `get` then a whole-record `upsert` let a tick that the executor
    # started in between be overwritten with a stale PENDING, and the next tick dispatched the run a second time.
    with store.transaction():
        job = store.get(watch_id)
        if job is None or job.status == JobStatus.RUNNING:
            return
        pull_due_now(job, int(time.time() * 1000))
        store.update_run_state(watch_id, status=JobStatus.PENDING, next_run_at=job.next_run_at)
    try:
        from src.api.scheduled_routes import _get_scheduled_research_executor

        _get_scheduled_research_executor().wake()
    except Exception:
        # The job is already PENDING and due, so the next executor tick still runs it.
        logger.warning("watch job wake after plan approval failed for %s", agent_id, exc_info=True)


def _is_index_agent(agent: dict[str, Any]) -> bool:
    symbols = [str(s).upper() for s in (agent.get("symbols") or [])]
    return any(s in {"NIFTY", "NIFTY50", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "^NSEI"} for s in symbols)


def _infra_heal_job_id(agent_id: str) -> str:
    return f"{agent_id}-infra-heal"


def _news_job_id(agent_id: str) -> str:
    return f"{agent_id}-news"


def _strategy_review_job_id(agent_id: str) -> str:
    return f"{agent_id}-strategy-review"


def _strategy_snapshot_job_id(agent_id: str) -> str:
    return f"{agent_id}-strategy-snapshot"


def agent_job_ids(agent_id: str) -> frozenset[str]:
    """Every scheduler job id this module can mint for one agent.

    Single source of truth for the job-id vocabulary: cleanup
    (``trade_integrations.autonomous_agents.scheduler_cleanup.agent_scheduler_job_ids``)
    derives from this function instead of hardcoding a second list, so adding a job type here
    (a new ``JOB_TYPE_*`` constant plus an ``AUTONOMOUS_JOB_TYPES`` entry) cannot again leave
    cleanup silently behind — see
    ``.claude/backlog/items/2026-09-07-scheduler-cleanup-job-id-list-drift.md``.
    """
    watch_id, research_id, quant_id = _job_ids(agent_id)
    ids = frozenset(
        {
            watch_id,
            research_id,
            quant_id,
            _infra_heal_job_id(agent_id),
            _news_job_id(agent_id),
            _strategy_review_job_id(agent_id),
            _strategy_snapshot_job_id(agent_id),
        }
    )
    assert len(ids) == len(AUTONOMOUS_JOB_TYPES), (
        "agent_job_ids() must mint exactly one id per AUTONOMOUS_JOB_TYPES entry; "
        "a new JOB_TYPE_* was added without a matching id here."
    )
    return ids


def register_infra_heal_job(agent_id: str) -> None:
    # D80: always registered — VIBE_TRADING_AUTONOMOUS_AGENTS_ENABLE_SCHEDULER off
    # no longer means "never registered"; it starts the job paused instead. See
    # docs/DECISIONS.md D80.
    enabled = is_autonomous_scheduler_enabled()
    from src.scheduled_research.store import ScheduledResearchJobStore

    store = ScheduledResearchJobStore()
    now_ms = int(time.time() * 1000)
    job_id = _infra_heal_job_id(agent_id)
    _register_job(
        store,
        ScheduledResearchJob(
            id=job_id,
            prompt=f"Infra heal for autonomous agent {agent_id}",
            schedule=str(_INFRA_HEAL_MS),
            next_run_at=now_ms + _INFRA_HEAL_MS,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_INFRA_HEAL, "autonomous_agent_id": agent_id},
        ),
        scheduler_enabled=enabled,
    )
    logger.info("registered infra heal job for %s (paused=%s)", agent_id, not enabled)


def unregister_infra_heal_job(agent_id: str) -> bool:
    from src.scheduled_research.store import ScheduledResearchJobStore

    return ScheduledResearchJobStore().delete(_infra_heal_job_id(agent_id))


def register_agent_jobs(agent: dict[str, Any]) -> None:
    # D80: always registered — the autonomous scheduler env switch no longer
    # decides whether an agent's jobs get created at all (which made a
    # switched-off tier's agents' jobs invisible/unresumable in the Scheduled
    # UI); it now only decides whether they start paused, same as every other
    # job family. See docs/DECISIONS.md D80. (This function already replaces
    # each job wholesale on every call — see `store.upsert` — so applying the
    # switch unconditionally here doesn't change that existing behavior.)
    scheduler_enabled = is_autonomous_scheduler_enabled()

    agent_id = str(agent.get("id") or "")
    if not agent_id:
        return

    status = str(agent.get("status") or "")
    if status == "draft":
        return

    if str(agent.get("pause_reason") or "") == "infra":
        register_infra_heal_job(agent_id)
        return

    # Paused or stopped: nothing, except the watch tick of one that still holds a position (Trade D603).
    exit_only = status in {"paused", "stopped"}
    if exit_only:
        _ensure_trade_integrations_on_path()
        from nautilus_openalgo_bridge.exit_watch import holds_open_position

        if not holds_open_position(agent_id):
            return

    from src.scheduled_research.store import ScheduledResearchJobStore

    unregister_infra_heal_job(agent_id)

    schedules = dict(agent.get("schedules") or {})
    watch_ms = str(int(schedules.get("watch_ms") or 420_000))
    research_ms = str(int(schedules.get("research_ms") or 5_400_000))
    validate_schedule(watch_ms)
    validate_schedule(research_ms)

    store = ScheduledResearchJobStore()
    now_ms = int(time.time() * 1000)
    watch_id, research_id, quant_id = _job_ids(agent_id)
    # Post-commit bootstrap runs an immediate watch tick; defer the first scheduled one.
    bootstrap = str(agent.get("bootstrap_status") or "")
    watch_ms_int = int(watch_ms)
    existing_watch = store.get(watch_id)
    watch_next_run, watch_created_at, watch_last_run = _resolve_watch_job_timing(
        existing_watch,
        watch_ms=watch_ms_int,
        now_ms=now_ms,
    )
    if existing_watch is None:
        watch_next_run = now_ms + watch_ms_int
    research_next_run = (
        now_ms + int(research_ms)
        if bootstrap in {"pending", "running", "awaiting_plan_approval"}
        else now_ms + 60_000
    )

    if not (existing_watch and existing_watch.status == JobStatus.RUNNING):
        _register_job(
            store,
            ScheduledResearchJob(
                id=watch_id,
                prompt=f"Autonomous watch tick for {agent.get('name') or agent_id}",
                schedule=watch_ms,
                next_run_at=watch_next_run,
                status=JobStatus.PENDING,
                created_at=watch_created_at,
                last_run_at=watch_last_run,
                config={"job_type": JOB_TYPE_WATCH, "autonomous_agent_id": agent_id},
            ),
            scheduler_enabled=scheduler_enabled,
        )
    if exit_only:
        logger.info("registered the exit-only watch job for %s", agent_id)
        return
    _register_job(
        store,
        ScheduledResearchJob(
            id=research_id,
            prompt=f"Autonomous research turn for {agent.get('name') or agent_id}",
            schedule=research_ms,
            next_run_at=research_next_run,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_RESEARCH, "autonomous_agent_id": agent_id},
        ),
        scheduler_enabled=scheduler_enabled,
    )
    if _is_index_agent(agent):
        quant_ms = str(int(schedules.get("quant_ms") or watch_ms))
        _register_job(
            store,
            ScheduledResearchJob(
                id=quant_id,
                prompt=f"Quant monitor tick for {agent.get('name') or agent_id}",
                schedule=quant_ms,
                next_run_at=watch_next_run,
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_QUANT, "autonomous_agent_id": agent_id},
            ),
            scheduler_enabled=scheduler_enabled,
        )

    if agent.get("symbols"):
        news_ms = str(int(schedules.get("news_ms") or _NEWS_MS_DEFAULT))
        _register_job(
            store,
            ScheduledResearchJob(
                id=_news_job_id(agent_id),
                prompt=f"News materiality tick for {agent.get('name') or agent_id}",
                schedule=news_ms,
                next_run_at=now_ms + int(news_ms),
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_NEWS, "autonomous_agent_id": agent_id},
            ),
            scheduler_enabled=scheduler_enabled,
        )
        strategy_review_ms = str(int(schedules.get("strategy_review_ms") or _STRATEGY_REVIEW_MS_DEFAULT))
        _register_job(
            store,
            ScheduledResearchJob(
                id=_strategy_review_job_id(agent_id),
                prompt=f"Strategy review tick for {agent.get('name') or agent_id}",
                schedule=strategy_review_ms,
                next_run_at=now_ms + int(strategy_review_ms),
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_STRATEGY_REVIEW, "autonomous_agent_id": agent_id},
            ),
            scheduler_enabled=scheduler_enabled,
        )
        # Own (tighter) cadence than strategy_review_ms — see
        # [[2026-08-31-strategy-snapshot-cadence-tied-to-review-tick]]: the rolling
        # thesis-evolution series wants to sample as often as watch_ms, not be capped by
        # strategy_review_ms's slower cadence (which also drives pnl-snapshot/shadow-pnl-sync/
        # lifecycle-sync, none of which want to run more often).
        strategy_snapshot_ms = str(int(schedules.get("strategy_snapshot_ms") or watch_ms))
        _register_job(
            store,
            ScheduledResearchJob(
                id=_strategy_snapshot_job_id(agent_id),
                prompt=f"Strategy snapshot tick for {agent.get('name') or agent_id}",
                schedule=strategy_snapshot_ms,
                next_run_at=now_ms + int(strategy_snapshot_ms),
                status=JobStatus.PENDING,
                created_at=now_ms,
                config={"job_type": JOB_TYPE_STRATEGY_SNAPSHOT, "autonomous_agent_id": agent_id},
            ),
            scheduler_enabled=scheduler_enabled,
        )
    logger.info("registered autonomous jobs for %s", agent_id)


def unregister_agent_jobs(agent_id: str) -> dict[str, bool]:
    from src.scheduled_research.store import ScheduledResearchJobStore

    store = ScheduledResearchJobStore()
    watch_id, research_id, quant_id = _job_ids(agent_id)
    return {
        watch_id: store.delete(watch_id),
        research_id: store.delete(research_id),
        quant_id: store.delete(quant_id),
        _infra_heal_job_id(agent_id): store.delete(_infra_heal_job_id(agent_id)),
        _news_job_id(agent_id): store.delete(_news_job_id(agent_id)),
        _strategy_review_job_id(agent_id): store.delete(_strategy_review_job_id(agent_id)),
        _strategy_snapshot_job_id(agent_id): store.delete(_strategy_snapshot_job_id(agent_id)),
    }


def finalize_infra_heal(agent_id: str) -> None:
    """After infra heal succeeds: swap heal job for watch/research/bootstrap."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.autonomous_agents.store import get_agent

    agent = get_agent(agent_id)
    if not agent or str(agent.get("status") or "") != "running":
        return
    unregister_infra_heal_job(agent_id)
    register_agent_jobs(agent)
    from src.scheduled_research.autonomous_bootstrap import schedule_agent_bootstrap

    schedule_agent_bootstrap(agent_id)


#: Autonomous job types whose dispatch runs in the supervised child (Trade D244/D262): the quant
#: tick rebuilds the quant review (market history, TA, factor maps) and ran up to 300 s on an API
#: thread beside other heavy jobs. It places no order itself: an alert becomes a
#: ``strategy_revision`` turn POSTed to the API's session (``vibe_trigger.dispatch_quant_alert``),
#: which runs the turn, and any paper order in it, in the API process. The tick saves its new
#: snapshot before dispatching (``quant_monitor.run_quant_monitor_tick``), so a child killed at
#: the deadline never re-sends the same alert. Trade backlog:
#: 2026-09-23-autonomous-agent-quant-long-thread-runs.
CHILD_PROCESS_JOB_TYPES = frozenset({JOB_TYPE_QUANT})


async def dispatch_autonomous_job(job: ScheduledResearchJob) -> None:
    from src.scheduled_research.run_log_buffer import run_logged

    if str((job.config or {}).get("job_type") or "") in CHILD_PROCESS_JOB_TYPES:
        from src.scheduled_research.child_dispatch import in_child

        await run_logged(job, in_child(dispatch_autonomous_job_sync))
        return
    await run_logged(job, _dispatch_autonomous_job_inner, run_in_thread=False)


async def _dispatch_autonomous_job_inner(job: ScheduledResearchJob) -> None:
    _ensure_trade_integrations_on_path()
    from trade_integrations.autonomous_agents.watch import dispatch_full_reasoning, run_watch_tick

    agent_id = str((job.config or {}).get("autonomous_agent_id") or "")
    if not agent_id:
        # Raised, not logged: the job can never do anything and would be recorded `completed` forever.
        raise ValueError(f"autonomous job {job.id} has no autonomous_agent_id in its config")

    job_type = str((job.config or {}).get("job_type") or "")
    try:
        from trade_integrations.observability.hooks import safe_emit

        safe_emit(
            "watch",
            "autonomous_scheduled_job_start",
            agent_id=agent_id,
            job_id=job.id,
            detail={"job_type": job_type},
        )
    except ImportError:
        pass
    if job_type == JOB_TYPE_INFRA_HEAL:
        from trade_integrations.autonomous_agents.infra_startup import attempt_infra_heal

        updated = await asyncio.to_thread(attempt_infra_heal, agent_id)
        if updated and str(updated.get("status") or "") == "running":
            await asyncio.to_thread(finalize_infra_heal, agent_id)
        return
    if job_type == JOB_TYPE_WATCH:
        finish_run(job, await run_watch_tick(agent_id), "autonomous watch tick")
        return
    if job_type == JOB_TYPE_QUANT:
        from trade_integrations.monitor.quant_monitor import run_quant_monitor_tick

        finish_run(job, await asyncio.to_thread(run_quant_monitor_tick, agent_id), "quant monitor tick")
        return
    if job_type == JOB_TYPE_NEWS:
        from trade_integrations.autonomous_agents.news_monitor import run_news_monitor_tick

        finish_run(job, await asyncio.to_thread(run_news_monitor_tick, agent_id), "news monitor tick")
        return
    if job_type == JOB_TYPE_STRATEGY_REVIEW:
        from trade_integrations.autonomous_agents.strategy_review import run_strategy_review_tick

        finish_run(job, await asyncio.to_thread(run_strategy_review_tick, agent_id), "strategy review tick")
        return
    if job_type == JOB_TYPE_STRATEGY_SNAPSHOT:
        from trade_integrations.autonomous_agents.strategy_review import run_strategy_snapshot_tick

        finish_run(job, await asyncio.to_thread(run_strategy_snapshot_tick, agent_id), "strategy snapshot tick")
        return
    if job_type == JOB_TYPE_RESEARCH:
        if get_env_config().trade.autonomous_research_on_schedule.strip().lower() not in {
            "1",
            "true",
            "yes",
            "on",
        }:
            logger.info("skip scheduled research for %s (alert-only policy)", agent_id)
            return
        # A run repeated for the same slot (a restart leaves it due) sends the same message id.
        await dispatch_full_reasoning(agent_id, turn_kind="research", occurrence=f"{job.id}:{job.next_run_at}")
        return

    raise ValueError(f"unsupported autonomous job_type: {job_type!r} (job {job.id})")


def dispatch_autonomous_job_sync(job: ScheduledResearchJob) -> None:
    """One autonomous job's dispatch, run to completion on this thread (the D244 child's entry)."""
    asyncio.run(_dispatch_autonomous_job_inner(job))
