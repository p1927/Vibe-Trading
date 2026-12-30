"""A SQLite store of trading state is never read as new when it was emptied.

SQLite opens a zero-length file as a fresh database, so a truncated store would answer "no jobs, no accounts, no
orders". A new store is therefore born non-empty under its real name (built aside, then linked), and a zero-length
file found there is damage.
"""

from __future__ import annotations

import os
import sqlite3
import uuid
from contextlib import closing
from pathlib import Path


class EmptyStoreError(RuntimeError):
    """The store file exists with no bytes in it."""


def ensure_sqlite_store(path: str | Path) -> None:
    """Call before a writable ``sqlite3.connect``. Creates a missing store (mode 0600); raises on an empty one.

    Raises:
        EmptyStoreError: ``path`` is a zero-length file.
    """
    if str(path) == ":memory:":
        return
    path = Path(path)
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            tmp.touch(mode=0o600)
            with closing(sqlite3.connect(tmp)) as db:
                db.execute("CREATE TABLE born(x)")
                db.execute("DROP TABLE born")  # the file keeps its header pages
            try:
                os.link(tmp, path)
            except FileExistsError:
                pass  # another process created it first
        finally:
            tmp.unlink(missing_ok=True)
        size = path.stat().st_size
    if size == 0:
        raise EmptyStoreError(
            f"{path} is empty (truncated or half-created): restore it from a backup, or delete it to start anew"
        )
