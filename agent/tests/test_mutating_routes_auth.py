"""Every mutating route must carry an auth dependency (a key-configured server must not
let an unauthenticated peer apply model weights, create/delete watches, etc.)."""

from __future__ import annotations

from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

import api_server

# Authorises inline (not via Depends): POST /system/shutdown calls _require_shutdown_authorization.
_INLINE_AUTH = {("POST", "/system/shutdown")}
_SAFE = {"GET", "HEAD", "OPTIONS"}


def _routes(routes):
    for r in routes:
        if hasattr(r, "original_router"):
            yield from _routes(r.original_router.routes)
        elif isinstance(r, APIRoute):
            yield r


def _dep_names(dependant, acc):
    for d in dependant.dependencies:
        acc.add(getattr(d.call, "__name__", str(d.call)))
        _dep_names(d, acc)
    return acc


def test_every_mutating_route_has_an_auth_dependency() -> None:
    open_routes = []
    for r in _routes(api_server.app.routes):
        for method in r.methods - _SAFE:
            if (method, r.path) in _INLINE_AUTH:
                continue
            names = _dep_names(r.dependant, set())
            if not any(n.startswith("require") or "auth" in n.lower() for n in names):
                open_routes.append(f"{method} {r.path}")
    assert not open_routes, f"mutating routes without auth: {sorted(open_routes)}"


# Read routes that are open on purpose. A new unauthenticated GET fails the test below; this list only shrinks.
_OPEN_READS = {
    # probes and docs (docs/redoc authorise inline)
    "/live", "/health", "/ready", "/api", "/docs", "/redoc",
    # OpenBB discovery manifest, static metadata only, public by design (src/openbb_bridge/routes.py).
    # Registered only with the `openbb` extra, which CI installs.
    "/agents.json",
}


def test_no_new_unauthenticated_read_route() -> None:
    open_reads = set()
    for r in _routes(api_server.app.routes):
        if "GET" not in r.methods:
            continue
        names = _dep_names(r.dependant, set())
        if not any(n.startswith("require") or "auth" in n.lower() for n in names):
            open_reads.add(r.path)
    assert open_reads <= _OPEN_READS, f"new GET routes without auth: {sorted(open_reads - _OPEN_READS)}"


def test_keyed_server_rejects_unauthenticated_proposal_apply(monkeypatch) -> None:
    monkeypatch.setenv("API_AUTH_KEY", "secret")
    monkeypatch.setenv("API_AUTH_KEY", "secret")
    client = TestClient(api_server.app, client=("127.0.0.1", 50000))
    for method, path in [
        ("post", "/board/weight-proposals/x/apply"),
        ("post", "/board/retrain-proposals/x/apply"),
        ("delete", "/watches/x"),
    ]:
        assert getattr(client, method)(path).status_code == 401, path


_ACCOUNT_READS = [
    "/watches", "/watches/live", "/autonomous-agents", "/autonomous-agents/x", "/board/weight-proposals",
    "/board/positions/x", "/memory/entries", "/memory/entries/x",
]


def test_keyed_server_rejects_unauthenticated_account_reads(monkeypatch) -> None:
    monkeypatch.setenv("API_AUTH_KEY", "secret")
    client = TestClient(api_server.app, client=("127.0.0.1", 50000))
    for path in _ACCOUNT_READS:
        assert client.get(path).status_code == 401, path


def test_keyless_server_serves_account_reads_to_loopback_only(monkeypatch) -> None:
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    remote = TestClient(api_server.app, client=("203.0.113.9", 50000))
    for path in _ACCOUNT_READS:
        assert remote.get(path).status_code == 403, path
