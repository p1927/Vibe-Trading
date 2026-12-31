"""`/trade/execute-basket` is gated (D453): no order reaches the broker unless it passes the one risk gate.

The gate itself is real here; only its inputs (halt state, committed capital, daily loss, margin,
lot size, market session) and the broker POST are faked. The broker POST is the thing counted:
every refusal test asserts it was never called.
"""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from src.api.trade_routes import ExecuteBasketRequest, execute_basket

WIDGET_ID = "tp_NIFTY_abc123def456"
ORDER = {"symbol": "NIFTY25OCT25000CE", "exchange": "NFO", "action": "BUY", "quantity": 75, "product": "NRML"}


def _widget(agent_id: str | None = None) -> dict:
    return {
        "widget_id": WIDGET_ID,
        "underlying": "NIFTY",
        "recommended": {"name": "long_call", "legs": [{"symbol": ORDER["symbol"], "quantity": 75}]},
        "autonomous_agent_id": agent_id,
        "implementation_steps": [],
    }


class _Env:
    """Mutable fakes for the gate's inputs; each test sets what it needs."""

    def __init__(self) -> None:
        self.halted = False
        self.committed = 0.0
        self.open_positions = 0
        self.daily_loss = 0.0
        self.margin: float | None = 5_000.0
        self.margin_error: Exception | None = None
        self.lot = 75
        self.session_block: str | None = None
        self.agent_record: dict | None = None
        self.bridge_agent = False
        self.posts: list[tuple[str, dict]] = []
        self.ledger_agent_ids: list = []
        self.analyze = True
        self.now = datetime(2025, 10, 10, 5, 0, tzinfo=timezone.utc)


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))  # no waiting order from another test
    e = _Env()
    from trade_integrations.monitor import execution_ledger

    monkeypatch.setattr(
        execution_ledger, "fetch_position_book",
        lambda: {"status": "success", "data": [], "mode": "paper" if e.analyze else "live"},
    )
    monkeypatch.setenv("OPENALGO_API_KEY", "test-openalgo-key")
    monkeypatch.setenv("OPENALGO_PAPER_MODE", "true")
    for name in (
        "MANUAL_OPERATOR_BUDGET_INR",
        "MANUAL_OPERATOR_MAX_DAILY_LOSS_INR",
        "MANUAL_OPERATOR_MAX_LOTS",
        "MANUAL_OPERATOR_MAX_OPEN_POSITIONS",
    ):
        monkeypatch.delenv(name, raising=False)

    from nautilus_openalgo_bridge.openalgo_client import BridgeOpenAlgoClient
    from trade_integrations.risk import capital, daily_pnl, gate

    monkeypatch.setattr("nautilus_openalgo_bridge.risk_state.is_trading_halted", lambda agent_id: e.halted)
    monkeypatch.setattr("nautilus_openalgo_bridge.risk_state.halt_reason", lambda agent_id: "kill switch")
    monkeypatch.setattr("nautilus_openalgo_bridge.risk_state.risk_poll_failing", lambda agent_id: None)
    monkeypatch.setattr(capital, "committed_capital_inr", lambda agent_id: e.committed)
    monkeypatch.setattr(capital, "open_position_count", lambda agent_id: e.open_positions)
    monkeypatch.setattr(daily_pnl, "daily_running_loss_inr", lambda agent_id, *, market="IN": e.daily_loss)
    monkeypatch.setattr(
        "trade_integrations.autonomous_agents.replay_clock.current_utc", lambda market="IN", **_: e.now
    )
    monkeypatch.setattr(gate, "assert_research_fresh", lambda widget_id, *, market: None)
    monkeypatch.setattr(
        "nautilus_openalgo_bridge.market_hours.market_session_block_reason", lambda market, now=None: e.session_block
    )
    monkeypatch.setattr(
        "nautilus_openalgo_bridge.market_hours.agent_session_block_reason", lambda agent_id, now=None: e.session_block
    )

    def _margin(self, positions):
        if e.margin_error:
            raise e.margin_error
        return e.margin

    monkeypatch.setattr(BridgeOpenAlgoClient, "calculate_margin", _margin)
    monkeypatch.setattr(BridgeOpenAlgoClient, "lot_size", lambda self, symbol, exchange: e.lot)
    monkeypatch.setattr(BridgeOpenAlgoClient, "freeze_qty", lambda self, symbol, exchange: 1)  # 1 = no freeze entry
    monkeypatch.setattr("trade_integrations.autonomous_agents.store.get_agent", lambda agent_id: e.agent_record)
    monkeypatch.setattr(
        "trade_integrations.execution.enforce.is_bridge_autonomous_agent", lambda agent_id: e.bridge_agent
    )
    return e


def _run(env: _Env, *, widget: dict | None, orders: list[dict] | None, widget_id: str | None = WIDGET_ID, confirmed: str | None = None):
    def _post(endpoint, payload, timeout=45):
        env.posts.append((endpoint, payload))
        return {"status": "success", "results": [{"orderid": "1", "status": "success"}]}

    def _record(w, results, *, execution_mode, agent_id=None, **kw):
        env.ledger_agent_ids.append(agent_id)
        return {"execution_id": "ex_1"}

    with (
        patch("src.api.trade_execution_routes.load_trade_widget", return_value=widget),
        patch("trade_integrations.execution.context_verify.ensure_paper_execution_ready",
              return_value=SimpleNamespace(analyze_mode=env.analyze)),
        patch("trade_integrations.openalgo.market_context.fetch_market_context",
              return_value=SimpleNamespace(analyze_mode=env.analyze)),
        patch("trade_integrations.openalgo.rest_client.get_rest_client", return_value=SimpleNamespace(post=_post)),
        patch("trade_integrations.monitor.execution_ledger.record_execution_from_widget", side_effect=_record),
        patch("trade_integrations.autonomous_agents.outcome_ledger.append_outcome"),
        patch("trade_integrations.autonomous_agents.shadow_strategy.record_shadow_alignment"),
        patch("trade_integrations.monitor.execution_ledger.reconcile_underlying"),
    ):
        request = ExecuteBasketRequest(
            widget_id=widget_id, orders=orders or [], confirmed_mode=confirmed or ("paper" if env.analyze else "live")
        )
        return execute_basket(request, _auth=None)


def _basket_posts(env: _Env) -> list:
    return [p for p in env.posts if p[0] == "basketorder"]


def _refused(env: _Env, status: int, *, widget="default", orders="default", widget_id: str | None = WIDGET_ID, code=None):
    widget = _widget() if widget == "default" else widget
    orders = [ORDER] if orders == "default" else orders
    with pytest.raises(HTTPException) as exc:
        _run(env, widget=widget, orders=orders, widget_id=widget_id)
    assert exc.value.status_code == status, exc.value.detail
    if code:
        assert code in str(exc.value.detail)
    assert _basket_posts(env) == [], "an order reached the broker past a refusal"


@pytest.mark.unit
def test_permitted_manual_order_is_placed_and_booked_under_the_manual_operator(env):
    response = _run(env, widget=_widget(), orders=[ORDER])
    assert response.status == "success" and len(_basket_posts(env)) == 1
    assert env.ledger_agent_ids == ["manual_operator"]


@pytest.mark.unit
def test_no_widget_id_is_refused(env):
    _refused(env, 400, widget=None, widget_id=None)


@pytest.mark.unit
def test_unknown_widget_with_free_form_orders_is_refused(env):
    _refused(env, 404, widget=None)


@pytest.mark.unit
def test_bridge_agent_widget_is_refused(env):
    env.bridge_agent = True
    _refused(env, 403, widget=_widget("ag_1"))


@pytest.mark.unit
def test_foreign_agent_widget_without_a_record_is_refused(env):
    _refused(env, 403, widget=_widget("ag_ghost"))


@pytest.mark.unit
def test_foreign_agent_widget_is_judged_by_that_agents_own_mandate(env):
    env.agent_record = {"id": "ag_2", "status": "running", "execution_market": "IN", "constraints": {"max_lots": 0}}
    env.margin = 50_000.0  # over that agent's default 20k budget, below nothing else
    _refused(env, 403, widget=_widget("ag_2"), code="budget_exceeded")


@pytest.mark.unit
def test_foreign_agent_widget_within_its_mandate_is_placed_under_that_agent(env):
    env.agent_record = {"id": "ag_2", "status": "running", "execution_market": "IN", "constraints": {}}
    _run(env, widget=_widget("ag_2"), orders=[ORDER])
    assert len(_basket_posts(env)) == 1 and env.ledger_agent_ids == ["ag_2"]


@pytest.mark.unit
def test_over_lot_cap_is_refused(env):
    _refused(env, 403, orders=[{**ORDER, "quantity": 75 * 3}], code="max_lots_exceeded")


@pytest.mark.unit
def test_non_whole_lot_quantity_is_refused(env):
    _refused(env, 403, orders=[{**ORDER, "quantity": 80}], code="quantity_not_lot_multiple")


@pytest.mark.unit
def test_over_budget_is_refused(env):
    env.margin = 25_000.0
    _refused(env, 403, code="budget_exceeded")


@pytest.mark.unit
def test_committed_capital_counts_against_the_budget(env):
    env.committed = 18_000.0
    env.margin = 5_000.0
    _refused(env, 403, code="budget_exceeded")


@pytest.mark.unit
def test_budget_comes_from_config(env, monkeypatch):
    env.margin = 25_000.0
    monkeypatch.setenv("MANUAL_OPERATOR_BUDGET_INR", "30000")
    assert _run(env, widget=_widget(), orders=[ORDER]).status == "success"


@pytest.mark.unit
def test_halted_is_refused(env):
    env.halted = True
    _refused(env, 403, code="trading_halted")


@pytest.mark.unit
def test_daily_loss_reached_is_refused(env):
    env.daily_loss = 2_000.0
    _refused(env, 403, code="max_daily_loss_exceeded")


@pytest.mark.unit
def test_max_open_positions_is_refused(env):
    env.open_positions = 2
    _refused(env, 403, code="max_positions")


@pytest.mark.unit
def test_market_closed_is_refused(env):
    env.session_block = "outside_market_hours"
    _refused(env, 403, code="outside_market_hours")


@pytest.mark.unit
@pytest.mark.parametrize("error", [RuntimeError("margin down"), None])
def test_unreadable_margin_is_refused(env, error):
    env.margin_error, env.margin = error, None
    _refused(env, 503)


@pytest.mark.unit
def test_unreadable_halt_state_is_refused(env, monkeypatch):
    from nautilus_openalgo_bridge.risk_state import HaltStateUnavailable

    def _down(agent_id):
        raise HaltStateUnavailable("redis down")

    monkeypatch.setattr("nautilus_openalgo_bridge.risk_state.is_trading_halted", _down)
    _refused(env, 403, code="halt_state_unavailable")


@pytest.mark.unit
@pytest.mark.parametrize("sandbox", [True, False])
def test_sandbox_and_live_both_pass_the_gate(env, monkeypatch, sandbox):
    env.analyze = sandbox
    if not sandbox:
        monkeypatch.setenv("OPENALGO_PAPER_MODE", "false")
    response = _run(env, widget=_widget(), orders=[ORDER])
    assert response.execution_mode == ("paper" if sandbox else "live")
    assert len(_basket_posts(env)) == 1


@pytest.mark.unit
@pytest.mark.parametrize("sandbox", [True, False])
def test_over_limit_is_refused_in_both_modes(env, monkeypatch, sandbox):
    env.analyze = sandbox
    env.halted = True
    if not sandbox:
        monkeypatch.setenv("OPENALGO_PAPER_MODE", "false")
    _refused(env, 403, code="trading_halted")


@pytest.mark.unit
def test_live_order_with_paper_lock_on_is_still_refused(env):
    env.analyze = False  # the paper lock env stays "true"
    _refused(env, 403)


@pytest.mark.unit
def test_expired_contract_is_refused(env):
    env.now = datetime(2026, 1, 5, 5, 0, tzinfo=timezone.utc)
    _refused(env, 403, code="contract_expired")


@pytest.mark.unit
@pytest.mark.parametrize("quantity", [0, -75, "abc", None, float("nan")])
def test_unreadable_or_non_positive_quantity_is_refused(env, quantity):
    _refused(env, 400, orders=[{**ORDER, "quantity": quantity}])


@pytest.mark.unit
def test_one_bad_leg_in_a_basket_refuses_the_whole_basket(env):
    _refused(env, 400, orders=[ORDER, {**ORDER, "symbol": "", "quantity": 75}])


@pytest.mark.unit
@pytest.mark.parametrize("confirmed, analyze", [("paper", False), ("live", True), ("paper", None), ("live", None)])
def test_a_basket_never_goes_out_in_another_mode_than_confirmed(env, monkeypatch, confirmed, analyze):
    """The mode changed (or cannot be read) between the confirm dialog and the send: nothing is sent."""
    monkeypatch.setenv("OPENALGO_PAPER_MODE", "false")
    env.analyze = analyze
    with pytest.raises(HTTPException) as exc:
        _run(env, widget=_widget(), orders=[ORDER], confirmed=confirmed)
    assert exc.value.status_code == (503 if analyze is None else 409), exc.value.detail
    assert _basket_posts(env) == []


@pytest.mark.unit
@pytest.mark.parametrize("analyze", [True, False])
def test_a_basket_asks_openalgo_to_refuse_the_other_mode(env, monkeypatch, analyze):
    """OpenAlgo re-checks on the branch that routes the order, so a toggle after our check sends nothing."""
    monkeypatch.setenv("OPENALGO_PAPER_MODE", "false")
    env.analyze = analyze
    _run(env, widget=_widget(), orders=[ORDER])
    assert _basket_posts(env)[0][1].get("require_analyze", False) is analyze
    assert _basket_posts(env)[0][1].get("require_live", False) is (not analyze)


@pytest.mark.unit
@pytest.mark.parametrize("reply", [{}, {"data": {}}, {"data": {"analyze_mode": "false"}}])
def test_an_analyzer_reply_without_the_flag_is_unreadable_not_live(reply):
    from src.api.trade_execution_routes import _openalgo_analyzer_status

    client = SimpleNamespace(post=lambda *_a, **_k: reply)
    with patch("trade_integrations.openalgo.rest_client.get_rest_client", return_value=client):
        assert _openalgo_analyzer_status("http://x", "k") is None


def test_the_principals_lock_is_held_while_the_order_is_sent_and_booked(env, monkeypatch) -> None:
    """Two baskets sent at once both read "nothing held" and both passed the limits."""
    import fcntl
    import os

    from nautilus_openalgo_bridge.hub_paths import agent_order_lock_path
    from trade_integrations.risk.manual_operator import MANUAL_OPERATOR_ID

    free: list[bool] = []

    class _Posts(list):
        def append(self, item) -> None:  # runs while the order is being sent
            path = agent_order_lock_path(MANUAL_OPERATOR_ID)
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_CREAT | os.O_RDWR)  # a second request's own descriptor
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                free.append(True)
            except BlockingIOError:
                free.append(False)
            finally:
                os.close(fd)
            super().append(item)

    env.posts = _Posts()
    assert _run(env, widget=_widget(), orders=[ORDER]).status == "success"
    assert free == [False]


@pytest.mark.parametrize("closes", [True, False])
def test_a_basket_let_through_as_a_close_is_sent_as_one_openalgo_must_prove(env, closes) -> None:
    """It passed no limit because it only closes (D717), so a repeat sent before the position book moved must not
    go out as a new short."""

    def _permit(orders, **kwargs):
        if closes:
            for order in orders:
                order["reduce_only"] = True
        return "manual_operator"

    with patch("trade_integrations.risk.manual_operator.assert_manual_order_permitted", side_effect=_permit):
        _run(env, widget=_widget(), orders=[{**ORDER, "action": "SELL"}], confirmed="paper")

    [(_endpoint, payload)] = env.posts
    assert payload.get("require_reduce_only", False) is closes


@pytest.mark.parametrize("held_in", ["active_trade_plan_widget_id", "approved_trade_plan_widget_id", "last_decision"])
def test_a_plan_bound_to_an_agent_is_not_placed_as_a_manual_order(env, monkeypatch: pytest.MonkeyPatch, held_in) -> None:
    """The widget file of an agent session's plan carries no agent id: the binding is on the agent record."""
    value = {"widget_id": WIDGET_ID} if held_in == "last_decision" else WIDGET_ID
    record = {"id": "aa_1", "status": "stopped", held_in: value}
    monkeypatch.setattr("trade_integrations.autonomous_agents.store.list_agents", lambda: [record])
    env.agent_record, env.bridge_agent = record, True
    with pytest.raises(HTTPException) as exc:
        _run(env, widget=_widget(), orders=[ORDER])
    assert exc.value.status_code == 403
    assert env.posts == []


def test_an_unreachable_openalgo_is_a_named_refusal(env, monkeypatch: pytest.MonkeyPatch) -> None:
    def _down(*_a, **_k):
        raise RuntimeError("OpenAlgo request failed: connection refused")

    monkeypatch.setattr("trade_integrations.execution.context_verify.ensure_paper_execution_ready", _down)
    with pytest.raises(HTTPException) as exc, patch(
        "src.api.trade_execution_routes.load_trade_widget", return_value=_widget()
    ):
        execute_basket(ExecuteBasketRequest(widget_id=WIDGET_ID, orders=[ORDER], confirmed_mode="paper"), None)
    assert exc.value.status_code == 503 and "Nothing was sent" in exc.value.detail
    assert env.posts == []


@pytest.mark.parametrize("budget", ["1000000", ""], ids=["account budget set", "unset"])
def test_a_manual_order_is_judged_and_sent_under_the_account_budget_lock_agents_take(env, monkeypatch, budget):
    """Without it a manual basket and an agent's order both read "nothing committed" and both passed the budget."""
    import fcntl

    from nautilus_openalgo_bridge.hub_paths import account_order_lock_path
    from trade_integrations.risk import capital

    monkeypatch.setenv("ACCOUNT_MAX_BUDGET_INR", budget)
    monkeypatch.setattr(capital, "account_committed_capital_inr", lambda market="IN": 0.0)
    held: list[bool] = []

    def _taken() -> bool:
        path = account_order_lock_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(f"{path}" if path.name.endswith(".lock") else f"{path}.lock", "a") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(handle, fcntl.LOCK_UN)
            return False

    original = env.posts.append
    env.posts = type("Posts", (list,), {"append": lambda self, item: (held.append(_taken()), list.append(self, item))})()
    _run(env, widget=_widget(), orders=[dict(ORDER)])
    assert held == [bool(budget)]


@pytest.mark.unit
def test_a_basket_whose_process_dies_mid_send_stays_counted(env) -> None:
    """Killed after the broker accepted the post: no journal and no ledger entry, so no limit counted the position."""
    from nautilus_openalgo_bridge.queued_orders import waiting_records

    class _Killed(list):
        def append(self, item):
            if item[0] == "basketorder":
                raise SystemExit("killed mid-send")

    env.posts = _Killed()
    with pytest.raises(SystemExit):
        _run(env, widget=_widget(), orders=[dict(ORDER)])
    (record,) = waiting_records("manual_operator")
    assert record["state"] == "sending" and record["queued"]["entry"]["margin_inr"] == env.margin


@pytest.mark.unit
def test_a_sent_or_refused_basket_leaves_no_send_record(env) -> None:
    from nautilus_openalgo_bridge.queued_orders import waiting_records

    _run(env, widget=_widget(), orders=[dict(ORDER)])
    assert waiting_records("manual_operator") == []


@pytest.mark.unit
def test_a_close_that_stopped_being_one_is_not_sent_without_the_account_lock(env, monkeypatch) -> None:
    """Judged a close before the locks, then flattened: the gate read an opening order and it was sent unlocked."""
    monkeypatch.setenv("ACCOUNT_MAX_BUDGET_INR", "10000000")
    monkeypatch.setattr("trade_integrations.risk.capital.account_committed_capital_inr", lambda *a, **k: 0.0)
    monkeypatch.setattr("trade_integrations.risk.manual_operator.only_closes", lambda orders, mode: True)
    _refused(env, 409)


@pytest.mark.unit
def test_a_409d_close_is_not_remembered_as_sent(env, monkeypatch) -> None:
    """The refused order was recorded as a close in flight, so the person's retry was refused as a close for 30s."""
    from trade_integrations.risk import manual_operator

    sell = {**ORDER, "action": "SELL"}
    rows = [{"symbol": sell["symbol"], "exchange": "NFO", "product": "NRML", "quantity": 75}]
    recent: dict = {}
    monkeypatch.setenv("ACCOUNT_MAX_BUDGET_INR", "10000000")
    monkeypatch.setattr("trade_integrations.risk.capital.account_committed_capital_inr", lambda *a, **k: 0.0)
    monkeypatch.setattr(manual_operator, "_recent_closes", recent)
    monkeypatch.setattr(manual_operator, "only_closes", lambda orders, mode: True)
    # the second read proves nothing (the order book did not answer)
    monkeypatch.setattr(manual_operator, "_closed_legs", lambda orders, mode: (None, "the order book cannot be read", rows))
    monkeypatch.setattr(manual_operator, "_mark_held_positions", lambda *a, **k: None)
    _refused(env, 409, orders=[sell])
    assert recent == {}
