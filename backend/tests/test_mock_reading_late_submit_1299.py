"""Mục 1299 (D-1708): a learner's own late Reading hand-in still gets 410.

Migration 538 lets the server collect a mock paper past its resume window, so the
database no longer refuses that write. The learner route has to refuse it alone.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

import test_reading_reimport_gap as gap
from explanation_rows_fake import paper_without_explanations  # noqa: F401
from routers import reading_student as rs
from services import active_player_lifecycle


@pytest.mark.parametrize("expires_while_grading", [False, True])
def test_late_mock_hand_in_is_refused_and_leaves_the_paper_untouched(monkeypatch, expires_while_grading):
    now = datetime.now(timezone.utc)
    stored = {
        "id": "a1", "test_id": "t1", "user_id": "u1", "sitting_id": "s1", "attempt_purpose": "mock_delivery",
        "status": "in_progress", "answers": [], "started_at": gap._iso(now - timedelta(hours=25)),
        "resume_expires_at": gap._iso(now - timedelta(hours=1)),
    }
    db = gap._FakeDB({
        "reading_test_attempts": [stored],
        "reading_passages": [{"id": "p1", "test_id": "t1", "passage_order": 1, "library": "l3_test"}],
        "reading_questions": [gap._q_row("p1", 1)],
        "reading_attempt_answers": [{"attempt_id": "a1", "q_num": 1, "user_answer": "TRUE"}],
    })
    gap._wire_submit(monkeypatch, db, stored, {"id": "t1", "test_id": "T", "time_limit_minutes": 60,
                                             "module": "academic"})
    monkeypatch.setattr(rs, "require_resume_active", active_player_lifecycle.require_resume_active)
    # First read sees the window still open when it closes during grading.
    reads = iter([{**stored, "resume_expires_at": gap._iso(now + timedelta(hours=1))}]
                 if expires_while_grading else [])
    monkeypatch.setattr(rs, "_fetch_attempt_owned", lambda *_a: next(reads, dict(stored)))

    with pytest.raises(HTTPException) as caught:
        rs._submit_reading_test_attempt_sync("a1", rs._SubmitRequest(), {"id": "u1"}, None)

    assert caught.value.status_code == 410
    assert db.rows["reading_test_attempts"] == [stored]
    assert db.rows["reading_attempt_answers"] == [{"attempt_id": "a1", "q_num": 1, "user_answer": "TRUE"}]
    # Grading only runs in the second case, so the two gates are each exercised.
    assert (("reading_test_attempts", "update") in db.ops) is expires_while_grading
