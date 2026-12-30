"""Helpers both live order gates (`order_guard` for MCP brokers, `sdk_order_gate` for direct-SDK brokers) share."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone
from typing import Any, Callable

from src.live.enforcement import OrderIntent
from src.live.mandate.model import Mandate, consent_current

# ponytail: substring heuristic over the error text; the ceiling is a transport failure worded in a way not
# listed here, which would be treated as a definite rejection. Upgrade: a typed `ambiguous` flag on the
# adapter / connector error envelope.
AMBIGUOUS_MARKERS = (
    "timeout", "timed out", "connection", "network", "reset by peer", "unreachable", "502", "503", "504",
    "unconfirmed", "outcome unknown", "disconnect", "broken pipe", "remote end",
)


def mandate_expired(mandate: Mandate) -> bool:
    """Whether the mandate is outside its authorization window (not yet valid or expired). An unparseable
    boundary counts as expired (fail-closed): a malformed mandate must not keep trading."""
    return not consent_current(mandate.consent, datetime.now(timezone.utc))


def with_enforced_notional(
    intent: OrderIntent, implied_notional: Callable[[OrderIntent], float | None]
) -> OrderIntent | None:
    """Stamp one authoritative ``notional_usd`` onto a quantity order (SPEC §4, H3/H4), fail-closed.

    A quantity order is enforced on the LARGER of its explicit notional and ``implied_notional(intent)`` (the
    caller's own quote source: the MCP guard prices from the adapter's quote tool, the SDK gate from the
    connector's sizing hook or quote), so a small notional can't smuggle a huge quantity past the caps. Returns
    ``None`` (deny) when the order cannot be priced or the figure is NaN / non-positive; an order with no
    quantity passes through unchanged. ``asset_class`` and ``limit_price`` survive the rebuild: ``check_mandate``
    prefers an explicit asset class over the instrument-type default, so dropping it buckets an HK/A-share
    order as us_equity."""
    if intent.quantity is None:
        return intent
    implied = implied_notional(intent)
    if implied is None or implied != implied or implied <= 0:
        return None
    explicit = intent.notional_usd if intent.notional_usd is not None else 0.0
    return replace(intent, notional_usd=max(float(explicit), implied))


def error_message(result: object, default: str = "broker order returned an error") -> str:
    """A human-readable error from a broker error envelope."""
    if isinstance(result, dict):
        for key in ("error", "message", "detail"):
            value = result.get(key)
            if isinstance(value, str) and value:
                return value
    return default


def is_ambiguous_failure(result: Any) -> bool:
    """Whether an error result leaves it unknown if the broker placed the order (timeout, dropped connection,
    unparseable or unexplained reply, or the connector saying so); a broker that answered with a refusal is a definite rejection."""
    if not isinstance(result, dict):
        return True
    if result.get("outcome") == "unknown" or "order_outcome_unknown" in (result.get("code"), result.get("error_code")):
        return True
    text = error_message(result, "").lower()
    if not text:  # an exception with no message says nothing about whether the order went
        return True
    return any(marker in text for marker in AMBIGUOUS_MARKERS)
