"""Journal cells are never zero-filled, NSE/BSE rows are Indian (not US), and SEC XML is parsed with defusedxml."""

import pandas as pd
import pytest

from src.tools import institutional_holdings_tool
from src.tools.trade_journal_parsers import _money_cell, _to_float, parse_generic, records_to_dataframe
from src.tools.trade_journal_tool import _apply_filter, _compute_profile


def test_unparseable_numeric_cell_is_loud_but_placeholders_are_blank():
    assert _to_float("--") == 0.0
    assert _to_float("₹1,250.5") == 1250.5
    with pytest.raises(ValueError, match="Unparseable"):
        _money_cell("12O0")


@pytest.mark.parametrize(
    "symbol,exchange,expected_symbol,expected_market",
    [
        ("RELIANCE", "NSE", "RELIANCE.NS", "india"),
        ("500325", "BSE", "500325.BO", "india"),
        ("NIFTY26JANFUT", "NFO", "NIFTY26JANFUT", "india"),
        ("INFY.NS", "", "INFY.NS", "india"),
        ("AAPL", "", "AAPL", "us"),
    ],
)
def test_indian_rows_are_not_classed_us(symbol, exchange, expected_symbol, expected_market):
    frame = pd.DataFrame([{"symbol": symbol, "exchange": exchange, "side": "buy", "quantity": "1", "price": "10"}])

    record = parse_generic(frame)[0]

    assert (record.symbol, record.market) == (expected_symbol, expected_market)


def test_information_table_rejects_entity_expansion():
    bomb = b'<!DOCTYPE t [<!ENTITY a "aaaaaaaaaa">]><informationTable>&a;</informationTable>'
    parse = institutional_holdings_tool.ET.iterparse

    with pytest.raises(Exception, match="EntitiesForbidden|entit"):
        list(parse(__import__("io").BytesIO(bomb)))


def test_opening_losses_are_drawdown_and_an_unknown_filter_is_refused():
    rows = [("2026-01-05", "buy", 100), ("2026-01-06", "sell", 90), ("2026-01-07", "buy", 100), ("2026-01-08", "sell", 95)]
    frame = pd.DataFrame([{"datetime": d, "symbol": "X", "side": side, "quantity": 10, "price": px} for d, side, px in rows])
    df = records_to_dataframe(parse_generic(frame))

    assert _compute_profile(df)["max_drawdown"] == -150.0
    with pytest.raises(ValueError, match="unsupported filter"):
        _apply_filter(df, "sector=it")
