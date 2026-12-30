"""Adapters drop a redelivery before their side effects through the bus's one seen-id store (D306)."""

from __future__ import annotations

from pathlib import Path

from src.channels.bus.queue import MessageBus


def test_one_store_answers_adapters_and_publish_and_survives_a_restart(tmp_path: Path):
    path = tmp_path / "seen.json"
    bus = MessageBus(path)
    assert bus.delivered_before("wecom", "", "m1") is False
    assert bus.delivered_before("wecom", "", "m1") is True
    assert bus.delivered_before("qq", "", "m1") is False  # ids are per channel and scope
    assert bus.delivered_before("mochat", "session:a", "m1") is False
    assert bus.delivered_before("mochat", "session:b", "m1") is False
    assert MessageBus(path).delivered_before("wecom", "", "m1") is True


def test_a_peek_does_not_record():
    bus = MessageBus()
    assert bus.delivered_before("email", "", "7", record=False) is False
    assert bus.delivered_before("email", "", "7", record=False) is False


def test_no_adapter_keeps_its_own_seen_set():
    channels = Path(__file__).resolve().parents[1] / "src" / "channels"
    for name in ("feishu", "wecom", "weixin", "qq", "napcat", "whatsapp", "mochat", "email"):
        source = (channels / f"{name}.py").read_text(encoding="utf-8")
        for gone in ("_processed_message_ids", "_processed_ids", "_processed_uids", "_seen_set"):
            assert gone not in source, (name, gone)
        assert "delivered_before(" in source, name
