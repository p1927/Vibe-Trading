"""State written now must still load in the previous release, which rejects keys it does not know."""

from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict

from src.live.pending_action import _write_action, new_pending_order
from src.session.models import Attempt, Session
from src.session.search import SessionSearchIndex


def test_unset_new_fields_are_not_written_and_old_writers_rows_become_searchable(tmp_path):
    session = Session(title="t")
    attempt = Attempt(session_id="s", prompt="p")
    assert not {"forked_from_session_id", "forked_from_turn_id"} & set(session.to_dict())
    assert "guard_retry" not in attempt.to_dict()
    assert Session.from_dict(session.to_dict()) == session
    assert asdict(Attempt.from_dict(attempt.to_dict())) == asdict(attempt)

    order = {"symbol": "X", "side": "buy", "quantity": 1, "order_type": "market", "time_in_force": "day"}
    marker = tmp_path / "pending_action.json"
    _write_action(marker, new_pending_order("dhan", order, pre_position_qty=None))
    assert "account_digest" not in json.loads(marker.read_text(encoding="utf-8"))

    db = tmp_path / "search.db"
    SessionSearchIndex(db).index_session("s", "t")
    with sqlite3.connect(db) as conn:  # the older release's insert: no search_content
        conn.create_function("prepare_session_text", 1, str)
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s','user','zebra',1)")
    assert SessionSearchIndex(db).search("zebra")
