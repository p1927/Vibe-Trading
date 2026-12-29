"""Compaction policy: tool-batch-aware tail cuts and protected tool results (D220)."""

from __future__ import annotations

import json
from typing import Any

import pytest

from src.agent.compaction_policy import adjust_cut_idx_for_tool_batches
from src.session import compaction_ops


def test_adjust_cut_idx_keeps_tool_batch_in_tail() -> None:
    body = [
        {"role": "user", "content": "old"},
        {
            "role": "assistant",
            "content": "parallel reads",
            "tool_calls": [{"id": "c1", "function": {"name": "a"}}],
        },
        {"role": "tool", "tool_call_id": "c1", "content": '{"status":"ok"}'},
        {"role": "tool", "tool_call_id": "c2", "content": '{"status":"ok"}'},
    ]
    # Cut between assistant and first tool result would orphan tools
    assert adjust_cut_idx_for_tool_batches(body, 2) == 1


def _call(call_id: str, name: str, args: str, content: str) -> list[dict[str, Any]]:
    return [
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": call_id, "function": {"name": name, "arguments": args}}],
        },
        {"role": "tool", "tool_call_id": call_id, "name": name, "content": content},
    ]


def test_microcompact_keeps_only_latest_identical_protected_poll() -> None:
    big = "x" * 5_000
    messages: list[dict[str, Any]] = []
    for i in range(10):
        messages += _call(f"s{i}", "mcp_get_research_status", '{"id": 1}', big)
    messages += _call("other", "get_us_quote", '{"symbol": "A"}', big)
    messages += _call("other2", "get_us_quote", '{"symbol": "B"}', big)
    messages += _call("o1", "place_order", "{}", big)
    messages += _call("o2", "place_order", "{}", big)
    # A later failed poll must not evict the last good result.
    messages += _call("err", "mcp_get_research_status", '{"id": 1}', '{"status": "error"}')
    for i in range(compaction_ops.KEEP_RECENT):
        messages += _call(f"u{i}", "read_file", f'{{"p": {i}}}', big)

    compaction_ops._microcompact(messages)

    kept = [m["tool_call_id"] for m in messages if m.get("content") == big]
    assert kept == ["s9", "other", "other2", "o1", "o2", "u0", "u1", "u2"]


@pytest.mark.parametrize(
    "server_reply",
    [
        '{"status": "error", "error": "agent not found"}',
        '{"type": "trade_plan.widget", "error": "no chain"}',
        "Error getting US quote: timeout",
    ],
)
def test_failed_mcp_poll_does_not_evict_the_last_good_result(server_reply: str) -> None:
    # MCPRemoteTool wraps every non-raising reply as status "ok" with the server's text.
    good = json.dumps({"status": "ok", "text": "x" * 5_000})
    failed = json.dumps({"status": "ok", "text": server_reply})
    name = "mcp_openalgo_get_options_trade_widget"
    messages = _call("good", name, "{}", good) + _call("bad", name, "{}", failed)
    for i in range(compaction_ops.KEEP_RECENT):
        messages += _call(f"u{i}", "read_file", f'{{"p": {i}}}', "y")

    compaction_ops._microcompact(messages)

    assert messages[1]["content"] == good
