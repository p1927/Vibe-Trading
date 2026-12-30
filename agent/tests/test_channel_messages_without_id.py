"""Messages that used to carry no platform id are delivered once (Trade D923)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from src.channels.bus.queue import MessageBus


def _run(*coroutines: Any) -> None:
    async def scenario() -> None:
        for coroutine in coroutines:
            await coroutine

    asyncio.run(scenario())


def test_legacy_websocket_frame_id_is_kept() -> None:
    from src.channels.websocket import _legacy_frame_id

    assert _legacy_frame_id('{"content": "buy", "turn_id": "t1"}') == "t1"
    assert _legacy_frame_id('{"content": "buy", "message_id": "m1"}') == "m1"
    assert _legacy_frame_id('{"content": "buy"}') is None
    assert _legacy_frame_id("buy 1 lot") is None
    assert _legacy_frame_id("{not json") is None


def test_napcat_join_notice_replayed_once(monkeypatch: pytest.MonkeyPatch) -> None:
    from src.channels.napcat import NapcatChannel

    bus = MessageBus()
    channel = NapcatChannel({"enabled": True, "allow_from": ["*"], "welcome_new_members": True}, bus)

    async def name(*args: Any) -> str:
        return "Bob"

    monkeypatch.setattr(channel, "_lookup_member_name", name)
    notice = {"notice_type": "group_increase", "group_id": 1, "user_id": 2, "time": 1700000000}
    _run(channel._on_notice(notice), channel._on_notice(dict(notice)))
    assert bus.inbound_size == 1
    _run(channel._on_notice({**notice, "time": 1700000500}))  # left and joined again
    assert bus.inbound_size == 2


def test_dingtalk_without_msg_id_uses_the_stream_frame_id(monkeypatch: pytest.MonkeyPatch) -> None:
    from src.channels import dingtalk

    chatbot = SimpleNamespace(
        text=SimpleNamespace(content="buy 1 lot"), extensions={}, message_type="text", image_content=None,
        rich_text_content=None, sender_staff_id="u1", sender_id="u1", sender_nick="A", message_id=None)
    monkeypatch.setattr(dingtalk, "ChatbotMessage", SimpleNamespace(from_dict=lambda data: chatbot))
    monkeypatch.setattr(dingtalk, "AckMessage", SimpleNamespace(STATUS_OK=200))
    bus = MessageBus()
    channel = dingtalk.DingTalkChannel({"client_id": "c", "client_secret": "s", "allow_from": ["*"]}, bus)
    handler = dingtalk.VibeTradingDingTalkHandler(channel)
    handler.channel = channel
    frame = SimpleNamespace(data={"conversationType": "1"}, headers=SimpleNamespace(message_id="frame-1"))

    async def scenario() -> None:
        for _ in range(2):
            await handler.process(frame)
        await asyncio.gather(*list(channel._background_tasks))

    asyncio.run(scenario())
    assert bus.inbound_size == 1


def test_mochat_recut_batch_keeps_only_new_entries(tmp_path: Path) -> None:
    from src.channels.mochat import MochatBufferedEntry, MochatChannel

    path = tmp_path / "seen.json"
    entries = [MochatBufferedEntry(raw_body=f"order {i}", author="u", message_id=f"m{i}") for i in (1, 2, 3)]

    def channel(bus: MessageBus) -> Any:
        adapter = MochatChannel({"enabled": True, "allow_from": ["*"]}, bus)
        return adapter

    first = MessageBus(path)
    _run(channel(first)._dispatch_entries("p1", "panel", entries[:2], False))
    after_restart = MessageBus(path)
    adapter = channel(after_restart)
    _run(adapter._dispatch_entries("p1", "panel", entries[:1], False),
         adapter._dispatch_entries("p1", "panel", entries, False))
    assert after_restart.inbound_size == 1
    content = after_restart.inbound.get_nowait().content
    assert "order 3" in content and "order 1" not in content and "order 2" not in content
