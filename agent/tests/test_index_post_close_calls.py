"""The after-close job's steps are called the way their functions are declared (Trade)."""

from __future__ import annotations

from unittest import mock

import pytest

from src.scheduled_research import index_jobs

_PACKAGE = "trade_integrations.dataflows.index_research"
_STEPS = (
    ("nse_browser_refresh", "refresh_nse_browser_for_prediction"),
    ("factor_backfill_enrichment", "enrich_factor_history"),
    ("backtest_runner", "run_and_save_backtest"),
    ("prediction_counterfactual", "run_and_save_counterfactual"),
    ("prediction_miss_analysis", "run_and_save_miss_analysis"),
    ("hub_data_audit", "run_and_save_data_audit"),
)


def test_every_step_accepts_the_arguments_the_job_passes():
    pytest.importorskip(_PACKAGE)
    patches = [mock.patch(f"{_PACKAGE}.{module}.{name}", autospec=True, return_value={"status": "ok"})
               for module, name in _STEPS]
    steps = [p.start() for p in patches]
    try:
        index_jobs.run_index_prediction_post_close_job({})
    finally:
        for p in patches:
            p.stop()
    assert all(step.called for step in steps)


@pytest.mark.parametrize("failing", ["enrich_factor_history", "run_and_save_backtest", "run_and_save_data_audit"])
def test_a_failed_step_fails_the_run(failing):
    """`finish_run` reads only the top level: a step's `status: error` alone ended `completed`."""
    pytest.importorskip(_PACKAGE)
    patches = [mock.patch(f"{_PACKAGE}.{module}.{name}", autospec=True,
                          return_value={"status": "error", "message": "boom"} if name == failing else {"status": "ok"})
               for module, name in _STEPS]
    for p in patches:
        p.start()
    try:
        summary = index_jobs.run_index_prediction_post_close_job({})
    finally:
        for p in patches:
            p.stop()
    assert summary["had_errors"] is True


def test_a_partial_step_is_degraded_not_failed():
    pytest.importorskip(_PACKAGE)
    patches = [mock.patch(f"{_PACKAGE}.{module}.{name}", autospec=True,
                          return_value={"status": "partial", "error": "flow source unavailable"}
                          if name == "enrich_factor_history" else {"status": "ok"})
               for module, name in _STEPS]
    for p in patches:
        p.start()
    try:
        summary = index_jobs.run_index_prediction_post_close_job({})
    finally:
        for p in patches:
            p.stop()
    assert summary["status"] == "degraded"
    assert summary["reason"] == "factor_enrichment: flow source unavailable"
    assert not summary.get("had_errors")


@pytest.mark.parametrize(("captured", "failed"), [([], True), (["RELIANCE"], False)])
def test_every_constituent_capture_failing_fails_the_oi_run(captured, failed):
    store = "trade_integrations.dataflows.index_research.oi_snapshot_store"
    pytest.importorskip(store)
    with mock.patch(f"{store}.capture_and_append_oi_snapshot", autospec=True, return_value={"status": "ok"}), \
         mock.patch(f"{store}.capture_constituent_pcr_snapshots", autospec=True,
                    return_value={"requested": 15, "captured": captured, "skipped": {"TCS": "x"}}):
        summary = index_jobs.run_oi_snapshot_job({})
    assert bool(summary.get("had_errors")) is failed
