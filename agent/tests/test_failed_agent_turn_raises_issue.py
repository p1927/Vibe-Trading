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
