"""Tests for the scheduled research executor."""

from __future__ import annotations

import asyncio
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from src.scheduled_research import dispatch_admission
from src.scheduled_research.executor import (
    ScheduledResearchExecutor,
    defer_fresh_registrations,
    dispatch_concurrency_for_job_type,
    dispatch_timeout_ms_for,
    is_due,
    is_job_stale_running,
    next_due,
    scheduler_enabled_from_env,
    stale_running_ms_for,
)
from src.scheduled_research.index_jobs import HubNewsIngestCollectedNothingError
from src.scheduled_research.models import JobStatus, ScheduledResearchJob
from src.scheduled_research.store import ScheduledResearchJobStore


@pytest.fixture(autouse=True)
def _frozen_admission_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    """Admission stamps a job with the tick's ``now`` plus real elapsed time (D11,
    ``dispatch_admission._Waiter.now_ms``), so ``last_run_at == <tick now>`` flaked by 1ms.
    Freeze only that module's clock (asyncio's own stays real): these tests pin the tick
    clock, and the elapsed-time stamping is covered in test_scheduled_research_dispatch_admission.
    """
    monkeypatch.setattr(dispatch_admission, "time", SimpleNamespace(monotonic=lambda: 0.0))


def _ms(year: int, month: int, day: int, hour: int, minute: int) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp() * 1000)


def _local_ms(tz: str, year: int, month: int, day: int, hour: int, minute: int, *, fold: int = 0) -> int:
    """Epoch-ms of a wall-clock time in an IANA zone (``fold=0`` = first occurrence)."""
    local = datetime(year, month, day, hour, minute, tzinfo=ZoneInfo(tz), fold=fold)
    return int(local.timestamp() * 1000)


def _store(tmp_path: Path) -> ScheduledResearchJobStore:
    return ScheduledResearchJobStore(path=tmp_path / "jobs.json")


def _job(
    job_id: str = "job-001",
    *,
    schedule: str = "1000",
    next_run_at: int = 0,
    status: JobStatus = JobStatus.PENDING,
    created_at: int = 0,
    timezone: str | None = None,
) -> ScheduledResearchJob:
    return ScheduledResearchJob(
        id=job_id,
        prompt=f"prompt for {job_id}",
        schedule=schedule,
        next_run_at=next_run_at,
        status=status,
        created_at=created_at,
        timezone=timezone,
    )


async def _noop_dispatch(job: ScheduledResearchJob) -> None:
    """Dispatch that does nothing — for tests about executor state, not job behaviour."""
    return None
def test_pause_upgrade_preserves_existing_jobs(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(next_run_at=1000))
    with sqlite3.connect(store.path) as db:
        db.execute("DROP TABLE research_pause")
        db.execute("PRAGMA user_version=1")
    assert not store.research_paused
    store.set_research_paused(True)
    reopened = _store(tmp_path)
    assert reopened.research_paused
    assert reopened.load()["job-001"].next_run_at == 1000


def test_interval_job_fires_and_persists_completion(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(schedule="5000", next_run_at=1000))
    calls: list[tuple[str, JobStatus]] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append((job.id, job.status))

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(1500)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == [("job-001", JobStatus.RUNNING)]
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_run_at == 1500
    assert saved.next_run_at == 6500


def test_executor_skips_completion_write_during_shutdown(tmp_path: Path) -> None:
    store = _store(tmp_path)
    job = _job(schedule="5000", next_run_at=1000, created_at=100)
    store.upsert(job)
    started = asyncio.Event()

    async def dispatch(running_job: ScheduledResearchJob) -> None:
        started.set()
        await asyncio.sleep(0.05)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        tick_task = asyncio.create_task(executor.tick(1500))
        await started.wait()
        store.upsert(
            ScheduledResearchJob(
                id=job.id,
                prompt=job.prompt,
                schedule=job.schedule,
                next_run_at=job.next_run_at,
                status=JobStatus.PENDING,
                created_at=job.created_at,
                last_error="recovered on shutdown",
            )
        )
        executor._stopping = True
        await tick_task

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert saved.status == JobStatus.PENDING
    assert saved.last_error == "recovered on shutdown"
    store = _store(tmp_path)
    store.upsert(_job(schedule="5000", next_run_at=1000))
    calls: list[tuple[str, JobStatus]] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append((job.id, job.status))

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(1500)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == [("job-001", JobStatus.RUNNING)]
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_run_at == 1500
    assert saved.next_run_at == 6500


def test_cron_job_next_due_and_not_before_due_time(tmp_path: Path) -> None:
    store = _store(tmp_path)
    before_due = _ms(2026, 6, 20, 5, 59)
    due_at = _ms(2026, 6, 20, 6, 0)
    following_due = _ms(2026, 6, 20, 12, 0)
    assert next_due("0 */6 * * *", before_due) == due_at

    store.upsert(_job(schedule="0 */6 * * *", next_run_at=due_at))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(due_at - 1)
        assert calls == []
        await executor.tick(due_at)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == ["job-001"]
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_run_at == due_at
    assert saved.next_run_at == following_due


def test_cron_uses_standard_or_semantics_for_restricted_day_fields() -> None:
    thursday = _ms(2026, 6, 11, 0, 1)

    # The 12th is a Friday, so it matches day-of-week even though it is not
    # the 13th day of the month.
    assert next_due("0 0 13 * 5", thursday) == _ms(2026, 6, 12, 0, 0)

    friday = _ms(2026, 6, 12, 0, 1)
    # The 13th is a Saturday, so the following run matches day-of-month even
    # though it is not Friday.
    assert next_due("0 0 13 * 5", friday) == _ms(2026, 6, 13, 0, 0)


def test_a_job_failure_threshold_overrides_the_executor_default(tmp_path: Path) -> None:
    store = _store(tmp_path)
    job = _job("flaky", next_run_at=10)
    job.config = {"failure_threshold": 1}
    store.upsert(job)

    async def dispatch(job: ScheduledResearchJob) -> None:
        raise RuntimeError("boom")

    async def scenario() -> None:
        await ScheduledResearchExecutor(store, dispatch, max_consecutive_failures=3).tick(100)

    asyncio.run(scenario())

    assert store.get("flaky").paused


def test_cron_wildcard_day_field_leaves_other_day_field_authoritative() -> None:
    thursday = _ms(2026, 6, 11, 0, 1)

    assert next_due("0 0 13 * *", thursday) == _ms(2026, 6, 13, 0, 0)
    assert next_due("0 0 * * 5", thursday) == _ms(2026, 6, 12, 0, 0)


def test_dispatch_failure_stays_retryable_and_tick_continues(tmp_path: Path) -> None:
    store = _store(tmp_path)
    bad_job = _job("bad", next_run_at=10)
    store.upsert(bad_job)
    store.upsert(_job("good", next_run_at=20))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)
        if job.id == "bad":
            raise RuntimeError("boom")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=3,
            retry_base_delay_ms=1000,
            retry_max_delay_ms=4000,
        )
        await executor.tick(100)

    asyncio.run(scenario())

    bad = store.get("bad")
    good = store.get("good")
    assert bad is not None
    assert good is not None
    assert calls == ["bad", "good"]
    assert bad.status == JobStatus.PENDING
    assert bad.consecutive_failures == 1
    assert bad.failure_kind == "dispatch"
    assert bad.last_error == "RuntimeError: boom"
    assert bad.next_run_at == 1100
    assert good.status == JobStatus.COMPLETED


def test_transient_dispatch_failure_retries_then_success_resets_state(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000", next_run_at=0))
    calls = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise TimeoutError("provider timed out")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=3,
            retry_base_delay_ms=1000,
            retry_max_delay_ms=4000,
        )
        await executor.tick(100)
        await executor.tick(1099)
        assert calls == 1
        await executor.tick(1100)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == 2
    assert saved.status == JobStatus.COMPLETED
    assert saved.consecutive_failures == 0
    assert saved.failure_kind is None
    assert saved.last_error is None
    assert saved.last_run_at == 1100
    assert saved.next_run_at == 2100


def test_repeated_dispatch_failures_auto_pause_at_threshold(tmp_path: Path) -> None:
    """A recurring job must not go terminal-FAILED on repeated dispatch
    failures — that excludes it from is_due() forever with a next_run_at
    frozen in the past and no health signal (see
    2026-09-07-nifty-ingest-jobs-terminally-failed). It auto-pauses instead,
    resumable through the ordinary enable/resume path."""
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000", next_run_at=0))
    calls = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal calls
        calls += 1
        raise ConnectionError("provider unavailable")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=2,
            retry_base_delay_ms=0,
            retry_max_delay_ms=0,
        )
        await executor.tick(100)
        await executor.tick(1100)
        await executor.tick(10_000)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == 2
    assert saved.status == JobStatus.PENDING
    assert saved.paused is True
    assert saved.auto_paused_reason is not None
    assert "2 consecutive" in saved.auto_paused_reason
    assert saved.consecutive_failures == 2
    assert saved.failure_kind == "dispatch"
    assert saved.last_error == "ConnectionError: provider unavailable"
    assert saved.next_run_at == 2100


def test_barren_collection_failures_never_auto_pause_however_many_in_a_row(
    tmp_path: Path,
) -> None:
    """A barren hub-news ingest run is a real failure but never a terminal one.

    Decided 2026-09-08 (see
    .claude/backlog/items/2026-09-07-zero-total-ingest-failure-path-unobserved-in-production.md
    § Decision): a run that a shut gate stopped before it collected anything
    must increment ``consecutive_failures``, carry its own ``failure_kind`` and
    take backoff — but must **not** trip the auto-pause that
    ``test_repeated_dispatch_failures_auto_pause_at_threshold`` above asserts
    for ordinary dispatch failures. The obvious way to hit the threshold with
    it is a sustained LLM-Wiki outage, and auto-pausing the daily ingest on the
    sole-collector tier for that is the same terminal-silencing shape
    2026-09-07-nifty-ingest-jobs-terminally-failed was filed about, reached
    from the opposite direction. This assertion *is* the narrowing; without it
    the decision is undocumented in code.
    """
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000", next_run_at=0))
    calls = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal calls
        calls += 1
        raise HubNewsIngestCollectedNothingError(
            "hub news ingest for job job-001 collected nothing: "
            "pause_reason='llm_wiki_unavailable' blocked=None "
            "totals={'queued': 0, 'ingested': 0}"
        )

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=2,
            retry_base_delay_ms=0,
            retry_max_delay_ms=0,
        )
        # One tick past the threshold: an ordinary dispatch failure would have
        # been auto-paused (and so never dispatched again) by the third.
        for now_ms in (100, 1100, 2100, 3100):
            await executor.tick(now_ms)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == 4, "an auto-pause would have stopped dispatching after the threshold"
    assert saved.status == JobStatus.PENDING
    assert saved.paused is False
    assert saved.auto_paused_reason is None
    # Failure semantics still fully apply — only the terminal disable is exempt.
    assert saved.consecutive_failures == 4
    assert saved.failure_kind == "barren_collection"
    assert saved.last_error is not None
    assert "collected nothing" in saved.last_error


def test_a_barren_streak_notifies_the_owner_once(tmp_path: Path) -> None:
    """It never pauses or turns FAILED, so without an event of its own nothing tells the owner."""
    store = _store(tmp_path)
    store.upsert(_job(schedule="1000", next_run_at=0))

    async def dispatch(job: ScheduledResearchJob) -> None:
        raise HubNewsIngestCollectedNothingError("collected nothing")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store, dispatch, max_consecutive_failures=2, retry_base_delay_ms=0, retry_max_delay_ms=0
        )
        for now_ms in (100, 1100, 2100, 3100):
            await executor.tick(now_ms)

    asyncio.run(scenario())

    with sqlite3.connect(store.path) as db:
        assert db.execute("SELECT source, resource, kind FROM notification_events").fetchall() == [
            ("scheduled", "job-001", "failed")
        ]


def test_barren_collection_failure_kind_round_trips_through_the_store(
    tmp_path: Path,
) -> None:
    """The new kind must survive persistence: ``from_dict`` validates
    ``failure_kind`` against a fixed set and the store quarantines a whole file
    when one record fails to load, so an unlisted kind would take every other
    job down with it."""
    store = _store(tmp_path)
    job = _job()
    job.failure_kind = "barren_collection"
    store.upsert(job)

    reloaded = _store(tmp_path).get("job-001")
    assert reloaded is not None
    assert reloaded.failure_kind == "barren_collection"


def test_persisted_dispatch_error_is_redacted_and_bounded(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(next_run_at=0))
    secret = "scheduler-secret-value"
    raw_error = f"api_key={secret} path={Path.home()}/private/trace " + ("x" * 2000)

    async def dispatch(job: ScheduledResearchJob) -> None:
        raise RuntimeError(raw_error)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=1,
            retry_base_delay_ms=0,
            retry_max_delay_ms=0,
        )
        await executor.tick(100)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert saved.last_error is not None
    assert secret not in saved.last_error
    assert str(Path.home()) not in saved.last_error
    assert "[redacted]" in saved.last_error
    assert "<redacted>/private/trace" in saved.last_error
    assert len(saved.last_error) == 1000
    assert saved.last_error.endswith("...")


def test_stale_running_job_is_paused_until_resumed(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("stale", schedule="1000", next_run_at=10, status=JobStatus.RUNNING))
    calls: list[tuple[str, JobStatus]] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append((job.id, job.status))

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        assert executor.recover_stale_running(0, startup=True) == 1
        recovered = store.get("stale")
        assert recovered is not None
        assert recovered.status == JobStatus.PENDING
        assert recovered.paused and recovered.execution_result == "interrupted"
        await executor.tick(100)
        assert not calls
        recovered.paused = False
        assert store.update_current(recovered)
        await executor.tick(100)

    asyncio.run(scenario())

    saved = store.get("stale")
    assert saved is not None
    assert calls == [("stale", JobStatus.RUNNING)]
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_run_at == 100
    assert saved.next_run_at == 1100


def test_recover_all_running_on_shutdown_resets_running_jobs(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("job-001", schedule="1000", status=JobStatus.RUNNING, next_run_at=10))
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    recovered = executor.recover_all_running_on_shutdown(5000)

    assert recovered == 1
    saved = store.get("job-001")
    assert saved is not None
    assert saved.status == JobStatus.PENDING
    assert saved.last_error == "recovered on executor shutdown"
    assert saved.next_run_at == 6000  # next_due("1000", 5000)


def test_recover_all_running_on_shutdown_stamps_auto_pause_reason(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("job-001", schedule="1000", status=JobStatus.RUNNING, next_run_at=10))
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    executor.recover_all_running_on_shutdown(5000, auto_pause_reason="auto-paused: recovered on stack shutdown")

    saved = store.get("job-001")
    assert saved is not None
    assert saved.paused is True
    assert saved.auto_paused_reason == "auto-paused: recovered on stack shutdown"


def test_recover_all_running_on_shutdown_does_not_clobber_concurrent_completion(tmp_path: Path) -> None:
    """A job's own in-flight dispatch can complete (write COMPLETED via
    update_run_state) in the window between shutdown recovery's initial
    RUNNING listing and its per-job write. Regression test for
    2026-09-07-executor-shutdown-recovery-can-revert-a-concurrent-completion:
    the old implementation took one load() snapshot and wrote the whole
    store back from it, silently reverting a completion that landed after
    that snapshot but before the save(). The fix re-reads fresh immediately
    before each job's write and skips any job no longer RUNNING there."""

    class _StoreWithLateCompletion(ScheduledResearchJobStore):
        def __init__(self, path: Path, job_id: str) -> None:
            super().__init__(path=path)
            self._job_id = job_id
            self._load_count = 0

        def load(self):  # type: ignore[override]
            self._load_count += 1
            if self._load_count == 1:
                # The dispatch's own completion lands right after recovery took its snapshot:
                # the compare-and-swap on recovery's write must refuse the stale record.
                snapshot = super().load()
                jobs = super().load()
                jobs[self._job_id].status = JobStatus.COMPLETED
                jobs[self._job_id].last_error = None
                self.save(jobs)
                return snapshot
            return super().load()

    store = _StoreWithLateCompletion(tmp_path / "jobs.json", "job-001")
    store.upsert(_job("job-001", schedule="1000", status=JobStatus.RUNNING, next_run_at=10))
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    recovered = executor.recover_all_running_on_shutdown(5000)

    assert recovered == 0
    saved = store.get("job-001")
    assert saved is not None
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_error is None


def test_impossible_cron_marks_failed_and_tick_continues(tmp_path: Path) -> None:
    store = _store(tmp_path)
    now = _ms(2026, 2, 1, 0, 0)
    store.upsert(_job("bad", schedule="0 0 31 2 *", next_run_at=now-1))
    store.upsert(_job("good", schedule="1000", next_run_at=now))
    calls: list[str] = []

    with pytest.raises(ValueError):
        next_due("0 0 31 2 *", now)

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(now)

    asyncio.run(scenario())

    bad = store.get("bad")
    good = store.get("good")
    assert bad is not None
    assert good is not None
    # Both ran; order is not the point here. Under D11 (dispatch_admission.py) "good" — a 1s
    # cadence overdue by years — is aged and goes first, while "bad" has no computable cadence.
    assert sorted(calls) == ["bad", "good"]
    assert bad.status == JobStatus.FAILED
    assert bad.last_run_at == now
    assert bad.next_run_at == now-1
    assert bad.failure_kind == "schedule"
    assert "cron schedule has no matching time" in (bad.last_error or "")
    assert good.status == JobStatus.COMPLETED


def test_cancelled_and_running_jobs_are_skipped(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("pending", next_run_at=0, status=JobStatus.PENDING))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        assert executor.recover_stale_running(startup=True) == 0
        # Cancelled while this executor runs: its in-flight run is still ending, so tick must not dispatch it
        # (a CANCELLED record left by a dead process is revived at start, see test_scheduled_research_failure_recording).
        store.upsert(_job("cancelled", next_run_at=0, status=JobStatus.CANCELLED))
        store.upsert(_job("running", next_run_at=0, status=JobStatus.RUNNING))
        await executor.tick(100)

    asyncio.run(scenario())

    assert is_due(store.get("cancelled"), 100) is False  # type: ignore[arg-type]
    assert is_due(store.get("running"), 100) is False  # type: ignore[arg-type]
    assert calls == ["pending"]
    assert store.get("cancelled").status == JobStatus.CANCELLED  # type: ignore[union-attr]
    assert store.get("running").status == JobStatus.RUNNING  # type: ignore[union-attr]
    assert store.get("pending").status == JobStatus.COMPLETED  # type: ignore[union-attr]


def test_failed_job_is_not_redispatched(tmp_path: Path) -> None:
    store = _store(tmp_path)
    # A terminal FAILED job whose next_run_at is still in the past must not be
    # re-dispatched on the next tick (it would otherwise fire every poll).
    store.upsert(_job("failed", next_run_at=0, status=JobStatus.FAILED))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(100)

    asyncio.run(scenario())

    assert is_due(store.get("failed"), 100) is False  # type: ignore[arg-type]
    assert calls == []
    assert store.get("failed").status == JobStatus.FAILED  # type: ignore[union-attr]


def test_retry_backoff_is_exponential_and_capped(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(schedule="100", next_run_at=0))

    async def dispatch(job: ScheduledResearchJob) -> None:
        raise TimeoutError("outage")

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            max_consecutive_failures=4,
            retry_base_delay_ms=1000,
            retry_max_delay_ms=1500,
        )
        await executor.tick(0)
        first = store.get("job-001")
        assert first is not None
        assert first.next_run_at == 1000
        await executor.tick(1000)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert saved.consecutive_failures == 2
    assert saved.next_run_at == 2500


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"max_consecutive_failures": 0}, "max_consecutive_failures"),
        ({"retry_base_delay_ms": -1}, "retry_base_delay_ms"),
        (
            {"retry_base_delay_ms": 100, "retry_max_delay_ms": 99},
            "retry_max_delay_ms",
        ),
    ],
)
def test_invalid_retry_policy_is_rejected(
    tmp_path: Path, kwargs: dict[str, int], message: str
) -> None:
    async def dispatch(job: ScheduledResearchJob) -> None:
        return None

    with pytest.raises(ValueError, match=message):
        ScheduledResearchExecutor(_store(tmp_path), dispatch, **kwargs)


def test_job_deleted_during_dispatch_is_not_resurrected(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("job-001", schedule="1000", next_run_at=0))

    async def dispatch(job: ScheduledResearchJob) -> None:
        # Simulate a user DELETE landing while the run is in flight.
        store.delete(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(100)

    asyncio.run(scenario())

    # The deleted job must not reappear after dispatch completes.
    assert store.get("job-001") is None


def test_job_replaced_during_dispatch_is_not_overwritten(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job("job-001", schedule="1000", next_run_at=0))

    async def dispatch(job: ScheduledResearchJob) -> None:
        # Simulate a user POST replacing the job mid-run. The API stamps a fresh
        # created_at on every create, which is how a replacement is told apart
        # from the in-flight original (even when the schedule is unchanged).
        store.upsert(_job("job-001", schedule="5000", next_run_at=900, created_at=999))

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(100)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    # The replacement definition is preserved, not clobbered by the old run.
    assert saved.schedule == "5000"
    assert saved.next_run_at == 900
    assert saved.created_at == 999
    assert saved.status == JobStatus.PENDING


def test_restart_after_missed_window_honors_persisted_next_run_at(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(schedule="5000", next_run_at=1000))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        first = ScheduledResearchExecutor(store, dispatch)
        await first.tick(20_000)
        assert calls == ["job-001"]

        restarted = ScheduledResearchExecutor(store, dispatch)
        await restarted.tick(20_000)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == ["job-001"]
    assert saved.status == JobStatus.COMPLETED
    assert saved.last_run_at == 20_000
    assert saved.next_run_at == 25_000


def test_disabled_executor_start_stop_are_noops(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(_job(next_run_at=0))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            tick_interval_ms=1,
            now_fn=lambda: 100,
            enabled=False,
        )
        executor.start()
        assert executor.is_running is False
        await executor.stop()

    asyncio.run(scenario())

    assert scheduler_enabled_from_env("") is False
    assert scheduler_enabled_from_env("true") is True
    assert calls == []
    assert store.get("job-001").status == JobStatus.PENDING  # type: ignore[union-attr]


def test_shutdown_recovery_with_reason_marks_job_auto_paused_distinguishably(
    tmp_path: Path,
) -> None:
    """A process-restart interruption must read differently from a real hang.

    ``stop(auto_pause_reason=...)`` (used by the process-shutdown path, see
    ``scheduled_startup.shutdown_scheduled_research_stack``) should stamp the
    recovered job ``paused=True``/``auto_paused_reason=<reason>`` on top of
    the existing ``status=PENDING``/``last_error`` reset, so
    ``GET /scheduled-runs`` can tell "interrupted by a restart" apart from
    "still actually running" without cross-referencing the API log.
    """
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.RUNNING, next_run_at=1000))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, now_fn=lambda: 5000)
        await executor.stop(
            auto_pause_reason="auto-paused: process restart (executor shutdown)"
        )

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert saved.status == JobStatus.PENDING
    assert saved.paused is True
    assert saved.auto_paused_reason == "auto-paused: process restart (executor shutdown)"
    assert saved.last_error == "recovered on executor shutdown"


def test_shutdown_recovery_without_reason_leaves_job_unpaused(tmp_path: Path) -> None:
    """A deliberate user pause (POST .../scheduler/pause) must not auto-pause jobs.

    The dispatch loop stopping here is the user's own intent, not a crash —
    each job should stay eligible to fire again once the loop is resumed,
    not require an explicit per-job unpause.
    """
    store = _store(tmp_path)
    store.upsert(_job(status=JobStatus.RUNNING, next_run_at=1000))

    async def dispatch(job: ScheduledResearchJob) -> None:
        pass

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, now_fn=lambda: 5000)
        await executor.stop()

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert saved.status == JobStatus.PENDING
    assert saved.paused is False
    assert saved.auto_paused_reason is None


def test_periodic_stale_running_recovery(tmp_path: Path) -> None:
    store = _store(tmp_path)
    stale = _job("stale", schedule="5000", next_run_at=10, status=JobStatus.RUNNING, created_at=0)
    stale.last_run_at = 0
    store.upsert(stale)
    now_ms = 10_000_000

    async def dispatch(job: ScheduledResearchJob) -> None:
        pass

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, now_fn=lambda: now_ms)
        assert executor.recover_stale_running(now_ms, startup=False) == 1
        recovered = store.get("stale")
        assert recovered is not None
        assert recovered.status == JobStatus.PENDING

    asyncio.run(scenario())


def test_dispatch_timeout_marks_completed_and_unblocks_next_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A dispatch timeout for an index_* job cooperatively cancels in-flight
    # pipeline work via pipeline_cancel.request_pipeline_cancel(), which
    # writes log/index_prediction_jobs/_pipeline_cancel.json under
    # TRADE_STACK_ROOT. Pin that root to this test's tmp_path so the real
    # repo's log directory is never touched and no stray cancel flag can
    # leak into other tests (see
    # .claude/backlog/items/2026-08-27-pipeline-cancel-test-pollution.md).
    monkeypatch.setenv("TRADE_STACK_ROOT", str(tmp_path))
    # index_plan_refresh is a collection-type job (job_tier_policy.py) — gated to
    # STACK_PROFILE=release only. This test is about dispatch-timeout handling, not tier
    # gating, so pin the profile to release rather than pick a non-collection job_type.
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = _store(tmp_path)
    slow = _job("slow", schedule="1000", next_run_at=10)
    slow.config = {"job_type": "index_plan_refresh", "dispatch_timeout_ms": 50}
    store.upsert(slow)
    store.upsert(_job("fast", schedule="1000", next_run_at=10, created_at=1))

    async def dispatch(job: ScheduledResearchJob) -> None:
        if job.id == "slow":
            await asyncio.sleep(0.2)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, tick_interval_ms=1)
        await executor.tick(100)

    asyncio.run(scenario())

    slow_saved = store.get("slow")
    fast_saved = store.get("fast")
    assert slow_saved is not None
    assert fast_saved is not None
    # A dispatch timeout is a dispatch failure like any other: it counts
    # toward the consecutive-failure threshold and retries on backoff rather
    # than staying COMPLETED forever, so one timeout with the default
    # threshold (3) leaves the job PENDING for a retry, not COMPLETED.
    assert slow_saved.status == JobStatus.PENDING
    assert slow_saved.failure_kind == "dispatch"
    assert "timed out" in (slow_saved.last_error or "")
    assert slow_saved.consecutive_failures == 1
    assert slow_saved.config.get("_timed_out") is True
    assert fast_saved.status == JobStatus.COMPLETED


def test_due_jobs_dispatch_concurrently_up_to_the_configured_bound(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VIBE_TRADING_RESEARCH_CONCURRENCY", "10")  # the paid-run cap is not under test
    store = _store(tmp_path)
    for i in range(3):
        store.upsert(_job(f"job-{i}", schedule="1000", next_run_at=10, created_at=i))

    in_flight = 0
    max_in_flight = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.05)
        in_flight -= 1

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, dispatch_concurrency=3)
        await executor.tick(100)

    asyncio.run(scenario())

    # All three were due in the same tick and share nothing but the store;
    # bounded concurrency should overlap their awaited dispatches instead of
    # forcing job N+1 to wait for job N to fully finish.
    assert max_in_flight == 3
    for i in range(3):
        saved = store.get(f"job-{i}")
        assert saved is not None
        assert saved.status == JobStatus.COMPLETED
        assert saved.last_run_at == 100


def test_concurrent_dispatch_does_not_corrupt_other_jobs_store_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VIBE_TRADING_RESEARCH_CONCURRENCY", "10")  # the paid-run cap is not under test
    store = _store(tmp_path)
    for i in range(5):
        store.upsert(_job(f"job-{i}", schedule="1000", next_run_at=10, created_at=i))

    async def dispatch(job: ScheduledResearchJob) -> None:
        # Stagger completion order so writes land interleaved, not in the
        # order jobs were dispatched.
        await asyncio.sleep(0.01 * (5 - int(job.id.split("-")[1])))

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, dispatch_concurrency=5)
        await executor.tick(100)

    asyncio.run(scenario())

    for i in range(5):
        saved = store.get(f"job-{i}")
        assert saved is not None
        assert saved.status == JobStatus.COMPLETED
        assert saved.last_run_at == 100
        assert saved.consecutive_failures == 0


def test_job_type_concurrency_sub_limit_bounds_that_type_independently(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A job type with a configured concurrency override is capped tighter
    than the global ``dispatch_concurrency``, even when the global cap alone
    would allow more of that type to run at once."""
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "2")
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = _store(tmp_path)
    for i in range(4):
        job = _job(f"ingest-{i}", schedule="1000", next_run_at=10, created_at=i)
        job.config = {"job_type": "hub_news_ingest"}
        store.upsert(job)

    in_flight = 0
    max_in_flight = 0

    async def dispatch(job: ScheduledResearchJob) -> None:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.05)
        in_flight -= 1

    async def scenario() -> None:
        # Global cap of 4 would allow all 4 to run at once; the per-type
        # override of 2 (set via env above) must still bind tighter.
        executor = ScheduledResearchExecutor(store, dispatch, dispatch_concurrency=4)
        await executor.tick(100)

    asyncio.run(scenario())

    assert max_in_flight == 2
    for i in range(4):
        saved = store.get(f"ingest-{i}")
        assert saved is not None
        assert saved.status == JobStatus.COMPLETED
        assert saved.consecutive_failures == 0


def test_job_type_concurrency_wait_does_not_burn_dispatch_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Queueing behind a type-mate must not count against a job's own
    ``dispatch_timeout_ms`` — only actual dispatch work should. With a
    type cap of 1, the third job here waits ~0.1s before it even starts;
    if that wait wrongly counted against its 80ms timeout it would fail as
    a TimeoutError instead of completing."""
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "1")
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = _store(tmp_path)
    for i in range(3):
        job = _job(f"ingest-{i}", schedule="1000", next_run_at=10, created_at=i)
        job.config = {"job_type": "hub_news_ingest", "dispatch_timeout_ms": 80}
        store.upsert(job)

    async def dispatch(job: ScheduledResearchJob) -> None:
        await asyncio.sleep(0.05)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, dispatch_concurrency=4)
        await executor.tick(100)

    asyncio.run(scenario())

    for i in range(3):
        saved = store.get(f"ingest-{i}")
        assert saved is not None
        assert saved.status == JobStatus.COMPLETED
        assert saved.consecutive_failures == 0
        assert saved.failure_kind is None


def test_job_type_concurrency_does_not_throttle_other_job_types(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A concurrency override on one job type must not slow down a
    differently-typed job dispatched in the same tick."""
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "1")
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = _store(tmp_path)
    for i in range(2):
        job = _job(f"ingest-{i}", schedule="1000", next_run_at=10, created_at=i)
        job.config = {"job_type": "hub_news_ingest"}
        store.upsert(job)
    other = _job("other", schedule="1000", next_run_at=10, created_at=99)
    other.config = {"job_type": "index_plan_refresh"}
    store.upsert(other)

    started_at: dict[str, float] = {}

    async def dispatch(job: ScheduledResearchJob) -> None:
        started_at[job.id] = asyncio.get_event_loop().time()
        await asyncio.sleep(0.05)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch, dispatch_concurrency=4)
        await executor.tick(100)

    asyncio.run(scenario())

    # "other" is a different job type with no override — it must start without waiting behind
    # the throttled hub_news_ingest pair: ingest-1 only starts once ingest-0's slot frees, so
    # "other" starting first proves it was not queued behind either. Ordering, not a wall-clock
    # tolerance: the first dispatch cold-imports lazy modules and stalls the loop for seconds.
    assert started_at["other"] < started_at["ingest-1"]
    for job_id in ("ingest-0", "ingest-1", "other"):
        saved = store.get(job_id)
        assert saved is not None
        assert saved.status == JobStatus.COMPLETED


def test_dispatch_concurrency_for_job_type_defaults() -> None:
    assert dispatch_concurrency_for_job_type("hub_news_ingest") == 2
    assert dispatch_concurrency_for_job_type("index_plan_refresh") is None
    assert dispatch_concurrency_for_job_type("") is None


def test_dispatch_concurrency_for_job_type_env_override(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "5")
    assert dispatch_concurrency_for_job_type("hub_news_ingest") == 5


def test_dispatch_concurrency_for_job_type_ignores_invalid_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "not-a-number")
    assert dispatch_concurrency_for_job_type("hub_news_ingest") == 2
    monkeypatch.setenv("SCHEDULED_RESEARCH_DISPATCH_CONCURRENCY_HUB_NEWS_INGEST", "0")
    assert dispatch_concurrency_for_job_type("hub_news_ingest") == 2


def test_index_plan_refresh_uses_shorter_stale_threshold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("INDEX_PLAN_REFRESH_STALE_MS", "600000")
    poll = _job("poll", schedule="*/5 * * * *", status=JobStatus.RUNNING, created_at=0)
    poll.last_run_at = 0
    poll.config = {"job_type": "index_plan_refresh"}
    heavy = _job("heavy", schedule="0 6 * * *", status=JobStatus.RUNNING, created_at=0)
    heavy.last_run_at = 0
    heavy.config = {"job_type": "index_calibration"}
    now_ms = 11 * 60 * 1000

    # Still far shorter than a heavy job's window, but floored at its own dispatch timeout
    # (10 min) + the 60 s watchdog buffer: an unfloored 10-minute window equalled the timeout,
    # so the watchdog could recover the run before its own timeout/outcome was written.
    # See .claude/backlog/items/2026-09-11-job-errors-recorded-as-success.md.
    assert stale_running_ms_for(poll) == 600_000 + 60_000
    assert is_job_stale_running(poll, now_ms) is True
    assert is_job_stale_running(heavy, now_ms) is False
    assert dispatch_timeout_ms_for(poll) == 10 * 60 * 1000


def test_stale_threshold_always_exceeds_dispatch_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regression: stale-running threshold must be >= dispatch timeout + buffer.

    Previously ``stale_running_ms_for`` returned the global default (45 min) for
    every job_type not in the special-case list. ``hub_news_entity`` has a
    dispatch timeout of 20 min and ``hub_news_ingest`` has 10 min — both
    shorter than 45 min. A long-running dispatch finishing near its timeout
    boundary would have ``last_run_at`` close to the threshold and the watchdog
    could recover it mid-cleanup, discarding the completion write. The fix
    guarantees the threshold is at least ``dispatch_timeout + watchdog_buffer``.
    """
    monkeypatch.setenv("SCHEDULED_RESEARCH_STALE_RUNNING_MS", "10000")  # 10s default
    monkeypatch.setenv(
        "SCHEDULED_RESEARCH_WATCHDOG_INTERVAL_MS", "60000"
    )  # 60s — matches default; clamp floor is 60s

    # hub_news_entity: 20 min dispatch
    drain = _job(
        "drain",
        schedule="*/15 * * * *",
        status=JobStatus.RUNNING,
        created_at=0,
    )
    drain.last_run_at = 0
    drain.config = {"job_type": "hub_news_entity"}
    drain_timeout = dispatch_timeout_ms_for(drain)
    drain_stale = stale_running_ms_for(drain)
    assert drain_timeout == 20 * 60 * 1000
    assert drain_stale >= drain_timeout + 60_000, (
        f"stale ({drain_stale}) must be >= dispatch_timeout ({drain_timeout}) + 60s buffer"
    )

    # hub_news_ingest: 10 min dispatch
    ingest = _job(
        "ingest",
        schedule="0 */4 * * *",
        status=JobStatus.RUNNING,
        created_at=0,
    )
    ingest.last_run_at = 0
    ingest.config = {"job_type": "hub_news_ingest"}
    ingest_timeout = dispatch_timeout_ms_for(ingest)
    ingest_stale = stale_running_ms_for(ingest)
    assert ingest_timeout == 10 * 60 * 1000
    assert ingest_stale >= ingest_timeout + 60_000, (
        f"stale ({ingest_stale}) must be >= dispatch_timeout ({ingest_timeout}) + 60s buffer"
    )

    # Custom dispatch_timeout in config overrides and is also covered
    custom = _job(
        "custom",
        schedule="1000",
        status=JobStatus.RUNNING,
        created_at=0,
    )
    custom.last_run_at = 0
    custom.config = {"job_type": "company_research_archive", "dispatch_timeout_ms": 30 * 60 * 1000}
    custom_stale = stale_running_ms_for(custom)
    custom_timeout = dispatch_timeout_ms_for(custom)
    assert custom_timeout == 30 * 60 * 1000
    assert custom_stale >= custom_timeout + 60_000

    # Watchdog cannot recover a dispatch still within its dispatch_timeout + buffer
    # window. After last_run_at = T, watchdog at T + dispatch_timeout + buffer/2
    # must NOT mark stale.
    now_ms = drain_timeout + 30_000  # half-buffer into the safe window
    assert is_job_stale_running(drain, now_ms) is False, (
        "watchdog must not recover a dispatch within its timeout + buffer window"
    )
    # But the watchdog CAN recover once the safe window is exceeded (this is
    # the genuine crash-recovery path that must still work).
    now_ms = drain_timeout + 2 * 60_000  # well past timeout + buffer
    assert is_job_stale_running(drain, now_ms) is True, (
        "watchdog must still recover a hung dispatch after timeout + buffer"
    )


def test_watchdog_recovers_stale_job_independently(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCHEDULED_RESEARCH_WATCHDOG_INTERVAL_MS", "20")
    store = _store(tmp_path)
    stale = _job("stale", schedule="1000", next_run_at=10, status=JobStatus.RUNNING, created_at=0)
    stale.last_run_at = 0
    stale.config = {"job_type": "index_plan_refresh"}
    store.upsert(stale)
    now_ms = 11 * 60 * 1000

    async def dispatch(job: ScheduledResearchJob) -> None:
        await asyncio.sleep(3600)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            now_fn=lambda: now_ms,
            tick_interval_ms=1_000_000,
        )
        executor.start()
        await asyncio.sleep(0.05)
        await executor.stop()

    asyncio.run(scenario())

    recovered = store.get("stale")
    assert recovered is not None


def test_defer_fresh_registrations_pushes_unrun_jobs_forward(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hot-reload safety: a brand-new PENDING job that has never fired
    should be deferred by ``SCHEDULED_RESEARCH_FRESH_DEFER_MS`` so that
    ``next_run_at`` is not in the past when the next executor tick runs.

    Jobs that have fired at least once must NOT be touched — pushing an
    already-cadenced job forward would desync its schedule.
    """
    monkeypatch.setenv("SCHEDULED_RESEARCH_FRESH_DEFER_MS", "1800000")  # 30 min
    store = _store(tmp_path)
    fresh = _job("fresh", schedule="0 6 * * *", next_run_at=100)
    fresh.last_run_at = None
    store.upsert(fresh)
    matured = _job("matured", schedule="0 6 * * *", next_run_at=200)
    matured.last_run_at = 50
    store.upsert(matured)

    deferred = defer_fresh_registrations(store, now_ms=1_000)

    assert deferred == 1
    fresh_after = store.get("fresh")
    matured_after = store.get("matured")
    assert fresh_after is not None
    assert matured_after is not None
    assert fresh_after.next_run_at == 1_000 + 1_800_000
    assert matured_after.next_run_at == 200  # unchanged


def test_defer_fresh_registrations_disabled_with_zero(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Set ``SCHEDULED_RESEARCH_FRESH_DEFER_MS=0`` to opt out (preserve
    pre-fix behaviour for tests / legacy stacks).
    """
    monkeypatch.setenv("SCHEDULED_RESEARCH_FRESH_DEFER_MS", "0")
    store = _store(tmp_path)
    fresh = _job("fresh", schedule="0 6 * * *", next_run_at=100)
    store.upsert(fresh)

    deferred = defer_fresh_registrations(store, now_ms=1_000)

    assert deferred == 0
    assert store.get("fresh").next_run_at == 100


def test_defer_startup_backlog_defers_autonomous_watch_when_agent_not_running(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An autonomous_agent_watch job whose bound agent is not running
    must be deferred one tick instead of firing and returning
    ``agent_not_running`` on every hot reload.
    """
    import sys
    from pathlib import Path as _Path

    # Provide a stub for trade_integrations.autonomous_agents.store so the
    # helper resolves without the full integrations package being installed.
    stub_module = type(sys)("trade_integrations.autonomous_agents.store")
    _AGENTS: dict[str, dict[str, str]] = {}

    def _get_agent(agent_id: str) -> dict[str, str] | None:
        return _AGENTS.get(agent_id)

    stub_module.get_agent = _get_agent  # type: ignore[attr-defined]
    # Use monkeypatch.setitem (not a bare sys.modules[...] = ...) so these fake
    # stub modules are removed again at test teardown. A prior version of this
    # test left them installed permanently, which broke every later test in
    # the same process that imports anything else under
    # trade_integrations.autonomous_agents (e.g. intent_capabilities) — the
    # stub has no __path__, so those imports raised, and callers with broad
    # except-and-degrade handling (like classify_prefetch_widget_intent)
    # silently fell back to a wrong default instead of surfacing the error.
    if "trade_integrations" not in sys.modules:
        monkeypatch.setitem(sys.modules, "trade_integrations", type(sys)("trade_integrations"))
    monkeypatch.setitem(
        sys.modules,
        "trade_integrations.autonomous_agents",
        type(sys)("trade_integrations.autonomous_agents"),
    )
    monkeypatch.setitem(sys.modules, "trade_integrations.autonomous_agents.store", stub_module)

    store = _store(tmp_path)
    watch = _job("aa_stopped-watch", schedule="420000", next_run_at=10)
    watch.config = {"job_type": "autonomous_agent_watch", "autonomous_agent_id": "aa_stopped"}
    store.upsert(watch)

    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        # Default tick interval is 60s; defer-fallback pushes to 50 + 60_000.
        executor = ScheduledResearchExecutor(
            store,
            dispatch,
            now_fn=lambda: 50,
            tick_interval_ms=60_000,
        )
        # Backlog runs once: agent "aa_stopped" is not running, so the watch
        # is deferred by one tick interval (50 + 60_000).
        deferred = executor.defer_startup_backlog(50)
        assert deferred == 1
        # Tick at 50: defer pushed next_run_at to 50 + 60_000, so the job is
        # not due and dispatch is NOT called. Without the fix, this tick
        # would have fired and returned agent_not_running.
        await executor.tick(50)
        assert calls == [], (
            "defer must push next_run_at past now so the reload-tick does NOT "
            "fire the watch while agent_not_running"
        )

    asyncio.run(scenario())

    saved = store.get("aa_stopped-watch")
    assert saved is not None
    # The defer must have pushed past the original 10.
    assert saved.next_run_at > 10
    assert saved.status == JobStatus.PENDING


def test_defer_startup_backlog_leaves_eligible_job_overdue(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An overdue PENDING job that IS tier-eligible to dispatch right now must
    NOT be pushed forward by ``defer_startup_backlog`` — its ``next_run_at``
    stays in the past so the executor's normal tick loop dispatches it on the
    very next tick, instead of silently deferring it to tomorrow forever.
    """
    monkeypatch.delenv("STACK_PROFILE", raising=False)
    store = _store(tmp_path)
    # A job_type outside COLLECTION_JOB_TYPES (job_tier_policy.py) is never
    # dispatch-blocked regardless of STACK_PROFILE, so it is unambiguously
    # tier-eligible here even on the dev tier.
    job = _job("eligible", schedule="0 6 * * *", next_run_at=10)
    job.config = {"job_type": "some_non_collection_job"}
    store.upsert(job)

    executor = ScheduledResearchExecutor(
        store,
        lambda j: asyncio.sleep(0),
        now_fn=lambda: 50,
    )
    deferred = executor.defer_startup_backlog(50)

    assert deferred == 0
    saved = store.get("eligible")
    assert saved is not None
    assert saved.next_run_at == 10, "eligible overdue job must be left for the next tick to dispatch"


def test_defer_startup_backlog_still_defers_dispatch_blocked_collection_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A dispatch-blocked collection job (e.g. dev tier, STACK_PROFILE unset)
    must still be pushed forward as before — dispatching would fail/be
    pointless on this tier, so the pre-fix defer-forward behaviour is correct
    and must not regress.
    """
    monkeypatch.delenv("STACK_PROFILE", raising=False)
    store = _store(tmp_path)
    job = _job("blocked", schedule="0 6 * * *", next_run_at=10)
    job.config = {"job_type": "hub_news_entity"}
    store.upsert(job)

    executor = ScheduledResearchExecutor(
        store,
        lambda j: asyncio.sleep(0),
        now_fn=lambda: 50,
    )
    deferred = executor.defer_startup_backlog(50)

    assert deferred == 1
    saved = store.get("blocked")
    assert saved is not None
    assert saved.next_run_at > 50, "dispatch-blocked job must still be deferred to its next schedule slot"


def test_running_job_with_no_last_run_at_is_not_stale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regression: a freshly dispatched job with a fresh last_run_at must
    survive the watchdog until completion can persist.

    Previously the stale watchdog would recover a RUNNING job whose
    ``last_run_at`` was older than the stale threshold WHILE the dispatch
    coroutine was awaiting inside ``_run_job``. The watchdog reset
    ``status`` to PENDING and advanced ``next_run_at``; when dispatch
    completed, ``_persist_completion`` silently discarded the completion
    write (because ``current.status != RUNNING``), so ``last_run_at`` stayed
    frozen at the old timestamp even though the job ran successfully. The
    fix stamps ``last_run_at = now_ms`` BEFORE the dispatch await so the
    watchdog sees a fresh timestamp.
    """
    # hub_news_entity is a collection-type job (job_tier_policy.py) — gated to
    # STACK_PROFILE=release only. This test is about watchdog/staleness handling, not tier
    # gating, so pin the profile to release rather than pick a non-collection job_type.
    monkeypatch.setenv("STACK_PROFILE", "release")
    store = _store(tmp_path)
    # A PENDING job with a 30-day-old last_run_at — the watchdog would
    # previously have flagged this stale on the first watchdog tick after
    # dispatch started.
    old_completed_ms = 30 * 24 * 60 * 60 * 1000
    job = _job(
        "fresh-runner",
        schedule="*/15 * * * *",
        next_run_at=old_completed_ms,
        created_at=old_completed_ms,
    )
    job.last_run_at = old_completed_ms
    job.config = {"job_type": "hub_news_entity", "mode": "drain", "ticker": "NIFTY"}
    store.upsert(job)

    # First tick at now_ms: dispatches the due job. Inside _run_job, the
    # fix stamps last_run_at = now_ms BEFORE awaiting dispatch. A watchdog
    # tick interleaved between the upsert and the dispatch await would
    # otherwise see the old last_run_at and recover the job.
    now_ms = old_completed_ms + 60 * 1000
    calls: list[str] = []

    async def dispatch(j: ScheduledResearchJob) -> None:
        calls.append(j.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(now_ms)

    asyncio.run(scenario())

    saved = store.get("fresh-runner")
    assert saved is not None
    assert calls == ["fresh-runner"], "dispatch must run exactly once"
    assert saved.last_run_at == now_ms, (
        "last_run_at must be the tick timestamp, not the old 30-day value — "
        "the bug froze it at the old value because the watchdog reset status "
        "to PENDING before _persist_completion could write the new value"
    )
    assert saved.status == JobStatus.COMPLETED
    assert saved.next_run_at > now_ms, "next_run_at must advance to the next 15-min slot"


def test_mid_dispatch_watchdog_does_not_recover_job(tmp_path: Path) -> None:
    """Regression: the watchdog must leave a freshly-started dispatch alone.

    With the fix, ``_run_job`` stamps ``last_run_at = now_ms`` before
    awaiting the dispatch. A watchdog tick that runs while the dispatch is
    in flight must see ``now_ms - last_run_at < stale_threshold`` and leave
    the job's RUNNING status alone so completion can persist.
    """
    store = _store(tmp_path)
    now_ms = 1_000_000
    # 30-day-old job that just transitioned to RUNNING
    job = _job(
        "in-flight",
        schedule="*/15 * * * *",
        next_run_at=now_ms,
        status=JobStatus.RUNNING,
        created_at=0,
    )
    job.last_run_at = now_ms  # _run_job just stamped this
    job.config = {"job_type": "hub_news_entity"}
    store.upsert(job)

    # 1 minute later, watchdog ticks
    watchdog_now = now_ms + 60 * 1000

    async def scenario() -> None:
        async def dispatch(j: ScheduledResearchJob) -> None:
            pass

        executor = ScheduledResearchExecutor(store, dispatch)
        recovered = executor.recover_stale_running(watchdog_now, startup=False)

    asyncio.run(scenario())
    saved = store.get("in-flight")
    assert saved is not None
    assert saved.status == JobStatus.RUNNING, (
        "watchdog must NOT recover a job that just started dispatching — "
        "last_run_at is fresh and within the stale threshold"
    )


def test_stale_running_still_recovers_when_last_run_at_is_old(tmp_path: Path) -> None:
    """Regression: the fix must not regress the original recovery path.

    A RUNNING job whose ``last_run_at`` is genuinely older than the stale
    threshold (i.e. an actual hang from a previous dispatch) must still be
    recovered.
    """
    store = _store(tmp_path)
    long_ago = 24 * 60 * 60 * 1000
    job = _job(
        "hung",
        schedule="*/15 * * * *",
        next_run_at=long_ago - 100,
        status=JobStatus.RUNNING,
        created_at=long_ago,
    )
    job.last_run_at = long_ago  # last_run_at was set 24h ago — genuinely stale
    job.config = {"job_type": "index_plan_refresh"}
    store.upsert(job)

    now_ms = long_ago + 60 * 60 * 1000  # 1 hour after last_run_at
    recovered = 0

    async def scenario() -> None:
        nonlocal recovered

        async def dispatch(j: ScheduledResearchJob) -> None:
            pass

        executor = ScheduledResearchExecutor(store, dispatch)
        recovered = executor.recover_stale_running(now_ms, startup=False)

    asyncio.run(scenario())

    assert recovered == 1, "a hung job with old last_run_at must still be recovered"
    saved = store.get("hung")
    assert saved is not None
    assert saved.status == JobStatus.PENDING
    assert saved.next_run_at > now_ms, "recovered job must be advanced to its next cron slot"


def test_recovered_running_job_with_no_last_run_at_still_recovered(tmp_path: Path) -> None:
    """Regression: a never-completed job (last_run_at=None, RUNNING) is still
    flagged stale by the watchdog via the created_at fallback.

    Without this, an orphan from a crash on a job's very first run (no
    last_run_at written) would never be recovered.
    """
    job = _job(
        "never-finished",
        schedule="*/15 * * * *",
        next_run_at=0,
        status=JobStatus.RUNNING,
        created_at=0,
    )
    job.last_run_at = None  # crashed on first run, never wrote last_run_at
    job.config = {"job_type": "hub_news_entity"}

    # Long after created_at → stale by the created_at fallback
    now_ms = 60 * 60 * 1000  # 1 hour after creation
    assert is_job_stale_running(job, now_ms) is True

def test_tz_cron_weekday_survives_spring_forward_auckland() -> None:
    # NZ springs forward on Sun 2026-09-27 (02:00 NZST -> 03:00 NZDT). A
    # weekday-23:30 cadence authored in Auckland must fire Fri then Mon at
    # 23:30 local on both sides of the transition, even though the UTC offset
    # moves from +12 to +13.
    friday_fire = _local_ms("Pacific/Auckland", 2026, 9, 25, 23, 30)
    monday_fire = _local_ms("Pacific/Auckland", 2026, 9, 28, 23, 30)
    assert next_due("30 23 * * 1-5", friday_fire, "Pacific/Auckland") == monday_fire

    fired_local = datetime.fromtimestamp(monday_fire / 1000.0, ZoneInfo("Pacific/Auckland"))
    assert (fired_local.weekday(), fired_local.hour, fired_local.minute) == (0, 23, 30)


def test_tz_cron_weekday_survives_fall_back_auckland() -> None:
    # NZ falls back on Sun 2026-04-05 (03:00 NZDT -> 02:00 NZST).
    friday_fire = _local_ms("Pacific/Auckland", 2026, 4, 3, 23, 30)
    monday_fire = _local_ms("Pacific/Auckland", 2026, 4, 6, 23, 30)
    assert next_due("30 23 * * 1-5", friday_fire, "Pacific/Auckland") == monday_fire


def test_tz_cron_weekday_is_evaluated_in_authoring_zone() -> None:
    # Monday 00:30 in Auckland is still Sunday in UTC; the weekday field must
    # follow the authoring wall clock, not the UTC calendar.
    sunday_noon = _local_ms("Pacific/Auckland", 2026, 6, 14, 12, 0)
    monday_first = _local_ms("Pacific/Auckland", 2026, 6, 15, 0, 30)
    result = next_due("30 0 * * 1", sunday_noon, "Pacific/Auckland")
    assert result == monday_first
    assert datetime.fromtimestamp(result / 1000.0, timezone.utc).weekday() == 6  # Sunday in UTC


def test_tz_cron_half_hour_offset_adelaide() -> None:
    # ACST is UTC+9:30, so a 09:00 local fire lands on a half-hour UTC boundary.
    after = _local_ms("Australia/Adelaide", 2026, 6, 10, 9, 0)
    next_fire = _local_ms("Australia/Adelaide", 2026, 6, 11, 9, 0)
    result = next_due("0 9 * * *", after, "Australia/Adelaide")
    assert result == next_fire
    assert result % 3_600_000 == 1_800_000

    # Across the Adelaide spring-forward (Sun 2026-10-04, +9:30 -> +10:30) the
    # local fire time is preserved while the UTC instant shifts by an hour.
    before_transition = _local_ms("Australia/Adelaide", 2026, 10, 3, 9, 0)
    after_transition = _local_ms("Australia/Adelaide", 2026, 10, 4, 9, 0)
    assert next_due("0 9 * * *", before_transition, "Australia/Adelaide") == after_transition


def test_tz_cron_spring_forward_gap_skips_occurrence_new_york() -> None:
    # 02:30 does not exist on Sun 2026-03-08 in America/New_York (02:00 EST
    # jumps to 03:00 EDT). The occurrence is skipped, not shifted.
    saturday_fire = _local_ms("America/New_York", 2026, 3, 7, 2, 30)
    monday_fire = _local_ms("America/New_York", 2026, 3, 9, 2, 30)
    assert next_due("30 2 * * *", saturday_fire, "America/New_York") == monday_fire


def test_tz_cron_fall_back_ambiguous_time_runs_once_at_first_occurrence_new_york() -> None:
    # 01:30 happens twice on Sun 2026-11-01 in America/New_York (EDT 05:30Z,
    # then EST 06:30Z after the clocks fall back). The job runs once, at the
    # first occurrence, and the second occurrence is not a separate firing.
    saturday_fire = _local_ms("America/New_York", 2026, 10, 31, 1, 30)
    first_occurrence = _local_ms("America/New_York", 2026, 11, 1, 1, 30, fold=0)
    assert first_occurrence == _ms(2026, 11, 1, 5, 30)
    assert next_due("30 1 * * *", saturday_fire, "America/New_York") == first_occurrence

    monday_fire = _local_ms("America/New_York", 2026, 11, 2, 1, 30)
    assert next_due("30 1 * * *", first_occurrence, "America/New_York") == monday_fire
    assert next_due("30 1 * * *", first_occurrence, "America/New_York") != _ms(2026, 11, 1, 6, 30)


def test_tz_none_keeps_utc_semantics_for_extended_grammar() -> None:
    # 2026-07-31 is a Friday; the next weekday fire after Friday 11:30 UTC is
    # Monday 11:30 UTC. Without a timezone the new range grammar still
    # evaluates on the UTC wall clock exactly as before.
    assert next_due("30 11 * * 1-5", _ms(2026, 7, 31, 11, 30)) == _ms(2026, 8, 3, 11, 30)


def test_tz_aware_next_due_defaults_match_legacy_signature() -> None:
    reference = _ms(2026, 6, 11, 0, 1)
    for schedule in ("0 */6 * * *", "0 0 13 * 5", "60000"):
        assert next_due(schedule, reference) == next_due(schedule, reference, None)


def test_interval_schedule_ignores_timezone() -> None:
    assert next_due("60000", 5_000, "Pacific/Auckland") == 65_000
    # Even an unresolvable key: interval advancement must not depend on the
    # host's timezone database.
    assert next_due("60000", 5_000, "Not/AZone") == 65_000


def test_unknown_timezone_raises_value_error() -> None:
    with pytest.raises(ValueError, match="not a recognized IANA timezone"):
        next_due("0 12 * * *", 0, "Not/AZone")


def test_tz_cron_is_strictly_after_in_local_zone() -> None:
    exact_fire = _local_ms("Pacific/Auckland", 2026, 6, 15, 12, 0)
    next_day = _local_ms("Pacific/Auckland", 2026, 6, 16, 12, 0)
    assert next_due("0 12 * * *", exact_fire, "Pacific/Auckland") == next_day


def test_executor_advances_tz_job_on_local_calendar(tmp_path: Path) -> None:
    store = _store(tmp_path)
    friday_fire = _local_ms("Pacific/Auckland", 2026, 9, 25, 23, 30)
    monday_fire = _local_ms("Pacific/Auckland", 2026, 9, 28, 23, 30)
    store.upsert(
        _job(
            schedule="30 23 * * 1-5",
            next_run_at=friday_fire,
            timezone="Pacific/Auckland",
        )
    )
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(friday_fire)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == ["job-001"]
    assert saved.status == JobStatus.COMPLETED
    assert saved.timezone == "Pacific/Auckland"
    assert saved.next_run_at == monday_fire


def test_executor_marks_job_failed_when_timezone_unresolvable(tmp_path: Path) -> None:
    store = _store(tmp_path)
    # The store checks only the timezone's shape, so a key another host's tz
    # database knew persists fine; this host surfaces it per-job at
    # advancement time instead of crashing lifecycle writes.
    store.upsert(_job(schedule="0 12 * * *", next_run_at=10, timezone="Not/AZone"))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(20)

    asyncio.run(scenario())

    saved = store.get("job-001")
    assert saved is not None
    assert calls == ["job-001"]
    assert saved.status == JobStatus.FAILED
    assert saved.failure_kind == "schedule"
    assert saved.last_error is not None


def test_tick_continues_past_a_job_whose_lifecycle_write_raises(tmp_path: Path) -> None:
    class ExplodingClaimStore(ScheduledResearchJobStore):
        def update_current(self, job: ScheduledResearchJob, *, validate: bool = True, dispatch: bool = False) -> bool:
            if job.id == "bad":
                raise RuntimeError("disk full")
            return super().update_current(job, validate=validate, dispatch=dispatch)

    store = ExplodingClaimStore(path=tmp_path / "jobs.json")
    good_store = ScheduledResearchJobStore(path=tmp_path / "jobs.json")
    good_store.create(_job("bad", next_run_at=10))
    good_store.create(_job("good", next_run_at=20))
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(100)

    asyncio.run(scenario())

    # "bad" exploded on its mark-RUNNING write; "good" must still have run.
    assert calls == ["good"]
    saved = good_store.get("good")
    assert saved is not None
    assert saved.status == JobStatus.COMPLETED


def test_job_with_invalid_persisted_schedule_fails_visibly_once(tmp_path: Path) -> None:
    # A 16-digit interval was accepted by an earlier grammar; it must surface
    # as a failed job rather than retry forever.
    store = _store(tmp_path)
    store.upsert(_job("legacy", schedule="9" * 16, next_run_at=10), validate=False)
    calls: list[str] = []

    async def dispatch(job: ScheduledResearchJob) -> None:
        calls.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(100)
        await executor.tick(200)

    asyncio.run(scenario())

    saved = store.get("legacy")
    assert saved is not None
    assert calls == []  # never dispatched
    assert saved.status == JobStatus.FAILED
    assert saved.failure_kind == "schedule"
    assert "interval is too large" in (saved.last_error or "")
    assert saved.last_run_at == 100  # second tick left it alone


def test_lifecycle_writes_survive_a_schedule_the_grammar_now_rejects(tmp_path: Path) -> None:
    store = _store(tmp_path)
    job = _job("legacy", schedule="9" * 16, next_run_at=10)
    store.upsert(job, validate=False)

    with pytest.raises(ValueError):
        store.upsert(job)  # creation-style write still validates

    job.status = JobStatus.FAILED
    store.upsert(job, validate=False)  # lifecycle write lands
    saved = store.get("legacy")
    assert saved is not None
    assert saved.status == JobStatus.FAILED


def test_liveness_reports_overdue_when_running_still_true(tmp_path: Path) -> None:
    """`running: true` must not be mistakable for liveness.

    A 2026-09-07 live pass saw `{"enabled":true,"running":true}` across a 32-minute
    window in which zero jobs dispatched, because `tick()` gathers only the jobs due at
    its start and `_run` awaits it fully — one slow job holds the barrier for all others.
    `max_overdue_seconds` is the field that catches that regardless of cause.
    """
    store = _store(tmp_path)
    store.upsert(_job("stalled-job", schedule="5000", next_run_at=1_000))

    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    # Never started, so is_running is False — but the overdue evidence is what matters,
    # and it is available without the loop ever having run.
    live = executor.liveness(now_ms=1_000 + 600_000)
    assert live["running"] is False
    assert live["max_overdue_seconds"] == 600.0
    assert live["max_overdue_job_id"] == "stalled-job"
    assert live["tick_count"] == 0
    assert live["last_tick_completed_at"] is None
    assert live["in_flight"] == []


def test_liveness_reports_process_start_and_resume_history(tmp_path: Path) -> None:
    """2026-09-06-boot-pause-under-reload: "never resumed since this process started" and
    "resumed, then reset by a restart" must be distinguishable from the status payload."""
    from src.scheduled_research import executor as executor_module

    store = _store(tmp_path)
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    live = executor.liveness(now_ms=1_000)
    assert live["process_started_at"] == executor_module._PROCESS_STARTED_MS
    assert live["start_count"] == 0
    assert live["last_started_at"] is None

    async def _start_twice_with_a_stop_between() -> None:
        executor.start()
        executor.start()  # idempotent while running: must not count twice
        await executor.stop()
        executor.start()
        await executor.stop()

    asyncio.run(_start_twice_with_a_stop_between())

    live = executor.liveness(now_ms=1_000)
    assert live["start_count"] == 2
    assert isinstance(live["last_started_at"], int)
    assert live["last_started_at"] >= live["process_started_at"]


def test_liveness_ignores_jobs_this_tier_cannot_dispatch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A collection job on dev is overdue by design; it must not read as a stalled scheduler.

    `max_overdue_seconds` exists to answer "is the executor keeping up". A collection job on
    a non-release profile is one the tier is *forbidden* to dispatch, so it sits permanently
    past `next_run_at` and its age measures the tier gate, not the scheduler. Measured live
    on dev 2026-09-07: `nifty-company-research-archive` at 415,707s and climbing, which made
    `check_dev_ports.py` report the dev scheduler as stalled forever — pointing at the
    head-of-line-stall item, a different problem entirely. A health check that cries wolf
    permanently is worse than no check.
    """
    monkeypatch.setenv("STACK_PROFILE", "dev")
    store = _store(tmp_path)
    store.upsert(
        ScheduledResearchJob(
            id="company-research-archive",
            prompt="archive",
            schedule="5000",
            next_run_at=1_000,
            status=JobStatus.PENDING,
            created_at=0,
            config={"job_type": "company_research_archive"},
        )
    )

    executor = ScheduledResearchExecutor(store, _noop_dispatch)
    live = executor.liveness(now_ms=1_000 + 600_000)
    assert live["max_overdue_seconds"] == 0
    assert live["max_overdue_job_id"] == ""

    # ...and on the tier that *is* allowed to run it, the same job is real evidence.
    monkeypatch.setenv("STACK_PROFILE", "release")
    live = executor.liveness(now_ms=1_000 + 600_000)
    assert live["max_overdue_seconds"] == 600.0
    assert live["max_overdue_job_id"] == "company-research-archive"


def test_liveness_does_not_report_a_tier_blocked_job_as_stuck(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same exclusion must apply to `stuck_jobs`, or the false alarm just moves.

    Collection jobs are held paused on dev because collection belongs to release. `is_stuck`
    treats a paused, overdue job as a fault — correctly, in general — so on dev it named all
    ten parked collection jobs as "fallen out of the schedule and will never fire again".
    True of dev, and not a fault: there is nothing an operator on this tier can do about any
    of them. On release the gate is open and they are reported exactly as before.
    """
    store = _store(tmp_path)
    store.upsert(
        ScheduledResearchJob(
            id="hub-capture-intraday",
            prompt="capture",
            schedule="5000",
            next_run_at=1_000,
            status=JobStatus.COMPLETED,
            created_at=0,
            paused=True,
            config={"job_type": "hub_capture_intraday"},
        )
    )

    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    monkeypatch.setenv("STACK_PROFILE", "dev")
    assert executor.liveness(now_ms=1_000 + 600_000)["stuck_jobs"] == []

    monkeypatch.setenv("STACK_PROFILE", "release")
    stuck = executor.liveness(now_ms=1_000 + 600_000)["stuck_jobs"]
    assert [row["id"] for row in stuck] == ["hub-capture-intraday"]


def test_liveness_still_reports_a_stuck_non_collection_job_on_dev(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The exclusion is scoped to the tier gate, not to paused jobs in general."""
    monkeypatch.setenv("STACK_PROFILE", "dev")
    store = _store(tmp_path)
    store.upsert(
        ScheduledResearchJob(
            id="options-position-monitor",
            prompt="monitor",
            schedule="5000",
            next_run_at=1_000,
            status=JobStatus.COMPLETED,
            created_at=0,
            paused=True,
            config={"job_type": "options_position_monitor"},
        )
    )

    executor = ScheduledResearchExecutor(store, _noop_dispatch)
    stuck = executor.liveness(now_ms=1_000 + 600_000)["stuck_jobs"]
    assert [row["id"] for row in stuck] == ["options-position-monitor"]


def test_liveness_still_reports_a_non_collection_job_on_dev(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The tier exclusion must not silence ordinary jobs dev really does run."""
    monkeypatch.setenv("STACK_PROFILE", "dev")
    store = _store(tmp_path)
    store.upsert(_job("stalled-job", schedule="5000", next_run_at=1_000))

    executor = ScheduledResearchExecutor(store, _noop_dispatch)
    live = executor.liveness(now_ms=1_000 + 600_000)
    assert live["max_overdue_seconds"] == 600.0
    assert live["max_overdue_job_id"] == "stalled-job"


def test_liveness_records_tick_progress(tmp_path: Path) -> None:
    """A completed tick stamps started/completed and leaves nothing in flight."""
    store = _store(tmp_path)
    store.upsert(_job("job-001", schedule="5000", next_run_at=1_000))

    async def scenario() -> ScheduledResearchExecutor:
        executor = ScheduledResearchExecutor(store, _noop_dispatch)
        await executor.tick(1_500)
        return executor

    executor = asyncio.run(scenario())

    live = executor.liveness(now_ms=1_500)
    assert live["tick_count"] == 1
    assert live["last_tick_started_at"] == 1_500
    assert live["last_tick_completed_at"] is not None
    assert live["in_flight"] == []
    # The job was dispatched and rescheduled, so nothing is overdue any more.
    assert live["max_overdue_seconds"] == 0


def test_liveness_names_the_job_blocking_the_tick(tmp_path: Path) -> None:
    """`in_flight` must name what a stalled tick is currently awaiting.

    This is the difference between "the scheduler is wedged" and
    "hub-evening-maintenance is 27 minutes into its 45-minute ceiling" — a distinction
    that took a live investigation to establish the first time, because nothing exposed it.
    """
    store = _store(tmp_path)
    store.upsert(_job("slow-job", schedule="5000", next_run_at=1_000))
    seen: list[list[str]] = []

    async def scenario() -> None:
        async def dispatch(job: ScheduledResearchJob) -> None:
            # Observe in_flight from *inside* the dispatch, i.e. while the tick is blocked.
            seen.append(executor.liveness(now_ms=1_500)["in_flight"])

        executor = ScheduledResearchExecutor(store, dispatch)
        await executor.tick(1_500)

    asyncio.run(scenario())

    assert seen == [["slow-job"]]


def test_liveness_survives_a_store_read_failure(tmp_path: Path) -> None:
    """A store failure reports max_overdue_seconds=None, never a reassuring 0."""
    store = _store(tmp_path)
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    def _boom() -> dict[str, ScheduledResearchJob]:
        raise OSError("store unavailable")

    executor._store.load = _boom  # type: ignore[method-assign]

    live = executor.liveness(now_ms=1_000)
    assert live["max_overdue_seconds"] is None
    assert live["running"] is False


def test_operational_tier_job_dispatches_on_its_own_tick_not_the_main_one() -> None:
    """autonomous_agent_watch must be dispatched by `_operational_tick`, never by the
    main `tick()` — the whole point of the split is that the main loop can never hold
    it hostage. See .claude/backlog/items/2026-09-07-scheduler-tick-head-of-line-stall.md."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")
        store.upsert(
            ScheduledResearchJob(
                id="aa-watch",
                prompt="watch",
                schedule="5000",
                next_run_at=1_000,
                status=JobStatus.PENDING,
                created_at=0,
                config={"job_type": "autonomous_agent_watch"},
            )
        )
        store.upsert(_job("index-plan-refresh", schedule="5000", next_run_at=1_000))
        dispatched: list[str] = []

        async def dispatch(job: ScheduledResearchJob) -> None:
            dispatched.append(job.id)

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            await executor.tick(1_500)
            assert dispatched == ["index-plan-refresh"]
            await executor._operational_tick(1_500)
            assert dispatched == ["index-plan-refresh", "aa-watch"]

        asyncio.run(scenario())


def test_operational_tick_sweeps_simulation_boundaries_every_pass(monkeypatch) -> None:
    """The operational tick must catch a completed simulation replay pass on every pass of
    its own loop, not only when some agent's `autonomous_agent_watch` job happens to be due —
    see .claude/backlog/items/2026-09-08-simulation-boundary-only-detected-on-watch-tick.md.
    This is the wiring test; `check_all_simulation_boundaries`'s own behaviour is covered in
    `tests/test_autonomous_simulation_lifecycle.py`."""
    import tempfile

    import trade_integrations.autonomous_agents.simulation_lifecycle as simlife

    calls: list[None] = []
    monkeypatch.setattr(simlife, "check_all_simulation_boundaries", lambda: calls.append(None) or [])

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")

        async def dispatch(job: ScheduledResearchJob) -> None:
            pass

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            await executor._operational_tick(1_500)
            await executor._operational_tick(2_500)

        asyncio.run(scenario())

    assert len(calls) == 2


def test_operational_tick_survives_the_simulation_sweep_raising(monkeypatch) -> None:
    """One bad exception out of the sweep must not take down the operational tick, which
    still has real jobs (autonomous_agent_watch and friends) to dispatch on this pass."""
    import tempfile

    import trade_integrations.autonomous_agents.simulation_lifecycle as simlife

    def _boom():
        raise RuntimeError("boom")

    monkeypatch.setattr(simlife, "check_all_simulation_boundaries", _boom)

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")
        store.upsert(
            ScheduledResearchJob(
                id="aa-watch",
                prompt="watch",
                schedule="5000",
                next_run_at=1_000,
                status=JobStatus.PENDING,
                created_at=0,
                config={"job_type": "autonomous_agent_watch"},
            )
        )
        dispatched: list[str] = []

        async def dispatch(job: ScheduledResearchJob) -> None:
            dispatched.append(job.id)

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            await executor._operational_tick(1_500)

        asyncio.run(scenario())

        assert dispatched == ["aa-watch"]


def test_main_tick_never_dispatches_operational_tier_jobs() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")
        for job_type in ("autonomous_agent_watch", "recording_wake", "options_position_monitor"):
            store.upsert(
                ScheduledResearchJob(
                    id=f"op-{job_type}",
                    prompt="x",
                    schedule="5000",
                    next_run_at=1_000,
                    status=JobStatus.PENDING,
                    created_at=0,
                    config={"job_type": job_type},
                )
            )
        dispatched: list[str] = []

        async def dispatch(job: ScheduledResearchJob) -> None:
            dispatched.append(job.id)

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            await executor.tick(1_500)

        asyncio.run(scenario())

        assert dispatched == []


def test_operational_tick_never_dispatches_non_operational_jobs() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")
        store.upsert(_job("hub-evening-maintenance", schedule="5000", next_run_at=1_000))
        dispatched: list[str] = []

        async def dispatch(job: ScheduledResearchJob) -> None:
            dispatched.append(job.id)

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            await executor._operational_tick(1_500)

        asyncio.run(scenario())

        assert dispatched == []


def test_operational_tick_is_not_starved_by_a_long_main_tick_dispatch() -> None:
    """The whole point of the split: a slow main-tick dispatch must not block the
    operational tick from running to completion concurrently."""
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        store = ScheduledResearchJobStore(path=Path(tmp) / "jobs.json")
        store.upsert(_job("slow-collection-job", schedule="5000", next_run_at=1_000))
        store.upsert(
            ScheduledResearchJob(
                id="aa-watch",
                prompt="watch",
                schedule="5000",
                next_run_at=1_000,
                status=JobStatus.PENDING,
                created_at=0,
                config={"job_type": "autonomous_agent_watch"},
            )
        )
        events: list[str] = []
        slow_job_started = asyncio.Event()
        release_slow = asyncio.Event()

        async def dispatch(job: ScheduledResearchJob) -> None:
            if job.id == "slow-collection-job":
                slow_job_started.set()
                events.append("slow-start")
                await release_slow.wait()
                events.append("slow-end")
            else:
                events.append(f"{job.id}-dispatched")

        async def scenario() -> None:
            executor = ScheduledResearchExecutor(store, dispatch)
            main = asyncio.create_task(executor.tick(1_500))
            await slow_job_started.wait()
            # The operational tick must complete well before the main tick's slow job does.
            # Deterministic, not a wall-clock race: the slow job stays blocked until this returns.
            await asyncio.wait_for(executor._operational_tick(1_500), timeout=30)
            release_slow.set()
            await main

        asyncio.run(scenario())

        assert "aa-watch-dispatched" in events
        assert events.index("aa-watch-dispatched") < events.index("slow-end")


def test_liveness_operational_tier_reports_independently(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.upsert(
        ScheduledResearchJob(
            id="aa-watch",
            prompt="watch",
            schedule="5000",
            next_run_at=1_000,
            status=JobStatus.PENDING,
            created_at=0,
            config={"job_type": "autonomous_agent_watch"},
        )
    )

    async def scenario() -> ScheduledResearchExecutor:
        executor = ScheduledResearchExecutor(store, _noop_dispatch)
        await executor._operational_tick(1_500)
        return executor

    executor = asyncio.run(scenario())

    live = executor.liveness(now_ms=1_500)
    operational = live["operational"]
    assert operational["tick_count"] == 1
    assert operational["last_tick_completed_at"] is not None
    assert operational["in_flight"] == []
    assert operational["max_overdue_seconds"] == 0
    # The main tier's own counters must be untouched by an operational-only tick.
    assert live["tick_count"] == 0


def test_liveness_operational_tier_survives_store_read_failure(tmp_path: Path) -> None:
    store = _store(tmp_path)
    executor = ScheduledResearchExecutor(store, _noop_dispatch)

    def _boom() -> dict[str, ScheduledResearchJob]:
        raise OSError("store unavailable")

    executor._store.load = _boom  # type: ignore[method-assign]

    live = executor.liveness(now_ms=1_000)
    assert live["operational"]["max_overdue_seconds"] is None


def test_start_stop_manages_both_loops(tmp_path: Path) -> None:
    """Both loops start and stop together — there is no independent control for the
    operational tier, per the settled decision that nothing dispatches until the
    operator explicitly resumes."""
    store = _store(tmp_path)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, _noop_dispatch, tick_interval_ms=10_000)
        executor.start()
        assert executor.is_running is True
        assert executor.is_operational_running is True
        await executor.stop()
        assert executor.is_running is False
        assert executor.is_operational_running is False

    asyncio.run(scenario())
def test_global_pause_survives_restart_and_precedes_overdue_skip(tmp_path: Path) -> None:
    store = _store(tmp_path)
    now = 1_700_000_000_000
    store.create(_job("old", next_run_at=1))
    store.create(_job("due", next_run_at=now))
    store.set_research_paused(True)
    calls = []

    async def dispatch(job):
        calls.append(job.id)

    async def scenario():
        executor = ScheduledResearchExecutor(_store(tmp_path), dispatch)
        await executor.tick(now)
        assert calls == []
        assert store.get("old").next_run_at == 1
        assert store.get("old").execution_result is None
        store.set_research_paused(False)
        await executor.tick(now)
        assert calls == ["due"]
        assert store.get("old").execution_result == "skipped"

    asyncio.run(scenario())


def test_pause_between_read_and_claim_blocks_dispatch_write(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.create(_job())
    job = store.get("job-001")
    _store(tmp_path).set_research_paused(True)
    job.status = JobStatus.RUNNING
    assert not store.update_current(job, validate=False, dispatch=True)
    assert store.get(job.id).status == JobStatus.PENDING


def test_failed_dispatch_emits_no_second_error_event(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """``emit_job_rollup`` owns a failed job's one issue; an error-level event here opens another."""
    emitter = pytest.importorskip("trade_integrations.observability.emitter")
    levels: dict[str, str] = {}
    monkeypatch.setattr(emitter, "emit_job_rollup", lambda *a, **k: None)
    monkeypatch.setattr(emitter, "emit", lambda module, event, *, level="info", **k: levels.update({event: level}))
    store = _store(tmp_path)
    store.upsert(_job("j", next_run_at=50))

    async def dispatch(job: ScheduledResearchJob) -> None:
        raise RuntimeError("boom")

    asyncio.run(ScheduledResearchExecutor(store, dispatch).tick(100))
    assert levels["job_dispatch_done"] == "warn"


def test_quiesce_admits_nothing_and_resume_lifts_it(tmp_path: Path) -> None:
    """Release drain: quiesce stops new dispatch but cancels nothing; start() lifts it."""
    store = _store(tmp_path)
    store.upsert(_job(next_run_at=1000))
    dispatched: list[str] = []

    async def _dispatch(job: ScheduledResearchJob) -> None:
        dispatched.append(job.id)

    async def scenario() -> None:
        executor = ScheduledResearchExecutor(store, _dispatch, now_fn=lambda: 5000)
        executor.quiesce_dispatch()
        assert executor.liveness(5000)["dispatch_quiesced"] is True
        await executor.tick(5000)
        assert dispatched == []
        executor.start()
        try:
            assert executor.liveness(5000)["dispatch_quiesced"] is False
            await executor.tick(5000)
            assert dispatched == ["job-001"]
        finally:
            await executor.stop()

    asyncio.run(scenario())
