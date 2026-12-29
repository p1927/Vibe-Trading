"""The saved quant review answers only for the horizon it was built at."""

from __future__ import annotations

import api_server  # noqa: F401  (registers the trade routers)
from src.api import trade_index_prediction_analysis_routes as analysis


def test_quant_review_of_another_horizon_is_built_and_not_saved(monkeypatch):
    from trade_integrations.bridge import quant_review
    from trade_integrations.context import hub

    saved = {"horizon_days": 14}
    built = []
    monkeypatch.setattr(hub, "is_quant_review_cache_fresh", lambda _t: True)
    monkeypatch.setattr(hub, "load_quant_review_json", lambda _t: saved)
    monkeypatch.setattr(quant_review, "run_quant_review",
                        lambda _t, *, horizon_days, save: built.append((horizon_days, save)) or {"horizon_days": horizon_days})

    assert analysis.get_index_quant_review(ticker="NIFTY", horizon_days=14).review == saved and not built
    assert analysis.get_index_quant_review(ticker="NIFTY", horizon_days=5).review == {"horizon_days": 5}
    assert built == [(5, False)]
