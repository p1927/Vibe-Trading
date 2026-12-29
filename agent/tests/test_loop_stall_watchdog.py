"""Tests for the event-loop stall watchdog (src/api/loop_stall_watchdog.py)."""

from __future__ import annotations

import asyncio
import logging
import time

from src.api import loop_stall_watchdog as wd


def _block_the_loop_synchronously(seconds: float) -> None:
    time.sleep(seconds)  # the sync call a real stall would be stuck in


def test_stall_is_logged_with_the_blocking_frame_then_recovery(caplog, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("VIBE_TRADING_HOME", str(tmp_path))
    caplog.set_level(logging.WARNING, logger=wd.__name__)
    before = wd.loop_stall_stats()["stall_count"]

    async def _scenario() -> None:
        wd.start_loop_stall_watchdog(probe_interval_s=0.05, stall_threshold_s=0.2)
        try:
            await asyncio.sleep(0.15)  # healthy period: no report
            _block_the_loop_synchronously(0.8)
            await asyncio.sleep(0.3)  # let the watchdog see the recovery
        finally:
            wd.stop_loop_stall_watchdog()

    asyncio.run(_scenario())

    messages = [r.getMessage() for r in caplog.records if r.name == wd.__name__]
    stalled = [m for m in messages if m.startswith("event loop stalled")]
    recovered = [m for m in messages if m.startswith("event loop recovered")]
    assert len(stalled) == 1, messages
    assert "_block_the_loop_synchronously" in stalled[0]
    assert len(recovered) == 1, messages
    stats = wd.loop_stall_stats()
    assert stats["stall_count"] == before + 1
    assert stats["max_stall_seconds"] >= 0.5

    import json

    status = json.loads((tmp_path / wd.STATUS_FILE).read_text())
    assert status["stalled_since"] is None and status["stall_count"] == before + 1  # recovery published


def test_healthy_loop_logs_nothing(caplog) -> None:
    caplog.set_level(logging.WARNING, logger=wd.__name__)

    async def _scenario() -> None:
        # Threshold well above any scheduling hiccup: under `-n 6` on a shared box a healthy
        # loop's probe reply was late by more than 0.2 s. A healthy loop never nears 2 s.
        wd.start_loop_stall_watchdog(probe_interval_s=0.02, stall_threshold_s=2.0)
        try:
            for _ in range(20):
                await asyncio.sleep(0.02)
        finally:
            wd.stop_loop_stall_watchdog()

    asyncio.run(_scenario())
    assert not [r for r in caplog.records if r.name == wd.__name__]


def test_start_is_idempotent() -> None:
    async def _scenario() -> None:
        wd.start_loop_stall_watchdog(probe_interval_s=0.05, stall_threshold_s=1.0)
        first = wd._thread
        wd.start_loop_stall_watchdog(probe_interval_s=0.05, stall_threshold_s=1.0)
        assert wd._thread is first
        wd.stop_loop_stall_watchdog()
        assert wd._thread is None

    asyncio.run(_scenario())


def test_stall_is_published_while_it_lasts(tmp_path, monkeypatch) -> None:
    import json
    import threading

    monkeypatch.setenv("VIBE_TRADING_HOME", str(tmp_path))
    seen: list[dict] = []

    async def _scenario() -> None:
        wd.start_loop_stall_watchdog(probe_interval_s=0.05, stall_threshold_s=0.2)
        try:
            await asyncio.sleep(0.1)

            def _peek() -> None:  # from another thread, while the loop is blocked
                time.sleep(0.6)
                seen.append(json.loads((tmp_path / wd.STATUS_FILE).read_text()))

            t = threading.Thread(target=_peek)
            t.start()
            _block_the_loop_synchronously(1.0)
            t.join()
        finally:
            wd.stop_loop_stall_watchdog()

    asyncio.run(_scenario())
    assert seen[0]["stalled_since"] is not None and time.time() - seen[0]["updated_at"] < 5


def test_a_long_stall_raises_one_alert_while_it_lasts(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("VIBE_TRADING_HOME", str(tmp_path))
    raised: list[tuple[float, str]] = []
    monkeypatch.setattr(wd, "_alert", lambda stalled_for, stack: raised.append((stalled_for, stack)))

    async def _scenario() -> None:
        wd.start_loop_stall_watchdog(probe_interval_s=0.05, stall_threshold_s=0.2, alert_after_s=0.5)
        try:
            await asyncio.sleep(0.1)
            _block_the_loop_synchronously(1.2)
            assert len(raised) == 1  # raised during the stall, not after recovery
            await asyncio.sleep(0.2)
        finally:
            wd.stop_loop_stall_watchdog()

    asyncio.run(_scenario())
    assert len(raised) == 1 and raised[0][0] >= 0.5 and "_block_the_loop_synchronously" in raised[0][1]
