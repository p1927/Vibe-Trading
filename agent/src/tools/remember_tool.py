"""Remember tool: the model's access to cross-session memory."""

from __future__ import annotations

import json
from typing import Any

from src.tools.tool_errors import status_error as _error
from src.agent.tools import BaseTool
from src.memory import journal
from src.memory.recall import mentioned_symbols, relevant_notes
from src.memory.store import KINDS, MemoryRefused, MemoryStore, first_sentence, utc_now
from src.memory.theses import get_thesis, list_theses, review_theses, save_thesis
from src.security.scanner import mark_untrusted, neutralize_special_tokens, scan_prompt_injection, unmark_untrusted

_UNATTENDED_NAME_CHARS = 80


class RememberTool(BaseTool):
    """Save, recall and forget notes; open and review investment theses."""

    name = "remember"
    description = (
        "Cross-session memory. save: store a preference, rule, fact, view or context note. "
        "Durable facts only: never a turn log or a note naming one agent run (aa_...); record turn "
        "outcomes with record_autonomous_decision. "
        "thesis: open or update an investment thesis on one instrument (entry price is fetched, never given). "
        "review: compute due fixed-horizon reviews of theses. recall: search the user's memory notes (preferences, rules, facts, views, context), theses and "
        "the journal; research notes, hypotheses and strategies are in project, not here. "
        "forget: delete a note you saved. Notes and theses the user wrote are read-only."
    )
    catalog_summary = "Save or recall the user's own preferences, rules and theses; research ideas, notes and financial facts are in project."
    is_readonly = False
    # Mutates the memory directory, not the workspace a readonly result describes.
    invalidates_readonly_cache = False
    parameters = {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": ["save", "thesis", "review", "recall", "forget"],
                "description": "save | thesis | review | recall | forget",
            },
            "name": {"type": "string", "description": "Note name (save, forget)"},
            "content": {"type": "string", "description": "Note text (save)"},
            "kind": {
                "type": "string",
                "enum": list(KINDS),
                "description": (
                    "Note kind (save; forget only when a name is shared). preference/rule/context never go "
                    "stale; fact and view are flagged for re-checking after their shelf life."
                ),
            },
            "description": {"type": "string", "description": "One-line index hook (save; default: first sentence)"},
            # Not ``symbols``: the identity gate guards arguments that fetch an instrument's
            # data, and a note's instruments are recall tags only. ``symbol`` (thesis) fetches
            # prices and stays gated.
            "instruments": {
                "type": "array",
                "items": {"type": "string", "description": "Instrument symbol"},
                "description": "Instruments a note is about, used to recall it when they are named (save)",
            },
            "symbol": {"type": "string", "description": "Instrument (thesis, review)"},
            "reason": {"type": "string", "description": "Why the view is held (thesis)"},
            "invalidation": {"type": "string", "description": "What would prove it wrong (thesis)"},
            "status": {"type": "string", "enum": ["open", "closed"], "description": "Thesis status (thesis)"},
            "query": {"type": "string", "description": "Search text (recall)"},
        },
        "required": ["action"],
    }
    repeatable = True

    def __init__(
        self, memory: MemoryStore | None = None, agent_id: str | None = None, unattended: bool = False,
    ) -> None:
        """Initialize RememberTool.

        Args:
            memory: Memory store (created on first use when omitted).
            agent_id: Autonomous agent this session belongs to, tagged onto saved notes.
            unattended: A scheduled run: what it saves is labelled untrusted web data.
        """
        self._memory = memory
        self._agent_id = agent_id
        self._unattended = unattended

    @property
    def memory(self) -> MemoryStore:
        """The memory store, created on first use."""
        if self._memory is None:
            self._memory = MemoryStore()
        return self._memory

    def execute(self, **kwargs: Any) -> str:
        """Run one memory action.

        Args:
            **kwargs: ``action`` plus the fields that action uses.

        Returns:
            JSON result string.
        """
        action = kwargs.get("action")
        handler = {
            "save": self._save, "thesis": self._thesis, "review": self._review,
            "recall": self._recall, "forget": self._forget,
        }.get(action)
        if handler is None:
            return _error(f"Unknown action: {action}")
        if self.memory.rules_only and action in ("thesis", "review"):  # both read today's prices
            return _error(f"{action} is not available to a simulation agent")
        try:
            return handler(kwargs)
        except MemoryRefused as exc:
            return json.dumps({"status": "refused", "error": str(exc)}, ensure_ascii=False)
        except ValueError as exc:
            return _error(str(exc))

    def _save(self, kwargs: dict) -> str:
        from src.providers.session_context import current_llm_session_id

        content, description = str(kwargs.get("content") or ""), str(kwargs.get("description") or "")
        name, kind = str(kwargs.get("name") or ""), str(kwargs.get("kind") or "context")
        if self._unattended:
            if kind in ("preference", "rule"):  # standing instructions, not findings
                raise MemoryRefused(
                    "an unattended run cannot save a preference or rule; save a finding as fact, view or context"
                )
            # A name is the note's identity, so it cannot carry the label: keep it short and plain.
            name = neutralize_special_tokens(name)
            if len(name) > _UNATTENDED_NAME_CHARS or scan_prompt_injection(name):
                raise MemoryRefused(f"use a short plain name (at most {_UNATTENDED_NAME_CHARS} characters)")
            # The index shows the description: take it from the text, not from the label.
            description = mark_untrusted(description.strip() or first_sentence(content))
            content = mark_untrusted(content)
            path = self.memory.note_path(name.strip(), kind)
            existing = next((n for n in self.memory.notes() if n.path == path), None)
            if existing is not None:
                _refuse_attended(existing.body, f"'{existing.name}' was saved by an attended session or the user")
        path = self.memory.save(
            name, content, kind,
            description=description, symbols=kwargs.get("instruments") or (),
            session_id=current_llm_session_id(), agent_id=self._agent_id,
        )
        return _ok(f"Saved: {name}", path=str(path))

    def _thesis(self, kwargs: dict) -> str:
        from src.providers.session_context import current_llm_session_id

        reason, invalidation = str(kwargs.get("reason") or ""), str(kwargs.get("invalidation") or "")
        if self._unattended:
            reason, invalidation = mark_untrusted(reason), mark_untrusted(invalidation)
            current = get_thesis(self.memory, str(kwargs.get("symbol") or ""))
            if current is not None:
                _refuse_attended(current.reason, f"the {current.symbol} thesis was not opened by a scheduled run")
        thesis = save_thesis(
            self.memory, str(kwargs.get("symbol") or ""), reason,
            invalidation, status=kwargs.get("status"),
            session_id=current_llm_session_id(),
        )
        from src.memory.theses import add_months
        from src.memory.store import settings

        return _ok(
            f"Thesis saved: {thesis.symbol}", symbol=thesis.symbol, opened_at=thesis.opened_at.isoformat(),
            entry_price=thesis.entry_price, entry_as_of=thesis.entry_as_of, benchmark=thesis.benchmark,
            thesis_status=thesis.status, automation_id="thesis:" + thesis.symbol,
            horizons={f"{m}M": add_months(thesis.opened_at, m).isoformat()
                      for m in settings()["review_horizon_months"]},
            review_policy="New theses schedule 1/3/6M reviews while a worker runs. Check scheduled_research status for effective state.",
        )

    def _review(self, kwargs: dict) -> str:
        symbol = kwargs.get("symbol") or None
        if symbol and get_thesis(self.memory, symbol) is None:
            return _error(f"No thesis for {symbol}")
        rows = review_theses(self.memory, symbol)
        return _ok(f"{len(rows)} review row(s) written", rows=rows)

    def _recall(self, kwargs: dict) -> str:
        query = str(kwargs.get("query") or "").strip()
        if not query:
            return _error("query required")
        today = utc_now().date()
        theses = {} if self.memory.rules_only else {t.symbol: t for t in list_theses(self.memory)}
        known = set(theses) | {s for n in self.memory.notes() for s in n.symbols}
        named = mentioned_symbols(query, known)
        notes = [
            {
                "name": n.name, "kind": n.kind, "saved": n.updated_at.date().isoformat(), "by": n.source,
                "inputs": list(n.inputs), "stale": n.stale(today), "content": n.body[:2000],
            }
            for n in relevant_notes(self.memory, query, named, count=5)
        ]
        found_theses = [theses[s].recall_text(today, 10) for s in sorted(named) if s in theses]
        entries = [] if self.memory.rules_only else journal.search(self.memory, query)
        extra = {}
        if not (notes or found_theses or entries):
            # Live eval 2026-12-10: after an empty recall the model stopped looking, while the
            # research note it wanted was in a project.
            extra["next"] = "Research notes, hypotheses and strategies are not in memory: search them with project."
        return _ok(
            f"{len(notes)} note(s)", notes=notes, theses=found_theses, journal=entries,
            reminder="Memory is not evidence: re-fetch any figure before using it.", **extra,
        )

    def _forget(self, kwargs: dict) -> str:
        name = str(kwargs.get("name") or "")
        if self._unattended:
            raise MemoryRefused("an unattended run cannot forget; save a new note instead")
        if not name:
            return _error("name required")
        note = self.memory.find(name, kwargs.get("kind"))
        if note is None:
            return json.dumps({"status": "not_found", "message": f"Not found: {name}"}, ensure_ascii=False)
        self.memory.forget(note)
        return _ok(f"Removed: {note.name}")


def _refuse_attended(stored: str, what: str) -> None:
    """A scheduled run only rewrites what a scheduled run wrote (its text carries the label)."""
    if unmark_untrusted(stored) == stored:
        raise MemoryRefused(f"{what}; an unattended run can only add to memory, so use another name")


def _ok(message: str, **fields: Any) -> str:
    return json.dumps({"status": "ok", "message": message, **fields}, ensure_ascii=False)
