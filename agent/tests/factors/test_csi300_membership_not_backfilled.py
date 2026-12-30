"""A day before the first fetched CSI 300 roster has no known members; a later roster is never applied to it."""

from __future__ import annotations

import sys
import types

import pandas as pd

from src.factors.universes import csi300

DAYS = ["20240102", "20240103", "20240104", "20240105"]


class _Pro:
    def index_weight(self, **_):
        return pd.DataFrame({"trade_date": ["20240104"], "con_code": ["600519.SH"]})

    def daily(self, **_):
        return pd.DataFrame({"trade_date": DAYS, "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0,
                             "vol": 100.0, "amount": 100.0})

    def adj_factor(self, **_):
        return pd.DataFrame({"trade_date": DAYS, "adj_factor": 1.0})


def test_days_before_the_first_roster_are_masked_and_counted(monkeypatch):
    monkeypatch.setitem(sys.modules, "tushare", types.SimpleNamespace(pro_api=lambda token: _Pro()))
    monkeypatch.setattr(csi300, "get_env_config",
                        lambda: types.SimpleNamespace(data=types.SimpleNamespace(tushare_token="t")))

    panel = csi300.load_panel("2024-01-02", "2024-01-05")

    assert panel["close"]["600519.SH"].isna().tolist() == [True, True, False, False]
    assert panel["_meta"]["membership_unknown_days"] == 2 and panel["_meta"]["pit_membership"] is True
