"""HTTP routes for viewing, curating and version-browsing memory notes (throwaway memory dir)."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.api import memory_routes
from src.api.security import require_local_or_auth
from src.memory import store as memory_store
from src.memory.store import MemoryStore
from src.memory.versioning import ensure_repo


@pytest.fixture
def memory_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setattr(memory_store, "MEMORY_BASE", tmp_path)
    for key, value in {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.test",
                       "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.test"}.items():
        monkeypatch.setenv(key, value)
    MemoryStore(tmp_path).save("seed", "seed body", "fact", agent_id="aa_1")
    ensure_repo(tmp_path)
    return tmp_path


@pytest.fixture
def client(memory_dir: Path) -> TestClient:
    app = FastAPI()
    app.include_router(memory_routes.memory_router)
    app.dependency_overrides[require_local_or_auth] = lambda: None
    return TestClient(app)


def test_list_filters_and_detail(client: TestClient, memory_dir: Path) -> None:
    MemoryStore(memory_dir).save("plain", "no agent", "rule")
    names = lambda query: [e["title"] for e in client.get(f"/memory/entries{query}").json()["entries"]]
    assert sorted(names("")) == ["plain", "seed"]
    assert names("?agent_id=aa_1") == ["seed"]
    assert names("?unscoped_only=true") == ["plain"]
    assert names("?memory_type=rule") == ["plain"]
    assert client.get("/memory/entries/fact_seed").json()["body"].strip() == "seed body"
    assert client.get("/memory/entries/nope").status_code == 404


def test_edit_history_diff_and_archive(client: TestClient, memory_dir: Path) -> None:
    edited = client.patch("/memory/entries/fact_seed", json={"body": "corrected body"}).json()
    assert edited["source"] == "user" and edited["agent_id"] == "aa_1"
    commits = client.get("/memory/entries/fact_seed/history").json()["commits"]
    assert len(commits) == 2
    diff = client.get(
        "/memory/entries/fact_seed/diff", params={"from": commits[1]["sha"], "to": commits[0]["sha"]}
    ).json()["diff"]
    assert "+corrected body" in diff
    assert client.delete("/memory/entries/fact_seed").status_code == 200
    assert (memory_dir / "archive" / "fact_seed.md").exists()
    # A second note of the same name never replaces the archived one.
    MemoryStore(memory_dir).save("seed", "newer", "fact")
    assert client.delete("/memory/entries/fact_seed").status_code == 200
    assert "corrected body" in (memory_dir / "archive" / "fact_seed.md").read_text()
    log = subprocess.run(["git", "log", "--oneline"], cwd=memory_dir, capture_output=True, text=True).stdout
    assert "archive: seed" in log
    assert client.post("/memory/cache/invalidate").json() == {"status": "ok", "reindexed": 0}
