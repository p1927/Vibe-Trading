"""Cross-market strategy example: vol-adjusted dual-MA with per-market parameters.

Supports any combination of A-shares, crypto, US/HK/Canada equity, forex, and futures.
The CompositeEngine handles calendar alignment, market rules, and shared capital.
"""

import re

import numpy as np
import pandas as pd


# Per-market indicator parameters
MARKET_PARAMS = {
    "a_share":    {"ma_fast": 5,  "ma_slow": 20, "vol_lookback": 20},
    "crypto":     {"ma_fast": 7,  "ma_slow": 25, "vol_lookback": 14},
    "us_equity":  {"ma_fast": 10, "ma_slow": 50, "vol_lookback": 20},
    "hk_equity":  {"ma_fast": 10, "ma_slow": 50, "vol_lookback": 20},
    "ca_equity":  {"ma_fast": 10, "ma_slow": 50, "vol_lookback": 20},
    "forex":      {"ma_fast": 10, "ma_slow": 30, "vol_lookback": 20},
    "futures":    {"ma_fast": 5,  "ma_slow": 20, "vol_lookback": 20},
}

_MARKET_PATTERNS = [
    (re.compile(r"^\d{6}\.(SZ|SH|BJ)$", re.I), "a_share"),
    (re.compile(r"^[A-Z]+\.US$", re.I), "us_equity"),
    (re.compile(r"^\d{3,5}\.HK$", re.I), "hk_equity"),
    (re.compile(r"^[A-Z0-9&.\-]+\.(TO|V)$", re.I), "ca_equity"),
    (re.compile(r"^[A-Z]+-USDT$", re.I), "crypto"),
    (re.compile(r"^[A-Z]+/USDT$", re.I), "crypto"),
    (re.compile(r"^[A-Z]{3}/[A-Z]{3}$"), "forex"),
    (re.compile(r"^[A-Z]{6}\.FX$"), "forex"),
]


class SignalEngine:
    def generate(self, data_map: dict) -> dict:
        # Step 1: raw signals per market
        raw_signals = {}
        for code, df in data_map.items():
            market = self._detect_market(code)
            params = MARKET_PARAMS.get(market, MARKET_PARAMS["a_share"])
            raw_signals[code] = self._market_signal(df, params)

        # Step 2: volatility-adjusted weights
        return self._vol_adjust(raw_signals, data_map)

    def _detect_market(self, code: str) -> str:
        for pattern, market in _MARKET_PATTERNS:
            if pattern.match(code):
                return market
        return "a_share"

    def _market_signal(self, df: pd.DataFrame, params: dict) -> pd.Series:
        close = df["close"]
        ma_fast = close.rolling(params["ma_fast"]).mean()
        ma_slow = close.rolling(params["ma_slow"]).mean()

        sig = pd.Series(0.0, index=df.index)
        sig[ma_fast > ma_slow] = 1.0
        sig[ma_fast < ma_slow] = -1.0
        return sig

    def _vol_adjust(self, signals: dict, data_map: dict) -> dict:
        # Each date is weighted by the volatility known on it; the last bar's alone would size every earlier
        # date with later data.
        vols = {}
        for code, df in data_map.items():
            ret = df["close"].pct_change(fill_method=None).dropna()
            # the last 20 returns (all of them while there are fewer)
            vols[code] = ret.rolling(20, min_periods=2).std()

        inv_vols = 1.0 / (pd.DataFrame(vols).sort_index().ffill() + 1e-10)
        share = inv_vols.div(inv_vols.sum(axis=1), axis=0).mul(inv_vols.count(axis=1), axis=0)

        return {
            code: (sig * share[code].reindex(sig.index, method="ffill").fillna(0.0)).clip(-1.0, 1.0)
            for code, sig in signals.items()
        }
