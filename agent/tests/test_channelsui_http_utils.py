"""Tests for src.channelsui.http_utils."""

from __future__ import annotations

import pytest

from src.channelsui.http_utils import (
    normalize_config_path,
    parse_request_path,
    query_first,
)


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("", "/"),
        ("foo", "/foo"),
        ("/foo", "/foo"),
        ("/foo/", "/foo"),
        ("//foo//bar//", "/foo/bar"),
        ("/", "/"),
        ("  /foo  ", "/foo"),
    ],
)
def test_normalize_config_path(raw, expected):
    assert normalize_config_path(raw) == expected


def test_parse_request_path_splits_route_and_query():
    route, query = parse_request_path("/ws/agent?token=abc&mode=live")
    assert route == "/ws/agent"
    assert query == {"token": ["abc"], "mode": ["live"]}


def test_parse_request_path_defaults_to_root():
    route, query = parse_request_path("")
    assert route == "/"
    assert query == {}


def test_query_first_returns_first_value():
    assert query_first({"token": ["a", "b"]}, "token") == "a"


def test_query_first_returns_none_for_missing_key():
    assert query_first({}, "token") is None
