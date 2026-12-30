"""A backtest runs model-written code: it must not reach agent records or the order client."""

import pytest

from backtest import runner


@pytest.mark.parametrize("module", [
    "trade_integrations.autonomous_agents.store", "trade_integrations.execution.openalgo_client",
    "nautilus_openalgo_bridge.execute",
])
def test_a_signal_engine_cannot_import_trade(tmp_path, module):
    package, name = module.rsplit(".", 1)
    source = tmp_path / "signal_engine.py"
    source.write_text(
        f"class SignalEngine:\n    def generate(self, data):\n        from {package} import {name}\n"
        f"        return {name}.anything()\n"
    )
    with pytest.raises(ValueError):
        runner._validate_signal_engine_source(source)

