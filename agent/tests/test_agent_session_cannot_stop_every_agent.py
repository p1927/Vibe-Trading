"""An agent's session reads news and web text, so it must not hold a call that ends every agent."""

from types import SimpleNamespace

import pytest

from src.tools import mcp


def _tool(remote_name: str, session_id: str) -> mcp.MCPRemoteTool:
    spec = SimpleNamespace(local_name=remote_name, remote_name=remote_name, description="", parameters={})
    return mcp.MCPRemoteTool(SimpleNamespace(), spec, default_session_id=session_id)


@pytest.fixture(autouse=True)
def _one_agent(monkeypatch):
    monkeypatch.setattr(
        "trade_integrations.autonomous_agents.store.find_agent_by_vibe_session",
        lambda session_id: {"id": "aa_1", "status": "running"} if session_id == "agent-session" else None,
    )


def test_an_agent_session_cannot_stop_every_agent():
    with pytest.raises(PermissionError):
        _tool("stop_autonomous_agents", "agent-session")._as_own_agent({})


def test_a_persons_chat_still_can():
    assert _tool("stop_autonomous_agents", "my-chat")._as_own_agent({}) == {}
