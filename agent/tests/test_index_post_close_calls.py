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
