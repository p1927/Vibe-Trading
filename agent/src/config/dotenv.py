"""Private dotenv I/O shared by CLI and HTTP settings, without HTTP dependencies."""

from __future__ import annotations

from pathlib import Path
from typing import Dict

from src.config.paths import get_runtime_root
from src.core.atomic_write import atomic_write_text


def load_cli_env() -> None:
    """Load dotenv before CLI configuration reads when the provider is available."""
    try:
        from src.providers.settings import _ensure_dotenv

        _ensure_dotenv()
    except Exception:
        # Commands that need no credentials still work without provider extras.
        pass


def _atomic_write_secret(path: Path, content: str, *, allow_in_place: bool = True) -> None:
    """Durably write *content* to *path* with 0600 permissions (it holds provider API keys).

    ``allow_in_place`` falls back to an in-place write when the parent directory is read-only
    (a bind-mounted ``.env``), where no sibling temp file can be created.
    """
    atomic_write_text(path, content, mode=0o600, in_place_fallback=allow_in_place)


def _ensure_agent_env_file(path: Path | None = None) -> Path:
    """Ensure the selected settings dotenv exists with private permissions."""
    env_path = path or (get_runtime_root() / ".env")
    env_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not env_path.exists():
        _atomic_write_secret(env_path, "# Created by Vibe-Trading Web UI settings.\n")
    return env_path


def _strip_env_value(value: str) -> str:
    """Remove basic dotenv quotes and inline comments."""
    value = value.strip()
    if value[:1] in {"'", '"'}:
        q = value[0]
        i = 1
        while i < len(value):
            if value[i] == "\\" and i + 1 < len(value):
                i += 2
                continue
            if value[i] == q:
                return value[1:i].strip()
            i += 1
        return value
    if " #" in value:
        value = value.split(" #", 1)[0].rstrip()
    return value.strip()


def _dotenv_key(raw_key: str) -> str:
    """Return the canonical env key, stripping an optional ``export `` prefix.

    python-dotenv accepts ``export KEY=value``; Settings must too so reads and
    upserts hit the same key users set when sourcing a shell-style dotenv.
    """
    key = raw_key.strip()
    if key.lower().startswith("export "):
        key = key[7:].strip()
    return key


def _read_env_values(path: Path) -> Dict[str, str]:
    """Read active KEY=value entries from a dotenv file."""
    values: Dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = _dotenv_key(key)
        if key:
            values[key] = _strip_env_value(value)
    return values


def _format_env_value(value: str) -> str:
    """Format a dotenv value without allowing multiline injection."""
    if "\n" in value or "\r" in value:
        raise ValueError("Environment values cannot contain newlines")
    value = value.strip()
    if not value:
        return ""
    if any(ch.isspace() for ch in value) or "#" in value:
        return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return value


def _write_env_values(path: Path, updates: Dict[str, str]) -> None:
    """Upsert active dotenv values while preserving comments and ordering."""
    _ensure_agent_env_file(path)
    lines = path.read_text(encoding="utf-8").splitlines()
    # Last active KEY= wins on read; update that line so upserts stick.
    last_active: Dict[str, int] = {}
    for index, raw in enumerate(lines):
        stripped = raw.lstrip()
        if stripped.startswith("#") or "=" not in stripped:
            continue
        key = _dotenv_key(stripped.split("=", 1)[0])
        if key in updates:
            last_active[key] = index
    seen: set[str] = set()
    for key, index in last_active.items():
        stripped = lines[index].lstrip()
        prefix = "export " if stripped.lower().startswith("export ") else ""
        lines[index] = f"{prefix}{key}={_format_env_value(updates[key])}"
        seen.add(key)
    missing = [key for key in updates if key not in seen]
    if missing:
        if lines and lines[-1].strip():
            lines.append("")
        lines.append("# Updated from Web UI")
        for key in missing:
            lines.append(f"{key}={_format_env_value(updates[key])}")
    _atomic_write_secret(path, "\n".join(lines) + "\n")


def render_env(values: dict[str, str]) -> str:
    """Render a new dotenv body using the same escaping rules as settings edits."""
    return "\n".join(f"{key}={_format_env_value(value)}" for key, value in values.items() if value) + "\n"
