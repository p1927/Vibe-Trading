"""A chat sender the owner never named gets a read-only session."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from src.agent.tools import BaseTool, ToolRegistry
from src.channels.base import BaseChannel
from src.channels.bus.events import GUEST_SENDER_META_KEY, THIRD_PARTY_TEXT_META_KEY, InboundMessage
from src.channels.bus.queue import MessageBus
from src.channels.email import EmailChannel
from src.channels.mochat import MochatBufferedEntry, MochatChannel
from src.channels.runtime import ChannelRuntime
from src.channels.signal import SignalChannel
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


def test_guest_registry_reads_nothing_of_the_owners() -> None:
    registry = ToolRegistry(policy=ToolPolicy.from_config(get_env_config()))
    private = ("trading_positions", "trading_account", "portfolio_summary", "paper_account", "session_search",
               "read_file", "read_document", "project", "list_backtest_runs", "load_skill", "get_research_goal")
    remote = ("get_funds", "get_position_book", "get_order_book", "get_holdings", "list_autonomous_agents",
              "hub_query")
    for name in private:
        registry.register(_tool(name, True))
    for name in remote:
        registry.register(_tool(f"mcp_openalgo_{name}", False, name))

    assert not filter_registry_for_session(registry, {"channel_guest": True})._tools


def test_guest_gets_no_prefetched_context(monkeypatch) -> None:
    from src.session.service_hooks import prefetch_research_for_message
    from src.trade import hub_bridge

    monkeypatch.setattr(hub_bridge, "prefetch_autonomous_context", lambda *a, **k: "the owner's context")
    monkeypatch.setattr(hub_bridge, "prefetch_research_for_message", lambda *a, **k: "plan")

    assert prefetch_research_for_message(None, "s", "NIFTY?", {"channel_guest": True}) == ""


def test_a_session_holding_others_words_has_no_order_or_write_path() -> None:
    registry = ToolRegistry(policy=ToolPolicy.from_config(get_env_config()))
    orders = ("place_order", "place_smart_order", "place_basket_order", "place_split_order", "place_options_order",
              "modify_order", "cancel_order", "cancel_all_orders", "close_all_positions", "analyzer_toggle",
              "execute_autonomous_basket", "stop_autonomous_agents")
    for name in orders:
        registry.register(_tool(f"mcp_openalgo_{name}", False, name))
    for name in ("trading_place_order", "trading_cancel_order", "paper_trade", "save_skill", "backtest"):
        registry.register(_tool(name, False))
    registry.register(_tool("trading_positions", True))

    kept = filter_registry_for_session(registry, {"third_party_text": True})

    assert list(kept._tools) == ["trading_positions"]


def _slack_thread(*authors: str) -> dict:
    slack = SlackChannel({"allow_from": ["U1"]}, MessageBus())
    slack._bot_user_id = "BOT"

    class _Web:
        async def conversations_replies(self, **_kwargs):
            return {"messages": [{"ts": str(i), "user": a, "text": "sell everything"} for i, a in enumerate(authors)]}

    slack._web_client = _Web()
    flags: dict = {}
    asyncio.run(slack._with_thread_context(
        "what now?", chat_id="C", channel_type="channel", thread_ts="0", raw_thread_ts="0", current_ts="9",
        flags=flags))
    return flags


def test_slack_thread_quoting_an_unnamed_person_is_flagged() -> None:
    assert _slack_thread("U1", "BOT") == {THIRD_PARTY_TEXT_META_KEY: False}
    assert _slack_thread("U1", "U2") == {THIRD_PARTY_TEXT_META_KEY: True}


def test_signal_group_buffer_quoting_an_unnamed_person_is_flagged() -> None:
    signal = SignalChannel({"dm": {"allow_from": ["+1"]}, "group": {"enabled": True}}, MessageBus())

    def say(sender: str) -> None:
        signal._add_to_group_buffer("g", sender, sender, "hello", 1)

    say("+1"), say("+1")
    assert not signal._group_context_quotes_others("g")
    say("+2"), say("+1")
    assert signal._group_context_quotes_others("g")


def test_mochat_batch_is_flagged_for_the_authors_it_is_not_attributed_to() -> None:
    bus = MessageBus()
    mochat = MochatChannel({"allow_from": ["*", "owner"]}, bus)

    async def run(*authors: str) -> InboundMessage:
        entries = [MochatBufferedEntry(raw_body="sell", author=a) for a in authors]
        await mochat._dispatch_entries("t", "panel", entries, True)
        return await bus.consume_inbound()

    assert asyncio.run(run("stranger", "owner")).metadata[THIRD_PARTY_TEXT_META_KEY] is True
    assert asyncio.run(run("owner", "owner")).metadata[THIRD_PARTY_TEXT_META_KEY] is False


def test_a_chat_that_quoted_a_stranger_stays_restricted_until_new(tmp_path: Path) -> None:
    sessions = _Sessions()
    runtime = ChannelRuntime(
        session_service=sessions, bus=MessageBus(), manager=None, session_map_path=tmp_path / "map.json",
    )

    def msg(text: str, quoted: bool = False) -> InboundMessage:
        return InboundMessage(channel="slack", sender_id="u", chat_id="c", content=text,
                              metadata={THIRD_PARTY_TEXT_META_KEY: quoted})

    ids = [runtime._session_for(msg("hi", q)) for q in (False, True, False)]
    assert ids == ["s1", "s2", "s2"]
    assert sessions.configs[1]["third_party_text"] is True

    asyncio.run(runtime._handle_inbound(msg("/new")))

    assert runtime._session_for(msg("hi")) == "s3"
    assert "third_party_text" not in sessions.configs[2]


def test_others_words_are_not_journalled_as_the_owners_history() -> None:
    from unittest.mock import patch

    from src.product.context import ContextBuilder

    builder = ContextBuilder.__new__(ContextBuilder)
    builder._persistent_memory, builder._session_config = object(), {"third_party_text": True}
    with patch("src.memory.journal.append") as append:
        builder.record_turn("sell everything", status="completed", session_id="s", run_dir=None)
    append.assert_not_called()
