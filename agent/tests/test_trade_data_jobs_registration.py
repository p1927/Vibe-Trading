"""register_default_trade_data_jobs: the unified hub calibration gate may skip only the
jobs it subsumes (fills export, research-history archive) — never the NSE browser jobs.

Regression for .claude/backlog/items/2026-09-11-nse-browser-jobs-never-registered.md
(Trade repo): a whole-function early return under the default-on unified flag meant
``nse-macro-refresh`` / ``nse-repo-consistency`` were never registered in either tier.
"""

from __future__ import annotations

import pytest

from src.config.accessor import reset_env_config
from src.scheduled_research.hub_calibration_jobs import (
    HUB_CALIBRATION_ENABLE_SCHEDULER_ENV,
    HUB_CALIBRATION_UNIFIED_ENV,
)
from src.scheduled_research.store import ScheduledResearchJobStore
from src.scheduled_research.trade_data_jobs import (
    TRADE_DATA_ENABLE_SCHEDULER_ENV,
    register_default_trade_data_jobs,
)

NSE_JOB_IDS = {"nse-macro-refresh", "nse-repo-consistency"}
SUBSUMED_JOB_IDS = {"hub-trade-fills-export", "hub-research-history-archive"}


def _set_env(monkeypatch, *, trade_data: str, calibration: str, unified: str) -> None:
    monkeypatch.setenv(TRADE_DATA_ENABLE_SCHEDULER_ENV, trade_data)
    monkeypatch.setenv(HUB_CALIBRATION_ENABLE_SCHEDULER_ENV, calibration)
    monkeypatch.setenv(HUB_CALIBRATION_UNIFIED_ENV, unified)
    monkeypatch.setenv("STACK_PROFILE", "release")
    reset_env_config()


def _ids(store: ScheduledResearchJobStore) -> set[str]:
    return set(store.load())


def test_unified_calibration_on_registers_nse_jobs_but_not_subsumed_ones(monkeypatch, tmp_path):
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")

    created = register_default_trade_data_jobs(store)

    assert created == 2
    assert _ids(store) == NSE_JOB_IDS


def test_unified_calibration_off_registers_all_four(monkeypatch, tmp_path):
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="0")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")

    assert register_default_trade_data_jobs(store) == 4
    assert _ids(store) == NSE_JOB_IDS | SUBSUMED_JOB_IDS


def test_trade_data_scheduler_off_registers_all_paused(monkeypatch, tmp_path):
    """D80: TRADE_DATA_ENABLE_SCHEDULER=0 no longer means unregistered/invisible —
    the family is still registered, just paused, so it's visible and resumable
    from the Scheduled UI. See docs/DECISIONS.md D80.
    """
    _set_env(monkeypatch, trade_data="0", calibration="1", unified="1")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")

    assert register_default_trade_data_jobs(store) == 2
    assert _ids(store) == NSE_JOB_IDS
    for job_id in NSE_JOB_IDS:
        job = store.get(job_id)
        assert job.paused is True
        assert job.auto_paused_reason == "TRADE_DATA_ENABLE_SCHEDULER disabled (D80)"


def test_registration_is_idempotent(monkeypatch, tmp_path):
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")

    register_default_trade_data_jobs(store)
    assert register_default_trade_data_jobs(store) == 0


def test_gate_errors_propagate(monkeypatch, tmp_path):
    """The gate used to sit in ``except Exception: pass``; an internal error must surface."""
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    from src.scheduled_research import hub_calibration_jobs

    def _boom(*_a, **_k):
        raise RuntimeError("config broken")

    monkeypatch.setattr(hub_calibration_jobs, "is_hub_unified_calibration_enabled", _boom)
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")

    with pytest.raises(RuntimeError, match="config broken"):
        register_default_trade_data_jobs(store)


def test_unified_calibration_removes_the_persisted_subsumed_jobs(monkeypatch, tmp_path):
    """Rows saved before the gate existed used to survive and run the work twice a day."""
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="0")
    register_default_trade_data_jobs(store)
    assert SUBSUMED_JOB_IDS <= _ids(store)

    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    register_default_trade_data_jobs(store)
    assert _ids(store) == NSE_JOB_IDS


def test_index_registration_removes_the_persisted_duplicate_calibration_job(monkeypatch, tmp_path):
    """`nifty-index-calibration` persisted before the unified gate ran run_calibration beside
    hub-morning-calibration (same 06:00 cron, same ledgers) and starved it to its 2700 s timeout."""
    from src.scheduled_research import index_jobs

    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="0")
    index_jobs.register_default_index_jobs(store)
    assert "nifty-index-calibration" in _ids(store)

    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    index_jobs.register_default_index_jobs(store)
    assert "nifty-index-calibration" not in _ids(store)
    # the weekly research job's snapshot-first stage alone takes ~24 min, so it gets the 60 min budget
    from src.scheduled_research.staleness import dispatch_timeout_ms_for

    assert dispatch_timeout_ms_for(store.get("nifty-index-research")) == 3_600_000


def test_index_registration_keeps_a_same_id_job_of_another_type(monkeypatch, tmp_path):
    import dataclasses

    from src.scheduled_research import index_jobs

    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="0")
    index_jobs.register_default_index_jobs(store)
    job = store.get("nifty-index-calibration")
    store.upsert(dataclasses.replace(job, config={**job.config, "job_type": "something_else"}))

    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    index_jobs.register_default_index_jobs(store)
    assert "nifty-index-calibration" in _ids(store)


def test_off_release_the_per_tier_fills_export_is_not_subsumed(monkeypatch, tmp_path):
    """The unified morning job dispatches on release only; dev's sandbox fills still need their own job."""
    _set_env(monkeypatch, trade_data="1", calibration="1", unified="1")
    monkeypatch.setenv("STACK_PROFILE", "dev")
    store = ScheduledResearchJobStore(tmp_path / "jobs.json")
    register_default_trade_data_jobs(store)
    assert store.get("hub-trade-fills-export") is not None
    assert store.get("hub-research-history-archive") is None
