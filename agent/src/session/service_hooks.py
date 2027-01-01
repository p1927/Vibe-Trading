"""Fork-only session-lifecycle hooks, split out of `service.py` per the sidecar
pattern in the parent repo's `docs/FORK_CONVENTIONS.md`.

Every function here is a thin, self-contained dispatch: a session-state
check (usually "is this an orchestrator session?" or "does this session
have an autonomous-agent id?"), a try/except around a call into one of the
`src/trade/*` hook modules, and a warning log on failure. None of them own
state of their own — the `SessionService`/`EventBus` they act on is always
passed in explicitly — so moving them out of the `SessionService` class into
plain functions changes nothing about behavior, only where the code lives.

`SessionService` itself stays the caller: each hook is invoked as
`service_hooks.<name>(self, ...)` or `service_hooks.<name>(self.event_bus, ...)`
from the corresponding point in `service.py`'s attempt lifecycle.
"""

from __future__ import annotations

import asyncio
import copy
import logging
from typing import TYPE_CHECKING, Any, Callable, Dict, Optional

from src.session.models import Session

if TYPE_CHECKING:
    from src.session.events import EventBus
    from src.session.service import SessionService

logger = logging.getLogger(__name__)


def maybe_refresh_agent_intent(
    service: "SessionService",
    session: Session,
    content: str,
    message_id: str,
) -> None:
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.autonomous_agents.intent_capabilities import summarize_intent_change
        from trade_integrations.autonomous_agents.intent_hooks import maybe_refresh_intent_on_user_message
        from trade_integrations.autonomous_agents.intent_store import load_intent_from_session_config

        prior = load_intent_from_session_config(dict(session.config or {}))
        updated = maybe_refresh_intent_on_user_message(
            dict(session.config or {}),
            content,
            source_message_id=message_id,
        )
        if updated:
            session.config = updated
            current = load_intent_from_session_config(updated)
            if current is not None:
                change = summarize_intent_change(prior, current)
                if change:
                    service.event_bus.emit(
                        session.session_id,
                        "autonomous_agent.intent_updated",
                        change,
                    )
    except Exception:
        logger.warning(
            "refresh agent intent failed for %s",
            session.session_id,
            exc_info=True,
        )


def maybe_mark_autonomous_user_turn(session: Session) -> None:
    """Mark a user chat turn on an autonomous agent (the caller only calls it when there is no turn_kind)."""
    from src.trade.session_context import is_autonomous_agent_session

    cfg = dict(session.config or {})
    if not is_autonomous_agent_session(cfg):
        return
    agent_id = str(cfg.get("autonomous_agent_id") or "").strip()
    if not agent_id:
        return
    from src.trade.plan_widget_hook import mark_user_chat_turn

    # mark_user_chat_turn already warns on a store failure; nothing here to swallow.
    mark_user_chat_turn(agent_id)


def prefetch_research_for_message(
    event_bus: "EventBus",
    session_id: str,
    content: str,
    session_config: Optional[Dict[str, Any]] = None,
) -> str:
    from src.session.orchestrator_profile import is_orchestrator_session

    if is_orchestrator_session(session_config) or (session_config or {}).get("channel_guest"):
        return ""  # a guest gets no prefetched plan or agent context: those are the owner's
    from src.session.autonomous_agent_profile import scheduler_turn_kind

    blocks: list[str] = []
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path, prefetch_autonomous_context, prefetch_research_for_message

        simulated = False
        if (session_config or {}).get("autonomous_agent_id"):
            ensure_trade_stack_path()
            from trade_integrations.autonomous_agents.intent_capabilities import is_simulation_session

            simulated = is_simulation_session(session_config)

        agent_ctx = prefetch_autonomous_context(session_id, content, session_config)
        if agent_ctx.strip():
            blocks.append(agent_ctx.strip())

        if simulated or scheduler_turn_kind(session_config):
            return "\n\n".join(blocks)

        research_ctx = prefetch_research_for_message(
            session_id,
            content,
            event_bus,
            session_config,
        )
        if research_ctx.strip():
            blocks.append(research_ctx.strip())
    except Exception:
        logger.exception("Research prefetch hook failed")
        if scheduler_turn_kind(session_config):
            raise  # a scheduler turn's [agent_context] is its only copy of learning/progress
        return "\n\n".join(blocks)
    return "\n\n".join(blocks)


def emit_provenance_if_needed(
    event_bus: "EventBus",
    session_id: str,
    attempt_id: str,
    event_type: str,
    data: dict,
) -> None:
    """Record non-tool provenance and emit a dedicated SSE frame."""
    if event_type in {"tool_result", "provenance.source"}:
        return
    try:
        from src.provenance.hook import record_from_event

        source = record_from_event(
            session_id,
            event_type,
            data,
            attempt_id=attempt_id,
        )
        if source:
            event_bus.emit(
                session_id,
                "provenance.source",
                {"source": source.to_dict(), "attempt_id": attempt_id},
            )
    except Exception:
        logger.exception("Provenance recording failed")


def filter_registry_for_session(registry: Any, session_config: Optional[Dict[str, Any]]) -> Any:
    """Narrow the tool registry to what this kind of session may call."""
    if not session_config:
        return registry
    kept = _filter_registry_for_kind(registry, session_config)
    if session_config.get("unattended_research") or session_config.get("third_party_text"):
        kept = _strip_unattended_writers(kept)
    elif session_config.get("no_order_tools"):
        # A request that may be re-sent with no id to recognise it (OpenBB Workspace): no order path.
        kept = _strip_unattended_writers(kept, keep_code=True)
    if session_config.get("channel_guest"):
        kept = _read_only_registry(kept)
    if kept is not registry:
        # The narrowed registry keeps the lifecycle hooks and background scope of the full one.
        for name in ("hooks", "background"):
            if hasattr(registry, name):
                setattr(kept, name, getattr(registry, name))
    return kept


#: A scheduled run reads web pages with nobody watching: beyond the agent writes it gets no other
#: order path, nothing that switches the saved trading connection, writes a watch or writes a skill.
_UNATTENDED_DENIED = (
    "create_session_watch", "delete_watch", "paper_trade", "trading_select_connection",
    "save_skill", "patch_skill", "delete_skill", "skill_file",
)


def _strip_unattended_writers(registry: Any, *, keep_code: bool = False) -> Any:
    """Drop order, agent-write and watch-write tools, code-running tools (unless ``keep_code``) and the skill writers (the shell is already off for these runs)."""
    from src.agent.tools import ToolRegistry
    from src.session.autonomous_agent_profile import (_AGENT_WRITE_TOOLS, _CODE_RUNNING_TOOLS, _EVERY_AGENT_TOOLS,
                                                      _RAW_ORDER_FALLBACK)
    from src.tools import _SHELL_TOOL_NAMES

    unattended = _AGENT_WRITE_TOOLS | _EVERY_AGENT_TOOLS | set(_UNATTENDED_DENIED)
    filtered = ToolRegistry(policy=registry.policy)
    for name, tool in registry._tools.items():
        denied = name in _SHELL_TOOL_NAMES or (not keep_code and name in _CODE_RUNNING_TOOLS) or _RAW_ORDER_FALLBACK.search(name.lower())
        if denied or name in unattended or (
            name.startswith("mcp_") and any(name.endswith(f"_{bare}") for bare in unattended)
        ):
            continue
        filtered.register(tool)
    spawn = filtered.get("spawn_agent")
    if spawn is not None:  # its children are projected from the registry it holds: this narrowed one (D785)
        spawn = copy.copy(spawn)
        spawn._registry = filtered
        filtered.register(spawn)
    return filtered


#: What a chat sender the owner never named may call: public market and web data, pure calculators. An allow
#: list, so a new tool that reads the owner's account, memory, files or work is closed to guests until listed.
_GUEST_TOOLS = frozenset("""
alpha_zoo etf_holdings financial_rigor get_block_trades get_br_market_data get_cn_announcements
get_cn_macro_series get_dragon_tiger get_financial_statements get_fund_flow get_fund_nav get_fundamentals
get_india_options_chain get_institutional_holdings get_lockup_expiry get_macro_series get_margin_trading
get_market_data get_northbound_flow get_options_chain get_research_reports get_sec_filings get_sector_info
get_shareholder_count get_southbound_flow get_stock_news get_stock_profile get_taiwan_stock_data options_payoff
options_pricing orderbook_depth prediction_market read_url research_papers screen_market search_broker_reports
search_india_symbol search_symbol sentiment technical_indicators web_search
""".split())
#: The same for remote tools (OpenAlgo market data and indicators, web and news lookup), by their own name.
_GUEST_MCP_TOOLS = frozenset("""
check_holiday get_available_intervals get_expiry_dates get_historical_data get_holidays get_index_symbols
get_instruments get_market_depth get_momentum_snapshot get_multi_quotes get_option_chain get_option_greeks
get_option_symbol get_quote get_support_resistance get_symbol_info get_synthetic_future get_timings
get_trend_snapshot get_volatility_snapshot news_lookup search_instruments web_search
""".split())


def _read_only_registry(registry: Any) -> Any:
    """A chat sender the owner never named reads public data; nothing of the owner's."""
    from src.agent.tools import ToolRegistry

    filtered = ToolRegistry(policy=registry.policy)
    for name, tool in registry._tools.items():
        if name.startswith("mcp_"):
            spec = getattr(tool, "_spec", None)
            keep = spec is not None and spec.remote_name in _GUEST_MCP_TOOLS
        else:
            keep = name in _GUEST_TOOLS
        if keep:
            filtered.register(tool)
    return filtered


def _filter_registry_for_kind(registry: Any, session_config: Dict[str, Any]) -> Any:
    from src.session.orchestrator_profile import filter_registry_for_orchestrator, is_orchestrator_session
    from src.session.news_scenario_profile import filter_registry_for_news_scenario, is_news_scenario_session

    if is_orchestrator_session(session_config):
        filtered = filter_registry_for_orchestrator(registry)
    elif is_news_scenario_session(session_config):
        filtered = filter_registry_for_news_scenario(registry)
    else:
        from src.session.autonomous_agent_profile import filter_registry_for_autonomous_agent

        filtered = filter_registry_for_autonomous_agent(registry, session_config)
    return filtered


async def prefetch_with_timeout(
    event_bus: "EventBus",
    session_id: str,
    content: str,
    session_config: Optional[Dict[str, Any]],
) -> str:
    """Research / agent context for this turn, bounded by ``vibe_attempt_prefetch_timeout_s``.

    A scheduler turn's ``[agent_context]`` is its only copy of learning/progress, so it fails on
    timeout instead of deciding blind; a chat turn runs without the context.
    """
    from src.config.accessor import get_env_config
    from src.session.autonomous_agent_profile import scheduler_turn_kind

    timeout = 120.0
    try:
        timeout = float(get_env_config().trade.vibe_attempt_prefetch_timeout_s)
    except ValueError:
        pass
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(prefetch_research_for_message, event_bus, session_id, content, session_config),
            timeout=max(5.0, timeout),
        )
    except asyncio.TimeoutError:
        logger.warning("Research prefetch timed out after %.0fs for session %s", timeout, session_id)
        if scheduler_turn_kind(session_config):
            raise RuntimeError(f"research prefetch timed out after {timeout:.0f}s")
        return ""


def history_cutoff_seq(session_config: Optional[Dict[str, Any]]) -> int:
    """Thread sequence of ``history_cutoff_message_id`` (orchestrator to agent promotion), else 0."""
    cutoff = str((session_config or {}).get("history_cutoff_message_id") or "").strip()
    if not cutoff:
        return 0
    seq = cutoff.rsplit(":", 1)[-1]
    if ":" in cutoff and seq.isdigit():
        return int(seq)
    logger.warning("history cutoff %s is not a thread message id; full history kept", cutoff)
    return 0


async def after_attempt(service: "SessionService", session: Session, attempt: Any) -> None:
    """Turn-end work, after the session claim is released: agent finalize, widget and resend guards."""
    from src.session.models import AttemptStatus

    agent_id = str((session.config or {}).get("autonomous_agent_id") or "").strip()
    if agent_id:
        try:
            await asyncio.to_thread(clear_agent_streaming, agent_id)
            if attempt.status == AttemptStatus.FAILED:
                await asyncio.to_thread(report_failed_agent_turn, agent_id, attempt)
            await drain_pending_post_execution(agent_id)
        except Exception:  # must not skip the guards or leave an unretrieved task exception
            logger.exception("autonomous turn finalize failed for session %s", session.session_id)
    if attempt.status != AttemptStatus.COMPLETED:
        return
    items = service.store.thread_log(session.session_id).turn_items(attempt.attempt_id)
    tools_called = sorted({str(i.get("name") or "") for i in items if i.type == "tool_result"} - {""})
    if agent_id:
        try:
            await asyncio.to_thread(report_undecided_turn, agent_id, session, attempt, tools_called)
        except Exception:
            logger.exception("decision check failed for session %s", session.session_id)
    await asyncio.to_thread(
        maybe_widget_guard, service.event_bus, session.session_id, attempt.prompt,
        attempt.summary or "", tools_called, dict(session.config), attempt.turn_kind,
    )
    await run_resend_guards(
        service, session, attempt.prompt, attempt.summary or "", tools_called,
        turn_kind=attempt.turn_kind, guard_retry=attempt.guard_retry,
    )


def report_undecided_turn(agent_id: str, session: Session, attempt: Any, tools_called: list[str]) -> None:
    """A scheduler turn that ended with no decision on the record, and no retry coming (a malformed reply, a
    failed decision call): say so, or the previous HOLD reads as this turn's."""
    from src.trade.autonomous_decision_guard import needs_decision_guard

    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.agent_issues import emit_agent_issue, note_model_turn

    config = dict(session.config or {})
    if not needs_decision_guard(attempt.turn_kind, set(), config):
        note_model_turn(agent_id, ok=True)  # it completed, so the model answered
        return  # not a turn that owes one
    if not attempt.guard_retry and needs_decision_guard(attempt.turn_kind, tools_called, config):
        return  # the guard re-prompts it now; judged when that turn ends
    from trade_integrations.autonomous_agents.store import get_agent
    from trade_integrations.factors.acquisition.instants import parse_stored

    agent = get_agent(agent_id)
    if not agent or agent.get("status") != "running":
        return
    decided = parse_stored((agent.get("last_decision") or {}).get("at_wall_clock"))
    started = parse_stored(attempt.created_at)
    undecided = decided is None or (started is not None and decided < started)
    if undecided:
        emit_agent_issue(agent_id, "agent_turn_no_decision", {
            "turn_kind": attempt.turn_kind,
            "message": f"Agent {agent_id}: its {attempt.turn_kind} turn recorded no decision; the last one shown "
                       "is from an earlier turn (stops and flatten still run)"}, level="error")
    note_model_turn(agent_id, ok=not undecided)


def report_failed_agent_turn(agent_id: str, attempt: Any) -> None:
    """The agent decided nothing (model quota, provider outage): say so where the owner looks (Trade D365)."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.agent_issues import emit_agent_issue, note_model_turn

    error = str(attempt.error or "")[:200]
    emit_agent_issue(agent_id, "agent_turn_failed",
                     {"turn_kind": attempt.turn_kind, "error": error,
                      "message": f"Agent {agent_id}: its {attempt.turn_kind or 'agent'} turn failed, the model "
                                 f"decided nothing (stops and flatten still run): {error[:80]}"},
                     level="error")
    note_model_turn(agent_id, ok=False)


def run_as_pace_caller(turn_kind: Optional[str], fn: Callable[[], Any]) -> Any:
    """Run ``fn`` (the agent loop, on its executor thread) labelled for Trade's pace queue-wait
    measurement (Trade DECISIONS D288): ``agent_turn`` when the dispatcher passed a turn kind,
    ``interactive`` for a person's chat message. Every MiniMax slot the loop's chat model claims
    on this thread carries the label. Standalone vibe-trading runs ``fn`` unlabelled.

    ponytail: only the loop's own thread is labelled; a tool that fans out to its own threads
    (swarm, sub-agents) or the pre-turn research prefetch claims as ``batch``. Label those
    entry points too if the measurement shows they matter.
    """
    from src.providers.trade_minimax_pace import in_trade_stack

    if not in_trade_stack():
        return fn()
    from trade_integrations.rate_limit import pace_caller

    with pace_caller("agent_turn" if turn_kind else "interactive"):
        return fn()


def clear_agent_streaming(agent_id: str) -> None:
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.autonomous_agents.bootstrap import safe_finalize_bootstrap_if_ready
        from trade_integrations.autonomous_agents.store import update_agent
        from trade_integrations.autonomous_agents.turns import clear_active_turn

        def _clear(agent: dict) -> bool:
            if not (agent.get("streaming") or agent.get("active_turn_kind")):
                return False
            clear_active_turn(agent)  # streaming + active_turn_kind together, never one alone
            return True

        # Locked field write: a full-record save here erased decisions recorded during the turn.
        update_agent(agent_id, _clear)
        safe_finalize_bootstrap_if_ready(agent_id)
    except KeyError:
        return
    except Exception:
        logger.warning("clear agent streaming failed for %s", agent_id, exc_info=True)


async def drain_pending_post_execution(agent_id: str) -> None:
    """Turn end: send the post-execution review an order placed inside this turn owes."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.post_execution import drain_pending_post_execution as drain

    result = await drain(agent_id)
    if result and result.get("status") == "error":
        logger.error("deferred post_execution for %s failed: %s", agent_id, result)


async def maybe_orchestrator_propose_guard(
    service: "SessionService",
    session_id: str,
    user_message: str,
    assistant_text: str,
    tools_called: set[str] | list[str],
    session_config: Optional[Dict[str, Any]] = None,
) -> bool:
    from src.session.orchestrator_profile import is_orchestrator_session

    if not is_orchestrator_session(session_config):
        return False
    try:
        from src.trade.orchestrator_propose_guard import maybe_enforce_orchestrator_propose

        return bool(
            await maybe_enforce_orchestrator_propose(
                service,
                session_id,
                user_message=user_message,
                assistant_text=assistant_text,
                tools_called=tools_called,
                session_config=session_config,
            )
        )
    except Exception:
        logger.exception("Orchestrator propose guard failed")
        return False


def bind_plan_widget(session_id: str, event_type: str, data: Dict[str, Any]) -> None:
    """Bind a finished widget tool call's plan where it is produced, watched or not."""
    try:
        from src.api.sse_frames import finished_tool_result

        tool_result = finished_tool_result(event_type, data)
        if tool_result is None:
            return
        from src.trade.plan_widget_hook import bind_plan_widget_from_tool_result

        bind_plan_widget_from_tool_result(session_id, tool_result)
    except Exception:
        # Binding failure must be visible (2026-09-07-plan-widget-never-bound); the turn goes on.
        logger.exception("plan widget binding failed for session %s", session_id)


def maybe_widget_guard(
    event_bus: "EventBus",
    session_id: str,
    user_message: str,
    assistant_text: str,
    tools_called: set[str] | list[str],
    session_config: Optional[Dict[str, Any]] = None,
    turn_kind: str | None = None,
) -> None:
    from src.session.orchestrator_profile import is_orchestrator_session

    if is_orchestrator_session(session_config):
        return
    try:
        from src.trade.widget_guard import maybe_inject_widget

        maybe_inject_widget(
            session_id,
            event_bus,
            user_message=user_message,
            assistant_text=assistant_text,
            tools_called=tools_called,
            session_config=session_config,
            turn_kind=turn_kind,
        )
    except Exception:
        logger.exception("Widget guard hook failed")


async def maybe_autonomous_decision_guard(
    service: "SessionService",
    session: Session,
    tools_called: set[str] | list[str],
    turn_kind: str | None = None,
) -> bool:
    from src.session.orchestrator_profile import is_orchestrator_session

    if is_orchestrator_session(session.config):
        return False
    try:
        from src.trade.autonomous_decision_guard import maybe_retry_autonomous_decision

        return bool(
            await maybe_retry_autonomous_decision(
                service,
                session.session_id,
                tools_called=tools_called,
                session_config=dict(session.config),
                turn_kind=turn_kind,
            )
        )
    except Exception:
        logger.exception("Autonomous decision guard hook failed")
        return False


async def maybe_bootstrap_finalize_guard(
    service: "SessionService",
    session: Session,
    turn_kind: str | None,
    tools_called: set[str] | list[str],
) -> bool:
    from src.session.orchestrator_profile import is_orchestrator_session

    if is_orchestrator_session(session.config):
        return False
    try:
        from src.trade.bootstrap_finalize_guard import maybe_retry_bootstrap_widget

        return bool(
            await maybe_retry_bootstrap_widget(
                service,
                session.session_id,
                turn_kind=turn_kind,
                tools_called=tools_called,
                session_config=dict(session.config),
            )
        )
    except Exception:
        logger.exception("Bootstrap finalize guard hook failed")
        return False


async def run_resend_guards(
    service: "SessionService",
    session: Session,
    user_message: str,
    assistant_text: str,
    tools_called: set[str] | list[str],
    *,
    turn_kind: str | None = None,
    guard_retry: bool = False,
) -> bool:
    """Run the guards that re-prompt the session, after its in-flight claim is released.

    ``guard_retry`` marks a turn that is itself one of these re-prompts: the propose and
    decision guards skip it, or a model that keeps skipping the tool is re-prompted without
    end. The bootstrap guard still runs; it is bounded by its own recovery slot.

    Each guard starts its follow-up turn through ``send_message``, which claims the
    session; called while the finished run still held it, every re-prompt failed with
    SessionBusyError. They apply to disjoint turns, and at most one runs: the first to
    enqueue a turn owns the session again, so a later one could only be refused.
    """
    # Re-read the config: committing the turn's proposal promotes this orchestrator session
    # to the agent's session mid-turn, and the turn-start config would still say orchestrator.
    current = service.get_session(session.session_id) or session
    if not guard_retry and await maybe_orchestrator_propose_guard(
        service,
        session.session_id,
        user_message,
        assistant_text,
        tools_called,
        dict(current.config),
    ):
        return True
    if not guard_retry and await maybe_autonomous_decision_guard(service, session, tools_called, turn_kind):
        return True
    return await maybe_bootstrap_finalize_guard(service, session, turn_kind, tools_called)
