"""Fork-only: refuse a hand-run server that would squat a Trade stack port."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Optional

from cli.commands import common
from src.config.accessor import get_env_value


def _trade_stack_root() -> Optional[Path]:
    """Walk up from the agent directory looking for the Trade monorepo's launch.json.

    Only fires for an in-place checkout (including an editable install of
    this package from within it) — a real standalone pip install elsewhere
    has no such ancestor and this returns None.
    """
    for parent in common.AGENT_DIR.parents:
        if (parent / ".claude" / "launch.json").is_file():
            return parent
    return None


def _trade_stack_launch_ports(root: Path) -> set[int]:
    try:
        data = json.loads((root / ".claude" / "launch.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    ports: set[int] = set()
    for cfg in data.get("configurations", []) or []:
        port = cfg.get("port")
        if isinstance(port, int):
            ports.add(port)
    return ports


def refuse_if_monorepo_port_squat(port: int, invocation: str) -> Optional[int]:
    """Refuse to bind ``port`` if this is a rogue standalone invocation of
    this CLI inside the Trade monorepo, squatting a port ``.claude/launch.json``
    already assigns to a stack-managed service.

    ``trade``'s own stack scripts set ``TRADE_STACK_MANAGED=1`` before
    launching this CLI, so those legitimate launches always pass. This
    guards against exactly what it says: someone running
    ``vibe-trading serve``/``vibe-trading dev`` by hand inside this checkout,
    which independently defaults to the same 8899/5899 ports as
    launch.json and can silently squat them with an unmanaged process — see
    ``.claude/backlog`` for the incident this was written to prevent.
    """
    if get_env_value("TRADE_STACK_MANAGED", None) == "1":
        return None
    if get_env_value("VIBE_TRADING_ALLOW_STANDALONE", None) == "1":
        return None
    root = _trade_stack_root()
    if root is None:
        return None
    if port not in _trade_stack_launch_ports(root):
        return None
    common.console.print(
        common.Panel(
            f"[red]Refusing to bind :{port}[/red] — this checkout is the Trade "
            f"monorepo and [cyan].claude/launch.json[/cyan] already assigns :{port} "
            "to a stack-managed service.\n\n"
            f"Running [bold]vibe-trading {invocation}[/bold] directly here bypasses "
            "stack bookkeeping (env sync, port-claim tracking, dependency startup) "
            "and can squat the port with an unmanaged process.\n\n"
            "[dim]Use instead:[/dim]\n"
            "  [cyan]./trade dev[/cyan]   (hot-reload dev mode)\n"
            "  [cyan]./trade up[/cyan]    (background stack)\n\n"
            "[dim]Running vibe-trading standalone here on purpose (e.g. isolated "
            "testing)? Set VIBE_TRADING_ALLOW_STANDALONE=1 to bypass this check.[/dim]",
            title="vibe-trading",
            border_style="red",
            padding=(0, 1),
        )
    )
    return common.EXIT_USAGE_ERROR


def refuse_serve(argv: list[str] | None) -> Optional[int]:
    """Apply the guard to ``serve`` arguments, reading ``--port`` from them."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--port", type=int, default=8000)
    port = parser.parse_known_args(argv or [])[0].port
    return refuse_if_monorepo_port_squat(port, f"serve --port {port}")
