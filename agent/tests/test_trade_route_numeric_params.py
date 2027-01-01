"""Walk-forward/backtest/RCA routes refuse junk days/horizon_days/eval_step with a 422 before any work starts."""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api import trade_routes
from src.api.security import require_local_or_auth


@pytest.fixture
def client() -> TestClient:
    app = FastAPI()
    app.include_router(trade_routes.trade_router)
    app.dependency_overrides[require_local_or_auth] = lambda: None
    return TestClient(app)


@pytest.mark.unit
@pytest.mark.parametrize(
    "method,path,params",
    [
        ("post", "/trade/index-prediction/track-scoreboard/refresh", {"eval_step": 0}),
        ("post", "/trade/index-prediction/track-scoreboard/refresh", {"eval_step": -3}),
        ("post", "/trade/index-prediction/track-scoreboard/refresh", {"days": 0}),
        ("post", "/trade/index-prediction/track-scoreboard/refresh", {"horizon_days": 0}),
        ("get", "/trade/index-prediction/track-scoreboard", {"days": -1}),
        ("get", "/trade/index-prediction/backtest", {"days": 10**9}),
        ("get", "/trade/index-prediction/backtest", {"horizon_days": -5}),
        ("get", "/trade/index-prediction/miss-analysis", {"days": 0}),
        ("get", "/trade/index-prediction/miss-analysis", {"horizon_days": 100000}),
        ("get", "/trade/index-prediction/counterfactual", {"horizon_days": 0}),
    ],
)
def test_junk_numeric_param_is_422(client: TestClient, method: str, path: str, params: dict) -> None:
    assert getattr(client, method)(path, params=params).status_code == 422
