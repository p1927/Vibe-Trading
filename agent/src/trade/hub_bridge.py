"""Bridge Vibe agent sessions to trade-stack hub research and TradingAgents debate."""

from __future__ import annotations

import logging
import re
import sys
import sysconfig
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any

from src.config.accessor import get_env_config
from src.trade.symbol_detect import (
    detect_finalize_intent,
)

if TYPE_CHECKING:
    from src.session.events import EventBus

logger = logging.getLogger(__name__)

# A human operator's own follow-up chat message asking the agent to retry a
# previously-failed action -- distinct from the scheduler turn (the attempt's structured turn_kind),
# which only the scheduler sets. Without this, prefetch_autonomous_context() below returns ""
# for every plain user chat turn (retry included), so the LLM has no fresh
# tool-state snapshot to check against and just repeats whatever it last said
# in that session's own chat history -- confirmed live: telling a real agent
# "the backend is fixed, retry" produced the identical stale tool-failure
# claim with zero fresh tool calls made (tool_trail: []), 6+ turns straight.
# See .claude/backlog/items/2026-08-27-autonomous-agent-stale-tool-failure-no-reverify.md.
_OPERATOR_RETRY_RE = re.compile(r"\bretry\b|\btry again\b", re.IGNORECASE)


def _is_operator_retry_message(content: str) -> bool:
    return bool(_OPERATOR_RETRY_RE.search(content or ""))


def requires_first_answer_tool_call(user_message: str, session_config: dict[str, Any] | None) -> bool:
    """True if this turn must call a real tool before its first answer is accepted.

    Two prior, softer countermeasures for the same failure both proved
    insufficient live: an instruction telling the model to re-verify a prior
    conclusion (it still didn't), and a content-based grounding check that
    only caught one narrow narrative shape (a fabricated identity lock) while
    missing the actual observed pattern (a fabricated multi-tool results
    table with no numeric claim to flag). Both were reverted -- see
    .claude/backlog/items/2026-08-29-autonomous-agent-retry-fix-not-live-effective.md.
    This is a hard, content-blind requirement instead: an operator-retry turn
    in an autonomous-agent session must make at least one real tool call
    before its first answer is accepted, full stop -- no classifier to fool.
    """
    from src.trade.session_context import is_autonomous_agent_session

    return is_autonomous_agent_session(dict(session_config or {})) and _is_operator_retry_message(
        user_message
    )


session_widget_emitted: dict[str, dict[str, float]] = {}
WIDGET_EMIT_DEDUP_SECONDS = 10 * 60
# Match the bounded insertion-order dedup pattern used by channel message caches.
_WIDGET_MAX_SESSIONS = 256
_WIDGET_MAX_KEYS_PER_SESSION = 64
_WIDGET_PRUNE_SECONDS = 60
_widget_pruned_at = float("-inf")
_widget_lock = threading.Lock()


def _prune_widget_emits(now: float) -> None:
    """Expire inactive sessions periodically, rather than scan all sessions per widget."""
    global _widget_pruned_at
    if now < _widget_pruned_at or now - _widget_pruned_at >= _WIDGET_PRUNE_SECONDS:
        for sid, emits in list(session_widget_emitted.items()):
            for key, last in list(emits.items()):
                if not 0 <= now - last < WIDGET_EMIT_DEDUP_SECONDS:
                    del emits[key]
            if not emits:
                del session_widget_emitted[sid]
        _widget_pruned_at = now



def trade_repo_root() -> Path | None:
    """Locate the trade monorepo root when co-located with vibetrading."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        if (parent / "integrations" / "trade_integrations").is_dir():
            return parent
    env = get_env_config().trade.trade_stack_root.strip()
    if env:
        path = Path(env).expanduser().resolve()
        if (path / "integrations" / "trade_integrations").is_dir():
            return path
    return None


def _first_installed_path_index() -> int:
    """Where a Trade source root goes on ``sys.path``: ahead of the stdlib and site-packages (so a
    worktree's checkout beats the ``.pth``/editable copy of the main checkout) but BEHIND every
    project entry already there. Inserted at 0, ``<trade>/tradingagents`` (which holds top-level
    ``tests/``, ``cli/``, ``scripts/``, ``main.py``) shadowed this agent's own ``tests``/``cli`` for any
    module not yet imported (2026-10-14-trade-stack-path-shadows-top-level-names)."""
    stdlib = {sysconfig.get_paths()["stdlib"], sysconfig.get_paths()["platstdlib"]}
    for index, entry in enumerate(sys.path):
        if entry in stdlib or entry.endswith(".zip") or "site-packages" in entry:
            return index
    return len(sys.path)


def ensure_trade_stack_path() -> Path:
    root = trade_repo_root()
    if root is None:
        raise RuntimeError(
            "Trade stack not found — set TRADE_STACK_ROOT or run Vibe from the trade repo"
        )
    integrations = root / "integrations"
    tradingagents = root / "tradingagents"
    for path in (integrations, tradingagents):
        if path.is_dir() and str(path) not in sys.path:
            sys.path.insert(_first_installed_path_index(), str(path))
    if get_env_config().trade.trade_integrations_skip_apply != "1":
        import trade_integrations  # noqa: F401
    return root


def agent_now_utc() -> datetime:
    """The agent's "now" (Trade D75): the stock simulator's replay clock while it replays,
    else the wall clock. Standalone vibetrading (no Trade stack, so no simulator) is live."""
    if trade_repo_root() is None:
        return datetime.now(timezone.utc)
    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.replay_clock import current_utc

    return current_utc()


def _options_auto_widget_enabled() -> bool:
    val = get_env_config().trade.options_auto_widget_on_prefetch.strip().lower()
    return val not in ("0", "false", "no", "off")


def _index_auto_widget_enabled() -> bool:
    val = get_env_config().trade.index_auto_widget_on_prefetch.strip().lower()
    return val not in ("0", "false", "no", "off")


def _widget_dedup_key(ticker: str, widget_kind: str) -> str:
    return f"{ticker.strip().upper()}:{widget_kind.strip().lower()}"


def _should_emit_widget(session_id: str, ticker: str, now: float, *, widget_kind: str = "options") -> bool:
    if not session_id:
        return False
    key = _widget_dedup_key(ticker, widget_kind)
    with _widget_lock:
        _prune_widget_emits(now)
        last = session_widget_emitted.get(session_id, {}).get(key)
        return last is None or not 0 <= now - last < WIDGET_EMIT_DEDUP_SECONDS


def _record_widget_emitted(
    session_id: str,
    ticker: str,
    now: float,
    *,
    widget_kind: str = "options",
) -> None:
    if not session_id:
        return
    key = _widget_dedup_key(ticker, widget_kind)
    with _widget_lock:
        _prune_widget_emits(now)
        # Refresh insertion order so capacity eviction removes the least recently emitted.
        emits = session_widget_emitted.pop(session_id, {})
        emits.pop(key, None)
        emits[key] = now
        while len(emits) > _WIDGET_MAX_KEYS_PER_SESSION:
            del emits[next(iter(emits))]
        session_widget_emitted[session_id] = emits
        while len(session_widget_emitted) > _WIDGET_MAX_SESSIONS:
            del session_widget_emitted[next(iter(session_widget_emitted))]


def emit_trade_widget(
    event_bus: EventBus | None,
    session_id: str,
    ticker: str,
    *,
    kind: str,
    widget_intent: str,
    session_config: dict[str, Any] | None = None,
    dedup: bool = True,
) -> bool:
    """The one build -> capability gate -> presentability -> persist -> emit path for a trade
    widget (kind "options" or "index"). Used by the research prefetch and the widget guard
    (D306). Returns True when the widget was emitted."""
    now = time.time()
    if dedup and not _should_emit_widget(session_id, ticker, now, widget_kind=kind):
        return False
    try:
        ensure_trade_stack_path()
        from trade_integrations.autonomous_agents.intent_capabilities import (
            attach_capabilities_metadata,
            prefetch_widget_intent_allowed,
            resolve_capabilities,
        )
        from trade_integrations.trade_widgets.presentability import (
            apply_widget_metadata,
            is_widget_presentable,
        )
        from trade_integrations.trade_widgets.store import persist_trade_widget

        if kind == "options":
            from trade_integrations.dataflows.options_research.widget_payload import (
                build_options_trade_widget as build,
            )
        elif kind == "index":
            from trade_integrations.dataflows.index_research.widget_payload import (
                build_index_trade_widget as build,
            )
        else:
            raise ValueError(f"unknown trade widget kind {kind!r}")

        caps = resolve_capabilities(session_config=session_config)
        if not prefetch_widget_intent_allowed(widget_intent, caps):
            logger.debug(
                "Skip %s widget emit: capabilities block intent=%s session=%s",
                kind, widget_intent, session_id,
            )
            return False
        widget = build(ticker, refresh=widget_intent == "execute_refresh", widget_intent=widget_intent)
        apply_widget_metadata(widget, widget_intent)
        if not is_widget_presentable(widget, widget_intent, session_config=session_config):
            logger.debug(
                "Skip %s widget emit: presentability failed intent=%s ticker=%s session=%s",
                kind, widget_intent, ticker, session_id,
            )
            return False
        attach_capabilities_metadata(widget, session_config=session_config)
        if persist_trade_widget(widget) is None:
            # The store refuses an id outside its pattern (a ticker like "M&M"): emitting it would hand
            # the UI a widget that execute-basket can never load.
            raise ValueError(f"trade widget id {widget.get('widget_id')!r} is not persistable")
        _emit(event_bus, session_id, "trade_plan.widget", widget)
        _record_widget_emitted(session_id, ticker, now, widget_kind=kind)
        return True
    except Exception:
        logger.exception("Failed to auto-emit %s widget for %s", kind, ticker)
        return False


def _staleness_report_to_dict(report: Any) -> dict[str, Any]:
    as_of = getattr(report, "as_of", None)
    return {
        "status": report.status,
        "reasons": list(report.reasons or []),
        "suggested_action": report.suggested_action,
        "plan_spot": report.plan_spot,
        "live_spot": report.live_spot,
        "spot_drift_pct": report.spot_drift_pct,
        "age_minutes": report.age_minutes,
        "as_of": as_of.isoformat() if hasattr(as_of, "isoformat") else (str(as_of) if as_of else None),
    }


def _maybe_evaluate_plan_staleness(
    artifact: dict[str, Any],
    ticker: str,
    asset_type: str,
    event_bus: EventBus | None,
    session_id: str,
) -> None:
    if asset_type != "options" or not artifact:
        return
    try:
        from trade_integrations.monitor.service import MonitorService

        if not MonitorService.is_enabled():
            return
        report = MonitorService().evaluate_ticker(ticker)
        if not report:
            return
        artifact["staleness"] = _staleness_report_to_dict(report)
        if report.status != "fresh":
            key = ticker.strip().upper()
            _emit(
                event_bus,
                session_id,
                "plan.stale",
                {
                    "ticker": key,
                    "status": report.status,
                    "reasons": report.reasons,
                    "suggested_action": report.suggested_action,
                },
            )
    except Exception:
        logger.exception("Plan staleness evaluation failed for %s", ticker)


def _emit(event_bus: EventBus | None, session_id: str, event_type: str, data: dict[str, Any]) -> None:
    if event_bus is None or not session_id:
        return
    try:
        event_bus.emit(session_id, event_type, data)
        _emit_provenance(event_bus, session_id, event_type, data)
        if event_type == "trade_plan.widget" and isinstance(data, dict):
            from src.trade.plan_widget_hook import notify_trade_plan_widget

            notify_trade_plan_widget(session_id, data)
    except Exception:
        logger.exception("Failed to emit %s for session %s", event_type, session_id)


def _emit_provenance(
    event_bus: EventBus,
    session_id: str,
    event_type: str,
    data: dict[str, Any],
) -> None:
    if event_type not in {"research.artifact", "research.debate"}:
        return
    try:
        from src.provenance.hook import record_from_event

        source = record_from_event(session_id, event_type, data)
        if source:
            event_bus.emit(session_id, "provenance.source", {"source": source.to_dict()})
    except Exception:
        logger.exception("Failed to record provenance for %s", event_type)


def prefetch_hub_plan(ticker: str, asset_type: str) -> dict[str, Any] | None:
    """Load or generate the structured trade plan for the side-panel artifact."""
    ensure_trade_stack_path()
    from trade_integrations.context.hub import (
        is_options_cache_fresh,
        is_stock_cache_fresh,
        load_options_research_json,
        load_stock_research_json,
    )
    from trade_integrations.dataflows.options_research.market import is_options_research_eligible

    key = ticker.strip().upper()
    if asset_type == "index":
        return prefetch_index_hub_plan(key)
    if asset_type == "options" and is_options_research_eligible(key):
        from trade_integrations.tools.options_research_tools import fetch_options_research_report

        use_cache = is_options_cache_fresh(key)
        fetch_options_research_report(key, use_cache=use_cache)
        doc = load_options_research_json(key)
        if doc is None:
            return None
        payload = _options_doc_to_panel(doc)
        payload["asset_type"] = "options"
        return payload

    from trade_integrations.context.hub import is_stock_research_eligible

    if is_stock_research_eligible(key):
        from trade_integrations.tools.stock_research_tools import fetch_stock_research_report

        use_cache = is_stock_cache_fresh(key)
        fetch_stock_research_report(key, use_cache=use_cache)
        doc = load_stock_research_json(key)
        if doc is None:
            return None
        payload = _stock_doc_to_panel(doc)
        payload["asset_type"] = "stock"
        return payload

    if is_options_research_eligible(key):
        return prefetch_hub_plan(key, "options")
    return None


def prefetch_index_hub_plan(ticker: str) -> dict[str, Any] | None:
    """Load or generate structured index research for the side-panel artifact."""
    ensure_trade_stack_path()
    from trade_integrations.context.hub import (
        is_index_research_cache_fresh,
        load_index_research_json,
    )
    from trade_integrations.tools.index_research_tools import (
        fetch_index_research_report,
        is_index_research_eligible,
    )

    key = ticker.strip().upper()
    if not is_index_research_eligible(key):
        return None

    use_cache = is_index_research_cache_fresh(key)
    fetch_index_research_report(key, use_cache=use_cache)
    doc = load_index_research_json(key)
    if doc is None:
        return None
    payload = _index_doc_to_panel(doc)
    payload["asset_type"] = "index"
    return payload


def _index_doc_to_panel(doc) -> dict[str, Any]:
    from trade_integrations.dataflows.index_research.format import news_influence_lines

    pred = doc.prediction or {}
    factor_exp = doc.factor_explanation or {}
    contributors = factor_exp.get("contributors") or []
    errors = []
    for stage in doc.stages or []:
        if getattr(stage, "status", None) == "error":
            errors.extend(getattr(stage, "errors", None) or [])

    warnings: list[str] = list(getattr(doc, "data_warnings", None) or [])
    if getattr(doc, "spot_error", None):
        warnings.append(
            f"Live spot unavailable — re-login INDmoney in OpenAlgo ({doc.spot_error})"
        )
    if not pred.get("view"):
        warnings.append("Index prediction incomplete — refresh index research.")
    if not contributors:
        warnings.append("Factor attribution not available yet — run index research refresh.")

    pipeline_log = list(doc.pipeline_log or [])
    if not pipeline_log and doc.stages:
        for stage in doc.stages:
            status = getattr(stage, "status", "ok")
            vendor = getattr(stage, "vendor", "") or getattr(stage, "stage", "stage")
            msg = f"{getattr(stage, 'stage', 'stage')}: {status}"
            if status == "error" and getattr(stage, "errors", None):
                msg = f"{msg} — {'; '.join(stage.errors[:2])}"
            pipeline_log.append(
                {
                    "stage": str(getattr(stage, "stage", "stage")),
                    "message": msg,
                    "level": "error" if status == "error" else "warn" if status == "partial" else "info",
                    "at": getattr(stage, "fetched_at", doc.as_of).isoformat()
                    if hasattr(getattr(stage, "fetched_at", None), "isoformat")
                    else str(doc.as_of),
                    "detail": {"vendor": vendor, "status": status},
                }
            )
    if not pipeline_log and pred.get("view"):
        pipeline_log.append(
            {
                "stage": "cached",
                "message": f"Loaded hub artifact from {doc.as_of}",
                "level": "info",
                "at": doc.as_of.isoformat() if hasattr(doc.as_of, "isoformat") else str(doc.as_of),
                "detail": {},
            }
        )

    status = "ready" if pred.get("view") and contributors else (
        "partial" if pred.get("view") or contributors else "incomplete"
    )

    return {
        "ticker": doc.ticker,
        "underlying": doc.ticker,
        "asset_type": "index",
        "as_of": doc.as_of.isoformat() if hasattr(doc.as_of, "isoformat") else str(doc.as_of),
        "constituents_as_of": getattr(doc, "constituents_as_of", None),
        "horizon": doc.horizon or {},
        "spot": doc.spot,
        "spot_source": getattr(doc, "spot_source", None),
        "spot_error": getattr(doc, "spot_error", None),
        "prediction": pred,
        "news_influence": news_influence_lines(doc),
        "regime": doc.regime or {},
        "scenarios": doc.scenarios or [],
        "factor_explanation": factor_exp,
        "factor_sensitivity": doc.factor_sensitivity or [],
        "event_impact_curves": doc.event_impact_curves or [],
        "upcoming_events": doc.upcoming_events or [],
        "global_factors": doc.global_factors or [],
        "sector_breadth": doc.sector_breadth or {},
        "constituent_signals": doc.constituent_signals or [],
        "top_factors": contributors[:8],
        "news_impact": getattr(doc, "news_impact", None) or {},  # the page counts the run's embedded headlines
        "accuracy": doc.accuracy or {},
        "plan_status": status,
        "data_warnings": warnings,
        "stage_errors": errors[:3],
        "pipeline_log": pipeline_log,
    }


def _options_doc_to_panel(doc) -> dict[str, Any]:
    rec = doc.recommended or {}
    errors = []
    for stage in doc.stages or []:
        if getattr(stage, "status", None) == "error":
            errors.extend(getattr(stage, "errors", None) or [])
    warnings = []
    if not rec.get("name"):
        if errors:
            warnings.append(
                "Live option chain was unavailable — strategies could not be ranked. "
                "Ensure OpenAlgo is running, then ask the agent to refresh."
            )
        elif not doc.ranked_strategies:
            warnings.append(
                "No strategies ranked yet. Ask the agent to run a fresh options research pass."
            )
    status = "ready" if rec.get("name") and doc.ranked_strategies else (
        "partial" if doc.ranked_strategies or rec.get("name") else "incomplete"
    )
    return {
        "ticker": doc.underlying,
        "underlying": doc.underlying,
        "asset_type": "options",
        "as_of": doc.as_of.isoformat() if hasattr(doc.as_of, "isoformat") else str(doc.as_of),
        "expiry": doc.expiry or None,
        "spot": doc.spot,
        "prediction": doc.prediction or {},
        "events": doc.events or [],
        "scenarios": doc.scenarios or [],
        "ranked_strategies": doc.ranked_strategies or [],
        "recommended": rec,
        "recommended_name": rec.get("name"),
        "recommended_rationale": rec.get("rationale"),
        "recommended_tier": rec.get("tier"),
        "recommended_score": rec.get("score"),
        "recommended_legs": rec.get("legs") or [],
        "max_profit": rec.get("max_profit"),
        "max_loss": rec.get("max_loss"),
        "plan_status": status,
        "data_warnings": warnings,
        "stage_errors": errors[:3],
    }


def _stock_doc_to_panel(doc) -> dict[str, Any]:
    rec = doc.recommended or {}
    action = rec.get("action") or rec.get("side") or prediction_action(doc.prediction or {})
    rationale = rec.get("rationale") or _stock_action_rationale(action, doc.prediction or {})
    status = "ready" if rec.get("name") or action else "incomplete"
    return {
        "ticker": doc.ticker,
        "underlying": doc.ticker,
        "asset_type": "stock",
        "as_of": doc.as_of.isoformat() if hasattr(doc.as_of, "isoformat") else str(doc.as_of),
        "spot": doc.spot,
        "prediction": doc.prediction or {},
        "events": doc.events or [],
        "scenarios": doc.scenarios or [],
        "ranked_strategies": doc.ranked_strategies or [],
        "recommended": rec,
        "recommended_name": rec.get("name") or action,
        "recommended_rationale": rationale,
        "recommended_tier": rec.get("tier"),
        "recommended_score": rec.get("score"),
        "plan_status": status,
        "data_warnings": [] if status == "ready" else ["Stock plan incomplete — refresh research for a clear entry view."],
        "stage_errors": [],
    }


def prediction_action(prediction: dict) -> str | None:
    view = str(prediction.get("view") or "").lower()
    if view in {"bullish", "buy"}:
        return "buy"
    if view in {"bearish", "sell"}:
        return "sell"
    if "bear" in view:
        return "sell"
    if "bull" in view:
        return "buy"
    if view:
        return "hold"
    return None


def _stock_action_rationale(action: str | None, prediction: dict) -> str:
    view = format_view_plain(prediction.get("view"))
    if action == "buy":
        return f"Stock view: accumulate / go long ({view})." if view else "Stock view: accumulate / go long."
    if action == "sell":
        return f"Stock view: reduce or exit ({view})." if view else "Stock view: reduce or exit."
    if action == "hold":
        return f"Stock view: hold — no strong directional edge ({view})." if view else "Stock view: hold."
    return "No stock action ranked yet."


def format_view_plain(view: object) -> str:
    if not view:
        return "neutral"
    text = str(view).replace("_", " ")
    mapping = {
        "event volatility": "event-driven volatility",
    }
    return mapping.get(text.lower(), text)


def newer_run_failure(ticker: str, as_of) -> dict[str, str] | None:
    """``{"at", "error"}`` of the newest run that failed after the forecast dated ``as_of`` was made, else None.

    Both kinds of run: a full run (manual or weekly, the index-prediction job store) and the scheduled light
    refresh, whose failure is recorded only on its scheduled job."""
    from datetime import datetime, timezone

    from src.scheduled_research.store import ScheduledResearchJobStore
    from src.trade.index_prediction_run_jobs import _STORE

    key = ticker.strip().upper()
    since = as_of.timestamp() if hasattr(as_of, "timestamp") else datetime.fromisoformat(str(as_of)).timestamp()
    failures: list[tuple[float, str]] = []
    manual = _STORE.latest_finished(key)
    if manual and manual.get("status") == "error":
        failures.append((float(manual.get("_finished_at") or 0), str(manual.get("error") or "run failed")))
    for job in ScheduledResearchJobStore().list_jobs():
        config = job.config or {}
        if config.get("job_type") not in ("index_research", "index_plan_refresh"):
            continue
        if str(config.get("ticker") or "NIFTY").upper() == key and job.failure_kind and job.last_run_at:
            failures.append((job.last_run_at / 1000.0, str(job.last_error or "run failed")))
    newer = [f for f in failures if f[0] > since]
    if not newer:
        return None
    at, error = max(newer)
    return {"at": datetime.fromtimestamp(at, timezone.utc).isoformat(), "error": error[:300]}


def load_hub_plan_artifact(ticker: str, asset_type: str = "options") -> dict[str, Any] | None:
    """Read cached hub plan without regenerating."""
    ensure_trade_stack_path()
    from trade_integrations.context.hub import load_options_research_json, load_stock_research_json
    from trade_integrations.dataflows.options_research.market import is_options_research_eligible

    key = ticker.strip().upper()
    if asset_type == "index":
        from trade_integrations.context.hub import load_index_research_json

        doc = load_index_research_json(key)
        if not doc:
            return None
        payload = _index_doc_to_panel(doc)
        try:
            failed = newer_run_failure(key, doc.as_of)
        except Exception:  # the forecast is still served; the job pages report the run
            logger.warning("could not check for a newer failed run of %s", key, exc_info=True)
            failed = None
        if failed:
            payload["newer_run_failed"] = failed
        return payload
    if asset_type == "stock":
        doc = load_stock_research_json(key)
        return _stock_doc_to_panel(doc) if doc else None
    doc = load_options_research_json(key)
    if doc:
        payload = _options_doc_to_panel(doc)
        payload["asset_type"] = "options"
        return payload
    if is_options_research_eligible(key):
        return None
    doc = load_stock_research_json(key)
    if doc:
        payload = _stock_doc_to_panel(doc)
        payload["asset_type"] = "stock"
        return payload
    return None


def load_debate_artifact(ticker: str) -> dict[str, Any] | None:
    ensure_trade_stack_path()
    from trade_integrations.context.hub import load_agent_debate_json

    return load_agent_debate_json(ticker.strip().upper())


def is_debate_running(ticker: str) -> bool:
    ensure_trade_stack_path()
    from trade_integrations.bridge.agent_debate import is_debate_running as _is_running

    return _is_running(ticker)


def run_agent_debate_sync(ticker: str, *, asset_type: str = "stock") -> dict[str, Any]:
    ensure_trade_stack_path()
    from trade_integrations.bridge.agent_debate import run_agent_debate_locked
    from trade_integrations.bridge.hub_context import infer_debate_asset_type

    key = ticker.strip().upper()
    resolved_asset = infer_debate_asset_type(key, asset_type)
    return run_agent_debate_locked(key, asset_type=resolved_asset)


def prefetch_research_for_message(
    session_id: str,
    content: str,
    event_bus: EventBus | None = None,
    session_config: dict[str, Any] | None = None,
) -> str:
    """Prefetch hub plan, emit SSE artifact, return agent context block (may be empty)."""
    try:
        ensure_trade_stack_path()
    except RuntimeError:
        logger.debug("Trade stack path unavailable for research prefetch")
        return ""

    from src.trade.session_context import (
        classify_prefetch_widget_intent,
        infer_prefetch_asset_type,
        resolve_prefetch_ticker,
    )

    ticker = resolve_prefetch_ticker(session_config, content)
    if not ticker:
        return ""

    widget_intent = classify_prefetch_widget_intent(session_config, content)
    asset_type = infer_prefetch_asset_type(session_config, ticker, content)
    artifact: dict[str, Any] | None = None
    index_artifact: dict[str, Any] | None = None

    from src.session.news_scenario_profile import is_news_scenario_session

    news_scenario_mode = is_news_scenario_session(session_config)
    try:
        if news_scenario_mode:
            from trade_integrations.dataflows.index_research.pipeline_snapshot import (
                load_pipeline_doc_from_hub,
                normalize_as_of,
            )

            pipeline_as_of = str((session_config or {}).get("pipeline_as_of") or "")
            doc = load_pipeline_doc_from_hub(ticker)
            if doc and normalize_as_of(doc.as_of) == normalize_as_of(pipeline_as_of):
                index_artifact = _index_doc_to_panel(doc)
                index_artifact["asset_type"] = "index"
        else:
            artifact = prefetch_hub_plan(ticker, asset_type)
        if artifact:
            _maybe_evaluate_plan_staleness(artifact, ticker, asset_type, event_bus, session_id)
            _emit(
                event_bus,
                session_id,
                "research.artifact",
                {"ticker": ticker, "asset_type": asset_type, "artifact": artifact},
            )
            from trade_integrations.bridge.hub_context import has_strategy_options_to_present

            if (
                asset_type == "options"
                and artifact.get("plan_status") in ("ready", "partial")
                and has_strategy_options_to_present(artifact)
                and _options_auto_widget_enabled()
                and widget_intent in ("options_strategy", "execute_refresh")
            ):
                emit_trade_widget(
                    event_bus,
                    session_id,
                    ticker,
                    kind="options",
                    widget_intent=widget_intent,
                    session_config=session_config,
                )

        from trade_integrations.tools.index_research_tools import is_index_research_eligible

        if is_index_research_eligible(ticker) and not news_scenario_mode:
            index_artifact = prefetch_index_hub_plan(ticker)
            if index_artifact:
                _emit(
                    event_bus,
                    session_id,
                    "research.artifact",
                    {"ticker": ticker, "asset_type": "index", "artifact": index_artifact},
                )
                if (
                    index_artifact.get("plan_status") in ("ready", "partial")
                    and _index_auto_widget_enabled()
                    and widget_intent == "index_outlook"
                ):
                    emit_trade_widget(
                        event_bus,
                        session_id,
                        ticker,
                        kind="index",
                        widget_intent=widget_intent,
                        session_config=session_config,
                    )
        elif news_scenario_mode and index_artifact:
            _emit(
                event_bus,
                session_id,
                "research.artifact",
                {"ticker": ticker, "asset_type": "index", "artifact": index_artifact},
            )
    except Exception:
        logger.exception("Hub prefetch failed for %s", ticker)

    from trade_integrations.bridge.hub_context import format_research_context_for_agent

    debate_artifact = load_debate_artifact(ticker)
    context = format_research_context_for_agent(
        artifact,
        index_artifact=index_artifact,
        debate_artifact=debate_artifact,
        widget_intent=widget_intent,
        session_config=session_config,
    )
    if detect_finalize_intent(content):
        _maybe_start_debate(session_id, ticker, asset_type, event_bus)
    return context


def prefetch_autonomous_context(
    session_id: str,
    content: str,
    session_config: dict[str, Any] | None = None,
) -> str:
    """Inject expanded agent learning/progress for autonomous scheduler turns, and for
    a human operator's own retry follow-up in an active autonomous-agent session (see
    _is_operator_retry_message above) -- otherwise a "the backend is fixed, retry"
    message gets no fresh tool-state snapshot and the LLM just repeats its last stale
    conclusion from chat history instead of re-checking.
    """
    try:
        ensure_trade_stack_path()
    except RuntimeError:
        return ""
    from src.session.autonomous_agent_profile import is_autonomous_agent_session, scheduler_turn_kind

    cfg = dict(session_config or {})
    if not is_autonomous_agent_session(cfg):
        return ""
    # The turn kind arrives as data on the attempt (D220), never parsed from the prompt text.
    turn_kind = scheduler_turn_kind(cfg)
    if not turn_kind:
        if not _is_operator_retry_message(content):
            return ""
        # An operator retry is a chat turn. "strategy_revision" is the kind whose progress
        # block carries the fresh, tool-backed portfolio_greeks/live_pop snapshot a retry
        # needs to re-check prior tool failures against, not just repeat them from memory.
        turn_kind = "strategy_revision"
    agent_id = str(cfg.get("autonomous_agent_id") or "").strip()
    if not agent_id:
        return ""
    try:
        from trade_integrations.autonomous_agents.context_prefetch import (
            format_autonomous_context_for_prefetch,
        )
        from trade_integrations.autonomous_agents.store import get_agent

        agent = get_agent(agent_id)
        if not agent:
            return ""
        if agent.get("simulation_agent") is True:
            from trade_integrations.autonomous_agents.replay_clock import (
                agent_clock,
                fixed_replay_clock,
                require_active_replay_cutoff,
            )

            cutoff = require_active_replay_cutoff(agent)
            with agent_clock(agent), fixed_replay_clock(cutoff):
                context = format_autonomous_context_for_prefetch(agent=agent, turn_kind=turn_kind)
            if require_active_replay_cutoff(agent) < cutoff:
                return ""
            return context
        return format_autonomous_context_for_prefetch(agent=agent, turn_kind=turn_kind)
    except Exception:
        logger.exception("Autonomous context prefetch failed for %s", agent_id)
        if scheduler_turn_kind(cfg):
            # The turn prompt no longer repeats learning/progress (D220): a scheduler turn
            # without its context must fail, not run blind.
            raise
        return ""


def _maybe_start_debate(
    session_id: str,
    ticker: str,
    asset_type: str,
    event_bus: EventBus | None,
) -> None:
    cached = load_debate_artifact(ticker)
    try:
        ensure_trade_stack_path()
        from trade_integrations.context.hub import is_agent_debate_cache_fresh
    except RuntimeError:
        return

    if cached and is_agent_debate_cache_fresh(ticker):
        _emit(
            event_bus,
            session_id,
            "research.debate",
            {"ticker": ticker, "status": "ready", "debate": cached},
        )
        return

    if is_debate_running(ticker):
        _emit(
            event_bus,
            session_id,
            "research.debate",
            {"ticker": ticker, "status": "running"},
        )
        return

    _emit(
        event_bus,
        session_id,
        "research.debate",
        {"ticker": ticker, "status": "started", "started_at": datetime.now(timezone.utc).isoformat()},
    )

    def _debate_worker() -> None:
        try:
            debate = run_agent_debate_sync(ticker, asset_type=asset_type)
            _emit(
                event_bus,
                session_id,
                "research.debate",
                {"ticker": ticker, "status": "ready", "debate": debate},
            )
        except ValueError as exc:
            logger.warning("Agent debate skipped for %s: %s", ticker, exc)
            _emit(
                event_bus,
                session_id,
                "research.debate",
                {"ticker": ticker, "status": "error", "message": str(exc)},
            )
        except Exception as exc:
            logger.exception("Agent debate failed for %s", ticker)
            _emit(
                event_bus,
                session_id,
                "research.debate",
                {"ticker": ticker, "status": "error", "message": str(exc)},
            )

    threading.Thread(target=_debate_worker, daemon=True, name=f"debate-{ticker}").start()


def handle_user_message_research(
    session_id: str,
    content: str,
    event_bus: EventBus | None = None,
) -> None:
    """Prefetch hub plan on symbol mention; run TradingAgents debate on finalize intent."""
    prefetch_research_for_message(session_id, content, event_bus)
