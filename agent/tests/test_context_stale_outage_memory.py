"""Recall flags an old outage-shaped note as unverified (.claude/backlog/items/2026-08-29-autonomous-agent-retry-fix-not-live-effective.md).

The write guard refuses new ones; this covers notes the user wrote or that predate the guard.
"""

from __future__ import annotations

from datetime import timedelta
from pathlib import Path

import pytest

from src.memory import store as memory_store
from src.memory.recall import recall_block
from src.memory.store import MemoryStore


@pytest.mark.parametrize(
    ("name", "age", "flagged"),
    [
        ("OpenAlgo backend NameError still active", timedelta(hours=3), True),
        ("OpenAlgo backend NameError still active", timedelta(seconds=60), False),
        ("short strangle sizing preference", timedelta(hours=3), False),
    ],
)
def test_recall_wrapper(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, age: timedelta, flagged: bool) -> None:
    store = MemoryStore(tmp_path)
    now = memory_store.utc_now()
    with monkeypatch.context() as patched:
        patched.setattr(memory_store, "utc_now", lambda: now - age)
        store.save(name, "body text", "context", source="user")
    block = recall_block(store, name, new_session=False)
    assert name in block
    assert ("UNVERIFIED" in block) is flagged
