"""The shell tools keep a bounded slice of a command's output, not all of it."""

from __future__ import annotations

import json
import shlex
import subprocess
import sys
import tracemalloc

from src.config.accessor import get_env_config
from src.tools import background_tools, bash_tool
from src.product.tool_policy import ToolPolicy

# 64 MiB on each stream: far above the cap, quick to produce.
_FLOOD = "import sys\nfor _ in range(1024):\n sys.stdout.write('o'*65536); sys.stderr.write('e'*65536)"
_COMMAND = f"{shlex.quote(sys.executable)} -c {shlex.quote(_FLOOD)}"


def _peak_bytes(call):
    tracemalloc.start()
    try:
        result = call()
        return result, tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def test_bash_tool_output_is_capped_as_it_arrives() -> None:
    raw, peak = _peak_bytes(lambda: bash_tool.BashTool(sandbox=ToolPolicy.from_config(get_env_config()).sandbox).execute(command=_COMMAND))
    result = json.loads(raw)
    assert result["status"] == "ok"
    assert result["stdout"] == "o" * 50_000 and result["stderr"] == "e" * 50_000
    assert peak < 8 * 1024 * 1024, peak


def test_background_process_output_is_capped_as_it_arrives() -> None:
    def run():
        return background_tools._start_process(_COMMAND).communicate(timeout=60)

    (stdout, stderr), peak = _peak_bytes(run)
    assert len(stdout) == len(stderr) == 50_000
    assert peak < 8 * 1024 * 1024, peak


def test_capped_process_still_times_out_and_returns_partial_output() -> None:
    process = background_tools._start_process("echo early; sleep 30")
    try:
        process.communicate(timeout=0.3)
        raise AssertionError("no timeout")
    except subprocess.TimeoutExpired:
        pass
    stdout, _ = background_tools._terminate_process_tree(process)
    assert stdout == "early\n" and process.poll() is not None
