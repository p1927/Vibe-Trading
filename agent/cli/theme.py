"""Centralised Rich Style table for the Vibe-Trading CLI."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from typing import Final

from rich.console import Console
from rich.style import Style

# Brand palette (single source of truth — mirrored in frontend/src/index.css)

BRAND_ORANGE_LIGHT: Final[str] = "#d97706"
"""Wordmark / primary CTA colour on light terminals (web ``--primary`` light)."""

BRAND_ORANGE_DARK: Final[str] = "#fa9842"
"""Wordmark / primary CTA colour on dark terminals (web ``--primary`` dark)."""


def _is_dark_terminal(console: Console) -> bool:
    """Heuristically decide whether the terminal is rendering on a dark theme."""

    from src.config.accessor import get_env_config

    override = get_env_config().paths.vibe_trading_theme.strip().lower()
    if override in {"dark", "light"}:
        return override == "dark"

    if console.color_system is None:
        # No colour at all — pick dark so dim styles read correctly when forced
        # to ANSI later, but in practice nothing will be coloured.
        return True

    colorfgbg = os.environ.get("COLORFGBG", "")  # noqa: env-gate — terminal capability detection
    if ";" in colorfgbg:
        bg = colorfgbg.split(";")[-1].strip()
        if bg.isdigit():
            return int(bg) in {0, 1, 2, 3, 4, 5, 6, 7, 8}  # low ANSI ⇒ dark

    if os.environ.get("TERM_PROGRAM", "").lower() == "apple_terminal":  # noqa: env-gate — terminal capability detection
        return True

    return True


@dataclass(frozen=True)
class _ThemeStyles:
    """Immutable bundle of Rich :class:`Style` instances used CLI-wide."""

    primary: Style
    """Brand orange. Reserved for wordmark, primary CTA, agent identity."""

    primary_dim: Style
    """Slightly muted brand orange for hover/inactive variants."""

    success: Style
    """Tool completed, backtest passed, env saved (green)."""

    danger: Style
    """Failures, validation errors, destructive prompts (red)."""

    warning: Style
    """Tool running, partial state, non-blocking caution (amber)."""

    info: Style
    """Hints, secondary headings, neutral attention (cyan)."""

    muted: Style
    """Captions, dim metadata, separators (dim grey)."""

    bold: Style
    """Section headers, table column titles."""

    label: Style
    """Inline labels (e.g. ``Model:``) — slightly bolder than ``muted``."""

    accent_bg: Style
    """Reverse-video accent — used for the slash-typeahead highlight."""


_NO_COLOR: Final[bool] = "NO_COLOR" in os.environ


def _build_styles(dark: bool, no_color: bool) -> _ThemeStyles:
    """Construct the style bundle for the current terminal mode."""

    if no_color:
        plain = Style()
        return _ThemeStyles(
            primary=Style(bold=True),
            primary_dim=Style(),
            success=Style(),
            danger=Style(bold=True),
            warning=Style(),
            info=Style(),
            muted=Style(dim=True),
            bold=Style(bold=True),
            label=Style(bold=True),
            accent_bg=Style(reverse=True),
        )

    brand = BRAND_ORANGE_DARK if dark else BRAND_ORANGE_LIGHT
    brand_dim = "#a35a04" if not dark else "#c87a2f"

    return _ThemeStyles(
        primary=Style(color=brand, bold=True),
        primary_dim=Style(color=brand_dim),
        success=Style(color="#16a34a", bold=True),
        danger=Style(color="#dc2626", bold=True),
        warning=Style(color="#d97706"),  # amber for in-flight tools
        info=Style(color="#0891b2"),
        muted=Style(color="#737373", dim=True) if not dark else Style(color="#9ca3af", dim=True),
        bold=Style(bold=True),
        label=Style(color="#525252", bold=True) if not dark else Style(color="#d4d4d8", bold=True),
        accent_bg=Style(color=brand, reverse=True, bold=True),
    )


# Singleton console + style accessors


def _make_console() -> Console:
    """Create the shared Rich console."""

    return Console(
        no_color=_NO_COLOR,
        soft_wrap=False,
        highlight=False,
        emoji=False,  # project rule: no emoji anywhere
        markup=True,
        stderr=False,
        legacy_windows=False if sys.platform == "win32" else None,
    )


_console: Console | None = None
_dark: bool | None = None
_styles: _ThemeStyles | None = None


def _ensure_theme() -> None:
    """Build terminal theme styles on first use (after env bootstrap)."""
    global _dark, _styles
    if _styles is not None:
        return
    console = get_console()
    _dark = _is_dark_terminal(console)
    _styles = _build_styles(_dark, _NO_COLOR or console.color_system is None)


def get_console() -> Console:
    """Return the shared console instance.

    Returns:
        The shared Rich Console used by the CLI.
    """
    global _console
    if _console is None:
        _console = _make_console()
    return _console


def is_dark() -> bool:
    """Report whether the active CLI palette is dark.

    Returns:
        True when dark-mode styles are active.
    """

    return _dark


class _ThemeMeta(type):
    """Metaclass that lazily resolves style attributes on the ``Theme`` class.

    ``Theme.primary`` is a *class*-level attribute access, which Python
    dispatches through the metaclass's ``__getattr__`` -- defining
    ``__getattr__`` directly on ``Theme`` only intercepts misses on
    *instances* of ``Theme`` and never fires for ``Theme.<attr>`` itself.
    """

    def __getattr__(cls, name: str) -> Style | str:
        _ensure_theme()
        assert _styles is not None and _dark is not None
        if name == "brand_hex":
            return BRAND_ORANGE_DARK if _dark else BRAND_ORANGE_LIGHT
        try:
            return getattr(_styles, name)
        except AttributeError as exc:
            raise AttributeError(f"{cls.__name__}.{name}") from exc


class Theme(metaclass=_ThemeMeta):
    """Namespace of Rich :class:`Style` instances used across the CLI.

    Use as attribute access (``Theme.primary``) so that swapping the
    underlying palette only requires editing this module. Each attribute is a
    :class:`rich.style.Style` and can be passed to ``console.print`` directly
    or composed via ``Text("…", style=Theme.primary)``.

    Example:
        >>> from cli.theme import Theme, get_console
        >>> get_console().print("Vibe-Trading", style=Theme.primary)
    """


__all__ = [
    "Theme",
    "get_console",
    "is_dark",
    "BRAND_ORANGE_LIGHT",
    "BRAND_ORANGE_DARK",
]
