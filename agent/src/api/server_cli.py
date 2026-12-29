"""CLI server startup kept separate from the API route assembler."""
from __future__ import annotations

from pathlib import Path
from fastapi import FastAPI
from src.api.security import (
    _is_loopback_bind_host, _configured_api_key, install_access_log_redaction_filter,
)


def serve(app: FastAPI, argv: list[str] | None, *, repo_root: Path) -> int:
    """Start the API server from CLI-style arguments."""
    import argparse
    import subprocess
    import uvicorn
    from src.api.helpers import SPAStaticFiles

    parser = argparse.ArgumentParser(description="Vibe-Trading Server")
    parser.add_argument("--port", type=int, default=8000, help="Listen port (default 8000)")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address")
    parser.add_argument("--dev", action="store_true", help="Dev mode: spawn Vite on :5173")
    parser.add_argument(
        "--reload", action="store_true",
        help="Auto-restart on backend code changes (agent/ + the monorepo integrations/ tree)",
    )
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2

    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.service_lock import acquire_service_lock

        acquire_service_lock("vibetrading-agent", port=args.port)
    except ImportError:
        pass  # trade_integrations not on path (standalone vibe-trading install)

    if not _is_loopback_bind_host(args.host) and not _configured_api_key():
        print(
            f"[warn] Binding to {args.host} without API_AUTH_KEY set. "
            f"Remote requests are rejected by the loopback peer-IP check, "
            f"but consider using --host 127.0.0.1 for local-only access."
        )

    frontend_dist = repo_root / "frontend" / "dist"
    frontend_root = repo_root / "frontend"

    vite_proc = None
    if args.dev and frontend_root.exists():
        print("[dev] Starting Vite dev server on :5173 ...")
        vite_proc = subprocess.Popen(
            ["npx", "vite", "--host", "127.0.0.1"],  # dev server: loopback only, like the API's default bind
            cwd=str(frontend_root),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        print(f"[dev] Vite PID={vite_proc.pid}")
        print("[dev] Frontend: http://localhost:5173")
        print(f"[dev] API: http://localhost:{args.port}")
    elif frontend_dist.exists():
        if not any(getattr(route, "path", None) == "/" for route in app.routes):
            app.mount("/", SPAStaticFiles(directory=str(frontend_dist), html=True), name="frontend")
        print(f"[prod] Frontend served from {frontend_dist}")
    else:
        print(f"[warn] No frontend build found at {frontend_dist}")
        print("[warn] Run: cd frontend && npm run build")

    print("=" * 50)
    print("  Vibe-Trading Server")
    print(f"  http://127.0.0.1:{args.port}")
    print("=" * 50)

    # Redact api_key=/ticket= values from Uvicorn's access log (it logs the full
    # request line including the query string). Installed before run() so the
    # filter is attached when Uvicorn configures its loggers.
    install_access_log_redaction_filter()

    try:
        # uvicorn's default graceful-shutdown timeout (None) waits forever for open
        # connections, and a long-lived SSE stream (/trade/command-center/stream) never
        # closes itself, so both paths bound it (hung live twice, 2026-08-30).
        if args.reload:
            _run_reloading(args.host, args.port, repo_root / "agent")
        else:
            uvicorn.run(app, host=args.host, port=args.port, log_level="info", timeout_graceful_shutdown=3)
    finally:
        if vite_proc:
            vite_proc.terminate()
            print("[dev] Vite stopped")
    return 0



def _run_reloading(host: str, port: int, agent_dir: Path) -> None:
    """Run ``api_server:app`` under uvicorn's reloader, watching the code this process imports.

    A subprocess of uvicorn's own CLI, not ``uvicorn.run(reload=True)``: the latter's spawn
    workers must re-import ``__main__``, which fails when launched through the vibe-trading CLI.
    """
    import subprocess
    import sys

    reload_dirs = [agent_dir]
    try:
        from src.trade.hub_bridge import trade_repo_root

        repo_root = trade_repo_root()
    except Exception:
        repo_root = None
    if repo_root is not None:
        # Mirrors hub_bridge.ensure_trade_stack_path()'s sys.path insertions.
        reload_dirs += [d for d in (repo_root / "integrations", repo_root / "tradingagents") if d.is_dir()]
    print(f"[dev] Auto-reload watching: {', '.join(map(str, reload_dirs))}")
    cmd = [
        sys.executable, "-m", "uvicorn", "api_server:app",
        "--host", host, "--port", str(port), "--log-level", "info",
        "--reload", "--timeout-graceful-shutdown", "3",
    ]
    for directory in reload_dirs:
        cmd += ["--reload-dir", str(directory)]
    subprocess.run(cmd, cwd=str(agent_dir))
