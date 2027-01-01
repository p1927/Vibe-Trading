"""Index-prediction run start/status/cancel/stream and the command-center event stream. Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from fastapi import Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from src.api.helpers import redacted_error_detail
from src.api.security import require_event_stream_auth, require_local_or_auth
from trade_integrations.autonomous_agents.replay_clock import live_unless_replay_armed
from trade_integrations.market_registry import market_for_ticker
from typing import Any
from .trade_routes import IndexPredictionRunActiveResponse, IndexPredictionRunJobResponse, IndexPredictionRunJobSnapshot, IndexPredictionRunStartResponse, RunIndexPredictionRequest, _INDEX_PREDICTION_RUN_HEARTBEAT_SECONDS, _INDEX_PREDICTION_RUN_POLL_SECONDS, _attach_latest_forecast_fan, _index_prediction_run_sse_frame, _sse_event_stream, _ticker_key, logger, trade_router


def _index_prediction_run_log_to_events(entry: dict[str, Any]) -> "list[tuple[str, dict[str, Any]]]":
    return [("log", {"entry": entry})]


def _index_prediction_run_terminal(job: dict[str, Any]) -> "tuple[str, dict[str, Any]] | None":
    status = str(job.get("status") or "")
    if status in ("done", "done_with_warnings"):
        artifact = job.get("artifact")
        ticker = str(job.get("ticker") or "")
        if artifact is not None:
            return (
                "done",
                {"ticker": ticker, "artifact": artifact, "warnings": job.get("warnings") or []},
            )
        return ("error", {"message": "job completed without artifact"})
    if status == "error":
        return ("error", {"message": job.get("error") or "unknown error"})
    return None


def _index_prediction_run_heartbeat(job_id: str, status: str) -> str:
    return ": keepalive\n\n"


async def _index_prediction_run_event_stream(job_id: str, request: Request):
    """Replay stored logs then poll job store until done/error."""
    from src.trade.index_prediction_run_jobs import _get_job_record, reconcile_job

    async for chunk in _sse_event_stream(
        job_id=job_id,
        request=request,
        reconcile=reconcile_job,
        get_record=_get_job_record,
        frame=_index_prediction_run_sse_frame,
        log_to_events=_index_prediction_run_log_to_events,
        terminal=_index_prediction_run_terminal,
        heartbeat=_index_prediction_run_heartbeat,
        heartbeat_seconds=_INDEX_PREDICTION_RUN_HEARTBEAT_SECONDS,
        poll_seconds=_INDEX_PREDICTION_RUN_POLL_SECONDS,
    ):
        yield chunk


def _index_prediction_run_stream_response(job_id: str, request: Request) -> StreamingResponse:
    return StreamingResponse(
        _index_prediction_run_event_stream(job_id, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


_COMMAND_CENTER_POSITIONS_POLL_SECONDS = 5.0
_COMMAND_CENTER_PREDICTION_POLL_SECONDS = 20.0
_COMMAND_CENTER_NEWS_POLL_SECONDS = 20.0
_COMMAND_CENTER_HEARTBEAT_SECONDS = 15.0
_COMMAND_CENTER_TICK_SECONDS = 1.0


def _command_center_sse_frame(event: str, data: dict[str, Any]) -> str:
    payload = json.dumps(data, ensure_ascii=False, default=str)
    return f"event: {event}\ndata: {payload}\n\n"


def _command_center_snapshot_hash(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, default=str, sort_keys=True)


#: One rebuild costs ~0.4 CPU-s on NIFTY, so every open page shares it. Kept below the news poll
#: interval, so a single page still gets a fresh rebuild on each of its own polls.
_COMMAND_CENTER_NEWS_TTL_SECONDS = 15.0
_news_cache: dict[str, tuple[float, float, dict[str, Any]]] = {}  # ticker -> (rebuild start, end, report)
_news_locks: dict[str, threading.Lock] = {}


@live_unless_replay_armed()
def _shared_news_report(ticker: str) -> dict[str, Any]:
    """The hub rebuild of `ticker`'s news impact, run once for all streams per TTL (a failure is not kept)."""
    market = market_for_ticker(ticker)  # raises for an unknown ticker before anything is kept for it
    asked = time.monotonic()
    with _news_locks.setdefault(ticker, threading.Lock()):
        cached = _news_cache.get(ticker)
        started = time.monotonic()
        # A rebuild that ended while this caller waited is its answer, even if it took longer than the TTL.
        if cached and (cached[1] >= asked or started - cached[0] < _COMMAND_CENTER_NEWS_TTL_SECONDS):
            return cached[2]
        from trade_integrations.dataflows import news_hub_bridge

        # no doc: a live view reads the hub as of now (or as of the replay instant), not as of the last forecast
        report = news_hub_bridge.resolve_news_impact(
            ticker=ticker,
            doc=None,
            limit=12,
            horizon_days=7,
            force_rebuild=True,
            market=market,
        )
        _news_cache[ticker] = (started, time.monotonic(), report)
        return report


async def _command_center_event_stream(agent_id: str, ticker: str, request: Request):
    """Server-push replacement for Command Center's client-side poll timers +
    manual refresh buttons — per user request (see
    [[2026-08-28-command-center-real-time-push]]). Each of the 3 data legs (positions,
    prediction, news) is polled server-side on its own cadence — matching this module's
    established job-store-poll-as-SSE pattern (see `_index_prediction_run_event_stream`
    above) since none of positions/prediction/news has a real change-notification hook to
    piggyback on (confirmed while scoping: positions is recomputed fresh from the broker per
    call with no cache; the prediction artifact is written by a scheduled pipeline with no
    publish hook; news has no pub/sub either) — but a snapshot is only ever emitted to the
    client when it actually differs from the last one sent, so this isn't just polling
    relabeled as push: an unchanged tick produces no frame, no re-render, no flicker.
    """
    from functools import partial

    from nautilus_openalgo_bridge.live_pop import compute_live_pop_for_agent
    from src.trade.hub_bridge import load_hub_plan_artifact

    @live_unless_replay_armed()
    def load_prediction() -> dict[str, Any]:
        artifact = load_hub_plan_artifact(ticker, "index")
        _attach_latest_forecast_fan(artifact, ticker)
        return {"status": "ok", "ticker": ticker, "artifact": artifact}

    def load_news() -> dict[str, Any]:
        return {"status": "ok", "ticker": ticker, "report": _shared_news_report(ticker)}

    readers = {
        "prediction": (_COMMAND_CENTER_PREDICTION_POLL_SECONDS, load_prediction),
        "news": (_COMMAND_CENTER_NEWS_POLL_SECONDS, load_news),
    }
    if agent_id:
        readers["positions"] = (_COMMAND_CENTER_POSITIONS_POLL_SECONDS, partial(compute_live_pop_for_agent, agent_id))

    next_poll = dict.fromkeys(readers, 0.0)
    snapshots: dict[str, str] = {}
    pending: dict[asyncio.Task, str] = {}
    last_emit = time.monotonic()

    try:
        while not await request.is_disconnected():
            now = time.monotonic()
            active = set(pending.values())
            for leg, (interval, read) in readers.items():
                if leg not in active and now >= next_poll[leg]:
                    next_poll[leg] = now + interval
                    pending[asyncio.create_task(asyncio.to_thread(read))] = leg

            if now - last_emit >= _COMMAND_CENTER_HEARTBEAT_SECONDS:
                last_emit = now
                yield _command_center_sse_frame("heartbeat", {})

            if not pending:
                await asyncio.sleep(_COMMAND_CENTER_TICK_SECONDS)
                continue

            # A slow leg must not stop the other legs or the connection heartbeat.
            done, _ = await asyncio.wait(pending, timeout=_COMMAND_CENTER_TICK_SECONDS,
                                         return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                leg = pending.pop(task)
                try:
                    payload = task.result()
                    if leg == "news":
                        # The page does not show the rebuild timestamp.
                        snapshot_data = {key: value for key, value in payload["report"].items() if key != "as_of"}
                    else:
                        snapshot_data = payload
                    snapshot = _command_center_snapshot_hash(snapshot_data)
                except Exception as exc:  # noqa: BLE001 — one leg's failure must not kill the stream
                    logger.warning("command-center stream: %s poll failed", leg, exc_info=exc)
                    snapshots.pop(leg, None)  # a good poll must re-send to clear the leg error
                    last_emit = time.monotonic()
                    yield _command_center_sse_frame(f"{leg}_error", {"message": redacted_error_detail(exc)})
                    continue

                if snapshot != snapshots.get(leg):
                    snapshots[leg] = snapshot
                    last_emit = time.monotonic()
                    yield _command_center_sse_frame(leg, payload)
    finally:
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


@trade_router.get("/command-center/stream", dependencies=[Depends(require_event_stream_auth)])
async def command_center_stream(
    request: Request,
    agent_id: str = "",
    ticker: str = "NIFTY",
) -> StreamingResponse:
    """SSE: push positions/prediction/news updates to the Command Center dashboard as they
    change, so the page never needs a manual refresh button or client-side poll timer."""
    key = _ticker_key(ticker)
    return StreamingResponse(
        _command_center_event_stream(agent_id.strip(), key, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


def _kick_index_prediction_run(body: RunIndexPredictionRequest) -> tuple[str, str, bool]:
    from src.trade.index_prediction_run_jobs import _STORE, spawn_worker, start_job

    key = _ticker_key(body.ticker)
    job_id, reused = start_job(
        ticker=key,
        horizon_days=body.horizon_days,
        refresh_constituents=body.refresh_constituents,
        run_forecast_lab=body.run_forecast_lab,
    )
    if reused:
        from trade_integrations.dataflows.index_research.pipeline_cancel import cancel_requested

        if cancel_requested(job_id):  # handing back the cancelled run would swallow this new request
            raise HTTPException(
                status_code=409,
                detail="The cancelled run is still stopping. Press Run analysis again in a moment.",
            )
    _STORE.ensure_worker(job_id, reused, spawn_worker)
    from src.trade.index_prediction_run_jobs import get_job

    snap = get_job(job_id) or {}
    return job_id, str(snap.get("status") or "queued"), reused


@trade_router.post(
    "/index-prediction/run/start",
    response_model=IndexPredictionRunStartResponse,
    status_code=202,
)
def start_index_prediction_run(
    body: RunIndexPredictionRequest,
    _auth: None = Depends(require_local_or_auth),
) -> IndexPredictionRunStartResponse:
    """Queue index research pipeline and return a trackable job_id."""
    job_id, job_status, reused = _kick_index_prediction_run(body)
    return IndexPredictionRunStartResponse(
        job_id=job_id,
        job_status=job_status,
        reused=reused,
    )


@trade_router.get("/index-prediction/run/active", response_model=IndexPredictionRunActiveResponse)
def get_active_index_prediction_run(
    ticker: str = "NIFTY",
    _auth: None = Depends(require_local_or_auth),
) -> IndexPredictionRunActiveResponse:
    from src.trade.index_prediction_run_jobs import get_active_job

    snap = get_active_job(ticker)
    if snap is None:
        return IndexPredictionRunActiveResponse(job=None)
    return IndexPredictionRunActiveResponse(job=IndexPredictionRunJobSnapshot(**snap))


@trade_router.get("/index-prediction/run/{job_id}", response_model=IndexPredictionRunJobResponse)
def get_index_prediction_run_job(
    job_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> IndexPredictionRunJobResponse:
    from src.trade.index_prediction_run_jobs import get_job, job_id_valid

    if not job_id_valid(job_id):
        raise HTTPException(status_code=400, detail="invalid job_id")
    snap = get_job(job_id)
    if snap is None:
        raise HTTPException(status_code=404, detail=f"job {job_id} not found")
    return IndexPredictionRunJobResponse(job=IndexPredictionRunJobSnapshot(**snap))


@trade_router.post("/index-prediction/run/{job_id}/cancel")
def cancel_index_prediction_run(
    job_id: str,
    _auth: None = Depends(require_local_or_auth),
) -> dict[str, str]:
    """Request cooperative cancel for an in-flight manual run."""
    from trade_integrations.dataflows.index_research.pipeline_cancel import request_pipeline_cancel
    from src.trade.index_prediction_run_jobs import _ACTIVE_STATUSES, _get_job_record, _now_iso, append_log, job_id_valid

    if not job_id_valid(job_id):
        raise HTTPException(status_code=400, detail="invalid job_id")
    job = _get_job_record(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"job {job_id} not found")
    status = str(job.get("status") or "")
    if status not in _ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail=f"job is not active (status={status})")
    request_pipeline_cancel(f"user_cancel:{job_id}", job_id=job_id)
    append_log(
        job_id,
        {
            "stage": "cancel",
            "message": "Cancel requested — stopping pipeline…",
            "level": "warn",
            "at": _now_iso(),
        },
    )
    return {"status": "ok", "message": "cancel requested"}


@trade_router.get("/index-prediction/run/{job_id}/stream")
async def stream_index_prediction_run_job(
    job_id: str,
    request: Request,
    _auth: None = Depends(require_local_or_auth),
) -> StreamingResponse:
    """SSE: replay pipeline logs and stream until the run terminates."""
    from src.trade.index_prediction_run_jobs import _get_job_record, job_id_valid

    if not job_id_valid(job_id):
        raise HTTPException(status_code=400, detail="invalid job_id")
    if await asyncio.to_thread(_get_job_record, job_id) is None:
        raise HTTPException(status_code=404, detail=f"job {job_id} not found")
    return _index_prediction_run_stream_response(job_id, request)
