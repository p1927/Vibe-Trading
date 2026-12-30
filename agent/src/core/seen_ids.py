"""Ids already acted on, so a redelivery or a re-send is recognised (the one store for both)."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from src.core.atomic_write import write_json_atomic

logger = logging.getLogger(__name__)


class SeenIds:
    """The newest ``limit`` ids, each with the reply it got, kept on disk when ``path`` is set."""

    def __init__(self, path: Path | None = None, *, limit: int = 5000) -> None:
        # ponytail: rewritten whole on each change; more than ``limit`` replayed ids would let the
        # oldest through, then move to an append-only log.
        self._path = path
        self._limit = limit
        self._ids: dict[str, Any] = self._load()

    def __contains__(self, key: str) -> bool:
        return key in self._ids

    def get(self, key: str) -> Any:
        return self._ids.get(key)

    def add(self, key: str, reply: Any = None) -> None:
        self._ids[key] = reply
        while len(self._ids) > self._limit:
            del self._ids[next(iter(self._ids))]
        self._save()

    def discard(self, key: str) -> None:
        if self._ids.pop(key, False) is not False:
            self._save()

    def _save(self) -> None:
        if self._path is None:
            return
        try:
            write_json_atomic(self._path, self._ids)
        except OSError:
            logger.warning("Could not save delivered ids to %s", self._path, exc_info=True)

    def _load(self) -> dict[str, Any]:
        if self._path is None:
            return {}
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError):
            logger.warning("Ignoring unreadable delivered ids at %s", self._path)
            return {}
        if isinstance(data, list):  # the first format: ids only
            return dict.fromkeys(str(key) for key in data)
        return data if isinstance(data, dict) else {}
