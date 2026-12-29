"""Tests for the GIL switch-interval tuning applied at scheduler startup."""

from __future__ import annotations

import asyncio
import statistics
import sys
import threading
import time

from src.scheduled_research.gil_tuning import (
    _TUNED_SWITCH_INTERVAL_SECONDS,
    tune_gil_switch_interval_for_scheduler,
)


def test_tune_sets_the_documented_interval() -> None:
    original = sys.getswitchinterval()
    try:
        sys.setswitchinterval(0.005)  # CPython's own default, for a clean baseline
        tune_gil_switch_interval_for_scheduler()
        assert sys.getswitchinterval() == _TUNED_SWITCH_INTERVAL_SECONDS
        assert _TUNED_SWITCH_INTERVAL_SECONDS < 0.005  # a tuning to the default would be none
    finally:
        sys.setswitchinterval(original)


def test_tune_is_idempotent() -> None:
    original = sys.getswitchinterval()
    try:
        tune_gil_switch_interval_for_scheduler()
        tune_gil_switch_interval_for_scheduler()
        assert sys.getswitchinterval() == _TUNED_SWITCH_INTERVAL_SECONDS
    finally:
        sys.setswitchinterval(original)


def _busy_cpu_loop(stop: threading.Event) -> None:
    """A tight, GIL-holding, pure-Python CPU loop — no numpy/C-extension
    calls that would release the GIL on their own, so this isolates the
    switch-interval's own effect rather than depending on shap/numpy being
    installed."""
    x = 0
    while not stop.is_set():
        for _ in range(10_000):
            x = (x * 1103515245 + 12345) % (2**31)


def _median_loop_wakeup_delay_s() -> float:
    """How late a sleeping asyncio loop gets back to work, next to a thread that
    holds the GIL until forced to drop it: about one switch interval."""
    stop = threading.Event()
    worker = threading.Thread(target=_busy_cpu_loop, args=(stop,), daemon=True)
    worker.start()

    async def _delays() -> list[float]:
        delays = []
        for _ in range(21):
            start = time.monotonic()
            await asyncio.sleep(0.005)  # long enough for the worker to take the GIL
            delays.append(time.monotonic() - start - 0.005)
        return delays

    try:
        return statistics.median(asyncio.run(_delays()))
    finally:
        stop.set()
        worker.join(timeout=2.0)


def test_tuning_lets_the_event_loop_back_in_sooner_alongside_a_busy_thread() -> None:
    """Behaviour, not just the value: the delay follows the switch interval. The
    baseline is ten times CPython's default so that load noise (a few ms) cannot
    blur the two readings; a median, so a single OS stall cannot either."""
    original = sys.getswitchinterval()
    try:
        sys.setswitchinterval(0.05)
        untuned = _median_loop_wakeup_delay_s()
        tune_gil_switch_interval_for_scheduler()
        tuned = _median_loop_wakeup_delay_s()
    finally:
        sys.setswitchinterval(original)

    assert untuned > 0.025, f"the measurement does not see the switch interval: {untuned:.4f}s"
    assert tuned < 0.02, f"the event loop still waits {tuned:.4f}s for the GIL"
