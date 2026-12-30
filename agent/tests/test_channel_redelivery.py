"""A redelivered chat message or button press reaches the agent once (Trade D920)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from typing import Any

import pytest

from tests.slack_stubs import install_slack_stubs

install_slack_stubs()

from src.channels.bus.events import InboundMessage  # noqa: E402
from src.channels.bus.queue import MessageBus  # noqa: E402


def _msg(channel: str = "telegram", chat: str = "c1", content: str = "buy 1 lot", **meta: Any) -> InboundMessage:
    return InboundMessage(channel=channel, sender_id="u1", chat_id=chat, content=content, metadata=meta)


def _publish(bus: MessageBus, *msgs: InboundMessage) -> int:
    async def scenario() -> None:
        for msg in msgs:
            await bus.publish_inbound(msg)

    asyncio.run(scenario())
    return bus.inbound_size


@pytest.mark.parametrize("key", ["message_id", "interaction_id", "callback_query_id", "event_id", "dedupe_id"])
def test_same_platform_id_is_delivered_once(key: str) -> None:
    assert _publish(MessageBus(), _msg(**{key: 7}), _msg(**{key: 7})) == 1


def test_new_commands_are_never_held_back() -> None:
    bus = MessageBus()
    delivered = _publish(
        bus,
        _msg(message_id=1, content="exit"),
        _msg(message_id=2, content="exit"),  # same words, new message
        _msg(message_id=1, chat="c2", content="exit"),  # ids are per chat
        _msg(message_id=1, channel="discord", content="exit"),
        _msg(content="exit"),  # no platform id: nothing to compare
        _msg(content="exit"),
        _msg(message_id="", content="exit"),
        _msg(message_id="", content="exit"),
    )
    assert delivered == 8


def test_a_replay_after_restart_is_dropped(tmp_path: Path) -> None:
    path = tmp_path / "inbound_seen.json"
    assert _publish(MessageBus(path), _msg(message_id=5)) == 1
    assert _publish(MessageBus(path), _msg(message_id=5)) == 0
    assert _publish(MessageBus(path), _msg(message_id=6)) == 1


def test_the_remembered_ids_are_bounded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from src.channels.bus import queue

    monkeypatch.setattr(queue, "_MAX_SEEN_INBOUND", 2)
    path = tmp_path / "seen.json"
    _publish(MessageBus(path), *[_msg(message_id=i) for i in range(1, 4)])
    assert _publish(MessageBus(path), _msg(message_id=1), _msg(message_id=3)) == 1


def test_a_damaged_or_unwritable_store_still_delivers(tmp_path: Path) -> None:
    bad = tmp_path / "seen.json"
    bad.write_text("{not json", encoding="utf-8")
    assert _publish(MessageBus(bad), _msg(message_id=1), _msg(message_id=1)) == 1
    blocker = tmp_path / "file"
    blocker.write_text("x", encoding="utf-8")
    assert _publish(MessageBus(blocker / "seen.json"), _msg(message_id=1), _msg(message_id=1)) == 1


def test_the_running_channel_runtime_keeps_ids_on_disk() -> None:
    import inspect

    from src.api import state

    assert "inbound_seen.json" in inspect.getsource(state._build_channel_runtime)


def test_slack_message_and_button_redeliveries_run_once() -> None:
    from src.channels.slack import SlackChannel

    class Client:
        async def send_socket_mode_response(self, response: Any) -> None:
            pass

    bus = MessageBus()
    channel = SlackChannel({"enabled": True, "allow_from": ["*"], "dm": {"enabled": True, "policy": "open"}}, bus)
    message = SimpleNamespace(
        type="events_api",
        envelope_id="e1",
        payload={"event": {"type": "message", "user": "U1", "channel": "D1", "channel_type": "im",
                           "text": "buy 1 lot", "ts": "1700000000.000100"}},
    )
    button = SimpleNamespace(
        type="interactive",
        envelope_id="e2",
        payload={"actions": [{"value": "yes", "action_ts": "1700000001.000200"}],
                 "user": {"id": "U1"}, "channel": {"id": "D1"}, "message": {"ts": "1700000000.000100"}},
    )

    async def scenario() -> None:
        for request in (message, message, button, button):
            await channel._on_socket_request(Client(), request)

    asyncio.run(scenario())
    assert bus.inbound_size == 2


def test_msteams_webhook_retry_runs_once(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from src.channels.msteams import MSTeamsChannel

    bus = MessageBus()
    channel = MSTeamsChannel({"enabled": True, "allow_from": ["*"]}, bus)
    monkeypatch.setattr(channel, "_is_trusted_service_url", lambda url: True)
    monkeypatch.setattr(channel, "_save_refs_locked", lambda: None)
    activity = {"type": "message", "id": "a1", "text": "buy 1 lot", "serviceUrl": "https://x.test/",
                "from": {"id": "u1"}, "recipient": {"id": "bot"},
                "conversation": {"id": "conv", "conversationType": "personal"}}

    async def scenario() -> None:
        await channel._handle_activity(activity)
        await channel._handle_activity(activity)

    asyncio.run(scenario())
    assert bus.inbound_size == 1


def test_dingtalk_redelivery_runs_once() -> None:
    from src.channels.dingtalk import DingTalkChannel

    bus = MessageBus()
    channel = DingTalkChannel({"client_id": "cid", "client_secret": "sec", "allow_from": ["*"]}, bus)

    async def scenario() -> None:
        for _ in range(2):
            await channel._on_message("buy 1 lot", "u1", "Alice", "1", None, message_id="msg-1")

    asyncio.run(scenario())
    assert bus.inbound_size == 1


def test_signal_redelivery_runs_once(monkeypatch: pytest.MonkeyPatch) -> None:
    from src.channels.signal import SignalChannel

    async def nothing(*args: Any, **kwargs: Any) -> None:
        return None

    bus = MessageBus()
    channel = SignalChannel({"enabled": True, "phone_number": "+1000", "dm": {"enabled": True, "policy": "open"}}, bus)
    monkeypatch.setattr(channel, "_check_inbound_policy", lambda **kwargs: (True, "+2000"))
    monkeypatch.setattr(channel, "_start_typing", nothing)
    data = {"message": "buy 1 lot", "timestamp": 1700000000000}

    async def scenario() -> None:
        for _ in range(2):
            await channel._handle_data_message("+2000", "+2000", dict(data), "Alice")

    asyncio.run(scenario())
    assert bus.inbound_size == 1


def test_websocket_resend_of_one_turn_runs_once(monkeypatch: pytest.MonkeyPatch) -> None:
    from src.channels.websocket import WebSocketChannel

    async def scope(*args: Any, **kwargs: Any) -> Any:
        return SimpleNamespace(metadata=lambda: {})

    async def nothing(*args: Any, **kwargs: Any) -> None:
        return None

    bus = MessageBus()
    channel = WebSocketChannel({"enabled": True, "allow_from": ["*"]}, bus, gateway=MagicMock())
    monkeypatch.setattr(channel, "_workspace_scope_or_error", scope)
    monkeypatch.setattr(channel, "_hydrate_after_subscribe", nothing)
    monkeypatch.setattr(channel, "_attach", lambda *args: None)
    monkeypatch.setattr(channel, "_workspaces", SimpleNamespace(persist_scope=lambda *args: None))
    envelope = {"type": "message", "chat_id": "chat-1", "content": "buy 1 lot", "turn_id": "t1"}

    async def scenario() -> None:
        for _ in range(2):
            await channel._dispatch_envelope(object(), "client", dict(envelope))

    asyncio.run(scenario())
    assert bus.inbound_size == 1
