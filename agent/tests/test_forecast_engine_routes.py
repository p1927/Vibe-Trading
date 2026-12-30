"""The Forecast Engine tab's reads: a stored evaluation answers, and an old or unreadable artifact says so."""
from fastapi.testclient import TestClient

import api_server
from trade_integrations.forecast_engine import artifact as fe

_OBS = [{"cutoff": "2026-09-01", "target_date": "2026-09-08", "actual": 25000.0, "predicted_point": 25100.0}]


def _client() -> TestClient:
    return TestClient(api_server.app, client=("127.0.0.1", 50000))


def _get(path: str, **params):
    r = _client().get(f"/trade/index-prediction/{path}", params={"ticker": "NIFTY", "recipe": "r", **params})
    assert r.status_code == 200, r.text
    return r.json()


def test_stored_evaluation_and_run_are_served(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    ev = fe.EvaluationArtifact("NIFTY", "r", "v1", "ck", 5, "2026-09-10T00:00:00+00:00", 1, 0, 1.0, 2.0, True, -1.0, _OBS)
    fe.write_evaluation_artifact(ev)
    runs = fe._runs_dir("NIFTY", "r")
    runs.mkdir(parents=True)
    (runs / "ok.json").write_text(fe.strict_dumps({**ev.to_dict(), "run_id": "ok"}), encoding="utf-8")
    (runs / "broken.json").write_text("{", encoding="utf-8")

    for body in (_get("forecast-engine-evaluation"), _get("forecast-engine-run-detail", run_id="ok")):
        assert body["available"] and body["gate_upper_bound"] == -1.0 and body["observations"] == _OBS
    broken = next(r for r in _get("forecast-engine-runs")["runs"] if r["run_id"] == "broken")
    assert broken["error"].startswith("unreadable run file") and broken["passes_gate"] is None


def test_old_forecast_is_marked_and_a_later_one_is_hidden_in_replay(tmp_path, monkeypatch) -> None:
    from datetime import datetime, timezone

    from trade_integrations.dataflows.index_research import predictor

    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    fe.write_latest_forecast(fe.ForecastArtifact(
        "NIFTY", "r", "v1", "ck", 5, "2026-10-05", "2026-10-05T12:00:00+00:00", 25000.0, 1.2, {}, [], []))

    monkeypatch.setattr(predictor, "replay_instant", lambda: datetime(2026, 10, 20, 11, tzinfo=timezone.utc))
    body = _get("forecast-engine-latest")
    assert body["available"] and body["stale"] and body["stale_sessions"] >= 5

    monkeypatch.setattr(predictor, "replay_instant", lambda: datetime(2026, 9, 1, 11, tzinfo=timezone.utc))
    body = _get("forecast-engine-latest")
    assert not body["available"] and "after the replayed date" in body["message"]


def test_only_the_latest_evaluation_is_marked_old(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    old = fe.EvaluationArtifact("NIFTY", "r", "v1", "ck", 5, "2026-01-05T00:00:00+00:00", 1, 0, 1.0, 2.0, True, -1.0, _OBS)
    fe.write_evaluation_artifact(old)
    runs = fe._runs_dir("NIFTY", "r")
    runs.mkdir(parents=True)
    (runs / "ok.json").write_text(fe.strict_dumps({**old.to_dict(), "run_id": "ok"}), encoding="utf-8")
    assert _get("forecast-engine-evaluation")["stale"] is True
    assert _get("forecast-engine-run-detail", run_id="ok")["stale"] is False


def test_index_artifact_carries_the_runs_headlines(tmp_path, monkeypatch) -> None:
    """The page counts them: without the field it always said the run had no headlines."""
    from trade_integrations.context import hub
    from src.trade.hub_bridge import _index_doc_to_panel

    doc = hub._index_doc_from_json({"ticker": "NIFTY", "as_of": "2026-12-29T05:00:00+00:00",
                                    "news_impact": {"items": [{"title": "x"}]}})
    assert _index_doc_to_panel(doc)["news_impact"]["items"] == [{"title": "x"}]


def test_a_failed_refresh_is_said_with_and_without_a_stored_forecast(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    fe.write_refresh_status("NIFTY", fe.RefreshStatus(
        "r", "2026-10-06T15:00:00+00:00", fe.PartOutcome("error", "engine failed"), fe.PartOutcome("ok")))
    body = _get("forecast-engine-latest")
    assert not body["available"] and body["refresh_problem"] == "engine failed" and body["refresh_at"].startswith("2026-10-06")
    fe.write_latest_forecast(fe.ForecastArtifact(
        "NIFTY", "r", "v1", "ck", 5, "2026-10-05", "2026-10-05T12:00:00+00:00", 25000.0, 1.2, {}, [], []))
    assert _get("forecast-engine-latest")["refresh_problem"] == "engine failed"
    assert _get("forecast-engine-evaluation")["refresh_problem"] == ""  # its part succeeded


def test_an_unreadable_refresh_status_is_said_not_read_as_a_clean_refresh(tmp_path, monkeypatch) -> None:
    from trade_integrations.forecast_engine import artifact as fe

    monkeypatch.setattr(fe, "read_refresh_status", lambda *_a: (_ for _ in ()).throw(fe.ArtifactSchemaError("corrupt")))
    for path in ("forecast-engine-latest", "forecast-engine-evaluation"):
        assert "unreadable" in _get(path)["refresh_problem"]
