"""Swing-based skill engines must not trade on pivots before they are confirmed.

A centred rolling extreme at bar ``t`` needs the next ``swing_window`` bars to
exist, so a signal stamped on the pivot bar itself reads the future. Signals
must land on the confirmation bar, and truncating the history after bar ``t``
must not change any signal on or before ``t``.
"""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

SKILLS_ROOT = Path(__file__).resolve().parents[1] / "src" / "skills"


def _load(skill: str):
    path = SKILLS_ROOT / skill / "example_signal_engine.py"
    spec = importlib.util.spec_from_file_location(f"_causality_{skill.replace('-', '_')}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _frame(seed: int, bars: int = 320) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 + np.cumsum(rng.normal(0, 1.5, bars))
    index = pd.date_range("2024-01-01", periods=bars, freq="D")
    return pd.DataFrame(
        {
            "open": close,
            "high": close + rng.uniform(0.2, 1.0, bars),
            "low": close - rng.uniform(0.2, 1.0, bars),
            "close": close,
            "volume": 1.0,
        },
        index=index,
    )


def _engines():
    elliott = _load("elliott-wave").SignalEngine(swing_window=3, fib_tolerance=0.6, min_wave_bars=1)
    harmonic = _load("harmonic").SignalEngine(swing_window=3, tol=0.3)
    harmonic.use_pyharmonics = False
    return {"elliott-wave": elliott, "harmonic": harmonic}


@pytest.mark.parametrize("skill", ["elliott-wave", "harmonic"])
def test_truncating_history_never_changes_earlier_signals(skill):
    engine = _engines()[skill]
    emitted = 0
    for seed in range(6):
        frame = _frame(seed)
        full = engine.generate({"X": frame})["X"]
        emitted += int((full != 0).sum())
        for cut in range(40, len(frame), 17):
            head = engine.generate({"X": frame.iloc[: cut + 1]})["X"]
            pd.testing.assert_series_equal(head, full.iloc[: cut + 1])
    assert emitted > 0


def test_harmonic_signal_bar_is_the_pivot_confirmation_bar():
    module = _load("harmonic")
    found = 0
    for seed in range(6):
        frame = _frame(seed)
        for pattern in module._detect_patterns_fallback(frame, swing_window=3, tol=0.3):
            pivot = frame.index.get_loc(pattern["d"][0])
            assert frame.index.get_loc(pattern["d_index"]) == pivot + 3
            found += 1
    assert found > 0



def _fake_smc():
    """The library's shape, and its habit: every column of a row is read from bars after it."""

    class smc:
        @staticmethod
        def swing_highs_lows(ohlc, swing_length):
            return None

        @staticmethod
        def bos_choch(ohlc, swing_highs_lows, close_break):
            close = ohlc["close"].to_numpy()
            out = pd.DataFrame({"BOS": np.nan, "CHOCH": np.nan, "BrokenIndex": np.nan}, index=range(len(close)))
            for i in range(len(close) - 3):  # a structure at i, broken (and so knowable) at i + 3
                out.loc[i, ["BOS", "BrokenIndex"]] = [1.0 if close[i + 3] > close[i] else -1.0, i + 3]
            return out

        @staticmethod
        def fvg(ohlc):
            return pd.DataFrame({"FVG": np.nan}, index=range(len(ohlc)))

    return types.SimpleNamespace(smc=smc)


def test_smc_signal_lands_on_the_bar_that_broke_the_structure(monkeypatch):
    monkeypatch.setitem(sys.modules, "smartmoneyconcepts", _fake_smc())
    engine = _load("smc").SignalEngine(swing_length=3)
    frame = _frame(1, bars=60)
    full = engine.generate({"X": frame})["X"]
    assert (full != 0).sum() > 0
    for cut in range(10, len(frame), 7):
        pd.testing.assert_series_equal(engine.generate({"X": frame.iloc[: cut + 1]})["X"], full.iloc[: cut + 1])
    close = frame["close"]
    assert full.iloc[20] == (1 if close.iloc[20] > close.iloc[17] else -1)


def test_cross_market_weights_use_only_the_volatility_known_that_day():
    engine = _load("cross-market-strategy").SignalEngine()
    data = {"600000.SH": _frame(1), "BTC-USDT": _frame(2)}
    for frame in data.values():
        frame.iloc[200:, frame.columns.get_loc("close")] *= np.linspace(1, 3, len(frame) - 200) ** 2
    full = engine.generate(data)
    head = engine.generate({code: frame.iloc[:151] for code, frame in data.items()})
    for code in data:
        pd.testing.assert_series_equal(head[code], full[code].iloc[:151])
