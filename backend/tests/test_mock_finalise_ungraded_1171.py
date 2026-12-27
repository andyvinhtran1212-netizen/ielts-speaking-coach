"""Unit tests for 1171 / D-1530 Commit 2: never finalise a sitting with ungraded L/R papers.

Covers cases 1..12 from `1171.md` Commit 2 against `FakeSupabase`.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from services import mock_correction_service
from services import mock_exam_service as svc
from services import mock_review_workflow
from tests.test_mock_exam_workflow import FakeSupabase


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _seed_retake_lr(db: FakeSupabase, *, l_age_seconds: int, l_status: str = "in_progress",
                    exam_status: str = "published", swap_listening_test: bool = False,
                    with_reading_attempt: bool = True, writing_only: bool = False,
                    reading_submitted: bool = True):
    now = datetime.now(timezone.utc)
    uid = str(uuid4())
    exam_id = str(uuid4())
    sit_id = str(uuid4())
    l_tid = str(uuid4())
    l_cid = str(uuid4())
    l_aid = str(uuid4())
    r_tid = str(uuid4())
    r_pid = str(uuid4())
    r_aid = str(uuid4())

    db.seed("listening_content", {"id": l_cid, "test_id": l_tid, "section_num": 1})
    db.seed("listening_exercises", {
        "id": str(uuid4()),
        "content_id": l_cid,
        "payload": {
            "answers": [{"q_num": 1, "question_type": "short_answer", "answer": "apple", "alternatives": []}],
            "questions": [{"q_num": 1, "question_type": "short_answer"}],
        },
    })
    db.seed("reading_tests", {"id": r_tid, "module": "academic"})
    db.seed("reading_passages", {"id": r_pid, "test_id": r_tid, "library": "l3_test", "passage_order": 1})
    db.seed("reading_questions", {
        "id": str(uuid4()), "passage_id": r_pid, "q_num": 1,
        "question_type": "short_answer", "prompt": "City?", "payload": {},
        "answer": {"answer": "Brighton", "alternatives": []},
        "skill_tag": "detail", "explanation": "",
    })

    exam = {
        "id": exam_id,
        "code": "RT-1171-C2",
        "status": exam_status,
        "exam_mode": "retake",
        "listening_test_id": str(uuid4()) if swap_listening_test else l_tid,
        "reading_test_id": r_tid,
        "listening_duration_minutes": 30,
        "reading_duration_minutes": 60,
        "speaking_required": False,
    }
    db.seed("mock_exams", exam)

    l_stamp = _iso(now - timedelta(seconds=l_age_seconds))
    r_stamp = _iso(now - timedelta(seconds=10))
    sitting = {
        "id": sit_id,
        "mock_exam_id": exam_id,
        "user_id": uid,
        "status": "lrw_in_progress",
        "assigned_skills": ["writing"] if writing_only else ["listening", "reading"],
        "listening_attempt_id": None if writing_only else l_aid,
        "reading_attempt_id": None if (writing_only or not with_reading_attempt) else r_aid,
        "listening_submitted_at": None if writing_only else l_stamp,
        "reading_submitted_at": None if (writing_only or not reading_submitted) else r_stamp,
        "listening_started_at": _iso(now - timedelta(hours=2)),
        "reading_started_at": _iso(now - timedelta(hours=1)),
        "updated_at": _iso(now),  # intentionally FRESH to prove stamp age uses *_submitted_at!
    }
    db.seed("mock_exam_sittings", sitting)

    if not writing_only:
        db.seed("listening_test_attempts", {
            "id": l_aid,
            "test_id": l_tid,
            "user_id": uid,
            "status": l_status,
            "answers": [{"q_num": 1, "user_answer": "apple"}],
        })
        if with_reading_attempt:
            db.seed("reading_test_attempts", {
                "id": r_aid,
                "test_id": r_tid,
                "user_id": uid,
                "status": "submitted",
                "score": 1,
                "band_estimate": 7.0,
                "answers": [{"q_num": 1, "user_answer": "brighton"}],
            })
            db.seed("reading_attempt_answers", {"attempt_id": r_aid, "q_num": 1, "user_answer": "brighton"})

    return {
        "uid": uid, "exam": exam, "exam_id": exam_id, "sit_id": sit_id,
        "l_aid": l_aid, "r_aid": r_aid, "l_tid": l_tid, "r_tid": r_tid,
    }


def _install(monkeypatch, db: FakeSupabase):
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    monkeypatch.setattr(svc, "audiences_learner_enabled", lambda: False)
    monkeypatch.setattr(svc, "resume_stalled_collections", lambda: {"resumed": 0})
    monkeypatch.setattr(svc, "close_attempts_of_voided_sittings", lambda: {"closed": 0})
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda: {"retired": 0})


def test_ca1_old_ungraded_listening_stamp_is_graded_before_finalise(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=300, reading_submitted=False)  # 5 minutes old
    _install(monkeypatch, db)

    out = svc.submit_section(seed["sit_id"], seed["uid"], "reading")
    assert out["status"] == "all_submitted"
    l_att = next(r for r in db.tables["listening_test_attempts"] if r["id"] == seed["l_aid"])
    assert l_att["status"] == "submitted"
    assert l_att["score"] == 1
    assert len(db.tables.get("mock_exam_reviews", [])) == 1


def test_ca2_young_ungraded_listening_stamp_waits_without_error_then_reaper_finishes(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=5, reading_submitted=False)  # 5 seconds old (< 60s)
    _install(monkeypatch, db)

    out = svc.submit_section(seed["sit_id"], seed["uid"], "reading")
    # Held silently (200-equivalent dict, no exception!)
    assert out["status"] == "lrw_in_progress"
    assert db.tables["listening_test_attempts"][0]["status"] == "in_progress"
    assert not db.tables.get("mock_exam_reviews")

    # Age the listening stamp past 60s and run reaper -> grades & finalises
    db.tables["mock_exam_sittings"][0]["listening_submitted_at"] = _iso(
        datetime.now(timezone.utc) - timedelta(seconds=120),
    )
    svc.reap_expired_retake_sittings(grace_seconds=0)
    assert db.tables["listening_test_attempts"][0]["status"] == "submitted"
    assert db.tables["listening_test_attempts"][0]["score"] == 1
    assert db.tables["mock_exam_sittings"][0]["status"] == "all_submitted"
    assert len(db.tables.get("mock_exam_reviews", [])) == 1


def test_ca3_read_failure_during_guard_holds_without_raising(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=300, reading_submitted=False)
    _install(monkeypatch, db)

    orig_table = db.table
    fail_on = {"listening": True}

    def _fail_lookup(name):
        if name == "listening_test_attempts" and fail_on["listening"]:
            raise RuntimeError("transient lookup error")
        return orig_table(name)

    monkeypatch.setattr(db, "table", _fail_lookup)
    out = svc.submit_section(seed["sit_id"], seed["uid"], "reading")
    assert out["status"] == "lrw_in_progress"
    assert not db.tables.get("mock_exam_reviews")

    fail_on["listening"] = False
    svc.reconcile_stalled_sittings()
    assert db.tables["listening_test_attempts"][0]["status"] == "submitted"
    assert db.tables["mock_exam_sittings"][0]["status"] == "all_submitted"


def test_ca4_reconcile_terminal_and_collect_tail_and_retry_reconcile_all_hold_ungraded(monkeypatch):
    # 1. _reconcile_terminal holds live sitting with young ungraded Listening
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=5)
    _install(monkeypatch, db)
    out = svc._reconcile_terminal(seed["sit_id"], seed["exam"])
    assert out["status"] == "lrw_in_progress"

    # 2. Retry-reconcile in reap_expired_retake_sittings holds young ungraded Listening
    svc.reap_expired_retake_sittings(grace_seconds=0)
    assert db.tables["mock_exam_sittings"][0]["status"] == "lrw_in_progress"

    # 3. _collect_section_for_sitting tail keeps reading stamp when listening is held (ca 11!)
    db2 = FakeSupabase()
    seed2 = _seed_retake_lr(db2, l_age_seconds=5)
    db2.tables["mock_exam_sittings"][0]["reading_submitted_at"] = None
    db2.tables["reading_test_attempts"][0]["status"] = "in_progress"
    _install(monkeypatch, db2)
    ok = svc._collect_section_for_sitting(db2.tables["mock_exam_sittings"][0], "reading", seed2["exam"])
    assert ok is True
    assert db2.tables["mock_exam_sittings"][0]["reading_submitted_at"] is not None  # stamp preserved!
    assert db2.tables["mock_exam_sittings"][0]["status"] == "lrw_in_progress"
    assert db2.tables["reading_test_attempts"][0]["status"] == "submitted"


def test_ca7_voided_during_finalise_still_raises_409_even_with_ungraded_listening(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=5, reading_submitted=False)
    _install(monkeypatch, db)

    orig_get = svc.get_sitting
    calls = {"n": 0}

    def _void_midway(sid):
        calls["n"] += 1
        # Simulate void happening while ungraded guard runs
        if calls["n"] >= 2:
            db.tables["mock_exam_sittings"][0]["status"] = "void"
        return orig_get(sid)

    monkeypatch.setattr(svc, "get_sitting", _void_midway)
    with pytest.raises(svc.SittingConflictError):
        svc.submit_section(seed["sit_id"], seed["uid"], "reading")


def test_ca10_unpublished_or_swapped_test_id_allows_finalise_and_lookup_error_holds(monkeypatch):
    # Unpublished exam -> allows finalise immediately
    db1 = FakeSupabase()
    seed1 = _seed_retake_lr(db1, l_age_seconds=5, exam_status="draft")
    _install(monkeypatch, db1)
    finalised1, _ = svc._finalise_lrw_sitting(seed1["sit_id"])
    assert finalised1 is True
    assert db1.tables["mock_exam_sittings"][0]["status"] == "lrw_submitted"

    # Swapped listening_test_id -> allows finalise immediately
    db2 = FakeSupabase()
    seed2 = _seed_retake_lr(db2, l_age_seconds=5, swap_listening_test=True)
    _install(monkeypatch, db2)
    finalised2, _ = svc._finalise_lrw_sitting(seed2["sit_id"])
    assert finalised2 is True
    assert db2.tables["mock_exam_sittings"][0]["status"] == "lrw_submitted"

    # DB error reading mock_exams -> HOLDS!
    db3 = FakeSupabase()
    seed3 = _seed_retake_lr(db3, l_age_seconds=5)
    _install(monkeypatch, db3)
    orig_table = db3.table

    def _fail_exam(name):
        if name == "mock_exams":
            raise RuntimeError("mock_exams down")
        return orig_table(name)

    monkeypatch.setattr(db3, "table", _fail_exam)
    finalised3, _ = svc._finalise_lrw_sitting(seed3["sit_id"])
    assert finalised3 is False
    assert db3.tables["mock_exam_sittings"][0]["status"] == "lrw_in_progress"


def test_ca12_second_grader_failure_cannot_overwrite_first_submitted_score(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=300, l_status="in_progress")
    _install(monkeypatch, db)

    # Simulate first grader winning right before the second grader's final UPDATE
    orig_table = db.table
    race = {"fired": False}

    def _race_update(name):
        q = orig_table(name)
        if name == "listening_test_attempts" and not race["fired"]:
            orig_exec = q.execute

            def _exec():
                if q.op == "update":
                    race["fired"] = True
                    db.tables["listening_test_attempts"][0].update({
                        "status": "submitted",
                        "score": 38,
                        "band_estimate": 8.5,
                    })
                return orig_exec()

            q.execute = _exec
        return q

    monkeypatch.setattr(db, "table", _race_update)
    svc._grade_and_finalize_listening(seed["l_aid"])
    row = db.tables["listening_test_attempts"][0]
    assert row["status"] == "submitted"
    assert row["score"] == 38
    assert row["band_estimate"] == 8.5


def test_ca6_writing_only_or_unopened_section_finalises_immediately(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=5, writing_only=True)
    db.tables["mock_exam_sittings"][0]["writing_submitted_at"] = _iso(datetime.now(timezone.utc))
    _install(monkeypatch, db)
    finalised, _ = svc._finalise_lrw_sitting(seed["sit_id"], seed["exam"])
    assert finalised is True
    assert db.tables["mock_exam_sittings"][0]["status"] == "lrw_submitted"


def test_ca8_concurrent_finalise_transitions_once_and_creates_one_review(monkeypatch):
    db = FakeSupabase()
    seed = _seed_retake_lr(db, l_age_seconds=300, l_status="submitted")
    _install(monkeypatch, db)
    f1, _ = svc._finalise_lrw_sitting(seed["sit_id"], seed["exam"])
    f2, _ = svc._finalise_lrw_sitting(seed["sit_id"], seed["exam"])
    assert (f1, f2) == (True, False)
    svc._reconcile_terminal(seed["sit_id"], seed["exam"])
    svc._reconcile_terminal(seed["sit_id"], seed["exam"])
    assert len(db.tables.get("mock_exam_reviews", [])) == 1
