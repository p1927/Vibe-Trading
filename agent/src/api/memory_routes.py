"""HTTP routes for viewing, curating, and version-browsing the agent's persistent memory.

See .claude/backlog/items/2026-08-29-memory-management-http-api.md. Built on
``src.memory.store.MemoryStore``: every mutating route goes through its write path, so the
index and git history (``src.memory.versioning``) stay in sync with the API.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from src.api.security import require_local_or_auth

logger = logging.getLogger(__name__)

# Router-wide: reads expose the account too (D942).
memory_router = APIRouter(prefix="/memory", tags=["memory"], dependencies=[Depends(require_local_or_auth)])


class MemoryEntrySummary(BaseModel):
    id: str
    title: str
    description: str
    memory_type: str
    source: str
    agent_id: Optional[str] = None
    created_at: float
    updated_at: float


class MemoryEntryDetail(MemoryEntrySummary):
    body: str


class MemoryEntryListResponse(BaseModel):
    entries: List[MemoryEntrySummary]


class MemoryEntryUpdateRequest(BaseModel):
    body: Optional[str] = None
    description: Optional[str] = None


class MemoryCommitInfo(BaseModel):
    sha: str
    date: str
    message: str


class MemoryHistoryResponse(BaseModel):
    entry_id: str
    commits: List[MemoryCommitInfo]


class MemoryDiffResponse(BaseModel):
    entry_id: str
    from_sha: str
    to_sha: str
    diff: str


def _to_summary(note: Any) -> MemoryEntrySummary:
    return MemoryEntrySummary(
        id=note.path.stem,
        title=note.name,
        description=note.description,
        memory_type=note.kind,
        source=note.source,
        agent_id=note.agent_id,
        created_at=note.created_at.timestamp(),
        updated_at=note.updated_at.timestamp(),
    )


def _to_detail(note: Any) -> MemoryEntryDetail:
    return MemoryEntryDetail(**_to_summary(note).model_dump(), body=note.body)


def _get_memory():
    from src.memory.store import MemoryStore

    return MemoryStore()


def _find_or_404(entry_id: str):
    note = _get_memory().find_by_id(entry_id)
    if note is None:
        raise HTTPException(status_code=404, detail=f"memory entry not found: {entry_id}")
    return note


@memory_router.get("/entries", response_model=MemoryEntryListResponse)
def list_memory_entries(
    agent_id: Optional[str] = Query(None, description="Filter to one agent's entries"),
    memory_type: Optional[str] = Query(None, description="Filter by note kind"),
    unscoped_only: bool = Query(False, description="Only entries with no agent_id"),
) -> MemoryEntryListResponse:
    """List memory notes, newest first, optionally scoped to one agent."""
    notes = _get_memory().notes()
    if agent_id:
        notes = [n for n in notes if n.agent_id == agent_id]
    if unscoped_only:
        notes = [n for n in notes if n.agent_id is None]
    if memory_type:
        notes = [n for n in notes if n.kind == memory_type]
    notes = sorted(notes, key=lambda n: n.updated_at, reverse=True)
    return MemoryEntryListResponse(entries=[_to_summary(n) for n in notes])


@memory_router.get("/entries/{entry_id}", response_model=MemoryEntryDetail)
def get_memory_entry(entry_id: str) -> MemoryEntryDetail:
    """Full content (frontmatter fields + body) of one memory entry."""
    return _to_detail(_find_or_404(entry_id))


@memory_router.patch(
    "/entries/{entry_id}", response_model=MemoryEntryDetail, dependencies=[Depends(require_local_or_auth)]
)
def update_memory_entry(entry_id: str, payload: MemoryEntryUpdateRequest) -> MemoryEntryDetail:
    """Human-edit a note's body and/or description after review; commits to git history."""
    if payload.body is None and payload.description is None:
        raise HTTPException(status_code=400, detail="body or description required")
    memory = _get_memory()
    entry = _find_or_404(entry_id)
    from src.memory.store import MemoryRefused

    try:
        memory.edit(entry, body=payload.body, description=payload.description)
    except MemoryRefused as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _to_detail(_find_or_404(entry_id))


@memory_router.delete("/entries/{entry_id}", dependencies=[Depends(require_local_or_auth)])
def archive_memory_entry(entry_id: str) -> Dict[str, Any]:
    """Clear an entry from active memory (soft delete: moved to archive/, recoverable from git
    history) after a human has reviewed it and judged it stale or wrong."""
    memory = _get_memory()
    entry = _find_or_404(entry_id)
    try:
        memory.archive(entry)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"failed to archive memory entry: {entry_id}") from exc
    return {"status": "ok", "id": entry_id, "action": "archived"}


@memory_router.get("/entries/{entry_id}/history", response_model=MemoryHistoryResponse)
def get_memory_entry_history(
    entry_id: str, limit: int = Query(50, ge=1, le=200)
) -> MemoryHistoryResponse:
    """Git commit history for one entry, newest first."""
    from src.memory.store import MEMORY_BASE
    from src.memory.versioning import VersioningError, log_for_path

    entry = _find_or_404(entry_id)
    try:
        commits = log_for_path(MEMORY_BASE, entry.path, limit=limit)
    except VersioningError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return MemoryHistoryResponse(
        entry_id=entry_id, commits=[MemoryCommitInfo(**c) for c in commits]
    )


@memory_router.post("/cache/invalidate", dependencies=[Depends(require_local_or_auth)])
def invalidate_memory_cache() -> Dict[str, Any]:
    """Regenerate ``MEMORY.md`` from disk, for after editing memory files by hand."""
    memory = _get_memory()
    memory.rebuild_index()
    return {"status": "ok", "reindexed": len(memory.notes())}


@memory_router.get("/entries/{entry_id}/diff", response_model=MemoryDiffResponse)
def get_memory_entry_diff(
    entry_id: str,
    from_sha: str = Query(..., alias="from"),
    to_sha: str = Query(..., alias="to"),
) -> MemoryDiffResponse:
    """Unified diff of one entry's file between two commits from its history."""
    from src.memory.store import MEMORY_BASE
    from src.memory.versioning import VersioningError, diff_between

    entry = _find_or_404(entry_id)
    try:
        diff_text = diff_between(MEMORY_BASE, entry.path, from_sha, to_sha)
    except VersioningError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return MemoryDiffResponse(entry_id=entry_id, from_sha=from_sha, to_sha=to_sha, diff=diff_text)
