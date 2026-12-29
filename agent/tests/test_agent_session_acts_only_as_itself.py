"""From an agent's own session a trading tool acts only for that agent (never another, never a live one)."""

from __future__ import annotations

import json

import pytest

from src.tools import mcp


class _Adapter:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    def call_tool(self, _name, arguments, **_kwargs):
        self.sent.append(arguments)
        return {"status": "ok"}


def _tool(name: str, session: str) -> tuple[mcp.MCPRemoteTool, _Adapter]:
    tool = object.__new__(mcp.MCPRemoteTool)
    adapter = _Adapter()
    tool._adapter, tool._default_session_id, tool.name = adapter, session, f"mcp_openalgo_{name}"
    tool._spec = type("S", (), {"remote_name": name})()
    tool.parameters = {"type": "object", "properties": {"agent_id": {"type": "string"}, "widget_id": {"type": "string"}}}
    return tool, adapter


@pytest.fixture(autouse=True)
def _agents(monkeypatch):
    agents = {"sess_paper": {"id": "aa_paper", "status": "running"}}
    monkeypatch.setattr(
        "trade_integrations.autonomous_agents.store.find_agent_by_vibe_session", lambda s, **_k: agents.get(s))


def test_naming_another_agent_is_refused_and_sends_nothing():
    tool, adapter = _tool("execute_autonomous_basket", "sess_paper")

    out = json.loads(tool.execute(widget_id="w", agent_id="aa_live"))

    assert out["status"] == "error" and "aa_paper" in out["error"] and adapter.sent == []


def test_an_omitted_agent_is_the_sessions_own():
    tool, adapter = _tool("submit_partial_close", "sess_paper")

    tool.execute(widget_id="w")

    assert adapter.sent[0]["agent_id"] == "aa_paper"


def test_an_unreadable_owner_refuses(monkeypatch):
    def broken(*_a, **_k):
        raise ValueError("record unreadable")

    monkeypatch.setattr("trade_integrations.autonomous_agents.store.find_agent_by_vibe_session", broken)
    tool, adapter = _tool("submit_roll", "sess_paper")

    assert json.loads(tool.execute(agent_id="aa_paper"))["status"] == "error" and adapter.sent == []


@pytest.mark.parametrize("name,session", [("execute_autonomous_basket", "sess_person"),
                                          ("get_autonomous_agent_status", "sess_paper")])
def test_a_persons_chat_and_reads_are_not_restricted(name, session):
    tool, adapter = _tool(name, session)

    tool.execute(agent_id="aa_live")

    assert adapter.sent[0]["agent_id"] == "aa_live"
