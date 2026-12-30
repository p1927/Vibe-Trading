"""The kill switch blocks new risk, never a cancel or a close that is proven to be one (Trade D955)."""

# ruff: noqa: F811 - live_runtime is an imported pytest fixture
from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.live.halt import HALTED_REASON, trip_halt
from src.trading import service
from tests.test_readonly_default import _assemble, _commit_mandate, live_runtime  # noqa: F401
from tests.test_trading_service_write_gate import _patch

pytestmark = pytest.mark.unit

_CANCEL = "cancel_equity_order"
_PLACE = "place_equity_order"


def _halted_tools(live_runtime: Path):
    """The robinhood order tools, assembled before the trip so the call-time gate is what is exercised."""
    _commit_mandate(live_runtime)
    tools = {t._spec.remote_name: t for t in _assemble([_PLACE, _CANCEL])}
    trip_halt(by="test", reason="halt", broker="robinhood")
    sent: list[tuple[str, dict]] = []

    def call_tool(name, arguments, **_):
        sent.append((name, arguments))
        return {"status": "ok"}

    for tool in tools.values():
        tool._adapter.call_tool = call_tool
        tool._filter_arguments = lambda arguments: arguments  # the mock catalog declares no argument schema
    return tools, sent


def test_cancel_is_sent_under_the_kill_switch(live_runtime: Path) -> None:
    tools, sent = _halted_tools(live_runtime)

    reply = json.loads(tools[_CANCEL].execute(order_id="o1"))

    assert reply["status"] == "ok", reply
    assert sent == [(_CANCEL, {"order_id": "o1", "account_number": "acct_ref"})]
    assert reply["live_action"]["kind"] == "order_cancel_requested"


def test_cancel_on_another_account_is_refused(live_runtime: Path) -> None:
    tools, sent = _halted_tools(live_runtime)

    reply = json.loads(tools[_CANCEL].execute(order_id="o1", account_number="someone_else"))

    assert reply["status"] == "blocked"
    assert sent == []


def test_failed_cancel_reads_as_unconfirmed(live_runtime: Path) -> None:
    tools, _ = _halted_tools(live_runtime)

    def lost(*_, **__):
        raise TimeoutError("lost")

    tools[_CANCEL]._adapter.call_tool = lost

    reply = json.loads(tools[_CANCEL].execute(order_id="o1"))

    assert reply["cancel_state"] == "unknown"
    assert reply["cancellation_confirmed"] is False


def test_sell_under_the_kill_switch_is_refused_and_says_why(live_runtime: Path) -> None:
    tools, sent = _halted_tools(live_runtime)

    reply = json.loads(tools[_PLACE].execute(symbol="AAPL", side="sell", quantity=1, instrument_type="equity"))

    assert reply["status"] == "blocked"
    assert HALTED_REASON in json.dumps(reply)
    assert sent == []


def test_openalgo_delivery_sell_is_sent_and_buy_is_not(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _patch(monkeypatch, service.profile_by_id("openalgo-paper-trade"))
    monkeypatch.setattr(service, "halt_flag_set", lambda broker=None: True)

    sell = service.place_order("RELIANCE", "openalgo-paper-trade", side="sell", quantity=1)
    buy = service.place_order("RELIANCE", "openalgo-paper-trade", side="buy", quantity=1)

    assert sell["status"] == "ok"
    assert buy["status"] == "error" and "kill switch" in buy["error"]
    assert [name for name, _ in recorder.calls] == ["place_order"]


def test_other_paper_sell_stays_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = _patch(monkeypatch, service.profile_by_id("alpaca-paper-trade"))
    monkeypatch.setattr(service, "halt_flag_set", lambda broker=None: True)

    reply = service.place_order("AAPL", "alpaca-paper-trade", side="sell", quantity=1)

    assert reply["status"] == "error"
    assert recorder.calls == []
