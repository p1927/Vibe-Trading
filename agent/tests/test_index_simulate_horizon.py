"""The what-if runs at the stored forecast's horizon: its bottom-up leg and baseline are that horizon's."""

from __future__ import annotations

from types import SimpleNamespace

from src.api import trade_routes


def test_simulate_refuses_a_horizon_other_than_the_stored_forecast(monkeypatch):
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    import trade_integrations.context.hub as hub
    from trade_integrations.dataflows.index_research import simulate

    doc = SimpleNamespace(
        spot=25000.0,
        global_factors=[],
        prediction={"bottom_up_return_pct": 0.4, "expected_return_pct": 1.2},
        horizon={"days": 14},
        regime={},
        event_impact_curves=[],
        factor_calibration=None,
        cascade_calibration=None,
    )
    monkeypatch.setattr(hub, "load_index_research_json", lambda _t: doc)
    ran = []
    monkeypatch.setattr(simulate, "simulate_index_prediction", lambda **kw: ran.append(kw) or {"horizon_days": kw["horizon_days"]})

    other = trade_routes.simulate_index_prediction(
        trade_routes.SimulateIndexPredictionRequest(horizon_days=30), _auth=None
    )
    assert other.status == "error" and "14" in other.message and "30" in other.message
    assert ran == []

    same = trade_routes.simulate_index_prediction(
        trade_routes.SimulateIndexPredictionRequest(horizon_days=14), _auth=None
    )
    assert same.status == "ok" and ran[0]["horizon_days"] == 14
