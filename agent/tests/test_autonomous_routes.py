"""TestClient coverage for `autonomous_routes.py` (`/autonomous-agents/*`) — previously untested.

Domain: `2026-08-21-agent-api-route-coverage-audit`. Found and fixed a real bug while auditing
this module: `autonomous_router` was defined (`src/api/autonomous_routes.py:17`) but never
mounted — no `app.include_router(autonomous_router)` anywhere in `api_server.py`, unlike every
other router (`qveris_router`, `trade_router`, `watch_router`, ...). The frontend actively calls
`/autonomous-agents/*` from several components (`AutonomousAgentHub.tsx`, `Autonomous.tsx`,
`TradePlanWidgetCard.tsx`) — this meant the entire Autonomous Agents feature's backend API was
404ing on every request. Fixed in `api_server.py` (added the missing import + include_router,
mirroring the `qveris_router` mounting pattern) as part of this same change.
`test_router_is_mounted_on_the_app` below is a regression test for exactly that bug — it would
have failed before the fix and must never regress.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import api_server
import trade_integrations.context.hub as hub_context


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    tmp = Path(tempfile.mkdtemp(prefix="autonomous_routes_test_"))
    # autonomous_agents/store.py does `from trade_integrations.context import hub as
    # hub_context` then calls `hub_context.get_hub_dir()` at call time — a module-attribute
    # lookup, not an import-time-bound name — so patching the real module's attribute here
    # reaches every caller that resolves it this way.
    monkeypatch.setattr(hub_context, "get_hub_dir", lambda: tmp)
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    # No bridge Redis: these tests must not depend on, or write to, the dev stack's shared one.
    monkeypatch.setenv("NAUTILUS_REDIS_URL", "")
    # clear-all rewrites the Nautilus watch registry under <stack root>/log: keep it off the real checkout.
    import trade_integrations.autonomous_agents.nautilus_watch as nautilus_watch

    monkeypatch.setattr(nautilus_watch, "_trade_root", lambda: tmp)
    return TestClient(api_server.app, client=("127.0.0.1", 50000))


def test_router_is_mounted_on_the_app(client: TestClient) -> None:
    """Regression test for the router-never-mounted bug found while auditing this module
    (see module docstring) — `/autonomous-agents/*` must be reachable, not 404."""
    response = client.get("/autonomous-agents/stack-health")

    assert response.status_code != 404, (
        "GET /autonomous-agents/stack-health returned 404 — autonomous_router is not mounted "
        "on the app (the exact bug this test regresses against). Check api_server.py includes "
        "`from src.api.autonomous_routes import autonomous_router` + "
        "`app.include_router(autonomous_router)`."
    )
    assert response.status_code == 200


def test_list_agents_empty_on_fresh_hub_dir(client: TestClient) -> None:
    response = client.get("/autonomous-agents")

    assert response.status_code == 200
    body = response.json()
    assert body["agents"] == []
    # The endpoint also folds in a stack_health snapshot — not this test's concern (covered by
    # the dedicated /stack-health endpoint test below), just asserting it's present/well-formed.
    assert "stack_health" in body


def test_clear_all_agents_succeeds_via_loopback_auth(client: TestClient) -> None:
    """No Authorization header is sent — must succeed because the TestClient's
    ("127.0.0.1", 50000) address satisfies `require_local_or_auth`'s loopback bypass."""
    response = client.post("/autonomous-agents/clear-all")

    assert response.status_code == 200


def test_delete_unknown_agent_is_a_client_error(client: TestClient) -> None:
    response = client.delete("/autonomous-agents/does-not-exist")

    assert 400 <= response.status_code < 500, (
        f"expected a 4xx client error for an unknown agent id, got {response.status_code}: "
        f"{response.text}"
    )


def test_pnl_history_for_unknown_agent_is_a_client_error(client: TestClient) -> None:
    response = client.get("/autonomous-agents/does-not-exist/pnl-history")

    assert 400 <= response.status_code < 500


def _save_test_agent(agent_id: str) -> None:
    from trade_integrations.autonomous_agents.store import save_agent

    save_agent(
        {
            "id": agent_id,
            "type": "autonomous_agent.instance",
            "name": "test agent",
            "status": "running",
            "vibe_session_id": "sess-1",
            "symbols": ["NIFTY"],
            "execution_market": "IN",
            "execution_backend": "paper",
            "schedules": {},
        }
    )


def test_exit_evaluation_post_for_unknown_agent_is_a_client_error(client: TestClient) -> None:
    response = client.post("/autonomous-agents/does-not-exist/exit-evaluations", json={"decision_id": "dl_1"})

    assert response.status_code == 404


def test_exit_evaluation_get_for_unknown_agent_is_a_client_error(client: TestClient) -> None:
    response = client.get("/autonomous-agents/does-not-exist/exit-evaluations")

    assert response.status_code == 404


def test_exit_evaluation_post_for_unknown_decision_is_a_client_error(client: TestClient) -> None:
    _save_test_agent("agent-exit-eval-nodecision")
    response = client.post("/autonomous-agents/agent-exit-eval-nodecision/exit-evaluations", json={"decision_id": "dl_x"})

    assert response.status_code == 404


def test_exit_evaluation_post_grades_on_the_decision_ledger_and_get_lists_it(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No Authorization header sent — loopback bypass, same as
    `test_clear_all_agents_succeeds_via_loopback_auth` above. The EXIT is graded by the one
    decision-evaluation path (D306); the grading inputs are stubbed at its own seams."""
    from trade_integrations.autonomous_agents import decision_context_ledger as ctx
    from trade_integrations.autonomous_agents import decision_evaluation as grading
    from trade_integrations.autonomous_agents.decision_context_ledger import record_decision_context
    from trade_integrations.autonomous_agents.decision_ledger import decision_ledger_path
    from trade_integrations.dataflows.news_hub_bridge import replay_gate
    from trade_integrations.observability.store import append_jsonl

    agent_id = "agent-exit-eval"
    _save_test_agent(agent_id)
    decided_at = "2026-09-01T06:00:00+00:00"
    append_jsonl(
        decision_ledger_path(),
        {
            "kind": "decision", "decision_id": "dl_1", "ts": decided_at, "agent_id": agent_id,
            "symbol": "NIFTY", "decision": "EXIT", "rationale": "target hit", "outcome": {"status": "pending"},
        },
    )
    record_decision_context(
        decision_id="dl_1", agent_id=agent_id, spot_at_decision=24000.0, captured_at=decided_at,
        market_feedback_absent_reason="not_gathered:test",
        candidate_set=[{"candidate_rank": 0, "strategy_name": "long_call", "expiry_date": "2026-09-25", "legs": []}],
    )
    monkeypatch.setattr(ctx, "capture_spot_at_decision", lambda *a, **k: (25000.0, None, "test"))
    monkeypatch.setattr(grading, "_track_actual", lambda **k: (500.0, "outcome_ledger"))
    monkeypatch.setattr(grading, "_track_ledger_recommendation", lambda **k: None)
    monkeypatch.setattr(grading, "evaluate_oracle", lambda **k: (None, None))
    monkeypatch.setattr(
        replay_gate, "current_headlines",
        lambda **kw: [{"title": "rate cut", "actual_impact": {"nifty_points": 30.0}}],
    )
    monkeypatch.setattr(
        "trade_integrations.dataflows.model_adapters.generate_json_text",
        lambda prompt, **kw: '{"label": "supported", "confidence": 0.8, "reason": "matches"}',
    )
    from datetime import datetime, timezone

    monkeypatch.setattr(grading, "current_utc", lambda **kw: datetime(2026, 9, 11, tzinfo=timezone.utc))

    response = client.post(f"/autonomous-agents/{agent_id}/exit-evaluations", json={"decision_id": "dl_1"})

    assert response.status_code == 200, response.text
    rows = response.json()["evaluations"]
    assert [r["horizon"] for r in rows] == ["T+1d", "T+3d"]
    assert rows[0]["news_alignment"] == "consistent"
    assert rows[0]["news_semantic_match"] == "supported"

    list_response = client.get(f"/autonomous-agents/{agent_id}/exit-evaluations")
    assert list_response.status_code == 200
    evaluations = list_response.json()["evaluations"]
    assert len(evaluations) == 2
    assert evaluations[0]["decision_id"] == "dl_1"
    assert evaluations[0]["real_headlines_sample"] == ["rate cut"]


def test_drafts_get_is_explicitly_not_allowed(client: TestClient) -> None:
    """GET /drafts is deliberately blocked (405) — only POST creates a draft. Regression for
    the route's own explicit `raise HTTPException(405, ...)` contract."""
    response = client.get("/autonomous-agents/drafts")

    assert response.status_code == 405


def test_resume_reschedules_a_failed_bootstrap(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regression test for
    `.claude/backlog/items/2026-08-29-failed-bootstrap-not-retried-on-resume.md`:
    resuming an agent left with `bootstrap_status=="failed"` (e.g. a user-paused agent
    whose bootstrap was force-failed by `_fail_stuck_bootstrap`, or a plain bootstrap.py
    timeout/exception) must explicitly re-schedule bootstrap — `resume_autonomous_agent`
    only flips `status` back to `"running"` and nothing else revisits a terminal
    `bootstrap_status`.
    """
    from trade_integrations.autonomous_agents.store import save_agent
    import src.scheduled_research.autonomous_bootstrap as autonomous_bootstrap

    from src.api.state import _get_session_service
    agent_id = "agent-failed-bootstrap"
    save_agent(
        {
            "id": agent_id,
            "type": "autonomous_agent.instance",
            "name": "test agent",
            "status": "paused",
            "pause_reason": "user",
            "bootstrap_status": "failed",
            "bootstrap_error": "bootstrap timed out after 300s",
            "vibe_session_id": _get_session_service().create_session().session_id,
            "symbols": ["RELIANCE"],
            "execution_market": "IN",
            "execution_backend": "paper",
            "schedules": {},
        }
    )

    calls: list[str] = []
    monkeypatch.setattr(
        autonomous_bootstrap,
        "schedule_agent_bootstrap",
        lambda aid: calls.append(aid) or True,
    )

    response = client.post(f"/autonomous-agents/{agent_id}/resume")

    assert response.status_code == 200, response.text
    assert calls == [agent_id], (
        "resuming an agent with bootstrap_status=='failed' did not call "
        "schedule_agent_bootstrap — the bootstrap will never retry"
    )


def test_resume_preserves_pause_when_the_conversation_is_missing(client, monkeypatch):
    from types import SimpleNamespace

    from trade_integrations.autonomous_agents.store import get_agent, save_agent
    from src.api import autonomous_routes

    agent_id = "agent-missing-conversation"
    save_agent({
        "id": agent_id,
        "type": "autonomous_agent.instance",
        "name": "test agent",
        "status": "paused",
        "pause_reason": "restart",
        "bootstrap_status": "failed",
        "vibe_session_id": "missing-session",
        "symbols": ["RELIANCE"],
    })
    monkeypatch.setattr(autonomous_routes, "_session_service", lambda: SimpleNamespace(get_session=lambda _: None))

    response = client.post(f"/autonomous-agents/{agent_id}/resume")

    assert response.status_code == 409
    assert "Restore the conversation" in response.json()["detail"]
    assert get_agent(agent_id)["status"] == "paused"


def test_recover_missing_paper_conversation_preserves_pause_and_is_idempotent(client, monkeypatch):
    from types import SimpleNamespace

    from src.api import autonomous_routes
    from trade_integrations.autonomous_agents.store import get_agent, save_agent

    agent_id = "agent-recover-conversation"
    save_agent({
        "id": agent_id,
        "name": "Paper RELIANCE",
        "status": "paused",
        "pause_reason": "restart",
        "vibe_session_id": "missing",
        "proposal_id": "original",
        "symbols": ["RELIANCE"],
        "execution_market": "IN",
        "mandate_config": {"agent_mode": "trade", "allowed_instruments": ["equity"]},
        "constraints": {"mode": "paper"},
    })
    sessions = {}

    def create_session(*, title, config):
        assert title == "autonomous:Paper RELIANCE"
        assert config["autonomous_agent_id"] == agent_id
        assert config["symbols"] == ["RELIANCE"]
        assert "proposal original" in config["system_note"]
        assert "recovered" not in sessions
        sessions["recovered"] = SimpleNamespace(session_id="recovered")
        return sessions["recovered"]

    monkeypatch.setattr(autonomous_routes, "_session_service", lambda: SimpleNamespace(
        get_session=sessions.get,
        create_session=create_session,
    ))

    route = f"/autonomous-agents/{agent_id}/recover-conversation"
    first = client.post(route)
    assert first.status_code == 200, first.text
    assert first.json()["created"] is True
    second = client.post(route)
    assert second.status_code == 200
    assert second.json()["created"] is False
    stored = get_agent(agent_id)
    assert stored["vibe_session_id"] == "recovered"
    assert stored["conversation_recovery"]["previous_session_id"] == "missing"
    assert stored["status"] == "paused" and stored["pause_reason"] == "restart"


def test_resume_onto_a_stopped_executor_says_nothing_will_dispatch(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """2026-09-06-boot-pause-under-reload: after a restart, resuming the agent alone gave
    `status: running` with all jobs registered and zero ticks, and nothing said so."""
    import src.api.scheduled_routes as scheduled_routes
    import src.scheduled_research.autonomous_agent_jobs as agent_jobs
    from trade_integrations.autonomous_agents.store import save_agent

    from src.api.state import _get_session_service
    agent_id = "agent-resume-stopped-executor"
    paused_agent = {
        "id": agent_id,
        "type": "autonomous_agent.instance",
        "name": "test agent",
        "status": "paused",
        "pause_reason": "user",
        "bootstrap_status": "done",
        "vibe_session_id": _get_session_service().create_session().session_id,
        "symbols": ["RELIANCE"],
        "execution_market": "IN",
        "execution_backend": "paper",
        "schedules": {},
    }
    save_agent(dict(paused_agent))
    monkeypatch.setattr(agent_jobs, "register_agent_jobs", lambda agent: None)

    class _StoppedExecutor:
        is_running = False

    monkeypatch.setattr(scheduled_routes, "_get_scheduled_research_executor", lambda: _StoppedExecutor())
    monkeypatch.setattr(scheduled_routes, "_scheduled_research_scheduler_enabled", lambda: True)

    body = client.post(f"/autonomous-agents/{agent_id}/resume").json()

    assert body["scheduler"] == {"enabled": True, "running": False}
    assert "/scheduled-runs/scheduler/resume" in body["warning"]

    class _RunningExecutor:
        is_running = True

    monkeypatch.setattr(scheduled_routes, "_get_scheduled_research_executor", lambda: _RunningExecutor())
    save_agent(dict(paused_agent))

    body = client.post(f"/autonomous-agents/{agent_id}/resume").json()

    assert body["scheduler"] == {"enabled": True, "running": True}
    assert "warning" not in body


def test_commit_already_in_progress_is_409_not_a_client_error(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """2026-09-07-commit-route-times-out: a retry of a slow commit that is still running
    server-side used to get a bare 400, which reads like "your commit failed"."""
    import src.api.autonomous_routes as autonomous_routes
    import trade_integrations.autonomous_agents.proposals as proposals
    from trade_integrations.autonomous_agents.store import CommitInProgressError

    monkeypatch.setattr(autonomous_routes, "_session_service", lambda: object())

    def _in_progress(**kwargs):
        raise CommitInProgressError("commit already in progress")

    monkeypatch.setattr(proposals, "commit_autonomous_agent", _in_progress)

    response = client.post(
        "/autonomous-agents/commit",
        json={"proposal_id": "aap_slow", "consent_ack": True},
    )

    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    assert detail["status"] == "in_progress"
    assert detail["proposal_id"] == "aap_slow"
    # frontend formatApiDetail renders an object detail only through `message`; without it the
    # proposal card toasted "Request failed" for this case.
    assert "earlier request" in detail["message"]

    def _invalid(**kwargs):
        raise ValueError("proposal expired")

    monkeypatch.setattr(proposals, "commit_autonomous_agent", _invalid)

    response = client.post(
        "/autonomous-agents/commit",
        json={"proposal_id": "aap_slow", "consent_ack": True},
    )

    assert response.status_code == 400
    assert response.json()["detail"] == "proposal expired"


def test_commit_records_the_replay_pass_armed_at_confirmation(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """2027-01-01-fresh-agent-expected-replay-pass: a fresh backtest's confirmation records the armed
    pass, so a stop or pass change before bootstrap refuses it; plain paper creation records none."""
    import src.api.autonomous_routes as autonomous_routes
    import trade_integrations.autonomous_agents.proposals as proposals
    import trade_integrations.openalgo.broker_session as broker_session
    import trade_integrations.stock_simulator.integration as sim_integration
    import trade_integrations.stock_simulator.run_identity as run_identity

    monkeypatch.setattr(autonomous_routes, "_session_service", lambda: object())
    monkeypatch.setattr(broker_session, "simulator_is_broker", lambda: True)
    monkeypatch.setattr(run_identity, "run_id_from_status", lambda status: "sim-pass-7")
    seen: list[object] = []

    def _commit(**kwargs):
        seen.append(kwargs.get("expected_replay_run_id"))
        raise ValueError("stop here")

    monkeypatch.setattr(proposals, "commit_autonomous_agent", _commit)
    body = {"proposal_id": "aap_x", "consent_ack": True}

    monkeypatch.setattr(sim_integration, "simulator_status", lambda: {"mode": "replay", "reason": "explicit"})
    client.post("/autonomous-agents/commit", json=body)
    monkeypatch.setattr(sim_integration, "simulator_status", lambda: {"mode": "live", "reason": "market_open"})
    client.post("/autonomous-agents/commit", json=body)

    assert seen == ["sim-pass-7", None]


def test_every_mutating_route_requires_local_or_auth() -> None:
    """Mechanical regression test for
    `.claude/backlog/items/2026-09-07-approve-plan-route-no-auth.md` (and the earlier
    `.claude/backlog/archive/items/2026-08-29-resume-agent-missing-auth-guard.md`, which this
    generalizes): every mutating route (POST/PUT/PATCH/DELETE) on `autonomous_router` must
    depend on `require_local_or_auth`. A one-route-at-a-time hand fix has already let this same
    bug through twice (`resume_agent`, then `approve_plan_route`/`reject_plan_route`) — this
    test is the actual deliverable, so the *next* mutating route added to this router fails CI
    if it silently omits the dependency.
    """
    from src.api.autonomous_routes import autonomous_router
    from src.api.security import require_local_or_auth

    mutating_methods = {"POST", "PUT", "PATCH", "DELETE"}
    missing: list[str] = []

    for route in autonomous_router.routes:
        methods = getattr(route, "methods", None) or set()
        if not (methods & mutating_methods):
            continue
        dependant = getattr(route, "dependant", None)
        dependencies = getattr(dependant, "dependencies", []) if dependant else []
        has_guard = any(
            getattr(dep, "call", None) is require_local_or_auth for dep in dependencies
        )
        if not has_guard:
            missing.append(f"{sorted(methods)} {route.path}")

    assert not missing, (
        "mutating route(s) on autonomous_router missing Depends(require_local_or_auth): "
        f"{missing}"
    )


# --- simulation completion prompt (Step G of the replay-epoch item) ---------------------
#
# A completed replay pass stops the agent terminally and the UI asks the human whether to run
# the next simulation, with a choice of *same configuration* or *new configuration*. Declining
# keeps every record. See `docs/add/autonomous_agents.md` § "Simulation runs".


def _save_stopped_simulation(agent_id: str) -> None:
    from trade_integrations.autonomous_agents.store import save_agent

    save_agent(
        {
            "id": agent_id,
            "type": "autonomous_agent.instance",
            "name": "sim agent",
            "status": "stopped",
            "stop_reason": "simulation_complete",
            "pause_reason": None,
            "symbols": ["NIFTY"],
            "mandate": "Paper trade NIFTY autonomously.",
            "execution_market": "IN",
            "constraints": {"mode": "paper", "budget_inr": 20000.0},
            "simulation_run_id": "sim_abcabcabcabc_e1",
            "simulation_completed_run_id": "sim_abcabcabcabc_e1",
            "simulation_next_run_id": "sim_abcabcabcabc_e2",
        }
    )


def test_simulation_state_reports_a_pending_prompt(client: TestClient) -> None:
    _save_stopped_simulation("aa_route_sim1")

    body = client.get("/autonomous-agents/aa_route_sim1/simulation").json()

    assert body["simulation_complete"] is True
    assert body["prompt_pending"] is True
    assert body["resumable"] is False
    assert body["choices"] == ["same_configuration", "new_configuration", "decline"]
    assert body["config"]["symbols"] == ["NIFTY"]


def test_simulation_state_404s_for_an_unknown_agent(client: TestClient) -> None:
    assert client.get("/autonomous-agents/aa_missing/simulation").status_code == 404


def test_next_simulation_rejects_an_agent_whose_pass_has_not_completed(client: TestClient) -> None:
    """A restart-paused agent must never be offered the next-simulation prompt."""
    from trade_integrations.autonomous_agents.store import save_agent

    save_agent(
        {
            "id": "aa_route_sim2",
            "type": "autonomous_agent.instance",
            "name": "paused agent",
            "status": "paused",
            "pause_reason": "restart",
            "symbols": ["NIFTY"],
            "constraints": {"mode": "paper"},
        }
    )

    response = client.post("/autonomous-agents/aa_route_sim2/next-simulation", json={"configuration": "decline"})

    assert response.status_code == 409
    assert response.json()["detail"]["error"] == "simulation_not_complete"


def test_declining_keeps_the_agent_and_its_data(client: TestClient) -> None:
    from trade_integrations.autonomous_agents.store import get_agent

    _save_stopped_simulation("aa_route_sim3")

    body = client.post(
        "/autonomous-agents/aa_route_sim3/next-simulation", json={"configuration": "decline"}
    ).json()

    assert body["action"] == "declined"
    assert body["data_retained"] is True
    agent = get_agent("aa_route_sim3")
    assert agent is not None and agent["status"] == "stopped"
    assert client.get("/autonomous-agents/aa_route_sim3/simulation").json()["prompt_pending"] is False


def test_new_configuration_returns_a_prefill_and_creates_nothing(client: TestClient) -> None:
    from trade_integrations.autonomous_agents.store import list_agents

    _save_stopped_simulation("aa_route_sim4")
    before = len(list_agents())

    body = client.post(
        "/autonomous-agents/aa_route_sim4/next-simulation", json={"configuration": "new_configuration"}
    ).json()

    assert body["action"] == "prefill"
    assert body["config"]["mandate"].startswith("Paper trade NIFTY")
    assert len(list_agents()) == before


def test_same_configuration_requires_consent(client: TestClient) -> None:
    _save_stopped_simulation("aa_route_sim5")

    response = client.post(
        "/autonomous-agents/aa_route_sim5/next-simulation",
        json={"configuration": "same_configuration", "consent_ack": False},
    )

    assert response.status_code == 400
    assert "consent_ack" in str(response.json()["detail"])


def test_same_configuration_requires_a_new_armed_pass(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from src.api import autonomous_routes
    from trade_integrations.autonomous_agents.store import get_agent, list_agents
    from trade_integrations.stock_simulator import integration

    _save_stopped_simulation("aa_route_sim_off")
    before = len(list_agents())
    monkeypatch.setattr(autonomous_routes, "_session_service", object)
    monkeypatch.setattr(
        integration, "simulator_status",
        lambda: {"mode": "off", "reason": "market_closed", "clock": {"session_open": False}},
    )

    response = client.post(
        "/autonomous-agents/aa_route_sim_off/next-simulation",
        json={"configuration": "same_configuration", "consent_ack": True},
    )

    assert response.status_code == 409
    assert "Arm a new replay" in response.json()["detail"]
    assert len(list_agents()) == before
    assert not get_agent("aa_route_sim_off").get("simulation_prompt_answered_at")


def test_repeated_continuation_for_the_same_pass_creates_one_agent(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """2027-01-01-next-simulation-request-idempotence: a retry reports the existing continuation."""
    from src.api import autonomous_routes
    from src.scheduled_research import autonomous_agent_jobs, autonomous_bootstrap
    from trade_integrations.autonomous_agents import proposals
    from trade_integrations.openalgo import broker_session
    from trade_integrations.stock_simulator import integration, run_identity

    _save_stopped_simulation("aa_route_sim_idem")
    monkeypatch.setattr(autonomous_routes, "_session_service", object)
    monkeypatch.setattr(integration, "simulator_status", lambda: {"mode": "replay", "reason": "explicit"})
    monkeypatch.setattr(run_identity, "run_id_from_status", lambda status: RUN_ID[0])
    monkeypatch.setattr(broker_session, "simulator_is_broker", lambda: True)
    monkeypatch.setattr(autonomous_agent_jobs, "register_agent_jobs", lambda agent: None)
    monkeypatch.setattr(autonomous_bootstrap, "schedule_agent_bootstrap", lambda agent_id: None)
    commits: list[str] = []
    monkeypatch.setattr(
        proposals, "propose_autonomous_agent", lambda **kw: {"status": "ready", "proposal_id": f"p{len(commits)}"}
    )

    def fake_commit(**kw):
        commits.append(kw["proposal_id"])
        from trade_integrations.autonomous_agents.store import save_agent

        agent = {"id": f"aa_cont_{len(commits)}", "type": "autonomous_agent.instance", "status": "active"}
        return {"agent": save_agent(agent)}

    monkeypatch.setattr(proposals, "commit_autonomous_agent", fake_commit)
    url = "/autonomous-agents/aa_route_sim_idem/next-simulation"
    payload = {"configuration": "same_configuration", "consent_ack": True}

    RUN_ID[0] = "sim_abcabcabcabc_e2"
    first = client.post(url, json=payload).json()
    retry = client.post(url, json=payload).json()
    assert first["action"] == "started"
    assert retry["action"] == "already_started"
    assert retry["agent"]["id"] == first["agent"]["id"]
    assert len(commits) == 1

    RUN_ID[0] = "sim_abcabcabcabc_e3"
    later = client.post(url, json=payload).json()
    assert later["action"] == "started"
    assert later["agent"]["id"] != first["agent"]["id"]
    assert len(commits) == 2


RUN_ID = ["sim_abcabcabcabc_e2"]


def test_unknown_configuration_choice_is_rejected(client: TestClient) -> None:
    _save_stopped_simulation("aa_route_sim6")

    response = client.post(
        "/autonomous-agents/aa_route_sim6/next-simulation", json={"configuration": "resume"}
    )

    assert response.status_code == 400


def test_approve_plan_passes_watch_warnings_to_the_caller(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from trade_integrations.autonomous_agents import plan_approval, runtime_status

    monkeypatch.setattr(runtime_status, "enrich_agent", lambda agent: agent)
    monkeypatch.setattr(
        plan_approval, "approve_agent_plan",
        lambda *a, **k: {"status": "ok", "agent": {}, "watch_activation_warnings": ["no watch"]},
    )
    response = client.post("/autonomous-agents/a1/approve-plan", json={})
    assert response.json()["watch_activation_warnings"] == ["no watch"]


@pytest.mark.parametrize(
    ("method", "path", "target"),
    [
        ("post", "/autonomous-agents/aa_x/resume", "resume_autonomous_agent"),
        ("post", "/autonomous-agents/aa_x/stop", "stop_autonomous_agent"),
        ("delete", "/autonomous-agents/aa_x", "delete_autonomous_agent"),
    ],
)
def test_unavailable_halt_store_is_a_503_naming_why(client, monkeypatch, method, path, target) -> None:
    from nautilus_openalgo_bridge.risk_state import HaltStateUnavailable
    from trade_integrations.autonomous_agents import proposals

    def _down(*_a, **_k):
        raise HaltStateUnavailable("trading-halt state read failed; the shared halt state is unknown")

    monkeypatch.setattr(proposals, target, _down)
    response = getattr(client, method)(path)

    assert response.status_code == 503
    assert "halt state is unknown" in response.json()["detail"]


def test_resume_lifts_only_the_halt_the_screen_showed(client, monkeypatch):
    """A stale "paused" card must not lift a loss halt set since it loaded."""
    from trade_integrations.autonomous_agents import proposals

    monkeypatch.setattr("nautilus_openalgo_bridge.risk_state.halt_reason", lambda agent_id=None: "daily loss")
    resumed: list[str] = []

    def _resume(agent_id):
        resumed.append(agent_id)
        return {"status": "ok"}

    monkeypatch.setattr(proposals, "_resume_autonomous_agent", _resume)
    for seen in (None, "an older halt"):
        with pytest.raises(proposals.HaltNotSeen):
            proposals.resume_autonomous_agent("aa_x", seen_halt=seen)
    assert resumed == []

    response = client.post("/autonomous-agents/aa_x/resume")
    assert response.status_code == 409
    assert response.json()["detail"]["halt_reason"] == "daily loss"
    assert resumed == []
