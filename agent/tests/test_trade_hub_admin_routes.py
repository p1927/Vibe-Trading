"""/trade/hub/status refuses bad filter values; a staging drain with errors is not reported ok."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.security import require_local_or_auth
from src.api.trade_routes import trade_router


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(trade_router)
    app.dependency_overrides[require_local_or_auth] = lambda: None
    return TestClient(app)


@pytest.mark.parametrize(
    "query", ["provenance=bogus", "sort=bogus", "window_hours=-1", "window_hours=999999999", "page=0", "page=-3"]
)
def test_hub_status_rejects_a_bad_filter(client, query):
    assert client.get(f"/trade/hub/status?{query}").status_code == 422


@pytest.mark.parametrize(
    ("summary", "status"),
    [
        ({"processed": 2, "errors": 0}, "ok"),
        ({"processed": 2, "errors": 1, "error": "group g1: boom"}, "partial"),
        ({"processed": 2, "errors": 0, "had_errors": True, "error": "3 drains in a row deferred"}, "partial"),
    ],
)
def test_drain_with_errors_answers_partial(client, monkeypatch, summary, status):
    from trade_integrations.dataflows import news_hub_bridge

    monkeypatch.setattr(news_hub_bridge, "process_staging_batch", lambda **_kw: summary)
    body = client.post("/trade/hub/staging/drain").json()
    assert body["status"] == status
    assert (summary.get("error") or "") in body["message"]
