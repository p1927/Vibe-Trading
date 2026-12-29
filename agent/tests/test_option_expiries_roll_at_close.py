"""The live expiry dropdown drops today's contract from the 15:30 IST close (the one roll rule)."""

from __future__ import annotations

from datetime import datetime
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest

import api_server  # noqa: F401  (registers the routes)
from src.api import trade_hub_market_data_routes as routes


@pytest.mark.parametrize("clock, first", [("15:29", "2026-12-29"), ("15:30", "2027-01-05")])
def test_live_expiry_list_rolls_at_the_close(clock, first):
    now = datetime.fromisoformat(f"2026-12-29T{clock}:00").replace(tzinfo=ZoneInfo("Asia/Kolkata"))

    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

    with (
        patch.object(routes, "datetime", _Clock),
        patch(
            "trade_integrations.dataflows.stock_history_bridge.list_recorded_option_expiries",
            return_value=["2026-12-29", "2027-01-05"],
        ),
    ):
        assert routes.hub_market_data_option_expiries().expiries[0] == first
