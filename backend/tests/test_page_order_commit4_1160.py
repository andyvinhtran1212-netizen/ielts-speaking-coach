"""Tests for 1160 / D-1518 PR 2 Commit 4: deterministic tie-breakers on read-all loops.

Uses `_TieShuffleDB` (fixed seed 1160) so tied rows are shuffled on every page
query; multi-page datasets (>1,000 rows) prove complete, duplicate-free reads.
"""
from __future__ import annotations

from types import SimpleNamespace

from services import (
    exam_content_service,
    kp_evidence,
    kp_roadmap,
    learner_attention,
    mock_correction_service,
    student_skill_hub,
    student_today,
)
from services.quiz_service import sentence_lab
from tests.test_page_order_stable_1160 import _TieShuffleDB


def test_kp_roadmap_and_kp_evidence_read_all_ordered(monkeypatch):
    kps = [
        {"id": f"kp-{i:04d}", "kp_type": "grammar", "ref_slug": f"s-{i:04d}", "anchor": ""}
        for i in range(1200)
    ]
    prereqs = [
        {"kp_id": f"kp-{(i % 600):04d}", "prereq_kp_id": f"kp-{(i // 600 + 600):04d}"}
        for i in range(1200)
    ]
    db = _TieShuffleDB({"knowledge_points": kps, "kp_prerequisites": prereqs}, seed=1160)
    monkeypatch.setattr(kp_roadmap, "supabase_admin", db)
    kp_evidence.reset_kp_index_cache()

    slug_to_id, id_to_slug = kp_roadmap._article_kp_maps()
    assert len(slug_to_id) == 1200
    assert len(id_to_slug) == 1200

    edges = kp_roadmap._prereq_edges_by_slug(id_to_slug)
    assert sum(len(v) for v in edges.values()) == 1200

    kp_calls = [c for c in db.calls if c[0] == "knowledge_points"]
    prereq_calls = [c for c in db.calls if c[0] == "kp_prerequisites"]
    assert len(kp_calls) == 2 and all(c[1] == [("id", False, False)] for c in kp_calls)
    assert len(prereq_calls) == 2 and all(
        c[1] == [("kp_id", False, False), ("prereq_kp_id", False, False)] for c in prereq_calls
    )

    db.calls.clear()
    idx = kp_evidence._load_kp_index(db=db)
    assert len(idx) == 1200
    assert len(db.calls) == 2
    assert all(c[1] == [("id", False, False)] for c in db.calls)


def test_mock_correction_approve_and_health_ordered(monkeypatch):
    objs = [
        {
            "id": f"obj-{i:04d}",
            "content_version": "v1",
            "skill": "reading",
            "rights_status": "PENDING",
            "editorial_status": "APPROVED",
            "serving_status": "HOLD",
            "binding_status": "BOUND",
            "is_current": True,
        }
        for i in range(2880)
    ]

    class _UpdateableShuffleDB(_TieShuffleDB):
        def table(self, name):
            q = super().table(name)

            def _update(_vals):
                return q

            def _insert(_vals):
                return q

            q.update = _update
            q.insert = _insert
            return q

    db = _UpdateableShuffleDB({"web_explanation_objects": objs, "web_explanation_audit_log": []}, seed=1160)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)

    res = mock_correction_service.approve_content_version(
        "v1", "admin-1", rights_approved=True, editorial_approved=False,
    )
    assert res["updated"] == 2880
    reads = [c for c in db.calls if c[0] == "web_explanation_objects" and c[2] is not None]
    assert len(reads) == 3
    assert all(c[1] == [("id", False, False)] for c in reads)

    db.calls.clear()
    health = mock_correction_service.content_health("v1")
    assert health["object_count"] == 2880
    assert len(db.calls) == 3
    assert all(c[1] == [("id", False, False)] for c in db.calls)


def test_student_skill_hub_attempts_ordered_with_id_tiebreaker(monkeypatch):
    ts = "2026-12-26T10:00:00+00:00"
    sessions = [
        {"id": f"s-{i:04d}", "user_id": "u-1", "status": "completed", "sitting_id": None,
         "part": 1, "mode": "practice", "topic": f"t-{i:04d}", "completed_at": ts}
        for i in range(1050)
    ]
    essays = [
        {"id": f"w-{i:04d}", "student_id": "stu-1", "deleted_at": None, "sitting_id": None,
         "self_practice_committed": True, "task_type": "task2", "created_at": ts}
        for i in range(1050)
    ]
    reading = [
        {"id": f"r-{i:04d}", "user_id": "u-1", "status": "submitted", "sitting_id": None,
         "test_id": "test-1", "submitted_at": ts}
        for i in range(1050)
    ]
    db = _TieShuffleDB({
        "sessions": sessions,
        "writing_essays": essays,
        "reading_test_attempts": reading,
        "reading_tests": [{"id": "test-1", "test_type": "full"}],
    }, seed=1160)
    monkeypatch.setattr(student_skill_hub.today, "_student_ids", lambda _sb, _uid: ["stu-1"])

    sp = student_skill_hub._attempts_for(db, "u-1", "speaking")
    assert len(sp) == 1050 and len({r["key"] for r in sp}) == 1050

    wr = student_skill_hub._attempts_for(db, "u-1", "writing")
    assert len(wr) == 1050 and len({r["key"] for r in wr}) == 1050

    rd = student_skill_hub._attempts_for(db, "u-1", "reading")
    assert len(rd) == 1050

    for table, primary in (("sessions", "completed_at"), ("writing_essays", "created_at"), ("reading_test_attempts", "submitted_at")):
        calls = [c for c in db.calls if c[0] == table]
        assert len(calls) == 2
        assert all(c[1] == [(primary, False, False), ("id", False, False)] for c in calls)


def test_student_today_online_lesson_progress_ordered_by_composite_pk():
    progress = [
        {"user_id": "u-1", "lesson_id": f"l-{i:04d}", "opened_at": "2026-12-26T10:00:00+00:00", "completed_at": None}
        for i in range(1050)
    ]
    lessons = [{"id": "l-1049", "course_id": "c-1"}]
    db = _TieShuffleDB({"course_lesson_progress": progress, "course_lessons": lessons}, seed=1160)

    assert student_today._has_online_lesson_progress(db, "u-1", ["c-1"]) is True
    calls = [c for c in db.calls if c[0] == "course_lesson_progress"]
    assert len(calls) == 2
    assert all(c[1] == [("user_id", False, False), ("lesson_id", False, False)] for c in calls)


def test_learner_attention_rows_by_ids_tiebreaker(monkeypatch):
    progress = [
        {"user_id": "u-1", "lesson_id": f"l-{i:04d}", "opened_at": "2026-12-26T10:00:00+00:00", "completed_at": None}
        for i in range(1050)
    ]
    lessons = [
        {"id": "l-1049", "course_id": "c-1", "is_published": True},
    ]
    db = _TieShuffleDB({"course_lesson_progress": progress, "course_lessons": lessons}, seed=1160)
    monkeypatch.setattr(learner_attention, "supabase_admin", db)

    with_lessons, started = learner_attention.started_course_pairs([("u-1", "c-1")])
    assert with_lessons == {"c-1"}
    assert ("u-1", "c-1") in started
    prog_calls = [c for c in db.calls if c[0] == "course_lesson_progress"]
    assert len(prog_calls) == 2
    assert all(c[1] == [("user_id", False, False), ("lesson_id", False, False)] for c in prog_calls)

    # When column == "id", _rows_by_ids must NOT duplicate .order("id").order("id").
    db.calls.clear()
    learner_attention._rows_by_ids("course_lessons", "id", "id", ["l-1049"])
    assert db.calls[0][1] == [("id", False, False)]


def test_exam_content_service_paged_helpers_ordered(monkeypatch):
    cohorts = [
        {"id": f"ec-{i:04d}", "content_kind": "reading", "content_id": f"c-{i % 10}", "cohort_id": "coh-1"}
        for i in range(1050)
    ]
    expl = [
        {"id": f"wx-{i:04d}", "reading_test_id": "r-1", "is_current": True,
         "rights_status": "APPROVED", "editorial_status": "APPROVED", "serving_status": "AUTO"}
        for i in range(1050)
    ]
    mocks = [
        {"id": f"m-{i:04d}", "code": f"M{i}", "title": f"Mock {i}", "status": "draft",
         "reading_test_id": "r-1", "created_at": "2026-12-26T10:00:00+00:00"}
        for i in range(1050)
    ]
    db = _TieShuffleDB({
        "exam_content_cohorts": cohorts,
        "web_explanation_objects": expl,
        "mock_exams": mocks,
    }, seed=1160)
    monkeypatch.setattr(exam_content_service, "supabase_admin", db)

    assert len(exam_content_service.cohorts_for("reading", ["c-0"])["c-0"]) == 105
    assert len(exam_content_service._cohort_content_ids("reading")) == 10
    assert exam_content_service.explanation_readiness_for("reading", ["r-1"])["r-1"]["web_explanation_count"] == 1050
    assert len(exam_content_service._mock_refs_for("reading", ["r-1"])["r-1"]) == 1050
    assert len(exam_content_service._mock_referenced_content_ids("reading")) == 1

    for table, orders, _rng in db.calls:
        assert orders[-1][0] == "id"


def test_sentence_lab_course_verdict_quiz_attempts_ordered(monkeypatch):
    questions = [{"id": "q-1", "qid": "q1", "answer": "a", "type": "multiple_choice", "counts_toward_mastery": True}]
    attempts = [
        {"id": f"qa-{i:04d}", "session_id": "sess-1", "qid": "q1", "answer_given": "a", "created_at": "2026-12-26T10:00:00+00:00"}
        for i in range(1050)
    ]
    db = _TieShuffleDB({
        "class_assignments": [{"id": "a-1", "status": "published", "publish_at": None, "due_at": None, "content_config": {}}],
        "quiz_sessions": [{"id": "sess-1", "user_id": "u-1", "bank_id": "b-1", "class_assignment_item_id": "ai-1",
                           "kind": "course_assess", "ended_by": "completed", "created_at": "2026-12-26T09:00:00+00:00",
                           "ended_at": "2026-12-26T09:10:00+00:00", "duration_sec": 600}],
        "class_assignment_items": [{"id": "ai-1", "assignment_id": "a-1", "passed_at": None, "submitted_at": None,
                                    "mastery": None, "score": None, "updated_at": None, "opened_at": None,
                                    "timed_limit_minutes": None, "timed_expires_at": None}],
        "quiz_questions": questions,
        "quiz_attempts": attempts,
    }, seed=1160)
    monkeypatch.setattr(sentence_lab, "supabase_admin", db)
    monkeypatch.setattr(sentence_lab, "_assignment_item_for", lambda *_a, **_kw: {"id": "ai-1", "assignment_id": "a-1"})
    monkeypatch.setattr(sentence_lab, "mastery_config", lambda _a: {"threshold": 0.8})
    monkeypatch.setattr(sentence_lab, "course_completion_mode", lambda _a: "mastery")
    monkeypatch.setattr(sentence_lab, "assignment_timer_state", lambda *_a, **_kw: {"is_timed": False})

    import pytest
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as exc_info:
        sentence_lab.course_verdict(user_id="u-1", bank_id="b-1", session_ids=["sess-1"])
    assert exc_info.value.status_code == 422
    qa_calls = [c for c in db.calls if c[0] == "quiz_attempts"]
    assert len(qa_calls) == 2
    assert all(c[1] == [("id", False, False)] for c in qa_calls)
