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



def _engine(tmp_path, body: str):
    source = tmp_path / "signal_engine.py"
    source.write_text(
        "import logging\nimport numpy as np\nimport pandas as pd\n"
        f"class SignalEngine:\n    def generate(self, data):\n        {body}\n        return {{}}\n"
    )
    return source


@pytest.mark.parametrize("body", [
    "pd.DataFrame([1]).to_csv('/tmp/x')", "pd.Series([1]).to_json(path_or_buf='x')", "np.array([1]).tofile('x')",
    "np.savetxt('x', [1])", "np.save('x', [1])", "logging.FileHandler('x', 'w')", "pd.DataFrame([1]).to_pickle('x')",
])
def test_a_signal_engine_writes_no_file(tmp_path, body):
    with pytest.raises(ValueError):
        runner._validate_signal_engine_source(_engine(tmp_path, body))


@pytest.mark.parametrize("body", [
    "pd.DataFrame([1]).to_dict()", "pd.DataFrame([1]).to_json()", "pd.Series([1]).to_string(index=False)",
    "pd.Series([1]).to_numpy()",
])
def test_reading_a_frame_as_text_or_values_is_still_allowed(tmp_path, body):
    runner._validate_signal_engine_source(_engine(tmp_path, body))


@pytest.mark.parametrize("body", [
    "from pathlib import Path; Path('x').unlink()", "import pathlib; pathlib.Path('x').replace('y')",
    "data.path.unlink()", "data.path.mkdir()", "import sqlite3; sqlite3.connect('x')",
    "import tempfile; tempfile.mkstemp()", "import zipfile; zipfile.ZipFile('x', 'w')",
    "from logging.handlers import RotatingFileHandler; RotatingFileHandler('x')",
])
def test_a_signal_engine_deletes_renames_and_creates_nothing(tmp_path, body):
    with pytest.raises(ValueError):
        runner._validate_signal_engine_source(_engine(tmp_path, body))


def test_frame_and_string_replace_are_still_allowed(tmp_path):
    body = "pd.Series(['a']).replace('a', 'b'); 'a'.replace('a', 'b'); pd.DataFrame([1]).rename({0: 'x'}); pd.DataFrame([1]).rename(columns={0: 'x'})"
    runner._validate_signal_engine_source(_engine(tmp_path, body))
