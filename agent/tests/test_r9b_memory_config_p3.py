"""R9b P3 leaves: unreadable .env fails loud, no duplicate schema field."""
import inspect
import os

import pytest

from src.config import env_schema
from src.config.bootstrap import _parse_env_file


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores file modes")
def test_unreadable_env_layer_raises(tmp_path):
    p = tmp_path / ".env"
    p.write_text("A=1")
    p.chmod(0)
    try:
        with pytest.raises(OSError):
            _parse_env_file(p)
    finally:
        p.chmod(0o600)


def test_http_proxy_field_declared_once():
    assert inspect.getsource(env_schema).count("vibe_trading_disable_http_proxy:") == 1
