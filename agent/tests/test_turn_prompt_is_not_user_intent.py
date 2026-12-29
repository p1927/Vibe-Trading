"""Only what a person typed may refresh an agent's intent, never the dispatcher's own turn prompt."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest

from src.config.accessor import get_env_config
from src.product.tool_policy import ToolPolicy
from src.session import service_hooks
from src.session.events import EventBus
from src.session.service import SessionService
from src.session.store import SessionStore


@pytest.mark.parametrize("turn_kind, refreshed", [(None, 1), ("research", 0)])
def test_intent_is_refreshed_only_for_a_typed_message(tmp_path, turn_kind, refreshed) -> None:
    service = SessionService(policy=ToolPolicy.from_config(get_env_config()), store=SessionStore(tmp_path / "s"),
                             event_bus=EventBus(), runs_dir=tmp_path / "runs")
    session = service.create_session("agent")
    calls: list = []
    with patch.object(service_hooks, "maybe_refresh_agent_intent", lambda *a: calls.append(a)), \
         patch.object(service, "_start_turn", lambda *a, **k: {"message_id": "m"}):
        asyncio.run(service.send_message(session.session_id, "trade NIFTY options", turn_kind=turn_kind))
    assert len(calls) == refreshed
