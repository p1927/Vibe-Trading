"""A failed autonomous turn (model quota, provider outage) reaches the owner's error list, not only the chat."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from src.session import service_hooks
from src.session.models import AttemptStatus

_ISSUE = "trade_integrations.autonomous_agents.agent_issues.emit_agent_issue"


def _run(session_config: dict, status: AttemptStatus) -> list:
    raised: list = []

    async def nothing(*_args, **_kwargs) -> None:
        return None

    session = SimpleNamespace(session_id="s1", config=session_config)
    attempt = SimpleNamespace(status=status, error="429 rate limit: quota exhausted", turn_kind="research",
                              attempt_id="a1", prompt="", summary="", guard_retry=False)
    service = SimpleNamespace(store=SimpleNamespace(thread_log=lambda _s: SimpleNamespace(turn_items=lambda _a: [])),
                              event_bus=None)
    with patch(_ISSUE, side_effect=lambda agent, event, detail=None, level="warn": raised.append((agent, event, detail, level))), patch.object(
        service_hooks, "clear_agent_streaming"
    ), patch.object(service_hooks, "drain_pending_post_execution", nothing), patch.object(
        service_hooks, "maybe_widget_guard"
    ), patch.object(service_hooks, "run_resend_guards", nothing):
        asyncio.run(service_hooks.after_attempt(service, session, attempt))
    return raised


def test_a_failed_autonomous_turn_raises_an_agent_issue() -> None:
    [(agent, event, detail, level)] = _run({"autonomous_agent_id": "aa_q"}, AttemptStatus.FAILED)
    assert (agent, event) == ("aa_q", "agent_turn_failed")
    assert "quota" in detail["error"] and detail["turn_kind"] == "research"
    # only an error-level event opens an issue on the owner's list (D365), and its summary must name the cause
    assert level == "error" and "aa_q" in detail["message"] and "quota" in detail["message"]


@pytest.mark.parametrize("config, status", [({}, AttemptStatus.FAILED),
                                            ({"autonomous_agent_id": "aa_q"}, AttemptStatus.COMPLETED)])
def test_a_chat_session_or_a_completed_turn_raises_none(config, status) -> None:
    assert _run(config, status) == []


@pytest.mark.parametrize(
    ("guard_retry", "tools", "decided_at", "told"),
    [
        (True, set(), "2026-12-30T01:00:00+00:00", True),  # the retry decided nothing either
        (False, {"record_autonomous_decision"}, "2026-12-30T01:00:00+00:00", True),  # the call failed
        (True, {"record_autonomous_decision"}, "2026-12-30T03:00:00+00:00", False),
        (False, set(), "2026-12-30T01:00:00+00:00", False),  # a retry is about to run
    ],
)
def test_a_completed_turn_that_recorded_no_decision_is_said(guard_retry, tools, decided_at, told) -> None:
    """A malformed reply left the card showing the previous HOLD as if it were this turn's."""
    raised: list = []

    async def nothing(*_args, **_kwargs) -> None:
        return None

    config = {"autonomous_agent_id": "aa_q", "session_kind": "autonomous_agent"}
    attempt = SimpleNamespace(status=AttemptStatus.COMPLETED, error=None, turn_kind="research", attempt_id="a1",
                              prompt="", summary="Looks fine, holding.", guard_retry=guard_retry,
                              created_at="2026-12-30T02:00:00+00:00")
    items = [SimpleNamespace(type="tool_result", get=lambda _k, n=name: n) for name in tools]
    service = SimpleNamespace(store=SimpleNamespace(thread_log=lambda _s: SimpleNamespace(turn_items=lambda _a: items)),
                              event_bus=None)
    record = {"id": "aa_q", "status": "running", "last_decision": {"at_wall_clock": decided_at}}
    with patch(_ISSUE, side_effect=lambda agent, event, detail=None, level="warn": raised.append((event, level))), patch(
        "trade_integrations.autonomous_agents.store.get_agent", return_value=record
    ), patch.object(service_hooks, "clear_agent_streaming"), patch.object(
        service_hooks, "drain_pending_post_execution", nothing
    ), patch.object(service_hooks, "maybe_widget_guard"), patch.object(service_hooks, "run_resend_guards", nothing):
        asyncio.run(service_hooks.after_attempt(service, SimpleNamespace(session_id="s1", config=config), attempt))
    assert raised == ([("agent_turn_no_decision", "error")] if told else [])
