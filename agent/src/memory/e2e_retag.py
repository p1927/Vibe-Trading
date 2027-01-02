"""E2E-test memory tag and the one-off migration that tags legacy entries.

Autonomous-agent sessions must not auto-recall memories written by an e2e/integration run. The
filter used to guess from substrings of the entry text (``_E2E_MEMORY_MARKERS``), so a real memory
that mentioned "integration test" was hidden and an e2e one worded differently leaked. It is now
a tag: an entry whose ``keywords`` carry :data:`E2E_TAG` is an e2e memory
(``src.trade.session_context.memory_matches_session``).

:func:`retag_legacy_e2e_entries` is the one-off, idempotent migration that adds the tag to
entries the old substring list would have hidden. It defaults to a dry run; applying it to a real
memory home is a separate, explicit step (backlog 2026-10-14-e2e-memory-tag-retag-apply).
"""

from __future__ import annotations

import re
from contextlib import nullcontext
from pathlib import Path

from src.core.atomic_write import atomic_write_text
from src.core.file_lock import file_lock
from src.product.resources.frontmatter import parse_frontmatter

E2E_TAG = "e2e-test"

#: The retired substring list; kept ONLY so the migration can find legacy entries.
LEGACY_E2E_MARKERS = (
    "handoff cycle",
    "cached context",
    "synthetic alert",
    "idempotent reads",
    "verification reads",
    "e2e phase",
    "integration test",
    "commit from cached",
)

_FM_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
_KEYWORDS_LINE_RE = re.compile(r"^keywords:.*$", re.MULTILINE)


def _is_legacy_e2e(meta: dict, body: str, stem: str) -> bool:
    blob = f"{meta.get('name', stem)} {meta.get('description', '')} {body}".lower()
    return any(marker in blob for marker in LEGACY_E2E_MARKERS)


def retag_legacy_e2e_entries(memory_dir: Path, *, apply: bool = False, skip: frozenset[str] = frozenset()) -> list[Path]:
    """Add :data:`E2E_TAG` to every legacy e2e entry under ``memory_dir``.

    Idempotent: an entry that already carries the tag is skipped. Only the ``keywords:``
    frontmatter line changes (the tag goes first so the 5-keyword cap never drops it); the body
    and every other field are left byte-identical.

    Args:
        memory_dir: The memory home to scan (recursive over ``*.md``, ``MEMORY.md`` excluded).
        apply: ``False`` (default) only reports; ``True`` rewrites the files.

    Returns:
        The entries that were (or, on a dry run, would be) retagged.
    """
    changed: list[Path] = []
    # A dry run must not touch the home at all (memory_lock creates a .lock file).
    with (file_lock(memory_dir / "retag") if apply else nullcontext()):
        for path in sorted(memory_dir.rglob("*.md")):
            if path.name == "MEMORY.md":
                continue
            text = path.read_text(encoding="utf-8")
            meta, body = parse_frontmatter(text)
            fm = _FM_RE.match(text)
            if fm is None or not meta:
                continue  # no frontmatter: not a memory entry the loader reads
            keywords = meta.get("keywords", [])
            keywords = keywords if isinstance(keywords, list) else []
            if path.name in skip or E2E_TAG in keywords or not _is_legacy_e2e(meta, body, path.stem):
                continue
            changed.append(path)
            if not apply:
                continue
            line = f"keywords: [{', '.join([E2E_TAG, *keywords])}]"
            head = fm.group(1)
            head = _KEYWORDS_LINE_RE.sub(lambda _m: line, head, count=1) if "keywords:" in head else f"{head}\n{line}"
            atomic_write_text(path, text[: fm.start(1)] + head + text[fm.end(1):])
    return changed


def _matched_markers(path: Path) -> list[str]:
    meta, body = parse_frontmatter(path.read_text(encoding="utf-8"))
    blob = f"{meta.get('name', path.stem)} {meta.get('description', '')} {body}".lower()
    return [m for m in LEGACY_E2E_MARKERS if m in blob]


def main(argv: list[str] | None = None) -> int:
    """Review (default) or --apply the retag on every real memory home.

    Homes default to ~/.vibe-trading*/memory. The review prints each candidate with the marker
    that matched; pass a real memory that merely mentions "integration test" to --skip (entry
    file name) before --apply.
    """
    import argparse

    ap = argparse.ArgumentParser(description=main.__doc__)
    ap.add_argument("--home", action="append", type=Path, help="memory dir (repeatable)")
    ap.add_argument("--apply", action="store_true", help="rewrite the keywords line")
    ap.add_argument("--skip", action="append", default=[], help="entry file name to leave untagged")
    args = ap.parse_args(argv)
    homes = args.home or sorted(Path.home().glob(".vibe-trading*/memory"))
    if not homes:
        print("no memory homes found (pass --home)")
        return 0
    skip = frozenset(args.skip)
    for home in homes:
        found = retag_legacy_e2e_entries(home, skip=skip)
        print(f"{home}: {len(found)} candidate(s)")
        for path in found:
            print(f"  {path.relative_to(home)}  <- {', '.join(_matched_markers(path))}")
        if args.apply and found:
            retag_legacy_e2e_entries(home, apply=True, skip=skip)
            print(f"  applied to {len(found)} entries")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
