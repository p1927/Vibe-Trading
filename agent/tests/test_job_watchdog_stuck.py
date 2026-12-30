"""A thread or loop that stops inside a healthy service is told to the phone, and a hung check holds up no other."""

from __future__ import annotations

import socket
import threading

import pytest

from src.trade import job_watchdog


@pytest.fixture
def events(monkeypatch):
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    seen: list[tuple[str, dict]] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: seen.append((event, attrs.get("detail") or {})),
    )
    monkeypatch.setattr("trade_integrations.observability.issues.resolve_event_issue", lambda *a, **k: False)
    for name in ("_running", "_beats", "_told"):
        monkeypatch.setattr(job_watchdog, name, {})
    return seen


def test_a_hung_check_stops_no_other_and_is_told_to_the_phone(events, monkeypatch) -> None:
    release, others = threading.Event(), []
    checks = (("hung", release.wait), ("other", lambda: others.append(True)))
    try:
        job_watchdog.run_checks(checks, now=0.0, wait_s=0.2)
        job_watchdog.run_checks(checks, now=60.0, wait_s=0.2)
        assert len(others) == 2 and not events
        job_watchdog.run_checks(checks, now=job_watchdog.STUCK_AFTER_S + 1, wait_s=0.2)
        assert [(e, d["job_id"]) for e, d in events] == [("background_work_stuck", "hung")]
    finally:
        release.set()


def test_a_loop_that_stops_turning_is_told_to_the_phone(events) -> None:
    job_watchdog.beat("a loop", now=0.0)
    job_watchdog.check_loops(now=60.0)
    assert not events
    job_watchdog.check_loops(now=job_watchdog.STUCK_AFTER_S + 1)
    assert [(e, d["job_id"]) for e, d in events] == [("background_work_stuck", "a loop")]
    job_watchdog.forget("a loop")  # stopped on purpose
    events.clear()
    job_watchdog.check_loops(now=10 * job_watchdog.STUCK_AFTER_S)
    assert not events


def test_the_boot_loops_beat(events, monkeypatch) -> None:
    import asyncio

    from src.scheduled_research import autonomous_hygiene
    from src.trade import recording_wait_scheduler

    monkeypatch.setattr(autonomous_hygiene, "run_autonomous_hygiene_pass", lambda: None)

    async def nothing(*_a) -> None:
        return None

    monkeypatch.setattr(recording_wait_scheduler, "_recording_wake_poll_tick", nothing)
    monkeypatch.setattr(recording_wait_scheduler, "_maybe_rearm_auto_record", nothing)

    async def run() -> set[str]:
        autonomous_hygiene.start_autonomous_hygiene_loop()
        recording_wait_scheduler.start_recording_wake_poller(object())
        await asyncio.sleep(0.05)
        names = set(job_watchdog._beats)
        await autonomous_hygiene.stop_autonomous_hygiene_loop()
        await recording_wait_scheduler.stop_recording_wake_poller()
        return names

    assert asyncio.run(run()) == {"autonomous agent recovery", "recording wake-up"}
    assert not job_watchdog._beats


def test_a_price_feed_that_stops_answering_while_openalgo_is_up_is_told(events, monkeypatch) -> None:
    listener = socket.create_server(("127.0.0.1", 0))  # "OpenAlgo's web port is up"
    port = listener.getsockname()[1]
    dead = socket.create_server(("127.0.0.1", 0))
    dead_port = dead.getsockname()[1]
    dead.close()
    monkeypatch.setenv("OPENALGO_WS_ENABLED", "1")
    monkeypatch.setenv("OPENALGO_HOST", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("OPENALGO_WS_URL", f"ws://127.0.0.1:{dead_port}")
    monkeypatch.setattr(job_watchdog, "_feed_failures", 0)
    try:
        job_watchdog.check_price_feed()
        assert not events  # one miss: a restart in progress
        job_watchdog.check_price_feed()
        assert [(e, d["job_id"]) for e, d in events] == [("background_work_stuck", "live price feed")]
        events.clear()
        listener.close()  # OpenAlgo itself down: its own probes and alerts cover that
        job_watchdog.check_price_feed()
        job_watchdog.check_price_feed()
        assert not events
    finally:
        listener.close()
