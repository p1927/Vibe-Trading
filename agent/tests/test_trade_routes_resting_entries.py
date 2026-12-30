"""The resting-entry read says "unknown" (null), never "none", when the books cannot be read."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from src.api import trade_routes  # noqa: F401  (loads the router the way the app does)
from src.api import trade_execution_routes as routes

pytestmark = pytest.mark.unit

ROW = {"orderid": "42", "symbol": "NIFTY31DEC3024000CE", "action": "BUY", "quantity": 65, "pricetype": "LIMIT",
       "price": 100.0, "order_status": "open"}


@pytest.mark.parametrize("read, expected", [
    ({"return_value": [ROW]}, [{k: v for k, v in ROW.items() if k != "order_status"}]),
    ({"side_effect": RuntimeError("down")}, None),
])
def test_resting_entries(read, expected) -> None:
    with patch("trade_integrations.risk.manual_operator.resting_entry_orders", **read):
        assert routes.resting_entries(_auth=None)["orders"] == expected
