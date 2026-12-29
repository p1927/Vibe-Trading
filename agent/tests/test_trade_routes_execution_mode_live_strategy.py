"""The order-mode read says when a live strategy-module run is open, and never guesses "no"."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from src.api import trade_routes  # noqa: F401  (loads the router the way the app does)
from src.api import trade_execution_routes as routes

pytestmark = pytest.mark.unit


@pytest.mark.parametrize("flag, expected", [(True, True), (False, False), (None, None), ("no", None)])
def test_execution_mode_reports_live_strategy(flag, expected) -> None:
    data = {"analyze_mode": True}
    if flag is not None:
        data["live_strategy_running"] = flag
    with (
        patch.object(routes, "_openalgo_config", return_value=("http://x", "k")),
        patch.object(routes, "_openalgo_switch_url", return_value=""),
        patch("trade_integrations.openalgo.rest_client.get_rest_client") as client,
    ):
        client.return_value.post.return_value = {"status": "success", "data": data}
        reply = routes.execution_mode(_auth=None)
    assert reply.mode == "paper" and reply.live_strategy is expected
