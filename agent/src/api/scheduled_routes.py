"""Scheduled research HTTP routes.

Mounted by ``agent/api_server.py`` via ``register_scheduled_routes(app, ...)``.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Dict, List, Literal, Optional

from fastapi import Depends, FastAPI, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.responses import Response

from src.api.helpers import redacted_error_detail
from src.api._compat import _api_host, _host_validate_path_param
from src.config.accessor import get_env_config
from src.notifications.briefings import active as active_briefing
from src.scheduled_research.models import contains_pdf_password
from src.scheduled_research.store import DuplicateJobError, _job_revision, default_store as _get_scheduled_research_store

if TYPE_CHECKING:
    from src.scheduled_research.models import ScheduledResearchJob
    from src.scheduled_research.store import ScheduledResearchJobStore

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

# Path params of *existing* jobs may carry a colon: internally generated ids are
# namespaced (e.g. ``recording_wake:<uuid>``). ``system:`` ids stay unaddressable.
_SAFE_JOB_ID_RE = re.compile(r"^[A-Za-z0-9_:-]{1,128}$")


def _validate_job_id_path_param(job_id: str) -> None:
    """Validate a ``{job_id}`` path param; every per-job route uses this one rule."""
    from src.scheduling.system_jobs import is_system_job_id

    if not _SAFE_JOB_ID_RE.fullmatch(job_id or "") or is_system_job_id(job_id):
        raise HTTPException(status_code=400, detail="invalid job_id")


# ---------------------------------------------------------------------------
# Module-level state
# ---------------------------------------------------------------------------

_scheduled_research_executor: Any = None


def _scheduled_research_scheduler_enabled() -> bool:
    """Return whether scheduled research execution is enabled."""
    return get_env_config().agent_tuning.vibe_trading_enable_scheduler


def _create_job(job: "ScheduledResearchJob") -> None:
    store = _get_scheduled_research_store()
    try:
        store.create(job)
    except DuplicateJobError as exc:
        existing = store.get(job.id)
        state = f" (status: {existing.status.value})" if existing else ""
        raise HTTPException(status_code=409, detail=f"{exc}{state}") from exc


async def _dispatch_scheduled_research_job(job) -> Optional[str]:
    """Dispatch a scheduled research job.

    Jobs with ``config.job_type`` in one of the pipeline job-type sets (index
    research, options, trade-data, hub-calibration, hub-capture, autonomous
    agent, recording-wake) run their dedicated pipeline directly and return
    ``None``. All other jobs enqueue an agent session (legacy path).

    ``send_message`` queues the agent attempt and returns once accepted; it
    does not wait for that agent run to reach a terminal status. The executor's
    ``COMPLETED`` state for the pipeline paths means "pipeline finished"; for
    the legacy path it means "successfully enqueued."

    Returns:
        The session id the attempt was enqueued into (legacy path only),
        which is what lets the delivery outbox find the briefing once the
        run actually finishes. ``None`` for the direct pipeline paths.
    """
    from src.scheduled_research.job_dispatch_registry import try_dispatch_pipeline_job

    if await try_dispatch_pipeline_job(job):
        return

    host = _api_host()
    svc = host._get_session_service()
    if not svc:
        raise RuntimeError("Session runtime not enabled")
    # Pass a copy so the session runtime's internal config writes (e.g.
    # include_shell_tools) do not mutate the persisted scheduled-run config.
    config = dict(job.config)
    config["unattended_research"] = True  # read by filter_registry_for_session: no order, code or skill-writing tools
    if job.project_id:
        config["attach_policy"] = "explicit"
    # Reuse the question as a readable conversation title. A saved project
    # reference and its private instructions don't belong in the sidebar.
    question = job.prompt.strip()
    if question.startswith(("review:note_", "watch:note_")):
        question = ""
    title = " ".join((job.title or question).split())[:60]
    session = svc.create_session(title=title or "Scheduled research", config=config)
    if job.project_id:
        # The run works in the job's project, pinned like a user's attach
        # (#2518). A project deleted since the job was saved must not stop the
        # research: the run goes ahead unattached and the miss is logged.
        try:
            svc.set_project(session.session_id, job.project_id)
        except Exception:  # noqa: BLE001 - the job's research run matters more than the attach
            job.project_attachment_failed = True
            logger.warning("Scheduled job %s could not attach project %s", job.id, job.project_id, exc_info=True)
    logger.info(
        "dispatching scheduled research job %s via session %s",
        job.id,
        session.session_id,
    )
    from src.projects.watch import watch_prompt
    await svc.send_message(session.session_id, watch_prompt(job))
    return session.session_id


def _read_scheduled_briefing(session_id: str) -> Optional[tuple[str, str]]:
    """Return ``(terminal status, briefing text)`` once a run has finished.

    The assistant reply carries the attempt's terminal status in its metadata,
    and it is the same text the user sees in the session — delivering anything
    else would mean the channel and the app disagree about what the run said.

    Args:
        session_id: Session the scheduled run was dispatched into.

    Returns:
        The status and text, or ``None`` while the run is still in flight.
    """
    host = _api_host()
    svc = host._get_session_service() if host else None
    if not svc:
        return None
    # Every firing creates a fresh session. A retry must never forward a
    # later private follow-up or a background wake to the scheduled channel.
    thread_log = getattr(getattr(svc, "store", None), "thread_log", None)
    if not callable(thread_log):
        # Message lists cannot distinguish scheduled output from private follow-ups.
        return None
    from src.session.replay import project_turn

    items = thread_log(session_id).read()
    first = next((item for item in items if item.type == "turn_start"), None)
    if first is None or first.get("origin") == "background":
        return None
    reply = project_turn(items, first.turn_id)
    if not reply.status or reply.content is None:
        return None
    return reply.status, reply.content


async def _send_scheduled_briefing(
    channel: str,
    target: Optional[str],
    text: str,
    delivery_format: Optional[str] = None,
    protect_pdf: bool = False,
):
    """Deliver one briefing through the configured IM channel.

    Args:
        channel: Channel id as configured in the channel runtime.
        target: Explicit destination within that channel; missing targets fail.
        text: The briefing to deliver.
        delivery_format: Optional presentation hint for channels that support it.
        protect_pdf: Whether the generated PDF must be password protected.

    Raises:
        RuntimeError: If the channel runtime is unavailable or has no such
            channel, so the outbox records a retryable failure rather than
            reporting a delivery that never happened.
    """
    from src.channels.bus.events import OutboundMessage

    host = _api_host()
    manager = getattr(host, "_channel_manager", None) if host else None
    if manager is None:
        raise RuntimeError("channel runtime is not running")
    adapter = manager.get_channel(channel)
    if adapter is None:
        raise RuntimeError(f"channel {channel!r} is not configured")
    if not target:
        raise RuntimeError(f"channel {channel!r} has no delivery target configured")
    metadata = {"force_send": True}
    if delivery_format:
        metadata["delivery_format"] = delivery_format
    if protect_pdf:
        metadata["protect_pdf"] = True
    return await adapter.send_with_receipt(
        OutboundMessage(channel=channel, chat_id=target, content=text, metadata=metadata)
    )


def _research_tokens(session_id: str) -> int | None:
    host = _api_host()
    service = host._get_session_service()
    # Each firing creates a fresh session. Later interactive follow-ups do
    # not count against that firing.
    for event in service.runtime(session_id).thread.read():
        if event.type == "turn_end":
            usage = event.get("usage") or {}
            count = usage.get("totals", usage).get("total_tokens")
            return count if type(count) is int and count > 0 else None
    return None


def _get_scheduled_research_executor():
    """Return the singleton scheduled research executor."""
    global _scheduled_research_executor
    if _scheduled_research_executor is None:
        from src.scheduled_research.executor import ScheduledResearchExecutor
        from src.scheduled_research.internal_dispatch import resolve_scheduled_internal_callable

        _scheduled_research_executor = ScheduledResearchExecutor(
            _get_scheduled_research_store(),
            _dispatch_scheduled_research_job,
            enabled=_scheduled_research_scheduler_enabled(),
            briefing_reader=_read_scheduled_briefing,
            usage_reader=_research_tokens,
            internal_dispatcher=resolve_scheduled_internal_callable,
        )
    return _scheduled_research_executor


def _start_scheduled_research_executor() -> None:
    """Register scheduled research at boot; dispatch stays paused until Resume.

    Jobs are registered so the UI shows them; the executor's loop is started
    only by ``POST /scheduled-runs/scheduler/resume``
    (:mod:`src.api.scheduled_startup`). ``ensure_system_jobs`` runs here so it
    precedes any ``start()``.
    """
    from src.api.scheduled_startup import boot_scheduled_research_stack

    if _scheduled_research_scheduler_enabled():
        from src.scheduling.system_jobs import ensure_system_jobs

        ensure_system_jobs(_get_scheduled_research_store())
    boot_scheduled_research_stack(_get_scheduled_research_store)


async def _stop_scheduled_research_on_shutdown() -> None:
    """Stop live drivers, channels and research even if one service fails."""
    from src.api.channels_routes import _stop_channel_runtime
    from src.api.live_routes import _stop_live_runners

    host = _api_host()
    try:
        await getattr(host, "_stop_live_runners", _stop_live_runners)()
    finally:
        try:
            await getattr(host, "_stop_channel_runtime", _stop_channel_runtime)()
        finally:
            await getattr(host, "_stop_scheduled_research_executor", _stop_scheduled_research_executor)()


async def _stop_scheduled_research_executor() -> None:
    """Stop scheduled research execution if it was started."""
    global _scheduled_research_executor
    from src.api.scheduled_startup import shutdown_scheduled_research_stack

    await shutdown_scheduled_research_stack(
        _get_scheduled_research_store, _scheduled_research_executor
    )
    _scheduled_research_executor = None


# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------


class CreateScheduledRunRequest(BaseModel):
    """Request body for POST /scheduled-runs."""

    id: Optional[str] = Field(
        None,
        description=(
            "Unique job ID. Omit for an automatic UUID. Reusing an ID returns 409. Must match the id rule "
            "the delete route enforces: letters, digits, '_' and '-', 1-128 "
            "characters."
        ),
    )
    prompt: str = Field(
        ..., min_length=1, description="Research prompt or backtest description"
    )
    title: Optional[str] = Field(None, description="Human-readable monitor title")
    schedule: str = Field(
        ..., min_length=1, description="Interval-ms or 5-field cron expression"
    )
    next_run_at: Optional[int] = Field(
        None, description="Epoch-ms for next run; defaults to now"
    )
    config: Dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "Optional job parameters. Use job_type "
            "'index_factor_snapshot' or 'index_research' for Nifty index "
            "pipeline jobs (see scheduled_research.index_jobs)."
        ),
    )
    timezone: Optional[str] = Field(
        None,
        description=(
            "IANA timezone key the cron schedule is evaluated in "
            "(e.g. 'Pacific/Auckland'); null = UTC, the pre-existing "
            "semantics. Ignored by interval schedules."
        ),
    )
    delivery_channel: Optional[str] = Field(
        None,
        description=(
            "Channel id a finished briefing is pushed to. Delivery is opt-in "
            "per job: omit this and results stay in the app, which is the "
            "behaviour every existing job keeps."
        ),
    )
    delivery_target: Optional[str] = Field(
        None,
        description="Address within that channel (chat / group / user id).",
    )
    delivery_target_ref: Optional[str] = Field(
        None, description="Opaque operator-configured target ref; preferred over raw target ids"
    )
    delivery_format: Optional[Literal["html", "pdf"]] = Field(
        None, description="Email report presentation: HTML body or PDF attachment"
    )
    protect_pdf: bool = Field(False, description="Password-protect the generated PDF")
    end_at: Optional[int] = Field(
        None, description="Epoch-ms boundary after which no further run is dispatched"
    )
    project_id: Optional[str] = Field(
        None, description="Research project each run works in; its briefing is saved there as a note revision"
    )


class UpdateScheduledRunRequest(BaseModel):
    """Mutable authored fields for an existing scheduled research job.

    Omitted fields are preserved. Explicit null clears nullable fields such as
    timezone, end_at, and delivery. Runtime/history fields are never client
    writable.
    """

    prompt: Optional[str] = Field(
        None, min_length=1, description="Replacement research prompt"
    )
    title: Optional[str] = Field(None, description="Human-readable monitor title")
    schedule: Optional[str] = Field(
        None, min_length=1, description="Replacement interval-ms or 5-field cron"
    )
    config: Optional[Dict[str, Any]] = Field(
        None, description="Replacement session/backtest config"
    )
    timezone: Optional[str] = Field(
        None, description="Replacement IANA timezone; null means UTC"
    )
    delivery_channel: Optional[str] = Field(
        None, description="Replacement delivery channel; null disables delivery"
    )
    delivery_target: Optional[str] = Field(
        None, description="Replacement address within the delivery channel"
    )
    delivery_target_ref: Optional[str] = Field(
        None, description="Replacement opaque configured target ref"
    )
    delivery_format: Optional[Literal["html", "pdf"]] = Field(
        None, description="Email presentation; null restores plain text"
    )
    protect_pdf: Optional[bool] = Field(None, description="Replace the PDF protection choice")
    end_at: Optional[int] = Field(
        None, description="Replacement epoch-ms end boundary; null removes it"
    )
    project_id: Optional[str] = Field(None, description="Replacement research project; null removes it")


class PlaybookResponse(BaseModel):
    """Catalogue record for one research playbook template.

    ``body`` is the raw instruction text with ``{{placeholders}}`` unresolved.
    It is populated only by the single-template endpoint; the list endpoint
    leaves it null so a catalogue response stays small.
    """

    slug: str
    name: str
    description: str
    suggested_schedule: str
    suggested_timezone: Optional[str] = None
    markets: List[str] = Field(default_factory=list)
    data_capabilities: List[str] = Field(default_factory=list)
    variables: Dict[str, str] = Field(default_factory=dict)
    body: Optional[str] = None


class CreateRunFromPlaybookRequest(BaseModel):
    """Request body for POST /scheduled-runs/playbooks/{slug}.

    Every field is optional: posting ``{}`` schedules the template on its own
    suggested cadence with its declared variable defaults.
    """

    id: Optional[str] = Field(
        None, description="Unique job ID. Omit for a generated ID prefixed by the slug. Reusing an ID returns 409."
    )
    schedule: Optional[str] = Field(
        None,
        min_length=1,
        description=(
            "Schedule override (interval-ms or 5-field cron); defaults to the "
            "template's suggested_schedule"
        ),
    )
    timezone: Optional[str] = Field(
        None,
        description=(
            "IANA timezone override. Omit the field to keep the template's "
            "suggested_timezone; send null explicitly to force UTC."
        ),
    )
    variables: Dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Overrides for the template's declared variables. An undeclared "
            "name is rejected rather than silently ignored."
        ),
    )
    config: Dict[str, Any] = Field(
        default_factory=dict, description="Session config forwarded to the agent run"
    )
    next_run_at: Optional[int] = Field(
        None, description="Explicit first-fire epoch-ms, bypassing the default rule"
    )
    title: Optional[str] = None
    end_at: Optional[int] = None
    delivery_target_ref: Optional[str] = None
    delivery_format: Optional[Literal["html", "pdf"]] = None
    protect_pdf: bool = False
    project_id: Optional[str] = None


class ScheduledRunResponse(BaseModel):
    """API response for a single scheduled job."""

    revision: str
    paused: bool = False
    execution_result: Optional[str] = None
    run_history: list[dict[str, Any]] = Field(default_factory=list)

    id: str
    prompt: str
    title: str = ""
    source_type: str = "prompt"
    playbook_slug: Optional[str] = None
    end_at: Optional[int] = None
    schedule: str
    next_run_at: int
    status: str
    created_at: int
    paused: bool = False
    auto_paused_reason: Optional[str] = None
    last_run_at: Optional[int] = None
    consecutive_failures: int = 0
    last_error: Optional[str] = None
    failure_kind: Optional[str] = None
    config: Dict[str, Any] = Field(default_factory=dict)
    timezone: Optional[str] = None
    delivery_channel: Optional[str] = None
    delivery_target: Optional[str] = None
    delivery_target_ref: Optional[str] = None
    delivery_target_label: Optional[str] = None
    delivery_format: Optional[str] = None
    protect_pdf: bool = False
    delivery_status: str = "none"
    delivery_error: Optional[str] = None
    delivery_updated_at: Optional[int] = None
    delivery_attempts: int = 0
    delivery_provider_message_id: Optional[str] = None
    last_verdict: Optional[Dict[str, Any]] = None
    last_stage_log: Optional[List[Dict[str, Any]]] = None
    # the handler's compact result (status, error, `insufficient_data`...): how a `degraded` run shows
    # up in /scheduled-runs and D32's check, not only in the index-prediction job list
    last_result_summary: Optional[Dict[str, Any]] = None
    section: str = "general"
    dispatch_blocked_reason: Optional[str] = None
    monitor: bool = False
    # Effective dispatch budget (config override, job type, or env default): what a drain waits on.
    dispatch_timeout_ms: Optional[int] = None
    due_jobs_ahead: Optional[int] = None


class ScheduledJobPreviewResponse(BaseModel):
    """Plain-English description + best-effort live preview for one job."""

    description: str
    preview_available: bool
    preview_items: List[Any] = Field(default_factory=list)
    preview_note: Optional[str] = None
    preview_error: Optional[str] = None
    project_id: Optional[str] = None
    project_note_id: Optional[str] = None


def _checked_project_target(project_id: Optional[str]) -> Optional[str]:
    """Return a job's project target after checking that it exists.

    Args:
        project_id: Requested ``prj_`` id, or None.

    Returns:
        The id, or None.

    Raises:
        HTTPException: 422 for a malformed or unknown project.
    """
    from src.scheduled_research.models import validate_project_target

    if project_id is None:
        return None
    try:
        validate_project_target(project_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    from src.projects.shared import get_store

    record = get_store().get_project(project_id)
    if record is None:
        raise HTTPException(status_code=422, detail=f"project {project_id} not found")
    return record.project_id


def _job_to_response(job: ScheduledResearchJob) -> "ScheduledRunResponse":
    """Flatten a job for the wire, delivery record included.

    The delivery outbox row is projected into flat ``delivery_*`` fields because
    the list view reads each field directly per row.

    Args:
        job: The stored job.

    Returns:
        The response model for that job.
    """
    from src.notifications.briefings import projection
    from src.scheduled_research.job_tier_policy import is_monitor_job
    from src.scheduled_research.sections import job_section
    from src.scheduled_research.staleness import dispatch_timeout_ms_for

    payload = job.to_dict()
    payload.pop("delivery", None)
    if job.delivery_target_ref:
        # The editor submits the reference. Only legacy manual destinations
        # need to round-trip their raw address.
        payload["delivery_target"] = None
    delivery = projection(job)
    last_verdict = payload.pop("last_verdict", None)
    return ScheduledRunResponse(
        **payload,
        revision=_job_revision(job),
        last_verdict=last_verdict,
        delivery_status=delivery.get("status", "none"),
        delivery_error=delivery.get("error"),
        delivery_updated_at=delivery.get("updated_at"),
        section=job_section(str(job.config.get("job_type") or "")),
        dispatch_blocked_reason=_dispatch_blocked_reason(job),
        monitor=is_monitor_job(str(job.config.get("job_type") or "")),
        dispatch_timeout_ms=dispatch_timeout_ms_for(job),
        delivery_attempts=delivery.get("attempts", 0),
        delivery_provider_message_id=delivery.get("provider_message_id"),
    )


def _count_due_jobs_ahead(job: ScheduledResearchJob, store: "ScheduledResearchJobStore") -> int:
    """Count other due jobs a just-triggered job is queued behind.

    A trigger only sets ``next_run_at = now`` (see ``trigger_job_now``); it
    does not give the job any dispatch priority, so it competes for a slot
    under the same D11 admission ordering (shortest expected runtime first,
    a reserved last slot per type, ageing) as every other due job — see
    .claude/backlog/items/2026-09-16-trigger-docstring-promises-immediate-dispatch.md.
    This does not reproduce that ordering (it would need live executor
    state this route doesn't have); it reports the same plain "how many
    other jobs are due right now" count used to catch the bug live, so an
    operator immediately sees whether a 200 means "about to run" or "behind
    a backlog" instead of assuming the docstring's old "immediately" claim.
    """
    from src.scheduled_research.executor import is_due

    now_ms = int(time.time() * 1000)
    return sum(
        1
        for other in store.load().values()
        if other.id != job.id and is_due(other, now_ms)
    )


def _dispatch_blocked_reason(job: ScheduledResearchJob) -> Optional[str]:
    """Surface why a due, unpaused job will never actually dispatch on this
    process — a release-exclusive data-collection job type on a non-release
    tier is otherwise indistinguishable from a healthy pending job (see
    .claude/backlog/items/2026-09-02-collection-job-dispatch-blocked-no-diagnostic-signal.md).
    Returns None when nothing is blocking it (including "not due yet" — this
    is about dispatch eligibility, not scheduling)."""
    from src.scheduled_research.executor import is_due
    from src.scheduled_research.job_tier_policy import (
        collection_job_dispatch_enabled,
        current_stack_profile,
        defer_reason,
        is_collection_job,
    )

    now_ms = int(time.time() * 1000)
    if not is_due(job, now_ms):
        return None
    job_type = str((job.config or {}).get("job_type") or "")
    if not is_collection_job(job_type):
        return None
    stack_profile = current_stack_profile()
    if collection_job_dispatch_enabled(stack_profile):
        # Dispatchable here, but a heavy job is held while the host is starved (HEAVY_JOB_TYPES).
        return defer_reason(job_type)
    return (
        f"data-collection job type {job_type!r} cannot dispatch on this tier "
        f"(STACK_PROFILE={stack_profile!r}); it will only fire on the release tier"
    )


def _check_revision(job, revision):
    # Legacy API callers may omit the precondition. Web always sends it.
    if revision is not None and revision != _job_revision(job):
        raise HTTPException(status_code=409, detail="Task changed. Refresh and review it before retrying.")


def _configure_created_job(job, request):
    from src.scheduled_research.service import _configure_job

    ref = request.delivery_target_ref
    direct = None
    if not ref and isinstance(request, CreateScheduledRunRequest):
        direct = (request.delivery_channel, request.delivery_target)
    _configure_job(job, request.end_at, {
        "mode": "configured" if ref else "in_app", "target_ref": ref,
        "format": request.delivery_format, "protect_pdf": request.protect_pdf,
    }, direct=direct, password_check=_email_pdf_password_configured)
    job.project_id = _checked_project_target(request.project_id)


def _email_pdf_password_configured() -> bool:
    """Read only whether the private Email PDF password is configured."""
    from src.scheduled_research.service import email_pdf_password_configured

    return email_pdf_password_configured()


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------

AuthDep = Callable[..., Awaitable[Any] | Any]


_RUN_LOG_POLL_SECONDS = 0.5
_RUN_LOG_HEARTBEAT_SECONDS = 15.0


def _run_log_sse_frame(event: str, data: Dict[str, Any]) -> str:
    import json

    payload = json.dumps(data, ensure_ascii=False, default=str)
    return f"event: {event}\ndata: {payload}\n\n"


async def _scheduled_run_log_stream(job_id: str, request: Request):
    """Replay the job's buffered logs, then poll until it leaves RUNNING.

    Mirrors ``_index_prediction_run_event_stream``'s replay-then-poll shape
    (trade_routes.py), backed by the bounded in-memory
    ``run_log_buffer`` instead of a persisted job-record field.
    """
    import time as time_mod

    from src.scheduled_research.models import JobStatus
    from src.scheduled_research.run_log_buffer import get_logs_since

    store = _get_scheduled_research_store()
    last_seq = 0
    last_emit = time_mod.monotonic()
    while True:
        if await request.is_disconnected():
            return

        # store.get re-reads and parses the whole job-store file; keep it off the loop
        # thread so a slow read can't freeze every request (fork 19f04199's pattern).
        job = await asyncio.to_thread(store.get, job_id)
        if job is None:
            yield _run_log_sse_frame("error", {"message": "job not found"})
            return

        for entry in get_logs_since(job_id, last_seq):
            yield _run_log_sse_frame("log", entry)
            last_seq = entry["seq"]
            last_emit = time_mod.monotonic()

        if job.status != JobStatus.RUNNING:
            yield _run_log_sse_frame("status", {"status": job.status.value})
            return

        if time_mod.monotonic() - last_emit >= _RUN_LOG_HEARTBEAT_SECONDS:
            yield ": keepalive\n\n"
            last_emit = time_mod.monotonic()

        await asyncio.sleep(_RUN_LOG_POLL_SECONDS)


def register_scheduled_routes(
    app: FastAPI,
    require_auth: AuthDep | None = None,
    require_event_stream_auth: AuthDep | None = None,
) -> None:
    """Mount the scheduled routes onto ``app``.

    Resolves ``require_auth``/``require_event_stream_auth`` from the host
    ``api_server`` module via ``sys.modules`` when not passed explicitly.
    """
    host = _api_host()

    if host is None:
        raise RuntimeError(
            "register_scheduled_routes: api_server module not in sys.modules; "
            "ensure api_server is imported before calling this function"
        )

    if require_auth is None:
        require_auth = host.require_auth
    if require_event_stream_auth is None:
        require_event_stream_auth = host.require_event_stream_auth

    from src.api.automation_routes import register_automation_routes

    register_automation_routes(app, require_auth, _get_scheduled_research_store, _job_to_response)
    # --- Routes ---

    @app.get(
        "/scheduled-runs/scheduler/status",
        dependencies=[Depends(require_auth)],
    )
    async def scheduler_status() -> Dict[str, Any]:
        """Report whether the global scheduled-research executor is dispatching jobs.

        ``enabled`` reflects the static env-var gate (VIBE_TRADING_ENABLE_SCHEDULER);
        ``running`` reflects whether the dispatch loop task exists and hasn't finished.
        Every process boot starts with running=False regardless of prior session state —
        only POST /scheduled-runs/scheduler/resume starts it, by design.

        **``running`` is not a liveness signal and must not be read as one.** A tick parked
        inside ``asyncio.gather`` on one long job keeps ``running: true`` while every other
        job starves; a 2026-09-07 live pass saw exactly that for 32 minutes with zero
        dispatches. The remaining fields are the evidence of actual progress —
        ``max_overdue_seconds`` is the one that catches a stall regardless of its cause,
        and ``in_flight`` names what the tick is currently blocked on.

        The nested ``operational`` object reports the same fields for the operational
        tier's own loop (``autonomous_agent_*``, ``recording_wake``,
        ``options_position_monitor``) — split onto its own tick so a long collection-job
        dispatch on the main loop can never hold an agent's watch/news/strategy-review
        cadence hostage. See
        .claude/backlog/items/2026-09-07-scheduler-tick-head-of-line-stall.md.
        """
        executor = _get_scheduled_research_executor()
        # liveness() reads the whole job store; off the loop (check_dev_ports + UI poll this).
        liveness = await asyncio.to_thread(executor.liveness)
        from src.scheduled_research.autonomous_hygiene import hygiene_status

        return {
            "enabled": _scheduled_research_scheduler_enabled(),
            **liveness,
            "autonomous_hygiene": hygiene_status(),
        }

    @app.get(
        "/scheduled-runs/scheduler/manual-work",
        dependencies=[Depends(require_auth)],
    )
    async def scheduler_manual_work() -> List[Dict[str, Any]]:
        """Browser-started work that is not a scheduled job (the track-scoreboard recompute), in the running
        list's shape. The release drain waits on it as well as on the scheduled jobs."""
        from src.trade import scoreboard_refresh

        return scoreboard_refresh.running_manual_jobs()

    @app.post(
        "/scheduled-runs/scheduler/resume",
        dependencies=[Depends(require_auth)],
    )
    async def resume_scheduler() -> Dict[str, Any]:
        """Start dispatching due global scheduled-research jobs."""
        if not _scheduled_research_scheduler_enabled():
            raise HTTPException(
                status_code=400,
                detail="scheduler disabled via VIBE_TRADING_ENABLE_SCHEDULER",
            )
        executor = _get_scheduled_research_executor()
        executor.start()
        return {"status": "ok", "running": executor.is_running}

    @app.post(
        "/scheduled-runs/scheduler/quiesce",
        dependencies=[Depends(require_auth)],
    )
    async def quiesce_scheduler() -> Dict[str, Any]:
        """Admit no new job; running jobs keep executing to their own result (release drain).

        Lifted by POST /scheduled-runs/scheduler/resume. Pause cancels running jobs after a bounded
        grace, so a release drains under quiesce first and pauses only once nothing is running.
        """
        executor = _get_scheduled_research_executor()
        executor.quiesce_dispatch()
        return {"status": "ok", "dispatch_quiesced": True}

    @app.post(
        "/scheduled-runs/scheduler/pause",
        dependencies=[Depends(require_auth)],
    )
    async def pause_scheduler() -> Dict[str, Any]:
        """Stop dispatching global scheduled-research jobs; due jobs stay pending until resumed."""
        executor = _get_scheduled_research_executor()
        await executor.stop()
        return {"status": "ok", "running": executor.is_running}

    @app.post(
        "/scheduled-runs",
        response_model=ScheduledRunResponse,
        status_code=status.HTTP_201_CREATED,
        dependencies=[Depends(require_auth)],
    )
    async def create_scheduled_run(
        request: CreateScheduledRunRequest,
    ) -> ScheduledRunResponse:
        """Create a scheduled research job. An existing ID returns 409.

        The job is persisted immediately. No execution is triggered.
        """
        from src.api.scheduled_guards import ensure_authorable_job_id
        from src.scheduled_research.service import _prompt_job

        ensure_authorable_job_id(request.id)
        if contains_pdf_password(request.config):
            raise HTTPException(status_code=422, detail="config must not include pdf_password")
        try:
            job = _prompt_job(
                request.id or str(uuid.uuid4()), request.title or "", request.prompt,
                request.schedule, request.timezone, int(time.time() * 1000),
                next_run_at=request.next_run_at, config=request.config,
            )
            _configure_created_job(job, request)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        await asyncio.to_thread(_create_job, job)
        return _job_to_response(job)

    @app.get(
        "/scheduled-runs",
        response_model=List[ScheduledRunResponse],
        dependencies=[Depends(require_auth)],
    )
    async def list_scheduled_runs(
        status_filter: Optional[str] = Query(None, alias="status"),
        limit: int = Query(200, ge=1, le=200),
    ) -> List[ScheduledRunResponse]:
        """List scheduled research jobs, optionally filtered by status."""
        jobs = await asyncio.to_thread(
            _get_scheduled_research_store().list_jobs, status=status_filter, limit=limit
        )
        return [_job_to_response(j) for j in jobs]

    @app.get(
        "/scheduled-runs/status",
        dependencies=[Depends(require_auth)],
    )
    async def get_scheduled_research_status() -> Dict[str, Any]:
        from src.channels.targets import list_delivery_targets
        from src.scheduled_research.service import scheduler_status

        payload = scheduler_status()
        payload["delivery_targets"] = [
            target.public_dict() for target in list_delivery_targets()
        ]
        return payload

    @app.post(
        "/scheduled-runs/proposals/{proposal_id}/commit",
        dependencies=[Depends(require_auth)],
    )
    async def commit_scheduled_research_proposal(proposal_id: str) -> Dict[str, Any]:
        from src.scheduled_research.proposals import ProposalError, commit_proposal

        try:
            return await asyncio.to_thread(commit_proposal, proposal_id)
        except ProposalError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @app.post(
        "/scheduled-runs/proposals/{proposal_id}/discard",
        dependencies=[Depends(require_auth)],
    )
    async def discard_scheduled_research_proposal(proposal_id: str) -> Dict[str, Any]:
        from src.scheduled_research.proposals import ProposalError, discard_proposal

        try:
            return await asyncio.to_thread(discard_proposal, proposal_id)
        except ProposalError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc


    @app.patch(
        "/scheduled-runs/{job_id}",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def update_scheduled_run(
        job_id: str,
        request: UpdateScheduledRunRequest,
        revision: str | None = None,
    ) -> ScheduledRunResponse:
        """Update future configuration without deleting the job or its history."""
        from src.api.scheduled_guards import guard_system_job_mutation
        from src.scheduling.triggers import next_due, validate_schedule_timezone
        from src.scheduled_research.models import (
            DeliveryRecord,
            JobStatus,
            is_interval_schedule,
        )

        _validate_job_id_path_param(job_id)
        store = _get_scheduled_research_store()
        job = await asyncio.to_thread(store.get, job_id)
        if job is None:
            raise HTTPException(
                status_code=404, detail=f"scheduled run {job_id} not found"
            )
        guard_system_job_mutation(job.id, job.source_type)
        _check_revision(job, revision)
        if job.status == JobStatus.RUNNING or active_briefing(job):
            raise HTTPException(
                status_code=409,
                detail="a running scheduled run or active delivery cannot be edited; retry after it finishes",
            )

        fields = request.model_fields_set
        if not fields:
            return _job_to_response(job)

        prompt = job.prompt
        if "prompt" in fields:
            if request.prompt is None or not request.prompt.strip():
                raise HTTPException(status_code=422, detail="prompt must not be blank")
            prompt = request.prompt

        title = job.title
        if "title" in fields:
            title = request.title or ""

        schedule = job.schedule
        if "schedule" in fields:
            if request.schedule is None:
                raise HTTPException(status_code=422, detail="schedule must not be null")
            schedule = request.schedule

        timezone = job.timezone if "timezone" not in fields else request.timezone
        config = job.config if "config" not in fields else (request.config or {})
        if contains_pdf_password(config):
            raise HTTPException(status_code=422, detail="config must not include pdf_password")
        end_at = job.end_at if "end_at" not in fields else request.end_at

        try:
            validate_schedule_timezone(schedule, timezone)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        now_ms = int(time.time() * 1000)
        if "end_at" in fields and end_at is not None and end_at <= now_ms:
            raise HTTPException(status_code=422, detail="end_at must be in the future")

        # Interval schedules are timezone-agnostic. A timezone-only edit must
        # not move their next fire time; only cron schedules use timezone as
        # part of their execution cadence.
        schedule_changed = schedule != job.schedule or (
            not is_interval_schedule(schedule) and timezone != job.timezone
        )
        next_run_at = job.next_run_at
        if schedule_changed:
            if is_interval_schedule(schedule):
                next_run_at = now_ms
            else:
                try:
                    next_run_at = next_due(schedule, now_ms, timezone)
                except ValueError as exc:
                    raise HTTPException(status_code=422, detail=str(exc)) from exc
        if end_at is not None and next_run_at > end_at:
            raise HTTPException(
                status_code=422, detail="the next scheduled run occurs after end_at"
            )

        # Rendering options do not authorize changing a saved destination.
        delivery_requested = bool({"delivery_channel", "delivery_target", "delivery_target_ref"} & fields)
        delivery_channel = job.delivery_channel
        delivery_target = job.delivery_target
        delivery_target_ref = job.delivery_target_ref
        delivery_target_label = job.delivery_target_label

        if delivery_requested:
            if request.delivery_target_ref:
                from src.channels.targets import resolve_delivery_target

                try:
                    resolved = resolve_delivery_target(request.delivery_target_ref)
                except ValueError as exc:
                    raise HTTPException(status_code=422, detail=str(exc)) from exc
                # The editor echoes the saved ref even for a prompt-only edit.
                # A changed address behind that ref needs a new selection.
                if resolved.ref == job.delivery_target_ref and (
                    resolved.channel != job.delivery_channel or resolved.target != job.delivery_target
                ):
                    raise HTTPException(
                        status_code=409,
                        detail=(
                            "The saved destination has changed. Choose a different destination "
                            "or save with delivery disabled before selecting this one again."
                        ),
                    )
                delivery_channel = resolved.channel
                delivery_target = resolved.target
                delivery_target_ref = resolved.ref
                delivery_target_label = resolved.label
            else:
                if "delivery_channel" in fields:
                    new_channel = (request.delivery_channel or "").strip()
                    if (
                        new_channel != (job.delivery_channel or "")
                        and "delivery_target" not in fields
                    ):
                        delivery_target = None
                    delivery_channel = new_channel or None
                if "delivery_target" in fields:
                    new_target = (request.delivery_target or "").strip()
                    delivery_target = new_target or None
                # Never convert a hidden address to a raw target by omission.
                if delivery_channel is None or "delivery_target" in fields:
                    delivery_target_ref = None
                    delivery_target_label = None
                elif "delivery_target_ref" in fields and job.delivery_target_ref:
                    raise HTTPException(status_code=422, detail="Supply a replacement target or disable delivery")
                if delivery_channel is None:
                    delivery_target = None
                elif delivery_target is None:
                    raise HTTPException(
                        status_code=422,
                        detail="delivery_target is required when delivery_channel is set",
                    )

        delivery_format = job.delivery_format
        protect_pdf = job.protect_pdf
        if "delivery_format" in fields:
            delivery_format = request.delivery_format
        if "protect_pdf" in fields:
            protect_pdf = request.protect_pdf is True
        if delivery_channel != "email" and "delivery_format" not in fields:
            delivery_format = None
        if delivery_format is not None and delivery_channel != "email":
            raise HTTPException(
                status_code=422, detail="delivery_format is supported only for email delivery"
            )
        if delivery_channel != "email":
            protect_pdf = False
        if protect_pdf and delivery_format != "pdf":
            raise HTTPException(status_code=422, detail="protect_pdf requires PDF email delivery")
        if protect_pdf and delivery_channel != "email":
            raise HTTPException(status_code=422, detail="protect_pdf requires Email delivery")
        if protect_pdf and not _email_pdf_password_configured():
            raise HTTPException(
                status_code=422,
                detail="PDF protection requested but no PDF password is configured",
            )

        delivery_changed = delivery_format != job.delivery_format or protect_pdf != job.protect_pdf or delivery_requested and (
            delivery_channel != job.delivery_channel
            or delivery_target != job.delivery_target
            or delivery_target_ref != job.delivery_target_ref
            or delivery_target_label != job.delivery_target_label
        )

        job.prompt = prompt
        job.title = title
        job.schedule = schedule
        job.config = config
        job.timezone = timezone
        job.end_at = end_at
        job.next_run_at = next_run_at
        if "project_id" in fields and request.project_id != job.project_id:
            job.project_id = _checked_project_target(request.project_id)
            job.project_note_id = None
            # A queued briefing belongs to the old attachment. Changing back
            # before it completes must not re-enable writing that old result.
            job.delivery.project_id = None
            if job.run_history and job.run_history[0].get("project_filing") == "pending":
                entry = job.run_history[0]
                entry["project_filing"] = "cancelled"
                entry.pop("filing_retry_at", None)
        if delivery_changed:
            job.delivery_revision += 1
            job.delivery_format = delivery_format
            job.protect_pdf = protect_pdf
            job.delivery_channel = delivery_channel
            job.delivery_target = delivery_target
            job.delivery_target_ref = delivery_target_ref
            job.delivery_target_label = delivery_target_label
            # The previous outbox receipt describes the old destination. Clear
            # it rather than presenting that receipt as if it belonged to the
            # newly-authored delivery configuration.
            job.delivery = DeliveryRecord(
                session_id=job.delivery.session_id, project_id=job.delivery.project_id,
                briefing_sha256=job.delivery.briefing_sha256,
            )

        if not await asyncio.to_thread(store.update_current, job):
            raise HTTPException(status_code=409, detail="Scheduled run changed. Refresh and retry the edit.")
        return _job_to_response(job)

    @app.delete(
        "/scheduled-runs/{job_id}",
        status_code=status.HTTP_204_NO_CONTENT,
        dependencies=[Depends(require_auth)],
    )
    async def delete_scheduled_run(job_id: str, revision: str | None = None) -> Response:
        """Cancel (delete) a scheduled research job by id."""
        from src.api.scheduled_guards import guard_system_job_deletion

        _validate_job_id_path_param(job_id)
        guard_system_job_deletion(job_id)
        store = _get_scheduled_research_store()
        job = await asyncio.to_thread(store.get, job_id)
        if job is not None:
            _check_revision(job, revision)
            if not await asyncio.to_thread(store.delete, job_id, expected=job):
                raise HTTPException(status_code=409, detail="Task changed. Refresh and review it before retrying.")
        else:
            raise HTTPException(
                status_code=404, detail=f"scheduled run {job_id} not found"
            )
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    def _set_job_paused(job_id: str, paused: bool) -> ScheduledRunResponse:
        from src.scheduled_research.pause_control import set_job_enabled

        _validate_job_id_path_param(job_id)
        store = _get_scheduled_research_store()
        job = set_job_enabled(job_id, not paused, store=store)
        if job is None:
            raise HTTPException(
                status_code=404, detail=f"scheduled run {job_id} not found"
            )
        return _job_to_response(job)

    @app.post(
        "/scheduled-runs/{job_id}/pause",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def pause_scheduled_run(job_id: str) -> ScheduledRunResponse:
        """Pause a single scheduled job without changing its schedule or config.

        The job is skipped by the executor's due-check until resumed; its
        ``next_run_at`` is left untouched. Goes through the single shared
        ``set_job_enabled`` mutation path so this can never diverge from the
        prediction-jobs panel's pause/resume.
        """
        return await asyncio.to_thread(_set_job_paused, job_id, True)

    @app.post(
        "/scheduled-runs/{job_id}/resume",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def resume_scheduled_run(job_id: str) -> ScheduledRunResponse:
        """Resume a single paused scheduled job on its existing cadence."""
        return await asyncio.to_thread(_set_job_paused, job_id, False)

    @app.post(
        "/scheduled-runs/{job_id}/cancel",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def cancel_scheduled_run(job_id: str) -> ScheduledRunResponse:
        """Cancel the job's currently running execution.

        Distinct from pausing: this only affects the in-flight run (sets
        ``status = CANCELLED``) and leaves ``paused`` untouched, so the
        job's future schedule is unaffected. Best-effort/cooperative — it
        sets a ``_cancel_requested`` scratch flag in ``config`` that a
        dispatch coroutine may poll between stages, the same scratch-channel
        pattern already used for ``_last_result_summary``; it does not
        preemptively interrupt a dispatch already in flight.
        """
        from src.scheduled_research.pause_control import (
            JobNotRunningError,
            cancel_running_job,
        )

        _validate_job_id_path_param(job_id)
        store = _get_scheduled_research_store()
        try:
            job = await asyncio.to_thread(cancel_running_job, job_id, store=store)
        except JobNotRunningError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(
                status_code=404, detail=f"scheduled run {job_id} not found"
            )
        return _job_to_response(job)

    @app.post(
        "/scheduled-runs/{job_id}/trigger",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def trigger_scheduled_run(job_id: str) -> ScheduledRunResponse:
        """Make this job due now; it does NOT fire it immediately.

        This only sets ``next_run_at = now`` and wakes the executor so its
        next tick considers the job — it grants no dispatch priority. The
        executor still runs every due job through D11 admission (shortest
        expected runtime first, a reserved last slot per type, ageing), so a
        triggered job competes on equal footing with the rest of the overdue
        backlog and can sit ``pending`` for a long time behind it (observed
        live: 15+ minutes behind 38 other due jobs — see
        .claude/backlog/items/2026-09-16-trigger-docstring-promises-immediate-dispatch.md).
        The response's ``due_jobs_ahead`` says how many other jobs were due
        at the same moment, so a poller can tell "about to run" from "queued
        behind a backlog" instead of assuming immediacy.

        Errors 409 if the job is paused (resume it first), already running,
        or is a release-exclusive data-collection job type triggered outside
        the release tier (see job_tier_policy.py — a 200 here would silently
        never actually dispatch). Goes through the shared ``trigger_job_now``
        mutation path, same pattern as pause/resume/cancel above.
        """
        from src.scheduled_research.pause_control import (
            JobAlreadyRunningError,
            JobCollectionDispatchBlockedError,
            JobPausedError,
            trigger_job_now,
        )

        _validate_job_id_path_param(job_id)
        store = _get_scheduled_research_store()
        try:
            job = await asyncio.to_thread(trigger_job_now, job_id, store=store)
        except (JobPausedError, JobAlreadyRunningError, JobCollectionDispatchBlockedError) as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if job is None:
            raise HTTPException(
                status_code=404, detail=f"scheduled run {job_id} not found"
            )
        executor = _get_scheduled_research_executor()
        wake = getattr(executor, "wake", None)
        if callable(wake):
            wake()
        due_jobs_ahead = await asyncio.to_thread(_count_due_jobs_ahead, job, store)
        return _job_to_response(job).model_copy(update={"due_jobs_ahead": due_jobs_ahead})

    @app.get(
        "/scheduled-runs/{job_id}/preview",
        response_model=ScheduledJobPreviewResponse,
        dependencies=[Depends(require_auth)],
    )
    async def get_scheduled_run_preview(job_id: str) -> ScheduledJobPreviewResponse:
        """Plain-English description + best-effort live preview for one job.

        Read-only: never calls the job's real ``run_*_job`` function. A
        preview that can't be cheaply computed for this job type still
        200s with ``preview_available=False`` rather than 404/500ing, and a
        preview callable that raises degrades the same way with
        ``preview_error`` set instead of failing the whole panel.
        """
        from src.scheduled_research.job_details import job_type_detail

        _validate_job_id_path_param(job_id)
        job = await asyncio.to_thread(_get_scheduled_research_store().get, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"scheduled run {job_id} not found")

        job_type = str(job.config.get("job_type") or "")
        detail = job_type_detail(job_type)
        if detail.preview is None:
            return ScheduledJobPreviewResponse(description=detail.description, preview_available=False)
        try:
            result = await asyncio.to_thread(detail.preview, job.config)
            return ScheduledJobPreviewResponse(
                description=detail.description,
                preview_available=True,
                preview_items=result.get("items", []),
                preview_note=result.get("note"),
            )
        except Exception as exc:  # noqa: BLE001 - degrade gracefully, never 500 the panel
            logger.exception("scheduled run preview failed for job_type=%s", job_type)
            return ScheduledJobPreviewResponse(
                description=detail.description,
                preview_available=False,
                preview_error=redacted_error_detail(exc),
            )

    @app.get(
        "/scheduled-runs/{job_id}/stream",
        dependencies=[Depends(require_event_stream_auth)],
    )
    async def stream_scheduled_run_logs(job_id: str, request: Request) -> StreamingResponse:
        """SSE: live-log-tail for one job's in-flight run.

        Emits ``log`` events for buffered output, then a terminal ``status``
        event once the job leaves RUNNING (including "was never running" for
        a row expanded before/after its run). Ticket-authed like the other
        SSE endpoints — an ``EventSource`` can't send an Authorization header.
        """
        _validate_job_id_path_param(job_id)
        if await asyncio.to_thread(_get_scheduled_research_store().get, job_id) is None:
            raise HTTPException(status_code=404, detail=f"scheduled run {job_id} not found")
        return StreamingResponse(
            _scheduled_run_log_stream(job_id, request),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    # --- Playbook templates ---
    #
    # Mounted under /scheduled-runs because a template is only useful as the
    # source of a scheduled run. ``{job_id}`` never matches across a "/", so
    # these paths cannot collide with the CRUD routes above. Every one carries
    # the same ``require_auth`` dependency: there is deliberately no unguarded
    # way to enumerate the catalogue or create a job from it.

    @app.get(
        "/scheduled-runs/playbooks",
        response_model=List[PlaybookResponse],
        dependencies=[Depends(require_auth)],
    )
    async def list_research_playbooks() -> List[PlaybookResponse]:
        """List the available research playbook templates, without bodies."""
        from src.scheduled_research.playbooks import PlaybookError, list_playbooks

        try:
            playbooks = list_playbooks()
        except (PlaybookError, OSError) as exc:
            # A malformed file is surfaced, not skipped: a user template the
            # loader refuses must be visible as a broken template rather than
            # vanish from the catalogue.
            raise HTTPException(
                status_code=500,
                detail=f"playbook catalogue is unreadable: {redacted_error_detail(exc)}",
            ) from exc
        return [PlaybookResponse(**pb.to_dict()) for pb in playbooks]

    @app.get(
        "/scheduled-runs/playbooks/{slug}",
        response_model=PlaybookResponse,
        dependencies=[Depends(require_auth)],
    )
    async def get_research_playbook(slug: str) -> PlaybookResponse:
        """Read one research playbook template, including its instruction body."""
        from src.scheduled_research.playbooks import (
            PlaybookError,
            PlaybookNotFoundError,
            get_playbook,
        )

        _host_validate_path_param(slug, "slug")
        try:
            playbook = get_playbook(slug)
        except PlaybookNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except (PlaybookError, OSError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return PlaybookResponse(**playbook.to_dict(include_body=True))

    @app.post(
        "/scheduled-runs/playbooks/{slug}",
        response_model=ScheduledRunResponse,
        status_code=status.HTTP_201_CREATED,
        dependencies=[Depends(require_auth)],
    )
    async def create_scheduled_run_from_playbook(
        slug: str,
        request: CreateRunFromPlaybookRequest,
    ) -> ScheduledRunResponse:
        """Create a scheduled research job from a template.

        The template body becomes ``job.prompt`` verbatim — the natural-language
        data requirements are never rewritten into tool calls here; routing
        stays the agent's job at run time.

        Schedule and timezone are validated by ``ResearchPlaybook.to_job``,
        which shares cadence and timezone checks with ``POST /scheduled-runs``.
        """
        from src.scheduled_research.playbooks import (
            PlaybookError,
            PlaybookNotFoundError,
            get_playbook,
        )

        _host_validate_path_param(slug, "slug")
        if request.id is not None:
            _host_validate_path_param(request.id, "id")

        try:
            playbook = get_playbook(slug)
        except PlaybookNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except (PlaybookError, OSError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        kwargs: Dict[str, Any] = {}
        # An omitted timezone keeps the template's suggestion; an explicit null
        # means UTC. Pydantic collapses both to ``None``, so the distinction has
        # to come from the fields the caller actually sent.
        if "timezone" in request.model_fields_set:
            kwargs["timezone"] = request.timezone

        try:
            job = playbook.to_job(
                job_id=request.id,
                schedule=request.schedule,
                variables=request.variables,
                config=request.config,
                next_run_at=request.next_run_at,
                **kwargs,
            )
            _configure_created_job(job, request)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        job.title = request.title or playbook.name
        await asyncio.to_thread(_create_job, job)
        return _job_to_response(job)

    # Registered after the static /playbooks routes so "playbooks" is never
    # consumed as a dynamic job id by Starlette's first-match routing.
    @app.get(
        "/scheduled-runs/{job_id}",
        response_model=ScheduledRunResponse,
        dependencies=[Depends(require_auth)],
    )
    async def get_scheduled_run(job_id: str) -> ScheduledRunResponse:
        _validate_job_id_path_param(job_id)
        job = await asyncio.to_thread(_get_scheduled_research_store().get, job_id)
        if job is None:
            raise HTTPException(status_code=404, detail=f"scheduled run {job_id} not found")
        return _job_to_response(job)
