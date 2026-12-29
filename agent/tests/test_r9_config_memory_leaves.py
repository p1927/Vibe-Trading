"""R9 P3 leaves (config/memory): an unreadable env file is loud."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.config.bootstrap import _parse_env_file


def test_unreadable_env_file_raises_not_empty_layer(tmp_path: Path) -> None:
    env = tmp_path / ".env"
    env.write_bytes(b"\xff\xfe not utf-8 \x80")
    with pytest.raises(ValueError):  # UnicodeDecodeError; an OSError (EACCES) propagates the same way
        _parse_env_file(env)
    ok = tmp_path / "ok.env"
    ok.write_text("A=1\n# c\nB='2'\n", encoding="utf-8")
    assert _parse_env_file(ok) == {"A": "1", "B": "2"}
