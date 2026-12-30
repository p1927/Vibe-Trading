"""SQLite job storage with one-time, read-only import of legacy JSON."""

from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
import threading
import time
import uuid
from contextlib import closing, contextmanager
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Optional

from src.config.paths import get_runtime_root
from src.core.atomic_write import strict_dumps
from src.core.sqlite_store import ensure_sqlite_store
from src.scheduled_research.models import (
    DeliveryStatus,
    ScheduledResearchJob,
    validate_schedule,
    validate_timezone_shape,
)
from src.scheduling.job_files import extract_jobs

logger = logging.getLogger(__name__)

_STORE_FILENAME = "scheduled_research_jobs.db"

#: Fields ``update_run_state`` may patch: the executor's lifecycle fields and
#: pause_control's ownership fields. Each caller passes only what it owns, so one
#: writer never clobbers the other's concurrent change. ``config`` is included
#: because the executor also uses it as scratch space (``_timed_out``, ...).
RUN_STATE_FIELDS = frozenset({
    "status", "next_run_at", "last_run_at", "consecutive_failures", "last_error", "failure_kind",
    "delivery", "last_verdict", "paused", "auto_paused_reason", "last_result_summary",
    "last_stage_log", "config",
})

#: Per-thread map of store path -> the connection an open ``transaction()`` holds.
_local = threading.local()


def _transactions() -> dict:
    if not hasattr(_local, "open"):
        _local.open = {}
    return _local.open


def _default_store_path() -> Path:
    """Return the default path for the scheduled-research store.

    Roots job state under the user runtime dir (``~/.vibe-trading`` by
    default), never inside the repo working tree — the same root the live
    runtime, swarm config, and persistent memory resolve via
    :func:`src.config.paths.get_runtime_root`.
    """
    return get_runtime_root() / "scheduled_research" / _STORE_FILENAME


def _job_revision(job: ScheduledResearchJob) -> str:
    """Opaque version of the exact SQLite snapshot, including legacy rows."""
    return hashlib.sha256(job._stored_row.encode()).hexdigest()


def _target_digest(job):
    """Pin authored settings, including private routing, independently of run progress."""
    return _settings_digest(job.to_dict())


def _settings_digest(state):
    state = dict(state)
    for key in ("_revision", "_authored", "_review_snapshot", "_last_project_revision", "next_run_at", "last_run_at", "last_error", "failure_kind", "consecutive_failures",
                "execution_result", "run_history", "delivery", "last_verdict", "project_note_id", "status"):
        state.pop(key, None)
    return hashlib.sha256(json.dumps(state, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def _authored_revision(job):
    """Preserve pending controls across run progress, never across an edit or recreation."""
    return json.loads(job._stored_row).get("_authored") or _job_revision(job)


def _encode(job: ScheduledResearchJob, *, updating=False) -> str:
    data = {**job.to_dict(), "_revision": uuid.uuid4().hex}
    if updating and getattr(job, "_stored_row", None):
        old = json.loads(job._stored_row)
        if _settings_digest(old) == _settings_digest(data):
            data["_authored"] = _authored_revision(job)
    if job.project_id and job.project_note_id and job._last_project_revision is not None:
        data["_last_project_revision"] = job._last_project_revision
    if (job._review_snapshot is not None and job.project_id and job.project_id == job.delivery.project_id
            and job.run_history and job.run_history[0].get("project_filing") == "pending"):
        data["_review_snapshot"] = job._review_snapshot
    return strict_dumps(data, ensure_ascii=False)


def _content(raw: str) -> dict:
    """A stored row without its write-revision tokens."""
    data = json.loads(raw)
    data.pop("_revision", None)
    data.pop("_authored", None)
    return data


class DuplicateJobError(ValueError):
    """A creation request would overwrite an existing task."""


class LegacyImportError(RuntimeError):
    """The original job file needs repair before SQLite can take ownership."""


class ScheduledResearchJobStore:
    """Durable, crash-safe persistence for scheduled research jobs.

    A supplied JSON path selects its sibling database. JSON is read only
    during the initial transaction and is never overwritten or removed.
    """

    def __init__(self, path: Optional[Path] = None) -> None:
        """Initialize the store.

        Args:
            path: Explicit path. Defaults to
                ``<runtime root>/scheduled_research/scheduled_research_jobs.db``
                (see :func:`_default_store_path`).
        """
        path = path or _default_store_path()
        self.path = path.with_suffix(".db") if path.suffix == ".json" else path

    def _has_store(self) -> bool:
        """Only treat a missing database and missing legacy file as an empty store."""
        # Path.exists() also suppresses permission and I/O errors on Python 3.14.
        for path in (self.path, self.path.with_suffix(".json")):
            try:
                path.stat()
            except FileNotFoundError:
                continue
            return True
        return False

    @contextmanager
    def _connection(self):
        held = _transactions().get(self.path)
        if held is not None:
            yield held  # inside transaction(): the outermost block commits
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # Delivery metadata has the same private permissions as the old JSON file (0600).
        ensure_sqlite_store(self.path)
        with closing(sqlite3.connect(self.path)) as db, db:
            if db.execute("PRAGMA user_version").fetchone()[0] < 2:
                db.execute("BEGIN IMMEDIATE")
                if not db.execute("PRAGMA user_version").fetchone()[0]:
                    db.execute("CREATE TABLE jobs(id TEXT PRIMARY KEY, row TEXT NOT NULL)")
                    # A failed import must keep the source in place. Quarantining
                    # it would let the next startup accept an empty database.
                    source = self.path.with_suffix(".json")
                    try:
                        legacy = self._read_json(source)
                    except (OSError, ValueError, KeyError, TypeError) as exc:
                        raise LegacyImportError(
                            f"Cannot import scheduled research from {source}. "
                            "Repair or restore the JSON file and restart. "
                            "To start without scheduled research, set VIBE_TRADING_ENABLE_SCHEDULER=0."
                        ) from exc
                    for job in legacy.values():
                        # A code-registered job (``config.job_type``) keeps its own pause state:
                        # pausing on import would silently stop collection and agent watches.
                        if job.executor_kind == "prompt":
                            job.paused = job.paused or not (job.config or {}).get("job_type")
                            # Resuming a schedule authorizes future runs only.
                            # A pre-upgrade send may already have reached its target.
                            if job.delivery.status in (DeliveryStatus.SENDING, DeliveryStatus.PENDING):
                                job.delivery.status = DeliveryStatus.FAILED
                                job.delivery.error = (
                                    "Delivery unconfirmed during upgrade. Check the previous session "
                                    "and destination before sending the briefing manually."
                                )
                        self._put(db, job)
                db.execute("CREATE TABLE IF NOT EXISTS research_pause (id INTEGER PRIMARY KEY)")
                db.execute("PRAGMA user_version=2")
                db.commit()
            yield db

    @contextmanager
    def transaction(self):
        """Hold the write lock across a read-modify-write. Re-entrant; never ``await`` inside."""
        if self.path in _transactions():
            yield
            return
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            _transactions()[self.path] = db
            try:
                yield
            finally:
                _transactions().pop(self.path, None)

    @property
    def research_paused(self) -> bool:
        """Return whether new user research dispatches are suspended."""
        if not self._has_store():
            return False
        with self._connection() as db:
            return db.execute("SELECT 1 FROM research_pause").fetchone() is not None

    def set_research_paused(self, paused: bool) -> None:
        """Persist dispatch policy without changing individual jobs.

        Args:
            paused: Block new user research, leaving deliveries and internal jobs active.
        """
        with self._connection() as db:
            if paused:
                db.execute("INSERT OR IGNORE INTO research_pause VALUES (1)")
            else:
                db.execute("DELETE FROM research_pause")

    @staticmethod
    def _decode(raw: str) -> ScheduledResearchJob:
        data = json.loads(raw)
        job = ScheduledResearchJob.from_dict(data)
        job._review_snapshot = data.get("_review_snapshot")
        if job.project_id and job.project_note_id:
            job._last_project_revision = data.get("_last_project_revision")
            if job._last_project_revision is None:
                # Existing jobs may still have an exact receipt in their short history.
                job._last_project_revision = next((
                    entry["project_revision"] for entry in job.run_history
                    if isinstance(entry, dict) and entry.get("filed_project_id") == job.project_id
                    and str(entry.get("project_revision")).startswith(job.project_note_id + "_r")
                ), None)
        # Transient compare-and-swap token. Never include it in the job schema
        # or compare reserialized JSON from a different application version.
        job._stored_row = raw
        return job

    def update_current(self, job: ScheduledResearchJob, *, validate: bool = True, notification=None, dispatch: bool = False) -> bool:
        """Update a loaded job only if another writer has not changed it.

        Args:
            job: Mutable snapshot returned by get or load.
            validate: Validate authored schedules. Lifecycle writes skip this.
            notification: Optional event committed with the winning row.
            dispatch: Require research to remain unpaused in this same write.

        Returns:
            False if the row changed or dispatch was paused.
        """
        if validate:
            validate_schedule(job.schedule)
            validate_timezone_shape(job.timezone)
        raw = _encode(job, updating=True)
        with self._connection() as db:
            changed = db.execute(
                "UPDATE jobs SET row=? WHERE id=? AND row=?"
                + (" AND NOT EXISTS (SELECT 1 FROM research_pause)" if dispatch else ""),
                (raw, job.id, getattr(job, "_stored_row", None)),
            ).rowcount
            if changed and notification:
                from src.notifications.briefings import append
                from src.notifications.contracts import JOURNAL

                # executescript would implicitly commit the successful CAS.
                for statement in JOURNAL.split(";"):
                    if statement.strip():
                        db.execute(statement)
                append(db, job, notification)
        if changed:
            job._stored_row = raw
        return bool(changed)

    def update_run_state(self, job_id: str, **state_fields) -> Optional[ScheduledResearchJob]:
        """Patch only the named run-state fields of the freshly read job.

        A lifecycle write from a long dispatch therefore never reverts a pause click
        that landed meanwhile, and vice versa.

        Args:
            job_id: The job to patch.
            **state_fields: Field name -> new value, each in ``RUN_STATE_FIELDS``.

        Returns:
            The updated job, or ``None`` if it no longer exists.

        Raises:
            ValueError: A key is not a run-state field.
        """
        unknown = set(state_fields) - RUN_STATE_FIELDS
        if unknown:
            raise ValueError(f"not run-state fields: {sorted(unknown)}")
        with self.transaction():
            job = self.load().get(job_id)
            if job is None:
                return None
            for key, value in state_fields.items():
                setattr(job, key, value)
            self.update_current(job, validate=False)
            return job

    def save(self, jobs: Dict[str, ScheduledResearchJob]) -> None:
        """Write back a ``load()`` snapshot: changed rows are stored, missing ids removed.

        Call inside ``transaction()`` with the ``load()`` that produced *jobs*.
        """
        with self.transaction(), self._connection() as db:
            rows = dict(db.execute("SELECT id,row FROM jobs"))
            for job_id in rows.keys() - jobs.keys():
                db.execute("DELETE FROM jobs WHERE id=?", (job_id,))
            for job_id, job in jobs.items():
                raw = _encode(job, updating=True)
                if job_id in rows and _content(raw) == _content(rows[job_id]):
                    continue
                db.execute("INSERT OR REPLACE INTO jobs VALUES(?,?)", (job_id, raw))
                job._stored_row = raw

    @staticmethod
    def _put(db, job):
        raw = _encode(job)
        db.execute("INSERT OR REPLACE INTO jobs VALUES(?,?)", (job.id, raw))
        return raw

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def load(self) -> Dict[str, ScheduledResearchJob]:
        """Load all persisted jobs.

        Returns:
            A dict mapping job id to job. Empty when the store has never been
            written.

        Raises:
            LegacyImportError: When the first SQLite import cannot read the old store.
        """
        if not self._has_store():
            return {}
        with self._connection() as db:
            return {key: self._decode(raw)
                    for key, raw in db.execute("SELECT id,row FROM jobs")}

    @staticmethod
    def _read_json(source: Path) -> Dict[str, ScheduledResearchJob]:
        try:
            raw = source.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {}
        rows = extract_jobs(json.loads(raw))
        jobs = (ScheduledResearchJob.from_dict(item) for item in rows)
        return {job.id: job for job in jobs}

    def create(self, job: ScheduledResearchJob) -> None:
        """Insert a newly authored job without replacing any existing state.

        Args:
            job: Validated user request, including its final ID.

        Raises:
            ValueError: The schedule or timezone is invalid.
            DuplicateJobError: Another job already owns this ID.
        """
        validate_schedule(job.schedule)
        validate_timezone_shape(job.timezone)
        raw = _encode(job)
        with self._connection() as db:
            inserted = db.execute(
                "INSERT INTO jobs(id, row) VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
                (job.id, raw),
            ).rowcount
            if not inserted:
                raise DuplicateJobError(
                    f"Job {job.id!r} already exists. Choose another ID or edit the existing job."
                )

        job._stored_row = raw

    def upsert(self, job: ScheduledResearchJob, *, validate: bool = True) -> None:
        """Write a trusted system job during reconciliation.

        User-facing creation uses create(). Edits and executor writes use
        update_current() to detect concurrent changes.

        Args:
            job: Job to insert or replace.
            validate: Disable for repairs of records with invalid schedules.

        Raises:
            ValueError: The schedule or timezone shape fails validation.
        """
        if validate:
            validate_schedule(job.schedule)
            validate_timezone_shape(job.timezone)
        with self._connection() as db:
            raw = self._put(db, job)
        job._stored_row = raw

    def get(self, job_id: str) -> Optional[ScheduledResearchJob]:
        """Return a job by id, or ``None`` when it does not exist.

        Args:
            job_id: Job identifier.

        Returns:
            The matching job or ``None``.
        """
        if not self._has_store():
            return None
        with self._connection() as db:
            row = db.execute("SELECT row FROM jobs WHERE id=?", (job_id,)).fetchone()
            return self._decode(row[0]) if row else None

    def list_jobs(
        self,
        status: Optional[str] = None,
        limit: int = 50,
    ) -> List[ScheduledResearchJob]:
        """Return jobs, optionally filtered by status.

        Args:
            status: When provided, include only jobs whose status matches this
                string (e.g. ``"pending"``).
            limit: Maximum number of jobs to return (newest first by
                ``created_at``).

        Returns:
            A list of at most *limit* jobs sorted descending by ``created_at``.
        """
        jobs = list(self.load().values())
        if status is not None:
            jobs = [j for j in jobs if j.status.value == status]
        jobs.sort(key=lambda j: j.created_at, reverse=True)
        return jobs[:limit]

    def delete(self, job_id: str, *, expected: ScheduledResearchJob | None = None) -> bool:
        """Remove a job by id.

        Args:
            job_id: Identifier of the job to remove.
            expected: If supplied, require this exact stored revision.

        Returns:
            ``True`` when the job was found and removed; ``False`` when it was
            missing or had changed.
        """
        with self._connection() as db:
            if expected is not None:
                return bool(db.execute(
                    "DELETE FROM jobs WHERE id=? AND row=?",
                    (job_id, getattr(expected, "_stored_row", None)),
                ).rowcount)
            return bool(db.execute("DELETE FROM jobs WHERE id=?", (job_id,)).rowcount)


@lru_cache(maxsize=1)
def _store_for_path(path: Path) -> ScheduledResearchJobStore:
    return ScheduledResearchJobStore(path)


def default_store() -> ScheduledResearchJobStore:
    """Resolve the research store for this runtime root.

    Returns:
        Shared store handle. Each transaction opens its own SQLite connection.
    """
    return _store_for_path(_default_store_path())


def reconcile_default_job(store: ScheduledResearchJobStore, code_job: ScheduledResearchJob) -> bool:
    """Carry a code-defined default job's definition onto the copy already in ``store``. True when it changed.

    The one reconcile every default-job family goes through: registration only creates a missing
    job, so without this a cron, timezone, prompt or config edit in code never reaches a store that
    already holds the job. Only schedule, timezone, prompt and ``config`` (merged, so executor scratch
    keys survive) are carried; runtime state is untouched. A not-yet-due run is retimed on the new
    schedule; an overdue one still fires at once and then advances on it.
    """
    with store.transaction():
        job = store.get(code_job.id)
        if job is None:
            return False
        merged_config = {**job.config, **code_job.config}
        if (
            job.schedule == code_job.schedule
            and job.timezone == code_job.timezone
            and job.prompt == code_job.prompt
            and job.config == merged_config
        ):
            return False
        if job.schedule != code_job.schedule or job.timezone != code_job.timezone:
            from src.scheduled_research.executor import next_due

            now_ms = int(time.time() * 1000)
            if job.next_run_at > now_ms:
                job.next_run_at = next_due(code_job.schedule, now_ms, code_job.timezone)
        job.schedule = code_job.schedule
        job.timezone = code_job.timezone
        job.prompt = code_job.prompt
        job.config = merged_config
        store.upsert(job)
    logger.info("reconciled default job %s (schedule=%s, timezone=%s)", code_job.id, code_job.schedule, code_job.timezone)
    return True
