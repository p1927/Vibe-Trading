"""Fork-only compaction-policy helpers used by ``src/agent/loop.py`` (an upstream file).

Kept in a sidecar module — pure, self-contained functions/constants only —
so upstream's loop.py only carries single-line calls into here instead of
this logic being spliced into its compaction machinery. Functions that are
entangled with loop.py's own module-level lazy-constant system
(``_override``/``_token_threshold``, both upstream's own mechanism) stay in
loop.py rather than being awkwardly injected across this boundary.

Protected results are never microcompacted, except for the read-only polls in
``SUPERSEDABLE_TOOL_NAMES``: those keep only the latest successful result per
(tool name, arguments); older repeats are cleared like unprotected results.
"""

from __future__ import annotations

import json

#: Tools whose results must survive microcompact even past KEEP_RECENT —
#: e.g. autonomous-agent status/decision tools the model needs to keep
#: referencing across many iterations of a long-running run.
PROTECTED_TOOL_NAMES = frozenset(
    {
        "get_autonomous_agent_status",
        "get_autonomous_market_feedback",
        "get_research_status",
        "get_options_trade_widget",
        "get_stock_trade_widget",
        "record_autonomous_decision",
        "execute_autonomous_basket",
        "stop_autonomous_agents",
        "get_us_quote",
        "get_stock_browse",
        "place_order",
        "set_agent_watch_spec",
    }
)

#: Protected read-only polls: a newer identical call makes the older result
#: obsolete. Mutating and audit tools must never be added here.
SUPERSEDABLE_TOOL_NAMES = frozenset(
    {
        "get_autonomous_agent_status",
        "get_autonomous_market_feedback",
        "get_research_status",
        "get_options_trade_widget",
        "get_stock_trade_widget",
        "get_us_quote",
        "get_stock_browse",
    }
)


def _matches_tool(name: str | None, names: frozenset[str]) -> bool:
    """True when ``name`` is one of ``names``, bare or behind a ``<server>_`` prefix."""
    if not name:
        return False
    return name in names or any(name.endswith(f"_{n}") for n in names)


def is_protected_tool(name: str | None) -> bool:
    return _matches_tool(name, PROTECTED_TOOL_NAMES)


def is_supersedable_tool(name: str | None) -> bool:
    return _matches_tool(name, SUPERSEDABLE_TOOL_NAMES)


def is_failed_poll(content: object) -> bool:
    """True when a poll result reports a failure, also inside an MCP envelope.

    ``MCPRemoteTool`` returns ``{"status": "ok", "text": ...}`` for any call
    that did not raise, so the server's own failure is only visible in
    ``text``: JSON with ``error``/``status``, or a plain ``Error ...`` string.
    """
    try:
        data = json.loads(content)
    except (ValueError, TypeError):
        return str(content).lstrip().startswith("Error")
    if not isinstance(data, dict):
        return False
    status = str(data.get("status") or "").strip().casefold()
    if status in {"error", "failed", "failure", "cancelled", "canceled"}:
        return True
    if data.get("error") or data.get("ok") is False or data.get("success") is False:
        return True
    text = data.get("text")
    return isinstance(text, str) and is_failed_poll(text)


def assistant_tool_batch_end(body: list, assistant_idx: int) -> int:
    """Return index after the last tool result following an assistant tool_call message."""
    j = assistant_idx + 1
    while j < len(body) and body[j].get("role") == "tool":
        j += 1
    return j


def adjust_cut_idx_for_tool_batches(body: list, cut_idx: int) -> int:
    """Keep assistant tool_call batches intact in the preserved tail when compacting."""
    if not body:
        return cut_idx
    cut_idx = max(0, min(cut_idx, len(body)))
    for i in range(cut_idx - 1, -1, -1):
        msg = body[i]
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            batch_end = assistant_tool_batch_end(body, i)
            if i < cut_idx < batch_end:
                cut_idx = i
            break
        if msg.get("role") != "tool":
            break
    while 0 < cut_idx < len(body) and body[cut_idx].get("role") == "tool":
        cut_idx += 1
    return cut_idx
