"""HTTP routes for autonomous trading agents."""

from __future__ import annotations

import logging
import sys
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from src.api.security import require_local_or_auth
from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

logger = logging.getLogger(__name__)

# Router-wide: reads expose the account too (D942).
autonomous_router = APIRouter(
    prefix="/autonomous-agents", tags=["autonomous-agents"], dependencies=[Depends(require_local_or_auth)]
)

if trade_repo_root() is not None:  # standalone vibetrading has no Trade stack; a broken one raises
    ensure_trade_stack_path()


def register_record_errors(app: FastAPI) -> None:
    """A corrupt agent or proposal file answers 503 naming the file, on every route that reads the store."""
    if trade_repo_root() is None:
        return
    from trade_integrations.autonomous_agents.store import RecordUnreadable

    @app.exception_handler(RecordUnreadable)
    async def record_unreadable(_request: Request, exc: RecordUnreadable) -> JSONResponse:
        logger.error("%s", exc)
        return JSONResponse(status_code=503, content={"detail": str(exc)})


def _session_service():
    host = sys.modules.get("api_server") or sys.modules.get("agent.api_server")
    if host is None:
        return None
    return host._get_session_service()


class CommitAutonomousAgentRequest(BaseModel):
    proposal_id: str = Field(..., min_length=1)
    consent_ack: bool = False
    session_id: Optional[str] = None


class DraftAgentResponse(BaseModel):
    agent_id: str
    session_id: str
    agent: Dict[str, Any]


@autonomous_router.get("")
def list_autonomous_agents() -> Dict[str, Any]:
    """Read-only. Bootstrap resume, recovery and infra heal run in the periodic hygiene loop
    (``src.scheduled_research.autonomous_hygiene``), not on this 15 s UI poll."""
    from trade_integrations.autonomous_agents.agent_status import load_openalgo_authority
    from trade_integrations.autonomous_agents.runtime_status import build_stack_health, enrich_agent
    from trade_integrations.autonomous_agents.store import list_agents

    shared_authority = load_openalgo_authority(agent=None)
    agents = [enrich_agent(a, authority=shared_authority) for a in list_agents()]
    return {"agents": agents, "stack_health": build_stack_health(authority=shared_authority)}


@autonomous_router.get("/stack-health")
def autonomous_stack_health() -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.runtime_status import build_stack_health

    return build_stack_health()


@autonomous_router.post("/clear-all")
def clear_all_agents_route(
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.proposals import clear_all_autonomous_agents

    # Each agent's stop and delete unschedule its jobs themselves, after they succeed: unscheduling
    # first left a running agent whose delete was refused (open positions) with no watch job.
    svc = _session_service()
    return clear_all_autonomous_agents(session_service=svc)


@autonomous_router.post("/close-positions")
def close_all_positions_route(
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.proposals import close_agent_positions

    return close_agent_positions()


@autonomous_router.post("/{agent_id}/close-positions")
def close_positions_route(
    agent_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.proposals import close_agent_positions

    try:
        return close_agent_positions(agent_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@autonomous_router.get("/proposals/latest")
def get_latest_autonomous_proposal(orchestrator_session_id: str) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.store import load_latest_proposal_for_orchestrator

    proposal = load_latest_proposal_for_orchestrator(orchestrator_session_id)
    if proposal is None:
        return {"status": "not_found", "proposal": None}
    return {"status": "ok", "proposal": proposal}


@autonomous_router.get("/drafts")
def drafts_get_not_allowed() -> Dict[str, Any]:
    raise HTTPException(
        status_code=405,
        detail={"error": "method_not_allowed", "message": "Use POST /autonomous-agents/drafts to create a draft agent"},
    )


@autonomous_router.post("/drafts", response_model=DraftAgentResponse)
def create_draft_agent_route(
    _auth: None = Depends(require_local_or_auth),
) -> DraftAgentResponse:
    from trade_integrations.autonomous_agents.store import create_draft_agent

    svc = _session_service()
    if svc is None:
        raise HTTPException(status_code=503, detail="session runtime not enabled")
    result = create_draft_agent(session_service=svc)
    return DraftAgentResponse(
        agent_id=str(result["agent_id"]),
        session_id=str(result["session_id"]),
        agent=result["agent"],
    )


@autonomous_router.get("/commit")
def commit_get_not_allowed() -> Dict[str, Any]:
    raise HTTPException(
        status_code=405,
        detail={"error": "method_not_allowed", "message": "Use POST /autonomous-agents/commit to activate a draft agent"},
    )


@autonomous_router.get("/{agent_id}")
def get_autonomous_agent(agent_id: str) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.runtime_status import enrich_agent
    from trade_integrations.autonomous_agents.store import get_agent

    agent = get_agent(agent_id)
    if not agent:
        raise HTTPException(status_code=404, detail="agent not found")
    return enrich_agent(agent)


@autonomous_router.get("/{agent_id}/pnl-history")
def get_autonomous_agent_pnl_history(
    agent_id: str,
    since: Optional[str] = None,
    until: Optional[str] = None,
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.pnl_ledger import load_pnl_series
    from trade_integrations.autonomous_agents.store import get_agent

    if not get_agent(agent_id):
        raise HTTPException(status_code=404, detail="agent not found")
    series = load_pnl_series(agent_id, since=since, until=until)
    samples = [
        {
            "snapshot_at": row["snapshot_at"].isoformat() if row["snapshot_at"] is not None else None,
            "unrealized_pnl_inr": row["unrealized_pnl_inr"],
            "realized_pnl_inr_cum": row["realized_pnl_inr_cum"],
            "open_positions": row["open_positions"],
        }
        for row in series.to_dict("records")
    ]
    return {"agent_id": agent_id, "samples": samples}


class EvaluateExitDecisionRequest(BaseModel):
    decision_id: str = Field(..., min_length=1)


_EXIT_NEWS_HORIZONS = ("T+1d", "T+3d")


@autonomous_router.post("/{agent_id}/exit-evaluations")
def record_exit_evaluation_route(
    agent_id: str,
    body: EvaluateExitDecisionRequest,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    """Grade one EXIT decision now, on the one decision-evaluation path (D306): each news horizon
    is scored against real (force_live) later price and news, with the real-news alignment and the
    LLM rationale match carried on the row. Backtest entrypoint for
    `.claude/backlog/items/2026-08-30-agent-exit-evaluation-during-replay.md`."""
    from trade_integrations.autonomous_agents.decision_evaluation import evaluate_decision
    from trade_integrations.autonomous_agents.store import get_agent

    if not get_agent(agent_id):
        raise HTTPException(status_code=404, detail="agent not found")
    try:
        rows = [
            evaluate_decision(agent_id=agent_id, decision_id=body.decision_id, horizon=horizon)
            for horizon in _EXIT_NEWS_HORIZONS
        ]
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc.args[0])) from exc
    return {"agent_id": agent_id, "evaluations": rows}


@autonomous_router.get("/{agent_id}/exit-evaluations")
def list_exit_evaluations_route(agent_id: str) -> Dict[str, Any]:
    """The news-carrying (EXIT, T+1d/T+3d) rows of the decision-evaluation ledger."""
    import json

    from trade_integrations.autonomous_agents.decision_evaluation_ledger import load_decision_evaluations
    from trade_integrations.autonomous_agents.store import get_agent

    if not get_agent(agent_id):
        raise HTTPException(status_code=404, detail="agent not found")
    frame = load_decision_evaluations(agent_id)
    frame = frame[frame["decision"].astype(str).isin(["EXIT", "exit"]) & frame["horizon"].isin(_EXIT_NEWS_HORIZONS)]
    return {"agent_id": agent_id, "evaluations": json.loads(frame.to_json(orient="records", date_format="iso"))}


def _armed_replay_run_id() -> str | None:
    """The operator-armed explicit replay pass that a simulator-brokered agent would bind to, else None."""
    from trade_integrations.openalgo.broker_session import simulator_is_broker
    from trade_integrations.stock_simulator.integration import simulator_status
    from trade_integrations.stock_simulator.run_identity import run_id_from_status

    replay = simulator_status()  # raises SimulatorModeUnavailable when the simulator cannot be read
    if replay.get("mode") != "replay" or replay.get("reason") != "explicit" or not simulator_is_broker():
        return None
    return run_id_from_status(replay) or None


@autonomous_router.post("/commit")
def commit_autonomous_agent_route(
    body: CommitAutonomousAgentRequest,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.commit_timing import StageTimer
    from trade_integrations.autonomous_agents.proposals import commit_autonomous_agent
    from trade_integrations.autonomous_agents.store import CommitInProgressError
    from trade_integrations.stock_simulator.integration import SimulatorModeUnavailable
    from src.scheduled_research.autonomous_agent_jobs import register_agent_jobs

    svc = _session_service()
    if svc is None:
        raise HTTPException(status_code=503, detail="session runtime not enabled")
    # This route has run past a 120s client cap while succeeding server-side, with the long pole
    # never measured; the trace names the slow stage. See 2026-09-07-commit-route-times-out.
    try:
        armed_run_id = _armed_replay_run_id()
    except SimulatorModeUnavailable:
        armed_run_id = None  # bootstrap reads the simulator again and fails loudly if it is still unreadable
    timer = StageTimer("POST /autonomous-agents/commit", warn_after_s=30.0, context=body.proposal_id)
    try:
        with timer.stage("commit"):
            result = commit_autonomous_agent(
                proposal_id=body.proposal_id,
                consent_ack=body.consent_ack,
                session_service=svc,
                orchestrator_session_id=body.session_id,
                # The pass armed at confirmation is the operator's intent: a stop or pass change before
                # bootstrap must refuse the agent, not leave it in normal paper mode.
                expected_replay_run_id=armed_run_id,
            )
        with timer.stage("register_jobs"):
            register_agent_jobs(result["agent"])
        agent = result.get("agent") or {}
        if (
            not result.get("already_committed")
            and agent.get("id")
            and str(agent.get("status") or "") == "running"  # not one paused or stopped during the commit
            and not result.get("infra_paused")
        ):
            from src.scheduled_research.autonomous_bootstrap import schedule_agent_bootstrap

            with timer.stage("schedule_bootstrap"):
                schedule_agent_bootstrap(str(agent["id"]))
        committed_payload = {
            "agent_id": agent.get("id"),
            "vibe_session_id": result.get("vibe_session_id"),
            "name": agent.get("name"),
        }
        with timer.stage("emit_events"):
            orch_sid = body.session_id or agent.get("orchestrator_session_id")
            if orch_sid:
                svc.event_bus.emit(str(orch_sid), "autonomous_agent.committed", committed_payload)
            vibe_sid = result.get("vibe_session_id")
            if vibe_sid and str(vibe_sid) != str(orch_sid or ""):
                svc.event_bus.emit(str(vibe_sid), "autonomous_agent.committed", committed_payload)
        return result
    except CommitInProgressError as exc:
        # Not a client error: an earlier request for this proposal is still committing (a slow
        # commit can outlive the caller's timeout). 409 + status lets a retrying client wait and
        # re-check GET /autonomous-agents instead of reporting "commit failed".
        raise HTTPException(
            status_code=409,
            detail={
                "status": "in_progress",
                # `message` is the key the frontend's formatApiDetail renders; without it a
                # double-clicked Commit toasted a bare "Request failed".
                "message": (
                    "This agent is still being created by an earlier request. "
                    "Refresh the agent list in a moment."
                ),
                "detail": str(exc),
                "proposal_id": body.proposal_id,
                "hint": "an earlier commit of this proposal is still running; poll GET /autonomous-agents",
            },
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        timer.log()


class PlanApprovalRequest(BaseModel):
    note: Optional[str] = None
    widget_id: Optional[str] = None


@autonomous_router.post("/{agent_id}/approve-plan")
def approve_plan_route(
    agent_id: str,
    body: PlanApprovalRequest | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.plan_approval import approve_agent_plan
    from trade_integrations.autonomous_agents.runtime_status import enrich_agent

    widget_id = (body.widget_id if body else None) or None
    result = approve_agent_plan(agent_id, widget_id=widget_id)
    if result.get("status") == "error":
        raise HTTPException(status_code=400, detail=result.get("error"))
    agent = enrich_agent(result.get("agent") or {})
    svc = _session_service()
    if svc and agent.get("vibe_session_id"):
        svc.event_bus.emit(
            str(agent["vibe_session_id"]),
            "autonomous_agent.plan_approved",
            {"agent_id": agent_id, "plan_approved_at": result.get("plan_approved_at")},
        )
    out = {"status": "ok", "agent": agent}
    if result.get("watch_activation_warnings"):
        out["watch_activation_warnings"] = result["watch_activation_warnings"]
    return out


@autonomous_router.post("/{agent_id}/reject-plan")
def reject_plan_route(
    agent_id: str,
    body: PlanApprovalRequest,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.plan_approval import reject_agent_plan
    from trade_integrations.autonomous_agents.runtime_status import enrich_agent

    result = reject_agent_plan(agent_id, note=body.note or "")
    if result.get("status") == "error":
        raise HTTPException(status_code=400, detail=result.get("error"))
    return {"status": "ok", "agent": enrich_agent(result.get("agent") or {})}


@autonomous_router.post("/{agent_id}/pause")
def pause_agent(
    agent_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.proposals import pause_autonomous_agent

    try:
        return pause_autonomous_agent(agent_id)  # unschedules the agent's jobs itself, once paused
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@autonomous_router.post("/{agent_id}/recover-conversation")
def recover_conversation(
    agent_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.proposals import recover_agent_conversation

    service = _session_service()
    if service is None:
        raise HTTPException(status_code=503, detail="Conversation service is unavailable.")
    try:
        return recover_agent_conversation(agent_id, session_service=service)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Autonomous agent not found.") from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@autonomous_router.post("/{agent_id}/resume")
def resume_agent(
    agent_id: str,
    seen_halt: str | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from nautilus_openalgo_bridge.risk_state import HaltStateUnavailable
    from trade_integrations.autonomous_agents.proposals import HaltNotSeen, resume_autonomous_agent
    from trade_integrations.autonomous_agents.store import get_agent, update_agent
    from src.scheduled_research.autonomous_agent_jobs import finalize_infra_heal, register_agent_jobs
    from src.scheduled_research.autonomous_bootstrap import schedule_agent_bootstrap

    try:
        before = get_agent(agent_id)
        if before and before.get("status") == "paused":
            session_id = before.get("vibe_session_id")
            service = _session_service()
            if session_id and service is not None and service.get_session(str(session_id)) is None:
                raise HTTPException(
                    status_code=409,
                    detail="The agent's conversation could not be loaded. Restore the conversation before resuming.",
                )
        was_infra = before is not None and str(before.get("pause_reason") or "") == "infra"
        was_restart_paused = before is not None and str(before.get("pause_reason") or "") == "restart"
        try:
            result = resume_autonomous_agent(agent_id, seen_halt=seen_halt)
        except HaltNotSeen as exc:
            raise HTTPException(status_code=409, detail={"message": str(exc), "halt_reason": exc.halt_reason}) from exc
        agent = get_agent(agent_id)
        if agent and str(agent.get("status")) == "running":
            bootstrap = str(agent.get("bootstrap_status") or "")
            if was_infra and bootstrap in {"pending", "failed"}:
                finalize_infra_heal(agent_id)
                agent = get_agent(agent_id) or agent
                result = {**result, "agent": agent}
            else:
                register_agent_jobs(agent)
                # A boot-paused agent may have had its bootstrap interrupted
                # mid-flight by the restart (bootstrap_status left at
                # "pending"/"running" with no decision yet). register_agent_jobs
                # only re-adds the recurring watch/research/news jobs, so
                # explicitly kick the bootstrap back off on user resume.
                if was_restart_paused and bootstrap in {"pending", "running"}:
                    if bootstrap == "running" and not agent.get("last_decision"):
                        def _repend(latest: Dict[str, Any]) -> bool:
                            if latest.get("last_decision"):
                                return False
                            latest["bootstrap_status"] = "pending"
                            return True

                        agent = update_agent(agent_id, _repend)
                    schedule_agent_bootstrap(agent_id)
                elif bootstrap == "failed":
                    # A bootstrap that failed outright (timeout/exception in
                    # bootstrap.py, or force-failed by _fail_stuck_bootstrap
                    # while the agent was paused/stopped) is a terminal state
                    # that nothing else retries — resuming an agent left in
                    # this state must explicitly kick bootstrap back off,
                    # same as the infra-heal path above already does.
                    # bootstrap_agent() itself accepts bootstrap_status
                    # "failed" and resets it to "running", so no manual
                    # reset is needed here.
                    schedule_agent_bootstrap(agent_id)
        state = _scheduler_state_for_resume()
        if result.get("warning") and state.get("warning"):  # neither replaces the other
            state["warning"] = f"{result['warning']} {state['warning']}"
        return {**result, **state}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HaltStateUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _scheduler_state_for_resume() -> Dict[str, Any]:
    """The dispatch executor's state, attached to a resume response.

    An agent resumed while the executor is stopped reports ``status: running`` with all its jobs
    registered and receives no ticks at all — measured live 2026-09-07, with nothing on the agent
    or the response saying so. Every process start brings the executor back stopped by design,
    so after any restart resuming the agent alone is not enough. See
    .claude/backlog/items/2026-09-06-boot-pause-under-reload.md.
    """
    from src.api.scheduled_routes import (
        _get_scheduled_research_executor,
        _scheduled_research_scheduler_enabled,
    )

    enabled = _scheduled_research_scheduler_enabled()
    running = _get_scheduled_research_executor().is_running
    state: Dict[str, Any] = {"scheduler": {"enabled": enabled, "running": running}}
    if not enabled:
        state["warning"] = (
            "agent resumed, but the scheduled-job executor is disabled on this process "
            "(VIBE_TRADING_ENABLE_SCHEDULER), so none of its jobs will dispatch"
        )
    elif not running:
        state["warning"] = (
            "agent resumed, but the scheduled-job executor is not running, so none of its jobs "
            "will dispatch. POST /scheduled-runs/scheduler/resume to start it (every process "
            "restart, including a dev --reload, brings it back stopped)"
        )
    return state


@autonomous_router.post("/{agent_id}/stop")
def stop_agent(
    agent_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from nautilus_openalgo_bridge.risk_state import HaltStateUnavailable
    from trade_integrations.autonomous_agents.proposals import stop_autonomous_agent
    from trade_integrations.autonomous_agents.scheduler_cleanup import remove_obsolete_scheduler_jobs

    try:
        result = stop_autonomous_agent(agent_id)  # unschedules the agent's jobs itself
        remove_obsolete_scheduler_jobs()
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HaltStateUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@autonomous_router.delete("/{agent_id}")
def delete_agent_route(
    agent_id: str,
    flatten_positions: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from nautilus_openalgo_bridge.risk_state import HaltStateUnavailable
    from trade_integrations.autonomous_agents.proposals import delete_autonomous_agent
    from trade_integrations.autonomous_agents.teardown import (
        FlattenIncompleteError,
        OpenPositionsConflictError,
        OpenPositionsLookupError,
        OrdersAwaitingApprovalError,
    )

    svc = _session_service()
    try:
        # The delete unschedules the agent's jobs itself, only once it is really going (a 409 leaves them).
        return delete_autonomous_agent(
            agent_id,
            session_service=svc,
            flatten_positions=flatten_positions,
        )
    except OrdersAwaitingApprovalError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except OpenPositionsConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "open_positions",
                "agent_id": exc.agent_id,
                "count": exc.count,
                "openalgo_count": exc.openalgo_count,
                "alpaca_count": exc.alpaca_count,
            },
        ) from exc
    except OpenPositionsLookupError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "error": "position_lookup_failed",
                "agent_id": exc.agent_id,
                "message": exc.reason,
            },
        ) from exc
    except HaltStateUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except FlattenIncompleteError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "flatten_incomplete",
                "agent_id": exc.agent_id,
                "openalgo_remaining": exc.openalgo_remaining,
                "alpaca_remaining": exc.alpaca_remaining,
                "count": exc.openalgo_remaining + exc.alpaca_remaining,
            },
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class NextSimulationRequest(BaseModel):
    """Answer to the "run the next simulation?" prompt.

    ``configuration`` is a choice of two real workflows plus declining, per
    ``docs/add/autonomous_agents.md`` § "Simulation runs":

    - ``same_configuration`` — re-run this exact configuration as a **new agent**. The change
      under test is often outside the agent config entirely (other code, an added knowledge
      base), so an identical configuration is then the correct experiment.
    - ``new_configuration`` — returns the previous configuration as a prefill and creates
      nothing; the human edits it through the normal proposal flow.
    - ``decline`` — records the answer and stops there. The stopped agent and every record it
      wrote are kept for comparison; archiving or deleting is a separate, explicit action.
    """

    configuration: str = Field("same_configuration")
    consent_ack: bool = False
    session_id: Optional[str] = None


@autonomous_router.get("/{agent_id}/simulation")
def simulation_state_route(agent_id: str) -> Dict[str, Any]:
    """State the "run the next simulation?" prompt renders from. Read-only."""
    from trade_integrations.autonomous_agents.simulation_lifecycle import simulation_prompt

    state = simulation_prompt(agent_id)
    if not state.get("found"):
        raise HTTPException(status_code=404, detail="agent not found")
    return state


@autonomous_router.post("/{agent_id}/next-simulation")
def next_simulation_route(
    agent_id: str,
    body: NextSimulationRequest | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    from trade_integrations.autonomous_agents.simulation_lifecycle import (
        record_prompt_answer,
        simulation_prompt,
    )

    req = body or NextSimulationRequest()
    choice = str(req.configuration or "").strip() or "same_configuration"
    state = simulation_prompt(agent_id)
    if not state.get("found"):
        raise HTTPException(status_code=404, detail="agent not found")
    if not state.get("simulation_complete"):
        raise HTTPException(
            status_code=409,
            detail={
                "error": "simulation_not_complete",
                "message": "this agent's simulation has not completed; nothing to continue from",
                "status": state.get("status"),
                "stop_reason": state.get("stop_reason"),
            },
        )
    if choice not in {"same_configuration", "new_configuration", "decline"}:
        raise HTTPException(status_code=400, detail=f"unknown configuration choice: {choice}")

    config = state.get("config") or {}

    if choice == "decline":
        record_prompt_answer(agent_id, choice)
        # Nothing is stopped further and nothing is deleted — the agent is already stopped
        # and its records stay put for cross-simulation comparison.
        return {"status": "ok", "action": "declined", "agent_id": agent_id, "data_retained": True}

    if choice == "new_configuration":
        record_prompt_answer(agent_id, choice)
        return {
            "status": "ok",
            "action": "prefill",
            "agent_id": agent_id,
            "config": config,
            "message": "edit and submit through the normal agent proposal flow",
        }

    if not req.consent_ack:
        raise HTTPException(status_code=400, detail="consent_ack is required to start the next simulation")

    svc = _session_service()
    if svc is None:
        raise HTTPException(status_code=503, detail="session runtime not enabled")

    from trade_integrations.stock_simulator.integration import SimulatorModeUnavailable

    try:
        run_id = _armed_replay_run_id()
    except SimulatorModeUnavailable as exc:
        raise HTTPException(status_code=503, detail="Stock Simulator replay status is unavailable.") from exc
    if not run_id or run_id == state.get("completed_run_id"):
        raise HTTPException(status_code=409, detail="Arm a new replay in Stock Simulator first.")

    from trade_integrations.autonomous_agents.store import (
        acquire_agent_mutation_lock,
        get_agent,
        update_agent,
    )

    # One accepted continuation per (completed agent, armed pass): the check, the commit and the
    # record all sit under the completed agent's mutation lock, so a concurrent call or a retry
    # after a lost response waits, then reports the existing continuation instead of committing
    # a second proposal (each proposal gets a fresh id, so the proposal lock cannot catch it).
    with acquire_agent_mutation_lock(agent_id):
        existing_id = ((get_agent(agent_id) or {}).get("simulation_continuations") or {}).get(run_id)
        existing = get_agent(existing_id) if existing_id else None
        if existing:
            return {
                "status": "ok",
                "action": "already_started",
                "previous_agent_id": agent_id,
                "agent": existing,
            }
        from trade_integrations.autonomous_agents.proposals import (
            commit_autonomous_agent,
            propose_autonomous_agent,
        )
        from src.scheduled_research.autonomous_agent_jobs import register_agent_jobs

        try:
            # This continue-simulation flow is driven from the agent's own page, not an
            # orchestrator chat turn — `next_simulation_config` deliberately carries no
            # orchestrator_session_id, and the frontend never sends `req.session_id` either.
            # save_proposal() now refuses a null session (2026-09-11-save-proposal-accepts-null-
            # session), so stamp an explicit non-chat marker rather than leaving it null.
            config.setdefault("orchestrator_session_id", req.session_id or f"system:next-simulation:{agent_id}")
            proposal = propose_autonomous_agent(**config)
            proposal_id = str(proposal.get("proposal_id") or "")
            if proposal.get("status") != "ready" or not proposal_id:
                raise HTTPException(
                    status_code=400,
                    detail={
                        "error": "proposal_not_ready",
                        "message": "the previous configuration no longer forms a committable proposal",
                        "proposal": proposal,
                    },
                )
            result = commit_autonomous_agent(
                proposal_id=proposal_id,
                consent_ack=True,
                session_service=svc,
                orchestrator_session_id=req.session_id,
                expected_replay_run_id=run_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        new_agent = result.get("agent") or {}
        record_prompt_answer(agent_id, choice)
        if new_agent.get("id"):
            update_agent(agent_id, lambda a: a.setdefault("simulation_continuations", {}).update({run_id: new_agent["id"]}))
        register_agent_jobs(new_agent)
        if new_agent.get("id") and str(new_agent.get("status") or "") != "draft" and not result.get("infra_paused"):
            from src.scheduled_research.autonomous_bootstrap import schedule_agent_bootstrap

            schedule_agent_bootstrap(str(new_agent["id"]))
        return {
            "status": "ok",
            "action": "started",
            "previous_agent_id": agent_id,
            "agent": new_agent,
            "vibe_session_id": result.get("vibe_session_id"),
        }
