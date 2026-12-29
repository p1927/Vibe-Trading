"""A fallback provider with no key of its own must not inherit the configured provider's OPENAI_API_KEY."""

from src.providers.chat import fallback_environment
from src.providers.settings import get_llm_credentials


def test_fallback_provider_does_not_borrow_the_generic_openai_key():
    settings = {"LANGCHAIN_PROVIDER": "openai", "OPENAI_API_KEY": "sk-configured-provider"}

    environment = fallback_environment(settings, "deepseek", "deepseek-chat")

    assert get_llm_credentials("deepseek", "deepseek-chat", environment=environment)["api_key"] == ""
