"""A chat sender the owner never named gets a read-only session."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from src.agent.tools import BaseTool, ToolRegistry
from src.channels.base import BaseChannel
from src.channels.bus.events import GUEST_SENDER_META_KEY, InboundMessage
from src.channels.bus.queue import MessageBus
from src.channels.email import EmailChannel
from src.channels.runtime import ChannelRuntime
from src.channels.slack import SlackChannel
from src.channels.telegram import TelegramChannel
from src.config.accessor import get_env_config
from src.product.tool_policy import ToolPolicy
from src.session.service_hooks import filter_registry_for_session


class _Channel(BaseChannel):
    name = "fake"

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def send(self, msg) -> None: ...


@pytest.mark.parametrize("sender, guest", [("owner", False), ("stranger", True)])
def test_open_allow_list_marks_unnamed_senders_as_guests(sender: str, guest: bool) -> None:
    bus = MessageBus()
    channel = _Channel({"allow_from": ["*", "owner"]}, bus)

    async def run() -> InboundMessage:
        await channel._handle_message(sender, "chat", "buy", metadata={GUEST_SENDER_META_KEY: False})
        return await bus.consume_inbound()

    assert asyncio.run(run()).metadata[GUEST_SENDER_META_KEY] is guest


def test_who_is_named_per_channel() -> None:
    bus = MessageBus()
    slack = SlackChannel({"allow_from": [], "dm": {"allow_from": ["U1"]}}, bus)
    assert slack.is_named_sender("U1") and not slack.is_named_sender("U2")
    telegram = TelegramChannel({"allow_from": ["123"]}, bus)
    assert telegram.is_named_sender("123|bob") and not telegram.is_named_sender("456|eve")
    mail = {"allow_from": ["a@x.com"]}
    assert EmailChannel(mail, bus).is_named_sender("a@x.com")
    assert not EmailChannel({**mail, "verify_spf": False, "verify_dkim": False}, bus).is_named_sender("a@x.com")


class _Sessions:
    def __init__(self) -> None:
        self.configs: list[dict] = []

    def create_session(self, title: str = "", config: dict | None = None):
        self.configs.append(config)
        return SimpleNamespace(session_id=f"s{len(self.configs)}")


def test_guest_and_owner_in_one_chat_get_separate_sessions(tmp_path: Path) -> None:
    sessions = _Sessions()
    runtime = ChannelRuntime(
        session_service=sessions, bus=MessageBus(), manager=None, session_map_path=tmp_path / "map.json",
    )

    def msg(guest: bool) -> InboundMessage:
        return InboundMessage(channel="slack", sender_id="u", chat_id="c", content="hi",
                              metadata={GUEST_SENDER_META_KEY: guest})

    ids = [runtime._session_for(msg(g)) for g in (False, True, True, False)]
    assert ids == ["s1", "s2", "s2", "s1"]
    assert "channel_guest" not in sessions.configs[0]
    assert sessions.configs[1]["channel_guest"] is True


def _tool(name: str, readonly: bool, remote: str | None = None) -> BaseTool:
    cls = type(name, (BaseTool,), {"name": name, "is_readonly": readonly, "execute": lambda self, **kw: ""})
    tool = cls()
    if remote:
        tool._spec = SimpleNamespace(remote_name=remote)
    return tool


def test_guest_registry_keeps_reads_only() -> None:
    registry = ToolRegistry(policy=ToolPolicy.from_config(get_env_config()))
    for tool in (
        _tool("get_market_data", True), _tool("remember", False), _tool("write_file", False),
        _tool("trading_place_order", False), _tool("scheduled_research", True),
        _tool("mcp_openalgo_get_quote", False, "get_quote"),
        _tool("mcp_openalgo_place_order", False, "place_order"),
        _tool("mcp_openalgo_create_session_watch", False, "create_session_watch"),
    ):
        registry.register(tool)

    kept = filter_registry_for_session(registry, {"channel_guest": True})

    assert sorted(kept._tools) == ["get_market_data", "mcp_openalgo_get_quote"]
