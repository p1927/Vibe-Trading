"""A new Run analysis must not be handed the run the user has just cancelled (Prediction tab)."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import api_server
from src.trade import index_prediction_run_jobs as jobs
from trade_integrations.dataflows.index_research import pipeline_cancel as pc


def test_start_refuses_while_the_cancelled_run_is_still_stopping(tmp_path, monkeypatch):
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    monkeypatch.setattr(jobs, "_jobs_root", lambda: tmp_path)
    monkeypatch.setattr(pc, "_jobs_root", lambda: tmp_path)
    monkeypatch.setattr(jobs._STORE, "spawn", lambda *_a, **_k: None)
    client = TestClient(api_server.app, client=("127.0.0.1", 50000))

    first = client.post("/trade/index-prediction/run/start", json={"ticker": "NIFTY"}).json()
    assert client.post(f"/trade/index-prediction/run/{first['job_id']}/cancel").status_code == 200
    again = client.post("/trade/index-prediction/run/start", json={"ticker": "NIFTY"})

    assert again.status_code == 409
    assert "still stopping" in again.json()["detail"]
