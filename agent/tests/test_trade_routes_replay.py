"""Tests for VibeTrading's replay-control routes, now thin clients of the
standalone stock_simulator service instead of proxying through OpenAlgo.

Covers the start_replay call's end_date forwarding (range replay), the
fail-closed 503 when SIMULATOR_CONTROL_TOKEN isn't configured, and error
propagation. No network: `StockSimulatorClient`'s HTTP seam (`client.http_request`, the trade_integrations.http gateway)
call is stubbed, matching the loopback `TestClient` convention in
`test_alpha_compare_api.py`.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import api_server


def _client() -> TestClient:
    return TestClient(api_server.app, client=("127.0.0.1", 50000))


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict[str, Any]) -> None:
        self.status_code = status_code
        self._payload = payload
        self.text = str(payload)

    def json(self) -> dict[str, Any]:
        return self._payload


@pytest.fixture(autouse=True)
def _token(monkeypatch):
    monkeypatch.setenv("SIMULATOR_CONTROL_TOKEN", "test-shared-secret")
    monkeypatch.setenv("STOCK_SIMULATOR_URL", "http://127.0.0.1:8902")
    yield


def test_start_replay_returns_503_without_token(monkeypatch) -> None:
    monkeypatch.delenv("SIMULATOR_CONTROL_TOKEN", raising=False)
    res = _client().post("/trade/recording/2024-04-15/replay", json={})
    assert res.status_code == 503
    assert "SIMULATOR_CONTROL_TOKEN" in res.json()["detail"]


def test_start_replay_forwards_end_date_speed_and_loop() -> None:
    captured: dict[str, Any] = {}

    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        captured["method"] = method
        captured["url"] = url
        captured["json"] = json
        captured["headers"] = headers
        return _FakeResponse(200, {"mode": "replay", "clock": {"replay_date": "2024-04-15"}})

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().post(
            "/trade/recording/2024-04-15/replay",
            json={"end_date": "2024-04-19", "speed": 10, "loop": True},
        )

    assert res.status_code == 200
    assert captured["method"] == "POST"
    assert captured["url"].endswith("/control/replay/start")
    assert captured["json"] == {
        "date": "2024-04-15",
        "end_date": "2024-04-19",
        "speed": 10,
        "loop": True,
    }
    assert captured["headers"] == {"X-Simulator-Control-Token": "test-shared-secret"}


def test_start_replay_omits_end_date_when_not_given() -> None:
    captured: dict[str, Any] = {}

    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        captured["json"] = json
        return _FakeResponse(200, {"mode": "replay"})

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().post("/trade/recording/2024-04-15/replay", json={})

    assert res.status_code == 200
    assert "end_date" not in captured["json"]


def test_start_replay_propagates_service_error() -> None:
    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        return _FakeResponse(400, {"detail": "date must be YYYY-MM-DD"})

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().post("/trade/recording/not-a-date/replay", json={})

    assert res.status_code == 400


def test_seek_replay_returns_503_without_token(monkeypatch) -> None:
    monkeypatch.delenv("SIMULATOR_CONTROL_TOKEN", raising=False)
    res = _client().post("/trade/recording/replay/seek", json={"time": "11:30"})
    assert res.status_code == 503
    assert "SIMULATOR_CONTROL_TOKEN" in res.json()["detail"]


def test_seek_replay_forwards_time_to_service() -> None:
    captured: dict[str, Any] = {}

    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        captured["url"] = url
        captured["json"] = json
        return _FakeResponse(200, {"clock": {"sim_now": "2024-04-15T11:30:00+05:30"}})

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().post("/trade/recording/replay/seek", json={"time": "11:30"})

    assert res.status_code == 200
    assert captured["url"].endswith("/control/replay/seek")
    assert captured["json"] == {"time": "11:30"}
    assert res.json()["replay"]["clock"]["sim_now"] == "2024-04-15T11:30:00+05:30"


def test_seek_replay_propagates_service_error() -> None:
    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        return _FakeResponse(400, {"detail": "time must be HH:MM[:SS]"})

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().post("/trade/recording/replay/seek", json={"time": "not-a-time"})

    assert res.status_code == 400


def test_replay_status_reads_directly_from_the_service() -> None:
    """No more env mirroring: VibeTrading talks to the one shared clock
    directly, so a status poll just returns whatever the service reports —
    there's no local `ReplayService` to hard-sync any more."""

    def fake_request(method, url, json=None, params=None, headers=None, timeout=None):
        return _FakeResponse(
            200,
            {
                "mode": "replay",
                "week_dates": ["2024-04-15", "2024-04-16"],
                "clock": {
                    "replay_date": "2024-04-15",
                    "sim_now": "2024-04-15T11:30:00+05:30",
                    "speed": 2.0,
                    "loop": False,
                },
            },
        )

    with patch("trade_integrations.stock_simulator.client.http_request", side_effect=fake_request):
        res = _client().get("/trade/recording/replay/status")

    assert res.status_code == 200
    assert res.json()["replay"]["clock"]["replay_date"] == "2024-04-15"


def test_replay_calendar_reports_unconfigured_without_token(monkeypatch) -> None:
    monkeypatch.delenv("SIMULATOR_CONTROL_TOKEN", raising=False)
    res = _client().get("/trade/recording/replay/calendar")
    assert res.status_code == 200
    body = res.json()
    assert body["configured"] is False
    assert body["days"] == []


def test_forecast_replay_default_window_ends_on_the_ist_day() -> None:
    """A forecast issued 00:00-05:30 IST is bucketed under the IST day, which the UTC date has not reached yet."""
    captured: dict[str, Any] = {}

    def fake_build(ticker, source_ids, start, end, *args):
        captured["end"] = end
        raise ValueError("stop here")

    with patch(
        "trade_integrations.dataflows.company_research.market.india_trading_date_iso", return_value="2031-03-05"
    ), patch("trade_integrations.dataflows.prediction_ledger_bridge.build_forecast_replay", side_effect=fake_build):
        assert _client().get("/trade/index-prediction/forecast-replay").status_code == 422
    assert captured["end"] == "2031-03-05"


def test_ledger_misses_route_passes_the_reader_payload_and_clamps_limit() -> None:
    seen: list[int] = []

    def fake(*, limit):
        seen.append(limit)
        return {"status": "empty", "report": None, "counterfactual": []}

    with patch("trade_integrations.dataflows.prediction_ledger_bridge.read_ledger_misses", side_effect=fake):
        res = _client().get("/trade/index-prediction/ledger-misses?limit=999999")
    assert res.status_code == 200 and res.json()["status"] == "empty" and seen == [1000]
    with patch("trade_integrations.dataflows.prediction_ledger_bridge.read_ledger_misses", side_effect=OSError("x")):
        assert _client().get("/trade/index-prediction/ledger-misses").status_code == 502


def test_a_company_event_outcome_is_that_companys_move_not_the_index() -> None:
    """A constituent row is measured on its own symbol; a macro row stays on the requested index."""
    rows = [
        {"date": "2024-04-15", "event_type": "corporate", "label": "RELIANCE results", "symbol": "RELIANCE",
         "category": "constituent"},
        {"date": "2024-04-16", "event_type": "rbi", "label": "RBI policy", "category": "macro"},
    ]
    seen: list[tuple] = []

    def fake_outcome(event_date, **kwargs):
        seen.append((event_date, kwargs.get("symbol"), kwargs.get("category")))
        return None

    with patch(
        "trade_integrations.dataflows.index_research.snapshots.list_historical_upcoming_events", return_value=rows
    ), patch(
        "trade_integrations.dataflows.index_research.event_outcomes.compute_event_market_outcome",
        side_effect=fake_outcome,
    ):
        assert _client().get("/trade/index-prediction/upcoming-events/history").status_code == 200

    assert seen == [("2024-04-15", "RELIANCE", "constituent"), ("2024-04-16", "NIFTY", "macro")]


def test_an_event_matures_on_the_index_markets_day_not_the_hosts() -> None:
    from datetime import date

    rows = [{"date": d, "event_type": "rbi", "label": "RBI policy", "category": "macro"} for d in ("2024-04-15", "2024-04-16")]
    seen: list[str] = []

    with patch(
        "trade_integrations.dataflows.index_research.snapshots.list_historical_upcoming_events", return_value=rows
    ), patch(
        "trade_integrations.dataflows.index_research.event_outcomes.compute_event_market_outcome",
        side_effect=lambda day, **kwargs: seen.append(day),
    ), patch("trade_integrations.market_registry.market_today", return_value=date(2024, 4, 16)):
        assert _client().get("/trade/index-prediction/upcoming-events/history").status_code == 200

    assert seen == ["2024-04-15"]
