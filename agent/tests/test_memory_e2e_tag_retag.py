"""One-off retag of legacy e2e memories (throwaway tmp memory dir only, never a real home)."""

from __future__ import annotations

import shutil
from pathlib import Path

from src.memory.e2e_retag import E2E_TAG, retag_legacy_e2e_entries
from src.memory.store import MemoryStore
from src.trade.session_context import memory_matches_session

_CFG = {"session_kind": "autonomous_agent", "symbols": ["NIFTY"], "execution_market": "IN"}


def _write(memdir: Path, name: str, desc: str, body: str, keywords: str = "[]") -> Path:
    path = memdir / f"project_{name}.md"
    path.write_text(
        f"---\nname: {name}\ndescription: {desc}\ntype: project\nid: abc123\nkeywords: {keywords}\n"
        f"quality_score: 0.5\n---\n\n{body}\n",
        encoding="utf-8",
    )
    return path


def _entry(memdir: Path, name: str):
    # A copy: opening a MemoryStore migrates the flat legacy files into notes/.
    copy = memdir.parent / f"{memdir.name}-read"
    shutil.rmtree(copy, ignore_errors=True)
    shutil.copytree(memdir, copy)
    return next(n for n in MemoryStore(copy).notes() if n.name == name)


def test_retag_dry_run_apply_idempotent_and_filter_follows_the_tag(tmp_path: Path) -> None:
    legacy = _write(tmp_path, "boot", "dev", "Commit from cached context after idempotent reads.", "[a, b]")
    real = _write(tmp_path, "condor", "options", "NIFTY iron condor sizing in low VIX.")
    mention = _write(tmp_path, "note", "x", "Our integration test plan for broker X is dull.")
    plain_index = tmp_path / "MEMORY.md"
    plain_index.write_text("# index\nintegration test\n", encoding="utf-8")
    before = {p: p.read_bytes() for p in (legacy, real, mention, plain_index)}

    # dry run: reports, touches nothing (not even a lock file)
    found = retag_legacy_e2e_entries(tmp_path)
    assert sorted(p.name for p in found) == ["project_boot.md", "project_note.md"]
    assert {p: p.read_bytes() for p in before} == before
    assert not (tmp_path / ".lock").exists()

    # before the retag the filter no longer guesses from words
    assert memory_matches_session(_entry(tmp_path, "boot"), _CFG) is True

    assert retag_legacy_e2e_entries(tmp_path, apply=True) == found
    assert _entry(tmp_path, "boot").keywords == (E2E_TAG, "a", "b")
    assert memory_matches_session(_entry(tmp_path, "boot"), _CFG) is False
    assert memory_matches_session(_entry(tmp_path, "condor"), _CFG) is True
    # an e2e session still sees its own tagged memories
    assert memory_matches_session(_entry(tmp_path, "boot"), {**_CFG, "e2e_integration_test": True}) is True
    # only the keywords line changed; body and the other files are byte-identical
    assert real.read_bytes() == before[real] and plain_index.read_bytes() == before[plain_index]
    assert legacy.read_text().replace(f"keywords: [{E2E_TAG}, a, b]", "keywords: [a, b]") == before[legacy].decode()

    # idempotent: a second apply finds nothing and rewrites nothing
    snapshot = legacy.read_bytes()
    assert retag_legacy_e2e_entries(tmp_path, apply=True) == []
    assert legacy.read_bytes() == snapshot


def test_retag_adds_a_keywords_line_when_missing(tmp_path: Path) -> None:
    path = tmp_path / "project_nokw.md"
    path.write_text("---\nname: nokw\ndescription: d\ntype: project\n---\n\nsynthetic alert replay\n", encoding="utf-8")
    assert retag_legacy_e2e_entries(tmp_path, apply=True) == [path]
    assert _entry(tmp_path, "nokw").keywords == (E2E_TAG,)
    assert path.read_text().endswith("\nsynthetic alert replay\n")


def test_cli_review_then_apply_with_skip(tmp_path: Path, capsys) -> None:
    from src.memory.e2e_retag import main

    a = _write(tmp_path, "boot", "dev", "Commit from cached context.")
    b = _write(tmp_path, "note", "x", "Our integration test plan for broker X.")
    assert main(["--home", str(tmp_path)]) == 0
    out = capsys.readouterr().out
    assert "2 candidate(s)" in out and "project_note.md  <- integration test" in out
    assert "keywords: []" in a.read_text()
    assert main(["--home", str(tmp_path), "--apply", "--skip", "project_note.md"]) == 0
    assert f"keywords: [{E2E_TAG}]" in a.read_text()
    assert "keywords: []" in b.read_text()
