"""A corrupt agent record or an oversized id gets a named error, never a bare 500."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api.autonomous_routes import autonomous_router, register_record_errors
from src.api.security import require_local_or_auth


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path):
    monkeypatch.setenv("TRADE_STACK_HUB_DIR", str(tmp_path))
    app = FastAPI()
    app.include_router(autonomous_router)
    register_record_errors(app)
    app.dependency_overrides[require_local_or_auth] = lambda: None
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize("method,path", [("get", "/autonomous-agents"), ("get", "/autonomous-agents/aa_bad"),
                                         ("post", "/autonomous-agents/aa_bad/approve-plan")])
def test_a_corrupt_agent_record_is_named(client, tmp_path, method, path) -> None:
    root = tmp_path / "_data" / "autonomous_agents"
    root.mkdir(parents=True)
    (root / "aa_bad.json").write_text("{bad")
    reply = getattr(client, method)(path)
    assert reply.status_code == 503
    assert "aa_bad.json" in reply.json()["detail"]


def test_an_oversized_proposal_id_is_refused(client) -> None:
    from trade_integrations.autonomous_agents.store import acquire_proposal_commit_lock

    with pytest.raises(ValueError, match="invalid proposal id"):
        with acquire_proposal_commit_lock("x" * 500):
            pass
