import json

import pytest

from src.product.tool_results import _is_tool_success


@pytest.mark.parametrize("status", ["error", "blocked", "rejected", "not_authorized"])
def test_a_refused_order_is_not_a_successful_step(status: str) -> None:
    assert _is_tool_success(json.dumps({"status": status})) is False


def test_an_accepted_order_is_a_successful_step() -> None:
    assert _is_tool_success(json.dumps({"status": "ok"})) is True
