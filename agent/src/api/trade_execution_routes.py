"""Execution routes: execution mode, charges, and the basket order route with its risk gate (the only order-placing route). Split out of trade_routes.py; the routes register on its trade_router."""

from __future__ import annotations

import contextlib
from datetime import datetime, timezone
from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field
from src.api.helpers import redacted_error_detail
from src.api.security import require_local_or_auth
from src.config.accessor import get_env_config
from trade_integrations.trade_widgets.store import load_trade_widget
from trade_integrations.ui_links import trade_ui_deep_link
from typing import Any, Dict, List, Literal
from .trade_routes import logger, trade_router


class ExecuteBasketRequest(BaseModel):
    widget_id: str | None = None
    orders: List[Dict[str, Any]] = Field(default_factory=list)
    strategy: str = "vibe_trade_plan"
    # The mode the human saw on the confirm dialog; a basket never goes out in another one.
    confirmed_mode: Literal["paper", "live"]


class ExecuteBasketResponse(BaseModel):
    status: str
    results: List[Dict[str, Any]] = Field(default_factory=list)
    message: str = ""
    execution_mode: str = "live"


class TradeChargesRequest(BaseModel):
    legs: List[Dict[str, Any]] = Field(default_factory=list)
    spot: float | None = None
    broker_preset: str = "zerodha"
    include_exit: bool = True


class TradeChargesResponse(BaseModel):
    status: str
    charges: Dict[str, Any] = Field(default_factory=dict)
    message: str = ""


class TradeMarginRequest(BaseModel):
    orders: List[Dict[str, Any]] = Field(default_factory=list)


class TradeMarginResponse(BaseModel):
    margin_inr: float
    estimate: bool = False  # the paper simulator's rule of thumb, not a broker margin


class ExecutionModeResponse(BaseModel):
    mode: str
    analyze_mode: bool
    paper_env: bool
    live_allowed: bool
    switch_url: str = ""
    live_strategy: bool | None = None  # a live strategy-module run sends real orders; None = unreadable


def _openalgo_switch_url() -> str:
    return trade_ui_deep_link(tab="openalgo")


def _resolve_execution_mode(analyze: bool, paper_env: bool, live_strategy: bool | None = None) -> ExecutionModeResponse:
    """OpenAlgo UI is authoritative; paper_env only blocks live from Vibe."""
    mode = "paper" if analyze else "live"
    live_allowed = not paper_env
    try:
        _openalgo_config()
        switch_url = _openalgo_switch_url()
    except HTTPException:
        switch_url = ""
    return ExecutionModeResponse(
        mode=mode,
        analyze_mode=analyze,
        paper_env=paper_env,
        live_allowed=live_allowed,
        switch_url=switch_url,
        live_strategy=live_strategy,
    )


def _openalgo_config() -> tuple[str, str]:
    host = get_env_config().trade.openalgo_host.rstrip("/")
    api_key = get_env_config().trade.openalgo_api_key.strip()
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="OPENALGO_API_KEY not configured for execution",
        )
    return host, api_key


def _paper_mode_env_enabled() -> bool:
    # The one parser (fail-safe: only an explicit off unlocks live execution); "on" or a typo used
    # to read as unlocked here while the Trade bridge read the same variable as locked.
    from trade_integrations.execution.default_profile import paper_mode_value_enabled

    return paper_mode_value_enabled(get_env_config().trade.openalgo_paper_mode)


def _openalgo_analyzer_data(host: str, api_key: str) -> dict:
    """The analyzer status payload; empty when OpenAlgo did not answer."""
    try:
        from trade_integrations.openalgo.rest_client import get_rest_client

        body = get_rest_client(host=host, api_key=api_key).post(
            "analyzer",
            {"apikey": api_key},
            timeout=15,
        )
    except RuntimeError as exc:
        logger.warning("OpenAlgo analyzer status failed: %s", exc)
        return {}
    return body.get("data") if isinstance(body.get("data"), dict) else body


def _openalgo_analyzer_status(host: str, api_key: str) -> bool | None:
    """True = analyze, False = live, None = OpenAlgo did not answer (falsy, so order paths treat it as live)."""
    mode = _openalgo_analyzer_data(host, api_key).get("analyze_mode")
    return mode if isinstance(mode, bool) else None  # an answer without the flag is unreadable, never "live"


def _assert_execution_allowed(analyze: bool) -> None:
    """Block live basket execution from Vibe when OPENALGO_PAPER_MODE safety lock is on."""
    if not analyze and _paper_mode_env_enabled():
        raise HTTPException(
            status_code=403,
            detail=(
                "Live execution is disabled (OPENALGO_PAPER_MODE=true). "
                "Switch OpenAlgo to Analyze mode, or set OPENALGO_PAPER_MODE=false in .env "
                "after you are ready for real orders."
            ),
        )


@trade_router.get("/execution-mode", response_model=ExecutionModeResponse)
def execution_mode(
    _auth: None = Depends(require_local_or_auth),
) -> ExecutionModeResponse:
    """Return OpenAlgo paper/live mode (toggle lives in OpenAlgo UI only)."""
    paper_env = _paper_mode_env_enabled()
    host, api_key = _openalgo_config()
    data = _openalgo_analyzer_data(host, api_key)
    analyze, strategy = data.get("analyze_mode"), data.get("live_strategy_running")
    if not isinstance(analyze, bool):
        raise HTTPException(status_code=503, detail="OpenAlgo did not report its mode")
    return _resolve_execution_mode(analyze, paper_env, strategy if isinstance(strategy, bool) else None)


@trade_router.get("/resting-entries")
def resting_entries(
    _auth: None = Depends(require_local_or_auth),
) -> dict[str, Any]:
    """The working entry orders the kill switch leaves at the broker; ``orders`` is null when they cannot be read."""
    orders = None
    try:
        from trade_integrations.risk.manual_operator import resting_entry_orders

        orders = [
            {key: row.get(key) for key in ("orderid", "symbol", "action", "quantity", "pricetype", "price")}
            for row in resting_entry_orders()
        ]
    except Exception:
        logger.warning("resting entry orders not read", exc_info=True)
    return {"orders": orders, "order_book_url": trade_ui_deep_link(tab="openalgo", path="/orderbook")}


@trade_router.post("/margin", response_model=TradeMarginResponse)
def trade_margin(
    body: TradeMarginRequest,
    _auth: None = Depends(require_local_or_auth),
) -> TradeMarginResponse:
    """The margin OpenAlgo asks for this basket, shown on the card before Execute (the same read the risk gate uses)."""
    if not body.orders:
        raise HTTPException(status_code=400, detail="orders array required")
    host, api_key = _openalgo_config()
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from nautilus_openalgo_bridge.openalgo_client import BridgeOpenAlgoClient
        from nautilus_openalgo_bridge.preflight import _margin_positions_from_orders

        client = BridgeOpenAlgoClient(host=host, api_key=api_key)
        margin = client.calculate_margin(_margin_positions_from_orders(body.orders))
    except Exception as exc:
        logger.warning("margin quote failed: %s", exc)
        raise HTTPException(status_code=503, detail=f"Margin check failed: {redacted_error_detail(exc)}") from exc
    if not margin:  # a basket to be executed never needs none: 0 is a figure the broker did not give
        raise HTTPException(status_code=503, detail="Margin unavailable")
    return TradeMarginResponse(margin_inr=float(margin), estimate=getattr(client, "margin_is_estimate", False))


@trade_router.post("/charges", response_model=TradeChargesResponse)
def trade_charges(
    body: TradeChargesRequest,
    _auth: None = Depends(require_local_or_auth),
) -> TradeChargesResponse:
    """Compute per-leg and round-trip charges for adjusted strategy legs."""
    legs = list(body.legs or [])
    if not legs:
        raise HTTPException(status_code=400, detail="legs array required")
    try:
        from src.trade.hub_bridge import ensure_trade_stack_path

        ensure_trade_stack_path()
        from trade_integrations.dataflows.options_research.payoff_charges import (
            calculate_charges,
            calculate_charges_with_exit,
        )

        spot = float(body.spot or 0.0)
        if body.include_exit and spot > 0:
            charges = calculate_charges_with_exit(
                legs,
                spot=spot,
                broker_preset=body.broker_preset,
            )
        else:
            charges = calculate_charges(legs, broker_preset=body.broker_preset)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("trade charges failed: %s", exc)
        raise HTTPException(status_code=500, detail=redacted_error_detail(exc)) from exc
    return TradeChargesResponse(status="success", charges=charges)


def _assert_basket_passes_risk_gate(
    host: str, api_key: str, orders: list[dict], widget: dict, widget_id: str, agent_id: str,
    sized: dict[str, float] | None = None,
    *,
    execution_mode: str,
    must_close: bool = False,
) -> str:
    """Refuse (HTTP 403/409/503) unless the one risk gate permits ``orders`` (D453); returns the principal
    id the ledger books them under. Fail closed: margin or lot size that cannot be read is a refusal."""
    from nautilus_openalgo_bridge.openalgo_client import BridgeOpenAlgoClient
    from nautilus_openalgo_bridge.preflight import _margin_positions_from_orders
    from trade_integrations.autonomous_agents.mandate_enforcer import MandateViolation
    from trade_integrations.autonomous_agents.store import get_agent
    from trade_integrations.risk.manual_operator import assert_manual_order_permitted

    for order in orders:
        try:
            quantity = int(float(order.get("quantity")))
        except (TypeError, ValueError, OverflowError):
            quantity = 0
        if quantity <= 0 or not str(order.get("symbol") or "").strip():
            # The gate's lot count skips a leg it cannot read; a leg that is not a positive-size order on a named symbol is no order to place.
            raise HTTPException(status_code=400, detail=f"Order has no symbol or no positive quantity: {order!r}"[:300])
    agent = None
    if agent_id:
        agent = get_agent(agent_id)
        if agent is None:
            raise HTTPException(status_code=403, detail=f"Widget's agent {agent_id} has no record: no mandate to check")
    client = BridgeOpenAlgoClient(host=host, api_key=api_key)
    try:
        margin = client.calculate_margin(_margin_positions_from_orders(orders))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=f"Margin check failed: {redacted_error_detail(exc)}") from exc
    if margin is None:
        raise HTTPException(status_code=503, detail="Margin unavailable: the order cannot be sized against the risk limits")
    if sized is not None:
        sized["margin_inr"] = float(margin)
    try:
        return assert_manual_order_permitted(
            orders, margin_inr=float(margin), widget_id=widget_id, lot_size_lookup=client.lot_size, freeze_qty_lookup=client.freeze_qty, agent=agent, execution_mode=execution_mode,
            must_close=must_close,
        )
    except MandateViolation as exc:
        status = 409 if exc.code == "position_changed" else 403
        raise HTTPException(status_code=status, detail=f"Order refused by the risk gate ({exc.code}): {exc}") from exc
    except Exception as exc:
        logger.warning("risk gate check failed for widget %s: %s", widget_id, exc)
        raise HTTPException(status_code=503, detail=f"Risk gate unavailable: {redacted_error_detail(exc)}") from exc


def _settle_queued_first(host: str, api_key: str, orders: list[dict], agent_id: str) -> None:
    """Book the principal's earlier approved baskets before the gate reads the ledger, and refuse (409) a repeat of
    one that is still waiting for approval."""
    from nautilus_openalgo_bridge.execute import settle_orphan_sends
    from nautilus_openalgo_bridge.openalgo_client import BridgeOpenAlgoClient
    from nautilus_openalgo_bridge.queued_orders import waiting_conflict
    from trade_integrations.risk.manual_operator import MANUAL_OPERATOR_ID

    principal = agent_id or MANUAL_OPERATOR_ID
    try:
        settle_orphan_sends(BridgeOpenAlgoClient(host=host, api_key=api_key), principal)
    except Exception as exc:  # what stays unsettled still counts as waiting in the gate
        logger.warning("could not settle queued orders of %s: %s", principal, exc)
    waiting = waiting_conflict(principal, orders)
    if waiting:
        pending = (waiting.get("queued") or {}).get("pending_order_id")
        state = (f"Pending order {pending} for the same contract is still waiting for approval." if pending is not None
                 else "An earlier order for the same contract is not yet recorded in the ledger. Check positions.")
        raise HTTPException(status_code=409, detail=f"{state} Nothing was sent.")


@trade_router.post("/execute-basket", response_model=ExecuteBasketResponse)
def execute_basket(
    body: ExecuteBasketRequest,
    _auth: None = Depends(require_local_or_auth),
) -> ExecuteBasketResponse:
    """Place a multi-leg basket order via OpenAlgo REST (after the human confirms in the widget).

    The human's one manual order path (D432). It names a widget and passes the SAME risk gate every
    agent order passes (D453): the manual operator's own conservative limits, or a non-bridge
    agent widget's agent's mandate. No widget, no order.
    """
    orders = list(body.orders or [])
    if not body.widget_id:
        raise HTTPException(status_code=400, detail="widget_id required: a basket is placed from a trade-plan widget")
    widget = load_trade_widget(body.widget_id)
    if widget is None:
        raise HTTPException(status_code=404, detail="Widget not found")
    # Checked whether the orders come from the widget or from the request body: a bridge agent's
    # plan only executes through its approval flow, so naming its widget must not unlock a
    # free-form order list.
    agent_id = str(widget.get("autonomous_agent_id") or widget.get("agent_id") or "").strip()
    if not agent_id:  # an agent session's widget is bound on the agent record, not always stamped on the file
        from trade_integrations.autonomous_agents.plan_approval import agent_bound_to_widget

        agent_id = agent_bound_to_widget(body.widget_id)
    if agent_id:
        from trade_integrations.execution.enforce import is_bridge_autonomous_agent

        if is_bridge_autonomous_agent(agent_id):
            raise HTTPException(
                status_code=403,
                detail="Direct execute-basket blocked for autonomous agents — use plan approval flow",
            )
    if not orders:
        for step in widget.get("implementation_steps") or []:
            if step.get("action") == "execute_basket" and step.get("payload"):
                orders = (step["payload"] or {}).get("orders") or []
                break
    if not orders:
        raise HTTPException(status_code=400, detail="No orders to execute")

    host, api_key = _openalgo_config()
    paper_env = _paper_mode_env_enabled()
    analyze = False
    if paper_env:
        from trade_integrations.execution.context_verify import ensure_paper_execution_ready
        from trade_integrations.execution.openalgo_client import OpenAlgoClient

        client = OpenAlgoClient(host=host, api_key=api_key)
        try:
            ctx = ensure_paper_execution_ready(client, env_paper_lock=True)
        except RuntimeError as exc:  # OpenAlgo unreachable, or not in the paper state the lock requires
            raise HTTPException(status_code=503, detail=f"Nothing was sent: {redacted_error_detail(exc)}") from exc
        analyze = ctx.analyze_mode
    else:
        from trade_integrations.openalgo.market_context import fetch_market_context

        try:
            ctx = fetch_market_context(host=host, api_key=api_key)
            analyze = ctx.analyze_mode
        except Exception:
            analyze = _openalgo_analyzer_status(host, api_key)
    if analyze is None:
        raise HTTPException(status_code=503, detail="OpenAlgo did not report its mode; nothing was sent")
    _assert_execution_allowed(analyze)
    execution_mode = "paper" if analyze else "live"
    if execution_mode != body.confirmed_mode:
        raise HTTPException(
            status_code=409,
            detail=f"Order mode is now {execution_mode.upper()}, not {body.confirmed_mode.upper()} as confirmed. Nothing was sent; confirm again.",
        )
    from nautilus_openalgo_bridge.hub_paths import agent_file_lock, agent_order_lock_path
    from nautilus_openalgo_bridge.intent_queue import entry_expires_at
    from trade_integrations.risk.limits import account_budget_locks
    from trade_integrations.risk.manual_operator import MANUAL_OPERATOR_ID, only_closes

    # One order of a principal at a time from the gate to the booking, as the agents' path does: two baskets sent at
    # once both read "nothing held" and both passed the limits.
    budget = account_budget_locks()
    lock_skipped = bool(budget) and only_closes(orders, execution_mode)
    if lock_skipped:
        budget = []
    with contextlib.ExitStack() as held_locks:
        for lock in [*budget, agent_order_lock_path(agent_id or MANUAL_OPERATOR_ID)]:
            held_locks.enter_context(agent_file_lock(lock))
        _settle_queued_first(host, api_key, orders, agent_id)
        sized: dict[str, float] = {}  # the margin the gate priced: what an edited basket's ledger entry commits
        manual_principal_id = _assert_basket_passes_risk_gate(
            host, api_key, orders, widget, body.widget_id, agent_id, sized=sized, execution_mode=execution_mode,
            # The gate reads the book again: a position flattened meanwhile makes this an opening order, which may
            # not be judged without the account lock another order may be passing under.
            must_close=lock_skipped,
        )
        margin_inr = sized.get("margin_inr")

        payload = {"apikey": api_key, "strategy": body.strategy, "orders": orders}
        if all(order.get("reduce_only") is True for order in orders):
            # Let past the limits as a close (D717): OpenAlgo must prove it still closes, or a repeat sent before the
            # position book moved would open the other side.
            payload["require_reduce_only"] = True
        else:  # semi-auto withdraws an entry nobody approved in time, as it does an agent's
            payload["expires_at"] = entry_expires_at(datetime.now(timezone.utc).isoformat())
        # Closes the window between the check above and the send, in both directions.
        payload["require_analyze" if execution_mode == "paper" else "require_live"] = True
        from nautilus_openalgo_bridge.intent_queue import abort_send
        from trade_integrations.monitor.manual_basket import (
            after_manual_order,
            book_sent_order,
            note_manual_send,
            queue_manual_order,
            sent_plan,
        )
        from trade_integrations.openalgo.order_dedupe import AmbiguousOrderOutcome, OrderQueuedForApproval, is_failed_leg, reply_placed_nothing

        # On disk before the post: a process killed mid-send would leave a basket no limit counts. A close commits
        # nothing and is never held back by this write.
        send_id = None
        if not payload.get("require_reduce_only"):
            try:
                send_id = note_manual_send(
                    orders, strategy=body.strategy, widget_id=body.widget_id, execution_mode=execution_mode,
                    principal_id=manual_principal_id, margin_inr=margin_inr,
                )
            except OSError as exc:
                raise HTTPException(status_code=503, detail=f"Nothing was sent: {redacted_error_detail(exc)}") from exc

        try:
            from trade_integrations.openalgo.rest_client import get_rest_client

            body_json = get_rest_client(host=host, api_key=api_key).post(
                "basketorder",
                payload,
                timeout=45,
            )
        except OrderQueuedForApproval as exc:
            # Semi-auto OpenAlgo: nothing is placed until a human approves. Kept, so it is booked once filled.
            queue_manual_order(
                orders,
                pending_order_id=exc.pending_order_id,
                strategy=body.strategy,
                widget_id=body.widget_id,
                execution_mode=execution_mode,
                principal_id=manual_principal_id,
                margin_inr=margin_inr,
                intent_id=send_id,
            )
            return ExecuteBasketResponse(status="queued", message=str(exc), execution_mode=execution_mode)
        except AmbiguousOrderOutcome as exc:
            # The order may be live: unless the order book proves nothing was placed, book it so the limits count
            # it (an entry with no position on the book is closed by the next reconcile).
            check = getattr(exc, "reconcile", None) or {}
            unbooked = ""
            if check.get("verdict") not in ("not_found", "rejected"):  # "rejected": every leg refused, nothing live
                from trade_integrations.monitor.manual_basket import lost_reply_results

                _, unbooked = book_sent_order(
                    widget, lost_reply_results(check), execution_mode=execution_mode,
                    principal_id=manual_principal_id, strategy=body.strategy, orders=orders, margin_inr=margin_inr,
                    intent_id=send_id,
                )
            elif send_id:
                abort_send(send_id)
            raise HTTPException(
                status_code=502,
                detail=f"Order outcome unknown, check the order book: {redacted_error_detail(exc)} {unbooked}".rstrip(),
            ) from exc
        except RuntimeError as exc:
            if send_id:
                abort_send(send_id)  # refused: nothing is live
            logger.warning("OpenAlgo basket order failed: %s", exc)
            raise HTTPException(status_code=502, detail=f"OpenAlgo request failed: {redacted_error_detail(exc)}") from exc

        # OpenAlgo answers "success" even when every leg failed: nothing was placed, so nothing is booked.
        if body_json.get("status") == "error" or reply_placed_nothing(body_json):
            if send_id:
                abort_send(send_id)
            legs = "; ".join(str(r.get("message") or r) for r in body_json.get("results") or [] if isinstance(r, dict))
            raise HTTPException(status_code=502, detail=body_json.get("message") or legs or str(body_json))

        if body_json.get("mode") == "analyze":
            execution_mode = "paper"  # record where the orders went, not what was read before sending
        results = body_json.get("results") or body_json.get("data") or []
        if isinstance(results, dict):
            results = [results]
        if not isinstance(results, list):
            results = []

        widget = load_trade_widget(body.widget_id) or widget  # sent: it is booked even if the file went meanwhile
        execution_id, unbooked = book_sent_order(
            widget, results, execution_mode=execution_mode, principal_id=manual_principal_id,
            strategy=body.strategy, orders=orders, margin_inr=margin_inr, intent_id=send_id,
        )
        if not unbooked:  # else the settle that books it runs this too
            after_manual_order(
                sent_plan(widget, orders, margin_inr),
                body.widget_id,
                strategy=body.strategy,
                execution_id=execution_id,
                host=host,
                api_key=api_key,
            )

    mode_label = "Paper" if execution_mode == "paper" else "Live"
    status = str(body_json.get("status") or "success")
    message = str(body_json.get("message") or f"Basket submitted ({mode_label})")
    refused = [r for r in results if is_failed_leg(r)]
    if refused:  # OpenAlgo answers "success" with a refused leg; the accepted ones are live
        from trade_integrations.execution.bridge_intent import _partly_placed

        names = "; ".join(f"{r.get('symbol')}: {r.get('message') or r.get('order_status') or 'rejected'}" for r in refused)
        status = "partial"
        placed = _partly_placed({"leg_failures": refused, "orders_placed": len(results)})
        message = f"{placed} Refused ({mode_label}): {names}"
    if unbooked:  # "partial" keeps the card's message up and Execute off
        status, message = "partial", f"{message} {unbooked}"
    return ExecuteBasketResponse(
        status=status,
        results=results,
        message=message,
        execution_mode=execution_mode,
    )
