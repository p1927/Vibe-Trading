"""A simulation agent recalls only the user's standing notes: the rest was written in live time."""

from __future__ import annotations

import json

import pytest
from trade_integrations.autonomous_agents.intent_capabilities import is_hidden_from_simulation

from src.memory import journal
from src.memory.recall import recall_block, system_section
from src.memory.store import MemoryStore
from src.tools.remember_tool import RememberTool


def _store(tmp_path) -> MemoryStore:
    store = MemoryStore(tmp_path)
    store.save("size rule", "NIFTY: never risk above two percent", "rule")
    store.save("budget view", "NIFTY fell hard after the December budget", "view")
    journal.append(store, "what did NIFTY do in December", status="success")
    return store


def test_live_sessions_recall_everything(tmp_path):
    store = _store(tmp_path)
    block = recall_block(store, "NIFTY", new_session=True)
    assert "December budget" in block and "do in December" in block and "budget view" in system_section(store)


def test_a_simulation_agent_recalls_only_standing_notes(tmp_path):
    store = _store(tmp_path)
    index = store.index_path.read_text(encoding="utf-8")
    store.rules_only = True

    block = recall_block(store, "NIFTY", new_session=True)
    recalled = json.loads(RememberTool(memory=store).execute(action="recall", query="NIFTY December"))

    assert "two percent" in block and "December" not in block
    assert "December" not in system_section(store) and "December" not in json.dumps(recalled)
    assert store.index_path.read_text(encoding="utf-8") == index  # the shared index is left as it was
    assert json.loads(RememberTool(memory=store).execute(action="review"))["status"] == "error"


def test_a_simulation_agent_cannot_write_or_delete_real_memory(tmp_path):
    store = _store(tmp_path)
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file() and ".git" not in p.parts}
    store.rules_only = True
    tool = RememberTool(memory=store)

    saved = json.loads(tool.execute(action="save", name="replay lesson", content="sell the gap", type="rule"))
    forgot = json.loads(tool.execute(action="forget", name="size rule"))
    journal.append(store, "what should I do at 10:00 on the replayed day", status="success")

    assert saved["status"] == "refused" and forgot["status"] == "refused"
    assert {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file() and ".git" not in p.parts} == before


@pytest.mark.parametrize("name", ["save_skill", "patch_skill", "delete_skill", "skill_file"])
def test_a_simulation_agent_has_no_skill_writing_tool(name):
    assert is_hidden_from_simulation(name)


def test_the_refusal_does_not_tell_the_agent_it_is_in_a_replay(tmp_path):
    store = _store(tmp_path)
    store.rules_only = True
    reply = json.loads(RememberTool(memory=store).execute(action="save", name="n", content="c", type="rule"))
    assert not any(word in reply["error"].lower() for word in ("replay", "simulat"))
