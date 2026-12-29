"""_sync_provider_env runs on any LLM-calling thread; it must not mutate os.environ."""
from __future__ import annotations

import os

from src.providers import settings


def test_sync_provider_env_leaves_the_environment_alone(monkeypatch):
    monkeypatch.setattr(settings, "_dotenv_loaded", True)
    monkeypatch.setenv("LANGCHAIN_PROVIDER", "minimax")
    monkeypatch.setenv("MINIMAX_API_KEY", "k")
    before = dict(os.environ)
    settings._sync_provider_env()
    assert dict(os.environ) == before
