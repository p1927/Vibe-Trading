"""How a scheduled run that did not finish cleanly is recorded in the job store.

Fork-only sidecar for ``executor.py`` (an upstream file), ``lifecycle.py`` and the job-type
dispatchers, per docs/FORK_CONVENTIONS.md.

**One rule.** A run that did not finish cleanly ends with ``failure_kind`` set,
``consecutive_failures`` incremented, and ``last_error`` saying why. "Did not finish cleanly" means
it raised, its handler's own summary reported ``had_errors``, it timed out, or it was left RUNNING
and then recovered by the stale watchdog, executor shutdown, or stack boot/shutdown. D32's
failed-jobs check (``.claude/check_dev_ports.py``) reads exactly ``failure_kind`` /
``consecutive_failures``. A path that left them unset was a failed run D32 could not see. Before
this, four such paths existed. See ``.claude/backlog/items/2026-09-11-job-errors-recorded-as-success.md``.

**Why recovery records ``"dispatch"`` rather than a new kind.** ``ScheduledResearchJob.from_dict``
rejects any ``failure_kind`` outside its known set. A new kind written here would make the store unloadable for any older
pin a ``trade release update`` rollback lands on. The distinction lives in ``last_error`` instead.
"""

from __future__ import annotations

import json

from typing import Any

from src.tools.redaction import redact_payload
from src.scheduled_research.models import ScheduledResearchJob
from src.config.accessor import get_env_value

#: The kind a recovered (never-completed) run is recorded under. See the module docstring.
RECOVERED_FAILURE_KIND = "dispatch"

#: The ``job.config`` scratch key a handler leaves its result summary under; the executor moves it
#: to ``job.last_result_summary`` when the run ends (``executor._store_result_summary``). The one
#: definition: ``executor``, ``index_jobs`` and ``hub_calibration_jobs`` each used to carry a copy.
LAST_RESULT_CONFIG_KEY = "_last_result_summary"

_MAX_ERROR_CHARS = 1000


class HubNewsIngestCollectedNothingError(RuntimeError):
    """A closed ingest gate collected nothing. Record the failure and retry with backoff.

    The scheduler keeps the collector enabled so it can recover when the
    gate reopens, per 2026-09-07-zero-total-ingest-failure-path-unobserved-in-production.
    """


class JobRunHadErrorsError(RuntimeError):
    """A job handler returned normally, but its own summary reports ``had_errors``.

    Raised so the executor's ordinary exception path records the failure: ``failure_kind``,
    ``consecutive_failures``, backoff and auto-pause. That is the pattern
    ``index_jobs``' factor-snapshot branch already used. It stops only this job, never the
    scheduler.
    """


#: Largest ``last_result_summary`` persisted per run (bytes of JSON). It is served whole in every
#: ``/scheduled-runs`` list call, so one handler's 995 KB step result made the list unreadable.
RESULT_SUMMARY_MAX_BYTES = int(get_env_value("SCHEDULED_RESEARCH_RESULT_SUMMARY_MAX_BYTES", "49152"))


def cap_result_summary(summary: dict[str, Any], max_bytes: int | None = None) -> dict[str, Any]:
    """*summary* unchanged when small; otherwise a bounded stand-in that keeps the scalar fields
    and names each dropped field with its size."""
    limit = RESULT_SUMMARY_MAX_BYTES if max_bytes is None else max_bytes
    size = _json_size(summary)
    if size <= limit:
        return summary
    capped = {**_shrink(summary, limit), "truncated": True, "original_bytes": size}
    if _json_size(capped) <= limit:
        return capped
    # So many parts failed that their causes alone pass the cap: keep the flags and one line of them.
    flags = {k: v for k, v in summary.items() if isinstance(v, (bool, int, float))}
    if isinstance(summary.get("status"), str):
        flags["status"] = summary["status"][:100]
    return {**flags, "error": run_error_detail(capped), "truncated": True, "original_bytes": size}


def _json_size(value: Any) -> int:
    try:
        return len(json.dumps(value, default=str))
    except (TypeError, ValueError):
        return 10**9  # unserialisable: treated as oversized, replaced by a marker


#: What says why a part failed or declined: never cut away with the bulk around it.
_WHY_KEYS = ("error", "errors", "reason", "message", "refused")


def _bounded(value: Any, depth: int = 0) -> Any:
    """A short copy: first items of a list or dict, long strings clipped."""
    if isinstance(value, str):
        return value if len(value) <= 500 else value[:500] + "…[truncated]"
    if not isinstance(value, (dict, list, tuple)):
        return value
    if depth >= 2:
        return "…[truncated]"
    if isinstance(value, dict):
        return {k: _bounded(v, depth + 1) for k, v in list(value.items())[:8]}
    return [_bounded(v, depth + 1) for v in value[:3]]


def _diagnostics(node: dict[str, Any], depth: int = 0) -> dict[str, Any]:
    """The parts of a dropped dict that explain it: its why-keys and status flags, and the same for
    nested parts that carry a why-key (to the depth ``run_error_detail`` reads)."""
    out: dict[str, Any] = {k: _bounded(node[k]) for k in _WHY_KEYS if node.get(k)}
    if depth < 4:
        nested = ((k, _diagnostics(v, depth + 1)) for k, v in node.items() if isinstance(v, dict))
        out.update(list((k, found) for k, found in nested if found)[:20])
    if out:
        out.update({k: _bounded(node[k]) for k in ("status", "had_errors", "ok", "synced", "skipped") if k in node})
    return out


def _shrink(node: dict[str, Any], limit: int) -> dict[str, Any]:
    """Largest fields first: a nested dict keeps its small siblings (per-step statuses, counts) and
    loses only what does not fit; anything else too big becomes `{"truncated": True, "bytes": n}`, which
    still carries a dict's diagnostics and a list's count and first items."""
    out = dict(node)
    for key in sorted(out, key=lambda k: -_json_size(out[k])):
        if _json_size(out) <= limit:
            break
        child = out[key]
        if key in _WHY_KEYS:
            out[key] = _bounded(child)
            continue
        if isinstance(child, str):  # an error text stays readable, just bounded
            out[key] = child[:500] + "…[truncated]"
            continue
        if isinstance(child, dict) and len(child) > 1:
            out[key] = _shrink(child, max(limit // 2, 256))
        if _json_size(out) > limit or _json_size(out[key]) > limit:
            marker: dict[str, Any] = {"truncated": True, "bytes": _json_size(child)}
            if isinstance(child, dict):
                marker.update(_diagnostics(child))
            elif isinstance(child, (list, tuple)):
                sample = _bounded(child)
                marker["count"] = len(child)
                if _json_size(sample) <= limit // 8:
                    marker["first"] = sample
            out[key] = marker
    return out


def store_result_summary(job: ScheduledResearchJob) -> None:
    """The one place a handler's ``_last_result_summary`` scratch key becomes ``last_result_summary``."""
    raw = job.config.pop(LAST_RESULT_CONFIG_KEY, None)
    if isinstance(raw, dict):
        job.last_result_summary = cap_result_summary(redact_payload(raw))  # persisted and served


def record_interrupted_run(job: ScheduledResearchJob, reason: str, *, restart_artifact: bool = False) -> None:
    """Mark a run that was left RUNNING and never wrote its own outcome as a failed run.

    ``last_error`` is always overwritten. It used to be written only ``if not job.last_error``, so an
    older run's error survived into a record whose newest run failed differently, or left no trace.
    """
    job.failure_kind = RECOVERED_FAILURE_KIND
    # A run cut short by OUR restart (executor/stack shutdown, boot/startup recovery) is not the
    # job's failure: it stays visible (failure_kind + last_error) but must not stack toward
    # auto-pause. Only the mid-life stale watchdog (a real hang) counts.
    if not restart_artifact:
        job.consecutive_failures = int(job.consecutive_failures or 0) + 1
    job.last_error = reason[:_MAX_ERROR_CHARS]


#: Most per-part errors named in ``last_error``; the rest are counted, so one bad vendor day with
#: thirty failed factors still fits the 1000-char field and still says how many failed.
_MAX_ERROR_PARTS = 8


def run_error_detail(summary: Any) -> str:
    """The error text a handler summary carries, wherever it sits: every nested part holding an
    ``error``, or ``status == "error"`` with a ``reason`` (the global-macro EOD refresh's
    ``series.<name>`` and ``factors.factors.<market/key>`` parts), named by its path. One reader
    for every handler's shape, not a key per handler: the EOD refresh's two failed runs of
    2026-09-21/22 recorded only "no error detail in the summary" because this read ``results.*``
    alone (.claude/backlog/items/2026-09-23-global-macro-eod-refresh-error-detail-lost.md)."""
    parts: list[str] = []

    def walk(node: Any, path: str, depth: int) -> None:
        if not isinstance(node, dict) or depth > 4:
            return
        failed = node.get("status") == "error" or node.get("had_errors") is True or (
            (node.get("ok") is False or node.get("synced") is False)
            and not node.get("skipped") and not node.get("refused")
        )
        text = node.get("error") or (node.get("reason") if failed else None)
        errors = node.get("errors")
        if not text and isinstance(errors, list) and errors:
            text = "; ".join(str(e)[:200] for e in errors[:2])
        if not text and failed:  # calibration and backtest steps say why under "message"
            text = node.get("message")
        if text:
            parts.append(f"{path}: {text}" if path else str(text))
        for key, child in node.items():
            if isinstance(child, dict):
                walk(child, f"{path}.{key}" if path else str(key), depth + 1)

    walk(summary, "", 0)
    shown = "; ".join(parts[:_MAX_ERROR_PARTS])
    return shown + (f"; (+{len(parts) - _MAX_ERROR_PARTS} more)" if len(parts) > _MAX_ERROR_PARTS else "")


def raise_if_run_had_errors(job: ScheduledResearchJob, summary: Any, label: str) -> None:
    """Raise `JobRunHadErrorsError` when the handler's summary reports an error.

    Checks both ``had_errors`` (the convention most handlers use) and a bare
    ``status == "error"`` with no ``had_errors`` key at all (a second, inconsistent
    convention some handlers use instead — e.g. constituent-volume-snapshot's "no
    active broker session" / "no constituent symbols" paths). Either one means the
    run did not finish cleanly and must not be recorded ``completed``. See
    docs/DECISIONS.md D86: every handler now fails loud and visibly (this check
    always fires); whether a given job type also gets exempted from auto-pause for
    genuinely routine partial-vendor noise (the way ``hub_news_ingest``'s
    ``barren_collection`` is) stays a separate, per-branch decision.
    """
    if not isinstance(summary, dict):
        return
    if not (summary.get("had_errors") or summary.get("status") == "error"):
        return
    detail = run_error_detail(summary) or "no error detail in the summary"
    raise JobRunHadErrorsError(f"{label} for job {job.id} reported errors: {detail}")


def attach_summary(job: ScheduledResearchJob, summary: Any) -> None:
    """Leave a handler's summary on the record (the executor caps it, ``executor.cap_result_summary``)."""
    if isinstance(summary, dict) and summary:
        job.config[LAST_RESULT_CONFIG_KEY] = summary


def finish_run(job: ScheduledResearchJob, summary: Any, label: str) -> None:
    """End a handler the one way: leave its summary on the record, then fail the run if it says so.

    Many handlers computed a summary and dropped it (``last_result_summary: null`` on the record, so
    an operator could not tell a run that did nothing from one that worked), and several never read
    it for ``had_errors`` either, so a failed run read ``completed``. The executor caps the stored
    summary (``executor.cap_result_summary``), so this attaches it whole.
    """
    attach_summary(job, summary)
    raise_if_run_had_errors(job, summary, label)


__all__ = [
    "attach_summary",
    "JobRunHadErrorsError",
    "LAST_RESULT_CONFIG_KEY",
    "RECOVERED_FAILURE_KIND",
    "finish_run",
    "raise_if_run_had_errors",
    "record_interrupted_run",
    "run_error_detail",
]
