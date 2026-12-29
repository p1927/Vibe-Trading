"""Open findings of 2026-10-14-vibe-tools-r2-completion: rupee figures, split date/time."""

from __future__ import annotations

import pandas as pd
import pytest

pytestmark = pytest.mark.unit


def test_report_audit_reads_rupee_crore_and_lakh_figures():
    from src.tools.report_audit_tool import extract_data_points

    points = extract_data_points("Revenue: ₹1,23,456 crore\nNet profit: -Rs. 45 lakh\n")
    assert [(p["reported_value"], p["unit"]) for p in points] == [(123456.0, "crore"), (-45.0, "lakh")]


def test_generic_journal_keeps_rupee_values_and_joins_date_with_time():
    from src.tools.trade_journal_parsers import parse_generic

    [record] = parse_generic(pd.DataFrame([{
        "date": "2026-03-02", "time": "09:35:00", "symbol": "RELIANCE.NS", "side": "buy",
        "qty": "10", "price": "₹1,234.50", "fee": "INR 20",
    }]))
    assert (record.datetime, record.price, record.fee) == ("2026-03-02 09:35:00", 1234.5, 20.0)
