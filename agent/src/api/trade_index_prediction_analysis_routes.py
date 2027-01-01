"""Index-prediction analysis reads: execution backtest, miss analysis, ledgers, review, audit, news impact. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

from fastapi import Depends, HTTPException
from src.api.helpers import bad_gateway_on_error, hidden_in_replay, redacted_error_detail
from src.api.security import require_local_or_auth
from trade_integrations.market_registry import market_for_ticker
from .trade_routes import HistoryDays, HorizonDays, IndexCounterfactualResponse, IndexDataAuditResponse, IndexExecutionBacktestResponse, IndexLedgerMissesResponse, IndexMissAnalysisResponse, IndexNewsImpactResponse, IndexQuantReviewResponse, _ticker_key, logger, trade_router


@trade_router.get("/index-prediction/execution-backtest", response_model=IndexExecutionBacktestResponse)
def get_index_execution_backtest(
    ticker: str = "NIFTY",
    track: str = "quant_ridge",
    strategy: str = "futures_trend",
    refresh: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> IndexExecutionBacktestResponse:
    """Load or compute execution simulation from track scoreboard."""
    from trade_integrations.dataflows.index_research.prediction_algorithms.config import exec_sim_enabled

    if not exec_sim_enabled():
        return IndexExecutionBacktestResponse(
            status="disabled",
            ticker=_ticker_key(ticker),
            message="Set INDEX_PREDICTION_EXEC_SIM_ENABLED=1",
        )
    key = _ticker_key(ticker)
    if hidden := hidden_in_replay("The execution backtest"):
        return IndexExecutionBacktestResponse(status="unavailable", ticker=key, message=hidden)
    from trade_integrations.dataflows.index_research.execution_sim.runner import (
        execution_backtest_path,
        execution_backtest_stale_reason,
        run_execution_backtest,
        valid_exec_id,
    )
    from src.trade.hub_bridge import ensure_trade_stack_path

    track_id = (track or "quant_ridge").strip()
    strategy_id = (strategy or "futures_trend").strip()
    if not (valid_exec_id(track_id) and valid_exec_id(strategy_id)):
        raise HTTPException(status_code=422, detail="track and strategy must be plain ids (letters, digits, _ or -)")
    with bad_gateway_on_error(logger, "index-prediction execution-backtest failed for %s", key):
        ensure_trade_stack_path()
        path = execution_backtest_path(key, track_id, strategy_id)
        if refresh or not path.is_file():
            report = run_execution_backtest(ticker=key, track_id=track_id, strategy=strategy_id, persist=True)
        else:
            import json

            report = json.loads(path.read_text(encoding="utf-8"))
        status = str(report.get("status") or "ok")
        if status == "ok":
            report["stale_reason"] = execution_backtest_stale_reason(report, ticker=key)
        return IndexExecutionBacktestResponse(status=status, ticker=key, report=report)


@trade_router.get("/index-prediction/miss-analysis", response_model=IndexMissAnalysisResponse)
def get_index_prediction_miss_analysis(
    ticker: str = "NIFTY",
    refresh: bool = False,
    days: HistoryDays = 365,
    horizon_days: HorizonDays | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> IndexMissAnalysisResponse:
    """Load cached prediction miss RCA or recompute from backtest eval rows."""
    key = _ticker_key(ticker)
    if hidden := hidden_in_replay("The miss analysis"):
        return IndexMissAnalysisResponse(status="unavailable", ticker=key, message=hidden)
    with bad_gateway_on_error(logger, "index-prediction miss-analysis failed for %s", key):
        from trade_integrations.dataflows.index_research.prediction_miss_analysis import (
            load_miss_analysis_report,
            run_and_save_miss_analysis,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from src.trade.prediction_heavy_pool import run_single_flight

        miss_kwargs = {
            "days": days,
            "horizon_days": horizon_days,
            "ticker": key,
        }
        if refresh:
            flight_key = f"miss-analysis:{key}:{days}:{horizon_days}:refresh=1"
            report = run_single_flight(
                flight_key,
                lambda: run_and_save_miss_analysis(refresh=True, **miss_kwargs),
            )
        else:
            report = load_miss_analysis_report(key, horizon_days)
            if report is None:
                flight_key = f"miss-analysis:{key}:{days}:{horizon_days}:cold"
                report = run_single_flight(
                    flight_key,
                    lambda: run_and_save_miss_analysis(**miss_kwargs),
                )
        status = str(report.get("status") or "ok")
        return IndexMissAnalysisResponse(status=status, ticker=key, report=report)


@trade_router.get("/index-prediction/fan-delta", response_model=IndexMissAnalysisResponse)
def get_index_prediction_fan_delta(
    ticker: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> IndexMissAnalysisResponse:
    """Latest per-horizon delta and miss analysis of the newest forecast fan (written by the ledger reconcile pass)."""
    key = _ticker_key(ticker)
    if hidden := hidden_in_replay("The forecast-fan report"):
        return IndexMissAnalysisResponse(status="unavailable", ticker=key, message=hidden)
    try:
        from trade_integrations.dataflows.index_research.fan_delta_analysis import load_fan_delta_report
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        report = load_fan_delta_report(key)
        if report is None:
            return IndexMissAnalysisResponse(status="pending", ticker=key, message="no fan has matured a point yet")
        return IndexMissAnalysisResponse(status=str(report.get("status") or "ok"), ticker=key, report=report)
    except Exception as exc:
        logger.exception("index-prediction fan-delta failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.get("/index-prediction/ledger-misses", response_model=IndexLedgerMissesResponse)
def get_index_ledger_misses(
    limit: int = 200,
    _auth: None = Depends(require_local_or_auth),
) -> IndexLedgerMissesResponse:
    """The live ledger's wrong-direction misses with their RCA, counterfactual and surprise flag (how much, why)."""
    if hidden := hidden_in_replay("The live ledger's miss list"):
        return IndexLedgerMissesResponse(status="unavailable", ticker="NIFTY", message=hidden)
    try:
        from trade_integrations.dataflows.prediction_ledger_bridge import read_ledger_misses
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        out = read_ledger_misses(limit=max(1, min(limit, 1000)))
        return IndexLedgerMissesResponse(ticker="NIFTY", **out)
    except Exception as exc:
        logger.exception("index-prediction ledger-misses failed")
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.get("/index-prediction/options-ledger-misses", response_model=IndexLedgerMissesResponse)
def get_options_ledger_misses(
    underlying: str = "NIFTY",
    limit: int = 200,
    _auth: None = Depends(require_local_or_auth),
) -> IndexLedgerMissesResponse:
    """The options ledger's wrong calls for one underlying, with their category and surprise flag."""
    try:
        from trade_integrations.dataflows.prediction_ledger_bridge import read_options_ledger_misses
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        out = read_options_ledger_misses(underlying, limit=max(1, min(limit, 1000)))
        return IndexLedgerMissesResponse(ticker=underlying.upper(), **out)
    except Exception as exc:
        logger.exception("options ledger-misses failed for %s", underlying)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc


@trade_router.get("/index-prediction/quant-review", response_model=IndexQuantReviewResponse)
def get_index_quant_review(
    ticker: str = "NIFTY",
    horizon_days: HorizonDays | None = 14,
    refresh: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> IndexQuantReviewResponse:
    """Load cached India Quant Reviewer artifact (second opinion vs Ridge)."""
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "index-prediction quant-review failed for %s", key):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.bridge.quant_review import cached_quant_review

        review = cached_quant_review(key, horizon_days=horizon_days, refresh=refresh)
        return IndexQuantReviewResponse(status="ok", ticker=key, review=review)


@trade_router.get("/index-prediction/data-audit", response_model=IndexDataAuditResponse)
def get_index_prediction_data_audit(
    ticker: str = "NIFTY",
    refresh: bool = False,
    days: HistoryDays = 365,
    horizon_days: HorizonDays = 14,
    _auth: None = Depends(require_local_or_auth),
) -> IndexDataAuditResponse:
    """Load hub data completeness audit for prediction RCA."""
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "index-prediction data-audit failed for %s", key):
        from trade_integrations.dataflows.index_research.hub_data_audit import (
            load_data_audit_report,
            run_and_save_data_audit,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        if refresh:
            report = run_and_save_data_audit(
                days=days,
                horizon_days=horizon_days,
                ticker=key,
            )
        else:
            report = load_data_audit_report(key)
            if report is None:
                report = run_and_save_data_audit(
                    days=days,
                    horizon_days=horizon_days,
                    ticker=key,
                )
        status = str(report.get("status") or "ok")
        return IndexDataAuditResponse(status=status, ticker=key, report=report)


@trade_router.get("/index-prediction/counterfactual", response_model=IndexCounterfactualResponse)
def get_index_prediction_counterfactual(
    ticker: str = "NIFTY",
    refresh: bool = False,
    days: HistoryDays = 365,
    horizon_days: HorizonDays = 14,
    _auth: None = Depends(require_local_or_auth),
) -> IndexCounterfactualResponse:
    """Load cached counterfactual decomposition or recompute from backtest eval rows."""
    key = _ticker_key(ticker)
    if hidden := hidden_in_replay("The counterfactual report"):
        return IndexCounterfactualResponse(status="unavailable", ticker=key, message=hidden)
    with bad_gateway_on_error(logger, "index-prediction counterfactual failed for %s", key):
        from trade_integrations.dataflows.index_research.prediction_counterfactual import (
            load_counterfactual_report,
            run_and_save_counterfactual,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from src.trade.prediction_heavy_pool import run_single_flight

        cf_kwargs = {
            "days": days,
            "horizon_days": horizon_days,
            "ticker": key,
        }
        if refresh:
            flight_key = f"counterfactual:{key}:{days}:{horizon_days}:refresh=1"
            report = run_single_flight(
                flight_key,
                lambda: run_and_save_counterfactual(**cf_kwargs),
            )
        else:
            report = load_counterfactual_report(key, horizon_days)
            if report is None:
                flight_key = f"counterfactual:{key}:{days}:{horizon_days}:cold"
                report = run_single_flight(
                    flight_key,
                    lambda: run_and_save_counterfactual(**cf_kwargs),
                )
        status = str(report.get("status") or "ok")
        return IndexCounterfactualResponse(status=status, ticker=key, report=report)


@trade_router.get("/index-prediction/news-impact", response_model=IndexNewsImpactResponse)
def get_index_prediction_news_impact(
    ticker: str = "NIFTY",
    refresh: bool = False,
    horizon_days: HorizonDays = 14,
    include_rejected: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> IndexNewsImpactResponse:
    """Verified news → Nifty impact snapshot from hub SSOT.

    Default load is hub-read-only (``resolve_news_impact``). ``refresh=true`` runs
    index-level ingest for NIFTY only (tiered sources allowed) — not Nifty-50 batch.
    """
    key = _ticker_key(ticker)
    with bad_gateway_on_error(logger, "index-prediction news-impact failed for %s", key):
        from trade_integrations.context.hub import load_index_research_json
        from trade_integrations.dataflows import news_hub_bridge
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        spot: float | None = None
        macro: dict[str, float] = {}
        doc = load_index_research_json(key)
        if doc is not None:
            spot = float(getattr(doc, "spot", 0) or 0) or None
            for row in getattr(doc, "global_factors", None) or []:
                if row.get("factor") is not None and row.get("value") is not None:
                    macro[str(row["factor"])] = float(row["value"])

        if refresh:
            report = news_hub_bridge.refresh_news_impact(
                ticker=key,
                horizon_days=horizon_days,
                spot=spot,
                macro_factors=macro or None,
                refresh_ingest=True,
                include_rejected=include_rejected, market=market_for_ticker(key),
            )
        else:
            # the panel shows what is moving the index now: the hub, not the copy stored with the last forecast
            report = news_hub_bridge.resolve_news_impact(
                ticker=key, limit=12, horizon_days=horizon_days, market=market_for_ticker(key),
                force_rebuild=True, include_rejected=include_rejected,
            )
        status = str((report or {}).get("status") or "ok")
        return IndexNewsImpactResponse(status=status, ticker=key, report=report)


@trade_router.get("/index-prediction/news-impact/factor-timeline")
def get_index_prediction_news_factor_timeline(
    ticker: str = "NIFTY",
    factor_id: str = "",
    shock_pct: float | None = None,
    horizon_days: HorizonDays = 14,
    _auth: None = Depends(require_local_or_auth),
) -> dict:
    """Single-factor up/down point-impact-over-time timeline for one top-ranked news factor.

    Anchored to the current index doc's spot; no cascading/second-order effects (see
    news_factor_scenario.py's module docstring for why).
    """
    key = _ticker_key(ticker)
    if not factor_id.strip():
        raise HTTPException(status_code=400, detail="factor_id is required")
    with bad_gateway_on_error(logger, "index-prediction news factor-timeline failed for %s/%s", key, factor_id):
        from trade_integrations.dataflows import news_hub_bridge

        result = news_hub_bridge.factor_scenario_timeline(
            factor_id.strip(),
            ticker=key,
            shock_pct=shock_pct,
            horizon_days=horizon_days,
        )
        return result
