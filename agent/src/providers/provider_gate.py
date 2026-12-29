"""Fork-only guard: only LLM providers served by a Trade model adapter are usable.

Sidecar module per docs/FORK_CONVENTIONS.md, so the upstream-shared provider and
settings files carry only one call each. The allow-list is Trade's
``model_adapters.registry.require_generative_provider`` (D394/D419: MiniMax
primary, NVIDIA overflow D422); there is no second list here, and OpenRouter is
refused because no adapter serves it.
"""

from __future__ import annotations

from typing import Any, Callable, Iterable

# False only in this fork's test suite (tests/conftest.py), which keeps upstream's
# multi-vendor tests meaningful. Deliberately not an environment variable.
ENFORCE = True


class ProviderRefused(RuntimeError):
    """No enabled Trade model adapter serves the provider."""


def assert_adapter_served_provider(provider: str | None) -> None:
    """Raise unless an enabled generative adapter serves ``provider``.

    Raises:
        ProviderRefused: The provider (or an unset one) is not on the allow-list.
        RuntimeError: ``trade_integrations`` is not importable, so nothing can be checked.
    """
    if not ENFORCE:
        return
    from src.config.env_schema import trade_integrations_on_path

    trade_integrations_on_path()
    try:
        from trade_integrations.dataflows.model_adapters.registry import require_generative_provider
    except ImportError as exc:
        raise RuntimeError(
            f"cannot check LLM provider {provider!r}: trade_integrations is not importable "
            "(this fork only calls LLMs inside the Trade repo)"
        ) from exc
    try:
        require_generative_provider(provider)
    except ValueError as exc:
        raise ProviderRefused(f"set LANGCHAIN_PROVIDER to an allowed provider. {exc}") from exc


def offered_providers(items: Iterable[Any], name_of: Callable[[Any], str]) -> list[Any]:
    """The entries a settings/onboarding list may show; MiniMax (the primary) first."""
    if not ENFORCE:
        return list(items)
    offered = []
    for item in items:
        try:
            assert_adapter_served_provider(name_of(item))
        except ProviderRefused:
            continue
        offered.append(item)
    return sorted(offered, key=lambda item: name_of(item) != "minimax")
