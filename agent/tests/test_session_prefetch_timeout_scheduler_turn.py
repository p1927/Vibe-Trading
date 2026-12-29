"""A prefetch timeout must fail a scheduler turn, not run it without its context.

``[agent_context]`` is a scheduler turn's only copy of the agent's learning and progress. When the
prefetch times out the turn used to carry on with ``research_context=""``: the agent decided blind
and the session looked healthy. A chat turn still runs without the optional research block.
The prefetch runs inside the attempt, so a raise here fails the attempt before the agent starts.
"""

from __future__ import annotations

import asyncio

import pytest

from src.session import service_hooks


class _TimeoutAsyncio:
    """``asyncio`` whose ``wait_for`` times out at once (the real clamp is >= 5 s)."""

    def __getattr__(self, name):
        return getattr(asyncio, name)

    @staticmethod
    async def wait_for(awaitable, timeout=None):
        awaitable.close()
        raise asyncio.TimeoutError


def _prefetch(monkeypatch: pytest.MonkeyPatch, session_config: dict) -> str:
    monkeypatch.setattr(service_hooks, "asyncio", _TimeoutAsyncio())
    return asyncio.run(service_hooks.prefetch_with_timeout(None, "s1", "hello", session_config))


def test_scheduler_turn_fails_when_prefetch_times_out(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(RuntimeError, match="prefetch timed out"):
        _prefetch(monkeypatch, {"session_kind": "autonomous_agent", "turn_kind": "bootstrap"})


def test_chat_turn_still_runs_without_the_research_block(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _prefetch(monkeypatch, {}) == ""
