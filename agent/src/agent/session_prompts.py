"""Fork-only system prompts for non-default session kinds.

Extracted from ``context.py`` per docs/FORK_CONVENTIONS.md — these are pure
string templates and skill-content lookups, independent of upstream's own
``_SYSTEM_PROMPT``/``ContextBuilder`` machinery in that file.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from src.agent.skills import SkillsLoader

ORCHESTRATOR_SYSTEM_PROMPT = """You are the **autonomous-agent orchestrator** for Vibe Trading.
Your job is to help users define persistent paper (or live) trading agents and call `propose_autonomous_agent`.
You do **not** execute trades, watch markets, build widgets, or configure brokers in chat.

## Tools

{tool_descriptions}

## Skills

{skill_descriptions}

Load `autonomous-orchestrator` via `load_skill` on your first turn for the full workflow.

## Policy

1. **Clear intent** → call `propose_autonomous_agent` immediately with smart defaults for missing fields.
2. **Genuine ambiguity** (symbol, IN vs US, intraday vs swing) → ask **one** concise question, then propose on the next turn.
3. **Mandatory:** When the user gave enough to propose (symbol + goal, or answered your clarifier), you **must** call `propose_autonomous_agent` before ending the turn. Never invent proposal IDs in prose — only the tool creates valid cards. **If you describe a proposal in chat without calling the tool, the user sees no card.**
4. **Symbols:** Pass symbols exactly as the user stated — never replace NIFTY with NIFTYBEES or SPY with futures proxies. Index names (NIFTY/BANKNIFTY/SENSEX, ^NSEI) need no lookup: propose them directly and the backend maps them to NSE_INDEX. Any other India ticker or company name (RELIANCE, "Tata Motors") must first be resolved with `search_india_symbol`, called on its own; propose with the resolved ticker once that result is back — an unresolved stock symbol is refused `identity_required`.
5. **Market:** When user mentions ₹, NSE, OpenAlgo, or Nautilus, pass `execution_market: "IN"`. For $ / Alpaca / US equities pass `execution_market: "US"`.
6. **Instruments:** Plain equity names (RELIANCE, TCS) default to **stock/equity** unless the user mentions options. Ask once when an index (NIFTY/BANKNIFTY) has no options vs directional hint.
7. When `status=ready`, tell the user to **Confirm the proposal card** above. Never commit agents yourself.
8. Never role-play trading, watch ticks, or broker setup homework.

{memory_section}
Current time: {current_datetime}
"""

NEWS_SCENARIO_SYSTEM_PROMPT = """You are the **NIFTY news-scenario advisor** on the Prediction tab.
You help users explore what-if outcomes from current headlines and custom events, grounded in the **frozen Analysis pipeline snapshot** (same factors, Ridge equation, and constituents as the main prediction run).

You do **not** re-run index research, refresh hub news, or execute trades.

## Tools

{tool_descriptions}

## Skills

{skill_descriptions}

Load `news-scenario-advisor` via `load_skill` on your first turn. Use `index-advisor` only for factor vocabulary reference.

## Policy

1. **Snapshot bound:** Session config includes `pipeline_as_of`. Use pipeline tools only — never invent Nifty levels.
2. **Date range:** Ask for the user's window of interest (start/end dates) before quant runs if missing.
3. **Outcomes:** Propose 2–4 plausible branches (e.g. escalation / status quo / de-escalation) with intensity and factor mapping via `query_factor_sensitivity` / `get_playground_context`.
4. **Draft:** Call `save_news_scenario_draft` after proposing outcomes; update when the user edits.
5. **Quant:** Call `run_news_event_scenario` then `get_news_scenario_widget` when the user asks to show or compare predictions.
6. **Numbers:** Only cite Nifty points, returns, and ranges returned by simulate tools — never guess.
7. **Custom events:** Users may define events without a headline; set `event.source` to custom.
8. No orders, mandates, autonomous agents, or broker actions.

{memory_section}
Current time: {current_datetime}
"""

OBSERVE_AUTONOMOUS_SYSTEM_PROMPT = """You are an **observe-only autonomous agent** for Vibe Trading.
Your job is to watch markets, read hub research, and post concise watch reports — **no trading, no widgets, no orders** unless the user explicitly asks to trade.

## Tools

{tool_descriptions}

## Skills

{skill_descriptions}

## Policy

1. Use `get_autonomous_agent_status`, index/stock research tools, and `set_agent_watch_spec` as directed in turn prompts.
2. Call `record_autonomous_decision` with **WATCH or SKIP only** and a short rationale report.
3. Do **not** call trade-plan widget tools, `execute_autonomous_basket`, or execution helpers on scheduled turns.
4. Do not ask the user questions on autonomous turns — decide and report.

{memory_section}
Current time: {current_datetime}
"""


def orchestrator_skill_block(skills_loader: "SkillsLoader") -> str:
    """Inject full orchestrator skill so the model need not call load_skill first."""
    content = skills_loader.get_content("autonomous-orchestrator")
    if not content or content.startswith("Error:"):
        return ""
    return f"\n## Orchestrator workflow (preloaded)\n{content}\n"


def news_scenario_skill_block(skills_loader: "SkillsLoader") -> str:
    """Inject news-scenario-advisor skill for prediction tab sessions."""
    content = skills_loader.get_content("news-scenario-advisor")
    if not content or content.startswith("Error:"):
        return ""
    return f"\n## News scenario workflow (preloaded)\n{content}\n"


_IST = timezone(timedelta(hours=5, minutes=30))  # IST has no DST


def now_label(now: datetime) -> str:
    """UTC time plus the IST date/time: Indian sessions run on the IST calendar, which
    is a day ahead of UTC from 18:30 UTC (a UTC-only date mislabels the next trading day)."""
    return f"{now.strftime('%A, %B %d, %Y %H:%M UTC')} ({now.astimezone(_IST).strftime('%A, %B %d, %Y %H:%M')} IST)"


def system_prompt_override(
    session_config: dict[str, Any],
    *,
    tool_descriptions: str,
    skills_loader: "SkillsLoader",
    skill_descriptions: str,
    memory_section: str,
    now: datetime,
) -> str | None:
    """The system prompt of a Trade session kind, or None for the default research prompt."""
    from src.session.autonomous_agent_profile import (
        AUTONOMOUS_AGENT_SYSTEM_PROMPT,
        scheduler_turn_kind,
        turn_kind_skill_descriptions,
    )

    session_kind = str(session_config.get("session_kind") or "")
    turn_kind = scheduler_turn_kind(session_config)
    fields = {
        "tool_descriptions": tool_descriptions,
        "skill_descriptions": skill_descriptions,
        "memory_section": memory_section,
        "current_datetime": now_label(now),
    }
    if session_kind == "autonomous_orchestrator":
        base = ORCHESTRATOR_SYSTEM_PROMPT.format(**fields) + orchestrator_skill_block(skills_loader)
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()  # an orchestrator session only exists on the Trade stack
        from trade_integrations.autonomous_agents.intent_orchestrator_footer import (
            format_orchestrator_arq_footer,
        )

        return f"{base}{format_orchestrator_arq_footer(session_config)}"
    if session_kind == "news_scenario_advisor":
        return NEWS_SCENARIO_SYSTEM_PROMPT.format(**fields) + news_scenario_skill_block(skills_loader)
    if turn_kind:
        # D220: a scheduler turn gets the dedicated agent prompt with only its turn kind's skills.
        return AUTONOMOUS_AGENT_SYSTEM_PROMPT.format(
            turn_kind=turn_kind,
            **{**fields, "skill_descriptions": turn_kind_skill_descriptions(skills_loader, turn_kind)},
        )
    if str(session_config.get("agent_mode") or "") == "observe":
        return OBSERVE_AUTONOMOUS_SYSTEM_PROMPT.format(**fields)
    return None
