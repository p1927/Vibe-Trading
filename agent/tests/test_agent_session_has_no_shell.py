"""An agent's own session never gets a shell: a local command can POST to the approve, resume and halt-clear
routes, which trust a loopback caller, so the model could approve its own plan or lift its own halt."""

from __future__ import annotations

import pytest

from src.agent.tools import ToolRegistry
from src.tools import ToolPolicy
from src.config.accessor import get_env_config
from src.session.autonomous_agent_profile import filter_registry_for_autonomous_agent

pytestmark = pytest.mark.unit

_AGENT = {"session_kind": "autonomous_agent", "autonomous_agent_id": "aa_x"}


class _Tool:
    def __init__(self, name: str) -> None:
        self.name = name


def _registry() -> ToolRegistry:
    registry = ToolRegistry(policy=ToolPolicy.from_config(get_env_config()))
    for name in ("bash", "background_run", "cancel_background", "backtest", "run_desk", "get_quote"):
        registry.register(_Tool(name))
    return registry


@pytest.mark.parametrize("config", [_AGENT, {**_AGENT, "turn_kind": "research"}], ids=["chat turn", "scheduled turn"])
def test_an_agent_session_turn_has_no_shell(config) -> None:
    names = set(filter_registry_for_autonomous_agent(_registry(), config)._tools)
    assert not names & {"bash", "background_run", "cancel_background", "backtest", "run_desk"}  # no code either


def test_another_session_keeps_the_shell_the_operator_enabled() -> None:
    assert "bash" in filter_registry_for_autonomous_agent(_registry(), {})._tools
