"""Capture-registry and hub status / staging / news-pipeline config / events-calendar routes. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from fastapi import Depends, HTTPException, Query
from src.api.helpers import bad_gateway_on_error, redacted_error_detail
from src.api.security import require_local_or_auth
from typing import Any, Dict, List, Literal, Optional
from .trade_routes import (
    CaptureRegistryBackfillRequest,
    CaptureRegistryResponse,
    CaptureRegistryUpdateRequest,
    HubNewsCalendarEvent,
    HubNewsCalendarEventArticle,
    HubNewsEventsCalendarResponse,
    HubNewsPage,
    HubNewsPipelineConfigResponse,
    HubNewsPipelineConfigUpdate,
    HubStagingDrainResponse,
    HubStatusResponse,
    _ticker_key,
    logger,
    trade_router,
)


@trade_router.get("/capture-registry", response_model=CaptureRegistryResponse)
def get_capture_registry(
    entity_id: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> CaptureRegistryResponse:
    """Return hub capture registry, factor tiers, and storage stats."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "capture-registry get failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.hub_capture.registry import (
            build_capture_stats,
            build_factor_tree,
            load_registry,
        )
        from trade_integrations.hub_capture.rollup import capture_coverage_stats

        reg = load_registry()
        return CaptureRegistryResponse(
            status="ok",
            registry=reg,
            factor_tree=build_factor_tree(),
            stats=build_capture_stats(key),
            coverage=capture_coverage_stats(entity_id=key),
        )


@trade_router.put("/capture-registry", response_model=CaptureRegistryResponse)
def update_capture_registry(
    body: CaptureRegistryUpdateRequest,
    _auth: None = Depends(require_local_or_auth),
) -> CaptureRegistryResponse:
    """Update capture settings for an entity (v1: NIFTY)."""
    key = _ticker_key(body.entity_id, default="")
    with bad_gateway_on_error(logger, "capture-registry update failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.hub_capture.registry import (
            build_capture_stats,
            build_factor_tree,
            load_registry,
            set_capture_enabled,
        )
        from trade_integrations.hub_capture.rollup import capture_coverage_stats

        set_capture_enabled(key, body.patch.capture_enabled)
        reg = load_registry()
        return CaptureRegistryResponse(
            status="ok",
            registry=reg,
            factor_tree=build_factor_tree(),
            stats=build_capture_stats(key),
            coverage=capture_coverage_stats(entity_id=key),
        )


@trade_router.post("/capture-registry/backfill")
def run_capture_registry_backfill(
    body: CaptureRegistryBackfillRequest,
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    """Backfill proprietary NIFTY factor history (participant OI, flows)."""
    key = _ticker_key(body.entity_id, default="")
    with bad_gateway_on_error(logger, "capture-registry backfill failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.hub_capture.intraday import run_capture_backfill

        return run_capture_backfill(entity_id=key, days=max(30, min(body.days, 730)))


@trade_router.post("/capture-registry/intraday")
def run_capture_registry_intraday(
    entity_id: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> Dict[str, Any]:
    """Run one intraday chain capture now (OpenAlgo → hub)."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "capture-registry intraday failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.hub_capture.intraday import run_intraday_capture

        return run_intraday_capture(entity_id=key)


@trade_router.get("/hub/status", response_model=HubStatusResponse)
def get_hub_status(
    entity_id: str = "NIFTY",
    search: str | None = None,
    sort: Literal["relevance", "time"] = "relevance",
    page: int = Query(1, ge=1),
    page_size: int = 20,
    window_hours: int | None = Query(None, ge=0, le=87_600),  # 0 = no window; 10 years at most
    provenance: Literal["all", "staging", "distilled", "discarded"] | None = None,
    detail: str = "summary",
    _auth: None = Depends(require_local_or_auth),
) -> HubStatusResponse:
    """Return hub inventory: staging queue, verified news, cache health, capture stats.

    ``detail=full`` additionally runs the LLM-Wiki network probes in the news_pipeline block.
    The default is deliberately cheap: this endpoint is polled every 30s by the Hub page.
    """
    key = _ticker_key(entity_id, default="")
    size = max(1, min(int(page_size or 20), 100))
    with bad_gateway_on_error(logger, "hub status failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.hub_storage.hub_status import build_hub_status
        from trade_integrations.dataflows.news_hub_bridge import apply_news_feed_to_hub

        # The feed pool has to cover every page the client can ask for, so the
        # inventory load scales with the requested page rather than the old 50.
        pool_size = max(50, min(page * size + size, 400))
        news_since: str | None = None
        if window_hours is not None and int(window_hours) > 0:
            # A window is filtered at the source (parquet/JSONL scan), not by
            # truncating an already-capped pool, so it isn't limited to the
            # page-scaled pool_size above.
            news_since = (datetime.now(timezone.utc) - timedelta(hours=int(window_hours))).isoformat()
        hub = build_hub_status(
            entity_id=key, news_limit=pool_size, news_since=news_since, detail=detail
        )
        page_meta = apply_news_feed_to_hub(
            hub,
            ticker=key,
            search=search,
            sort=sort,
            page=page,
            page_size=size,
            window_hours=window_hours,
            provenance=provenance,
        )
        return HubStatusResponse(status="ok", hub=hub, news_page=HubNewsPage(**page_meta))


@trade_router.post("/hub/staging/drain", response_model=HubStagingDrainResponse)
def drain_hub_staging(
    entity_id: str = "NIFTY",
    limit: int = 20,
    _auth: None = Depends(require_local_or_auth),
) -> HubStagingDrainResponse:
    """Manually process a batch of queued staging news refs."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "hub staging drain failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import process_staging_batch

        summary = process_staging_batch(ticker=key, limit=max(1, min(limit, 100)))
        if summary.get("pipeline_paused") or summary.get("paused"):
            return HubStagingDrainResponse(
                status="paused",
                summary=summary,
                message=str(summary.get("pause_reason") or "News distillation pipeline is paused."),
            )
        if summary.get("had_errors") or summary.get("errors"):
            return HubStagingDrainResponse(
                status="partial",
                summary=summary,
                message=f"Drain finished with errors: {summary.get('error') or 'see summary.errors.'}",
            )
        return HubStagingDrainResponse(status="ok", summary=summary)


@trade_router.get("/hub/news-pipeline/config", response_model=HubNewsPipelineConfigResponse)
def get_hub_news_pipeline_config(
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsPipelineConfigResponse:
    """Return hub news ingest/distill schedule (env defaults + hub override file)."""
    with bad_gateway_on_error(logger, "hub news pipeline config read failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import get_pipeline_config

        return HubNewsPipelineConfigResponse(status="ok", config=get_pipeline_config())


@trade_router.patch("/hub/news-pipeline/config", response_model=HubNewsPipelineConfigResponse)
def patch_hub_news_pipeline_config(
    body: HubNewsPipelineConfigUpdate,
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsPipelineConfigResponse:
    """Update persisted pipeline config and sync scheduled job crons."""
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import update_pipeline_config

        patch = {k: v for k, v in body.model_dump().items() if v is not None}
        payload = update_pipeline_config(patch)
        return HubNewsPipelineConfigResponse(status="ok", config=payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("hub news pipeline config update failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


_UNDATED_CLAIM_AGE = timedelta(days=14)
#: The jobs whose failures leave this calendar behind: what each one does for it.
_CALENDAR_JOBS = {
    "nifty-hub-news-entity-maintenance-slow": "The news maintenance job that web-checks event dates",
    "hub-evening-maintenance": "The evening job that drafts event scenarios",
}
_IST = timezone(timedelta(hours=5, minutes=30))


@trade_router.get("/hub/news-events/calendar", response_model=HubNewsEventsCalendarResponse)
def get_hub_news_events_calendar(
    start: Optional[str] = None,
    end: Optional[str] = None,
    ticker: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsEventsCalendarResponse:
    """News-extracted future events across the whole corpus, each resolved back to its
    source article(s) for the Hub Events calendar view."""
    with bad_gateway_on_error(logger, "hub news events calendar read failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import (
            confirmed_event_date,
            now_instant,
            list_extracted_future_events,
            query_verified_news,
        )
        from trade_integrations.factors.acquisition.instants import parse_stored

        rows = list_extracted_future_events(market="IN", start=start, end=end, include_undated=True)

        # Resolve all source articles with a single bulk read rather than one facade
        # call per event_id — get_distilled_event() reloads the whole events frame on
        # every call, so calling it in a per-row loop is an N+1 that times out once the
        # corpus has more than a handful of events.
        article_by_id: Dict[str, HubNewsCalendarEventArticle] = {}
        now = datetime.fromisoformat(now_instant())
        recent: set[str] = set()  # stories first seen lately: only their undated claims are still news
        for raw in query_verified_news(as_of=now.isoformat(), ticker=ticker, market="IN", include_rejected=True, limit=10_000):
            event_id = str(raw.get("event_id") or raw.get("id") or "")
            if not event_id:
                continue
            seen = parse_stored(str(raw.get("first_seen_at") or ""))
            if seen is not None and seen >= now - _UNDATED_CLAIM_AGE:
                recent.add(event_id)
            sources = raw.get("sources") or raw.get("references") or []
            first = sources[0] if sources and isinstance(sources[0], dict) else {}
            article_by_id[event_id] = HubNewsCalendarEventArticle(
                event_id=event_id,
                title=str(raw.get("title") or ""),
                url=str(raw.get("url") or first.get("url") or ""),
                publisher=str(first.get("publisher") or first.get("vendor") or ""),
                source=str(raw.get("source") or first.get("vendor") or ""),
                verification_status=str(raw.get("verification_status") or ""),
                predicted_impact=(raw.get("predicted_impact") or None),
                actual_impact=(raw.get("actual_impact") or None),
            )

        events: List[HubNewsCalendarEvent] = []
        for row in rows:
            event_ids = [str(eid) for eid in (row.get("source_event_ids") or []) if eid]
            # An undated claim sits beside a week that has not ended, and only while it is recent.
            if not row.get("date") and (start or end):
                if (end and end[:10] < now.astimezone(_IST).date().isoformat()) or not recent.intersection(event_ids):
                    continue
            articles = [article_by_id[eid] for eid in event_ids if eid in article_by_id]
            confirmed = confirmed_event_date(row)
            events.append(
                HubNewsCalendarEvent(
                    date=confirmed,
                    candidate_date="" if confirmed else str(row.get("date") or ""),
                    event=str(row.get("event") or ""),
                    type=str(row.get("type") or ""),
                    timeline_phrase=str(row.get("timeline_phrase") or ""),
                    date_confidence=str(row.get("date_confidence") or ""),
                    index_impact_mechanism=str(row.get("index_impact_mechanism") or ""),
                    verification_status=str(row.get("verification_status") or ""),
                    fact_check=row.get("fact_check"),
                    articles=articles,
                )
            )

        from src.scheduled_research.store import default_store

        store = default_store()
        failing = [
            f"{what} failed its last {job.consecutive_failures} run(s)."
            for job_id, what in _CALENDAR_JOBS.items()
            if (job := store.get(job_id)) is not None and job.consecutive_failures
        ]
        return HubNewsEventsCalendarResponse(status="ok", events=events, message=" ".join(failing))
