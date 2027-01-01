"""Audit regressions: the execution-backtest cache is per (track, strategy); the forecast-lab route validates its
input and refuses to persist (or serve) during an armed replay."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from src.api import trade_routes  # noqa: F401  (registers the split route modules in their import order)
from src.api import trade_index_prediction_analysis_routes as analysis
from src.api import trade_index_prediction_lab_routes as lab
from src.trade.hub_bridge import ensure_trade_stack_path

ensure_trade_stack_path()
from trade_integrations.dataflows.index_research.execution_sim import runner  # noqa: E402
from trade_integrations.dataflows.index_research.prediction_algorithms import config  # noqa: E402


def _exec(**kw):
    return analysis.get_index_execution_backtest(_auth=None, **kw)


def test_execution_backtest_cache_is_not_served_for_another_track(tmp_path, monkeypatch):
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    monkeypatch.setattr(config, "exec_sim_enabled", lambda: True)
    monkeypatch.setattr(analysis, "hidden_in_replay", lambda what: None)
    monkeypatch.setattr(runner, "execution_backtest_stale_reason", lambda report, ticker="NIFTY": None)
    calls = []

    def fake_run(*, ticker, track_id, strategy, persist):
        calls.append((track_id, strategy))
        report = {"status": "ok", "track_id": track_id, "strategy": strategy}
        path = runner.execution_backtest_path(ticker, track_id, strategy)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report))
        return report

    monkeypatch.setattr(runner, "run_execution_backtest", fake_run)
    first = _exec(ticker="NIFTY", track="quant_ridge", strategy="futures_trend", refresh=False)
    other = _exec(ticker="NIFTY", track="lightgbm_macro", strategy="mean_reversion", refresh=False)
    assert first.report["track_id"] == "quant_ridge"
    assert other.report["track_id"] == "lightgbm_macro" and other.report["strategy"] == "mean_reversion"
    again = _exec(ticker="NIFTY", track="quant_ridge", strategy="futures_trend", refresh=False)
    assert again.report["track_id"] == "quant_ridge" and len(calls) == 2  # the second quant_ridge read is a cache hit


def test_execution_backtest_rejects_a_track_that_is_not_a_plain_id(monkeypatch):
    monkeypatch.setattr(config, "exec_sim_enabled", lambda: True)
    monkeypatch.setattr(analysis, "hidden_in_replay", lambda what: None)
    with pytest.raises(HTTPException) as err:
        _exec(ticker="NIFTY", track="../../x", strategy="futures_trend", refresh=False)
    assert err.value.status_code == 422


def _lab(method="POST", body=None, **kw):
    return lab.index_prediction_forecast_lab(SimpleNamespace(method=method), body=body, _auth=None, **kw)


@pytest.mark.parametrize("body,query", [({"horizon_days": "abc"}, {}), (None, {"horizon_days": 0}), (None, {"horizon_days": -3}), ({"horizon_days": 0}, {})])
def test_forecast_lab_bad_horizon_is_422(body, query):
    with pytest.raises(HTTPException) as err:
        _lab("GET", body, **query)
    assert err.value.status_code == 422


@pytest.mark.parametrize("persist", ["false", 0, "no"])
def test_forecast_lab_non_boolean_persist_is_422(persist):
    with pytest.raises(HTTPException) as err:
        _lab("POST", {"persist": persist})
    assert err.value.status_code == 422


def test_forecast_lab_post_is_refused_and_get_hidden_during_an_armed_replay(monkeypatch):
    from src.api import helpers

    monkeypatch.setattr(helpers, "armed_replay", lambda: ("2026-11-04", "4 Nov 2026, 11:00 IST"))
    monkeypatch.setattr(lab, "_refuse_other_horizon", lambda *a: pytest.fail("reached persist path"))
    with pytest.raises(HTTPException) as err:
        _lab("POST", None)
    assert err.value.status_code == 409
    out = _lab("GET", None)
    assert out.status == "unavailable" and "replay" in out.message
