"""Index-prediction simulate, playground, backtest and forecast-lab routes. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

from fastapi import Depends, HTTPException, Request
from src.api.helpers import bad_gateway_on_error, hidden_in_replay, refuse_in_armed_replay
from src.api.security import require_local_or_auth
from typing import Any, Dict
from .trade_routes import HistoryDays, HorizonDays, IndexBacktestResponse, IndexForecastLabResponse, IndexPlaygroundContextResponse, SimulateIndexPredictionRequest, SimulateIndexPredictionResponse, _ticker_key, logger, trade_router


@trade_router.post("/index-prediction/simulate", response_model=SimulateIndexPredictionResponse)
def simulate_index_prediction(
    body: SimulateIndexPredictionRequest,
    _auth: None = Depends(require_local_or_auth),
) -> SimulateIndexPredictionResponse:
    """What-if: adjust macro factors and recompute index forecast."""
    key = _ticker_key(body.ticker)
    with bad_gateway_on_error(logger, "index-prediction simulate failed for %s", key):
        from trade_integrations.context.hub import load_index_research_json
        from trade_integrations.dataflows.index_research.cascade.calibration_store import (
            load_calibration_from_doc,
        )
        from trade_integrations.dataflows.index_research.simulate import (
            macro_factors_from_rows,
            simulate_index_prediction as run_simulate,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        doc = load_index_research_json(key)
        if doc is None or not doc.spot:
            return SimulateIndexPredictionResponse(
                status="not_found",
                ticker=key,
                message="Run index analysis first",
            )

        macro = macro_factors_from_rows(doc.global_factors or [])
        pred = doc.prediction or {}
        bottom_up = float(pred.get("bottom_up_return_pct") or 0.0)
        headline = float(pred.get("expected_return_pct") or 0.0)
        stored_days = (doc.horizon or {}).get("days")
        # the bottom-up leg and the baseline are the stored run's: at another horizon the sum would mix two
        if stored_days and body.horizon_days and body.horizon_days != int(stored_days):
            return SimulateIndexPredictionResponse(
                status="error",
                ticker=key,
                message=f"The stored forecast is for {int(stored_days)} days, not {body.horizon_days}. "
                f"Run analysis at {body.horizon_days} days to simulate it.",
            )
        horizon_days = stored_days or body.horizon_days
        calibration = load_calibration_from_doc(doc)
        india_vix = macro.get("india_vix")
        if india_vix is None and isinstance(doc.regime, dict):
            india_vix = doc.regime.get("india_vix")

        simulation = run_simulate(
            macro_factors=macro,
            factor_overrides=body.factor_overrides,
            spot=float(doc.spot),
            bottom_up_return_pct=bottom_up,
            horizon_days=horizon_days,
            headline_return_pct=headline,
            primary_factor=body.primary_factor,
            primary_shock_pct=body.primary_shock_pct,
            cascade=body.cascade,
            event_preset_id=body.event_preset_id,
            event_impact_curves=doc.event_impact_curves or [],
            cascade_calibration=calibration,
            india_vix=float(india_vix) if india_vix is not None else None,
            force_heuristic_cascade=bool(body.force_heuristic_cascade),
        )
        if simulation.get("error"):
            return SimulateIndexPredictionResponse(
                status="error",
                ticker=key,
                message=str(simulation["error"]),
            )
        return SimulateIndexPredictionResponse(status="ok", ticker=key, simulation=simulation)


@trade_router.get("/index-prediction/playground-context", response_model=IndexPlaygroundContextResponse)
def get_index_playground_context(
    ticker: str = "NIFTY",
    refresh: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> IndexPlaygroundContextResponse:
    """Headlines, events, and ranked factors for the factor impact workbench."""
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "index-prediction playground-context failed for %s", key):
        from trade_integrations.context.hub import load_index_research_json
        from trade_integrations.dataflows.index_research.playground_context import (
            doc_as_of_iso,
            resolve_playground_context,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path
        from src.trade.prediction_heavy_pool import run_single_flight

        ensure_trade_stack_path()
        doc = load_index_research_json(key)
        if doc is None:
            return IndexPlaygroundContextResponse(
                status="not_found",
                ticker=key,
                message="Run index analysis first",
            )

        flight_key = f"playground:{key}:{doc_as_of_iso(doc)[:19]}:refresh={int(refresh)}"
        ctx = run_single_flight(
            flight_key,
            lambda: resolve_playground_context(doc, ticker=key, refresh=refresh),
        )
        return IndexPlaygroundContextResponse(status="ok", ticker=key, context=ctx)


@trade_router.get("/index-prediction/backtest", response_model=IndexBacktestResponse)
def get_index_prediction_backtest(
    ticker: str = "NIFTY",
    refresh: bool = False,
    days: HistoryDays = 500,
    horizon_days: HorizonDays | None = None,
    include_bottom_up: str = "auto",
    _auth: None = Depends(require_local_or_auth),
) -> IndexBacktestResponse:
    """Load cached walk-forward backtest or recompute from factor history."""
    key = _ticker_key(ticker)
    if hidden := hidden_in_replay("The walk-forward backtest"):
        return IndexBacktestResponse(status="unavailable", ticker=key, message=hidden)
    with bad_gateway_on_error(logger, "index-prediction backtest failed for %s", key):
        from trade_integrations.dataflows.index_research.backtest_runner import (
            load_backtest_report,
            ensure_backtest_report,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        backtest_kwargs = {
            "days": days,
            "horizon_days": horizon_days,
            # the query string's "true"/"false" must reach the runner as booleans: it reads any string as "auto"
            "include_bottom_up": {"true": True, "false": False}.get(include_bottom_up.lower(), "auto"),
        }
        from src.trade.prediction_heavy_pool import run_single_flight

        report = None if refresh else load_backtest_report(key, horizon_days)
        if report is None:
            report = run_single_flight(
                f"backtest:{key}:{days}:{horizon_days}:{include_bottom_up}:refresh={int(refresh)}",
                lambda: ensure_backtest_report(key, refresh=refresh, **backtest_kwargs),
            )
        status = str(report.get("status") or "ok")
        return IndexBacktestResponse(status=status, ticker=key, report=report)


def _refuse_other_horizon(ticker: str, horizon_days: int) -> None:
    """422 when the stored artifact's headline is for another horizon: tracks computed at one horizon must not be
    merged into a forecast for another."""
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.context.hub import load_index_research_json

    doc = load_index_research_json(ticker)
    stored = ((doc.prediction or {}).get("horizon") or {}).get("days") if doc is not None else None
    if stored and int(stored) != horizon_days:
        raise HTTPException(
            status_code=422,
            detail=f"the stored {ticker} forecast is for {int(stored)} days; lab tracks at {horizon_days} days "
            "cannot be merged into it (send persist=false to only compute)",
        )


@trade_router.get("/index-prediction/forecast-lab", response_model=IndexForecastLabResponse)
@trade_router.post("/index-prediction/forecast-lab", response_model=IndexForecastLabResponse)
def index_prediction_forecast_lab(
    request: Request,
    ticker: str = "NIFTY",
    horizon_days: int = 14,
    mode: str = "tracks_only",
    combiner_id: str | None = None,
    body: Dict[str, Any] | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> IndexForecastLabResponse:
    """Plug-and-play forecast lab — independent tracks + optional combiner. GET only computes; a POST also merges
    the tracks into the stored hub artifact (unless ``persist`` is false), and only at that artifact's horizon."""
    key = _ticker_key(ticker)
    payload = body or {}
    raw_hz = payload.get("horizon_days")
    if raw_hz is None:
        raw_hz = horizon_days
    try:
        if isinstance(raw_hz, bool):
            raise ValueError
        hz = int(raw_hz)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail=f"horizon_days must be an integer >= 1, got {raw_hz!r}") from None
    if hz < 1:
        raise HTTPException(status_code=422, detail=f"horizon_days must be >= 1, got {hz}")
    persist_flag = payload.get("persist", True)
    if not isinstance(persist_flag, bool):
        raise HTTPException(status_code=422, detail=f"persist must be true or false, got {persist_flag!r}")
    persist = request.method == "POST" and persist_flag
    if persist:
        refuse_in_armed_replay("Saving the forecast lab into the stored forecast")
        _refuse_other_horizon(key, hz)
    elif hidden := hidden_in_replay("The forecast lab"):
        return IndexForecastLabResponse(status="unavailable", ticker=key, message=hidden)
    with bad_gateway_on_error(logger, "index-prediction forecast-lab failed for %s", key):
        from trade_integrations.dataflows.index_research.prediction_algorithms.api import run_forecast_lab
        from trade_integrations.dataflows.index_research.prediction_algorithms.config import (
            default_combiner_id,
            lab_enabled,
        )
        from trade_integrations.dataflows.index_research.prediction_algorithms.context_builder import (
            context_from_hub,
        )
        from trade_integrations.dataflows.index_research.prediction_algorithms.promotion import (
            resolve_active_combiner,
            resolve_combiner_runtime_kwargs,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        if not lab_enabled():
            return IndexForecastLabResponse(
                status="disabled",
                ticker=key,
                message="INDEX_PREDICTION_LAB_ENABLED=0",
            )

        run_mode = str(payload.get("mode") or mode or "tracks_only")
        combiner = payload.get("combiner_id") or combiner_id

        ctx = context_from_hub(key, horizon_days=hz)
        if ctx is None:
            return IndexForecastLabResponse(
                status="error",
                ticker=key,
                message="hub_cache_unavailable",
            )

        lab_mode_val = "combine" if run_mode == "combine" else "tracks_only"
        active = None
        runtime_kwargs: dict[str, Any] = {}
        if lab_mode_val == "combine":
            active = combiner or resolve_active_combiner(default=default_combiner_id(), ticker=key)
            if active:
                runtime_kwargs = resolve_combiner_runtime_kwargs(
                    str(active),
                    ticker=key,
                    as_of_day=getattr(ctx, "as_of_day", None),
                )
        result = run_forecast_lab(
            ctx,
            mode=lab_mode_val,
            combiner_id=combiner or active,
            mae_by_track=runtime_kwargs.get("mae_by_track"),
            lam=runtime_kwargs.get("lam"),
        )
        lab_dict = result.to_dict()
        artifact = None
        if persist:
            from trade_integrations.context.hub import load_index_research_json
            from trade_integrations.dataflows.index_research.prediction_algorithms.pipeline_lab import (
                persist_forecast_lab_to_hub,
            )
            from src.trade.hub_bridge import _index_doc_to_panel

            if persist_forecast_lab_to_hub(key, lab_dict):
                doc = load_index_research_json(key)
                if doc is not None:
                    artifact = _index_doc_to_panel(doc)
                    artifact["asset_type"] = "index"
        return IndexForecastLabResponse(
            status="ok",
            ticker=key,
            result=lab_dict,
            artifact=artifact,
        )
