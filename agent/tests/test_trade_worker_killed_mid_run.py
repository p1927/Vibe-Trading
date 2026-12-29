"""A detached trade worker SIGKILLed mid-run: the job is failed (not left "running") and can be started again."""

from __future__ import annotations

import subprocess
import sys

import pytest

from src.trade import detached_worker
from src.trade import index_prediction_run_jobs as jobs


@pytest.mark.parametrize("handle_held", [True, False], ids=["same-api-process", "after-api-restart"])
def test_killed_worker_is_failed_and_the_ticker_is_free_again(tmp_path, monkeypatch, handle_held) -> None:
    monkeypatch.setattr(jobs, "_jobs_root", lambda: tmp_path)
    monkeypatch.setattr(jobs, "INDEX_PREDICTION_RUN_JOBS", {})
    monkeypatch.setattr(jobs, "_ACTIVE_BY_TICKER", {})
    worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])

    def _make(job_id):
        return lambda: {"job_id": job_id, "ticker": "NIFTY", "status": "running", "worker_pid": worker.pid,
                        "created_at": "2099-01-01T00:00:00+00:00", "logs": []}

    first, reused = jobs._STORE.claim("NIFTY", _make("a" * 32))
    assert not reused
    if handle_held:
        detached_worker.register(worker)
    worker.kill()
    worker.wait()  # a restarted API never holds the handle: init reaps the orphan, as this wait does
    try:
        assert jobs.reconcile_all_active_jobs() == 1
        record = jobs._STORE.get_record(first["job_id"])
        assert record["status"] == "error"
        assert ("SIGKILL" in record["error"]) is handle_held
        second, reused = jobs._STORE.claim("NIFTY", _make("b" * 32))
        assert not reused and second["job_id"] != first["job_id"]
    finally:
        detached_worker.forget(worker.pid)
