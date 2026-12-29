"""Channel messages have their credentials masked where they are built (Trade D733).

Fake senders and made-up secrets only: nothing here reaches a chat service.
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace

from src.channels import delivery
from src.channels.bus.events import OutboundMessage
from src.channels.pairing import format_pairing_reply

_SECRET = "SENTINELkey0123456789"
_ERROR = f"Channel runtime error: HTTPError: 401 for url https://api.example.com/q?api_key={_SECRET}"


def test_message_content_is_masked_once_and_stays_masked() -> None:
    msg = OutboundMessage("slack", "C1", _ERROR)
    assert _SECRET not in msg.content and "api.example.com/q" in msg.content
    assert replace(msg, reply_to="1").content == msg.content


def test_a_direct_send_is_masked(monkeypatch) -> None:
    sent = []

    async def post(client, chat_id, content):
        sent.append(content)
        return 1

    monkeypatch.setattr(delivery, "_discord", post)
    config = SimpleNamespace(token="fake", proxy=None)
    asyncio.run(delivery.send_text(OutboundMessage("discord", "1", _ERROR), config))
    assert len(sent) == 1 and _SECRET not in sent[0]


def test_a_pairing_code_is_left_alone() -> None:
    reply = format_pairing_reply("ABCD-2345")
    assert OutboundMessage("telegram", "1", reply).content == reply
