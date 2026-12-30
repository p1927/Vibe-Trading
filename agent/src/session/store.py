"""Filesystem-backed persistence for Session, Message, and Attempt records."""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from src.session.models import Attempt, Message, Session
from src.session.replay import project_turn
from src.session.thread import THREAD_FILENAME, ThreadLog
from src.core.atomic_write import write_json_atomic

logger = logging.getLogger(__name__)


def _safe_component(value: str, kind: str) -> str:
    """Reject an id that would climb out of the directory it is joined onto."""
    if not value or value in {".", ".."} or any(c in "/\\" or ord(c) < 32 for c in value):
        raise ValueError(f"invalid {kind}: {value!r}")
    return value


#: (path, mtime) already reported: the session list is polled, one issue per damaged file is enough
_reported_damaged: set[tuple[str, int]] = set()


def _report_damaged_session(path: Path, why: str) -> None:
    """A session left out of the list, or answered "not found", for a damaged file is never only skipped: it is
    logged as an error and raised as an issue the user sees. The file is left as it is, for repair."""
    try:
        key = (str(path), path.stat().st_mtime_ns)
    except OSError:
        key = (str(path), 0)
    if key in _reported_damaged:
        return
    _reported_damaged.add(key)
    message = f"Chat session {path.parent.name} is hidden: its session.json is damaged ({why}). Repair or restore {path}"
    logger.error(message)
    try:
        from trade_integrations.observability.hooks import safe_emit
    except ImportError:  # running without the Trade stack: the log line is the report
        return
    safe_emit("system", "session_unreadable", level="error", source=path.parent.name, message=message)


class SessionStore:
    """Filesystem-backed persistent storage.

    Args:
        base_dir: Root directory containing the session subdirectories. Created if absent.
    """

    def __init__(self, base_dir: Path) -> None:
        """Initialize session storage."""
        self.base_dir = base_dir
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def _session_dir(self, session_id: str) -> Path:
        return self.base_dir / _safe_component(session_id, "session_id")

    def _session_file(self, session_id: str) -> Path:
        return self._session_dir(session_id) / "session.json"

    def thread_path(self, session_id: str) -> Path:
        """Return the location of a session's conversation thread log.

        Args:
            session_id: Session ID.

        Returns:
            The conversation log path inside that session's directory.
        """
        return self._session_dir(session_id) / THREAD_FILENAME

    def thread_log(self, session_id: str) -> ThreadLog:
        """Open a session's conversation thread log.

        Args:
            session_id: Session ID to migrate if necessary before opening the log.

        Returns:
            A log handle for the session's durable thread.
        """
        self.ensure_migrated(session_id)
        return ThreadLog(self.thread_path(session_id))

    def ensure_migrated(self, session_id: str):
        """Migrate a pre-thread session before any thread read or write.

        Args:
            session_id: Session ID to pass to the migration routine.

        Returns:
            The migration outcome for that session directory.
        """
        from src.session.migration import migrate_session

        return migrate_session(self._session_dir(session_id), session_id=session_id)

    def _attempt_dir(self, session_id: str, attempt_id: str) -> Path:
        return self._session_dir(session_id) / "attempts" / _safe_component(attempt_id, "attempt_id")

    def _attempt_file(self, session_id: str, attempt_id: str) -> Path:
        return self._attempt_dir(session_id, attempt_id) / "attempt.json"

    # Session CRUD

    def create_session(self, session: Session) -> Session:
        """Create and persist a session.

        Args:
            session: Session with an unused ID.

        Returns:
            The supplied session, after its directory and metadata are created.

        Raises:
            ValueError: If a session directory with that ID already exists.
        """
        session_dir = self._session_dir(session.session_id)
        if session_dir.exists():
            raise ValueError(f"Session {session.session_id} already exists")
        session_dir.mkdir(parents=True)
        (session_dir / "attempts").mkdir()
        self._write_json(self._session_file(session.session_id), session.to_dict())
        self.ensure_migrated(session.session_id)
        return session

    def get_session(self, session_id: str) -> Optional[Session]:
        """Read a session.

        Args:
            session_id: Session ID.

        Returns:
            The deserialized session, or None when its metadata cannot be read.
        """
        path = self._session_file(session_id)
        data = self._read_json(path)
        if data is None:
            if path.exists():
                _report_damaged_session(path, "it cannot be read as JSON")
            return None
        self.ensure_migrated(session_id)
        return Session.from_dict(data)

    def update_session(self, session: Session) -> None:
        """Update a session.

        Args:
            session: Session carrying the metadata to write.
        """
        self._write_json(self._session_file(session.session_id), session.to_dict())

    def delete_session(self, session_id: str) -> bool:
        """Remove a session directory and its data.

        Args:
            session_id: Session ID.

        Returns:
            True if the directory existed and removal was attempted, otherwise False.
        """
        session_dir = self._session_dir(session_id)
        if not session_dir.exists():
            return False
        import shutil

        shutil.rmtree(session_dir, ignore_errors=True)
        return True

    def list_sessions(self, limit: int = 50) -> List[Session]:
        """List readable sessions in descending update-time order.

        Args:
            limit: Maximum number of sessions to return.

        Returns:
            The most recently updated sessions with valid metadata.
        """
        sessions: List[Session] = []
        if not self.base_dir.exists():
            return sessions
        for session_dir in self.base_dir.iterdir():
            if not session_dir.is_dir():
                continue
            session_file = session_dir / "session.json"
            data = self._read_json(session_file)
            if not isinstance(data, dict):
                if session_file.exists():
                    _report_damaged_session(session_file, "it cannot be read as a session record")
                continue
            try:
                sessions.append(Session.from_dict(data))
            except (TypeError, ValueError, KeyError) as exc:
                # One bad session.json must not abort listing siblings.
                _report_damaged_session(session_file, str(exc))
        sessions.sort(key=lambda s: s.updated_at, reverse=True)
        return sessions[:limit]

    # Derived message views

    def append_message(self, message: Message) -> Message:
        """Record a host-authored message (not a model turn) in the session thread.

        The one writer for such messages: ``SessionService.send_message`` and the Trade stack's
        session promotion both use it.

        Args:
            message: Message to record; ``message_id`` is replaced by its projected transcript id.

        Returns:
            The same message.
        """
        log = self.thread_log(message.session_id)
        turn_id = message.message_id
        # The display view shows a turn's user text from its start record; the model reads the inject.
        log.append("turn_start", turn_id, prompt=message.content if message.role == "user" else "")
        if message.role == "assistant":
            log.append("assistant", turn_id, content=message.content, phase="final")
            message.message_id = f"{message.session_id}:{turn_id}:reply"
        else:
            item = log.append("inject", turn_id, role=message.role, content=message.content)
            message.message_id = f"{message.session_id}:{item.seq}"
        log.append("turn_end", turn_id, status="completed")
        return message

    def get_messages(
        self, session_id: str, limit: Optional[int] = 100
    ) -> List[Message]:
        """Return display messages derived from the session thread.

        Args:
            session_id: Session ID.
            limit: Number of newest messages to return. None keeps all, and nonpositive values
                return no messages.

        Returns:
            Display messages in order, with durable prompts as a fallback when the thread has no
            turn starts.
        """
        if limit is not None and limit <= 0:
            self.ensure_migrated(session_id)
            return []
        items = self.thread_log(session_id).read()
        starts = [item for item in items if item.type == "turn_start"]
        rows: List[Message] = []
        for start in starts:
            turn_items = [item for item in items if item.turn_id == start.turn_id]
            user_items = [item for item in turn_items if item.type == "user"]
            if user_items:
                for item in user_items:
                    metadata = {}
                    input_id = item.get("input_id")
                    if isinstance(input_id, str) and input_id:
                        metadata["queued_input_id"] = input_id
                    rows.append(Message(
                        message_id=f"{session_id}:{item.seq}",
                        session_id=session_id,
                        role="user",
                        content=item.get("content") or "",
                        created_at=datetime.fromtimestamp(item.ts, timezone.utc).isoformat(),
                        metadata=metadata,
                    ))
            else:
                prompt = start.get("prompt")
                if isinstance(prompt, str) and prompt:
                    rows.append(Message(
                        session_id=session_id,
                        role="user",
                        content=prompt,
                        created_at=datetime.fromtimestamp(start.ts, timezone.utc).isoformat(),
                    ))
            for item in turn_items:
                if item.type == "inject" and item.get("role") == "system":
                    rows.append(Message(message_id=f"{session_id}:{item.seq}", session_id=session_id,
                                        role="system", content=item.get("content") or ""))
            projection = project_turn(turn_items, start.turn_id)
            if projection.status is None or projection.content is None:
                continue
            rows.append(Message(
                message_id=f"{session_id}:{start.turn_id}:reply",
                session_id=session_id,
                role="assistant",
                content=projection.content or "",
                linked_attempt_id=start.turn_id,
                created_at=datetime.fromtimestamp(start.ts, timezone.utc).isoformat(),
                metadata={**projection.metadata, "status": projection.status},
            ))
        if not starts:
            # Show the durable prompt while the accepted attempt still lacks a terminal projection.
            for attempt in self.list_attempts():
                if attempt.session_id != session_id:
                    continue
                if attempt.status.value in {"pending", "running", "waiting_user"}:
                    rows.append(Message(
                        session_id=session_id,
                        role="user",
                        content=attempt.prompt,
                    ))
        return rows if limit is None else rows[-limit:]

    # Attempt CRUD

    def create_attempt(self, attempt: Attempt) -> Attempt:
        """Create an execution attempt.

        Args:
            attempt: Attempt whose session and attempt IDs identify its record.

        Returns:
            The supplied attempt after it is written.
        """
        attempt_dir = self._attempt_dir(attempt.session_id, attempt.attempt_id)
        attempt_dir.mkdir(parents=True, exist_ok=True)
        self._write_json(
            self._attempt_file(attempt.session_id, attempt.attempt_id),
            attempt.storage_record(),
        )
        return attempt

    def get_attempt(self, session_id: str, attempt_id: str) -> Optional[Attempt]:
        """Read an execution attempt.

        Args:
            session_id: Session ID owning the attempt.
            attempt_id: ID of the attempt record to read.

        Returns:
            The deserialized attempt, or None if its record cannot be read.
        """
        path = self._attempt_file(session_id, attempt_id)
        data = self._read_json(path)
        if data is None:
            return None
        return Attempt.from_dict(data)

    def update_attempt(self, attempt: Attempt) -> None:
        """Update an execution attempt.

        Args:
            attempt: Attempt whose persisted record should be updated.
        """
        self._write_json(
            self._attempt_file(attempt.session_id, attempt.attempt_id),
            attempt.storage_record(),
        )

    def list_attempts(self) -> List[Attempt]:
        """Read every valid persisted attempt.

        Returns:
            All valid attempt records, skipping unreadable or corrupt entries.
        """
        attempts: List[Attempt] = []
        for path in self.base_dir.glob("*/attempts/*/attempt.json"):
            data = self._read_json(path)
            if not isinstance(data, dict):
                continue
            try:
                attempts.append(Attempt.from_dict(data))
            except (TypeError, ValueError, KeyError) as exc:
                logger.warning("Skipping corrupt attempt file %s: %s", path, exc)
        return attempts

    def get_message_for_attempt(
        self, session_id: str, attempt_id: str
    ) -> Optional[Message]:
        """Return the persisted assistant message linked to an attempt.

        Args:
            session_id: Session ID whose thread to project.
            attempt_id: Attempt ID used as the turn ID.

        Returns:
            The projected assistant reply, or None if the turn has no terminal status.
        """
        items = self.thread_log(session_id).read()
        projection = project_turn(items, attempt_id)
        if projection.status is None:
            return None
        return Message(
            session_id=session_id,
            role="assistant",
            content=projection.content or "",
            linked_attempt_id=attempt_id,
            metadata={**projection.metadata, "status": projection.status},
        )

    # IO Helpers

    @staticmethod
    def _write_json(path: Path, data: Dict[str, Any], *, indent: Optional[int] = 2) -> None:
        write_json_atomic(path, data, indent=indent, mode=0o600)

    @staticmethod
    def _read_json(path: Path) -> Optional[Dict[str, Any]]:
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            logger.warning(
                "Skipping corrupt JSON file %s (%s)", path.name, type(exc).__name__
            )
            return None
        except OSError:
            return None
