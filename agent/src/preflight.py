"""Startup preflight checks for data sources and LLM provider.

Runs connectivity checks at startup and prints a status table.
Non-critical failures are warnings (degraded functionality),
LLM provider failure is critical (blocks startup).
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from importlib.util import find_spec
from typing import List, Optional

from rich.console import Console
from rich.table import Table

from src.config.accessor import get_env_config, reset_env_config


@dataclass(frozen=True)
class CheckResult:
    """Result of a single preflight check."""

    name: str
    status: str  # "ready", "error", "not_configured", "skipped"
    message: str
    impact: str  # what breaks if this fails
    critical: bool = False


def critical_failures(results: List[CheckResult]) -> List[str]:
    """Names of the checks that declare themselves critical and are not ready.

    Non-empty means the stack cannot function, and every caller that starts work on top of
    preflight -- the API lifespan (`src/api/lifecycle.py`), `run` and the REPL
    (`cli/_legacy.py`) -- refuses to proceed on it. One rule, stated once, so the banner's
    "Critical check failed" and the decision to stop can never disagree.
    """
    return [r.name for r in results if r.critical and r.status != "ready"]


# Matches the placeholder credential shapes used throughout
# agent/.env.example (e.g. "sk-or-...here", "sk-xxx", "gsk_xxx", "xxx",
# "your-tushare-token") so a freshly-copied template .env that was never
# actually filled in fails loudly here, at startup, instead of surfacing
# later as a slow TLS-timeout stall against a real provider endpoint with a
# fake key. See:
# .claude/backlog/archive/items/2026-09-03-vibe-agent-openrouter-default-config-drift.md
# .claude/backlog/items/2026-09-04-openrouter-broader-audit-and-env-precedence.md
_PLACEHOLDER_CREDENTIAL_RE = re.compile(
    r"(^xxx$)|(xxx$)|(\.\.\.here$)|(^your[-_])", re.IGNORECASE
)


def _is_placeholder_credential(value: str) -> bool:
    """Return True if ``value`` looks like an un-filled-in template credential."""
    value = (value or "").strip()
    if not value:
        return False
    return bool(_PLACEHOLDER_CREDENTIAL_RE.search(value))


def _check_llm_provider(ping: bool = True) -> CheckResult:
    """Verify LLM provider connectivity.

    ``ping=False`` runs every local configuration check and skips the network round trip; the API
    boot gate uses it and probes reachability after startup (src/preflight_startup.py).
    """
    from src.providers.llm import _ensure_dotenv, _sync_provider_env, provider_diagnostics

    _ensure_dotenv()
    # The EnvConfig singleton may have been cached before _ensure_dotenv() loaded the .env file
    # (e.g. by an import-time config read). Rebuild it from the now-populated os.environ.
    reset_env_config()
    _cfg = get_env_config()
    provider = _cfg.llm.langchain_provider.strip()
    model = _cfg.llm.langchain_model_name.strip()

    if not provider:
        return CheckResult(
            name="LLM Provider",
            status="not_configured",
            message="LANGCHAIN_PROVIDER not set in .env",
            impact="agent cannot function",
            critical=True,
        )
    if not model:
        return CheckResult(
            name=f"LLM ({provider})",
            status="not_configured",
            message="LANGCHAIN_MODEL_NAME not set in .env",
            impact="agent cannot function",
            critical=True,
        )

    from src.providers.provider_gate import assert_adapter_served_provider

    try:
        assert_adapter_served_provider(provider)
    except RuntimeError as exc:
        return CheckResult(
            name=f"LLM ({provider})",
            status="error",
            message=str(exc),
            impact="agent cannot function",
            critical=True,
        )

    _sync_provider_env()
    diagnostics = provider_diagnostics()
    base_url = os.getenv("OPENAI_BASE_URL", "") or os.getenv("OPENAI_API_BASE", "")  # noqa: env-gate — diagnostic base URL fallback
    proxy_label = ",".join(sorted(diagnostics.get("proxy", {}).keys())) or "none"
    diag_hint = (
        f"base={diagnostics['base_url']} "
        f"timeout={diagnostics['timeout_seconds']}s "
        f"retries={diagnostics['max_retries']} "
        f"proxy={proxy_label}"
    )

    if provider.lower() in {"openai-codex", "openai_codex"}:
        try:
            from src.providers.openai_codex import get_openai_codex_login_status

            token = get_openai_codex_login_status()
        except Exception as exc:
            return CheckResult(
                name=f"LLM ({provider})",
                status="error",
                message=f"OAuth status unavailable: {exc}",
                impact="run `vibe-trading provider login openai-codex`",
                critical=True,
            )
        if not token:
            return CheckResult(
                name=f"LLM ({provider})",
                status="not_configured",
                message="ChatGPT OAuth login not found",
                impact="run `vibe-trading provider login openai-codex`",
                critical=True,
            )
        account = getattr(token, "account_id", None) or "authenticated account"
        return CheckResult(
            name=f"LLM ({provider})",
            status="ready",
            message=f"{model} via ChatGPT OAuth ({account}) | {diag_hint}",
            impact="",
        )

    if provider.lower() in {"copilot", "github-copilot"}:
        from src.providers.copilot_auth import get_copilot_auth_status

        authenticated, status_message = get_copilot_auth_status()
        if not authenticated:
            return CheckResult(
                name=f"LLM ({provider})",
                status="not_configured",
                message=f"Copilot SDK: {status_message}",
                impact="run `gh auth login`, `copilot`, or set COPILOT_GITHUB_TOKEN",
                critical=True,
            )
        return CheckResult(
            name=f"LLM ({provider})",
            status="ready",
            message=f"{model} via Copilot SDK ({status_message}) | {diag_hint}",
            impact="",
        )

    if not base_url:
        return CheckResult(
            name=f"LLM ({provider})",
            status="not_configured",
            message=f"base URL not set for {provider} | {diag_hint}",
            impact="agent cannot function",
            critical=True,
        )

    from src.providers.capabilities import get_llm_credentials

    api_key = get_llm_credentials(provider, model).get("api_key", "")
    if _is_placeholder_credential(api_key):
        return CheckResult(
            name=f"LLM ({provider})",
            status="error",
            message=(
                f"credential for {provider} still looks like the .env.example "
                f"placeholder — never actually configured | {diag_hint}"
            ),
            impact="agent cannot function (would otherwise stall on a slow "
            "TLS/auth failure against the real endpoint)",
            critical=True,
        )

    if not ping:
        return CheckResult(
            name=f"LLM ({provider})",
            status="ready",
            message=f"{model} via {diagnostics['base_url']} (configured; reachability probed after startup) | {diag_hint}",
            impact="",
        )

    # Ping the base URL
    try:
        from trade_integrations.http import get

        # Strip /v1 suffix for health check, just test TCP+SSL
        ping_url = base_url.rstrip("/")
        if ping_url.endswith("/v1"):
            ping_url = ping_url[:-3]
        get(ping_url, timeout=10, allow_redirects=False)
        return CheckResult(
            name=f"LLM ({provider})",
            status="ready",
            message=f"{model} via {diagnostics['base_url']} | {diag_hint}",
            impact="",
        )
    except Exception as exc:
        return CheckResult(
            name=f"LLM ({provider})",
            status="error",
            message=f"{type(exc).__name__}: {exc} | {diag_hint}",
            impact="agent cannot function",
            critical=True,
        )


def _check_okx() -> CheckResult:
    """Check OKX public API reachability."""
    try:
        from trade_integrations.http import get

        resp = get(
            "https://www.okx.com/api/v5/market/candles",
            params={"instId": "BTC-USDT", "bar": "1D", "limit": "1"},
            timeout=10,
        )
        data = resp.json()
        if data.get("code") == "0":
            return CheckResult(name="OKX API", status="ready", message="reachable", impact="")
        return CheckResult(
            name="OKX API",
            status="error",
            message=f"API returned code={data.get('code')}: {data.get('msg', '')}",
            impact="crypto backtest unavailable",
        )
    except Exception as exc:
        return CheckResult(
            name="OKX API",
            status="error",
            message=f"{type(exc).__name__}: {exc}",
            impact="crypto backtest unavailable",
        )


def _check_yfinance() -> CheckResult:
    """Check yfinance availability."""
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.ml_runtime_env import prepare_yfinance_runtime

        prepare_yfinance_runtime()
    except Exception:
        pass

    try:
        import yfinance  # noqa: F401
    except ImportError:
        return CheckResult(
            name="yfinance",
            status="skipped",
            message="package not installed",
            impact="US/HK equity backtest unavailable",
        )

    try:
        import yfinance as yf

        ticker = yf.Ticker("AAPL")
        info = ticker.fast_info
        if hasattr(info, "last_price") and info.last_price:
            return CheckResult(name="yfinance", status="ready", message="reachable", impact="")
        return CheckResult(name="yfinance", status="ready", message="reachable (no price data)", impact="")
    except Exception as exc:
        return CheckResult(
            name="yfinance",
            status="error",
            message=f"{type(exc).__name__}: {exc}",
            impact="US/HK equity backtest unavailable",
        )


def _check_tushare() -> CheckResult:
    """Check Tushare token configuration."""
    token = get_env_config().data.tushare_token.strip()
    if not token or token == "your-tushare-token":
        return CheckResult(
            name="Tushare",
            status="not_configured",
            message="TUSHARE_TOKEN not set (optional)",
            impact="A-share data unavailable",
        )

    try:
        import tushare  # noqa: F401
    except ImportError:
        return CheckResult(
            name="Tushare",
            status="skipped",
            message="package not installed",
            impact="A-share data unavailable",
        )

    return CheckResult(name="Tushare", status="ready", message="token configured", impact="")


def _check_akshare() -> CheckResult:
    """Check akshare availability."""
    if find_spec("akshare") is None:
        return CheckResult(
            name="akshare",
            status="skipped",
            message="package not installed",
            impact="A-share/forex fallback unavailable",
        )
    return CheckResult(name="akshare", status="ready", message="installed", impact="")


def _check_content_filter_threshold() -> CheckResult:
    """Report the configured content filter warning threshold."""
    threshold = get_env_config().agent_tuning.content_filter_warning_threshold
    return CheckResult(
        name="Content Filter Threshold",
        status="ready",
        message=f"{threshold:.0%} (set via CONTENT_FILTER_WARNING_THRESHOLD)",
        impact="",
    )


def _check_ccxt() -> CheckResult:
    """Check ccxt availability."""
    try:
        import ccxt  # noqa: F401
    except ImportError:
        return CheckResult(
            name="ccxt",
            status="skipped",
            message="package not installed",
            impact="crypto fallback unavailable",
        )
    return CheckResult(name="ccxt", status="ready", message="installed", impact="")


# -- Status icons and colors --------------------------------------------------

_STATUS_DISPLAY = {
    "ready": ("[green]OK[/green]", "green"),
    "error": ("[red]FAIL[/red]", "red"),
    "not_configured": ("[yellow]N/A[/yellow]", "yellow"),
    "skipped": ("[dim]SKIP[/dim]", "dim"),
}


def run_preflight(console: Optional[Console] = None) -> List[CheckResult]:
    """Run all preflight checks and print results.

    Args:
        console: Rich console for output. Creates one if not provided.

    Returns:
        List of check results.
    """
    if console is None:
        console = Console()

    from src.preflight_checks import check_environment, check_prediction_ml

    # check_environment() must run to completion before anything else: it
    # calls bootstrap_environment(), which is the authoritative env loader
    # and sets a global "already bootstrapped" flag other code (notably
    # _check_llm_provider()'s legacy _ensure_dotenv() path) checks to decide
    # whether to skip its own, independent .env reload. That flag isn't
    # synchronized against bootstrap_environment()'s own lock from the
    # outside — sequentially this was never a problem (check_environment was
    # always first in the list, so the flag was always already True by the
    # time anything else looked at it), but running every check concurrently
    # let _check_llm_provider check the flag *while* check_environment was
    # still mid-bootstrap, see it as not-yet-done, and independently reload
    # config from a different env snapshot — observed live as the LLM
    # provider check resolving to the wrong provider ("openai", unconfigured)
    # despite .env correctly specifying another one. Run this one check
    # first, synchronously (cheap — no network I/O, unlike the rest), then
    # parallelize everything else once bootstrap is guaranteed complete.
    environment_result = check_environment()

    remaining_checks = [
        _check_llm_provider,
        check_prediction_ml,
        _check_okx,
        _check_yfinance,
        _check_tushare,
        _check_akshare,
        _check_ccxt,
        _check_content_filter_threshold,
    ]

    from src.preflight_parallel import run_checks_concurrently

    results: List[CheckResult] = [environment_result] + run_checks_concurrently(remaining_checks)
    print_preflight(console, results)
    return results


def print_preflight(console: Console, results: List[CheckResult], title: str = "Preflight Check") -> None:
    """Print the status table and the critical-failure / ready-count footer for ``results``."""
    # Build display table
    table = Table(show_header=False, show_edge=False, padding=(0, 1), expand=False)
    table.add_column(width=4)   # icon
    table.add_column(width=18)  # name
    table.add_column()          # message

    for r in results:
        icon, color = _STATUS_DISPLAY[r.status]
        detail = r.message
        if r.status in ("error", "not_configured") and r.impact:
            detail = f"{r.message} ({r.impact})"
        table.add_row(icon, f"[{color}]{r.name}[/{color}]", f"[{color}]{detail}[/{color}]")

    console.print()
    console.print(f"[bold]{title}[/bold]")
    console.print(table)

    has_critical = bool(critical_failures(results))
    if has_critical:
        console.print(
            "\n[bold red]Critical check failed — fix the items above before using the stack.[/bold red]"
        )
        if any(r.critical and r.status != "ready" and r.name == "LLM Provider" for r in results):
            console.print("[dim]  See: agent/.env.example for LLM configuration[/dim]")
        if any(r.critical and r.status != "ready" and r.name == "Prediction ML" for r in results):
            console.print("[dim]  Run: ./scripts/ensure_prediction_ml.sh[/dim]")
    else:
        ready_count = sum(1 for r in results if r.status == "ready")
        console.print(f"\n[dim]{ready_count}/{len(results)} services ready[/dim]")

    console.print()
