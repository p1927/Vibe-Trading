"""The Prediction tab reads `_index_doc_to_panel`: it must carry the lines the index report prints."""

from datetime import datetime, timezone

from src.trade.hub_bridge import _index_doc_to_panel, ensure_trade_stack_path


def test_panel_carries_news_influence() -> None:
    ensure_trade_stack_path()
    from trade_integrations.dataflows.index_research.models import IndexResearchDoc

    doc = IndexResearchDoc(
        ticker="NIFTY",
        as_of=datetime.now(timezone.utc),
        prediction={"event_overlay": {"method": "off_pending_acceptance"}},
        news_impact={"items": [{"title": "Oil jumps"}]},
    )
    lines = _index_doc_to_panel(doc)["news_influence"]
    assert lines[-1] == "Story: Oil jumps"
    assert lines[0].startswith("Recent news shocks:")
