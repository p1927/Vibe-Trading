"""Entry points run the one-time legacy-state migration (issue #904)."""

from __future__ import annotations

import cli.commands.dispatch as _cmd_dispatch

import pytest

from src.config import migrate

# Bind the real get_env_config before any test stubs the accessor: a first import under a stub keeps it.
import src.scheduled_research.executor  # noqa: E402,F401


@pytest.fixture(autouse=True)
def _no_scheduler(monkeypatch: pytest.MonkeyPatch) -> None:
    """The lifespan tests cover wiring order; no scheduler loop may start in them."""
    monkeypatch.setenv("VIBE_TRADING_ENABLE_SCHEDULER", "0")


@pytest.fixture()
def record_migration(monkeypatch: pytest.MonkeyPatch) -> list[int]:
    calls: list[int] = []
    monkeypatch.setattr(
        migrate, "migrate_legacy_state", lambda *a, **k: calls.append(1) or []
    )
    return calls


def test_cli_main_runs_migration(
    monkeypatch: pytest.MonkeyPatch, record_migration: list[int]
) -> None:
    import importlib


    cli_main = importlib.import_module("cli.main")

    monkeypatch.setattr(cli_main, "_is_interactive_invocation", lambda argv: False)
    monkeypatch.setattr(_cmd_dispatch, "main", lambda argv: 0)

    assert cli_main.main(["list"]) == 0
    assert record_migration


def test_mcp_server_main_runs_migration(
    monkeypatch: pytest.MonkeyPatch, record_migration: list[int]
) -> None:
    import mcp_server

    monkeypatch.setattr(
        "sys.argv", ["vibe-trading-mcp", "--transport", "stdio"]
    )
    monkeypatch.setattr(mcp_server.mcp, "run", lambda **kwargs: None)

    mcp_server.main()
    assert record_migration


def test_api_startup_runs_migration(
    monkeypatch: pytest.MonkeyPatch, record_migration: list[int]
) -> None:
    import asyncio

    import api_server

    monkeypatch.setattr("src.preflight_startup.run_boot_gate", lambda console: [])
    monkeypatch.setattr("src.preflight_startup.start_background_probes", lambda console: None)
    monkeypatch.setattr(
        "src.api.scheduled_routes._start_scheduled_research_executor", lambda: None
    )
    monkeypatch.setattr("src.trade.job_watchdog.start_job_watchdog", lambda: None)
    monkeypatch.setattr("src.api.loop_stall_watchdog.start_loop_stall_watchdog", lambda: None)
    monkeypatch.setattr(
        "src.config.accessor.get_env_config",
        lambda: type(
            "Cfg",
            (),
            {
                "agent_tuning": type(
                    "Tuning", (), {"vibe_trading_channels_auto_start": False}
                )()
            },
        )(),
    )

    asyncio.run(api_server._run_startup_preflight())
    assert record_migration


def test_api_lifespan_preserves_startup_and_shutdown_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    import api_server

    events: list[str] = []

    monkeypatch.setattr(
        migrate,
        "migrate_legacy_state",
        lambda: events.append("migration"),
    )
    monkeypatch.setattr(
        "src.preflight_startup.run_boot_gate",
        lambda console: events.append("preflight") or [],
    )
    monkeypatch.setattr(
        "src.preflight_startup.start_background_probes",
        lambda console: events.append("probes"),
    )
    # lifecycle.py imports these function-locally from their home modules (since the
    # c141926c extraction), so patching the api_server re-exports would not reach them.
    monkeypatch.setattr(
        "src.api.scheduled_routes._start_scheduled_research_executor",
        lambda: events.append("scheduler-start"),
    )

    async def start_channels() -> None:
        events.append("channels-start")

    async def stop_channels() -> None:
        events.append("channels-stop")

    async def stop_scheduler() -> None:
        events.append("scheduler-stop")

    monkeypatch.setattr("src.api.channels_routes._start_channel_runtime", start_channels)
    monkeypatch.setattr(api_server, "_stop_channel_runtime", stop_channels)
    monkeypatch.setattr(api_server, "_stop_scheduled_research_executor", stop_scheduler)
    monkeypatch.setattr("src.trade.job_watchdog.start_job_watchdog", lambda: None)
    monkeypatch.setattr("src.api.loop_stall_watchdog.start_loop_stall_watchdog", lambda: None)
    monkeypatch.setattr("src.trade.job_watchdog.stop_job_watchdog", lambda: None)
    monkeypatch.setattr(
        "src.config.accessor.get_env_config",
        lambda: type(
            "Cfg",
            (),
            {
                "agent_tuning": type(
                    "Tuning", (), {"vibe_trading_channels_auto_start": True}
                )()
            },
        )(),
    )

    async def scenario() -> None:
        async with api_server._lifespan(api_server.app):
            events.append("serving")

    asyncio.run(scenario())

    assert events == [
        "migration",
        "preflight",
        "scheduler-start",
        "channels-start",
        "probes",
        "serving",
        "channels-stop",
        "scheduler-stop",
    ]


def test_api_lifespan_stops_scheduler_when_channel_shutdown_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    import api_server

    events: list[str] = []

    async def startup() -> None:
        events.append("startup")

    async def stop_channels() -> None:
        events.append("channels-stop")
        raise RuntimeError("channel shutdown failed")

    async def stop_scheduler() -> None:
        events.append("scheduler-stop")

    monkeypatch.setattr(api_server, "_run_startup_preflight", startup)
    monkeypatch.setattr(api_server, "_stop_channel_runtime", stop_channels)
    monkeypatch.setattr(api_server, "_stop_scheduled_research_executor", stop_scheduler)

    async def scenario() -> None:
        async with api_server._lifespan(api_server.app):
            events.append("serving")

    with pytest.raises(RuntimeError, match="channel shutdown failed"):
        asyncio.run(scenario())

    assert events == ["startup", "serving", "channels-stop", "scheduler-stop"]
