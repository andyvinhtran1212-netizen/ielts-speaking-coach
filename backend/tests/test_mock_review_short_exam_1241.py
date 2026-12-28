"""Mục 1241 · D-1630 — Mock review wording & blankable rules for short/custom exams.

Covers:
- All 4 exam shapes (full Task 1 + Task 2, Task 2 only, two Task 1s, Reading 13-q with absent student)
- Once-per-exam writing_labels from 1235's `_writing_labels`
- Single source of truth `has_band_table` across graders, lr_skill_states, single save, and bulk save
- Bulk finalize: short exam with absent student saves blank; 40-q exam with absent student skips with reason
- Broken question-count read fails closed (still requires examiner input)
- Attempted student with score=None still blocks
- HTTP endpoints return `writing_labels` and `blankable_reasons`
"""
from __future__ import annotations

import asyncio
from uuid import uuid4

import pytest

from services import listening_test_grader, reading_test_grader
from tests.test_mock_custom_combo_1235 import _exam
from tests.test_mock_exam_workflow import fake_db, svc, wf  # noqa: F401


def _seed_sitting_and_review(
    fake,
    exam,
    admin_id: str,
    *,
    name: str = "An",
    status: str = "claimed",
    reading_attempt: dict | None = None,
    listening_attempt: dict | None = None,
    essays: tuple[dict | None, dict | None] = (None, None),
    ai_draft: dict | None = None,
    writing_submission: dict | None = None,
):
    uid = str(uuid4())
    sid = str(uuid4())
    rid = str(uuid4())
    fake.seed("users", {"id": uid, "display_name": name, "email": f"{uid[:6]}@x.test"})
    ra_id = None
    if reading_attempt is not None:
        ra_id = str(uuid4())
        fake.seed("reading_test_attempts", {
            "id": ra_id, "user_id": uid, "test_id": exam["reading_test_id"],
            "status": "submitted", **reading_attempt,
        })
    la_id = None
    if listening_attempt is not None:
        la_id = str(uuid4())
        fake.seed("listening_test_attempts", {
            "id": la_id, "user_id": uid, "test_id": exam["listening_test_id"],
            "status": "submitted", **listening_attempt,
        })
    essay_ids = [None, None]
    for idx, essay in enumerate(essays):
        if essay is not None:
            eid = str(uuid4())
            essay_ids[idx] = eid
            fake.seed("writing_essays", {
                "id": eid, "status": "reviewed", "deleted_at": None, **essay,
            })
    sitting = {
        "id": sid, "mock_exam_id": exam["id"], "user_id": uid, "status": "all_submitted",
        "listening_attempt_id": la_id, "reading_attempt_id": ra_id,
        "essay_task1_id": essay_ids[0], "essay_task2_id": essay_ids[1],
        "speaking_session_ids": [], "writing_submission": writing_submission or {},
        "assigned_skills": None, "needs_retest": False,
    }
    review = {
        "id": rid, "sitting_id": sid, "status": status, "claimed_by": admin_id,
        "ai_draft": ai_draft or {}, "final_bands": {}, "per_skill_notes": {},
        "retest_flags": {}, "created_at": "2026-12-27T00:00:00+00:00",
    }
    fake.seed("mock_exam_sittings", sitting)
    fake.seed("mock_exam_reviews", review)
    return sitting, review


def test_single_source_has_band_table_and_lr_skill_states(fake_db, svc):
    assert listening_test_grader.has_band_table(40, 40) is True
    assert listening_test_grader.has_band_table(13, 13) is False
    assert listening_test_grader.has_band_table(40, 39) is False
    assert reading_test_grader.has_band_table(40, "academic") is True
    assert reading_test_grader.has_band_table(13, "academic") is False
    assert reading_test_grader.has_band_table(40, "general_training") is False

    # Short Listening & short Reading report no_band; GT 40-q keeps general_training_raw.
    l_id, r_short_id, r_gt_id, gt_test_id = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
    fake_db.seed("listening_test_attempts", {
        "id": l_id, "score": 10, "band_estimate": None,
        "grading_details": [{"q_num": i, "user_answer": "a"} for i in range(1, 14)],
    })
    fake_db.seed("reading_tests", {"id": gt_test_id, "module": "general_training", "total_questions": 40})
    fake_db.seed("reading_test_attempts", {
        "id": r_short_id, "test_id": str(uuid4()), "score": 9, "band_estimate": None,
        "grading_details": [{"q_num": i, "user_answer": "a"} for i in range(1, 14)],
    })
    fake_db.seed("reading_test_attempts", {
        "id": r_gt_id, "test_id": gt_test_id, "score": 28, "band_estimate": None,
        "grading_details": [{"q_num": i, "user_answer": "a"} for i in range(1, 41)],
    })
    states_short = {
        row["skill"]: row["state"]
        for row in svc.lr_skill_states({
            "listening_attempt_id": l_id, "reading_attempt_id": r_short_id,
            "assigned_skills": ["listening", "reading"],
        })
    }
    assert states_short == {"listening": "no_band", "reading": "no_band"}
    states_gt = {
        row["skill"]: row["state"]
        for row in svc.lr_skill_states({
            "listening_attempt_id": None, "reading_attempt_id": r_gt_id,
            "assigned_skills": ["reading"],
        })
    }
    assert states_gt == {"reading": "general_training_raw"}


def test_roster_writing_labels_and_reasons_for_all_four_shapes(fake_db, wf):
    admin_id = str(uuid4())

    # 1. Full format (Task 1 + Task 2, 40-q Reading)
    full_exam = _exam(fake_db, reading=("full", 40), writing=("task1_academic", "task2"))
    full_sit, _full_rv = _seed_sitting_and_review(
        fake_db, full_exam, admin_id,
        reading_attempt={"score": 2, "band_estimate": None},
    )
    full_payload = wf.roster_response(full_exam["id"])
    assert full_payload["writing_labels"] == {"task1": "Task 1", "task2": "Task 2"}
    assert "writing_labels" not in full_payload["roster"][0]
    assert wf.blankable_reasons_for_sitting(full_sit["id"]) == {
        "reading": "below_table",
        "writing": "incomplete_writing",
    }

    # 2. Only Task 2 (in slot 1)
    t2_exam = _exam(fake_db, writing=("task2", None))
    t2_sit, _t2_rv = _seed_sitting_and_review(
        fake_db, t2_exam, admin_id,
        essays=({"task_type": "task2", "overall_band": 6.5}, None),
    )
    t2_payload = wf.roster_response(t2_exam["id"])
    assert t2_payload["writing_labels"] == {"task1": "Task 2"}
    assert wf.blankable_reasons_for_sitting(t2_sit["id"]) == {"writing": "custom_writing"}

    # 3. Two Task 1s (even when both essays are graded)
    two_t1_exam = _exam(fake_db, writing=("task1_academic", "task1_general"))
    two_t1_sit, _two_t1_rv = _seed_sitting_and_review(
        fake_db, two_t1_exam, admin_id,
        essays=(
            {"task_type": "task1_academic", "overall_band": 6.0},
            {"task_type": "task1_general", "overall_band": 6.5},
        ),
    )
    two_t1_payload = wf.roster_response(two_t1_exam["id"])
    assert two_t1_payload["writing_labels"] == {"task1": "Task 1A", "task2": "Task 1B"}
    assert wf.blankable_reasons_for_sitting(two_t1_sit["id"]) == {"writing": "custom_writing"}

    # 4. Reading 13-q short exam with an absent student + attempted student + missing-score student
    short_exam = _exam(fake_db, reading=("mini", 13))
    absent_sit, _absent_rv = _seed_sitting_and_review(fake_db, short_exam, admin_id, name="Absent")
    tried_sit, _tried_rv = _seed_sitting_and_review(
        fake_db, short_exam, admin_id, name="Tried",
        reading_attempt={"score": 9, "band_estimate": None},
    )
    broken_score_sit, _broken_rv = _seed_sitting_and_review(
        fake_db, short_exam, admin_id, name="Broken",
        reading_attempt={"score": None, "band_estimate": None},
    )
    assert wf.blankable_reasons_for_sitting(absent_sit["id"]) == {"reading": "short_paper", "writing": "incomplete_writing"}
    assert wf.blankable_reasons_for_sitting(tried_sit["id"]) == {"reading": "short_paper", "writing": "incomplete_writing"}
    assert "reading" not in wf.blankable_reasons_for_sitting(broken_score_sit["id"])


def test_bulk_save_short_vs_full_absent_and_broken_question_count(fake_db, wf, svc, monkeypatch):
    admin_id = str(uuid4())

    # Short Reading 13-q exam, absent student -> bulk save SUCCEEDS with blank reading & overall=None.
    short_exam = _exam(fake_db, reading=("mini", 13))
    absent_short, rv_short = _seed_sitting_and_review(fake_db, short_exam, admin_id)
    res_short = wf.bulk_save_final_bands([absent_short["id"]], admin_id)
    assert res_short["saved"] == [absent_short["id"]]
    assert res_short["skipped"] == []
    saved_rv = wf.get_review(rv_short["id"])
    assert saved_rv["status"] == "reviewed"
    assert "reading" not in saved_rv["final_bands"]
    assert saved_rv["final_bands"]["overall"] is None

    # Full 40-q Reading exam, absent student -> bulk save SKIPS with reason.
    full_exam = _exam(fake_db, reading=("full", 40))
    absent_full, rv_full = _seed_sitting_and_review(fake_db, full_exam, admin_id)
    res_full = wf.bulk_save_final_bands([absent_full["id"]], admin_id)
    assert res_full["saved"] == []
    assert len(res_full["skipped"]) == 1
    assert "Reading" in res_full["skipped"][0]["reason"]
    assert wf.get_review(rv_full["id"])["status"] == "claimed"

    # Question-count read broken (returns None) on short exam -> FAIL CLOSED, still requires input.
    monkeypatch.setattr(svc, "_reading_total_questions", lambda _tid: None)
    absent_err, _rv_err = _seed_sitting_and_review(fake_db, short_exam, admin_id, name="CountErr")
    assert "reading" not in wf.blankable_reasons_for_sitting(absent_err["id"])
    res_err = wf.bulk_save_final_bands([absent_err["id"]], admin_id)
    assert res_err["saved"] == []
    assert len(res_err["skipped"]) == 1
    assert "Reading" in res_err["skipped"][0]["reason"]


def test_http_endpoints_expose_writing_labels_and_blankable_reasons(fake_db, wf, monkeypatch):
    from routers import admin_mock_exams, admin_mock_reviews

    admin_id = str(uuid4())
    exam = _exam(fake_db, reading=("mini", 13), writing=("task2", None))
    _sit, rv = _seed_sitting_and_review(fake_db, exam, admin_id)

    async def _fake_admin(_auth):
        return {"id": admin_id}

    monkeypatch.setattr(admin_mock_exams, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_mock_reviews, "require_admin", _fake_admin)

    roster_out = asyncio.run(admin_mock_exams.roster(exam["id"], authorization="Bearer x"))
    assert roster_out["writing_labels"] == {"task1": "Task 2"}
    assert len(roster_out["roster"]) == 1

    detail_out = asyncio.run(admin_mock_reviews.get_review(rv["id"], authorization="Bearer x"))
    assert detail_out["writing_labels"] == {"task1": "Task 2"}
    assert detail_out["blankable_reasons"]["reading"] == "short_paper"
    assert detail_out["blankable_reasons"]["writing"] == "custom_writing"
