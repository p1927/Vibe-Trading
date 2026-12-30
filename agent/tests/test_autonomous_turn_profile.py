"""D220: an autonomous scheduler turn gets its turn kind's fixed tool list and the agent prompt."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest

from src.product.context import ContextBuilder
from src.product.resources.memory import WorkspaceMemory
from src.product.resources.skills import SkillsLoader
from src.agent.tools import ToolRegistry
from src.session import autonomous_agent_profile as profile
from tests.scripted_llm_helpers import make_registry

_AGENT = {"session_kind": "autonomous_agent", "autonomous_agent_id": "aa_t", "agent_mode": "trade"}


class _Tool:
    def __init__(self, name: str) -> None:
        self.name = name
        self.description = f"{name} does things"
        self.parameters: dict[str, Any] = {"type": "object", "properties": {}}
        self.repeatable = False
        self.is_readonly = True

    def to_schema(self) -> dict[str, Any]:
        return {"type": "function", "function": {"name": self.name, "description": self.description, "parameters": self.parameters}}


def _registry(*names: str) -> ToolRegistry:
    reg = make_registry()
    for n in names:
        reg.register(_Tool(n))
    return reg


def _no_capability_resolver(monkeypatch) -> None:
    """Take the resolver-unavailable path (static widget/execute strip) so the test needs no trade stack."""

    def _raise() -> None:
        raise RuntimeError("no trade stack in this test")

    monkeypatch.setattr("src.trade.hub_bridge.ensure_trade_stack_path", _raise)


def test_scheduler_turn_keeps_only_its_kind_tools_in_registry_order(monkeypatch) -> None:
    _no_capability_resolver(monkeypatch)
    reg = _registry(
        "factor_analysis", "mcp_openalgo_record_autonomous_decision", "backtest", "load_skill",
        "mcp_openalgo_submit_partial_close", "mcp_openalgo_get_us_quote", "mcp_openalgo_get_order_book",
    )
    research = profile.filter_registry_for_autonomous_agent(reg, {**_AGENT, "turn_kind": "research"})
    assert list(research._tools) == [
        "mcp_openalgo_record_autonomous_decision", "load_skill",
        "mcp_openalgo_submit_partial_close", "mcp_openalgo_get_us_quote", "mcp_openalgo_get_order_book",
    ]
    watch = profile.filter_registry_for_autonomous_agent(reg, {**_AGENT, "turn_kind": "watch_report"})
    assert "mcp_openalgo_submit_partial_close" not in watch._tools  # observe: no exits/orders
    chat = profile.filter_registry_for_autonomous_agent(reg, _AGENT)  # user chat turn: all but code-running tools
    assert list(chat._tools) == [name for name in reg._tools if name != "backtest"]
    with pytest.raises(ValueError):
        profile.filter_registry_for_autonomous_agent(reg, {**_AGENT, "turn_kind": "made_up"})


def test_critical_tools_are_on_every_trading_turn_kind() -> None:
    """D54: decision, status, watches, positions and the execution/exit path are never cut."""
    critical = {"record_autonomous_decision", "get_autonomous_agent_status", "set_agent_watch_spec",
                "get_position_book", "load_skill"}
    act = {"execute_autonomous_basket", "submit_bridge_execution_intent", "submit_partial_close"}
    for kind in profile.TURN_KINDS:
        assert critical <= profile.TURN_KIND_TOOLS[kind], kind
        if kind != "watch_report":
            assert act <= profile.TURN_KIND_TOOLS[kind], kind


def test_every_listed_tool_still_exists() -> None:
    """A renamed or removed tool must fail here, not silently vanish from an agent's turn."""
    from src.tools import _discover_subclasses

    local = {cls.name for cls in _discover_subclasses()}
    mcp_dir = Path(__file__).resolve().parents[3] / "openalgo" / "mcp"
    if not mcp_dir.is_dir():
        pytest.skip("openalgo submodule not checked out; MCP tool names cannot be checked")
    mcp_src = "\n".join(p.read_text(encoding="utf-8") for p in mcp_dir.glob("*.py"))
    mcp = set(re.findall(r"^\s*(?:async\s+)?def\s+([a-z_0-9]+)\s*\(", mcp_src, re.M))
    caps = pytest.importorskip("trade_integrations.autonomous_agents.intent_capabilities")
    # a renamed web tool would slip back onto a simulation agent's chat turn; the fallback must cover each
    assert all(profile._LIVE_WEB_FALLBACK.search(n) for n in caps.LIVE_WEB_TOOLS)
    listed = set().union(caps.LIVE_WEB_TOOLS, *profile.TURN_KIND_TOOLS.values())
    assert sorted(listed - local - mcp) == []


def test_scheduler_turn_system_prompt_is_the_agent_prompt(monkeypatch) -> None:
    monkeypatch.setattr("src.trade.hub_bridge.agent_now_utc", lambda: __import__("datetime").datetime(2026, 9, 1))
    reg = _registry("load_skill", "mcp_openalgo_get_quote")
    cfg = {**_AGENT, "turn_kind": "strategy_revision"}
    prompt = ContextBuilder(reg, WorkspaceMemory(), SkillsLoader(), session_config=cfg).build_system_prompt()
    assert "autonomous trading agent" in prompt and "`strategy_revision` turn" in prompt
    assert "mcp_openalgo_get_quote" not in prompt  # no prose tool list; the schemas carry it
    assert "Request Triage" not in prompt and "Shadow Account" not in prompt  # no research-agent routing
    assert "- options-strategy:" in prompt and "- trade-journal:" not in prompt  # turn-kind skills only
    chat = ContextBuilder(reg, WorkspaceMemory(), SkillsLoader(), session_config=_AGENT).build_system_prompt()
    assert "mcp_openalgo_get_quote" not in chat  # agent chat turns drop the duplicate prose list too


@pytest.mark.parametrize("simulated", [True, False])
def test_simulation_agent_chat_turn_has_no_live_web_tool(monkeypatch, simulated) -> None:
    """A simulation agent decides on replay data; the live web (or a desk worker that browses it) is after its time."""
    store = pytest.importorskip("trade_integrations.autonomous_agents.store")
    monkeypatch.setattr(store, "get_agent", lambda _id: {"id": _id, "simulation_agent": simulated})
    web = ["web_search", "read_url", "run_desk", "mcp_openalgo_run_browser_task",
           "mcp_openalgo_run_nse_browser_mission"]
    kept = ["load_skill", "mcp_openalgo_get_nse_browser_data", "mcp_openalgo_get_hub_news"]
    chat = profile.filter_registry_for_autonomous_agent(_registry(*web, *kept), _AGENT)
    assert list(chat._tools) == (kept if simulated else [n for n in web if n != "run_desk"] + kept)


@pytest.mark.parametrize("simulated", [True, False])
def test_simulation_agent_has_no_local_tool_that_reads_today(monkeypatch, simulated) -> None:
    store = pytest.importorskip("trade_integrations.autonomous_agents.store")
    caps = pytest.importorskip("trade_integrations.autonomous_agents.intent_capabilities")
    monkeypatch.setattr(store, "get_agent", lambda _id: {"id": _id, "simulation_agent": simulated})
    today = ["get_stock_news", "sentiment", "get_market_data", "technical_indicators", "trading_quote", "backtest"]
    kept = ["load_skill", "options_payoff", "mcp_openalgo_get_option_chain"]
    chat = profile.filter_registry_for_autonomous_agent(_registry(*today, *kept), _AGENT)
    assert list(chat._tools) == (kept if simulated else [n for n in today if n != "backtest"] + kept)
    # an allow-listed name that no longer exists would hide the renamed tool from every simulation agent
    from src.tools import _discover_subclasses

    assert sorted(caps.SIM_LOCAL_TOOLS - {cls.name for cls in _discover_subclasses()}) == []


def test_a_sub_agent_of_an_agent_turn_gets_no_tool_the_turn_was_denied(monkeypatch) -> None:
    """A child's tools are projected from the registry ``spawn_agent`` holds: the narrowed one (D785)."""
    from src.tools.spawn_agent_tool import SpawnAgentTool

    store = pytest.importorskip("trade_integrations.autonomous_agents.store")
    monkeypatch.setattr(store, "get_agent", lambda _id: {"id": _id})
    full = _registry("load_skill", "backtest", "run_desk", "bash")
    full.register(SpawnAgentTool(full))
    chat = profile.filter_registry_for_autonomous_agent(full, _AGENT)

    assert sorted(chat.get("spawn_agent")._registry.tool_names) == ["load_skill", "spawn_agent"]
    assert full.get("spawn_agent")._registry is full  # another session kind's registry is left as it was
