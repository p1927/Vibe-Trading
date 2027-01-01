"""GET /trade/index-prediction never serves the stored artifact as another horizon's forecast."""

from __future__ import annotations

from unittest.mock import patch

from src.api.trade_routes import get_index_prediction


def _get(horizon_days):
    artifact = {"plan_status": "ready", "prediction": {"view": "bearish"}, "horizon": {"days": 14}}
    with patch("src.trade.hub_bridge.load_hub_plan_artifact", return_value=artifact), patch(
        "src.api.trade_routes._attach_latest_forecast_fan"
    ):
        return get_index_prediction(ticker="nifty", horizon_days=horizon_days, refresh=False, _auth=None)


def test_other_horizon_is_not_found_naming_stored_horizon():
    res = _get(30)
    assert res.status == "not_found"
    assert res.artifact is None
    assert "14 days" in res.message and "30 days" in res.message


def test_matching_or_absent_horizon_serves_artifact():
    assert _get(14).status == "ok"
    assert _get(None).status == "ok"
