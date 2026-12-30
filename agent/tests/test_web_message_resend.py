"""A web chat message sent again with its client id starts one turn (Trade D923)."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from fastapi.testclient import TestClient

import api_server
from src.config.accessor import reset_env_config
from src.session.models import SessionBusyError
from tests.test_session_queued_input import _Harness, _response


def _harness(tmp_path, monkeypatch) -> _Harness:
    return _Harness(tmp_path, monkeypatch, lambda llm, messages, on_text: _response(content="done"))


def _send(harness: _Harness, *ids: str | None, content: str = "buy 1 lot") -> list[dict]:
    async def scenario() -> list[dict]:
        replies = []
        for client_id in ids:
            replies.append(await harness.service.send_message(
                harness.sid, content, queue_if_busy=True, client_message_id=client_id))
            await harness.wait_idle()
        return replies

    return asyncio.run(scenario())


def test_a_resend_gets_the_first_reply_and_no_second_turn(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)
    first, again = _send(harness, "m1", "m1")
    assert again == {**first, "replayed": True}
    assert [content for _, content in harness.users()] == ["buy 1 lot"]


def test_the_same_words_with_a_new_id_or_none_run(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)
    _send(harness, "m1", "m2", None, None)
    assert len(harness.users()) == 4


def test_two_copies_in_flight_start_one_turn(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)

    async def scenario() -> list[dict]:
        replies = await asyncio.gather(*[
            harness.service.send_message(harness.sid, "buy 1 lot", queue_if_busy=True, client_message_id="m1")
            for _ in range(2)])
        await harness.wait_idle()
        return replies

    first, second = asyncio.run(scenario())
    assert second["attempt_id"] == first["attempt_id"] and second["replayed"]
    assert len(harness.users()) == 1


def test_a_resend_after_restart_is_recognised(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)
    (first,) = _send(harness, "m1")
    harness.restart()
    (again,) = _send(harness, "m1")
    assert again["attempt_id"] == first["attempt_id"] and again["replayed"]
    assert len(harness.users()) == 1


def test_a_refused_send_releases_its_id(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)

    async def scenario() -> None:
        harness.service._reserve_session(harness.sid)
        with pytest.raises(SessionBusyError):
            await harness.service.send_message(harness.sid, "buy 1 lot", client_message_id="m1")
        harness.service._release_session(harness.sid)
        assert "replayed" not in await harness.service.send_message(
            harness.sid, "buy 1 lot", client_message_id="m1")
        await harness.wait_idle()

    asyncio.run(scenario())
    assert len(harness.users()) == 1


def test_an_unknown_outcome_is_refused_once_and_never_repeated(tmp_path, monkeypatch) -> None:
    harness = _harness(tmp_path, monkeypatch)

    def fail(*args: Any, **kwargs: Any) -> None:
        raise OSError("disk full")

    async def scenario() -> None:
        with monkeypatch.context() as patch:
            patch.setattr(harness.service, "_start_turn", fail)
            with pytest.raises(OSError):
                await harness.service.send_message(harness.sid, "buy 1 lot", client_message_id="m1")
        with pytest.raises(SessionBusyError, match="may already have been received"):
            await harness.service.send_message(harness.sid, "buy 1 lot", client_message_id="m1")

    asyncio.run(scenario())


def test_the_route_passes_the_client_id_on(monkeypatch) -> None:
    captured: dict[str, Any] = {}

    class Service:
        policy = None

        async def send_message(self, session_id: str, content: str, **kwargs: Any) -> dict[str, str]:
            captured.update(kwargs)
            return {"message_id": "a", "attempt_id": "b"}

    monkeypatch.setattr(api_server, "_get_session_service", lambda: Service())
    monkeypatch.setattr(api_server, "_shell_tools_enabled_for_request", lambda *a, **k: False)
    monkeypatch.delenv("API_AUTH_KEY", raising=False)
    reset_env_config()
    client = TestClient(api_server.app, client=("127.0.0.1", 5000))
    response = client.post("/sessions/abcdef012345/messages",
                           json={"content": "hi", "client_message_id": "m1"}, headers={"Host": "localhost"})
    assert response.status_code == 200, response.text
    assert captured["client_message_id"] == "m1"
