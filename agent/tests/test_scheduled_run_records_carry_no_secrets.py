"""A job's summary, live log and stage trail are persisted and served: a vendor error in them must be scrubbed."""

from __future__ import annotations

from src.scheduled_research import run_log_buffer
from src.scheduled_research.models import ScheduledResearchJob
from src.scheduled_research.run_outcome import LAST_RESULT_CONFIG_KEY, store_result_summary
from src.scheduled_research.stage_log import stage_log_for_run

_CANARY = "sk-canary0123456789abcdefghijklmnop"
_URL = f"https://vendor.example/x?api_key={_CANARY}"


def test_result_summary_is_scrubbed():
    job = ScheduledResearchJob(id="j1", prompt="p", schedule="60000", config={})
    job.config[LAST_RESULT_CONFIG_KEY] = {"status": "error", "results": {"fred": {"error": f"500 for url {_URL}"}}, "rows": 3}
    store_result_summary(job)
    assert _CANARY not in str(job.last_result_summary)
    assert job.last_result_summary["rows"] == 3


def test_live_log_and_stage_trail_are_scrubbed():
    run_log_buffer.clear_logs("j2")
    run_log_buffer.append_log("j2", "stage fetch: starting")
    run_log_buffer.append_log("j2", f"stage fetch: failed after 2s: 401 {_URL}")
    run_log_buffer.append_log("j2", f"failed: Authorization: Bearer {_CANARY}")
    assert _CANARY not in str(run_log_buffer.get_logs_since("j2"))
    assert _CANARY not in str(stage_log_for_run("j2", ended_at_ms=10**13))
