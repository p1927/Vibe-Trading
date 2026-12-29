"""Fork-only: what the Trade stack adds to a turn of the agent runtime.

Upstream files (``agent/``, ``product/``, ``session/``) carry one call each into this module.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from src.kernel import events as vocabulary
from src.kernel.contracts import Continue

logger = logging.getLogger(__name__)

#: India instruments resolve through ``search_india_symbol``; same envelope as ``search_symbol``.
RESOLVER_TOOLS = ("search_symbol", "search_india_symbol")

_FIRST_ANSWER_DIRECTIVE = (
    "[SYSTEM] This turn requires at least one real tool call before a final answer. A prior "
    "conclusion -- from memory or this conversation's own history -- is not sufficient on its own, "
    "no matter how confident it reads. Call the relevant tool(s) now and base your answer on their "
    "actual results."
)
_UNVERIFIED_ANSWER = (
    "I could not complete real tool verification for this request, even after retrying. I'm not "
    "confident enough in unverified information (from memory or prior conversation) to report it as "
    "current fact -- please retry, or check the underlying tools/backend directly."
)


def tool_arguments(
    name: str, args: dict[str, Any], session_id: str, session_config: dict[str, Any]
) -> dict[str, Any]:
    """Bind the session's own ids into news-scenario and proposal tool calls."""
    from src.session.autonomous_proposal_context import inject_autonomous_proposal_session_context
    from src.session.news_scenario_profile import inject_news_scenario_session_context

    args = inject_news_scenario_session_context(
        args, session_id=session_id, tool_name=name, session_config=session_config
    )
    return inject_autonomous_proposal_session_context(args, session_id=session_id, tool_name=name)


def order_refusal(name: str, session_config: dict[str, Any]) -> str | None:
    """Error result when Trade forbids this session a direct order tool, else None.

    Standalone vibetrading has no Trade stack and so no order guard. Inside the monorepo a failing
    import is a bug and must stop the call, never silently switch the guard off.
    """
    from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

    if trade_repo_root() is None:
        return None
    ensure_trade_stack_path()
    from trade_integrations.execution.enforce import assert_direct_order_tool_allowed

    try:
        assert_direct_order_tool_allowed(
            tool_name=name,
            session_kind=str(session_config.get("session_kind") or ""),
            autonomous_agent_id=str(session_config.get("autonomous_agent_id") or ""),
        )
    except PermissionError as exc:
        return json.dumps({"status": "error", "error": str(exc)})
    return None


def after_tool_result(
    session_id: str, call_id: str, name: str, result: str, status: str, emit
) -> str:
    """Sync news-scenario state, record provenance, and return the citation to append ('' if none)."""
    if not session_id:
        return ""
    from src.session.news_scenario_session import sync_news_scenario_session_from_tool_result

    sync_news_scenario_session_from_tool_result(session_id, name, result)
    try:
        from src.provenance.hook import record_tool_result

        source = record_tool_result(session_id, tool=name, raw=result, status=status, tool_call_id=call_id)
        if not source:
            return ""
        emit("provenance.source", {"source": source.to_dict()})
    except Exception:
        # An audit-trail gap must be visible; the turn itself never depends on it.
        logger.warning("provenance not recorded for tool %s", name, exc_info=True)
        return ""
    return f"\n\n[Source: [[{source.ref_id}|{source.display_name}]]]" if status == "ok" else ""


def emit_iteration(iteration: int, max_iterations: int, session_id: str) -> None:
    """Report a ReAct iteration to Trade's observability, when Trade is importable."""
    try:
        from trade_integrations.observability.hooks import emit_react_iteration
    except ImportError:
        return
    emit_react_iteration(iteration=iteration, max_iterations=max_iterations, session_id=session_id)


def first_answer_guard(pacing: Any, state: Any) -> Continue | None:
    """Refuse a first answer that used no tool on a turn that requires one (an operator retry).

    Bounded to one forced round. A second tool-less answer is replaced by an honest failure notice:
    a model can satisfy "answer again" by narrating invented tool results, so no text check is trusted.
    """
    if not state.final_content:
        return None
    if state.awaiting_forced_retry:
        state.awaiting_forced_retry = False
        state.trace.write({"type": "forced_tool_call_retry_exhausted", "iter": state.current_iter})
        _withdraw_draft(state)
        state.final_content = _UNVERIFIED_ANSWER
        state.released_fallback = True
        state.released_fallback_reason = "final answer withheld: a required tool call never happened"
        state.stream.emit(vocabulary.ITEM_DELTA, {
            "kind": vocabulary.TEXT_DELTA, "delta": state.final_content,
            "iter": state.current_iter, "phase": "final",
        })
        pacing._release(state, stream_finish=False)
        return None
    if state.iteration != 1:
        return None
    from src.trade.hub_bridge import requires_first_answer_tool_call

    if not requires_first_answer_tool_call(state.user_message, state.session_config):
        return None
    state.awaiting_forced_retry = True
    state.trace.write({"type": "forced_tool_call_retry", "iter": state.current_iter})
    _withdraw_draft(state)
    pacing.conversation.append_assistant(
        state.view.messages, {"role": "assistant", "content": state.final_content}, phase="commentary"
    )
    pacing.conversation.inject(state.view.messages, _FIRST_ANSWER_DIRECTIVE)
    state.final_content = ""
    return Continue.NEXT


def _withdraw_draft(state: Any) -> None:
    if state.stream.streamed_chars:
        state.stream.emit(vocabulary.ITEM_DELTA, {
            "kind": vocabulary.TEXT_RESET, "iter": state.current_iter, "reason": "tool_call_required",
        })
