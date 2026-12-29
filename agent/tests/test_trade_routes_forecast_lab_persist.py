"""A GET of the forecast lab never writes the hub artifact; a POST refuses another horizon than the stored one."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from src.api import trade_routes
from src.trade.hub_bridge import ensure_trade_stack_path

ensure_trade_stack_path()
from trade_integrations.context import hub  # noqa: E402
from trade_integrations.dataflows.index_research.prediction_algorithms import api, config, context_builder, pipeline_lab  # noqa: E402


@pytest.fixture
def writes(monkeypatch):
    saved: list = []
    doc = SimpleNamespace(prediction={"horizon": {"days": 14}})
    monkeypatch.setattr(config, "lab_enabled", lambda: True)
    monkeypatch.setattr(context_builder, "context_from_hub", lambda *a, **k: SimpleNamespace())
    monkeypatch.setattr(api, "run_forecast_lab", lambda *a, **k: SimpleNamespace(to_dict=lambda: {}))
    monkeypatch.setattr(hub, "load_index_research_json", lambda *_a, **_k: doc)
    monkeypatch.setattr(pipeline_lab, "persist_forecast_lab_to_hub", lambda *a: saved.append(a) and False)
    return saved


def _call(method: str, horizon_days: int = 14):
    return trade_routes.index_prediction_forecast_lab(SimpleNamespace(method=method), horizon_days=horizon_days, body=None)


def test_get_computes_without_writing(writes):
    assert _call("GET", 7).status == "ok" and writes == []


def test_post_persists_only_at_the_stored_horizon(writes):
    assert _call("POST").status == "ok" and len(writes) == 1
    with pytest.raises(HTTPException) as err:
        _call("POST", 7)
    assert err.value.status_code == 422 and len(writes) == 1
