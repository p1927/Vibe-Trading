"""An armed replay: stored reports built from later data are hidden and live-only actions are refused."""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi.testclient import TestClient

import api_server
from trade_integrations.autonomous_agents import replay_clock


def test_later_reports_are_hidden_and_live_actions_refused(monkeypatch):
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    at = datetime(2026, 11, 4, 5, 30, tzinfo=timezone.utc)
    monkeypatch.setattr(replay_clock, "armed_replay_as_of", lambda market="IN": at)
    client = TestClient(api_server.app, client=("127.0.0.1", 50000))

    for route in ("backtest", "miss-analysis", "counterfactual", "ledger-misses", "fan-delta", "execution-backtest",
                  "track-scoreboard"):
        body = client.get(f"/trade/index-prediction/{route}").json()
        assert (body["status"], body.get("report")) == ("unavailable", None), route
        assert "4 Nov 2026, 11:00 IST" in body["message"], route

    for route in ("forecast-engine-evaluation", "forecast-engine-runs", "forecast-engine-run-detail?run_id=r1"):
        body = client.get(f"/trade/index-prediction/{route}").json()
        assert not body.get("available") and not body.get("runs"), route
        assert "4 Nov 2026, 11:00 IST" in body["message"], route

    refused = [
        client.post("/trade/index-prediction/track-scoreboard/refresh"),
        client.post("/trade/index-prediction/external-predictions/refresh/start", json={"ticker": "NIFTY"}),
        client.get("/trade/index-prediction/external-predictions"),
        client.post("/trade/index-prediction/forecast-engine-run/start",
                    json={"recipe": "nifty_fii_dii_5d_v1", "start": "2026-01-01", "end": "2026-10-01"}),
    ]
    assert [r.status_code for r in refused] == [409] * len(refused)
