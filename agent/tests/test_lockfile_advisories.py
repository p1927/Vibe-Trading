"""The hash-locked installs must stay free of packages with unfixed advisories."""

import re
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]


# orjson has unfixed heap-overflow and key-confusion advisories; ccxt>=4.5.98 and
# langsmith>=0.16.11 no longer require it, so an older pin of either brings it back.
@pytest.mark.parametrize("lock", ["requirements-lock.txt", "desktop/electron/requirements-windows-lock.txt"])
def test_lock_does_not_install_orjson(lock):
    assert not re.search(r"^orjson==", (_ROOT / lock).read_text(), re.M)
