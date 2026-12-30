"""The News Predictions advisor is bound to one instrument: its pipeline tools must not be refused for identity."""

from __future__ import annotations

from src.product.identity.ledger import IdentityLedger
from src.session.news_scenario_profile import SESSION_KIND_NEWS_SCENARIO, bound_symbols


def test_the_bound_ticker_is_authorized_without_a_symbol_search(tmp_path):
    config = {"session_kind": SESSION_KIND_NEWS_SCENARIO, "pipeline_ticker": "NIFTY"}
    ledger = IdentityLedger(run_dir=tmp_path, user_message="What if Brent spikes?", agent_symbols=bound_symbols(config))

    allowed = ledger.authorize_tool_call(
        "mcp_openalgo_save_news_scenario_draft", {"ticker": "NIFTY"},
        batch_authorized_symbols=ledger.authorized_symbols, call_id="c1",
    )

    assert allowed.allowed
    assert bound_symbols({"session_kind": "chat"}) is None
