"""``propose_autonomous_agent`` — read-only PROPOSE half for autonomous agent creation."""

from __future__ import annotations

import json
from typing import Any

from src.agent.tools import BaseTool
from src.trade.hub_bridge import ensure_trade_stack_path, trade_repo_root

if trade_repo_root() is not None:  # standalone vibetrading has no Trade stack; a broken one raises
    ensure_trade_stack_path()


class ProposeAutonomousAgentTool(BaseTool):
    name = "propose_autonomous_agent"
    catalog_summary = "Propose an autonomous paper-trading agent for the user to confirm; it does not start one."
    description = (
        "Propose an autonomous trading agent for the user to confirm. "
        "READ-ONLY: returns a proposal card; user must confirm in the UI. "
        "Call when the user wants a persistent agent that watches symbols on a schedule."
    )
    parameters = {
        "type": "object",
        "properties": {
            "symbols": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Symbols to watch/trade, e.g. ['NIFTY','BANKNIFTY'].",
            },
            "name": {"type": "string", "description": "Display name for the agent."},
            "mandate": {"type": "string", "description": "Trading mandate / goal."},
            "budget_inr": {"type": "number", "description": "Capital budget in INR."},
            "max_daily_loss_inr": {"type": "number", "description": "Daily loss limit in INR."},
            "confidence_threshold": {"type": "integer", "description": "0-100, default 75"},
            "watch_interval_min": {"type": "integer", "description": "Lightweight watch cadence, default 7"},
            "research_interval_min": {"type": "integer", "description": "Full reasoning cadence, default 90"},
            "mode": {"type": "string", "description": "paper (v1 only)"},
            "execution_market": {
                "type": "string",
                "enum": ["IN", "US"],
                "description": "Override execution market when user explicitly chose India or US.",
            },
            "user_text": {
                "type": "string",
                "description": "Original user message for market hint resolution (auto-filled).",
            },
            "allowed_instruments": {
                "type": "array",
                # Same values as trade_integrations proposals.ALLOWED_INSTRUMENT_VALUES and the
                # openalgo MCP tool; "futures" is real (intent_merge emits it).
                "items": {"type": "string", "enum": ["equity", "options", "futures"]},
                "description": (
                    "equity for stocks, options for F&O options, futures for F&O futures. "
                    "Omit to auto-infer from the mandate; an invalid value is rejected."
                ),
            },
            "session_id": {"type": "string", "description": "Orchestrator vibe session id (auto-filled)."},
        },
        "required": ["symbols"],
    }
    repeatable = True
    is_readonly = True

    def __init__(
        self,
        *,
        default_session_id: str | None = None,
        event_callback: Any = None,
    ) -> None:
        self._default_session_id = default_session_id
        self._event_callback = event_callback

    def execute(self, **kwargs: Any) -> str:
        from trade_integrations.autonomous_agents.proposals import propose_autonomous_agent

        symbols = kwargs.get("symbols")
        if not isinstance(symbols, list) or not symbols:
            return json.dumps({"status": "error", "error": "symbols (array) is required"})

        # host-injected id wins over a model-supplied one
        session_id = self._default_session_id or kwargs.get("session_id")

        result = propose_autonomous_agent(
            symbols=symbols,
            name=kwargs.get("name"),
            mandate=kwargs.get("mandate"),
            budget_inr=kwargs.get("budget_inr"),
            max_daily_loss_inr=kwargs.get("max_daily_loss_inr"),
            confidence_threshold=kwargs.get("confidence_threshold"),
            watch_interval_min=kwargs.get("watch_interval_min"),
            research_interval_min=kwargs.get("research_interval_min"),
            mode=kwargs.get("mode"),
            execution_market=kwargs.get("execution_market"),
            user_text=kwargs.get("user_text"),
            allowed_instruments=kwargs.get("allowed_instruments"),
            orchestrator_session_id=session_id,
        )
        return json.dumps(result, ensure_ascii=False, default=str)
