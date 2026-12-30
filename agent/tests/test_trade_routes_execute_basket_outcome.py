"""Tests for `execute_basket`'s outcome_ledger tagging.

Before this, a manual order placed via the chat trade-plan widget (no autonomous
agent involved) never wrote an ENTER row to
`trade_integrations.autonomous_agents.outcome_ledger` at all — see
2026-08-25-manual-recommendation-to-order-path-audit. A genuinely human-placed
widget order is tagged `intent_source="manual_ui"`.

A widget already attributed to a (non-bridge; bridge agents are 403'd earlier in
this route) agent's `agent_id` is tagged `intent_source="vibe_basket"` with that
`agent_id` instead of being left completely untagged — see
2026-08-25-non-bridge-agent-widget-execute-basket-untagged.

No network: OpenAlgo's REST client and the execution-ledger/outcome-ledger side
effects are all mocked, matching `test_trade_routes_markets.py`'s no-network style.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

import api_server
from src.api.trade_routes import ExecuteBasketRequest, execute_basket


def _widget(*, agent_id: str | None = None) -> dict:
    return {
        "underlying": "NIFTY",
        "recommended": {"name": "long_call"},
        "autonomous_agent_id": agent_id,
        "implementation_steps": [],
    }


@pytest.fixture(autouse=True)
def _paper_mode_config(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))  # a queued basket is remembered in the hub
    monkeypatch.setenv("OPENALGO_API_KEY", "test-openalgo-key")
    monkeypatch.setenv("OPENALGO_PAPER_MODE", "true")
    yield


def _run_execute_basket(widget: dict, *, orders: list[dict] | None = None, post=None):
    request = ExecuteBasketRequest(widget_id="tp_NIFTY_abc123def456", orders=orders or [], confirmed_mode="paper")

    fake_rest_client = SimpleNamespace(
        post=post or (lambda endpoint, payload, timeout=45: {
            "status": "success",
            "results": [{"orderid": "1", "status": "success"}],
        })
    )

    with (
        patch("src.api.trade_execution_routes.load_trade_widget", return_value=widget),
        # The risk gate has its own file (test_trade_routes_execute_basket_risk_gate.py); this one is bookkeeping.
        patch("src.api.trade_execution_routes._assert_basket_passes_risk_gate", return_value="manual_operator"),
        patch(
            "trade_integrations.execution.context_verify.ensure_paper_execution_ready",
            return_value=SimpleNamespace(analyze_mode=True),
        ),
        patch("trade_integrations.openalgo.rest_client.get_rest_client", return_value=fake_rest_client),
        patch(
            "trade_integrations.monitor.execution_ledger.record_execution_from_widget",
            return_value={"execution_id": "ex_NIFTY_freshexecid"},
        ),
        patch("trade_integrations.autonomous_agents.outcome_ledger.append_outcome") as mock_append,
        patch("trade_integrations.monitor.execution_ledger.reconcile_underlying") as mock_reconcile,
        patch("src.trade.hub_bridge.ensure_trade_stack_path"),
    ):
        if not orders:
            # execute_basket only re-derives orders from the widget's
            # implementation_steps when body.orders is empty; give it one so
            # the "no orders to execute" guard doesn't short-circuit before
            # reaching the outcome-ledger tagging logic under test.
            request = ExecuteBasketRequest(
                confirmed_mode="paper",
                widget_id="tp_NIFTY_abc123def456",
                orders=[{"symbol": "NIFTY", "action": "BUY", "quantity": 50}],
            )
        response = execute_basket(request, _auth=None)
        return response, mock_append, mock_reconcile


@pytest.mark.unit
def test_manual_widget_order_gets_tagged_manual_ui():
    response, mock_append, _ = _run_execute_basket(_widget(agent_id=None))

    assert response.status == "success"
    mock_append.assert_called_once()
    _, kwargs = mock_append.call_args
    assert kwargs["symbol"] == "NIFTY"
    assert kwargs["strategy"] == "long_call"
    assert kwargs["action"] == "ENTER"
    assert kwargs["intent_source"] == "manual_ui"
    assert kwargs["widget_id"] == "tp_NIFTY_abc123def456"


@pytest.mark.unit
def test_agent_attributed_widget_gets_tagged_vibe_basket():
    """A widget carrying a (non-bridge) agent_id is not the manual path — must
    not be mistagged as manual_ui — but must still get an ENTER row, tagged
    the same as the dedicated MCP execution path's agent-placed ENTERs, not
    left completely untagged."""
    response, mock_append, _ = _run_execute_basket(_widget(agent_id="agent-1"))

    assert response.status == "success"
    mock_append.assert_called_once()
    _, kwargs = mock_append.call_args
    assert kwargs["symbol"] == "NIFTY"
    assert kwargs["strategy"] == "long_call"
    assert kwargs["action"] == "ENTER"
    assert kwargs["intent_source"] == "vibe_basket"
    assert kwargs["agent_id"] == "agent-1"
    assert kwargs["widget_id"] == "tp_NIFTY_abc123def456"


@pytest.mark.unit
def test_basket_with_every_leg_refused_is_not_booked_as_placed():
    """OpenAlgo answers 200 "success" although no leg was placed."""

    def _refused(endpoint, payload, timeout=45):
        return {"status": "success", "results": [{"status": "error", "message": "Insufficient funds"}]}

    with pytest.raises(HTTPException) as exc, patch(
        "trade_integrations.monitor.manual_basket.record_manual_execution"
    ) as record:
        _run_execute_basket(_widget(), post=_refused)

    assert exc.value.status_code == 502
    assert "Insufficient funds" in exc.value.detail
    record.assert_not_called()


@pytest.mark.unit
def test_basket_queued_for_approval_is_not_booked_as_placed():
    """Semi-auto OpenAlgo only queues the basket: no execution record, no ENTER outcome."""
    from trade_integrations.openalgo.order_dedupe import OrderQueuedForApproval

    sent = []

    def _queued(endpoint, payload, timeout=45):
        sent.append(payload)
        raise OrderQueuedForApproval("Order queued for approval", pending_order_id=7)

    response, mock_append, mock_reconcile = _run_execute_basket(_widget(), post=_queued)

    assert response.status == "queued"
    assert sent[0]["expires_at"]  # semi-auto withdraws an entry nobody approved in time
    assert response.results == []
    mock_append.assert_not_called()
    mock_reconcile.assert_not_called()

    # ...but it is remembered, and the same basket is not queued a second time.
    from nautilus_openalgo_bridge.queued_orders import waiting_records

    [record] = waiting_records("manual_operator")
    assert record["queued"]["pending_order_id"] == 7
    with pytest.raises(HTTPException) as refused:
        _run_execute_basket(_widget(), post=_queued)
    assert refused.value.status_code == 409


@pytest.mark.unit
def test_widget_with_no_underlying_is_not_tagged():
    widget = _widget(agent_id=None)
    widget["underlying"] = None
    response, mock_append, _ = _run_execute_basket(widget)

    assert response.status == "success"
    mock_append.assert_not_called()


@pytest.mark.unit
class TestReconciliationAfterExecute:
    """2026-08-25-manual-widget-close-reconciliation-depends-on-agent-tick:
    `execute_basket` now reconciles the traded underlying's open ledger
    entries itself, so a manually-executed widget's close is no longer stuck
    waiting for an autonomous agent's own status check or review tick (which
    may never fire if zero agents are running)."""

    def test_reconciles_the_traded_underlying_excluding_the_fresh_entry(self):
        response, _, mock_reconcile = _run_execute_basket(_widget(agent_id=None))

        assert response.status == "success"
        mock_reconcile.assert_called_once_with("NIFTY", exclude_execution_id="ex_NIFTY_freshexecid")

    def test_still_reconciles_for_an_agent_attributed_widget(self):
        """Reconciliation isn't gated on the manual/agent distinction — it's
        about the underlying's real position state, which matters either way."""
        response, _, mock_reconcile = _run_execute_basket(_widget(agent_id="agent-1"))

        assert response.status == "success"
        mock_reconcile.assert_called_once_with("NIFTY", exclude_execution_id="ex_NIFTY_freshexecid")

    def test_skips_reconciliation_when_widget_has_no_underlying(self):
        widget = _widget(agent_id=None)
        widget["underlying"] = None
        response, _, mock_reconcile = _run_execute_basket(widget)

        assert response.status == "success"
        mock_reconcile.assert_not_called()


@pytest.mark.unit
def test_manual_widget_order_records_the_shadow_alignment_check():
    """The agent tool `execute_basket` refuses agent-less widgets, so this route is the one manual
    order path and records the human's choice against the prediction ledger (agent_id "")."""
    with patch("trade_integrations.autonomous_agents.shadow_strategy.record_shadow_alignment") as mock_shadow:
        response, _, _ = _run_execute_basket(_widget(agent_id=None))

    assert response.status == "success"
    mock_shadow.assert_called_once_with(
        agent_id="", symbol="NIFTY", decision="ENTER", agent_strategy="long_call", agent_confidence=None
    )


@pytest.mark.unit
def test_a_failing_shadow_alignment_never_undoes_the_placed_order():
    with patch(
        "trade_integrations.autonomous_agents.shadow_strategy.record_shadow_alignment",
        side_effect=RuntimeError("boom"),
    ):
        response, mock_append, _ = _run_execute_basket(_widget(agent_id=None))

    assert response.status == "success"
    mock_append.assert_called_once()


@pytest.mark.unit
@pytest.mark.parametrize("verdict, booked", [("unresolved", 1), ("partial", 1), ("not_found", 0), ("rejected", 0)])
def test_a_lost_reply_is_booked_unless_the_order_book_proves_nothing_was_placed(verdict, booked):
    """A basket that may be live and is not booked is one the budget and position limits never count."""
    from trade_integrations.openalgo.order_dedupe import AmbiguousOrderOutcome

    def _lost(endpoint, payload, timeout=45):
        exc = AmbiguousOrderOutcome("read timed out")
        exc.reconcile = {"verdict": verdict}
        raise exc

    with patch("trade_integrations.monitor.manual_basket.record_manual_execution", return_value="ex_1") as record:
        with pytest.raises(HTTPException) as failed:
            _run_execute_basket(_widget(), post=_lost)

    assert failed.value.status_code == 502 and record.call_count == booked
    if booked:  # nothing shown filled: the results say so, keeping the plan's defined max loss out of the ledger
        assert record.call_args.args[1][-1] == {"short_fill": True}


@pytest.mark.unit
def test_one_refused_leg_is_partial_and_named():
    reply = {"status": "success", "results": [
        {"symbol": "NIFTYCE", "orderid": "1", "status": "success"},
        {"symbol": "NIFTYPE", "status": "error", "message": "margin short"},
    ]}
    response, _, _ = _run_execute_basket(_widget(), post=lambda *a, **k: reply)
    assert response.status == "partial"
    assert "NIFTYPE: margin short" in response.message and "Do not re-submit" in response.message


@pytest.mark.parametrize("answer, status", [(5000.0, None), (None, 503), (0.0, 503)])
def test_the_margin_quote_is_openalgos_figure_or_an_error_never_zero(answer, status):
    from src.api.trade_execution_routes import TradeMarginRequest, trade_margin

    request = TradeMarginRequest(orders=[{"symbol": "NIFTY31DEC3024000CE", "exchange": "NFO", "action": "BUY",
                                          "quantity": 65, "product": "NRML"}])
    with patch("nautilus_openalgo_bridge.openalgo_client.BridgeOpenAlgoClient.calculate_margin", return_value=answer):
        if status is None:
            assert trade_margin(request).margin_inr == answer
        else:
            with pytest.raises(HTTPException) as exc:
                trade_margin(request)
            assert exc.value.status_code == status


@pytest.mark.unit
def test_a_sent_basket_whose_ledger_write_fails_says_so_and_is_kept():
    from trade_integrations.risk import capital

    with patch(
        "trade_integrations.monitor.manual_basket.record_manual_execution", side_effect=OSError("disk full")
    ):
        response, mock_append, _ = _run_execute_basket(_widget(agent_id=None))

    assert response.status == "partial" and "Do not resend" in response.message
    mock_append.assert_not_called()  # the settle that books it writes the outcome row
    assert capital.open_position_count("manual_operator") == 1
