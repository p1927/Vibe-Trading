"""A fallback provider must not inherit the configured provider's generic OpenAI connection."""

from src.providers.chat import fallback_environment
from src.providers.settings import resolve_config


def test_override_provider_uses_own_default_base_url():
    configured = {
        "LANGCHAIN_PROVIDER": "minimax", "LANGCHAIN_MODEL_NAME": "MiniMax-M3",
        "MINIMAX_API_KEY": "k-minimax", "NVIDIA_API_KEY": "k-nvidia",
        "OPENAI_API_KEY": "k-minimax", "OPENAI_BASE_URL": "https://api.minimax.io/v1",
    }
    model = "nvidia/nemotron-3-ultra-550b-a55b"
    config = resolve_config(model_name=model, environment=fallback_environment(configured, "nvidia", model))
    assert "nvidia.com" in config.base_url
    assert config.api_key == "k-nvidia"
