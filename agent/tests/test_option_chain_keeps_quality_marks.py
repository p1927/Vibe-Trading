"""The hub's replay option chain says when it is a model chain or carries old prices."""

from __future__ import annotations

import api_server  # noqa: F401  (registers the routes)
from src.api import trade_hub_market_data_routes as routes
from trade_integrations.dataflows import stock_history_bridge


def test_replay_chain_keeps_synthetic_flags_and_stale_legs(monkeypatch):
    chain = {
        "synthetic": True,
        "quality_flags": ["stale_session_rows"],
        "underlying_ltp": 24000,
        "chain": [{"strike": 24000, "ce_ltp": 100, "pe_ltp": 90, "ce_stale": True}],
    }
    monkeypatch.setattr(stock_history_bridge, "get_replay_option_chain", lambda **kw: (chain, None))
    out = routes.hub_market_data_option_chain(symbol="NIFTY", replay=1)
    assert out.synthetic is True and out.quality_flags == ["stale_session_rows"]
    assert out.strikes[0].ce["stale"] is True and out.strikes[0].pe["stale"] is False
