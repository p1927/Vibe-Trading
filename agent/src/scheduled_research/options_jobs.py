"""Scheduled options monitor jobs (plan refresh + position monitor stub)."""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextvars
import logging
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from src.config.accessor import get_env_config
from src.scheduled_research.child_dispatch import on_research_clock
from src.scheduled_research.models import JobStatus, ScheduledResearchJob, validate_schedule, DEFAULT_JOB_TIMEZONE
from src.scheduled_research.index_jobs import _reraise_pipeline_cancel
from src.scheduled_research.run_outcome import finish_run
from src.trade.hub_bridge import ensure_trade_stack_path

logger = logging.getLogger(__name__)

OPTIONS_MONITOR_ENABLE_SCHEDULER_ENV = "OPTIONS_MONITOR_ENABLE_SCHEDULER"
DEFAULT_OPTIONS_POLL_CRON = "*/5 * * * *"
# Env guard for the LLM-firing thesis-break auto-dispatch path. When set to a
# falsey value (0/false/no/off/""), the position monitor will still refresh
# the widget and emit the event log line, but it will NOT enqueue a full
# Vibe agent turn for every broken open position. Default ON so prod behaves
# as before; set to "0" in dev to avoid a flood of LLM calls every 5 min.
OPTIONS_AUTO_DISPATCH_THESIS_BREAK_ENV = "OPTIONS_AUTO_DISPATCH_THESIS_BREAK"

JOB_TYPE_OPTIONS_PLAN_REFRESH = "options_plan_refresh"
JOB_TYPE_OPTIONS_POSITION_MONITOR = "options_position_monitor"

# options-plan-refresh polls every 5min (OPTIONS_MONITOR_POLL_CRON) but was
# inheriting the *global* 45min dispatch_timeout_ms default, since its
# job_type has no dedicated staleness.py entry. Its per-ticker loop below
# calls the full options research pipeline synchronously with no bound, so a
# handful of slow tickers can legitimately blow well past 45min. Bound each
# ticker's refresh individually so one slow/stuck ticker can't consume the
# whole dispatch window, and size the job-level timeout to a handful of
# ticker-refresh cycles rather than the unrelated global default. See
# 2026-08-27-scheduler-dispatch-timeouts.
_OPTIONS_PLAN_REFRESH_PER_TICKER_TIMEOUT_S = 180
OPTIONS_PLAN_REFRESH_DISPATCH_TIMEOUT_MS = 20 * 60 * 1000

OPTIONS_JOB_TYPES = frozenset(
    {JOB_TYPE_OPTIONS_PLAN_REFRESH, JOB_TYPE_OPTIONS_POSITION_MONITOR}
)

_TRUE_VALUES = {"1", "true", "yes", "on"}


def is_options_scheduler_enabled(value: str | None = None) -> bool:
    """Return whether default options monitor jobs should register on startup."""
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    return (
        get_env_config().trade.options_monitor_enable_scheduler.strip().lower()
        in _TRUE_VALUES
    )


def is_options_thesis_break_auto_dispatch_enabled(
    value: str | None = None,
) -> bool:
    """Return whether ``run_options_position_monitor_job`` should auto-dispatch
    a full Vibe agent turn for every broken open position.

    Defaults to True (legacy behaviour). Set
    ``OPTIONS_AUTO_DISPATCH_THESIS_BREAK=0`` in dev to keep the widget
    refresh / event-log path while suppressing the per-tick LLM cascade.
    """
    if value is not None:
        return value.strip().lower() in _TRUE_VALUES
    raw = get_env_config().trade.options_auto_dispatch_thesis_break.strip().lower()
    return raw in _TRUE_VALUES


def is_options_monitor_active() -> bool:
    """The master monitor switch (unrelated to job registration; D80 out of scope).

    D80: this used to also require ``is_options_scheduler_enabled()``, a second
    dispatch-time read of the same env var that already governs the job's initial
    ``paused`` state at registration (``register_default_options_jobs``). A
    registered job is now controlled only by the scheduler's own pause — see
    docs/DECISIONS.md D80 — so this dispatch-time read is dropped rather than
    kept as a second on/off mechanism for the same switch.
    """
    _ensure_trade_integrations_on_path()
    from trade_integrations.monitor.config import is_monitor_enabled

    return is_monitor_enabled()


def _ensure_trade_integrations_on_path() -> None:
    ensure_trade_stack_path()


def refresh_options_research(ticker: str, *, config: dict[str, Any] | None = None) -> bool:
    """Run the options research pipeline and persist to hub when eligible."""
    _ensure_trade_integrations_on_path()
    from trade_integrations.context.hub import save_options_research
    from trade_integrations.dataflows.options_research.aggregator import run_options_research
    from trade_integrations.dataflows.options_research.market import is_options_research_eligible

    sym = str(ticker).strip().upper()
    if not sym or not is_options_research_eligible(sym):
        logger.debug("options research refresh skipped for %s: not eligible", sym or ticker)
        return False

    cfg = config or {}
    doc = run_options_research(
        sym,
        expiry_date=cfg.get("expiry_date"),
        lookahead_days=cfg.get("lookahead_days"),
    )
    save_options_research(doc)
    return True


def _ticker_needs_refresh(ticker: str, *, config: dict[str, Any] | None = None) -> tuple[bool, list[str]]:
    _ensure_trade_integrations_on_path()
    from trade_integrations.monitor.news_watcher import OPTIONS_PLAN_REFRESH_CONSUMER, check_material_news, news_since
    from trade_integrations.monitor.service import MonitorService

    reasons: list[str] = []
    since = news_since(ticker)
    headlines = check_material_news(ticker, since, consumer=OPTIONS_PLAN_REFRESH_CONSUMER)
    if headlines:
        reasons.append("material_news")

    report = MonitorService().evaluate_ticker(ticker)
    if report is not None and report.status in {"stale", "broken"}:
        reasons.extend(report.reasons or [report.status])

    return bool(reasons), reasons


def run_options_plan_refresh_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Refresh watchlist tickers when plans are stale or material news appears."""
    if not is_options_monitor_active():
        logger.info("options plan refresh skipped: monitor or scheduler disabled")
        return {"skipped": True, "reason": "monitor_disabled"}

    _ensure_trade_integrations_on_path()
    from trade_integrations.dataflows.index_research.pipeline_cancel import emit_stage_event
    from trade_integrations.dataflows.prediction_ledger_bridge import (
        reconcile_options_predictions,
    )
    from trade_integrations.monitor.config import get_monitor_config

    emit_stage_event("stage setup[reconcile_options_predictions]: starting")
    _setup_started = time.monotonic()
    reconciled = reconcile_options_predictions()
    emit_stage_event(
        f"stage setup[reconcile_options_predictions]: done in "
        f"{int((time.monotonic() - _setup_started) * 1000)}ms"
    )

    cfg = config or {}
    watchlist = list(cfg.get("watchlist") or [])
    if not watchlist:
        watchlist = list(get_monitor_config().watchlist)
    try:
        from trade_integrations.autonomous_agents.market import agent_execution_market
        from trade_integrations.autonomous_agents.store import list_agents
        from trade_integrations.dataflows.options_research.market import is_options_research_eligible
        from trade_integrations.watch_registry.store import list_watches

        emit_stage_event("stage setup[list_watches]: starting")
        _setup_started = time.monotonic()
        extra: set[str] = set()
        for watch in list_watches(active_only=True):
            for sym in watch.get("symbols") or []:
                s = str(sym).strip().upper()
                if s and is_options_research_eligible(s):
                    extra.add(s)
        emit_stage_event(
            f"stage setup[list_watches]: done in "
            f"{int((time.monotonic() - _setup_started) * 1000)}ms"
        )

        emit_stage_event("stage setup[list_agents]: starting")
        _setup_started = time.monotonic()
        for agent in list_agents() or []:
            if str(agent.get("status") or "") not in ("running", "paused"):
                continue
            if agent_execution_market(agent) == "US":
                continue
            for sym in agent.get("symbols") or []:
                s = str(sym).strip().upper()
                if s and is_options_research_eligible(s):
                    extra.add(s)
        emit_stage_event(
            f"stage setup[list_agents]: done in "
            f"{int((time.monotonic() - _setup_started) * 1000)}ms"
        )
        if extra:
            watchlist = sorted(set(watchlist) | extra)
    except Exception:
        # Not swallowed: the agents' and watches' symbols are half of what this job refreshes, and
        # `pass` here silently narrowed it to the static watchlist on every run while it read
        # `completed`. A failed lookup is a failed run (D36), retried on schedule.
        logger.exception("options plan refresh could not read the watch/agent symbols")
        raise

    if not watchlist:
        logger.info("options plan refresh skipped: no agent/watch symbols in scope")
        return {"skipped": True, "reason": "empty_watchlist", "reconciled_predictions": reconciled}

    refreshed: list[dict[str, Any]] = []
    skipped: list[str] = []
    ineligible: list[str] = []
    timed_out: list[str] = []
    errors: dict[str, dict[str, str]] = {}

    for raw_ticker in watchlist:
        ticker = str(raw_ticker).strip().upper()
        if not ticker:
            continue

        from trade_integrations.dataflows.options_research.market import is_options_research_eligible

        if not is_options_research_eligible(ticker):
            ineligible.append(ticker)
            continue

        try:
            needs_refresh, reasons = _ticker_needs_refresh(ticker, config=cfg)
        except Exception as exc:
            _reraise_pipeline_cancel(exc)
            # One ticker's failure must not starve the rest of the watchlist on every run; it is
            # reported (`errors`, had_errors) so the run still ends failed.
            logger.exception("options plan refresh: staleness check failed for %s", ticker)
            errors[ticker] = {"error": f"staleness check: {exc}"}
            continue
        if not needs_refresh:
            skipped.append(ticker)
            continue

        emit_stage_event(f"stage options_plan_refresh[{ticker}]: starting")
        stage_started = time.monotonic()
        # Bounded in its own thread. A timed-out ticker's thread is abandoned (the
        # pipeline call itself is not cancelled) rather than letting it stall the rest of
        # the watchlist. Not a `with` block: its exit is shutdown(wait=True), which joined
        # the timed-out thread and so stalled the watchlist anyway (runs hit the 2700 s
        # dispatch ceiling). The job runs in a child process (D244) that exits when the
        # run does, which ends an abandoned thread.
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        try:
            # the job's clock and budget follow into the worker
            future = pool.submit(contextvars.copy_context().run, refresh_options_research, ticker, config=cfg)
            try:
                did_refresh = future.result(timeout=_OPTIONS_PLAN_REFRESH_PER_TICKER_TIMEOUT_S)
            except concurrent.futures.TimeoutError:
                logger.error(
                    "options plan refresh timed out for %s after %ss; skipping",
                    ticker,
                    _OPTIONS_PLAN_REFRESH_PER_TICKER_TIMEOUT_S,
                )
                emit_stage_event(
                    f"stage options_plan_refresh[{ticker}]: timed out after "
                    f"{_OPTIONS_PLAN_REFRESH_PER_TICKER_TIMEOUT_S}s"
                )
                timed_out.append(ticker)
                continue
            except Exception as exc:
                _reraise_pipeline_cancel(exc)
                logger.exception("options plan refresh failed for %s", ticker)
                emit_stage_event(f"stage options_plan_refresh[{ticker}]: failed: {exc}")
                errors[ticker] = {"error": str(exc)}
                continue
        finally:
            pool.shutdown(wait=False)

        emit_stage_event(
            f"stage options_plan_refresh[{ticker}]: done in "
            f"{int((time.monotonic() - stage_started) * 1000)}ms (refreshed={did_refresh})"
        )
        if did_refresh:
            refreshed.append({"ticker": ticker, "reasons": reasons})
            logger.info("options plan refreshed for %s (%s)", ticker, ", ".join(reasons))

    return {
        "skipped": False,
        # A timed-out ticker is a plan that needed a refresh and did not get one: visible as
        # `degraded` (not a failure, so one chronically slow ticker cannot auto-pause the whole job).
        **({"status": "degraded"} if timed_out else {}),
        **({"had_errors": True, "errors": errors} if errors else {}),
        "reconciled_predictions": reconciled,
        "refreshed": refreshed,
        "unchanged": skipped,
        "ineligible": ineligible,
        "timed_out": timed_out,
    }


def run_options_position_monitor_job(config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Evaluate thesis breaks for open ledger entries and refresh superseding widgets."""
    if not is_options_monitor_active():
        logger.info("options position monitor skipped: monitor or scheduler disabled")
        return {"skipped": True, "reason": "monitor_disabled"}

    _ensure_trade_integrations_on_path()
    from trade_integrations.monitor.execution_ledger import list_open_entries
    from trade_integrations.monitor.service import MonitorService

    cfg = config or {}
    service = MonitorService()
    broken: list[dict[str, Any]] = []
    refreshed: list[dict[str, Any]] = []
    errors: dict[str, dict[str, str]] = {}
    for entry in list_open_entries():
        widget_id = str(entry.get("widget_id") or "").strip()
        try:
            _monitor_open_entry(service, entry, cfg, broken, refreshed, errors)
        except Exception as exc:
            _reraise_pipeline_cancel(exc)
            # One position's failure must not stop thesis checks on every other open position.
            logger.exception("options position monitor failed for widget=%s", widget_id)
            errors[widget_id or "?"] = {"error": str(exc)}

    return {
        "skipped": False,
        **({"had_errors": True, "errors": errors} if errors else {}),
        "broken": broken,
        "refreshed": refreshed,
    }


def _monitor_open_entry(
    service: Any,
    entry: dict[str, Any],
    cfg: dict[str, Any],
    broken: list[dict[str, Any]],
    refreshed: list[dict[str, Any]],
    errors: dict[str, dict[str, str]],
) -> None:
    """One open ledger entry: evaluate its thesis; on a break, refresh the widget and alert the agent."""
    from trade_integrations.context.hub import save_options_research
    from trade_integrations.dataflows.index_research.pipeline_cancel import emit_stage_event
    from trade_integrations.dataflows.options_research.aggregator import run_options_research
    from trade_integrations.dataflows.options_research.widget_payload import (
        build_options_trade_widget_from_doc,
    )

    widget_id = str(entry.get("widget_id") or "").strip()
    underlying = str(entry.get("underlying") or "").strip().upper()
    if not widget_id or not underlying:
        return

    emit_stage_event(f"stage options_position_monitor[{underlying}]: evaluating thesis")
    stage_started = time.monotonic()
    report = service.evaluate_position_thesis(widget_id)
    emit_stage_event(
        f"stage options_position_monitor[{underlying}]: thesis evaluated in "
        f"{int((time.monotonic() - stage_started) * 1000)}ms (broken={bool(report and report.broken)})"
    )
    if report is None or not report.broken:
        return

    broken.append(
        {
            "widget_id": widget_id,
            "underlying": underlying,
            "reasons": report.reasons,
            "severity": report.severity,
        }
    )

    from trade_integrations.dataflows.options_research.market import is_options_research_eligible

    if not is_options_research_eligible(underlying):
        return

    emit_stage_event(f"stage options_position_monitor[{underlying}]: running options research")
    stage_started = time.monotonic()
    doc = run_options_research(
        underlying,
        expiry_date=cfg.get("expiry_date"),
        lookahead_days=cfg.get("lookahead_days"),
    )
    emit_stage_event(
        f"stage options_position_monitor[{underlying}]: options research done in "
        f"{int((time.monotonic() - stage_started) * 1000)}ms"
    )
    save_options_research(doc)
    revision_reason = "; ".join(report.reasons)
    widget = build_options_trade_widget_from_doc(
        doc,
        supersedes=widget_id,
        revision_reason=revision_reason,
    )
    ledger_agent_id = str(entry.get("agent_id") or "").strip()
    if ledger_agent_id:
        widget["autonomous_agent_id"] = ledger_agent_id
    new_widget_id = widget.get("widget_id")
    if new_widget_id:
        from trade_integrations.trade_widgets.store import persist_trade_widget

        if persist_trade_widget(widget) is None:
            raise RuntimeError(f"thesis-break widget id {new_widget_id!r} is not a valid trade widget id")

    refreshed.append(
        {
            "old_widget_id": widget_id,
            "new_widget_id": new_widget_id,
            "underlying": underlying,
            "revision_reason": revision_reason,
        }
    )
    logger.info(
        "thesis break for %s (%s) — refreshed widget %s",
        underlying,
        revision_reason,
        new_widget_id,
    )

    if not is_options_thesis_break_auto_dispatch_enabled():
        # Widget refresh + event log already emitted above; skip the
        # LLM-firing auto-dispatch path to avoid a per-tick cascade
        # when many positions are broken (OPTIONS_AUTO_DISPATCH_THESIS_BREAK=0).
        logger.info(
            "thesis break for %s widget=%s — auto-dispatch suppressed "
            "(OPTIONS_AUTO_DISPATCH_THESIS_BREAK=0)",
            underlying,
            widget_id,
        )
        return
    # Shared alert-turn path (Trade sidecar): a normal strategy_revision turn
    # via nautilus_openalgo_bridge.vibe_trigger, not a bespoke session prompt.
    try:
        from trade_integrations.autonomous_agents.thesis_break import dispatch_options_thesis_break

        result = dispatch_options_thesis_break(
            underlying=underlying,
            widget_id=widget_id,
            reasons=list(report.reasons or []),
            new_plan_widget_id=str(new_widget_id or "").strip() or None,
        )
        logger.info(
            "thesis break dispatch for %s widget=%s: %s",
            underlying,
            widget_id,
            result.get("status"),
        )
    except Exception as exc:
        _reraise_pipeline_cancel(exc)
        # The widget is already refreshed, but the agent was never told its position's thesis broke:
        # a failed alert is a failed run (had_errors), not a log line under a `completed` record.
        logger.exception("thesis break agent dispatch failed for %s", underlying)
        errors[f"{widget_id}:dispatch"] = {"error": str(exc)}


def _dispatch_options_job_body(job: ScheduledResearchJob) -> None:
    job_type = str(job.config.get("job_type") or "")
    if job_type == JOB_TYPE_OPTIONS_PLAN_REFRESH:
        summary = run_options_plan_refresh_job(job.config)
        finish_run(job, summary, "options plan refresh")
        logger.info("options plan refresh completed for job %s: %s", job.id, summary)
        return
    if job_type == JOB_TYPE_OPTIONS_POSITION_MONITOR:
        summary = run_options_position_monitor_job(job.config)
        finish_run(job, summary, "options position monitor")
        logger.info("options position monitor completed for job %s: %s", job.id, summary)
        return
    raise ValueError(f"unsupported options job_type: {job_type!r}")


@on_research_clock
def dispatch_options_job_sync(job: ScheduledResearchJob) -> None:
    """Dispatch, with this run's per-ticker/per-entry stage events also reported live into the
    Scheduler tab's log buffer -- see index_jobs.dispatch_index_job_sync for the identical
    pattern and rationale. This job type has the clearest documented dispatch-timeout history
    of any scheduled module (2026-08-27-scheduler-dispatch-timeouts): a handful of slow tickers
    can blow well past the dispatch timeout with no visibility into which ticker was slow."""
    try:
        from trade_integrations.dataflows.index_research.pipeline_cancel import set_stage_sink
    except ImportError:
        _dispatch_options_job_body(job)
        return

    from src.scheduled_research.run_log_buffer import append_log

    set_stage_sink(lambda message: append_log(job.id, message))
    try:
        _dispatch_options_job_body(job)
    finally:
        set_stage_sink(None)


async def dispatch_options_job(job: ScheduledResearchJob) -> None:
    """Run an options job without blocking the asyncio event loop.

    `options_plan_refresh` (minutes of per-ticker research) runs in a supervised child process
    (Trade D244); the sub-second position monitor stays on an API thread.
    """
    from src.scheduled_research.child_dispatch import in_child
    from src.scheduled_research.run_log_buffer import run_logged

    heavy = str(job.config.get("job_type") or "") == JOB_TYPE_OPTIONS_PLAN_REFRESH
    await run_logged(job, in_child(dispatch_options_job_sync) if heavy else dispatch_options_job_sync)


def register_default_options_jobs(store) -> int:
    """Register default options monitor jobs when missing. Returns count created.

    D80: always registers — ``OPTIONS_MONITOR_ENABLE_SCHEDULER`` no longer gates
    registration itself (which left the family invisible/unresumable in the
    Scheduled UI when off); it now only decides whether newly-created jobs start
    paused, same as every other job family (docs/DECISIONS.md D80).
    """
    enabled = is_options_scheduler_enabled()

    _ensure_trade_integrations_on_path()
    from trade_integrations.monitor.config import get_monitor_config

    poll_cron = get_env_config().trade.options_monitor_poll_cron.strip()
    validate_schedule(poll_cron)
    watchlist = list(get_monitor_config().watchlist)

    now_ms = int(time.time() * 1000)
    reason = None if enabled else "OPTIONS_MONITOR_ENABLE_SCHEDULER disabled (D80)"
    defaults = [
        ScheduledResearchJob(
            id="options-plan-refresh",
            prompt="Refresh stale options research plans for monitor watchlist",
            schedule=poll_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={
                "job_type": JOB_TYPE_OPTIONS_PLAN_REFRESH,
                "watchlist": watchlist,
                "dispatch_timeout_ms": OPTIONS_PLAN_REFRESH_DISPATCH_TIMEOUT_MS,
            },
            paused=not enabled,
            auto_paused_reason=reason,
        ),
        ScheduledResearchJob(
            id="options-position-monitor",
            prompt="Monitor open options plan positions for thesis breaks",
            schedule=poll_cron,
            timezone=DEFAULT_JOB_TIMEZONE,
            next_run_at=now_ms,
            status=JobStatus.PENDING,
            created_at=now_ms,
            config={"job_type": JOB_TYPE_OPTIONS_POSITION_MONITOR},
            paused=not enabled,
            auto_paused_reason=reason,
        ),
    ]

    created = 0
    for job in defaults:
        if store.get(job.id) is not None:
            continue
        store.upsert(job)
        created += 1
        logger.info("registered default options monitor job %s (%s, paused=%s)", job.id, job.schedule, not enabled)
    return created
