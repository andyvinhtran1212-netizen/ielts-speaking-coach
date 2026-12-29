"""Mục 827 PR 1 (CLASS-GIVE-OFFLOOP-1): 10 route đọc của admin_class_assignments không chặn vòng sự kiện."""

from __future__ import annotations

import pytest

from offloop_harness import FakeDB, run_route
from routers import admin_class_assignments as mod

CID = "c1"
CRS = "crs1"
AID = "a1"
SID = "s1"
BID = "b1"
SET_ID = "set1"
TID = "t1"


def _db(**extra):
    tables = {
        "cohorts": [{"id": CID, "course_id": CRS, "status": "active", "name": "Lớp 1"}],
        "class_assignments": [{
            "id": AID, "cohort_id": CID, "title": "Bài 1", "skill": "speaking",
            "status": "published", "content_id": BID, "content_config": {},
            "created_at": "2026-12-01T00:00:00+00:00", "due_at": None,
        }],
        "class_assignment_items": [{
            "id": "it1", "assignment_id": AID, "student_id": SID,
            "submitted_at": None, "score": None, "state": "assigned",
            "artifact_kind": None, "artifact_id": None, "passed_at": None, "mastery": None,
        }],
        "students": [{
            "id": SID, "full_name": "Học viên A", "student_code": "HV01",
            "user_id": "u1", "cohort_id": CID,
        }],
        "quiz_banks": [{
            "id": BID, "code": "BK1", "title": "Bộ 1", "lesson_no": 1,
            "skill_area": "course", "course_id": CRS, "is_published": True,
            "words_count": 1, "meta": {},
        }],
        "quiz_questions": [{
            "id": "qq1", "bank_id": BID, "qid": "q1", "order": 1,
            "type": "mcq", "prompt": "Chọn đáp án", "options": ["A", "B"],
            "answer": "A", "counts_toward_mastery": True, "segments": {},
        }],
        "speaking_lesson_sets": [{
            "id": SET_ID, "course_id": CRS, "lesson_no": 1, "part": 1,
            "title": "Bộ nói 1", "description": None, "is_active": True,
        }],
        "speaking_lesson_set_questions": [{
            "id": "sq1", "set_id": SET_ID, "order_num": 1, "part": 1,
            "question_text": "Hello?", "question_type": "open", "is_active": True,
            "audio_url": "https://x.test/a.mp3", "audio_path": "a.mp3",
        }],
        "topics": [{
            "id": TID, "title": "Home", "part": 1, "category": "daily", "is_active": True,
        }],
        "topic_questions": [{
            "id": "tq1", "topic_id": TID, "part": 1, "order_num": 1,
            "question_text": "Where do you live?", "question_type": "open",
            "is_active": True, "audio_url": None, "audio_path": None,
        }],
        "course_writing_submissions": [],
        "class_action_logs": [{
            "id": "log1", "cohort_id": CID, "action": "due_changed",
            "assignment_id": AID, "assignment_title": "Bài 1",
            "student_id": SID, "student_name": "Học viên A",
            "created_at": "2026-12-01T00:00:00+00:00", "details": {},
        }],
    }
    tables.update(extra)
    return FakeDB(tables)


@pytest.mark.parametrize("name, call, expected_table", [
    ("list_assignments", lambda: mod.list_assignments(CID, authorization="x"), "class_assignments"),
    ("list_course_banks", lambda: mod.list_course_banks(CID, authorization="x"), "quiz_banks"),
    ("preview_course_bank", lambda: mod.preview_course_bank(CID, BID, authorization="x"), "quiz_questions"),
    ("list_speaking_lesson_sets", lambda: mod.list_speaking_lesson_sets(CID, authorization="x"), "speaking_lesson_sets"),
    ("list_lesson_set_questions", lambda: mod.list_lesson_set_questions(CID, SET_ID, authorization="x"), "speaking_lesson_set_questions"),
    ("list_speaking_topics", lambda: mod.list_speaking_topics(CID, part=1, authorization="x"), "topics"),
    ("list_topic_questions", lambda: mod.list_topic_questions(CID, TID, part=1, authorization="x"), "topic_questions"),
    ("student_work", lambda: mod.student_work(CID, SID, authorization="x"), "class_assignment_items"),
    ("student_course_writing", lambda: mod.student_course_writing(CID, AID, SID, authorization="x"), "course_writing_submissions"),
    ("class_action_log", lambda: mod.class_action_log(CID, authorization="x"), "class_action_logs"),
])
def test_read_routes_run_off_event_loop(monkeypatch, name, call, expected_table):
    db = _db()
    if name == "preview_course_bank":
        db.rpcs["quiz_course_bank_assignment_revision"] = [{"quiz_course_bank_assignment_revision": "rev-1"}]
    if name == "list_assignments":
        monkeypatch.setattr(mod, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "reconcile_test_attempts", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "reconcile_course_items", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "progress_for_assignments", lambda *_a, **_k: {AID: {}})
        monkeypatch.setattr(mod.blackeye, "exclude_assignments", lambda _sb, q, **_k: q)
    elif name == "student_work":
        monkeypatch.setattr(mod, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "reconcile_test_attempts", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "reconcile_course_items", lambda *_a, **_k: None)
        monkeypatch.setattr(mod, "student_is_active_in_cohort", lambda *_a, **_k: True)
    elif name == "class_action_log":
        monkeypatch.setattr(mod, "read_class_actions", lambda *_a, **_k: {
            "actions": db.table("class_action_logs").execute().data,
            "has_more": False, "next_before": None,
        })

    out, calls = run_route(monkeypatch, mod, db, call, auth="require_admin")
    assert isinstance(out, dict)
    assert any(tbl == expected_table for _op, tbl in calls), (name, calls)
