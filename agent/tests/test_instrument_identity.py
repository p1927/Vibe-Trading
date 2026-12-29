"""Fork-only: the locked-identity guard defers to Trade's entity registry (Trade D28)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.agent import instrument_identity
from src.product.identity import ledger as identity_ledger
from src.product.identity.ledger import IdentityLedger


def _authorize(tmp_path: Path, user_message: str, symbols: list[str]):
    ledger = IdentityLedger(run_dir=tmp_path, user_message=user_message)
    return ledger, ledger.authorize_tool_call(
        "get_fundamentals",
        {"symbols": symbols},
        batch_authorized_symbols=ledger.authorized_symbols,
        call_id="consumer",
    )


def test_nifty_is_accepted_against_a_locked_nsei(tmp_path: Path) -> None:
    """The observed failure: ``^NSEI`` locked, ``NIFTY`` rejected, then stored as ``NIFTY``."""
    ledger, authorization = _authorize(tmp_path, "paper trade ^NSEI", ["NIFTY"])

    assert ledger.authorized_symbols == {"^NSEI"}
    assert authorization.allowed is True


def test_a_different_index_is_still_rejected(tmp_path: Path) -> None:
    _, authorization = _authorize(tmp_path, "paper trade ^BSESN", ["NIFTY"])

    assert authorization.allowed is False
    assert authorization.error_code == "identity_mismatch"


def test_without_the_trade_registry_the_guard_keeps_its_own_rules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(instrument_identity, "_registry_same_instrument", lambda: None)

    _, authorization = _authorize(tmp_path, "paper trade ^NSEI", ["NIFTY"])

    assert authorization.allowed is False
    assert authorization.error_code == "identity_mismatch"


def test_registry_answer_must_be_unique() -> None:
    assert instrument_identity.registry_equivalent_symbol("NIFTY", {"^NSEI", "NIFTY50"}) is None
    assert instrument_identity.registry_equivalent_symbol("NIFTY", {"^NSEI", "AAPL.US"}) == "^NSEI"


def _quote(ledger: IdentityLedger, symbol: str):
    return ledger.authorize_tool_call(
        "mcp_openalgo_get_quote",
        {"symbol": symbol, "exchange": "NSE_INDEX"},
        batch_authorized_symbols=ledger.authorized_symbols,
        batch_identity_status=ledger.identity_status,
        call_id=f"q-{symbol}",
    )


def test_search_india_symbol_satisfies_the_identity_resolver(tmp_path: Path) -> None:
    """Orchestrator sessions only have ``search_india_symbol``; it must lock identity too."""
    ledger = IdentityLedger(run_dir=tmp_path, user_message="What is the price of NIFTY options?")
    candidates = [{"symbol": "NIFTY", "name": "NIFTY", "exchange": "NSE_INDEX"}]
    ledger.ingest_tool_result(
        tool_name="search_india_symbol",
        arguments={"query": "NIFTY"},
        result=json.dumps({"ok": True, "data": {"query": "NIFTY", "count": 1, "candidates": candidates}}),
        call_id="resolver-india",
        success=True,
    )

    assert ledger.identity_status == "locked"
    assert ledger.authorized_symbols == {"NIFTY"}


def test_agent_session_locks_own_and_registry_known_symbols(tmp_path: Path, monkeypatch) -> None:
    """D214: an agent's session starts locked on its symbols and resolves registry-known names itself."""
    known = {"NIFTY": "NIFTY", "^NSEI": "NIFTY", "INDIAVIX": "INDIAVIX"}
    monkeypatch.setattr(identity_ledger, "registry_known_instrument", lambda s: known.get(str(s).upper()))

    ledger = IdentityLedger(run_dir=tmp_path, user_message="Bootstrap: decide.", agent_symbols=["NIFTY"])

    assert ledger.identity_status == "locked"
    assert _quote(ledger, "NIFTY").allowed is True
    assert _quote(ledger, "INDIAVIX").allowed is True
    assert _quote(ledger, "ZZUNKNOWN").allowed is False
    plain = IdentityLedger(run_dir=tmp_path / "plain", user_message="What is NIFTY at?")
    assert _quote(plain, "NIFTY").allowed is False
