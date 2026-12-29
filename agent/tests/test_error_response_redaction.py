"""The one error-response boundary. Every secret here is a fake sentinel."""

from __future__ import annotations

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from src.tools.redaction import RedactErrorResponses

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
