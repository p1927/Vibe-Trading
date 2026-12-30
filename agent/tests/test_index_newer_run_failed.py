"""A run that failed after the served forecast was made is said on the payload, not only in the jobs panel."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from src.trade import hub_bridge
from src.trade import index_prediction_run_jobs as run_jobs

AS_OF = datetime(2026, 10, 14, 5, 0, tzinfo=timezone.utc)


def _scheduled(kind: str, *, failed: bool, at: datetime, error: str = "no_live_spot: token expired", ticker: str = "NIFTY"):
    return SimpleNamespace(config={"job_type": kind, "ticker": ticker}, failure_kind="dispatch" if failed else None,
                           last_error=error if failed else None, last_run_at=int(at.timestamp() * 1000))


@pytest.fixture
def stores(monkeypatch, tmp_path):
    jobs: list = []
    monkeypatch.setattr(run_jobs, "_jobs_root", lambda: tmp_path)
    monkeypatch.setattr("src.scheduled_research.store.ScheduledResearchJobStore.list_jobs", lambda self, *a, **k: list(jobs))
    return jobs


@pytest.mark.unit
def test_a_failed_light_refresh_after_the_forecast_is_named(stores):
    stores.append(_scheduled("index_plan_refresh", failed=True, at=datetime(2026, 10, 15, 4, 0, tzinfo=timezone.utc)))
    out = hub_bridge.newer_run_failure("NIFTY", AS_OF)
    assert out == {"at": "2026-10-15T04:00:00+00:00", "error": "no_live_spot: token expired"}


@pytest.mark.unit
def test_an_older_failure_a_success_and_another_ticker_say_nothing(stores):
    stores.extend([
        _scheduled("index_plan_refresh", failed=True, at=datetime(2026, 10, 13, 4, 0, tzinfo=timezone.utc)),
        _scheduled("index_research", failed=False, at=datetime(2026, 10, 15, 4, 0, tzinfo=timezone.utc)),
        _scheduled("index_research", failed=True, at=datetime(2026, 10, 15, 4, 0, tzinfo=timezone.utc), ticker="BANKNIFTY"),
        _scheduled("max_pain", failed=True, at=datetime(2026, 10, 15, 4, 0, tzinfo=timezone.utc)),
    ])
    assert hub_bridge.newer_run_failure("NIFTY", AS_OF) is None


@pytest.mark.unit
def test_a_failed_manual_run_counts_too(stores):
    job_id, _ = run_jobs.start_job(ticker="NIFTY", horizon_days=14, refresh_constituents=False)
    run_jobs.fail_job(job_id, "news store unreachable")
    out = hub_bridge.newer_run_failure("NIFTY", AS_OF)
    assert out is not None and out["error"] == "news store unreachable"
    run_jobs.INDEX_PREDICTION_RUN_JOBS.clear()
    run_jobs._ACTIVE_BY_TICKER.clear()
