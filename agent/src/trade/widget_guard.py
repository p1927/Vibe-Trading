"""Safety net: inject trade widget when agent answers with strategy prose only."""

from __future__ import annotations

import logging
import re
from typing import Any

from src.config.accessor import get_env_config

logger = logging.getLogger(__name__)

_WIDGET_TOOLS = frozenset(
    {
        "get_options_trade_widget",
        "mcp_openalgo_get_options_trade_widget",
        "get_stock_trade_widget",
        "mcp_openalgo_get_stock_trade_widget",
        "get_index_trade_widget",
        "mcp_openalgo_get_index_trade_widget",
        "build_custom_strategy",
        "mcp_openalgo_build_custom_strategy",
    }
)

_STRATEGY_KEYWORDS = re.compile(
    r"\b(iron\s+condor|straddle|strangle|bull\s+call|bear\s+put|"
    r"covered\s+call|calendar|butterfly|debit\s+spread|credit\s+spread|"
    r"\bCE\b|\bPE\b|strike|expiry|max\s+loss|breakeven)\b",
    re.IGNORECASE,
)

_INDEX_RE = re.compile(r"NIFTY(?:50)?|BANKNIFTY|FINNIFTY|MIDCPNIFTY|SENSEX")


def _ticker_in(text: str) -> str | None:
    """The first word that names an index, a NIFTY 50 member (any case) or, written in capitals, any NSE company."""
    from trade_integrations.factors.universes import NIFTY50_DECLARED_SYMBOLS, NSE_EQUITY

    listed = set(NSE_EQUITY.declared_symbols)
    for token in re.findall(r"[A-Za-z0-9][A-Za-z0-9&-]*", text):
        upper = token.upper()
        if _INDEX_RE.fullmatch(upper) or upper in NIFTY50_DECLARED_SYMBOLS or (token == upper and upper in listed):
            return upper
    return None


def _guard_enabled() -> bool:
    raw = get_env_config().trade.options_widget_guard_enabled.strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _resolve_guard_widget_intent(user_message: str, session_config: dict | None) -> str:
    try:
        from src.trade.session_context import classify_prefetch_widget_intent, is_autonomous_agent_session

        if is_autonomous_agent_session(session_config):
            return classify_prefetch_widget_intent(session_config, user_message)
    except Exception:
        logger.warning("autonomous widget-intent classification failed; using message classifier", exc_info=True)
    from src.trade.widget_intent import classify_widget_intent

    return classify_widget_intent(user_message)


def needs_widget_guard(
    user_message: str,
    assistant_text: str,
    tools_called: set[str] | list[str],
    session_config: dict | None = None,
    turn_kind: str | None = None,
) -> bool:
    """Return True when agent likely presented options strategy without widget tool."""
    if not _guard_enabled():
        return False
    try:
        from src.trade.session_context import is_autonomous_agent_session

        if is_autonomous_agent_session(session_config) and turn_kind:  # D220: structured, not prompt text
            return False
    except Exception:
        logger.warning("autonomous scheduler-turn check failed in widget guard", exc_info=True)

    intent = _resolve_guard_widget_intent(user_message, session_config)
    if intent not in ("options_strategy", "execute_refresh"):
        return False
    if not assistant_text or not _STRATEGY_KEYWORDS.search(assistant_text):
        return False
    called = {t.strip() for t in tools_called if t}
    if called & _WIDGET_TOOLS:
        return False
    combined = f"{user_message}\n{assistant_text}".upper()
    if not any(k in combined for k in ("OPTION", "NIFTY", "BANKNIFTY", "CE", "PE", "STRIKE", "STRATEGY")):
        return False
    return True


def _extract_ticker(
    user_message: str,
    assistant_text: str,
    session_config: dict | None = None,
) -> str | None:
    try:
        from src.trade.session_context import resolve_prefetch_ticker

        for text in (user_message, assistant_text):
            ticker = resolve_prefetch_ticker(session_config, text)
            if ticker:
                return ticker
    except Exception:
        logger.warning("prefetch ticker resolution failed; falling back to regex", exc_info=True)
    for text in (user_message, assistant_text):
        if ticker := _ticker_in(text):
            return ticker
    return None


def maybe_inject_widget(
    session_id: str,
    event_bus: Any,
    *,
    user_message: str,
    assistant_text: str,
    tools_called: set[str] | list[str],
    session_config: dict | None = None,
    turn_kind: str | None = None,
) -> bool:
    """Build and emit trade_plan.widget if guard triggers. Returns True if emitted."""
    if not needs_widget_guard(user_message, assistant_text, tools_called, session_config, turn_kind):
        return False

    ticker = _extract_ticker(user_message, assistant_text, session_config)
    if not ticker:
        return False

    try:
        from trade_integrations.dataflows.options_research.market import is_options_research_eligible

        if not is_options_research_eligible(ticker):
            return False
        intent = _resolve_guard_widget_intent(user_message, session_config)
        if intent not in ("options_strategy", "execute_refresh"):
            logger.debug("Widget guard skip: intent=%s is not options for session=%s", intent, session_id)
            return False
        from src.trade.hub_bridge import emit_trade_widget

        emitted = emit_trade_widget(
            event_bus, session_id, ticker, kind="options", widget_intent=intent,
            session_config=session_config, dedup=False,
        )
        if emitted:
            logger.info("Widget guard injected trade_plan.widget for %s session=%s", ticker, session_id)
        return emitted
    except Exception:
        logger.exception("Widget guard failed for ticker=%s", ticker)
        return False
