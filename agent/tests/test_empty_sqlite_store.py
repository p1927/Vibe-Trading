"""A zero-length trading store is damage, never a fresh one."""

from __future__ import annotations

import pytest

from src.core.sqlite_store import EmptyStoreError, ensure_sqlite_store
from src.paper.ledger import Ledger
from src.scheduled_research.store import ScheduledResearchJobStore
from src.scheduling._queue_db import open_queue


def test_new_store_is_born_non_empty_and_private(tmp_path):
    path = tmp_path / "s.db"
    ensure_sqlite_store(path)
    assert path.stat().st_size > 0 and path.stat().st_mode & 0o777 == 0o600
    assert [p.name for p in tmp_path.iterdir()] == ["s.db"]


def test_emptied_stores_raise(tmp_path):
    path = tmp_path / "s.db"
    path.touch()
    with pytest.raises(EmptyStoreError):
        ScheduledResearchJobStore(path).load()
    with pytest.raises(EmptyStoreError), Ledger.open(path):
        pass
    with pytest.raises(EmptyStoreError), open_queue(path, "", 1):
        pass
    assert path.stat().st_size == 0
