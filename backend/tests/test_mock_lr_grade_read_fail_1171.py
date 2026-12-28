"""Unit tests for 1171 / D-1529 Commit 1: retry read failures during L/R mock grading.

Covers cases 1, 2, 3, 3b, 3c, 3d, 3e, 4, 5, 6, and 7 from `1171.md` against
the shared in-memory `FakeSupabase`. Live PG16 tests of the grading kill-path
still run at Xưởng.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
from uuid import uuid4

import pytest

from services import mock_correction_service
from services import mock_exam_service as svc
from services import mock_paper_policy
from tests.test_mock_exam_workflow import FakeSupabase


def _seed_listening_live(db: FakeSupabase, *, answers=None, attempt_id=None, test_id=None, paper_revision=None):
    tid = test_id or str(uuid4())
    cid = str(uuid4())
    aid = attempt_id or str(uuid4())
    db.seed("listening_content", {"id": cid, "test_id": tid, "section_num": 1})
    db.seed("listening_exercises", {
        "id": str(uuid4()),
        "content_id": cid,
        "payload": {
            "answers": [
                {"q_num": 1, "question_type": "short_answer", "answer": "apple", "alternatives": []},
            ],
            "questions": [
                {"q_num": 1, "question_type": "short_answer"},
            ],
        },
    })
    attempt = {
        "id": aid,
        "test_id": tid,
        "user_id": str(uuid4()),
        "status": "in_progress",
        "answers": [{"q_num": 1, "user_answer": "apple"}] if answers is None else answers,
    }
    if paper_revision is not None:
        attempt["paper_revision"] = paper_revision
    db.seed("listening_test_attempts", attempt)
    return tid, cid, aid


def _seed_reading_live(db: FakeSupabase, *, user_answer="brighton", attempt_id=None, test_id=None, paper_revision=None):
    tid = test_id or str(uuid4())
    pid = str(uuid4())
    aid = attempt_id or str(uuid4())
    db.seed("reading_tests", {"id": tid, "module": "academic"})
    db.seed("reading_passages", {"id": pid, "test_id": tid, "library": "l3_test", "passage_order": 1})
    db.seed("reading_questions", {
        "id": str(uuid4()),
        "passage_id": pid,
        "q_num": 1,
        "question_type": "short_answer",
        "prompt": "City?",
        "payload": {},
        "answer": {"answer": "Brighton", "alternatives": []},
        "skill_tag": "detail",
        "explanation": "",
    })
    attempt = {
        "id": aid,
        "test_id": tid,
        "user_id": str(uuid4()),
        "status": "in_progress",
        "answers": [],
    }
    if paper_revision is not None:
        attempt["paper_revision"] = paper_revision
    db.seed("reading_test_attempts", attempt)
    if user_answer is not None:
        db.seed("reading_attempt_answers", {"attempt_id": aid, "q_num": 1, "user_answer": user_answer})
    return tid, pid, aid


def _seed_listening_snapshot(db: FakeSupabase, *, answer="apple", user_answer="apple"):
    tid = str(uuid4())
    aid = str(uuid4())
    db.seed("listening_test_attempts", {
        "id": aid,
        "test_id": tid,
        "user_id": str(uuid4()),
        "status": "in_progress",
        "paper_revision": 1,
        "answers": [{"q_num": 1, "user_answer": user_answer}],
    })
    db.seed("mock_paper_attempt_snapshots", {
        "skill": "listening",
        "attempt_id": aid,
        "paper_row": {"id": tid},
        "marking_rows": [{
            "payload": {
                "answers": [
                    {"q_num": 1, "question_type": "short_answer", "answer": answer, "alternatives": []},
                ],
                "questions": [
                    {"q_num": 1, "question_type": "short_answer"},
                ],
            },
        }],
        "source_rows": [],
        "passage_order_by_id": {},
        "scoring_override_rows": [],
    })
    return tid, aid


def _seed_reading_snapshot(db: FakeSupabase, *, answer="Brighton", user_answer="brighton"):
    tid = str(uuid4())
    pid = str(uuid4())
    aid = str(uuid4())
    db.seed("reading_test_attempts", {
        "id": aid,
        "test_id": tid,
        "user_id": str(uuid4()),
        "status": "in_progress",
        "paper_revision": 1,
        "answers": [],
    })
    db.seed("reading_attempt_answers", {"attempt_id": aid, "q_num": 1, "user_answer": user_answer})
    db.seed("mock_paper_attempt_snapshots", {
        "skill": "reading",
        "attempt_id": aid,
        "paper_row": {"id": tid, "module": "academic"},
        "marking_rows": [{
            "passage_id": pid,
            "q_num": 1,
            "question_type": "short_answer",
            "prompt": "City?",
            "payload": {},
            "answer": {"answer": answer, "alternatives": []},
            "skill_tag": "detail",
            "explanation": "",
        }],
        "source_rows": [],
        "passage_order_by_id": {pid: 1},
        "scoring_override_rows": [],
    })
    return tid, aid


def _fail_table_n_times(monkeypatch, db: FakeSupabase, target_table: str, times: int):
    state = {"remaining": times, "calls": 0}
    orig_table = db.table

    def _wrapped(name):
        if name == target_table:
            state["calls"] += 1
            if state["remaining"] > 0:
                state["remaining"] -= 1
                raise RuntimeError(f"transient read failure on {target_table}")
        return orig_table(name)

    monkeypatch.setattr(db, "table", _wrapped)
    return state


@pytest.mark.parametrize("failing_table", ["listening_content", "listening_exercises", "web_explanation_objects"])
def test_ca1_listening_live_retries_once_and_grades_exact_score(monkeypatch, failing_table):
    db = FakeSupabase()
    _tid, _cid, aid = _seed_listening_live(db)
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)

    _fail_table_n_times(monkeypatch, db, failing_table, 1)
    svc._grade_and_finalize_listening(aid)

    row = next(r for r in db.tables["listening_test_attempts"] if r["id"] == aid)
    assert row["status"] == "submitted"
    assert row["score"] == 1
    assert len(row["grading_details"]) == 1


@pytest.mark.parametrize("failing_table", [
    "reading_tests",
    "reading_passages",
    "reading_questions",
    "web_explanation_objects",
    "reading_attempt_answers",
])
def test_ca1_reading_live_retries_once_and_grades_exact_score(monkeypatch, failing_table):
    db = FakeSupabase()
    _tid, _pid, aid = _seed_reading_live(db)
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)

    _fail_table_n_times(monkeypatch, db, failing_table, 1)
    svc._grade_and_finalize_reading(aid)

    row = next(r for r in db.tables["reading_test_attempts"] if r["id"] == aid)
    assert row["status"] == "submitted"
    assert row["score"] == 1
    assert len(row["grading_details"]) == 1


def test_ca1_and_ca3d_snapshot_read_once_and_retries_once(monkeypatch):
    # Reading snapshot: read ONCE when healthy (was twice before 1171!)
    db_r = FakeSupabase()
    _tid_r, aid_r = _seed_reading_snapshot(db_r)
    monkeypatch.setattr(svc, "supabase_admin", db_r)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db_r)
    reads = _fail_table_n_times(monkeypatch, db_r, "mock_paper_attempt_snapshots", 0)
    svc._grade_and_finalize_reading(aid_r)
    assert reads["calls"] == 1
    row_r = next(r for r in db_r.tables["reading_test_attempts"] if r["id"] == aid_r)
    assert row_r["status"] == "submitted" and row_r["score"] == 1

    # Reading snapshot: fails once -> retries and grades cleanly
    db_r2 = FakeSupabase()
    _tid_r2, aid_r2 = _seed_reading_snapshot(db_r2)
    monkeypatch.setattr(svc, "supabase_admin", db_r2)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db_r2)
    _fail_table_n_times(monkeypatch, db_r2, "mock_paper_attempt_snapshots", 1)
    svc._grade_and_finalize_reading(aid_r2)
    row_r2 = next(r for r in db_r2.tables["reading_test_attempts"] if r["id"] == aid_r2)
    assert row_r2["status"] == "submitted" and row_r2["score"] == 1

    # Listening snapshot: fails once -> retries and grades cleanly
    db_l = FakeSupabase()
    _tid_l, aid_l = _seed_listening_snapshot(db_l)
    monkeypatch.setattr(svc, "supabase_admin", db_l)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db_l)
    _fail_table_n_times(monkeypatch, db_l, "mock_paper_attempt_snapshots", 1)
    svc._grade_and_finalize_listening(aid_l)
    row_l = next(r for r in db_l.tables["listening_test_attempts"] if r["id"] == aid_l)
    assert row_l["status"] == "submitted" and row_l["score"] == 1


def test_ca3e_explanation_override_read_failure_preserves_accepted_forms(monkeypatch):
    db = FakeSupabase()
    tid, _pid, aid = _seed_reading_live(db, user_answer="theatre")
    db.seed("web_explanation_objects", {
        "object_id": "obj-1",
        "reading_test_id": tid,
        "question_number": 1,
        "is_current": True,
        "payload": {
            "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
            "item": {"answer": {"canonical": "Brighton", "accepted_forms": ["Brighton", "theatre"]}},
        },
    })
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)

    # Fails once -> retries -> accepts override form -> score == 1
    _fail_table_n_times(monkeypatch, db, "web_explanation_objects", 1)
    svc._grade_and_finalize_reading(aid)
    row = next(r for r in db.tables["reading_test_attempts"] if r["id"] == aid)
    assert row["status"] == "submitted" and row["score"] == 1

    # Fails twice -> raises without writing submitted
    db2 = FakeSupabase()
    tid2, _pid2, aid2 = _seed_reading_live(db2, user_answer="theatre")
    monkeypatch.setattr(svc, "supabase_admin", db2)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db2)
    _fail_table_n_times(monkeypatch, db2, "web_explanation_objects", 2)
    with pytest.raises(mock_correction_service.CorrectionError):
        svc._grade_and_finalize_reading(aid2)
    row2 = next(r for r in db2.tables["reading_test_attempts"] if r["id"] == aid2)
    assert row2["status"] == "in_progress" and row2.get("score") is None


def test_ca2_and_ca3_double_read_failure_releases_stamp_and_next_collect_grades(monkeypatch):
    db = FakeSupabase()
    tid, _pid, aid = _seed_reading_live(db)
    uid = str(uuid4())
    exam_id = str(uuid4())
    sit_id = str(uuid4())
    exam = {
        "id": exam_id,
        "code": "EX-1171",
        "status": "published",
        "exam_mode": "sequential",
        "reading_test_id": tid,
        "speaking_required": False,
        "configured_sections": ["reading"],
    }
    db.seed("mock_exams", exam)
    db.seed("mock_exam_sittings", {
        "id": sit_id,
        "mock_exam_id": exam_id,
        "user_id": uid,
        "status": "lrw_in_progress",
        "assigned_skills": ["reading"],
        "reading_attempt_id": aid,
        "reading_submitted_at": None,
        "updated_at": (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat(),
    })
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)

    orig_table = db.table
    remaining = {"n": 2}

    def _fail_twice(name):
        if name == "reading_questions" and remaining["n"] > 0:
            remaining["n"] -= 1
            raise RuntimeError("db down")
        return orig_table(name)

    monkeypatch.setattr(db, "table", _fail_twice)
    ok = svc._collect_section_for_sitting(db.tables["mock_exam_sittings"][0], "reading", exam)
    assert ok is False
    sit = db.tables["mock_exam_sittings"][0]
    att = db.tables["reading_test_attempts"][0]
    assert att["status"] == "in_progress"
    assert sit["reading_submitted_at"] is None
    assert sit["status"] == "lrw_in_progress"

    # Next pass succeeds, grades, finalises sitting and creates review with band
    monkeypatch.setattr(db, "table", orig_table)
    ok2 = svc._collect_section_for_sitting(sit, "reading", exam)
    assert ok2 is True
    assert db.tables["reading_test_attempts"][0]["status"] == "submitted"
    assert db.tables["reading_test_attempts"][0]["score"] == 1
    assert db.tables["mock_exam_sittings"][0]["status"] == "all_submitted"
    assert len(db.tables.get("mock_exam_reviews", [])) == 1


def test_ca3b_and_ca5_invalid_or_missing_snapshot_marks_blank_with_log_no_retry(monkeypatch, caplog):
    db = FakeSupabase()
    tid = str(uuid4())
    aid = str(uuid4())
    db.seed("reading_test_attempts", {
        "id": aid,
        "test_id": tid,
        "user_id": str(uuid4()),
        "status": "in_progress",
        "paper_revision": 1,
        "answers": [],
    })
    # Deliberately 0 rows in mock_paper_attempt_snapshots
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    reads = _fail_table_n_times(monkeypatch, db, "mock_paper_attempt_snapshots", 0)

    with caplog.at_level(logging.ERROR):
        svc._grade_and_finalize_reading(aid)

    assert reads["calls"] == 1  # NO retry for InvalidMarkingSnapshotError
    row = db.tables["reading_test_attempts"][0]
    assert row["status"] == "submitted"
    assert row.get("score") is None
    assert "lr_grade_blank=1" in caplog.text


def test_ca3c_malformed_question_or_empty_live_key_marks_blank_with_log(monkeypatch, caplog):
    # Empty key (0 questions)
    db = FakeSupabase()
    tid = str(uuid4())
    aid = str(uuid4())
    db.seed("listening_test_attempts", {
        "id": aid, "test_id": tid, "user_id": str(uuid4()),
        "status": "in_progress", "answers": [],
    })
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    with caplog.at_level(logging.ERROR):
        svc._grade_and_finalize_listening(aid)
    assert db.tables["listening_test_attempts"][0]["status"] == "submitted"
    assert db.tables["listening_test_attempts"][0].get("score") is None
    assert "lr_grade_blank=1" in caplog.text

    # collect_answer_key blows up on malformed question -> blank submitted + log
    caplog.clear()
    db2 = FakeSupabase()
    _tid2, _pid2, aid2 = _seed_reading_live(db2)
    monkeypatch.setattr(svc, "supabase_admin", db2)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db2)
    from services import reading_test_grader
    monkeypatch.setattr(reading_test_grader, "collect_answer_key", lambda *_a, **_k: (_ for _ in ()).throw(ValueError("bad q")))
    with caplog.at_level(logging.ERROR):
        svc._grade_and_finalize_reading(aid2)
    assert db2.tables["reading_test_attempts"][0]["status"] == "submitted"
    assert db2.tables["reading_test_attempts"][0].get("score") is None
    assert "lr_grade_blank=1" in caplog.text


def test_ca4_three_students_one_fails_twice_two_succeed_sweep_incomplete(monkeypatch):
    db = FakeSupabase()
    tid = str(uuid4())
    pid = str(uuid4())
    exam_id = str(uuid4())
    db.seed("reading_tests", {"id": tid, "module": "academic"})
    db.seed("reading_passages", {"id": pid, "test_id": tid, "library": "l3_test", "passage_order": 1})
    db.seed("reading_questions", {
        "id": str(uuid4()), "passage_id": pid, "q_num": 1,
        "question_type": "short_answer", "prompt": "City?", "payload": {},
        "answer": {"answer": "Brighton", "alternatives": []}, "skill_tag": "detail", "explanation": "",
    })
    exam = {
        "id": exam_id,
        "code": "EX-3",
        "status": "published",
        "exam_mode": "sequential",
        "active_section": "reading",
        "collected_section": "reading",
        "collection_sweep_completed_section": None,
        "reading_test_id": tid,
        "speaking_required": False,
        "configured_sections": ["reading"],
    }
    db.seed("mock_exams", exam)
    aids = []
    for i in range(3):
        aid = str(uuid4())
        aids.append(aid)
        db.seed("reading_test_attempts", {
            "id": aid, "test_id": tid, "user_id": f"u-{i}",
            "status": "in_progress", "answers": [],
        })
        db.seed("reading_attempt_answers", {"attempt_id": aid, "q_num": 1, "user_answer": "brighton"})
        db.seed("mock_exam_sittings", {
            "id": str(uuid4()), "mock_exam_id": exam_id, "user_id": f"u-{i}",
            "status": "lrw_in_progress", "reading_attempt_id": aid,
            "reading_submitted_at": None,
        })
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)

    orig_table = db.table
    bad_aid = aids[1]
    fail_active = {"on": True}

    def _fail_one_student(name):
        q = orig_table(name)
        if name == "reading_attempt_answers" and fail_active["on"]:
            orig_exec = q.execute

            def _exec():
                if any(f[0] == "attempt_id" and f[2] == bad_aid for f in q.filters):
                    raise RuntimeError("transient read glitch for student 2")
                return orig_exec()

            q.execute = _exec
        return q

    monkeypatch.setattr(db, "table", _fail_one_student)
    svc._run_collection_sweep(exam_id, "reading")

    statuses = {r["id"]: (r["status"], r.get("score")) for r in db.tables["reading_test_attempts"]}
    assert statuses[aids[0]] == ("submitted", 1)
    assert statuses[aids[2]] == ("submitted", 1)
    assert statuses[bad_aid] == ("in_progress", None)
    assert db.tables["mock_exams"][0]["collection_sweep_completed_section"] is None

    # Next sweep finishes student 2 and marks sweep complete
    fail_active["on"] = False
    svc._run_collection_sweep(exam_id, "reading")
    assert db.tables["reading_test_attempts"][1]["status"] == "submitted"
    assert db.tables["reading_test_attempts"][1]["score"] == 1
    assert db.tables["mock_exams"][0]["collection_sweep_completed_section"] == "reading"


def test_ca6_genuinely_blank_attempt_grades_zero(monkeypatch):
    db = FakeSupabase()
    _tid, _pid, aid = _seed_reading_live(db, user_answer=None)
    from services import mock_review_workflow
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    svc._grade_and_finalize_reading(aid)
    row = db.tables["reading_test_attempts"][0]
    assert row["status"] == "submitted"
    assert row["score"] == 0


def test_invalid_marking_snapshot_error_is_paper_policy_503_subclass():
    err = mock_paper_policy.InvalidMarkingSnapshotError(
        {"operation": "marking_snapshot", "reason": "verification_unavailable"},
        503,
    )
    assert isinstance(err, mock_paper_policy.PaperPolicyError)
    assert err.status_code == 503


def test_ca7_retake_reaper_releases_stamp_on_double_read_failure_and_next_tick_grades(monkeypatch):
    from services import mock_review_workflow
    db = FakeSupabase()
    tid, _pid, aid = _seed_reading_live(db)
    uid = str(uuid4())
    exam_id = str(uuid4())
    sit_id = str(uuid4())
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    db.seed("mock_exams", {
        "id": exam_id,
        "code": "RT-1171",
        "status": "published",
        "exam_mode": "retake",
        "reading_test_id": tid,
        "reading_duration_minutes": 60,
        "speaking_required": False,
    })
    db.seed("mock_exam_sittings", {
        "id": sit_id,
        "mock_exam_id": exam_id,
        "user_id": uid,
        "status": "lrw_in_progress",
        "assigned_skills": ["reading"],
        "reading_attempt_id": aid,
        "reading_started_at": past,
        "reading_submitted_at": None,
        "updated_at": past,
    })
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    monkeypatch.setattr(svc, "audiences_learner_enabled", lambda: False)
    monkeypatch.setattr(svc, "resume_stalled_collections", lambda: {"resumed": 0})
    monkeypatch.setattr(svc, "close_attempts_of_voided_sittings", lambda: {"closed": 0})
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda: {"retired": 0})

    orig_table = db.table
    fail_state = {"on": True}

    def _fail_q(name):
        if name == "reading_questions" and fail_state["on"]:
            raise RuntimeError("db down")
        return orig_table(name)

    monkeypatch.setattr(db, "table", _fail_q)
    out1 = svc.reap_expired_retake_sittings(grace_seconds=0)
    assert out1["collected"] == 0
    assert db.tables["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.tables["mock_exam_sittings"][0]["reading_submitted_at"] is None

    fail_state["on"] = False
    out2 = svc.reap_expired_retake_sittings(grace_seconds=0)
    assert out2["collected"] == 1
    assert db.tables["reading_test_attempts"][0]["status"] == "submitted"
    assert db.tables["reading_test_attempts"][0]["score"] == 1
    assert db.tables["mock_exam_sittings"][0]["status"] == "all_submitted"
