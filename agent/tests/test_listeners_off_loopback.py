"""No Vibe listener is reachable without a credential off loopback (backlog 2026-12-30)."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from pydantic import ValidationError

import mcp_server
from src.channels.bus.queue import MessageBus
from src.channels.msteams import MSTeamsConfig
from src.channels.websocket import WebSocketChannel, WebSocketConfig
from src.channelsui.gateway_services import build_gateway_services


class _Conn:
    def respond(self, status, body):
        return status


class _Req:
    def __init__(self, **headers):
        self.headers = {"Host": "127.0.0.1:8765", **headers}


def _channel(**config) -> WebSocketChannel:
    return WebSocketChannel(
        {"token_issue_path": "/token", "path": "/ws", **config}, MessageBus(), gateway=build_gateway_services()
    )


def _issue(channel: WebSocketChannel, **headers) -> bool:
    response = channel._issue_token_response(_Conn(), _Req(**headers))
    return response not in (401, 403)


def test_loopback_token_route_serves_the_local_client() -> None:
    assert _issue(_channel())
    assert _issue(_channel(), Host="localhost:8765", Origin="http://localhost:5173")


@pytest.mark.parametrize("headers", [{"Host": "evil.example"}, {"Origin": "http://evil.example"}])
def test_loopback_token_route_refuses_a_rebound_or_foreign_page(headers) -> None:
    assert not _issue(_channel(), **headers)


def test_static_token_guards_the_token_route() -> None:
    channel = _channel(host="0.0.0.0", token="s3cret")
    assert not _issue(channel)
    assert _issue(channel, Authorization="Bearer s3cret")


def test_no_secret_off_loopback_issues_nothing() -> None:
    assert not _issue(_channel(host="192.168.1.5"), Host="192.168.1.5:8765")


def test_off_loopback_handshake_needs_a_token_even_when_opted_out() -> None:
    channel = _channel(host="0.0.0.0", token_issue_secret="s", websocket_requires_token=False)
    assert channel._authorize_websocket_handshake(_Conn(), {}) == 401
    assert _channel(websocket_requires_token=False)._authorize_websocket_handshake(_Conn(), {}) is None


def test_msteams_refuses_unauthenticated_inbound_off_loopback() -> None:
    with pytest.raises(ValidationError):
        MSTeamsConfig(validate_inbound_auth=False)  # default bind is 0.0.0.0
    MSTeamsConfig(validate_inbound_auth=False, host="127.0.0.1")
    MSTeamsConfig()


def test_mcp_network_transport_needs_allowed_hosts_off_loopback(monkeypatch, capsys) -> None:
    monkeypatch.delenv("VIBE_TRADING_MCP_ALLOWED_HOSTS", raising=False)
    import src.config.bootstrap
    import src.config.migrate
    import src.providers.settings

    # Keep main() off .env files, the tool registry and the network.
    monkeypatch.setattr(src.config.migrate, "migrate_legacy_state", lambda: None)
    monkeypatch.setattr(src.config.bootstrap, "bootstrap_environment", lambda: None)
    monkeypatch.setattr(src.providers.settings, "_ensure_dotenv", lambda: None)
    monkeypatch.setattr(mcp_server, "_get_registry", lambda: None)
    monkeypatch.setattr("uvicorn.run", lambda *a, **k: pytest.fail("server started"))
    monkeypatch.setattr(sys, "argv", ["mcp_server.py", "--transport", "http", "--host", "0.0.0.0"])
    with pytest.raises(SystemExit):
        mcp_server.main()
    assert "VIBE_TRADING_MCP_ALLOWED_HOSTS" in capsys.readouterr().err


def test_vite_config_does_not_open_the_api_proxy_to_the_lan() -> None:
    config = (Path(__file__).resolve().parents[2] / "frontend" / "vite.config.ts").read_text(encoding="utf-8")
    assert "host: true" not in config
