"""Shared safety checks and output bounds for host shell commands."""

from __future__ import annotations

import io
import re
import subprocess
import threading
import time

_PYTHON_PROCESS = r"python(?:w|\d+(?:\.\d+)*)?(?:\.exe)?\b"
_TASKKILL_PYTHON = re.compile(
    rf"\btaskkill(?:\.exe)?\b"
    rf"[^;&\r\n]*(?:/im\s+{_PYTHON_PROCESS}|get-process\s+"
    rf"(?:-name\s+)?{_PYTHON_PROCESS})",
    re.IGNORECASE,
)
_UNIX_PYTHON_KILL = re.compile(
    # Any name-based kill, not just python: on the shared dev box `pkill -f vibe` / `killall node`
    # takes down other sessions' services. cancel_background stops a tracked task.
    r"(?:^|[|;&]\s*)(?:sudo\s+)?(?:pkill|killall)\b|\bxargs\s+(?:-\S+\s+)*kill\b|\bkill\s+(?:-\S+\s+)*-1\b",
    re.IGNORECASE,
)
_POWERSHELL_PREFIX = re.compile(
    r"^(?:powershell|pwsh)(?:\.exe)?\b",
    re.IGNORECASE,
)
_POWERSHELL_PYTHON_BY_NAME = re.compile(
    rf"\bstop-process\b[^;&\r\n]*-name\s+{_PYTHON_PROCESS}",
    re.IGNORECASE,
)
_POWERSHELL_PYTHON_PIPE = re.compile(
    rf"\bget-process\s+(?:-name\s+)?{_PYTHON_PROCESS}"
    r"[^;&\r\n]*\|\s*stop-process\b",
    re.IGNORECASE,
)
_BROAD_PYTHON_KILL_ERROR = (
    "Broad Python process termination is blocked because it can terminate "
    "Vibe-Trading itself. Use cancel_background with the task_id returned "
    "by background_run."
)


def broad_python_kill_error(command: str) -> str | None:
    """Return an error when a shell command broadly kills Python by name.

    Args:
        command: Shell source submitted to a shell-capable tool.

    Returns:
        An actionable error for unsafe broad termination, otherwise ``None``.
    """
    for segment in re.split(r"[;\r\n]|(?<![<>])&(?![<>])", command):
        normalized = segment.strip().replace('"', " ").replace("'", " ")
        normalized = re.sub(r"\s+", " ", normalized)
        if _TASKKILL_PYTHON.search(normalized):
            return _BROAD_PYTHON_KILL_ERROR
        if _UNIX_PYTHON_KILL.search(normalized):
            return _BROAD_PYTHON_KILL_ERROR
        if _POWERSHELL_PREFIX.search(normalized) and (
            _POWERSHELL_PYTHON_BY_NAME.search(normalized)
            or _POWERSHELL_PYTHON_PIPE.search(normalized)
        ):
            return _BROAD_PYTHON_KILL_ERROR
    return None


def cap_output(process: subprocess.Popen, limit: int) -> subprocess.Popen:
    """Bound what ``process.communicate`` holds: the first ``limit`` chars of each stream.

    The rest is read and dropped as it arrives, so a command printing gigabytes
    cannot exhaust the API process's memory. ``communicate`` keeps its timeout
    contract and may be called again after ``TimeoutExpired``.

    Args:
        process: A text-mode Popen with piped stdout and stderr.
        limit: Characters to keep per stream.

    Returns:
        The same process.
    """
    streams = (getattr(process, "stdout", None), getattr(process, "stderr", None))
    if not all(isinstance(stream, io.TextIOBase) for stream in streams):
        return process  # not real pipes (test stand-ins)
    kept = ["", ""]

    def drain(index: int, stream: io.TextIOBase) -> None:
        with stream:
            while chunk := stream.read(8192):
                kept[index] += chunk[: limit - len(kept[index])]

    readers = [
        threading.Thread(target=drain, args=item, daemon=True)
        for item in enumerate(streams)
    ]
    for reader in readers:
        reader.start()

    def communicate(input: str | None = None, timeout: float | None = None) -> tuple[str, str]:
        deadline = None if timeout is None else time.monotonic() + timeout

        def left() -> float | None:
            return None if deadline is None else max(0.0, deadline - time.monotonic())

        for reader in readers:
            reader.join(left())
            if reader.is_alive():
                raise subprocess.TimeoutExpired(process.args, timeout)
        process.wait(left())
        return kept[0], kept[1]

    process.communicate = communicate
    return process
