"""The news panel's plain load reads the hub, not the copy stored with the last forecast, and can list rejected stories."""

from __future__ import annotations

from unittest.mock import patch

from fastapi.testclient import TestClient

import api_server


def test_plain_load_reads_the_hub_and_passes_show_rejected() -> None:
    asked: dict = {}

    def fake(**kwargs):
        asked.update(kwargs)
        return {"status": "ok", "items": []}

    with patch("trade_integrations.dataflows.news_hub_bridge.resolve_news_impact", side_effect=fake):
        res = TestClient(api_server.app, client=("127.0.0.1", 50000)).get(
            "/trade/index-prediction/news-impact?ticker=NIFTY&include_rejected=true"
        )
    assert res.status_code == 200, res.text
    assert asked["include_rejected"] is True
    assert asked["force_rebuild"] is True
    assert asked.get("doc") is None
