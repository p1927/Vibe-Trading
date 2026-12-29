"""Open findings of 2026-10-14-vibe-tools-r2-completion: run-card metrics, rupee figures, split date/time."""

from __future__ import annotations

import json

import pandas as pd
import pytest

pytestmark = pytest.mark.unit


def test_link_backtest_reads_metrics_from_the_run_card_not_the_model(tmp_path, monkeypatch):
    from src.tools import hypothesis_tool

    monkeypatch.setattr(hypothesis_tool, "safe_run_dir", lambda p: __import__("pathlib").Path(p))
    (tmp_path / "run_card.json").write_text(json.dumps({"metrics": {"sharpe": 0.4}}))
    seen: dict = {}

    class _Registry:
        def link_backtest(self, hypothesis_id, **kwargs):
            seen.update(kwargs)
            return type("H", (), {"to_dict": lambda self: {}})()

    monkeypatch.setattr(hypothesis_tool, "HypothesisRegistry", _Registry)
    tool = hypothesis_tool.LinkBacktestTool()
    out = json.loads(tool.execute(hypothesis_id="h", backtest_run_dir=str(tmp_path), metrics={"sharpe": 9.9}))

    assert out["status"] == "ok" and seen["metrics"] == {"sharpe": 0.4}
    assert "metrics" not in tool.parameters["properties"]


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
