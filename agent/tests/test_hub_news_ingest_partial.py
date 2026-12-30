"""An ingest that lost a source is not reported as a clean run."""

from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import api_server


@pytest.mark.parametrize(
    ("sources", "status", "named"),
    [
        ({"rss": {"queued": 3, "error": 0}, "currents": {"error": "HTTP 429"}}, "partial", "currents"),
        ({"rss": {"queued": 3, "errors": 2}}, "partial", "rss"),
        ({"web_search": {"timed_out": True}}, "partial", "web_search"),
        ({"rss": {"queued": 3, "error": 0}, "watcher": {"skipped": "time_budget"}}, "ok", ""),
    ],
)
def test_ingest_status_names_failed_sources(sources: dict, status: str, named: str) -> None:
    with patch(
        "trade_integrations.dataflows.news_hub_bridge.run_hub_news_ingest", return_value={"sources": sources}
    ):
        res = TestClient(api_server.app, client=("127.0.0.1", 50000)).post(
            "/trade/hub/news-pipeline/ingest", json={"mode": "light", "ticker": "NIFTY"}
        )
    assert res.status_code == 200, res.text
    assert res.json()["status"] == status
    assert named in (res.json().get("message") or "")
