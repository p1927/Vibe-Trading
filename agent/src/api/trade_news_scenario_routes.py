"""News-scenario session and lookup routes. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

from fastapi import Depends, HTTPException
from src.api.helpers import bad_gateway_on_error, redacted_error_detail, safe_path_component
from src.api.security import require_local_or_auth
from .trade_routes import NewsEventScenarioResponse, NewsScenarioSessionPatchRequest, NewsScenarioSessionRequest, NewsScenarioSessionResponse, _ticker_key, logger, trade_router


@trade_router.post("/index-prediction/news-scenarios/session", response_model=NewsScenarioSessionResponse)
def create_news_scenario_session(
    body: NewsScenarioSessionRequest,
    _auth: None = Depends(require_local_or_auth),
) -> NewsScenarioSessionResponse:
    """Create or resume a news-scenario advisor Vibe session bound to pipeline_as_of."""
    key = _ticker_key(body.ticker)
    pipeline_as_of = (body.pipeline_as_of or "").strip()
    if not pipeline_as_of:
        raise HTTPException(status_code=400, detail="pipeline_as_of is required")
    if body.session_id:
        safe_path_component(body.session_id, "session_id")
    try:
        from src.api.state import _get_session_service
        from src.trade.hub_bridge import ensure_trade_stack_path
        from trade_integrations.dataflows.index_research.pipeline_snapshot import (
            normalize_as_of,
            resolve_bound_pipeline_doc,
        )

        ensure_trade_stack_path()
        resolve_bound_pipeline_doc(key, pipeline_as_of)

        svc = _get_session_service()
        if svc is None:
            raise HTTPException(status_code=503, detail="session runtime not enabled")

        bound = normalize_as_of(pipeline_as_of)

        if body.session_id:
            existing = svc.get_session(body.session_id)
            if existing is None:
                raise HTTPException(status_code=404, detail="session not found")
            if str((existing.config or {}).get("session_kind") or "") != "news_scenario_advisor":
                raise HTTPException(status_code=403, detail="not a news scenario session")
            existing_as_of = normalize_as_of((existing.config or {}).get("pipeline_as_of"))
            if existing_as_of == bound:
                return NewsScenarioSessionResponse(
                    session_id=existing.session_id,
                    pipeline_as_of=pipeline_as_of,
                    ticker=key,
                )
        else:
            for existing in svc.list_sessions(limit=200):
                cfg = existing.config or {}
                if str(cfg.get("session_kind") or "") != "news_scenario_advisor":
                    continue
                if str(cfg.get("pipeline_ticker") or "NIFTY").upper() != key:
                    continue
                if normalize_as_of(cfg.get("pipeline_as_of")) == bound:
                    return NewsScenarioSessionResponse(
                        session_id=existing.session_id,
                        pipeline_as_of=pipeline_as_of,
                        ticker=key,
                    )

        session = svc.create_session(
            title=f"news-scenario:{key}",
            config={
                "session_kind": "news_scenario_advisor",
                "pipeline_ticker": key,
                "pipeline_as_of": pipeline_as_of,
                "horizon_days": body.horizon_days or 14,
                "system_note": (
                    "News Predictions advisor — use pipeline tools only; "
                    "load_skill news-scenario-advisor on first turn."
                ),
            },
        )
        return NewsScenarioSessionResponse(
            session_id=session.session_id,
            pipeline_as_of=pipeline_as_of,
            ticker=key,
        )
    except HTTPException:
        raise
    except Exception as exc:
        from trade_integrations.dataflows.index_research.pipeline_snapshot import (
            MissingSnapshotError,
            StaleSnapshotError,
        )

        if isinstance(exc, (MissingSnapshotError, StaleSnapshotError)):
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        logger.exception("news-scenario session create failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.patch(
    "/index-prediction/news-scenarios/session/{session_id}",
    response_model=NewsScenarioSessionResponse,
)
def patch_news_scenario_session(
    session_id: str,
    body: NewsScenarioSessionPatchRequest,
    _auth: None = Depends(require_local_or_auth),
) -> NewsScenarioSessionResponse:
    """Update date_range / selection fields on a news-scenario session."""
    try:
        from src.api.state import _get_session_service

        svc = _get_session_service()
        if svc is None:
            raise HTTPException(status_code=503, detail="session runtime not enabled")
        session = svc.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="session not found")
        cfg = dict(session.config or {})
        if str(cfg.get("session_kind") or "") != "news_scenario_advisor":
            raise HTTPException(status_code=403, detail="not a news scenario session")
        if body.date_range is not None:
            from trade_integrations.dataflows.news_hub_bridge import (
                validate_scenario_date_range,
            )

            cfg["date_range"] = validate_scenario_date_range(body.date_range)
        if body.selected_outcome_id is not None:
            cfg["selected_outcome_id"] = body.selected_outcome_id
        if body.active_draft_id is not None:
            cfg["active_draft_id"] = body.active_draft_id
        if body.active_scenario_id is not None:
            cfg["active_scenario_id"] = body.active_scenario_id
        session.config = cfg
        svc.store.update_session(session)
        return NewsScenarioSessionResponse(
            session_id=session.session_id,
            pipeline_as_of=str(cfg.get("pipeline_as_of") or ""),
            ticker=str(cfg.get("pipeline_ticker") or "NIFTY"),
        )
    except HTTPException:
        raise
    except Exception as exc:
        from trade_integrations.dataflows.news_hub_bridge import NewsScenarioError

        if isinstance(exc, NewsScenarioError):
            raise HTTPException(status_code=400, detail=exc.to_dict()) from exc
        logger.exception("news-scenario session patch failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.get("/index-prediction/news-scenarios/recent", response_model=NewsEventScenarioResponse)
def list_news_scenarios(
    ticker: str = "NIFTY",
    limit: int = 10,
    _auth: None = Depends(require_local_or_auth),
) -> NewsEventScenarioResponse:
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "list news scenarios failed for %s", key):
        from src.trade.hub_bridge import ensure_trade_stack_path
        from trade_integrations.dataflows.news_hub_bridge import (
            list_recent_news_scenarios,
        )

        ensure_trade_stack_path()
        rows = list_recent_news_scenarios(key, limit=limit)
        return NewsEventScenarioResponse(status="ok", ticker=key, scenarios=rows)


@trade_router.get(
    "/index-prediction/news-scenarios/{scenario_id}",
    response_model=NewsEventScenarioResponse,
)
def get_news_scenario(
    scenario_id: str,
    ticker: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> NewsEventScenarioResponse:
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "get news scenario failed for %s", scenario_id):
        from src.trade.hub_bridge import ensure_trade_stack_path
        from trade_integrations.dataflows.news_hub_bridge import (
            load_news_event_scenario,
        )

        ensure_trade_stack_path()
        scenario = load_news_event_scenario(key, scenario_id)
        if scenario is None:
            return NewsEventScenarioResponse(
                status="not_found",
                ticker=key,
                message=f"Scenario {scenario_id} not found",
            )
        return NewsEventScenarioResponse(status="ok", ticker=key, scenario=scenario)


_INDEX_PREDICTION_RUN_POLL_SECONDS = 0.5
_INDEX_PREDICTION_RUN_HEARTBEAT_SECONDS = 15.0
