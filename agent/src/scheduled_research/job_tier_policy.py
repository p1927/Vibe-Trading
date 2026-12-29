"""Which scheduled-research job types are "data collection" (release-exclusive) vs.
operational/session-scoped (stays per-tier) vs. QA/eval (fine anywhere).

Part of the release-as-sole-data-collector design (see
.claude/backlog/items/2026-09-02-vibe-trading-home-scope-audit.md): `trade release` is meant to
be the sole active collector for the same category of work stock_simulator's live-vendor capture
loops already exclusively do (see
trade_integrations/stock_simulator/service/app.py's `_live_capture_enabled()`), but the
scheduled-research executor had no equivalent gate at all — both `trade dev`'s and `trade
release`'s vibetrading-agent processes could independently dispatch the same hub-news-ingest /
index-calibration / etc. jobs, duplicating real LLM/external-API cost for zero benefit, exactly
the class of waste the stock-simulator fix already closed for capture loops.

This is a defense-in-depth structural gate, not the only protection: as of the same pass that
added this, dev's and release's scheduled-job stores were also given separate `VIBE_TRADING_HOME`
roots (no longer one shared file), and the ~26 collection-type jobs in dev's store were paused
directly. This gate exists so a job that gets unpaused in dev later (by mistake, or because
someone didn't know the classification) still can't actually dispatch there.

Classification is deliberately conservative: only genuine external-vendor/LLM data-collection and
archival work is gated. QA/eval job types (`recorder_dst`, `prediction_eval`,
`index_research_eval`, `autonomous_agents_eval`, `news_quality_eval`,
`news_dedup_quality_eval`) are NOT gated — they evaluate already-collected data or exercise dev's
own code changes, which is exactly the kind of thing a developer needs to run in dev, not
something release should monopolize. Genuinely operational/session-scoped types (the
`autonomous_agent_*` family, `options_position_monitor`,
`trade_fills_export`) are also not gated — they were never collection work in the first place,
same boundary as OpenAlgo.
"""

from __future__ import annotations

import threading
import time

from src.scheduled_research.factor_health_jobs import (
    JOB_TYPE_FACTOR_HEALTH,
    JOB_TYPE_FACTOR_GAP_FILL,
    JOB_TYPE_FACTOR_HEALTH_LIVE,
    JOB_TYPE_FACTOR_REFERENCE_CHECK,
)
from src.scheduled_research.capture_jobs import (
    JOB_TYPE_HUB_CAPTURE_FACTOR_SNAPSHOT,
    JOB_TYPE_HUB_CAPTURE_INTRADAY,
)
from src.scheduled_research.financial_knowledge_jobs import (
    JOB_TYPE_FINANCIAL_KNOWLEDGE_CURATOR,
)
from src.scheduled_research.hub_calibration_jobs import (
    JOB_TYPE_HUB_EVENING_MAINTENANCE,
    JOB_TYPE_HUB_MORNING_CALIBRATION,
)
from src.scheduled_research.index_jobs import (
    JOB_TYPE_COMPANY_RESEARCH_ARCHIVE,
    JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT,
    JOB_TYPE_FORECAST_ENGINE_REFRESH,
    JOB_TYPE_FORECAST_PLATFORM_RETRAIN,
    JOB_TYPE_FUTURES_POSITIONING,
    JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH,
    JOB_TYPE_HUB_NEWS_ENTITY,
    JOB_TYPE_HUB_NEWS_INGEST,
    JOB_TYPE_INDEX_CALIBRATION,
    JOB_TYPE_INDEX_FACTOR_SNAPSHOT,
    JOB_TYPE_INDEX_PLAN_REFRESH,
    JOB_TYPE_INDEX_PREDICTION_POST_CLOSE,
    JOB_TYPE_INDEX_RESEARCH,
    JOB_TYPE_MAX_PAIN_BHAVCOPY,
    JOB_TYPE_OI_SNAPSHOT,
    JOB_TYPE_PUMP_DUMP_PROXY,
    JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH,
    JOB_TYPE_REINFERENCE_TICK,
    JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP,
)
from src.scheduled_research.options_jobs import (
    JOB_TYPE_OPTIONS_PLAN_REFRESH,
    JOB_TYPE_OPTIONS_POSITION_MONITOR,
)
from src.scheduled_research.execution_advisor_jobs import JOB_TYPE_EXECUTION_ADVISOR_SWEEP
from src.scheduled_research.autonomous_agent_jobs import AUTONOMOUS_JOB_TYPES
from src.scheduled_research.trade_data_jobs import (
    JOB_TYPE_NSE_MACRO_REFRESH,
    JOB_TYPE_NSE_REPO_CONSISTENCY,
    JOB_TYPE_RESEARCH_HISTORY_ARCHIVE,
)
from src.config.accessor import get_env_value

# External-vendor/LLM data-collection and archival work — same category stock_simulator's live
# capture loops already exclusively run under `trade release`. Never dispatched outside
# STACK_PROFILE=release.
COLLECTION_JOB_TYPES: frozenset[str] = frozenset(
    {
        JOB_TYPE_HUB_CAPTURE_INTRADAY,
        JOB_TYPE_HUB_CAPTURE_FACTOR_SNAPSHOT,
        JOB_TYPE_HUB_MORNING_CALIBRATION,
        JOB_TYPE_HUB_EVENING_MAINTENANCE,
        JOB_TYPE_INDEX_FACTOR_SNAPSHOT,
        JOB_TYPE_INDEX_RESEARCH,
        JOB_TYPE_INDEX_PLAN_REFRESH,
        JOB_TYPE_INDEX_CALIBRATION,
        JOB_TYPE_COMPANY_RESEARCH_ARCHIVE,
        JOB_TYPE_INDEX_PREDICTION_POST_CLOSE,
        JOB_TYPE_HUB_NEWS_ENTITY,
        JOB_TYPE_HUB_NEWS_INGEST,
        JOB_TYPE_STOCK_HISTORY_COVERAGE_SWEEP,
        JOB_TYPE_GLOBAL_MACRO_EOD_REFRESH,
        JOB_TYPE_OI_SNAPSHOT,
        JOB_TYPE_REINFERENCE_TICK,
        JOB_TYPE_PUMP_DUMP_PROXY,
        JOB_TYPE_FUTURES_POSITIONING,
        JOB_TYPE_MAX_PAIN_BHAVCOPY,
        JOB_TYPE_CONSTITUENT_VOLUME_SNAPSHOT,
        JOB_TYPE_FORECAST_ENGINE_REFRESH,
        JOB_TYPE_FORECAST_PLATFORM_RETRAIN,
        JOB_TYPE_QUANTILE_FORECAST_LEDGER_PUSH,
        JOB_TYPE_OPTIONS_PLAN_REFRESH,
        JOB_TYPE_NSE_MACRO_REFRESH,
        JOB_TYPE_NSE_REPO_CONSISTENCY,
        JOB_TYPE_RESEARCH_HISTORY_ARCHIVE,
        JOB_TYPE_FINANCIAL_KNOWLEDGE_CURATOR,
        # Vendor fetch of every reference calendar that writes gap jobs into the hub's queue
        # (Trade D222); dev's hub is release's mirror, so only release may write that queue.
        JOB_TYPE_FACTOR_REFERENCE_CHECK,
        # The scheduled gap fill (Trade D287) fetches every queued gap from vendors into the hub.
        JOB_TYPE_FACTOR_GAP_FILL,
        # Literal, not a constant: no pipeline claims this job_type any more (the job
        # id is retired in `index_jobs._RETIRED_JOB_IDS` and dispatch refuses an
        # unclaimed type), so there is no handler module to import a constant from.
        # Kept so a stale stored copy still cannot collect on dev before it is deleted.
        #
        # Gated because it is external-vendor collection: a daily cron spawns a
        # detached worker that fetches external forecasts per ticker/horizon.
        # Confirmed running on DEV 2026-09-07 (`nifty-external-predictions-refresh`,
        # status completed, last_run_at 18:35Z), which is exactly the independent
        # dev collection `2026-09-02-release-sole-data-collector` removes.
        # See .claude/backlog/items/2026-09-08-finish-e2e-and-data-defects-plan.md
        "external_predictions_refresh",
    }
)


def current_stack_profile() -> str:
    """This process's tier (``STACK_PROFILE``, default ``dev``): the one reader of that variable for the
    scheduled-research dispatch gate (the executor, the pause control and the trigger route each used to
    read it themselves). Read per call, never cached, so a change applies without a restart. Stripped and
    lower-cased exactly like ``trade_integrations.env.stack_tier()`` (this package cannot import it; a Trade
    test pins the two answers together). A value that is neither ``dev`` nor ``release`` raises, as
    ``stack_tier()`` does: a typo (``releasee``) used to read as "not release" here, so a release tier
    quietly stopped dispatching its collection jobs."""
    raw = get_env_value("STACK_PROFILE", "").strip().lower()
    if raw in ("", "dev", "release"):
        return raw or "dev"
    raise ValueError(f"STACK_PROFILE={get_env_value('STACK_PROFILE')!r} is not a stack tier; use 'dev' or 'release'")


def collection_job_dispatch_enabled(stack_profile: str) -> bool:
    """Whether collection-type jobs should be allowed to dispatch under this profile.

    Plain string comparison, not a module-level constant, so it stays trivially testable without
    needing to reload this module under different env vars — same pattern as
    stock_simulator/service/app.py's `_live_capture_enabled()`."""
    return stack_profile == "release"


def is_collection_job(job_type: str) -> bool:
    return job_type in COLLECTION_JOB_TYPES


#: Job types that are **read-only and idempotent**, and therefore safe to recover to PENDING
#: WITHOUT being auto-paused when the stack stops mid-run.
#:
#: Auto-pause on shutdown recovery exists to stop a job whose side effects may be half-applied
#: from silently re-running (`lifecycle._advance_recovered_job`). That is right for a job that
#: writes. It is actively harmful for a monitoring check, which has no side effects to half-apply
#: and whose entire value is that it keeps running:
#:
#: Measured 2026-09-07 on release, `factor-health` was the **only paused job of 61**, with
#: `auto_paused_reason: "auto-paused: recovered on stack shutdown"`. A daily check that scans the
#: whole hub is disproportionately likely to be mid-run when a `trade release update` restarts the
#: tier — so the monitor switched itself off precisely when the stack was being changed, which is
#: when monitoring matters most. Nothing then noticed that the global index-history writer had been
#: dead for nine days, or that 27 factors were stale on disk.
#:
#: Deliberately narrow: only the two factor-health types. They read the hub and the registry and
#: raise on a regression; the live variant additionally makes read-only vendor calls. Every eval
#: type is left OUT even though most are probably also safe — widening this set is a claim about
#: each job's side effects that should be made per job, with evidence, not in bulk.
#: See `.claude/backlog/items/2026-09-07-a-paused-health-job-is-a-silent-monitor.md`.
SAFE_TO_AUTO_RESUME_JOB_TYPES = frozenset(
    {
        JOB_TYPE_FACTOR_HEALTH,
        JOB_TYPE_FACTOR_HEALTH_LIVE,
    }
)


def is_safe_to_auto_resume(job_type: str) -> bool:
    """Whether shutdown/boot recovery may leave this job UNPAUSED.

    A `False` answer is the safe default: an unknown job type keeps the existing auto-pause
    behaviour, so this can only ever narrow the set of jobs that go silent, never widen the set
    that re-runs unattended.
    """
    return job_type in SAFE_TO_AUTO_RESUME_JOB_TYPES


#: Job types whose whole job is to notice that something else broke. A failed run of one of
#: these means nothing is watching what it watches, so Trade's `.claude/check_dev_ports.py`
#: FAILS on it; a failed run of any other job type only WARNS. Served per job as
#: `ScheduledRunResponse.monitor` so the checker never carries its own list (Trade DECISIONS
#: D32). Same narrow, per-job-with-evidence rule as `SAFE_TO_AUTO_RESUME_JOB_TYPES` above.
#: See `.claude/backlog/items/2026-09-07-factor-health-job-failed-on-a-signature-it-no-longer-has.md`.
MONITOR_JOB_TYPES = frozenset(
    {
        JOB_TYPE_FACTOR_HEALTH,
        JOB_TYPE_FACTOR_HEALTH_LIVE,
    }
)


def is_monitor_job(job_type: str) -> bool:
    """Whether a failed run of this job type means a monitor is down (see ``MONITOR_JOB_TYPES``)."""
    return job_type in MONITOR_JOB_TYPES


# The genuinely operational/session-scoped types called out in this module's own docstring —
# never collection work, dispatched fast (0.1-19s observed live) and on a short cadence an
# autonomous agent actually depends on (autonomous_agent_watch's 7-minute default). Given their
# own executor loop and tick barrier (`ScheduledResearchExecutor`'s `_run_operational`/
# `_operational_tick`) so a long collection-job dispatch on the main loop can never hold them
# hostage — see .claude/backlog/items/2026-09-07-scheduler-tick-head-of-line-stall.md, where a
# single 31.4-minute hub_evening_maintenance run starved every autonomous agent's watch/news/
# strategy-review cadence for the same duration because `tick()` is a barrier over ALL due jobs.
OPERATIONAL_TIER_JOB_TYPES: frozenset[str] = frozenset(AUTONOMOUS_JOB_TYPES) | frozenset(
    {
        JOB_TYPE_OPTIONS_POSITION_MONITOR,
        # Advises on this tier's own OpenAlgo positions every 5 minutes; per-tier like
        # options_position_monitor, and must not queue behind a long collection dispatch.
        JOB_TYPE_EXECUTION_ADVISOR_SWEEP,
    }
)


def is_operational_tier_job(job_type: str) -> bool:
    return job_type in OPERATIONAL_TIER_JOB_TYPES


# --- Host-pressure deferral (one gate, at scheduler dispatch) ---------------------------------------
# Heavy = LLM / model-training / batch constituent-research collection work: the jobs whose memory and
# disk footprint turned a starved host into dead runs (2026-10-13-release-host-swap-and-disk-exhaustion-
# stall-scheduler-runs: swap 12.6/13.3 GB, < 8 GiB disk, simulator read timeouts). A subset of
# COLLECTION_JOB_TYPES; light jobs (captures, snapshots, monitors, operational tier) always dispatch.
HEAVY_JOB_TYPES: frozenset[str] = frozenset(
    {
        JOB_TYPE_INDEX_RESEARCH,
        JOB_TYPE_COMPANY_RESEARCH_ARCHIVE,
        JOB_TYPE_HUB_NEWS_INGEST,
        JOB_TYPE_HUB_NEWS_ENTITY,
        JOB_TYPE_HUB_EVENING_MAINTENANCE,
        JOB_TYPE_HUB_MORNING_CALIBRATION,
        JOB_TYPE_INDEX_CALIBRATION,
        JOB_TYPE_FORECAST_ENGINE_REFRESH,
        JOB_TYPE_FORECAST_PLATFORM_RETRAIN,
        JOB_TYPE_FINANCIAL_KNOWLEDGE_CURATOR,
    }
)


def is_heavy_job(job_type: str) -> bool:
    return job_type in HEAVY_JOB_TYPES


def host_pressure_defer_reason(job_type: str, *, probe=None) -> str | None:
    """`host_pressure:<what>` while the host is starved and *job_type* is heavy, else ``None``.

    The single question both the dispatch pool (to keep the run pending) and the run-record API (to
    show why) ask. A deferral is never a failure and never auto-pauses: the job stays due and is
    re-offered every tick until the host recovers. Thresholds: `trade_integrations.host_pressure`.
    `probe` is the test seam; production reads the real host (cached ~15 s). If the module cannot be
    imported (vibetrading running without the Trade checkout) the gate is off, loudly, once.
    """
    if not is_heavy_job(job_type):
        return None
    try:
        from trade_integrations import host_pressure
    except ImportError:
        _warn_gate_off_once()
        return None
    verdict = host_pressure.verdict(probe)
    return verdict.reason if verdict.deferred else None


#: Jobs whose first stages read the stock_simulator service. With it down they would fail (and a weekly job
#: then loses a week): they stay pending and are re-offered every tick until it answers.
SIMULATOR_DEPENDENT_JOB_TYPES: frozenset[str] = frozenset({JOB_TYPE_INDEX_PREDICTION_POST_CLOSE})
_SIMULATOR_PROBE_TTL_S = 15.0
#: Oldest verdict still used while a refresh runs; over two executor ticks, so a tick-driven ask always finds one.
_SIMULATOR_VERDICT_MAX_AGE_S = 150.0
_simulator_probe_cache: tuple[float, bool] | None = None
_simulator_probe_thread: threading.Thread | None = None


def _probe_simulator() -> None:
    """One blocking `GET /health` of the stock_simulator service; stores the verdict."""
    global _simulator_probe_cache
    ok = False
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.stock_simulator.client import StockSimulatorClient, StockSimulatorClientError

        try:
            StockSimulatorClient().health_check()
            ok = True
        except StockSimulatorClientError:
            ok = False
    except ImportError:
        _warn_gate_off_once()
        ok = True  # no Trade checkout to probe with: the gate is off, loudly (same as the host-pressure gate)
    finally:
        _simulator_probe_cache = (time.monotonic(), ok)


def _simulator_reachable() -> bool:
    """The last probe's verdict, never waiting for one: this is asked on the API's event loop.

    A verdict older than ~15 s starts a refresh in a background thread. With no usable verdict yet the
    answer is "unreachable": the job stays pending and the next tick asks again.
    """
    global _simulator_probe_thread
    cached = _simulator_probe_cache
    age = None if cached is None else time.monotonic() - cached[0]
    if age is None or age >= _SIMULATOR_PROBE_TTL_S:
        if _simulator_probe_thread is None or not _simulator_probe_thread.is_alive():
            _simulator_probe_thread = threading.Thread(target=_probe_simulator, name="simulator-probe", daemon=True)
            _simulator_probe_thread.start()
    return cached is not None and age < _SIMULATOR_VERDICT_MAX_AGE_S and cached[1]


def dependency_defer_reason(job_type: str, *, probe=None) -> str | None:
    """`dependency:stock_simulator_unreachable` while the simulator does not answer and *job_type* needs it."""
    if job_type not in SIMULATOR_DEPENDENT_JOB_TYPES:
        return None
    return None if (probe or _simulator_reachable)() else "dependency:stock_simulator_unreachable"


def defer_reason(job_type: str) -> str | None:
    """THE dispatch deferral question (host starved, or a dependency down): a deferral is never a failure."""
    return host_pressure_defer_reason(job_type) or dependency_defer_reason(job_type)


_gate_off_warned = False


def _warn_gate_off_once() -> None:
    global _gate_off_warned
    if not _gate_off_warned:
        _gate_off_warned = True
        import logging

        logging.getLogger(__name__).warning("trade_integrations.host_pressure unavailable: host-pressure gate is OFF")
