"""Trade-stack widget persistence and OpenAlgo execution proxy for Vibe chat."""

from __future__ import annotations

import json
import logging
import re
import threading
import asyncio
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Callable, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator

from src.api.helpers import armed_replay, bad_gateway_on_error, is_unsafe_path_component, redacted_error_detail, safe_path_component
from src.api.security import require_local_or_auth
from trade_integrations.autonomous_agents.replay_clock import live_unless_replay_armed
from trade_integrations.trade_widgets.store import load_trade_widget

logger = logging.getLogger(__name__)

# Bounded numeric query params of the walk-forward/backtest/RCA routes: a junk value is a 422 at the door, not a
# per-value single-flight key or a raw argument to the evaluator (purged_train_end_index).
HistoryDays = Annotated[int, Query(ge=1, le=3650)]
HorizonDays = Annotated[int, Query(ge=1, le=252)]
EvalStep = Annotated[int, Query(ge=1, le=60)]

# Query keys these routes join onto hub/artifact paths (``hub_dir / ticker / ...``,
# ``runs / recipe / f"{run_id}.json"``). Path params are checked for every route as well.
_PATHISH_QUERY_KEYS = ("ticker", "entity_id", "symbol", "exchange", "recipe", "run_id", "agent_id", "source_id")


async def _reject_unsafe_path_inputs(request: Request) -> None:
    """Router-wide: refuse a path param or path-joined query value that could leave its directory.

    ``../`` in a ticker/recipe/run_id reached ``mkdir``/``read_text`` in the hub and
    forecast-engine stores, and ``..`` as ``country``/``job_id`` was interpolated, unquoted,
    into the URL the stock_simulator client calls with its control token.
    """
    values = list(request.path_params.values())
    for key in _PATHISH_QUERY_KEYS:
        values.extend(request.query_params.getlist(key))
    if any(is_unsafe_path_component(str(v)) for v in values):
        raise HTTPException(status_code=400, detail="invalid path component")


trade_router = APIRouter(prefix="/trade", tags=["trade"], dependencies=[Depends(_reject_unsafe_path_inputs)])


def _ticker_key(raw: str | None, default: str = "NIFTY") -> str:
    """Canonical (upper-case, stripped) ticker/entity id from a request; 400 when path-unsafe.

    The default applies only when the parameter is absent: a present-but-blank `ticker=` is a 422, not a silent NIFTY.
    """
    if raw is not None and not raw.strip() and default:
        raise HTTPException(status_code=422, detail="ticker must not be empty (omit it for the default)")
    return safe_path_component((default if raw is None else raw).strip().upper(), "ticker")


def _query_day(raw: str | None, name: str) -> str | None:
    """A `YYYY-MM-DD` query day (an ISO datetime keeps its date part); 422 on anything else, None when absent."""
    if raw is None:
        return None
    try:
        return datetime.fromisoformat(raw.strip()).date().isoformat()
    except ValueError:
        raise HTTPException(status_code=422, detail=f"{name} must be a valid YYYY-MM-DD date, got {raw!r}") from None


def _query_window(since: str | None, until: str | None, day: str | None) -> tuple[str | None, str | None, str | None]:
    """Validated (since, until, day); 422 when `until` is before `since`."""
    s, u, d = _query_day(since, "since"), _query_day(until, "until"), _query_day(day, "day")
    if s and u and u < s:
        raise HTTPException(status_code=422, detail=f"until ({u}) is before since ({s})")
    return (since if s else None), (until if u else None), d


def _query_limit(limit: int, *, maximum: int) -> int:
    """`limit` must be >= 1 (422); above `maximum` it is clamped (the response count shows what was returned)."""
    if limit < 1:
        raise HTTPException(status_code=422, detail=f"limit must be >= 1, got {limit}")
    return min(limit, maximum)

_WIDGET_ID_RE = re.compile(r"(?:tp|ts|ti|ns)_[A-Z][A-Z0-9]*_[0-9a-f]{12}")
_WIDGET_ID_INLINE_RE = re.compile(r"((?:tp|ts|ti|ns)_[A-Z][A-Z0-9]*_[0-9a-f]{12})")
_WIDGET_TOOL_NAMES = frozenset(
    {
        "get_options_trade_widget",
        "mcp_openalgo_get_options_trade_widget",
        "get_stock_trade_widget",
        "mcp_openalgo_get_stock_trade_widget",
        "get_index_trade_widget",
        "mcp_openalgo_get_index_trade_widget",
        "build_custom_strategy",
        "mcp_openalgo_build_custom_strategy",
        "get_news_scenario_widget",
        "mcp_openalgo_get_news_scenario_widget",
    }
)


def _widget_id_from_preview(preview: str) -> Optional[str]:
    """Extract widget id from tool_result preview (often escaped/truncated JSON)."""
    text = preview or ""
    inline = _WIDGET_ID_INLINE_RE.search(text)
    if inline:
        return inline.group(1)
    match = re.search(r'"widget_id"\s*:\s*"((?:tp|ts|ti|ns)_[^"]+)"', text)
    if match and _WIDGET_ID_RE.fullmatch(match.group(1)):
        return match.group(1)
    return None


def trade_plan_widget_from_tool_result(event: Any) -> Optional[Dict[str, Any]]:
    """The stored widget a successful widget tool_result names, else None."""
    data = getattr(event, "data", None)
    if getattr(event, "event_type", None) != "tool_result" or not isinstance(data, dict):
        return None
    tool = str(data.get("tool") or "")
    if tool not in _WIDGET_TOOL_NAMES or data.get("status") != "ok":
        return None
    preview = str(data.get("preview") or "")
    widget_id = _widget_id_from_preview(preview)
    if not widget_id:
        return None
    return load_trade_widget(widget_id)


def trade_plan_widget_frame_from_tool_result(event: Any) -> Optional[str]:
    """Build trade_plan.widget SSE frame from MCP tool_result."""
    widget = trade_plan_widget_from_tool_result(event)
    if widget is None:
        return None
    from src.session.events import SSEEvent

    frame = SSEEvent(
        event_type="trade_plan.widget",
        data=widget,
        session_id=getattr(event, "session_id", "") or "",
    )
    return frame.to_sse()

# Routes below live in src/api/trade_execution_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_execution_routes import (  # noqa: E402,F401
    ExecuteBasketRequest,
    ExecuteBasketResponse,
    ExecutionModeResponse,
    TradeChargesRequest,
    TradeChargesResponse,
    _assert_basket_passes_risk_gate,
    _assert_execution_allowed,
    _openalgo_analyzer_status,
    _openalgo_config,
    _openalgo_switch_url,
    _paper_mode_env_enabled,
    _resolve_execution_mode,
    execute_basket,
    execution_mode,
    trade_charges,
)

# Routes below live in src/api/trade_widget_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_widget_routes import (  # noqa: E402,F401
    _count_verified_headlines_since,
    _has_open_plan_position,
    _live_context_from_report,
    _material_news_count,
    _widget_staleness_from_report,
    get_plan_context,
    get_widget,
)


class HubPlanResponse(BaseModel):
    status: str
    ticker: str = ""
    asset_type: str = "options"
    artifact: Dict[str, Any] | None = None
    message: str = ""


class AgentDebateResponse(BaseModel):
    status: str
    ticker: str = ""
    running: bool = False
    debate: Dict[str, Any] | None = None
    message: str = ""


class RunDebateRequest(BaseModel):
    ticker: str
    asset_type: str = "options"
    session_id: str | None = None
    refresh: bool = False


@trade_router.get("/hub-plan", response_model=HubPlanResponse)
def get_hub_plan(
    ticker: str,
    asset: str = "options",
    refresh: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> HubPlanResponse:
    """Load structured trade plan from the shared hub for the research side panel."""
    key = _ticker_key(ticker, default="")
    if not key:
        raise HTTPException(status_code=400, detail="ticker required")
    asset_type = (asset or "options").strip().lower()
    try:
        from src.trade.hub_bridge import load_hub_plan_artifact, prefetch_hub_plan

        if refresh:
            artifact = prefetch_hub_plan(key, asset_type)
        else:
            artifact = load_hub_plan_artifact(key, asset_type)
            if artifact is None:
                artifact = prefetch_hub_plan(key, asset_type)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("hub-plan failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc

    if artifact is None:
        return HubPlanResponse(status="not_found", ticker=key, asset_type=asset_type, message="No hub plan")
    return HubPlanResponse(status="ok", ticker=key, asset_type=artifact.get("asset_type", asset_type), artifact=artifact)


class IndexPredictionResponse(BaseModel):
    status: str
    ticker: str = ""
    artifact: Dict[str, Any] | None = None
    message: str = ""
    degraded_reason: str | None = None


class RunIndexPredictionRequest(BaseModel):
    ticker: str = "NIFTY"
    horizon_days: int | None = None
    refresh_constituents: bool = False
    run_forecast_lab: bool = True


class IndexPredictionRunStartResponse(BaseModel):
    status: str = "ok"
    job_id: str
    job_status: str
    reused: bool = False


class IndexPredictionRunJobSnapshot(BaseModel):
    job_id: str
    status: str
    ticker: str = ""
    horizon_days: int | None = None
    refresh_constituents: bool = False
    run_forecast_lab: bool = False
    created_at: str | None = None
    error: str | None = None
    warnings: List[str] = Field(default_factory=list)
    logs: List[Dict[str, Any]] = Field(default_factory=list)
    artifact: Dict[str, Any] | None = None
    current_stage: str | None = None
    last_log_at: str | None = None
    last_log_message: str | None = None
    stage_elapsed_ms: float | None = None
    current_track_id: str | None = None


class IndexPredictionRunActiveResponse(BaseModel):
    status: str = "ok"
    job: IndexPredictionRunJobSnapshot | None = None


class IndexPredictionRunJobResponse(BaseModel):
    status: str = "ok"
    job: IndexPredictionRunJobSnapshot | None = None


class StartRecordingRequest(BaseModel):
    underlyings: List[str] = Field(default_factory=list)  # empty: the registry's recorded indices
    equities: List[str] = Field(default_factory=list)
    # Opt-in convenience: merges the live NIFTY50 constituent list (via
    # constituents.load_nifty50_constituents()) into `equities` at job
    # start, instead of requiring the caller to paste all 50 symbols.
    # Default False so existing/automated callers are unaffected.
    include_nifty50_constituents: bool = False
    poll_interval_s: int = 10                       # legacy; used only when category_intervals is None
    category_intervals: Dict[str, int] | None = None
    equity_intervals: Dict[str, int] | None = None
    ws_throttle_hz: float | None = None
    historical_config: Dict[str, Any] | None = None
    wait_for_open: bool = False


class RecordingRunStartResponse(BaseModel):
    status: str = "ok"
    job_id: str
    job_status: str
    reused: bool = False


class AutoRecordRequest(BaseModel):
    """Toggle Auto Record. Same recording-config shape as ``StartRecordingRequest``
    (minus ``wait_for_open``, which is implied) — the config is captured as the
    daily template when ``enabled=True`` and ignored when ``enabled=False``."""

    enabled: bool
    underlyings: List[str] = Field(default_factory=list)  # empty: the registry's recorded indices
    equities: List[str] = Field(default_factory=list)
    include_nifty50_constituents: bool = False
    poll_interval_s: int = 10                       # legacy; used only when category_intervals is None
    category_intervals: Dict[str, int] | None = None
    equity_intervals: Dict[str, int] | None = None
    ws_throttle_hz: float | None = None
    historical_config: Dict[str, Any] | None = None


class AutoRecordStatusResponse(BaseModel):
    status: str = "ok"
    enabled: bool
    config: Dict[str, Any] | None = None
    updated_at: str | None = None
    active_job_id: str | None = None
    active_job_status: str | None = None


class RecordingJobSnapshot(BaseModel):
    job_id: str
    status: str
    underlyings: List[str] = Field(default_factory=list)
    equities: List[str] = Field(default_factory=list)
    poll_interval_s: int = 10                       # legacy; reflects whichever request created the job, ignored when category_intervals is set
    category_intervals: Dict[str, int] | None = None
    equity_intervals: Dict[str, int] | None = None
    ws_throttle_hz: float | None = None
    historical_config: Dict[str, Any] | None = None
    wait_for_open: bool = False
    # Phase C: ISO timestamp of the scheduled wake deadline when the
    # recorder is in ``waiting_for_open`` state. The frontend renders
    # the "Next open at HH:MM IST" subtitle from this directly (with a
    # log-entry fallback for jobs persisted before Phase C).
    next_open_at: str | None = None
    created_at: str | None = None
    session_date: str | None = None
    error: str | None = None
    logs: List[Dict[str, Any]] = Field(default_factory=list)
    result: Dict[str, Any] | None = None
    last_log_at: str | None = None
    last_log_message: str | None = None
    session_pct_complete: float | None = None


class RecordingActiveResponse(BaseModel):
    status: str = "ok"
    job: RecordingJobSnapshot | None = None


class RecordingJobResponse(BaseModel):
    status: str = "ok"
    job: RecordingJobSnapshot | None = None


class RecordingSessionsResponse(BaseModel):
    status: str = "ok"
    sessions: List[str] = Field(default_factory=list)


class ConstituentInfo(BaseModel):
    symbol: str
    name: str = ""
    sector: str = ""
    weight: float | None = None
    # No published weight for this member (D410): `weight` is then a 0.0 placeholder, not a real 0% share.
    weight_missing: bool = False


class RecordingConstituentsResponse(BaseModel):
    status: str = "ok"
    constituents: List[ConstituentInfo] = Field(default_factory=list)


class StartReplayRequest(BaseModel):
    speed: float | None = None
    loop: bool | None = None
    end_date: str | None = None


class ReplayStatusResponse(BaseModel):
    status: str = "ok"
    message: str | None = None
    replay: Dict[str, Any] | None = None


class SeekReplayRequest(BaseModel):
    time: str


class SetReplaySpeedRequest(BaseModel):
    speed: float


class RefreshIndexPredictionRequest(BaseModel):
    ticker: str = "NIFTY"
    horizon_days: int | None = None
    force: bool = False


class IndexPredictionRefreshResponse(BaseModel):
    status: str
    ticker: str = ""
    reason: str = ""
    artifact: Dict[str, Any] | None = None
    message: str = ""


class IndexPredictionHistoryResponse(BaseModel):
    status: str
    ticker: str = ""
    daily: List[Dict[str, Any]] = Field(default_factory=list)
    intraday: List[Dict[str, Any]] = Field(default_factory=list)
    meta: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class ForecastReplayPoint(BaseModel):
    horizon_days: int
    target_date: str
    p50_level: float
    p10_level: float | None = None
    p90_level: float | None = None
    matured: bool
    actual_level: float | None = None
    error_pts: float | None = None
    error_pct: float | None = None
    in_band: bool | None = None
    direction_hit: bool | None = None
    projected: bool = False  # target_date is a weekday projection past the last realised close


class ForecastReplayRecord(BaseModel):
    source_id: str
    family: str
    issued_at: str
    issue_day: str
    provenance: Literal["live", "replay", "backtest"]
    spot_at_issue: float
    points: List[ForecastReplayPoint] = Field(default_factory=list)
    approximate_path: bool
    meta: Dict[str, Any] = Field(default_factory=dict)


class ForecastReplaySource(BaseModel):
    source_id: str
    family: str
    label: str
    provenance: Literal["live", "replay", "backtest"]
    status: Literal["ok", "empty", "error"]
    reason: str | None = None
    first_day: str | None = None
    last_day: str | None = None
    n_stored: int = 0  # records the store holds for the source (whole history, last run per day): an inventory
    n_returned: int | None = None  # records of THIS call for the source; null when the call did not read it


class ForecastReplayActual(BaseModel):
    date: str
    close: float


class ForecastReplayResponse(BaseModel):
    status: str
    ticker: str = ""
    actuals: List[ForecastReplayActual] = Field(default_factory=list)
    sources: List[ForecastReplaySource] = Field(default_factory=list)
    records: List[ForecastReplayRecord] = Field(default_factory=list)
    stats: Dict[str, Dict[str, Any]] =Field(default_factory=dict)
    message: str = ""


class IndexFactorHistoryResponse(BaseModel):
    status: str
    ticker: str = ""
    series: List[Dict[str, Any]] = Field(default_factory=list)
    factors: List[str] = Field(default_factory=list)
    coverage: Dict[str, int] = Field(default_factory=dict)
    coverage_notes: List[str] = Field(default_factory=list)
    message: str = ""


class ForecastEngineArtifactResponse(BaseModel):
    status: str
    available: bool = False
    ticker: str = ""
    recipe_name: str = ""
    recipe_version: str = ""
    engine_checkpoint: str = ""
    horizon_days: int = 0
    as_of: str = ""
    generated_at: str = ""
    spot: float = 0.0
    expected_return_pct: float = 0.0
    quantiles_pct: Dict[str, float] = Field(default_factory=dict)
    dataset: List[Dict[str, Any]] = Field(default_factory=list)
    covariate_keys: List[str] = Field(default_factory=list)
    # completed NSE sessions after `as_of` (history_panel.panel_freshness, the one staleness rule)
    stale: bool = False
    stale_sessions: int = 0
    message: str = ""
    refresh_problem: str = ""  # the last refresh's forecast part, when it did not succeed
    refresh_at: str = ""


class ForecastEngineRecipeInfo(BaseModel):
    name: str
    version: str
    covariate_keys: List[str] = Field(default_factory=list)
    target: str = ""
    description: str = ""


class ForecastEngineRecipesResponse(BaseModel):
    status: str
    recipes: List[ForecastEngineRecipeInfo] = Field(default_factory=list)
    default_recipe: str = ""
    message: str = ""


class ForecastEngineEvaluationResponse(BaseModel):
    status: str
    available: bool = False
    ticker: str = ""
    recipe_name: str = ""
    recipe_version: str = ""
    engine_checkpoint: str = ""
    horizon_days: int = 0
    generated_at: str = ""
    n_observations: int = 0
    n_skipped_gaps: int = 0
    mean_pinball_loss: float = 0.0
    mean_naive_pinball_loss: float = 0.0
    passes_gate: bool = False
    gate_upper_bound: float = 0.0
    observations: List[Dict[str, Any]] = Field(default_factory=list)
    stale: bool = False  # the latest evaluation was computed more than a trading session ago
    message: str = ""
    refresh_problem: str = ""  # the last refresh's backtest part, when it did not succeed
    refresh_at: str = ""


class ForecastEngineRunStartRequest(BaseModel):
    # ``start``/``end`` become the run_id (an artifact file name) and ``recipe``/``ticker`` path
    # segments, so a free string here was a write outside the artifact directory.
    ticker: str = "NIFTY"
    recipe: str
    start: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    end: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    horizon: int = Field(default=5, ge=1)  # 0 or less scores a cutoff against its own or an earlier close

    @field_validator("ticker", "recipe")
    @classmethod
    def _path_safe(cls, value: str) -> str:
        if is_unsafe_path_component(value):
            raise ValueError("must be a plain name, not a path")
        return value


class ForecastEngineRunStartResponse(BaseModel):
    status: str = "ok"
    job_id: str
    run_id: str
    job_status: str
    reused: bool = False


class ForecastEngineRunJobSnapshot(BaseModel):
    job_id: str
    status: str
    created_at: str | None = None
    error: str | None = None
    logs: List[Dict[str, Any]] = Field(default_factory=list)
    extra: Dict[str, Any] = Field(default_factory=dict)
    result: Dict[str, Any] | None = None


class ForecastEngineRunJobResponse(BaseModel):
    status: str = "ok"
    job: ForecastEngineRunJobSnapshot


class ForecastEngineRunSummary(BaseModel):
    run_id: str
    run_start: str | None = None
    run_end: str | None = None
    generated_at: str | None = None
    n_observations: int | None = None
    passes_gate: bool | None = None
    mean_pinball_loss: float | None = None
    error: str | None = None  # the run's file could not be read: nothing else is known about it


class ForecastEngineRunListResponse(BaseModel):
    status: str = "ok"
    runs: List[ForecastEngineRunSummary] = Field(default_factory=list)
    message: str = ""


class ConstituentHistoryResponse(BaseModel):
    status: str
    symbol: str = ""
    days: int = 90
    snapshot_count: int = 0
    has_research_archive: bool = False
    points: List[Dict[str, Any]] = Field(default_factory=list)
    message: str = ""


class IndexPredictionSnapshotsResponse(BaseModel):
    status: str
    ticker: str = ""
    snapshots: List[Dict[str, Any]] = Field(default_factory=list)
    message: str = ""


class IndexUpcomingEventOutcome(BaseModel):
    reference_date: str | None = None
    reference_close: float | None = None
    outcome_date: str | None = None
    outcome_close: float | None = None
    return_pct: float | None = None
    session_lag: int | None = None


class HistoricalUpcomingEvent(BaseModel):
    date: str | None = None
    days_from_now: int | None = None
    event_type: str | None = None
    label: str | None = None
    symbol: str | None = None
    weight: float | None = None
    sector: str | None = None
    impact: str | None = None
    category: str | None = None
    market_outcome: IndexUpcomingEventOutcome | None = None


class HistoricalUpcomingEventsResponse(BaseModel):
    status: str = "ok"
    events: List[HistoricalUpcomingEvent] = Field(default_factory=list)
    message: str = ""


class IndexBacktestResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexForecastLabResponse(BaseModel):
    status: str
    ticker: str = ""
    result: Dict[str, Any] | None = None
    message: str = ""
    artifact: Dict[str, Any] | None = None


class IndexTrackScoreboardResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexExecutionBacktestResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexMissAnalysisResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexLedgerMissesResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    counterfactual: List[Dict[str, Any]] = []
    message: str = ""


class IndexDataAuditResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexCounterfactualResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class IndexPredictionJobsResponse(BaseModel):
    status: str
    env: Dict[str, Any] = Field(default_factory=dict)
    master_scheduler_env_enabled: bool = False
    master_scheduler_running: bool = False
    executor_is_running: bool = False
    news_pipeline: Dict[str, Any] = Field(default_factory=dict)
    index_quote: Dict[str, Any] = Field(default_factory=dict)
    jobs: List[Dict[str, Any]] = Field(default_factory=list)
    job: Dict[str, Any] | None = None
    message: str = ""


class DayAttributionResponse(BaseModel):
    status: str
    date: str = ""
    attribution: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class IndexFactorCatalogResponse(BaseModel):
    status: str
    macro_and_technical: List[Dict[str, Any]] = Field(default_factory=list)
    bottom_up: List[Dict[str, Any]] = Field(default_factory=list)
    constituent_research: List[Dict[str, Any]] = Field(default_factory=list)
    constituent_market_data: List[Dict[str, Any]] = Field(default_factory=list)
    news_and_sentiment: List[Dict[str, Any]] = Field(default_factory=list)
    derivatives: List[Dict[str, Any]] = Field(default_factory=list)
    pipeline_modules: List[Dict[str, Any]] = Field(default_factory=list)
    model_layers: List[Dict[str, Any]] = Field(default_factory=list)
    total_macro_keys: int = 0
    message: str = ""


class CaptureRegistryEntityPatch(BaseModel):
    """The capture set is declared in the factor registry (D367); the only editable setting is the switch."""

    capture_enabled: bool


class CaptureRegistryUpdateRequest(BaseModel):
    entity_id: str = "NIFTY"
    patch: CaptureRegistryEntityPatch


class CaptureRegistryBackfillRequest(BaseModel):
    entity_id: str = "NIFTY"
    days: int = 365


class CaptureRegistryResponse(BaseModel):
    status: str
    registry: Dict[str, Any] = Field(default_factory=dict)
    factor_tree: List[Dict[str, Any]] = Field(default_factory=list)
    stats: Dict[str, Any] = Field(default_factory=dict)
    coverage: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class HubNewsPage(BaseModel):
    total_count: int = 0
    page: int = 1
    page_size: int = 20
    has_more: bool = False
    sort: str = "relevance"
    search: str = ""
    window_hours: int | None = None


class HubStatusResponse(BaseModel):
    status: str = "ok"
    hub: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""
    news_page: HubNewsPage = Field(default_factory=HubNewsPage)


class HubStagingDrainResponse(BaseModel):
    status: str = "ok"
    summary: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class HubNewsPipelineConfigResponse(BaseModel):
    status: str = "ok"
    config: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class HubNewsPipelineConfigUpdate(BaseModel):
    full_ingest_cron: str | None = None
    light_ingest_cron: str | None = None
    entity_drain_cron: str | None = None
    entity_maintenance_cron: str | None = None
    entity_drain_continuous_cron: str | None = None
    entity_backpressure_threshold: int | None = None
    full_ingest_sources: str | None = None
    light_ingest_sources: str | None = None
    full_lookback_days: int | None = None
    light_lookback_days: int | None = None
    entity_batch_size: int | None = None
    cluster_threshold: float | None = None
    relevance_gate_enabled: bool | None = None
    relevance_min_confidence: float | None = None
    relevance_score_llm_ambiguous_low: float | None = None
    relevance_score_llm_ambiguous_high: float | None = None
    relevance_rule_first: bool | None = None
    discard_retention_days: int | None = None
    wiki_search_enabled: bool | None = None
    wiki_search_top_k: int | None = None
    wiki_search_max_per_pass: int | None = None
    wiki_search_min_score: float | None = None


class HubNewsCalendarEventArticle(BaseModel):
    event_id: str = ""
    title: str = ""
    url: str = ""
    publisher: str = ""
    source: str = ""
    verification_status: str = ""
    predicted_impact: Dict[str, Any] | None = None
    actual_impact: Dict[str, Any] | None = None


class HubNewsCalendarEvent(BaseModel):
    date: str = ""  # only a confirmed date; an unconfirmed row has `timeline_phrase` and its status
    event: str = ""
    type: str = ""
    timeline_phrase: str = ""
    date_confidence: str = ""
    index_impact_mechanism: str = ""
    verification_status: str = ""
    fact_check: Dict[str, Any] | None = None
    articles: List[HubNewsCalendarEventArticle] = Field(default_factory=list)


class HubNewsEventsCalendarResponse(BaseModel):
    status: str = "ok"
    events: List[HubNewsCalendarEvent] = Field(default_factory=list)
    message: str = ""


class HubNewsDiscardRequest(BaseModel):
    entity_id: str = "NIFTY"
    item_id: str = ""
    source_kind: str = "staging"
    reason: str | None = None
    discard_similar: bool = False


class HubNewsDiscardUndoRequest(BaseModel):
    entity_id: str = "NIFTY"
    discard_id: str = ""


class HubNewsDiscardResponse(BaseModel):
    status: str = "ok"
    discarded_count: int = 0
    discard_ids: list[str] = Field(default_factory=list)
    discarded: list[Dict[str, Any]] = Field(default_factory=list)
    similar_preview: Dict[str, Any] | None = None
    message: str = ""


class FactorRegistryGapCandidate(BaseModel):
    candidate: str = ""
    status: str = "pending"
    distinct_ref_count: int = 0
    occurrence_count: int = 0
    first_seen: str | None = None
    last_seen: str | None = None
    sample_titles: list[str] = Field(default_factory=list)
    note: str = ""
    decided_at: str | None = None


class FactorRegistryGapReviewResponse(BaseModel):
    status: str = "ok"
    # Verbatim from the facade. The UI renders this next to the Add action so the button cannot
    # be read as "this factor now exists" — accepting queues a hand-written FactorSpec, it does
    # not modify `factors.registry`.
    accepted_means: str = ""
    counts: Dict[str, int] = Field(default_factory=dict)
    candidates: list[FactorRegistryGapCandidate] = Field(default_factory=list)
    message: str = ""


class FactorRegistryGapDecisionRequest(BaseModel):
    candidate: str = ""
    decision: str = ""  # accepted | ignored | reset
    note: str = ""


class FactorRegistryGapDecisionResponse(BaseModel):
    status: str = "ok"
    candidate: FactorRegistryGapCandidate | None = None
    message: str = ""


class HubNewsDiscardedListResponse(BaseModel):
    status: str = "ok"
    items: list[Dict[str, Any]] = Field(default_factory=list)
    count: int = 0
    message: str = ""


class HubNewsIngestRequest(BaseModel):
    mode: str = "full"
    ticker: str = "NIFTY"
    sources: str | None = None
    lookback_days: int | None = None


class HubNewsPipelineTraceSummaryResponse(BaseModel):
    status: str = "ok"
    summary: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class HubNewsPipelineTraceItemsResponse(BaseModel):
    status: str = "ok"
    items: list[Dict[str, Any]] = Field(default_factory=list)
    count: int = 0
    message: str = ""


class SimulateIndexPredictionRequest(BaseModel):
    ticker: str = "NIFTY"
    horizon_days: int | None = None
    factor_overrides: Dict[str, float] = Field(default_factory=dict)
    primary_factor: str | None = None
    primary_shock_pct: float | None = None
    cascade: bool = True
    event_preset_id: str | None = None
    force_heuristic_cascade: bool = False


class SimulateIndexPredictionResponse(BaseModel):
    status: str
    ticker: str = ""
    simulation: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class IndexPlaygroundContextResponse(BaseModel):
    status: str
    ticker: str = ""
    context: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class IndexNewsImpactResponse(BaseModel):
    status: str
    ticker: str = ""
    report: Dict[str, Any] | None = None
    message: str = ""


class NewsScenarioSessionRequest(BaseModel):
    ticker: str = "NIFTY"
    pipeline_as_of: str
    horizon_days: int | None = 14
    session_id: str | None = None


class NewsScenarioSessionPatchRequest(BaseModel):
    date_range: Dict[str, Any] | None = None
    selected_outcome_id: str | None = None
    active_draft_id: str | None = None
    active_scenario_id: str | None = None


class NewsScenarioSessionResponse(BaseModel):
    status: str = "ok"
    session_id: str = ""
    pipeline_as_of: str = ""
    ticker: str = "NIFTY"
    message: str = ""


class NewsEventScenarioResponse(BaseModel):
    status: str = "ok"
    ticker: str = "NIFTY"
    scenario: Dict[str, Any] | None = None
    scenarios: List[Dict[str, Any]] = Field(default_factory=list)
    message: str = ""


class IndexVerifiedNewsResponse(BaseModel):
    status: str
    ticker: str = ""
    count: int = 0
    items: list[Dict[str, Any]] = Field(default_factory=list)
    inventory: Dict[str, Any] | None = None
    message: str = ""


class IndexQuantReviewResponse(BaseModel):
    status: str
    ticker: str = ""
    review: Dict[str, Any] | None = None
    message: str = ""


class ExternalPredictionsResponse(BaseModel):
    status: str = "ok"
    ticker: str = "NIFTY"
    snapshot: Dict[str, Any] | None = None
    message: str = ""


def _external_predictions_status(snapshot: Any) -> str:
    if snapshot is None:
        return "ok"
    had_errors = bool(getattr(snapshot, "had_errors", False))
    attempt_failures = int(getattr(snapshot, "refresh_attempt_failures", 0) or 0)
    if had_errors or attempt_failures > 0:
        return "partial"
    return "ok"


def _external_prediction_source_health(snapshot: Any) -> list[dict[str, Any]]:
    """Per-source health view, computed from the snapshot rather than stored — mirrors the
    vendor/capability/status pattern used for Hub's `source_availability` card."""
    if snapshot is None:
        return []
    sources_by_id = {s.id: s for s in getattr(snapshot, "sources", None) or []}
    rows: list[dict[str, Any]] = []
    for record in getattr(snapshot, "predictions", None) or []:
        source = sources_by_id.get(record.source_id)
        fetch_status = str(getattr(record, "fetch_status", "") or "unknown")
        status = {"ok": "available", "stale": "stale", "error": "error", "not_found": "error"}.get(
            fetch_status, "unknown"
        )
        provenance = dict(getattr(record, "provenance", None) or {})
        if provenance.get("never_fetched"):
            status = "unknown"  # no refresh has reached this source: not an error
        last_attempt = provenance.get("last_refresh_attempt") or {}
        rows.append(
            {
                "source_id": record.source_id,
                "display_name": (source.display_name if source else record.source_id),
                "kind": (source.kind if source else None),
                "fetch_strategy": (getattr(source, "fetch_strategy", None) if source else None),
                # `last_refresh_attempt` is written only for a failed attempt on a kept forecast.
                "last_success_at": (
                    getattr(record, "as_of", "") if fetch_status == "ok" else provenance.get("last_success_at")
                )
                or "",
                "status": status,
                "last_error_code": getattr(record, "error_message", "") or last_attempt.get("error_message") or None,
            }
        )
    return rows


class ExternalPredictionsRefreshRequest(BaseModel):
    ticker: str = "NIFTY"
    horizon_days: int = 14


class ExternalPredictionsRefreshStartResponse(BaseModel):
    status: str = "ok"
    job_id: str
    job_status: str
    reused: bool = False


class ExternalPredictionsRefreshJobSnapshot(BaseModel):
    job_id: str
    status: str
    ticker: str = "NIFTY"
    horizon_days: int = 14
    created_at: str | None = None
    error: str | None = None
    logs: List[Dict[str, Any]] = Field(default_factory=list)
    snapshot: Dict[str, Any] | None = None


class ExternalPredictionsRefreshActiveResponse(BaseModel):
    status: str = "ok"
    job: ExternalPredictionsRefreshJobSnapshot | None = None


class ExternalPredictionsRefreshJobResponse(BaseModel):
    status: str = "ok"
    job: ExternalPredictionsRefreshJobSnapshot | None = None


class ExternalPredictionSourceRequest(BaseModel):
    id: str | None = None
    display_name: str
    domains: List[str] = Field(default_factory=list)
    entry_urls: List[str] = Field(default_factory=list)
    search_queries: List[str] = Field(default_factory=list)
    kind: str = "media"


class ExternalPredictionSourcesResponse(BaseModel):
    status: str = "ok"
    ticker: str = "NIFTY"
    sources: List[Dict[str, Any]] = Field(default_factory=list)
    candidates: List[Dict[str, Any]] = Field(default_factory=list)
    message: str = ""


def _index_artifact_degraded_reason(artifact: Dict[str, Any] | None) -> str | None:
    """Surface a human-readable reason when a plan_status=incomplete artifact is served as ok.

    `plan_status`/`data_warnings` already ride inside the artifact body (see
    `hub_bridge._index_doc_to_panel`), but nothing at the response level flagged an
    incomplete plan loudly — a 200 + status:"ok" with an empty `prediction` dict looked
    identical to a genuine "nothing changed" response.
    """
    if not artifact or artifact.get("plan_status") != "incomplete":
        return None
    warnings = artifact.get("data_warnings") or []
    if warnings:
        return f"Index prediction incomplete: {warnings[0]}"
    return "Index prediction incomplete: no view/contributors available."


# ponytail: a full run stamps the fan at run start and the headline at run end, so the same run's fan
# is a little older than its own headline; anything within this slack is "same run". Ceiling: a light
# refresh inside the slack keeps showing the fan as current. Upgrade path: stamp the fan's run id on the artifact.
_FAN_SAME_RUN_SLACK = timedelta(minutes=30)


def _fan_is_stale(headline_as_of: Any, fan_predicted_at: Any) -> bool:
    """True when the fan is older than the headline by more than a run's duration, or either
    stamp is missing/unparseable (a fan that cannot be proven current is not presented as current).
    Naive stamps are UTC (the hub stores UTC)."""

    def _parse(v: Any) -> datetime | None:
        try:
            d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return None
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)

    head, fan = _parse(headline_as_of), _parse(fan_predicted_at)
    return head is None or fan is None or head - fan > _FAN_SAME_RUN_SLACK


def _fan_matches_headline(prediction: dict[str, Any], fan_band: dict[str, Any]) -> bool:
    """True when the fan was anchored on THIS headline (same return and horizon): a light refresh inside the
    same-run slack rewrites the headline, and the previous run's fan must not show as current. A fan that names
    no headline (written before the stamp) cannot be proven to match."""
    try:
        fan_ret, fan_days = float(fan_band["headline_return_pct"]), int(fan_band["headline_horizon_days"])
        head_ret, head_days = float(prediction["expected_return_pct"]), int((prediction.get("horizon") or {})["days"])
    except (KeyError, TypeError, ValueError):
        return False
    return fan_days == head_days and abs(fan_ret - head_ret) < 1e-6


def _attach_latest_forecast_fan(artifact: dict[str, Any] | None, ticker: str) -> None:
    """Mutate ``artifact["prediction"]["forecast_fan"]`` in place with the most recently
    persisted `nifty_forecast_fan` band, when one exists.

    Shared by both index-prediction read paths (`get_index_prediction` below and the
    command-center SSE stream's own `load_hub_plan_artifact` poll) — the hub-cached artifact
    itself never carries fan data (`aggregator.py` persists the fan straight to the
    prediction ledger, not into the hub JSON blob), so every reader of the cached artifact
    needs this same enrichment step rather than just one of them.
    See .claude/backlog/items/2026-08-26-wire-nifty-forecast-fan-into-consumers.md.
    """
    if not isinstance(artifact, dict) or not isinstance(artifact.get("prediction"), dict):
        return
    try:
        from trade_integrations.dataflows.index_research.nifty_forecast_fan import (
            load_latest_fan_band,
        )

        fan_band = load_latest_fan_band(ticker=ticker)
    except Exception:
        logger.exception("index-prediction: failed to load latest forecast fan for %s", ticker)
        return
    if fan_band:
        fan_band["fan_as_of"] = fan_band.get("predicted_at")
        fan_band["fan_stale"] = _fan_is_stale(
            artifact.get("as_of"), fan_band.get("predicted_at")
        ) or not _fan_matches_headline(artifact["prediction"], fan_band)
        artifact["prediction"]["forecast_fan"] = fan_band


def _no_index_research_message(key: str) -> str:
    """Why there is no forecast to show. A replay hides every run made after its instant: that is not "none yet"."""
    from trade_integrations.autonomous_agents.replay_clock import armed_replay_as_of, current_replay_as_of, ist_label
    from trade_integrations.context.hub import load_index_research_json
    from trade_integrations.market_registry import market_for_ticker

    replay_at = current_replay_as_of(market_for_ticker(key))
    if replay_at is not None and load_index_research_json(key, latest=True) is not None:
        until = "the replay is over" if armed_replay_as_of(market_for_ticker(key)) else "the market opens"
        return f"No forecast existed at {ist_label(replay_at)}, the replayed instant. Later ones are hidden until {until}."
    return "No index research yet: tick 'Refresh all 50 constituents', then press Run analysis to create the first forecast."


@trade_router.get("/index-prediction", response_model=IndexPredictionResponse)
@live_unless_replay_armed()
def get_index_prediction(
    ticker: str = "NIFTY",
    horizon_days: int | None = None,
    refresh: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> IndexPredictionResponse:
    """Load cached index research artifact for the prediction page."""
    key = _ticker_key(ticker)
    if horizon_days is not None and horizon_days < 1:
        raise HTTPException(status_code=422, detail=f"horizon_days must be >= 1, got {horizon_days}")
    try:
        from src.trade.hub_bridge import load_hub_plan_artifact, prefetch_index_hub_plan

        if refresh:
            artifact = prefetch_index_hub_plan(key)
        else:
            artifact = load_hub_plan_artifact(key, "index")
            if artifact is None:
                artifact = prefetch_index_hub_plan(key)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("index-prediction GET failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc

    if artifact is None:
        return IndexPredictionResponse(status="not_found", ticker=key, message=_no_index_research_message(key))
    stored = int(((artifact.get("horizon") or {}).get("days")) or 0)
    if horizon_days is not None and stored and stored != horizon_days:
        return IndexPredictionResponse(
            status="not_found",
            ticker=key,
            message=f"The stored {key} forecast is for {stored} days, not {horizon_days}. Run analysis at {horizon_days} days to create it.",
        )
    _attach_latest_forecast_fan(artifact, key)
    return IndexPredictionResponse(
        status="ok",
        ticker=key,
        artifact=artifact,
        degraded_reason=_index_artifact_degraded_reason(artifact),
    )


@trade_router.get("/index-prediction/factors", response_model=IndexFactorCatalogResponse)
def get_index_prediction_factors(
    _auth: None = Depends(require_local_or_auth),
) -> IndexFactorCatalogResponse:
    """Return catalog of macro, technical, bottom-up, and model factors."""
    with bad_gateway_on_error(logger, "index-prediction factors catalog failed"):
        from trade_integrations.dataflows.index_research.pipeline_stage_catalog import (
            list_factor_catalog,
        )

        payload = list_factor_catalog()
        return IndexFactorCatalogResponse(status="ok", **payload)


from .trade_hub_admin_routes import (  # noqa: E402,F401
    drain_hub_staging,
    get_capture_registry,
    get_hub_news_events_calendar,
    get_hub_news_pipeline_config,
    get_hub_status,
    patch_hub_news_pipeline_config,
    run_capture_registry_backfill,
    run_capture_registry_intraday,
    update_capture_registry,
)

# Routes below live in src/api/trade_model_adapters_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_model_adapters_routes import (  # noqa: E402,F401
    ModelAdapter,
    ModelAdapterRateLimit,
    ModelAdapterUpdate,
    ModelAdaptersResponse,
    _model_adapter_to_dict,
    get_model_adapters,
    patch_model_adapter,
)


from .trade_hub_news_admin_routes import (  # noqa: E402,F401
    decide_factor_registry_gap_route,
    discard_hub_news,
    get_factor_registry_gaps,
    get_hub_news_pipeline_trace_summary,
    list_hub_discarded_news,
    list_hub_news_pipeline_trace_items,
    run_hub_news_ingest_now,
    run_hub_news_maintenance_now,
    undo_hub_news_discard,
)


# Routes below live in src/api/trade_index_prediction_lab_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_index_prediction_lab_routes import (  # noqa: E402,F401
    _refuse_other_horizon,
    get_index_playground_context,
    get_index_prediction_backtest,
    index_prediction_forecast_lab,
    simulate_index_prediction,
)

# Routes below live in src/api/trade_track_scoreboard_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_track_scoreboard_routes import (  # noqa: E402,F401
    get_index_track_scoreboard,
    refresh_index_track_scoreboard,
)


# Routes below live in src/api/trade_index_prediction_analysis_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_index_prediction_analysis_routes import (  # noqa: E402,F401
    get_index_execution_backtest,
    get_index_ledger_misses,
    get_index_prediction_counterfactual,
    get_index_prediction_data_audit,
    get_index_prediction_fan_delta,
    get_index_prediction_miss_analysis,
    get_index_prediction_news_factor_timeline,
    get_index_prediction_news_impact,
    get_index_quant_review,
    get_options_ledger_misses,
)


# Routes below live in src/api/trade_news_scenario_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_news_scenario_routes import (  # noqa: E402,F401
    _INDEX_PREDICTION_RUN_HEARTBEAT_SECONDS,
    _INDEX_PREDICTION_RUN_POLL_SECONDS,
    create_news_scenario_session,
    get_news_scenario,
    list_news_scenarios,
    patch_news_scenario_session,
)


def _index_prediction_run_sse_frame(event: str, data: dict[str, Any]) -> str:
    payload = json.dumps(data, ensure_ascii=False, default=str)
    return f"event: {event}\ndata: {payload}\n\n"


async def _reconcile_and_read_job(
    reconcile: Callable[[str], Any],
    get_record: Callable[[str], dict[str, Any] | None],
    job_id: str,
) -> dict[str, Any] | None:
    """One SSE poll tick of a file-backed job store, run off the event loop thread.

    ``reconcile`` probes the worker PID and may rewrite the job file; ``get_record`` reads
    the job file from disk and takes the store's ``_JOBS_LOCK``. Called from an async
    generator every poll tick per connected client, so on the loop thread either one would
    freeze every request on the process while it ran, ``/health`` included. Same fix as the
    Command Center legs (fork 19f04199).
    """

    def _poll() -> dict[str, Any] | None:
        reconcile(job_id)
        return get_record(job_id)

    return await asyncio.to_thread(_poll)


async def _sse_event_stream(
    *,
    job_id: str,
    request: Request,
    reconcile: Callable[[str], Any],
    get_record: Callable[[str], dict[str, Any] | None],
    frame: Callable[[str, dict[str, Any]], str],
    log_to_events: Callable[[dict[str, Any]], "list[tuple[str, dict[str, Any]]]"],
    terminal: Callable[[dict[str, Any]], "tuple[str, dict[str, Any]] | None"],
    heartbeat: Callable[[str, str], str],
    heartbeat_seconds: float,
    poll_seconds: float,
):
    """Generic poll-loop skeleton shared by the three job-store SSE endpoints
    (index-prediction run, external-predictions refresh, recording): replay
    buffered logs off the last-seen index, then poll the job store until
    ``terminal(job)`` reports a frame to emit and end the stream.

    Genuinely different per caller behavior stays caller-owned via hooks
    rather than being forced into one shape here: ``log_to_events`` (external
    predictions turns a ``source_complete`` log entry into a differently-
    shaped event instead of a raw ``log`` frame), ``terminal`` (each system's
    own done/error payload field name and status set), and ``heartbeat``
    (index-prediction/recording emit a bare SSE comment, external-predictions
    emits a real named ``heartbeat`` event with a JSON body).
    """
    import time as time_mod

    last_log_idx = 0
    last_emit = time_mod.monotonic()
    while True:
        if await request.is_disconnected():
            return

        job = await _reconcile_and_read_job(reconcile, get_record, job_id)
        if job is None:
            yield frame("error", {"message": "job not found"})
            return

        logs = list(job.get("logs") or [])
        while last_log_idx < len(logs):
            for event, data in log_to_events(logs[last_log_idx]):
                yield frame(event, data)
            last_log_idx += 1
            last_emit = time_mod.monotonic()

        done = terminal(job)
        if done is not None:
            event, data = done
            yield frame(event, data)
            return

        if time_mod.monotonic() - last_emit >= heartbeat_seconds:
            yield heartbeat(job_id, str(job.get("status") or ""))
            last_emit = time_mod.monotonic()

        await asyncio.sleep(poll_seconds)

# Routes below live in src/api/trade_external_predictions_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_external_predictions_routes import (  # noqa: E402,F401
    _external_predictions_heartbeat,
    _external_predictions_log_to_events,
    _external_predictions_refresh_event_stream,
    _external_predictions_refresh_stream_response,
    _external_predictions_terminal,
    _kick_external_predictions_refresh,
    add_external_prediction_source,
    approve_external_prediction_path,
    discover_external_prediction_sources,
    get_active_external_predictions_refresh,
    get_external_prediction_thumbnail,
    get_external_predictions,
    get_external_predictions_refresh_job,
    list_external_prediction_sources,
    refresh_external_predictions,
    remove_external_prediction_source,
    start_external_predictions_refresh,
    stream_external_predictions_refresh_job,
)


@trade_router.get("/index-prediction/verified-news", response_model=IndexVerifiedNewsResponse)
def get_index_verified_news(
    ticker: str = "NIFTY",
    since: str | None = None,
    until: str | None = None,
    day: str | None = None,
    symbols: str | None = None,
    topics: str | None = None,
    factors: str | None = None,
    themes: str | None = None,
    tags: str | None = None,
    include_rejected: bool = False,
    inventory: bool = False,
    limit: int = 25,
    _auth: None = Depends(require_local_or_auth),
) -> IndexVerifiedNewsResponse:
    """Filter verified hub news by date, symbol, topic, factor, or theme tags."""
    key = _ticker_key(ticker)
    since, until, day = _query_window(since, until, day)
    row_limit = _query_limit(limit, maximum=100)

    def _csv(raw: str | None) -> list[str] | None:
        if not raw:
            return None
        return [part.strip() for part in raw.split(",") if part.strip()]

    with bad_gateway_on_error(logger, "index-prediction verified-news failed for %s", key):
        from trade_integrations.dataflows import news_hub_bridge
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.news_hub_bridge.replay_gate import resolve_current_as_of
        from trade_integrations.market_registry import market_for_ticker

        as_of = resolve_current_as_of(market_for_ticker(key)).isoformat()  # a replay sees no later news
        inv = news_hub_bridge.tag_inventory(ticker=key, as_of=as_of) if inventory else None
        items = news_hub_bridge.query_verified_news(
            as_of=as_of,
            ticker=key,
            since=since,
            until=until,
            publish_day=day,
            symbols=_csv(symbols),
            topics=_csv(topics),
            factors=_csv(factors),
            themes=_csv(themes),
            tags=_csv(tags),
            include_rejected=include_rejected,
            limit=row_limit,
        )
        items = [news_hub_bridge.without_legacy_forecast(item) for item in items]  # D410: one honesty rule, not a copy
        return IndexVerifiedNewsResponse(
            status="ok",
            ticker=key,
            count=len(items),
            items=items,
            inventory=inv,
        )


@trade_router.get("/index-prediction/day-attribution", response_model=DayAttributionResponse)
def get_index_day_attribution(
    date: str,
    days: int = 365,
    _auth: None = Depends(require_local_or_auth),
) -> DayAttributionResponse:
    """Explain factor and calendar drivers for one Nifty trading day."""
    if (replay := armed_replay()) and date >= replay[0]:
        return DayAttributionResponse(
            status="not_found", date=date, message=f"{date} had not closed at {replay[1]}, the replayed instant."
        )
    with bad_gateway_on_error(logger, "day-attribution failed for %s", date):
        from trade_integrations.dataflows.index_research.day_attribution import explain_nifty_day
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        payload = explain_nifty_day(date, history_days=max(30, min(days, 365)))
        status = str(payload.get("status") or "ok")
        if status == "error":
            return DayAttributionResponse(status="error", message=str(payload.get("message") or "failed"))
        if status == "not_found":
            return DayAttributionResponse(
                status="not_found",
                date=str(payload.get("date") or date),
                message=str(payload.get("message") or "Date not found"),
            )
        return DayAttributionResponse(status="ok", date=str(payload.get("date") or date), attribution=payload)



# Routes below live in src/api/trade_run_stream_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_run_stream_routes import (  # noqa: E402,F401
    _COMMAND_CENTER_HEARTBEAT_SECONDS,
    _COMMAND_CENTER_NEWS_POLL_SECONDS,
    _COMMAND_CENTER_POSITIONS_POLL_SECONDS,
    _COMMAND_CENTER_PREDICTION_POLL_SECONDS,
    _COMMAND_CENTER_TICK_SECONDS,
    _command_center_event_stream,
    _command_center_snapshot_hash,
    _command_center_sse_frame,
    _index_prediction_run_event_stream,
    _index_prediction_run_heartbeat,
    _index_prediction_run_log_to_events,
    _index_prediction_run_stream_response,
    _index_prediction_run_terminal,
    _kick_index_prediction_run,
    cancel_index_prediction_run,
    command_center_stream,
    get_active_index_prediction_run,
    get_index_prediction_run_job,
    start_index_prediction_run,
    stream_index_prediction_run_job,
)

# Routes below live in src/api/trade_recording_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_recording_routes import (  # noqa: E402,F401
    ArmMultiMarketRequest,
    SeekMultiMarketRequest,
    SetMultiMarketSpeedRequest,
    StartMarketTickRecordingRequest,
    _KNOWN_RECORDING_CATEGORIES,
    _RECORDING_HEARTBEAT_SECONDS,
    _RECORDING_POLL_SECONDS,
    _VALID_HISTORICAL_INTERVALS_API,
    _kick_recording,
    _normalize_recording_request,
    _recording_event_stream,
    _recording_heartbeat,
    _recording_log_to_events,
    _recording_sse_frame,
    _recording_stream_response,
    _recording_terminal,
    _run_control,
    _simulator_client,
    _simulator_not_configured,
    _validate_recording_payload,
    arm_multi_market,
    get_active_recording,
    get_auto_record,
    get_market_bundle,
    get_market_economy_factor,
    get_market_factor_coverage,
    get_market_flow_of_funds,
    get_market_global_macro,
    get_market_global_macro_live_spot,
    get_market_global_macro_ui_cards,
    get_market_index_history,
    get_market_live_spot,
    get_market_policy_factors,
    get_market_replay_calendar,
    get_market_sector_indices,
    get_market_top_constituents,
    get_markets_registry,
    get_multi_market_quote,
    get_multi_market_status,
    get_recording_constituents,
    get_recording_job,
    get_replay_calendar,
    get_replay_status,
    list_market_global_macro_refreshable_series,
    list_market_tick_recordings,
    list_recording_sessions,
    pause_multi_market,
    pause_replay,
    refresh_market_global_macro,
    resume_multi_market,
    resume_replay,
    seek_multi_market,
    seek_replay,
    set_auto_record,
    set_multi_market_speed,
    set_replay_speed,
    start_market_tick_recording,
    start_recording,
    start_replay,
    stop_market_tick_recording,
    stop_multi_market,
    stop_recording,
    stop_replay,
    stream_recording_job,
)

# Routes below live in src/api/trade_refresh_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_refresh_routes import (  # noqa: E402,F401
    _LIGHT_REFRESH_LOCK,
    _light_refresh_skip_reason,
    get_index_prediction_refresh_gate,
    refresh_index_prediction,
)


@trade_router.get("/index-prediction/history", response_model=IndexPredictionHistoryResponse)
def get_index_prediction_history(
    ticker: str = "NIFTY",
    limit: int = 50,
    horizon_days: int | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> IndexPredictionHistoryResponse:
    """Prediction-ledger rows (last run per day + today's intraday revisions) for the ledger-only columns
    (bottom-up / macro / direction hit); the headline forecast history is read from /forecast-replay."""
    key = _ticker_key(ticker)
    try:
        from trade_integrations.dataflows.prediction_ledger_bridge import list_forecast_history_bundle

        bundle = list_forecast_history_bundle(
            key,
            limit=max(1, min(limit, 200)),
            horizon_days=horizon_days,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("index-prediction history failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc
    return IndexPredictionHistoryResponse(
        status="ok",
        ticker=key,
        daily=bundle["daily"],
        intraday=bundle.get("intraday") or [],
        meta=bundle.get("meta") or {},
    )


_FORECAST_REPLAY_MAX_DAYS = 400
_FORECAST_REPLAY_MAX_SOURCES = 40
_FORECAST_REPLAY_MAX_HORIZON = 366
_FORECAST_REPLAY_PROVENANCE = ("live", "replay", "backtest")


def _csv(value: str | None) -> list[str]:
    return list(dict.fromkeys(v.strip() for v in (value or "").split(",") if v.strip()))


@trade_router.get("/index-prediction/forecast-replay", response_model=ForecastReplayResponse)
def get_index_prediction_forecast_replay(
    ticker: str = "NIFTY",
    sources: str | None = None,
    start: str | None = None,
    end: str | None = None,
    horizon: int = 14,
    provenance: str = "live",
    revisions: bool = False,
    _auth: None = Depends(require_local_or_auth),
) -> ForecastReplayResponse:
    """Every forecast source's records joined to realised closes (read-only; one bad family is a 200)."""
    from trade_integrations.dataflows.company_research.market import india_trading_date_iso

    sent = (ticker or "NIFTY").strip()  # an unsupported ticker is echoed in the 422 exactly as sent
    key = sent.upper()
    try:
        # "Today" is the IST date: the replay buckets forecasts by IST issue day (prediction_pipeline ADD rule 5).
        end_d = datetime.strptime(end or india_trading_date_iso(), "%Y-%m-%d").date()
        start_d = datetime.strptime(start, "%Y-%m-%d").date() if start else end_d - timedelta(days=90)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"start/end must be YYYY-MM-DD: {exc}") from exc
    if start_d > end_d:
        raise HTTPException(status_code=422, detail=f"start {start_d} is after end {end_d}")
    if (end_d - start_d).days > _FORECAST_REPLAY_MAX_DAYS:
        raise HTTPException(status_code=422, detail=f"window is limited to {_FORECAST_REPLAY_MAX_DAYS} days")
    if not 1 <= horizon <= _FORECAST_REPLAY_MAX_HORIZON:
        raise HTTPException(status_code=422, detail=f"horizon must be 1..{_FORECAST_REPLAY_MAX_HORIZON}")
    source_ids = _csv(sources)
    if len(source_ids) > _FORECAST_REPLAY_MAX_SOURCES:
        raise HTTPException(status_code=422, detail=f"at most {_FORECAST_REPLAY_MAX_SOURCES} sources per request")
    prov = _csv(provenance) or ["live"]
    if bad := [p for p in prov if p not in _FORECAST_REPLAY_PROVENANCE]:
        raise HTTPException(status_code=422, detail=f"unknown provenance {bad}; valid: {list(_FORECAST_REPLAY_PROVENANCE)}")
    try:
        from trade_integrations.dataflows.prediction_ledger_bridge import build_forecast_replay, forecast_replay_error_text

        bundle = build_forecast_replay(
            sent, source_ids or None, start_d.isoformat(), end_d.isoformat(), horizon, prov, revisions
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=forecast_replay_error_text(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=forecast_replay_error_text(exc)) from exc
    except Exception as exc:
        logger.exception("forecast replay failed for %s", key)
        raise HTTPException(status_code=502, detail=forecast_replay_error_text(exc)) from exc
    return ForecastReplayResponse(status="ok", ticker=key, **bundle)


@trade_router.get("/index-prediction/factor-history", response_model=IndexFactorHistoryResponse)
def get_index_factor_history(
    ticker: str = "NIFTY",
    days: int = 90,
    start: str | None = None,
    factors: str | None = None,
    _auth: None = Depends(require_local_or_auth),
) -> IndexFactorHistoryResponse:
    """Return macro factor time series for historical charts."""
    key = _ticker_key(ticker)
    try:
        from trade_integrations.dataflows.prediction_ledger_bridge import (
            list_factor_history_series,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        factor_list = [f.strip() for f in factors.split(",") if f.strip()] if factors else None
        payload = list_factor_history_series(
            days=max(7, min(days, 5000)),
            start=start,
            factors=factor_list,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("index-prediction factor-history failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc

    return IndexFactorHistoryResponse(
        status="ok",
        ticker=key,
        series=payload.get("series", []),
        factors=payload.get("factors", []),
        coverage=payload.get("coverage") or {},
        coverage_notes=payload.get("coverage_notes") or [],
    )

# Routes below live in src/api/trade_forecast_engine_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_forecast_engine_routes import (  # noqa: E402,F401
    _FORECAST_ENGINE_RUN_HEARTBEAT_SECONDS,
    _FORECAST_ENGINE_RUN_POLL_SECONDS,
    _forecast_engine_run_event_stream,
    _forecast_engine_run_heartbeat,
    _forecast_engine_run_log_to_events,
    _forecast_engine_run_sse_frame,
    _forecast_engine_run_terminal,
    get_forecast_engine_evaluation,
    get_forecast_engine_latest,
    get_forecast_engine_recipes,
    get_forecast_engine_run_detail,
    get_forecast_engine_run_job,
    get_forecast_engine_runs,
    start_forecast_engine_run,
    stream_forecast_engine_run_job,
)


@trade_router.get("/index-prediction/constituent-history", response_model=ConstituentHistoryResponse)
def get_constituent_history(
    symbol: str,
    days: int = 90,
    _auth: None = Depends(require_local_or_auth),
) -> ConstituentHistoryResponse:
    """Return archived company research trend for one Nifty constituent."""
    key = _ticker_key(symbol, default="")
    if not key:
        return ConstituentHistoryResponse(status="error", message="symbol required")
    try:
        from trade_integrations.dataflows.index_research.constituent_history import (
            build_constituent_history_series,
        )
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        payload = build_constituent_history_series(key, days=max(7, min(days, 365)))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("constituent-history failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc

    return ConstituentHistoryResponse(
        status="ok",
        symbol=payload.get("symbol", key),
        days=int(payload.get("days") or days),
        snapshot_count=int(payload.get("snapshot_count") or 0),
        has_research_archive=bool(payload.get("has_research_archive")),
        points=payload.get("points") or [],
    )

# Routes below live in src/api/trade_prediction_jobs_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_prediction_jobs_routes import (  # noqa: E402,F401
    _HISTORICAL_UPCOMING_EVENT_FIELDS,
    cancel_index_prediction_job_route,
    get_index_prediction_jobs,
    get_index_prediction_snapshots,
    get_index_prediction_upcoming_events_history,
    pause_index_prediction_job,
    resume_index_prediction_job_route,
    trigger_index_prediction_job_route,
)


@trade_router.get("/agent-debate", response_model=AgentDebateResponse)
def get_agent_debate(
    ticker: str,
    _auth: None = Depends(require_local_or_auth),
) -> AgentDebateResponse:
    """Load cached TradingAgents debate summary from the hub."""
    key = _ticker_key(ticker, default="")
    if not key:
        raise HTTPException(status_code=400, detail="ticker required")
    try:
        from src.trade.hub_bridge import is_debate_running, load_debate_artifact
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    if is_debate_running(key):
        return AgentDebateResponse(status="running", ticker=key, running=True)
    debate = load_debate_artifact(key)
    if debate is None:
        return AgentDebateResponse(status="not_found", ticker=key, message="No agent debate yet")
    return AgentDebateResponse(status="ok", ticker=key, debate=debate)


@trade_router.post("/run-debate", response_model=AgentDebateResponse)
def run_debate(
    body: RunDebateRequest,
    _auth: None = Depends(require_local_or_auth),
) -> AgentDebateResponse:
    """Start TradingAgents multi-agent debate (async) or return cached hub summary."""
    key = _ticker_key(body.ticker, default="")
    if not key:
        raise HTTPException(status_code=400, detail="ticker required")
    asset_type = (body.asset_type or "options").strip().lower()
    try:
        from src.trade.hub_bridge import (
            ensure_trade_stack_path,
            is_debate_running,
            load_debate_artifact,
            run_agent_debate_sync,
        )

        ensure_trade_stack_path()
        if not body.refresh:
            from trade_integrations.context.hub import is_agent_debate_cache_fresh

            cached = load_debate_artifact(key)
            if cached and is_agent_debate_cache_fresh(key):
                return AgentDebateResponse(status="ok", ticker=key, debate=cached)
        from trade_integrations.bridge.agent_debate import DebateRefusedInReplay, refuse_debate_in_replay

        try:
            refuse_debate_in_replay(key)  # before answering "running": nothing would be
        except DebateRefusedInReplay as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if is_debate_running(key):
            return AgentDebateResponse(status="running", ticker=key, running=True)

        session_id = (body.session_id or "").strip()

        def _worker() -> None:
            try:
                debate = run_agent_debate_sync(key, asset_type=asset_type)
                if session_id:
                    from src.api.state import _get_session_service  # noqa: PLC0415

                    svc = _get_session_service()
                    if svc:
                        svc.event_bus.emit(
                            session_id,
                            "research.debate",
                            {"ticker": key, "status": "ready", "debate": debate},
                        )
            except Exception as exc:
                logger.exception("Background run-debate failed for %s", key)
                if session_id:
                    try:
                        from src.api.state import _get_session_service  # noqa: PLC0415

                        svc = _get_session_service()
                        if svc:
                            svc.event_bus.emit(
                                session_id,
                                "research.debate",
                                {"ticker": key, "status": "error", "message": redacted_error_detail(exc)},
                            )
                    except Exception:
                        logger.exception("could not relay the run-debate failure for %s to session %s", key, session_id)

        threading.Thread(target=_worker, daemon=True, name=f"debate-{key}").start()
    except HTTPException:
        raise
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("run-debate failed for %s", key)
        raise HTTPException(status_code=502, detail=redacted_error_detail(exc)) from exc
    return AgentDebateResponse(status="running", ticker=key, running=True)


# ============================================================
# /trade/hub/{market-data,macro-factors,index-history,constituents}/
# ============================================================
# All endpoints are thin pass-throughs to dataflows.stock_history_bridge.
# The bridge is the single source of truth for in-process Python callers;
# HTTP is for cross-process callers (Vibe frontend).
# Routes below live in src/api/trade_hub_market_data_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_hub_market_data_routes import (  # noqa: E402,F401
    HubConstituentsPanelResponse,
    HubIndexHistoryBarsResponse,
    HubIndexHistoryDaysResponse,
    HubIndexHistoryExpiriesResponse,
    HubMacroFactorDatesResponse,
    HubMacroFactorLatestResponse,
    HubMacroFactorPanelResponse,
    HubMarketDataOptionChainResponse,
    HubMarketDataOptionChainStrike,
    HubMarketDataOptionExpiriesResponse,
    HubMarketDataSpotResponse,
    HubMarketDataTicksResponse,
    HubReplayDayOverviewResponse,
    HubStockHistoryCoverageResponse,
    _safe_float,
    _spot_unavailable_message,
    hub_constituents_panel,
    hub_index_history_bars,
    hub_index_history_days,
    hub_index_history_expiries,
    hub_macro_factor_dates,
    hub_macro_factor_latest,
    hub_macro_factor_panel,
    hub_market_data_option_chain,
    hub_market_data_option_expiries,
    hub_market_data_spot,
    hub_market_data_ticks,
    hub_replay_day_overview,
    hub_stock_history_coverage,
)

# Routes below live in src/api/trade_stock_history_backfill_and_log_routes.py. The import sits here so they register on trade_router
# in their original order; the names are re-exported because callers and tests patch/import them from trade_routes.
from .trade_stock_history_backfill_and_log_routes import (  # noqa: E402,F401
    HubStockHistoryBackfillRunRequest,
    _OPENALGO_JOB_ID_RE,
    _OPENALGO_LOG_SOURCES,
    _SIM_LOG_KEY_RE,
    _backfill_run_call,
    _relay_log_stream,
    hub_stock_history_backfill_run_active,
    hub_stock_history_backfill_run_get,
    hub_stock_history_backfill_run_start,
    openalgo_log_stream,
    stock_simulator_log_stream,
)


@trade_router.post("/hub/stock-history/backfill-runs/{run_id}/cancel")
def hub_stock_history_backfill_run_cancel(
    run_id: str, _auth: None = Depends(require_local_or_auth),
) -> dict[str, Any]:
    return _backfill_run_call("cancel_backfill_run", run_id)


def register_trade_and_watch_routes(app) -> None:
    """Mount the trade, trading-connector, and watch routers onto ``app``."""
    from src.api.trading_connector_routes import router as trading_connector_router
    from src.api.watch_routes import watch_router

    app.include_router(trade_router)
    app.include_router(trading_connector_router)
    app.include_router(watch_router)
