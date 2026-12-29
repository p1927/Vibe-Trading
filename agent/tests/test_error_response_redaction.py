"""The one error-response boundary. Every secret here is a fake sentinel."""

from __future__ import annotations

import json

import pytest
from fastapi import FastAPI, HTTPException, WebSocket
from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

from src.tools.redaction import RedactErrorResponses, SSERedactor

SENTINEL = "FAKESENTINEL0000abcd"
URL = f"https://vendor.invalid/v1?apikey={SENTINEL}"


def _client() -> TestClient:
    app = FastAPI()
    app.add_middleware(RedactErrorResponses)

    @app.get("/raise")
    def raise_():
        raise HTTPException(502, detail=f"vendor failed: {URL}")

    @app.get("/echo")
    def echo():
        raise HTTPException(422, detail=[{"input": {"api_key": SENTINEL}}])

    @app.get("/soft")
    def soft():
        return {"status": "error", "message": f"failed: {URL}"}

    @app.get("/good")
    def good():
        return {"fred_error": URL, "next_url": URL}

    return TestClient(app)


@pytest.mark.parametrize("path", ["/raise", "/echo", "/soft"])
def test_error_responses_are_redacted_and_stay_json(path: str) -> None:
    response = _client().get(path)
    assert SENTINEL not in response.text and response.json()
    assert int(response.headers["content-length"]) == len(response.content)


def test_only_the_error_fields_of_a_good_answer_change() -> None:
    body = _client().get("/good").json()
    assert SENTINEL not in body["fred_error"] and body["next_url"] == URL


def test_the_api_server_installs_the_boundary() -> None:
    import api_server

    assert any(m.cls is RedactErrorResponses for m in api_server.app.user_middleware)


def test_stream_events_and_websocket_frames_are_redacted() -> None:
    app = FastAPI()
    app.add_middleware(RedactErrorResponses)
    ok = json.dumps({"type": "log", "next_url": URL})
    failed = [{"type": "error", "message": URL}, {"status": "ok", "fred_error": URL}]

    @app.get("/sse")
    def sse():
        def events():
            yield f"data: {ok}\n\n"
            yield f"event: positions_error\ndata: {URL}\n\n"
            for item in failed:
                yield f"data: {json.dumps(item)}\n\n"

        return StreamingResponse(events(), media_type="text/event-stream")

    @app.websocket("/ws")
    async def ws(websocket: WebSocket):
        await websocket.accept()
        await websocket.send_text(ok)
        for item in failed:
            await websocket.send_json(item)
        await websocket.close()

    client = TestClient(app)
    events = client.get("/sse").text.split("\n\n")
    assert events[0] == f"data: {ok}"  # data is untouched, byte for byte
    assert len(events) == 5 and not any(SENTINEL in e for e in events[1:])
    with client.websocket_connect("/ws") as socket:
        assert socket.receive_text() == ok
        for _ in failed:
            assert SENTINEL not in socket.receive_text()


@pytest.mark.parametrize("size", [1, 7, 4096])
@pytest.mark.parametrize("nl", ["\n", "\r\n"])
def test_an_event_split_across_chunks_is_still_redacted(size: int, nl: str) -> None:
    raw = f": keepalive{nl}{nl}id: 3{nl}event: error{nl}data: {URL}{nl}{nl}data: tail".encode()
    stream = SSERedactor()
    out = b"".join(stream.feed(raw[i : i + size]) for i in range(0, len(raw), size)) + stream.feed(b"", last=True)
    assert SENTINEL.encode() not in out and b"id: 3" in out and out.endswith(b"data: tail")
