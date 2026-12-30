"""Hub news admin routes: maintenance, ingest, factor-registry gaps, discard, pipeline trace. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

from fastapi import Depends, HTTPException
from src.api.helpers import bad_gateway_on_error, redacted_error_detail
from src.api.security import require_local_or_auth
from trade_integrations.market_registry import market_for_ticker
from typing import Any
from .trade_routes import (
    FactorRegistryGapCandidate,
    FactorRegistryGapDecisionRequest,
    FactorRegistryGapDecisionResponse,
    FactorRegistryGapReviewResponse,
    HubNewsDiscardRequest,
    HubNewsDiscardResponse,
    HubNewsDiscardUndoRequest,
    HubNewsDiscardedListResponse,
    HubNewsIngestRequest,
    HubNewsPipelineTraceItemsResponse,
    HubNewsPipelineTraceSummaryResponse,
    HubStagingDrainResponse,
    _ticker_key,
    logger,
    trade_router,
)


@trade_router.post("/hub/news-pipeline/maintenance", response_model=HubStagingDrainResponse)
def run_hub_news_maintenance_now(
    entity_id: str = "NIFTY",
    lookback_days: int = 365,
    _auth: None = Depends(require_local_or_auth),
) -> HubStagingDrainResponse:
    """Run full entity maintainer: repair, backfill, compact, cleanup, rollup."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "hub news maintenance failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import run_entity_worker_job as run_hub_news_entity_job

        summary = run_hub_news_entity_job(
            {
                "ticker": key,
                "mode": "maintenance",
                "batch_size": 200,
                "lookback_days": max(7, min(lookback_days, 730)),
            }
        )
        if summary.get("pipeline_paused"):
            return HubStagingDrainResponse(
                status="paused",
                summary=summary,
                message=str(summary.get("pause_reason") or "News distillation pipeline is paused."),
            )
        if summary.get("had_errors"):
            return HubStagingDrainResponse(
                status="partial",
                summary=summary,
                message="Maintainer finished with one or more stage errors; see summary.had_errors.",
            )
        return HubStagingDrainResponse(status="ok", summary=summary)


@trade_router.post("/hub/news-pipeline/ingest", response_model=HubStagingDrainResponse)
def run_hub_news_ingest_now(
    body: HubNewsIngestRequest,
    _auth: None = Depends(require_local_or_auth),
) -> HubStagingDrainResponse:
    """Trigger ingest immediately (full or light mode)."""
    key = _ticker_key(body.ticker)
    mode = (body.mode or "full").strip().lower()
    with bad_gateway_on_error(logger, "hub news ingest now failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import run_hub_news_ingest

        summary = run_hub_news_ingest(
            ticker=key,
            mode=mode,
            sources=body.sources or "default",
            lookback_days=body.lookback_days, market=market_for_ticker(key),
        )
        if summary.get("blocked") or (
            summary.get("pipeline_paused")
            and str(summary.get("pause_reason") or "") == "llm_wiki_unavailable"
        ):
            return HubStagingDrainResponse(
                status="paused",
                summary=summary,
                message=str(
                    summary.get("user_message")
                    or summary.get("pause_reason")
                    or "News ingest blocked — LLM-Wiki unavailable."
                ),
            )
        if summary.get("pipeline_paused"):
            return HubStagingDrainResponse(
                status="paused",
                summary=summary,
                message=str(summary.get("pause_reason") or "News distillation pipeline is paused."),
            )
        failed = sorted(
            name
            for name, stats in (summary.get("sources") or {}).items()
            if isinstance(stats, dict) and (stats.get("error") or stats.get("errors") or stats.get("timed_out"))
        )
        if failed:
            return HubStagingDrainResponse(
                status="partial",
                summary=summary,
                message=f"News ingest finished, but these sources failed or timed out: {', '.join(failed)}.",
            )
        return HubStagingDrainResponse(status="ok", summary=summary)


@trade_router.get("/hub/factor-registry-gaps", response_model=FactorRegistryGapReviewResponse)
def get_factor_registry_gaps(
    status: str | None = None,
    limit: int = 100,
    _auth: None = Depends(require_local_or_auth),
) -> FactorRegistryGapReviewResponse:
    """Factor names the news attribution pass could not place in `factors.registry`.

    Refreshed at the end of every `process_staging_batch`, so this is a plain read — it does not
    rescan or recompute. `status` filters to pending / accepted / ignored.
    """
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import factor_registry_gap_review

        payload = factor_registry_gap_review(status=status, limit=max(1, min(int(limit or 100), 500)))
        return FactorRegistryGapReviewResponse(
            status="ok",
            accepted_means=str(payload.get("accepted_means") or ""),
            counts={str(k): int(v) for k, v in (payload.get("counts") or {}).items()},
            candidates=[FactorRegistryGapCandidate(**row) for row in (payload.get("candidates") or [])],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("factor registry gap review failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.post("/hub/factor-registry-gaps/decision", response_model=FactorRegistryGapDecisionResponse)
def decide_factor_registry_gap_route(
    body: FactorRegistryGapDecisionRequest,
    _auth: None = Depends(require_local_or_auth),
) -> FactorRegistryGapDecisionResponse:
    """Accept, ignore, or reset one registry-gap candidate.

    `accepted` queues the name for a hand-written `FactorSpec`; it does **not** write anything
    into `factors.registry`, which is built from Python source. Decisions are sticky — an
    answered name does not return to `pending` when the pipeline sees it again.
    """
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import decide_factor_registry_gap

        entry = decide_factor_registry_gap(
            str(body.candidate or ""),
            str(body.decision or ""),
            note=str(body.note or ""),
        )
        return FactorRegistryGapDecisionResponse(
            status="ok",
            candidate=FactorRegistryGapCandidate(**entry),
        )
    except ValueError as exc:
        # A bad candidate/decision is the caller's error, not a server fault — a 502 here would
        # look like the hub is down when the request was simply malformed.
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("factor registry gap decision failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.post("/hub/news/discard", response_model=HubNewsDiscardResponse)
def discard_hub_news(
    body: HubNewsDiscardRequest,
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsDiscardResponse:
    """Discard one news item or discard similar cluster."""
    key = _ticker_key(body.entity_id)
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import (
            discard_news_item,
            discard_similar_items,
            get_distilled_event,
            list_pending_staging_refs,
            now_instant,
            preview_discard_similar,
        )

        reason = str(body.reason or "manual discard")
        if body.discard_similar:
            anchor: dict[str, Any] = {}
            iid = str(body.item_id or "").strip()
            if body.source_kind == "staging" or iid.startswith("ref:"):
                for ref in list_pending_staging_refs(ticker=key, limit=10_000):
                    if str(ref.get("ref_id") or "") == iid:
                        anchor = {**ref, "provenance": "staging"}
                        break
            else:
                ev = get_distilled_event(iid, as_of=now_instant())
                if ev:
                    anchor = {**ev, "provenance": "distilled_event"}
            if not anchor:
                raise HTTPException(status_code=404, detail=f"item not found: {iid}")
            preview = preview_discard_similar(anchor, ticker=key)
            result = discard_similar_items(anchor, ticker=key, reason=reason)
            return HubNewsDiscardResponse(
                status="ok",
                discarded_count=int(result.get("discarded_count") or 0),
                discard_ids=list(result.get("discard_ids") or []),
                discarded=list(result.get("discarded") or []),
                similar_preview=preview,
            )

        result = discard_news_item(
            str(body.item_id or ""),
            ticker=key,
            source_kind=str(body.source_kind or "staging"),
            reason=reason,
        )
        rows = list(result.get("discarded") or [])
        return HubNewsDiscardResponse(
            status="ok",
            discarded_count=int(result.get("count") or len(rows)),
            discard_ids=[str(r.get("discard_id") or "") for r in rows if r.get("discard_id")],
            discarded=rows,
        )
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("hub news discard failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.post("/hub/news/discard/undo", response_model=HubNewsDiscardResponse)
def undo_hub_news_discard(
    body: HubNewsDiscardUndoRequest,
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsDiscardResponse:
    """Restore a soft-discarded news item within retention window."""
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import undo_news_discard

        result = undo_news_discard(str(body.discard_id or "").strip())
        if not result.get("restored"):
            return HubNewsDiscardResponse(
                status="failed",
                message=str(result.get("reason") or "restore failed"),
            )
        return HubNewsDiscardResponse(status="ok", message="restored", discarded=[result])
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("hub news discard undo failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.get("/hub/news/discarded", response_model=HubNewsDiscardedListResponse)
def list_hub_discarded_news(
    entity_id: str = "NIFTY",
    limit: int = 50,
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsDiscardedListResponse:
    """List soft-discarded news items (30d retention)."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "hub discarded news list failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import list_discarded_news

        items = list_discarded_news(ticker=key, limit=max(1, min(limit, 200)))
        return HubNewsDiscardedListResponse(status="ok", items=items, count=len(items))


@trade_router.get("/hub/news-pipeline/trace/summary", response_model=HubNewsPipelineTraceSummaryResponse)
def get_hub_news_pipeline_trace_summary(
    entity_id: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsPipelineTraceSummaryResponse:
    """Per-source and per-stage counts for the Hub news pipeline node diagram."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "hub news pipeline trace summary failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import pipeline_trace_summary

        summary = pipeline_trace_summary(ticker=key)
        return HubNewsPipelineTraceSummaryResponse(status="ok", summary=summary)


@trade_router.get("/hub/news-pipeline/trace/items", response_model=HubNewsPipelineTraceItemsResponse)
def list_hub_news_pipeline_trace_items(
    entity_id: str = "NIFTY",
    source: str = "",
    stage: str = "",
    status: str = "",
    final_status: str = "",
    limit: int = 40,
    _auth: None = Depends(require_local_or_auth),
) -> HubNewsPipelineTraceItemsResponse:
    """List traced refs at a given pipeline node (source and/or stage+status)."""
    key = _ticker_key(entity_id, default="")
    with bad_gateway_on_error(logger, "hub news pipeline trace items failed"):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge import list_pipeline_trace_items

        items = list_pipeline_trace_items(
            ticker=key,
            source=source or None,
            stage=stage or None,
            status=status or None,
            final_status=final_status or None,
            limit=max(1, min(limit, 200)),
        )
        return HubNewsPipelineTraceItemsResponse(status="ok", items=items, count=len(items))
