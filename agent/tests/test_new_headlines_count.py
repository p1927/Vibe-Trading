"""'New headlines since analysis' counts stories first seen after the analysis instant, not ones from that day."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import patch

import api_server  # noqa: F401  (loads the routes in their import order)
from src.api.trade_routes import _count_verified_headlines_since, _material_news_count

SINCE = datetime(2026, 9, 7, 9, 30, tzinfo=timezone.utc)


def test_only_stories_first_seen_after_the_analysis_count() -> None:
    stories = [
        {"canonical_story_id": "old", "first_seen_at": "2026-09-07T05:00:00+00:00", "published_at": "2026-09-07"},
        {"canonical_story_id": "new", "first_seen_at": "2026-09-07T11:00:00+00:00", "published_at": "2026-09-07"},
        {"canonical_story_id": "new", "first_seen_at": "2026-09-07T11:00:00+00:00", "published_at": "2026-09-07"},
    ]

    def facade(*, seen_after=None, **_kwargs):
        assert seen_after == SINCE.isoformat()  # the facade's own "first seen after" cursor
        return [s for s in stories if s["first_seen_at"] > seen_after]

    with patch("trade_integrations.dataflows.news_hub_bridge.query_verified_news", side_effect=facade):
        assert _count_verified_headlines_since("NIFTY", SINCE) == 1


def test_a_failed_material_news_count_is_unknown_not_zero() -> None:
    with patch(
        "trade_integrations.monitor.news_watcher.count_material_headlines_since",
        side_effect=OSError("hub unreadable"),
    ):
        assert _material_news_count("RELIANCE") is None
