"""Fork-only: only providers served by a Trade model adapter are usable (src/providers/provider_gate.py)."""

from __future__ import annotations

import os
import sys

import pytest

from cli.onboard import PROVIDERS as ONBOARD_PROVIDERS
from src.config.accessor import get_env_config, reset_env_config
from src.product.tool_policy import ToolPolicy
from src.providers import llm, provider_gate, settings
from src.providers.chat import ChatLLM

def _policy() -> ToolPolicy:
    return ToolPolicy.from_config(get_env_config())


_REFUSED = ["gemini", "openai", "anthropic", "openrouter", "openai-codex", "copilot", "ollama", "", None]


@pytest.fixture(autouse=True)
def _gate_on(monkeypatch, _upstream_providers_callable):
    monkeypatch.setattr(provider_gate, "ENFORCE", True)
    monkeypatch.setattr(settings, "_dotenv_loaded", True)
    for key, value in {
        "LANGCHAIN_PROVIDER": "minimax",
        "LANGCHAIN_MODEL_NAME": "MiniMax-M3",
        "MINIMAX_API_KEY": "mm-test",
        "NVIDIA_API_KEY": "nvapi-test",
    }.items():
        monkeypatch.setenv(key, value)
    reset_env_config()
    yield
    reset_env_config()


@pytest.mark.parametrize("provider", [p for p in _REFUSED if p])
def test_build_llm_refuses_unserved_provider(provider):
    with pytest.raises(provider_gate.ProviderRefused, match="minimax.*nvidia"):
        llm.build_llm(policy=_policy(), snapshot=settings.resolve_config(environment={**os.environ, "LANGCHAIN_PROVIDER": provider}))


@pytest.mark.parametrize("configured", ["gemini", ""])
def test_build_llm_refuses_configured_env_provider(monkeypatch, configured):
    monkeypatch.setenv("LANGCHAIN_PROVIDER", configured)
    reset_env_config()
    with pytest.raises(provider_gate.ProviderRefused):
        llm.build_llm(policy=_policy())


def test_unset_provider_defaults_to_minimax(monkeypatch):
    monkeypatch.delenv("LANGCHAIN_PROVIDER")
    reset_env_config()
    assert get_env_config().llm.langchain_provider == "minimax"


def test_minimax_builds():
    assert llm.build_llm(policy=_policy()).model_name == "MiniMax-M3"


def test_nvidia_overflow_fallback_builds():
    fallback = ChatLLM(policy=_policy()).build_fallback()
    assert fallback is not None
    assert fallback.runtime_snapshot.provider == "nvidia"


def test_missing_trade_integrations_fails_loud(monkeypatch):
    monkeypatch.setitem(sys.modules, "trade_integrations.dataflows.model_adapters.registry", None)
    with pytest.raises(RuntimeError, match="not importable"):
        llm.build_llm(policy=_policy())


def test_lists_offer_only_served_providers_primary_first():
    offered = provider_gate.offered_providers(ONBOARD_PROVIDERS, lambda item: item.key)
    assert [p.key for p in offered] == ["minimax", "nvidia"]

    from cli.commands import common as legacy

    choices = provider_gate.offered_providers(legacy._PROVIDER_CHOICES, lambda item: item["provider"])
    assert [item["provider"] for item in choices] == ["minimax", "nvidia"]


def test_preflight_reports_refused_provider(monkeypatch):
    from src.preflight import _check_llm_provider

    monkeypatch.setenv("LANGCHAIN_PROVIDER", "openrouter")
    reset_env_config()
    result = _check_llm_provider(ping=False)
    assert result.status == "error"
    assert "not allowed" in result.message


def test_settings_show_primary_when_a_refused_provider_is_saved():
    import api_server  # noqa: F401 -- settings_routes late-binds its helpers through it
    from src.api.settings_routes import _build_llm_settings_response

    response = _build_llm_settings_response({"LANGCHAIN_PROVIDER": "gemini", "LANGCHAIN_MODEL_NAME": "gemini-x"})
    assert (response.provider, response.model_name) == ("minimax", "MiniMax-M3")
    assert [p.name for p in response.providers] == ["minimax", "nvidia"]


def test_settings_update_refuses_unserved_provider():
    from fastapi.testclient import TestClient

    import api_server

    client = TestClient(api_server.app, client=("127.0.0.1", 50000))
    response = client.put("/settings/llm", json={"provider": "openai", "model_name": "gpt-x"})
    assert response.status_code == 400
    assert "not allowed" in response.json()["detail"]


def test_ocr_refuses_unserved_provider(monkeypatch):
    from src.tools.ocr.llm_vision_ocr import _resolve_provider_config

    monkeypatch.setenv("LANGCHAIN_PROVIDER", "openai")
    reset_env_config()
    with pytest.raises(provider_gate.ProviderRefused):
        _resolve_provider_config()


def test_vision_ocr_never_sends_a_minimax_call_to_the_openai_url(monkeypatch) -> None:
    from src.config.accessor import reset_env_config
    from src.tools.ocr.llm_vision_ocr import _resolve_provider_config

    monkeypatch.setattr(provider_gate, "ENFORCE", True)
    monkeypatch.setenv("LANGCHAIN_PROVIDER", "minimax")
    monkeypatch.setenv("MINIMAX_API_KEY", "")
    monkeypatch.delenv("MINIMAX_BASE_URL", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "other-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://elsewhere.example/v1")
    reset_env_config()

    config = _resolve_provider_config()
    assert config["base_url"] == "https://api.minimax.io/v1"
    assert config["api_key"] == ""


@pytest.mark.parametrize("provider", ["claude-cli", "openai", "deepseek"])
def test_a_session_cannot_select_a_refused_provider(provider):
    """The per-session model override is refused when saved, not only when a turn builds the client."""
    from src.providers.selection import ModelSelectionError, validate_model_selection

    with pytest.raises(ModelSelectionError, match="minimax.*nvidia"):
        validate_model_selection({"provider": provider, "model": "some-model"})


def test_a_session_can_select_the_served_provider():
    from src.providers.selection import validate_model_selection

    assert validate_model_selection({"provider": "minimax", "model": "MiniMax-M3"})[0].provider == "minimax"
