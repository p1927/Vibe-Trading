"""A collection job that slept through several slots says so on its record and in the issue ledger."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from src.scheduled_research.executor import ScheduledResearchExecutor
from src.scheduled_research.lifecycle import recover_scheduler_jobs_on_stack_boot
from src.scheduled_research.missed_runs import record_missed_runs
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.run_outcome import LAST_RESULT_CONFIG_KEY
from src.scheduled_research.store import ScheduledResearchJobStore

_DAY = 24 * 60 * 60 * 1000


def _run(tmp_path, monkeypatch, *, job_type: str, overdue_ms: int, ran_before: bool = True):
    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    now = 1_800_000_000_000
    store.create(
        ScheduledResearchJob(
            id="snap", prompt="snapshot", schedule=str(_DAY), next_run_at=now - overdue_ms,
            status=JobStatus.PENDING, created_at=0, config={"job_type": job_type},
            last_run_at=now - overdue_ms - _DAY if ran_before else None,
        )
    )

    async def dispatch(job):
        return None

    asyncio.run(ScheduledResearchExecutor(store, dispatch, now_fn=lambda: now).tick(now))
    return store.get("snap"), [e for e in events if e["event"] == "scheduled_runs_missed"], now


def test_missed_days_are_recorded_and_raised(tmp_path, monkeypatch) -> None:
    job, issues, now = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=3 * _DAY + 5)

    assert job.status == JobStatus.COMPLETED
    assert job.config["_missed_runs"] == {"count": 3, "from": now - 3 * _DAY - 5, "until": now}
    assert issues[0]["level"] == "error"
    assert "3 scheduled run(s)" in issues[0]["detail"]["message"]


def test_a_late_run_with_no_later_slot_gone_is_not_a_gap(tmp_path, monkeypatch) -> None:
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=_DAY // 2)

    assert "_missed_runs" not in job.config and not issues


def test_a_job_that_never_ran_has_no_missed_runs(tmp_path, monkeypatch) -> None:
    """Fresh install: the executor stays paused after boot until a human resumes it; nothing was "missed" yet."""
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="oi_snapshot", overdue_ms=3 * _DAY, ran_before=False)

    assert job.status == JobStatus.COMPLETED
    assert "_missed_runs" not in job.config and not issues


def _ist_ms(*parts) -> int:
    return int(datetime(*parts, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp() * 1000)


def _weekday_job(due: int) -> ScheduledResearchJob:
    return ScheduledResearchJob(
        id="snap", prompt="snapshot", schedule="45 15 * * 1-5", timezone="Asia/Kolkata", next_run_at=due,
        status=JobStatus.PENDING, created_at=0, config={"job_type": "oi_snapshot"}, last_run_at=due - _DAY,
    )


def test_weekday_schedules_do_not_count_nse_holidays(monkeypatch) -> None:
    """2026-12-25 (Friday, Christmas) is an NSE holiday: no session, so no run was lost there."""
    monkeypatch.setattr("nautilus_openalgo_bridge.config._live_holiday_dates", lambda _year: frozenset())
    job = _weekday_job(_ist_ms(2026, 12, 23, 15, 45))

    assert record_missed_runs(job, _ist_ms(2026, 12, 28, 16, 0)) == 2  # the 24th and 28th, not the 25th

    only_holiday = _weekday_job(_ist_ms(2026, 12, 24, 15, 45))
    assert record_missed_runs(only_holiday, _ist_ms(2026, 12, 25, 18, 0)) == 0
    assert "_missed_runs" not in only_holiday.config


def test_an_old_gap_note_is_dropped_at_a_later_run() -> None:
    now = 1_800_000_000_000
    job = _weekday_job(now)
    job.config["_missed_runs"] = {"count": 3, "from": now - 9 * _DAY, "until": now - 6 * _DAY}
    record_missed_runs(job, now)
    assert "_missed_runs" in job.config  # still recent

    job.next_run_at = now + 2 * _DAY
    record_missed_runs(job, now + 2 * _DAY)
    assert "_missed_runs" not in job.config


def test_non_collection_jobs_are_not_reported(tmp_path, monkeypatch) -> None:
    job, issues, _ = _run(tmp_path, monkeypatch, job_type="options_position_monitor", overdue_ms=3 * _DAY)

    assert "_missed_runs" not in job.config and not issues


def test_a_skipped_run_is_rolled_up_as_skipped(tmp_path, monkeypatch) -> None:
    rollups: list = []
    monkeypatch.setattr(
        "trade_integrations.observability.emitter.emit_job_rollup", lambda rollup, **_: rollups.append(rollup)
    )
    monkeypatch.setattr("trade_integrations.observability.emitter.emit", lambda *a, **k: None)
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    store.create(
        ScheduledResearchJob(
            id="snap", prompt="snapshot", schedule=str(_DAY), next_run_at=1, status=JobStatus.PENDING,
            created_at=0, config={"job_type": "oi_snapshot"},
        )
    )

    async def dispatch(job):
        job.config[LAST_RESULT_CONFIG_KEY] = {"skipped": True, "reason": "session_running"}

    asyncio.run(ScheduledResearchExecutor(store, dispatch, now_fn=lambda: 2).tick(2))

    assert [r.status for r in rollups] == ["skipped"]
    assert not rollups[0].silent_failure()


@pytest.mark.parametrize("recover", ["stack_boot", "executor_start"])
def test_an_outage_after_an_interrupted_run_is_still_recorded(tmp_path, monkeypatch, recover) -> None:
    """Crash mid-run, boot three days later: recovery advances past the gap, so it must record it first."""
    monkeypatch.setattr("trade_integrations.observability.hooks.safe_emit", lambda *a, **k: None)
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    now = int(time.time() * 1000)
    due = now - 3 * _DAY - 5
    store.create(
        ScheduledResearchJob(
            id="snap", prompt="snapshot", schedule=str(_DAY), next_run_at=due, status=JobStatus.RUNNING,
            created_at=0, config={"job_type": "oi_snapshot"}, last_run_at=due,
        )
    )
    if recover == "stack_boot":
        recover_scheduler_jobs_on_stack_boot(store)
    else:
        ScheduledResearchExecutor(store, lambda job: None, now_fn=lambda: now).recover_stale_running(startup=True)

    job = store.get("snap")
    assert job.next_run_at > now
    assert job.config["_missed_runs"]["count"] == 3


def test_stopped_collectors_are_raised_without_the_executor(tmp_path, monkeypatch) -> None:
    """The executor starts paused after every boot: the watchdog, not a dispatch, has to notice."""
    from src.scheduled_research.missed_runs import tell_stopped_collectors

    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    now = 1_800_000_000_000
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")

    def job(job_id: str, **fields) -> None:
        base = dict(
            id=job_id, prompt="x", schedule=str(_DAY), next_run_at=now + _DAY, status=JobStatus.PENDING,
            created_at=0, config={"job_type": "oi_snapshot"}, last_run_at=now - 3 * _DAY,
        )
        store.create(ScheduledResearchJob(**{**base, **fields}))

    job("healthy")
    job("user-paused", paused=True, next_run_at=now - 3 * _DAY)
    job("switched-off", paused=True, auto_paused_reason="HUB_CAPTURE_ENABLE_SCHEDULER disabled (D80)")
    tell_stopped_collectors(store, now)
    assert not events

    job("overdue", next_run_at=now - 3 * _DAY)
    job("gave-up", paused=True, auto_paused_reason="auto-paused: 3 consecutive dispatch failures (last: boom)")
    job("failing", consecutive_failures=3)
    tell_stopped_collectors(store, now)
    assert [e["event"] for e in events] == ["collectors_not_running"] and events[0]["level"] == "error"
    assert events[0]["detail"]["jobs"] == ["failing", "gave-up", "overdue"]
    tell_stopped_collectors(store, now + 60_000)
    assert len(events) == 1  # the same state is not written to the ledger every minute

    monkeypatch.setenv("STACK_PROFILE", "dev")  # dev collects nothing: nothing is missing there
    tell_stopped_collectors(store, now + 2 * _DAY)
    assert len(events) == 1


def test_a_job_that_never_auto_pauses_still_alerts_when_it_keeps_failing(tmp_path, monkeypatch) -> None:
    """The evening job (scenario drafting, backups) is exempt from auto-pause by a huge threshold; that
    number decides when it stops running, never when the owner hears that it fails."""
    from src.scheduled_research.hub_calibration_jobs import EVENING_NEVER_AUTO_PAUSE
    from src.scheduled_research.missed_runs import tell_stopped_collectors

    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    now = 1_800_000_000_000
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    store.create(
        ScheduledResearchJob(
            id="evening", prompt="x", schedule=str(_DAY), next_run_at=now + _DAY, status=JobStatus.PENDING,
            created_at=0, last_run_at=now - _DAY, consecutive_failures=30,
            config={"job_type": "hub_evening_maintenance", "failure_threshold": EVENING_NEVER_AUTO_PAUSE},
        )
    )

    tell_stopped_collectors(store, now)

    assert [e["detail"]["jobs"] for e in events] == [["evening"]]


def test_the_watchdog_retries_owed_phone_alerts(monkeypatch) -> None:
    """A retry is otherwise tried only when some process reports something: after a restart, maybe never."""
    from src.trade import job_watchdog

    called: list[bool] = []
    monkeypatch.setattr(
        "trade_integrations.observability.issues.resend_unsent_phone_alerts", lambda: called.append(True)
    )
    monkeypatch.setattr(job_watchdog, "reconcile_all_job_stores", lambda: 0)
    for name in ("check_stop_watch", "send_day_reports", "check_collectors", "_hydrate_all"):
        monkeypatch.setattr(job_watchdog, name, lambda: None)

    class _OnePass:
        def __init__(self) -> None:
            self.passes = iter([False, True])

        def wait(self, _seconds) -> bool:
            return next(self.passes)

    monkeypatch.setattr(job_watchdog, "_watchdog_stop", _OnePass())
    job_watchdog._watchdog_loop(60)
    assert called == [True]


def test_a_job_that_succeeds_and_writes_nothing_is_raised(tmp_path, monkeypatch) -> None:
    from src.scheduled_research import missed_runs

    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    asked: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hub_freshness.jobs_writing_nothing",
        lambda hub_dir, succeeded: asked.append(succeeded) or ["snap"],
    )
    monkeypatch.setattr(missed_runs, "_silent", ((), 0))
    monkeypatch.setattr(missed_runs, "_told", ((), 0))
    now = 1_800_000_000_000
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    store.create(ScheduledResearchJob(
        id="snap", prompt="x", schedule=str(_DAY), next_run_at=now + _DAY, status=JobStatus.COMPLETED,
        created_at=0, config={"job_type": "oi_snapshot"}, last_run_at=now - 60_000,
    ))
    missed_runs.tell_stopped_collectors(store, now)
    assert asked == [{"snap": (now - 60_000) / 1000}]
    assert events[0]["detail"]["jobs"] == ["snap"] and "writes nothing" in events[0]["detail"]["message"]
    missed_runs.tell_stopped_collectors(store, now + 60_000)
    assert len(asked) == 1  # the hub is walked hourly, not every minute


def test_a_health_check_that_keeps_failing_is_raised(tmp_path, monkeypatch) -> None:
    """The stale-input alert is inside the factor health job: if that job stops, nothing else says so."""
    from src.scheduled_research import missed_runs

    monkeypatch.setenv("STACK_PROFILE", "release")
    events: list[dict] = []
    monkeypatch.setattr(
        "trade_integrations.observability.hooks.safe_emit",
        lambda module, event, **attrs: events.append({"event": event, **attrs}),
    )
    monkeypatch.setattr(missed_runs, "_silent", ((), 0))
    monkeypatch.setattr(missed_runs, "_told", ((), 0))
    now = 1_800_000_000_000
    store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    store.create(ScheduledResearchJob(
        id="factor-health", prompt="x", schedule=str(_DAY), next_run_at=now + _DAY, status=JobStatus.FAILED,
        created_at=0, config={"job_type": "factor_health"}, last_run_at=now - 60_000,
    ))
    missed_runs.tell_stopped_collectors(store, now)
    assert events[0]["detail"]["jobs"] == ["factor-health"]
    assert "health check keeps failing" in events[0]["detail"]["message"]
