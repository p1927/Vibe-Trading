"""A load, mutate, save on one stored file holds the store's lock (`src.core.file_lock`), so concurrent callers do not erase
each other's change (Trade backlog 2026-10-23-vibetrading-fork-atomic-write-copies, finding 4)."""
from __future__ import annotations

import threading
from pathlib import Path

from src.trading.connections import ConnectionStore


def _run(n: int, fn) -> list[BaseException]:
    errors: list[BaseException] = []
    gate = threading.Barrier(n)

    def target(i: int) -> None:
        try:
            gate.wait()
            fn(i)
        except BaseException as exc:  # noqa: BLE001 - the test reports any failure
            errors.append(exc)

    threads = [threading.Thread(target=target, args=(i,)) for i in range(n)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    return errors


def test_concurrent_connection_creates_all_land(tmp_path: Path) -> None:
    class Vault:
        def delete(self, *_a):
            return None

    from src.trading.connections import is_portfolio_connection_profile
    from src.trading.profiles import list_profiles

    profile = next(p.id for p in list_profiles() if is_portfolio_connection_profile(p))
    path = tmp_path / "connections.json"

    def work(i: int) -> None:
        ConnectionStore(path=path, credential_store=Vault()).create(f"c{i}", profile, f"c{i}")

    assert _run(10, work) == []
    assert len(ConnectionStore(path=path, credential_store=Vault()).list()) == 10
