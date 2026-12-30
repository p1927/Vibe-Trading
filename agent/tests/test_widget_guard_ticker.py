"""The fallback ticker is a listed symbol, never just the first word of the message."""

import pytest

from src.trade.widget_guard import _ticker_in


@pytest.mark.parametrize("text,ticker", [
    ("Show me an iron condor on NIFTY", "NIFTY"),
    ("Sell a strangle on hdfcbank this expiry", "HDFCBANK"),
    ("Buy the SUZLON 60 CE", "SUZLON"),
    ("Buy a call with a tight strike", None),
])
def test_ticker_in(text, ticker):
    assert _ticker_in(text) == ticker
