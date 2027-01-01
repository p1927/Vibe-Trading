"""Tests for the Command Center SSE stream (`GET /trade/command-center/stream`) —
per-leg (positions/prediction/news) server-push replacing the dashboard's old
client-side poll timers + manual refresh buttons. See
.claude/backlog/items/2026-08-28-command-center-real-time-push.md.

Drives `_command_center_event_stream` directly (an async generator) rather than
through `TestClient`/`StreamingResponse`, which is simpler and avoids streaming-
transport edge cases unrelated to this generator's own diff/poll logic.
"""

from __future__ import annotations

import asyncio

import pytest
from trade_integrations.market_registry import UnknownMarketError

from src.api import trade_routes  # noqa: F401  -- first: it imports the stream routes back (cycle)
from src.api import trade_run_stream_routes as routes


class _FakeRequest:
    """`is_disconnected()` returns False for `alive_ticks` calls, then True."""

    def __init__(self, alive_ticks: int) -> None:
        self._remaining = alive_ticks

    async def is_disconnected(self) -> bool:
        if self._remaining <= 0:
            return True
        self._remaining -= 1
        return False


def _drive(agent_id: str, ticker: str, alive_ticks: int) -> list[tuple[str, str]]:
    """Run the generator for `alive_ticks` live loop passes, return [(event, raw_data), ...]."""

    async def _run() -> list[tuple[str, str]]:
        frames: list[tuple[str, str]] = []
        request = _FakeRequest(alive_ticks)
        async for frame in routes._command_center_event_stream(agent_id, ticker, request):
            if frame.startswith("event: heartbeat"):
                frames.append(("keepalive", ""))
                continue
            event_line, data_line = frame.split("\n", 1)
            event = event_line.removeprefix("event: ")
            data = data_line.removeprefix("data: ").rstrip("\n")
            frames.append((event, data))
        return frames

    return asyncio.run(_run())


@pytest.fixture(autouse=True)
def _no_shared_news_report() -> None:
    routes._news_cache.clear()


_real_wait = asyncio.wait


@pytest.fixture(autouse=True)
def _deterministic_poll_ticks(monkeypatch: pytest.MonkeyPatch) -> None:
    async def finish_tick(tasks, **kwargs):
        return await _real_wait(tasks)

    monkeypatch.setattr(routes.asyncio, "wait", finish_tick)


def test_slow_news_keeps_the_heartbeat_and_other_legs_running(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(routes.asyncio, "wait", _real_wait)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_TICK_SECONDS", 0.01)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_HEARTBEAT_SECONDS", 0.02)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_POSITIONS_POLL_SECONDS", 0.10)
    monkeypatch.setattr(routes, "_attach_latest_forecast_fan", lambda *_: None)
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda *_: {"spot": 24000.0})
    calls = []

    def positions(agent_id):
        calls.append(agent_id)
        return {"count": len(calls)}

    monkeypatch.setattr("nautilus_openalgo_bridge.live_pop.compute_live_pop_for_agent", positions)
    monkeypatch.setattr(routes, "_shared_news_report", lambda _: {"items": []})
    real_to_thread = asyncio.to_thread

    async def exercise():
        allow_news = asyncio.Event()

        async def delay_news(read):
            if getattr(read, "__name__", "") == "load_news":
                await allow_news.wait()
            return await real_to_thread(read)

        monkeypatch.setattr(routes.asyncio, "to_thread", delay_news)
        events = []
        async for frame in routes._command_center_event_stream("aa_one", "NIFTY", _FakeRequest(100)):
            event = frame.splitlines()[0]
            assert event != "event: news_error"
            events.append(event)
            if events.count("event: positions") == 2 and "event: heartbeat" in events:
                allow_news.set()
            if event == "event: news":
                return events
        pytest.fail("The stream never delivered the released news")

    events = asyncio.run(exercise())
    assert "event: prediction" in events
    assert events.count("event: positions") >= 2
    assert "event: heartbeat" in events


def test_first_tick_emits_all_three_legs_when_agent_id_given(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "nautilus_openalgo_bridge.live_pop.compute_live_pop_for_agent",
        lambda agent_id: {"agent_id": agent_id, "groups": [], "skipped": []},
    )
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact",
        lambda **kwargs: {"items": []},
    )

    frames = _drive("aa_one", "NIFTY", alive_ticks=1)
    events = [e for e, _ in frames]

    assert "positions" in events
    assert "prediction" in events
    assert "news" in events


@pytest.mark.parametrize(("reason", "spot"), [("market_closed_fallback", 25309.90), ("explicit", 24900.0)])
def test_prediction_leg_only_uses_historical_clock_for_explicit_replay(monkeypatch, reason, spot):
    import json

    from trade_integrations.autonomous_agents.replay_clock import in_live_agent_scope

    monkeypatch.setattr("trade_integrations.stock_simulator.integration.simulator_status", lambda: {"reason": reason})
    monkeypatch.setattr(
        "src.trade.hub_bridge.load_hub_plan_artifact",
        lambda ticker, kind: {"spot": 25309.90 if in_live_agent_scope() else 24900.0},
    )
    monkeypatch.setattr(routes, "_attach_latest_forecast_fan", lambda *_: None)
    monkeypatch.setattr(routes, "_shared_news_report", lambda ticker: {"items": []})

    frames = dict(_drive("", "NIFTY", alive_ticks=1))

    assert json.loads(frames["prediction"])["artifact"]["spot"] == spot


@pytest.mark.parametrize(("reason", "live"), [("market_closed_fallback", True), ("explicit", False)])
def test_news_leg_uses_the_same_clock_as_market_news(monkeypatch, reason, live):
    from trade_integrations.autonomous_agents.replay_clock import in_live_agent_scope

    monkeypatch.setattr("trade_integrations.stock_simulator.integration.simulator_status", lambda: {"reason": reason})
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact",
        lambda **kwargs: {"live": in_live_agent_scope()},
    )

    assert routes._shared_news_report("NIFTY")["live"] is live


def test_news_leg_rebuilds_from_hub_instead_of_serving_a_cached_snapshot(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    calls: list[dict] = []

    def _resolve_news_impact(**kwargs):
        calls.append(kwargs)
        return {"items": []}

    monkeypatch.setattr("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _resolve_news_impact)
    _drive("", "NIFTY", alive_ticks=1)

    assert calls == [
        {"ticker": "NIFTY", "doc": None, "limit": 12, "horizon_days": 7, "force_rebuild": True, "market": "IN"}
    ]


def test_no_agent_id_skips_positions_leg_but_still_emits_prediction_and_news(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact",
        lambda **kwargs: {"items": []},
    )

    frames = _drive("", "NIFTY", alive_ticks=1)
    events = [e for e, _ in frames]

    assert "positions" not in events
    assert "prediction" in events
    assert "news" in events


def test_unchanged_snapshot_across_polls_is_not_re_emitted(monkeypatch: pytest.MonkeyPatch) -> None:
    """Real-time push means "notify on change", not "blast every tick" — an identical
    snapshot on a later poll must not produce a second frame. Forces re-polls within one
    test run by zeroing every leg's poll interval."""
    calls = {"positions": 0}

    def _positions(agent_id: str) -> dict:
        calls["positions"] += 1
        return {"agent_id": agent_id, "groups": [], "skipped": []}

    monkeypatch.setattr("nautilus_openalgo_bridge.live_pop.compute_live_pop_for_agent", _positions)
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact",
        lambda **kwargs: {"items": []},
    )

    # Zero poll intervals force a re-poll every tick. Do NOT fake `time.monotonic` for this: asyncio's
    # own loop clock is `time.monotonic`, so a jumping fake made `asyncio.run`'s 300s default-executor
    # shutdown timeout elapse instantly (the "executor did not finish joining" warning).
    for leg in ("POSITIONS", "PREDICTION", "NEWS"):
        monkeypatch.setattr(routes, f"_COMMAND_CENTER_{leg}_POLL_SECONDS", 0.0)

    frames = _drive("aa_one", "NIFTY", alive_ticks=3)
    positions_events = [d for e, d in frames if e == "positions"]

    assert calls["positions"] == 3  # polled every tick...
    assert len(positions_events) == 1  # ...but only emitted once, since the snapshot never changed


def test_blocking_legs_do_not_stall_the_event_loop(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every leg is synchronous I/O (a broker call, a plan-artifact read, a full news_events
    parquet read per story). Run on the loop thread, they froze the whole API: on release
    2026-09-11 the loop-stall watchdog logged 10 stalls of 10-13s, every one inside this
    generator's news leg (`resolve_news_impact` -> `news_events_store._load_events_frame`), and
    `/health` timed out meanwhile. See
    .claude/backlog/items/2026-09-07-vibe-api-thread-pool-starvation-during-agent-turn.md.

    Each leg here blocks its thread for 0.3s. A probe coroutine on the same loop must keep
    ticking while they run; if any leg ran on the loop thread, the probe would see a gap of at
    least that long."""
    import threading
    import time

    loop_thread: list[int] = []
    leg_threads: list[int] = []

    def _blocking(result):
        def _leg(*_a, **_kw):
            leg_threads.append(threading.get_ident())
            time.sleep(0.3)
            return result

        return _leg

    monkeypatch.setattr(
        "nautilus_openalgo_bridge.live_pop.compute_live_pop_for_agent",
        _blocking({"groups": [], "skipped": []}),
    )
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", _blocking({"spot": 24000.0}))
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _blocking({"items": []}),
    )

    async def _run() -> tuple[float, list[str]]:
        loop_thread.append(threading.get_ident())
        done = asyncio.Event()
        max_gap = 0.0

        async def _probe() -> None:
            nonlocal max_gap
            last = time.monotonic()
            while not done.is_set():
                await asyncio.sleep(0.01)
                now = time.monotonic()
                max_gap = max(max_gap, now - last)
                last = now

        probe = asyncio.create_task(_probe())
        events: list[str] = []
        async for frame in routes._command_center_event_stream("aa_one", "NIFTY", _FakeRequest(1)):
            events.append(frame.split("\n", 1)[0])
        done.set()
        await probe
        return max_gap, events

    max_gap, events = asyncio.run(_run())

    assert {"event: positions", "event: prediction", "event: news"} <= set(events)
    assert len(leg_threads) == 3
    assert loop_thread[0] not in leg_threads  # every leg ran off the loop thread
    assert max_gap < 0.2, f"event loop stalled for {max_gap:.2f}s while a leg ran"


def test_a_recovered_leg_is_re_sent_even_when_its_data_did_not_change(monkeypatch: pytest.MonkeyPatch) -> None:
    """The page clears a leg's error only on that leg's next data frame."""
    calls = {"positions": 0}

    def _positions(agent_id: str) -> dict:
        calls["positions"] += 1
        if calls["positions"] == 2:
            raise RuntimeError("broker down")
        return {"agent_id": agent_id, "groups": [], "skipped": []}

    monkeypatch.setattr("nautilus_openalgo_bridge.live_pop.compute_live_pop_for_agent", _positions)
    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(
        "trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", lambda **kwargs: {"items": []}
    )
    monkeypatch.setattr(routes, "_COMMAND_CENTER_POSITIONS_POLL_SECONDS", 0.0)

    events = [e for e, _ in _drive("aa_one", "NIFTY", alive_ticks=3) if e.startswith("positions")]

    assert events == ["positions", "positions_error", "positions"]


def test_concurrent_streams_share_one_news_rebuild_per_ticker(monkeypatch: pytest.MonkeyPatch) -> None:
    import time
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    calls: list[str] = []

    def _rebuild(**kwargs):
        calls.append(kwargs["ticker"])
        time.sleep(0.05)
        return {"n": len(calls)}

    monkeypatch.setattr("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _rebuild)
    with ThreadPoolExecutor(4) as pool:
        reports = list(pool.map(routes._shared_news_report, ["NIFTY"] * 4))
    assert calls == ["NIFTY"] and reports == [{"n": 1}] * 4

    routes._shared_news_report("BANKNIFTY")
    assert calls == ["NIFTY", "BANKNIFTY"]  # per ticker

    monkeypatch.setattr(routes, "_COMMAND_CENTER_NEWS_TTL_SECONDS", 0.0)  # expired
    assert routes._shared_news_report("NIFTY") == {"n": 3}


def test_a_failed_news_rebuild_is_not_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    outcomes = [RuntimeError("hub unreadable"), {"items": []}]

    def _rebuild(**_kwargs):
        outcome = outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _rebuild)
    with pytest.raises(RuntimeError):
        routes._shared_news_report("NIFTY")
    assert routes._shared_news_report("NIFTY") == {"items": []}


def test_a_rebuild_longer_than_the_ttl_still_answers_everyone_waiting(monkeypatch: pytest.MonkeyPatch) -> None:
    import time
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_NEWS_TTL_SECONDS", 0.05)
    calls: list[str] = []

    def _rebuild(**kwargs):
        calls.append(kwargs["ticker"])
        time.sleep(0.3)
        return {"items": []}

    monkeypatch.setattr("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _rebuild)
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(routes._shared_news_report, ["NIFTY"] * 4))
    assert calls == ["NIFTY"]


def test_an_unknown_ticker_keeps_nothing() -> None:
    with pytest.raises(UnknownMarketError):
        routes._shared_news_report("NOSUCHTICKER")
    assert "NOSUCHTICKER" not in routes._news_locks


def test_news_is_not_re_sent_when_only_the_rebuild_stamp_changed(monkeypatch: pytest.MonkeyPatch) -> None:
    built: list[int] = []

    def _rebuild(**kwargs):
        built.append(1)
        return {"as_of": str(len(built)), "items": ["a"] if len(built) < 3 else ["b", "a"]}

    monkeypatch.setattr("src.trade.hub_bridge.load_hub_plan_artifact", lambda ticker, kind: {"spot": 24000.0})
    monkeypatch.setattr("trade_integrations.context.hub.load_index_research_json", lambda ticker: None)
    monkeypatch.setattr("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", _rebuild)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_NEWS_POLL_SECONDS", 0.0)
    monkeypatch.setattr(routes, "_COMMAND_CENTER_NEWS_TTL_SECONDS", 0.0)

    frames = [data for event, data in _drive("", "NIFTY", alive_ticks=3) if event == "news"]

    assert len(built) == 3 and len(frames) == 2
