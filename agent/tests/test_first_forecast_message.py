"""With no research cached, Run analysis fails unless the constituents box is ticked: the empty banner must say so."""

from src.api import trade_routes
from trade_integrations.autonomous_agents import replay_clock


def test_first_run_message_names_the_checkbox(monkeypatch):
    monkeypatch.setattr(replay_clock, "current_replay_as_of", lambda market: None)
    assert "Refresh all 50 constituents" in trade_routes._no_index_research_message("NIFTY")
