"""A scheduled run reads web pages unwatched: no order path, no code-running tool, no skill writer."""

from __future__ import annotations

from typing import Any

from src.agent.tools import ToolRegistry
from src.config.accessor import get_env_config
from src.product.tool_policy import ToolPolicy
from src.session import service_hooks

DENIED = ["bash", "backtest", "run_desk", "trading_place_order", "mcp_openalgo_place_options_order", "paper_trade",
          "mcp_openalgo_execute_autonomous_basket", "mcp_openalgo_submit_strike_roll", "save_skill", "skill_file"]
KEPT = ["read_url", "web_search", "read_file", "write_file", "trading_positions", "mcp_openalgo_get_quote"]


class _Tool:
    def __init__(self, name: str) -> None:
        self.name, self.description, self.repeatable, self.is_readonly = name, name, False, True
        self.parameters: dict[str, Any] = {"type": "object", "properties": {}}


def _registry() -> ToolRegistry:
    registry = ToolRegistry(policy=ToolPolicy.from_config(get_env_config()))
    for name in DENIED + KEPT:
        registry.register(_Tool(name))
    return registry


def test_a_scheduled_run_keeps_its_reads_and_loses_order_code_and_skill_writing_tools() -> None:
    narrowed = service_hooks.filter_registry_for_session(_registry(), {"unattended_research": True})
    assert sorted(narrowed._tools) == sorted(KEPT)
    chat = _registry()
    assert service_hooks.filter_registry_for_session(chat, {"symbols": ["NIFTY"]}) is chat
