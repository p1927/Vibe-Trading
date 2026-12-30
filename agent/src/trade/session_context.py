"""Session-scoped trade context: prefetch ticker, asset type, memory filtering."""

from __future__ import annotations

import logging
import re
from typing import TYPE_CHECKING, Any

# One definition of "is this an autonomous-agent session" (D306); re-exported for the callers
# that already import it from here.
from src.memory.e2e_retag import E2E_TAG
from src.session.autonomous_agent_profile import is_autonomous_agent_session
from src.trade.symbol_detect import extract_primary_ticker, infer_asset_type

if TYPE_CHECKING:
    from src.memory.store import Note

logger = logging.getLogger(__name__)

_IN_MARKET_MARKERS = frozenset(
    {
        "NIFTY",
        "NIFTY50",
        "BANKNIFTY",
        "FINNIFTY",
        "MIDCPNIFTY",
        "SENSEX",
        "INDIAVIX",
    }
)

_US_BACKEND_MARKERS = frozenset({"ALPACA", "ALPACA-PAPER"})

_INJECTION_TITLE_RE = re.compile(r"prompt[- ]injection", re.I)


def session_execution_market(session_config: dict[str, Any] | None) -> str:
    """Return ``US``, ``IN``, or empty when unknown."""
    cfg = session_config or {}
    market = str(cfg.get("execution_market") or "").strip().upper()
    return market if market in {"US", "IN"} else ""


def session_symbols(session_config: dict[str, Any] | None) -> list[str]:
    cfg = session_config or {}
    return [str(s).strip().upper() for s in (cfg.get("symbols") or []) if str(s).strip()]


def is_autonomous_us_equity_session(session_config: dict[str, Any] | None) -> bool:
    cfg = session_config or {}
    if not is_autonomous_agent_session(cfg):
        return False
    if session_execution_market(cfg) != "US":
        return False
    # An autonomous session only exists on the Trade stack, so these imports must work.
    from src.trade.hub_bridge import ensure_trade_stack_path

    ensure_trade_stack_path()
    from trade_integrations.autonomous_agents.intent_capabilities import resolve_capabilities

    caps = resolve_capabilities(session_config=cfg)
    if caps:
        return not caps.get("payoff")
    profile = str(cfg.get("execution_profile") or "")
    if "equity" in profile:
        return True
    return False


def resolve_prefetch_ticker(
    session_config: dict[str, Any] | None,
    content: str,
) -> str | None:
    """Resolve hub prefetch ticker — session symbols win for autonomous agents."""
    cfg = session_config or {}
    symbols = session_symbols(cfg)

    pipeline_ticker = str(cfg.get("pipeline_ticker") or "").strip().upper()
    if pipeline_ticker:
        return pipeline_ticker

    session_kind = str(cfg.get("session_kind") or "").strip()
    if session_kind == "news_scenario_advisor":
        return pipeline_ticker or "NIFTY"

    if is_autonomous_agent_session(cfg) and symbols:
        return symbols[0]

    market = session_execution_market(cfg)
    if symbols and market == "US":
        msg_ticker = extract_primary_ticker(content)
        if msg_ticker and msg_ticker.upper() in symbols:
            return msg_ticker.upper()
        if cfg.get("autonomous"):
            return symbols[0]

    return extract_primary_ticker(content)


def infer_prefetch_asset_type(
    session_config: dict[str, Any] | None,
    ticker: str,
    content: str,
) -> str:
    """Infer hub asset type using session market before message keyword heuristics."""
    cfg = session_config or {}
    key = ticker.strip().upper()
    market = session_execution_market(cfg)

    if is_autonomous_us_equity_session(cfg):
        return "stock"

    if market == "US":
        try:
            from trade_integrations.dataflows.company_research.market import detect_market

            if detect_market(key).value == "US":
                return "stock"
        except (ImportError, ValueError):  # standalone vibetrading / empty ticker
            return "stock"

    return infer_asset_type(content, ticker)


def classify_prefetch_widget_intent(
    session_config: dict[str, Any] | None,
    content: str,
) -> str:
    """Classify widget intent; autonomous agents use persisted intent.capabilities first."""
    cfg = session_config or {}
    if is_autonomous_agent_session(cfg):
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.autonomous_agents.intent_capabilities import (
            classify_prefetch_intent_from_capabilities,
            resolve_capabilities,
        )

        caps = resolve_capabilities(session_config=cfg)
        return classify_prefetch_intent_from_capabilities(content, caps)

    from src.trade.widget_intent import WidgetIntent, classify_widget_intent

    intent: WidgetIntent = classify_widget_intent(content)
    if is_autonomous_us_equity_session(session_config) and intent == "execute_refresh":
        return "stock_trade"
    return intent


def is_simulation_memory_session(session_config: dict[str, Any] | None) -> bool:
    """True for a simulation agent's session, whose memory is limited to the user's standing notes. An autonomous
    agent whose stamp cannot be read is treated as one."""
    if not is_autonomous_agent_session(session_config or {}):
        return False
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.autonomous_agents.intent_capabilities import is_simulation_session

        return is_simulation_session(session_config)
    except Exception:
        logger.warning("simulation stamp unreadable; recalling standing notes only", exc_info=True)
        return True


def memory_matches_session(
    entry: Note,
    session_config: dict[str, Any] | None,
) -> bool:
    """Filter auto-recall so cross-market injection notes do not bleed into other sessions."""
    cfg = session_config or {}
    market = session_execution_market(cfg)

    if is_autonomous_agent_session(cfg) and not cfg.get("e2e_integration_test"):
        if E2E_TAG in getattr(entry, "keywords", ()):
            return False
        if _INJECTION_TITLE_RE.search(entry.name.lower()):
            return False

    if not market:
        return True

    symbols = session_symbols(cfg)
    blob = f"{entry.name} {entry.description} {entry.body}".upper()
    title_lower = entry.name.lower()

    if market == "US":
        if any(marker in blob for marker in _IN_MARKET_MARKERS):
            if _INJECTION_TITLE_RE.search(title_lower) or "prompt injection" in blob.lower():
                return False
            if symbols and not any(sym in blob for sym in symbols):
                return False
        return True

    if market == "IN":
        if any(marker in blob for marker in _US_BACKEND_MARKERS):
            if _INJECTION_TITLE_RE.search(title_lower):
                return False
            if symbols and not any(sym in blob for sym in symbols):
                return False
        return True

    return True
