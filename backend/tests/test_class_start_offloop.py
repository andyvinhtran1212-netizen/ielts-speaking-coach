"""Mở bài lớp giao không đọc DB trên vòng sự kiện; cổng lớp vẫn đứng trước lệnh ghi."""

from __future__ import annotations

import threading

import pytest
from fastapi import HTTPException

from routers import class_student
from offloop_harness import FakeDB, recorder, run_route


@pytest.mark.parametrize("in_class", [True, False])
def test_open_class_assignment(monkeypatch, in_class):
    db = FakeDB({
        "class_assignment_items": [{"id": "item-1", "assignment_id": "a1", "state": "assigned"}],
        "class_assignments": [{"id": "a1", "skill": "reading", "cohort_id": "c1", "status": "published",
                               "content_id": "r1", "content_config": {}}],
        "reading_tests": [{"test_id": "R-01", "status": "published", "is_public": True}],
    })
    seen = []
    monkeypatch.setattr(class_student, "_student_for_user", recorder(seen, {"id": "s1", "cohort_id": "c1"}))
    monkeypatch.setattr(class_student, "student_is_active_in_cohort", recorder(seen, in_class))
    monkeypatch.setattr(class_student, "cohort_accepts_work", lambda *_a: True)
    monkeypatch.setattr(class_student, "is_assignment_open", lambda _a: True)
    monkeypatch.setattr(class_student, "is_accepting_submissions", lambda _a: True)
    monkeypatch.setattr(class_student, "_paper_is_public", lambda _r: True)

    async def allow(_r):
        return None
    monkeypatch.setattr(class_student, "ablock_new_work_unless_resuming", allow)

    async def call():
        try:
            return await class_student.start_assignment("item-1", "x")
        except HTTPException as exc:
            return exc.status_code
    out, calls = run_route(monkeypatch, class_student, db, call)
    assert len(seen) == 2 and threading.get_ident() not in seen
    if in_class:
        assert out["player_query"] == {"test_id": "R-01", "class_item": "item-1"}
        assert ("update", "class_assignment_items") in calls
    else:
        assert out == 404
        assert ("update", "class_assignment_items") not in calls
