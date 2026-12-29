#!/usr/bin/env python3
"""Vibe-Trading API Server - RESTful API for finance research and backtesting.

Thin assembler: creates the FastAPI app, mounts middleware, registers route
modules, and re-exports symbols for test compatibility.  All shared
infrastructure lives in ``src.api.{security,models,helpers,state}``.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, HTTPException, Request, status  # noqa: F401
from fastapi.responses import FileResponse  # noqa: F401
from fastapi.middleware.cors import CORSMiddleware
from rich.console import Console

from cli._version import __version__ as APP_VERSION
from src.ui_services import build_run_analysis, load_run_context  # noqa: F401

# UTF-8 on Windows
import sys as _sys
for _s in ("stdout", "stderr"):
    _r = getattr(getattr(_sys, _s, None), "reconfigure", None)
    if callable(_r):
        _r(encoding="utf-8", errors="replace")

# ---------------------------------------------------------------------------
# Extracted infrastructure — re-exported for route-module and test access
# ---------------------------------------------------------------------------

from src.api.security import (  # noqa: F401, E402
    _get_cors_origins,
    _DEFAULT_CORS_ORIGINS,
    _apply_security_headers,
    _consume_sse_ticket,
    _default_gateway_ips,
    _host_without_port,
    _is_local_client,
    _is_loopback_bind_host,
    _mint_sse_ticket,
    _parse_cors_origins,
    _parse_extra_cors_origins,
    _redact_query_secrets,
    _reject_untrusted_loopback_host,
    _require_shutdown_authorization,
    _security,
    _shell_tools_enabled_for_request,
    _validate_api_auth,
    install_access_log_redaction_filter,
    require_auth,
    require_event_stream_auth,
    require_local_or_auth,
    require_settings_write_auth,
)

from src.api.models import (  # noqa: F401, E402
    Artifact,
    BacktestMetrics,
    RAGSelection,
    RunInfo,
    RunResponse,
)

from src.api.helpers import (  # noqa: F401, E402
    AGENT_DIR,
    ENV_EXAMPLE_PATH,
    ENV_PATH,
    LEGACY_ENV_PATH,
    RUNS_DIR,
    SESSIONS_DIR,
    UPLOADS_DIR,
    _coerce_float,
    _coerce_int,
    _ensure_agent_env_file,
    _format_env_value,
    _is_configured_secret,
    _is_spa_html_route,
    _project_relative_path,
    _read_env_values,
    _SAFE_PATH_PARAM_RE,
    _spa_html_deep_link_fallback,
    _strip_env_value,
    _validate_path_param,
    _write_env_values,
)

from src.api.state import (  # noqa: F401, E402
    _channel_bus,
    _channel_manager,
    _channel_runtime,
    _get_channel_runtime,
    _get_session_service,
    _session_service,
)

console = Console()
logger = logging.getLogger(__name__)

from src.api.runtime_activity import runtime_activity_middleware  # noqa: E402
from src.tools.redaction import RedactErrorResponses  # noqa: E402
from src.api.channels_routes import (  # noqa: F401, E402
    _start_channel_runtime,
    _stop_channel_runtime,
)
from src.api.scheduled_routes import (  # noqa: F401, E402
    _start_scheduled_research_executor,
    _stop_scheduled_research_executor,
)


# --- Lifecycle (extracted to src/api/lifecycle.py; re-exported for test/monkeypatch access) ---
from src.api.lifecycle import (  # noqa: F401, E402
    _configure_process_logging,
    _run_startup_preflight,
    _stop_scheduled_research_on_shutdown,
)


@asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    """Run API startup and guaranteed reverse-order shutdown."""
    try:
        await _run_startup_preflight()
        yield
    finally:
        from src.scheduling import automation

        from src.notifications import service as notifications

        try:
            await notifications.stop()
        finally:
            try:
                await _stop_scheduled_research_on_shutdown()
            finally:
                await automation.stop()
        # Reap background work this host owns before its runtime disappears.
        # Read the existing service rather than _get_session_service(): a
        # shutdown must not create the very object it is trying to release.
        import src.api.state as _api_state

        service = getattr(_api_state, "_session_service", None)
        if service is not None:
            pending = await asyncio.to_thread(service.shutdown, timeout=5.0)
            if pending:
                logger.warning("Background cleanup incomplete at shutdown: %s", pending)


app = FastAPI(
    title="Vibe-Trading API",
    description="Vibe-Trading API: natural-language finance research, backtesting, and swarm workflows",
    version=APP_VERSION,
    docs_url=None,  # docs/redoc/openapi re-registered behind require_auth
    redoc_url=None,  # in register_system_routes -- see the rationale there
    openapi_url=None,
    lifespan=_lifespan,
)

app.add_middleware(RedactErrorResponses)  # added first, so innermost: every route's error body
app.add_middleware(
    CORSMiddleware,
    allow_origins=_get_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.middleware("http")(_reject_untrusted_loopback_host)
app.middleware("http")(_spa_html_deep_link_fallback)
app.middleware("http")(_apply_security_headers)
app.middleware("http")(runtime_activity_middleware)


# Route registration + re-exports

# --- Runs ---
from src.api.runs_routes import register_runs_routes  # noqa: E402
register_runs_routes(app)

from src.api.runs_routes import _build_response_from_run_dir  # noqa: F401, E402
from src.api.attribution_routes import register_attribution_routes  # noqa: E402
register_attribution_routes(app)

# --- Sessions ---
from src.api.sessions_routes import register_sessions_routes  # noqa: E402
register_sessions_routes(app)

from src.api.research_lab_routes import register_research_lab_routes  # noqa: E402
register_research_lab_routes(app, require_auth, require_settings_write_auth)

from src.api.project_routes import register_project_routes  # noqa: E402
register_project_routes(app, require_auth, require_settings_write_auth)

# --- System ---
from src.api.system_routes import register_system_routes  # noqa: E402
register_system_routes(app)

from src.api.system_routes import _terminate_current_process  # noqa: F401, E402

# --- Settings ---
from src.api.settings_routes import register_settings_routes  # noqa: E402
register_settings_routes(app)

from src.api.settings_routes import (  # noqa: F401, E402
    _baostock_supported,
    _baostock_installed,
)

from src.api.custom_provider_routes import register_custom_provider_routes  # noqa: E402
register_custom_provider_routes(app, require_local_or_auth, require_settings_write_auth)

# --- Uploads ---
from src.api.uploads_routes import register_uploads_routes  # noqa: E402
register_uploads_routes(app)

from src.api.uploads_routes import (  # noqa: F401, E402
    MAX_UPLOAD_SIZE,
    _UPLOAD_CHUNK_SIZE,
)

# --- Channels ---
from src.api.channels_routes import register_channels_routes  # noqa: E402
register_channels_routes(app)
from src.api.channels_config_routes import register_channels_config_routes  # noqa: E402
register_channels_config_routes(app)


# --- Swarm ---
from src.api.desk_run_routes import register_desk_run_routes  # noqa: E402
register_desk_run_routes(app)
from src.api.desk_routes import register_desk_routes  # noqa: E402
register_desk_routes(app)


# --- Live trading ---
from src.api.live_routes import register_live_routes  # noqa: E402
register_live_routes(app)
from src.api.trade_routes import register_trade_and_watch_routes as _register_trade_and_watch_routes; _register_trade_and_watch_routes(app)  # noqa: E402,E702

# --- Read-only portfolio dashboard ---
from src.api.portfolio_routes import register_portfolio_routes  # noqa: E402
register_portfolio_routes(app)
from src.api.paper_trade_routes import register_paper_trade_routes  # noqa: E402
register_paper_trade_routes(app)

from src.api.connection_routes import register_connection_routes  # noqa: E402
register_connection_routes(app)

from src.api.live_routes import (  # noqa: F401, E402
    CommitMandateRequest,
    MandateLimits,
    ActiveMandateState,
    LiveBrokerStatus,
    LiveRunnerUnavailable,
    _runner_tasks,
    _runner_factory,
    _emit_live_event,
    _fetch_broker_ceilings,
    _live_account_choices,
    _mandate_account_ref,
    _active_mandate_state,
    _runner_liveness_state,
    _live_broker_adapter,
    _build_live_runner,
    _drive_runner,
    _stop_live_runners,
    _connector_verify_cache,
    _check_connector_status,
)

# --- Autonomous agents ---
from src.api.autonomous_routes import autonomous_router, register_record_errors  # noqa: E402
app.include_router(autonomous_router)
register_record_errors(app)
from src.api.qveris_routes import qveris_router  # noqa: E402  # QVERIS-INTEGRATION
app.include_router(qveris_router)  # QVERIS-INTEGRATION

# --- Dual-board advisory/agent UI (2026-08-25-dual-board-advisory-agent-ui) ---
from src.api.board_routes import board_router  # noqa: E402
app.include_router(board_router)

# --- Advisory board (Board 1) live candidates + approve (2026-08-25-advisory-board-live-prediction-approve-reject-ui) ---
from src.api.advisory_routes import advisory_router  # noqa: E402
app.include_router(advisory_router)

# --- Live positions forecast board (2026-08-25-live-positions-forecast-band-board) ---
from src.api.positions_routes import positions_router  # noqa: E402
app.include_router(positions_router)

# --- Agent memory viewing/curation (2026-08-29-memory-management-http-api) ---
from src.api.memory_routes import memory_router  # noqa: E402
app.include_router(memory_router)

# --- Alpha Zoo ---
from src.api.alpha_routes import register_alpha_routes  # noqa: E402
register_alpha_routes(app, require_write_auth=require_settings_write_auth)

# --- Options analysis ---
from src.api.options_routes import register_options_routes  # noqa: E402
register_options_routes(app)

# --- Execution advisor (module 7) ---
from src.api.execution_advisor_routes import register_execution_advisor_routes  # noqa: E402
register_execution_advisor_routes(app)

# --- Knowledge engine (module 8) ---
from src.api.knowledge_engine_routes import register_knowledge_engine_routes  # noqa: E402
register_knowledge_engine_routes(app)
from src.api.market_routes import router as market_router  # noqa: E402
app.include_router(market_router)

from src.api.shannon_routes import register_shannon_routes  # noqa: E402
register_shannon_routes(app, require_auth)

# --- Auth helpers (SSE tickets) ---
from src.api.auth_routes import register_auth_routes  # noqa: E402
register_auth_routes(app)

# --- Observability (Tier 0 agent SSOT issues/events) ---
from src.api.observability_routes import observability_router  # noqa: E402
app.include_router(observability_router)

# --- OpenBB Workspace agent bridge (GET /agents.json, POST /v1/query) ---
# No-op unless the optional `openbb` extra is installed; self-reports either way.
from src.openbb_bridge import try_register_openbb_routes  # noqa: E402  # OPENBB-WORKSPACE-INTEGRATION
try_register_openbb_routes(app)

# --- Scheduled research ---
from src.api.scheduled_routes import register_scheduled_routes  # noqa: E402
register_scheduled_routes(app)

# --- Unified scheduler registry (cross-service, Mechanism A stays on /scheduled-runs) ---
from src.api.scheduler_registry_routes import register_scheduler_registry_routes  # noqa: E402
register_scheduler_registry_routes(app)

from src.api.scheduled_routes import (  # noqa: E402, F401
    CreateScheduledRunRequest,
    ScheduledRunResponse,
    _dispatch_scheduled_research_job,
    _get_scheduled_research_executor,
    _scheduled_research_scheduler_enabled,
)


# ============================================================================
# Main Entry Point
# ============================================================================

# CLI entry point lives in src/api/server_cli.py; re-exported here as api_server.serve_main for
# external callers (cli/commands/dispatch.py, the desktop Electron backend manager, tests).
def serve_main(argv: list[str] | None = None) -> int:
    """Start the API server, preserving the module's public CLI entry point."""
    from src.api.server_cli import serve

    return serve(app, argv, repo_root=Path(__file__).resolve().parent.parent)


if __name__ == "__main__":
    raise SystemExit(serve_main())
