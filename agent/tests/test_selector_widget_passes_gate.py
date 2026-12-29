"""A widget prepared from a selector candidate carries what the order gate reads, on the right exchange."""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.india_options_routes import register_india_options_routes


def test_prepare_widget_stamps_the_reviewed_snapshot_and_the_bse_exchange(tmp_path, monkeypatch):
    monkeypatch.setattr("trade_integrations.context.hub.get_hub_dir", lambda: tmp_path)
    app = FastAPI()
    register_india_options_routes(app, require_auth=lambda: None)
    leg = {"symbol": "SENSEX31DEC2681000CE", "side": "BUY", "quantity": 20, "strike": 81000, "option_type": "CE"}
    body = {"ticker": "SENSEX", "candidate": {"name": "long_call", "legs": [leg]},
            "as_of": "2026-12-29T10:00:00+00:00", "spot": 80900.0, "expiry_date": "2026-12-31"}
    reply = TestClient(app).post("/options/india/selector/prepare-widget", json=body).json()
    assert [o["exchange"] for o in reply["orders"]] == ["BFO"]
    from trade_integrations.trade_widgets.store import load_trade_widget

    widget = load_trade_widget(reply["widget_id"])
    assert (widget["as_of"], widget["spot"], widget["market"]) == (body["as_of"], 80900.0, "IN")
