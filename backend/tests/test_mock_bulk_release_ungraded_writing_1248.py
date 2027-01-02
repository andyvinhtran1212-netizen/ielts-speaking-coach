"""Mục 1248 · D-1640 — Bulk finalize & roster writing_pending for unfinished Writing.

Verifies (zero source-reading assertions, TESTPOLICY-0057 compliant):
- Single Task 2 exam across essay states: pending, graded, failed, reviewed, grading_skipped_at
- Full 2-task exam: Task 1 reviewed + Task 2 pending/failed only names Task 2
- Two Task 1 prompts exam: uses dynamic labels Task 1A / Task 1B from _writing_labels
- Unpromoted writing_submission text (exam has task, no essay row) skips with exact copy;
  blank/whitespace text is ignored; unconfigured slot text is ignored
- Exemptions: retake without Writing, writing_not_applicable_at, needs_retest
- Single save_final_bands keeps allowing blank Writing band (unchanged gate)
- Read failure on writing_essays: bulk_save_final_bands skips safely without leaking internals;
  roster_response still returns roster rows with writing_pending=None
- Roster reads writing_essays in a single batch query for the whole class
"""
from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_custom_combo_1235 import _exam
from tests.test_mock_exam_workflow import fake_db, svc, wf  # noqa: F401


def _seed_student_review(
    fake,
    exam,
    admin_id: str,
    *,
    name: str = "An",
    status: str = "claimed",
    l_score: int = 30,
    l_band: float = 7.0,
    r_score: int = 30,
    r_band: float = 7.0,
    essays: tuple[dict | None, dict | None] = (None, None),
    writing_submission: dict | None = None,
    ai_draft: dict | None = None,
    assigned_skills: list[str] | None = None,
    needs_retest: bool = False,
    writing_not_applicable_at: str | None = None,
):
    uid = str(uuid4())
    sid = str(uuid4())
    rid = str(uuid4())
    fake.seed("users", {"id": uid, "display_name": name, "email": f"{uid[:6]}@x.test"})
    ra_id = str(uuid4())
    la_id = str(uuid4())
    fake.seed("reading_test_attempts", {
        "id": ra_id, "user_id": uid, "test_id": exam["reading_test_id"],
        "status": "submitted", "score": r_score, "band_estimate": r_band,
        "grading_details": [{"q_num": i, "user_answer": "a"} for i in range(1, 41)],
    })
    fake.seed("listening_test_attempts", {
        "id": la_id, "user_id": uid, "test_id": exam["listening_test_id"],
        "status": "submitted", "score": l_score, "band_estimate": l_band,
        "grading_details": [{"q_num": i, "user_answer": "a"} for i in range(1, 41)],
    })
    essay_ids: list[str | None] = [None, None]
    for idx, essay in enumerate(essays):
        if essay is not None:
            eid = str(uuid4())
            essay_ids[idx] = eid
            fake.seed("writing_essays", {
                "id": eid,
                "status": "reviewed",
                "deleted_at": None,
                "grading_skipped_at": None,
                **essay,
            })
    sitting = {
        "id": sid,
        "mock_exam_id": exam["id"],
        "user_id": uid,
        "status": "all_submitted",
        "listening_attempt_id": la_id,
        "reading_attempt_id": ra_id,
        "essay_task1_id": essay_ids[0],
        "essay_task2_id": essay_ids[1],
        "speaking_session_ids": [],
        "writing_submission": writing_submission or {},
        "assigned_skills": assigned_skills,
        "needs_retest": needs_retest,
        "writing_not_applicable_at": writing_not_applicable_at,
    }
    review = {
        "id": rid,
        "sitting_id": sid,
        "status": status,
        "claimed_by": admin_id,
        "ai_draft": ai_draft if ai_draft is not None else {
            "listening": {"band": l_band},
            "reading": {"band": r_band},
        },
        "final_bands": {},
        "per_skill_notes": {},
        "retest_flags": {},
        "created_at": "2026-12-28T00:00:00+00:00",
    }
    fake.seed("mock_exam_sittings", sitting)
    fake.seed("mock_exam_reviews", review)
    return sitting, review


def _skip_map(out: dict) -> dict[str, str]:
    return {row["sitting_id"]: row["reason"] for row in out["skipped"]}


def test_single_task2_exam_states_and_single_save_unchanged(fake_db, wf):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))
    s_pending, r_pending = _seed_student_review(
        fake_db, exam, admin, name="Pending",
        essays=(None, {"status": "pending"}),
    )
    s_graded, _ = _seed_student_review(
        fake_db, exam, admin, name="Graded",
        essays=(None, {"status": "graded"}),
    )
    s_failed, _ = _seed_student_review(
        fake_db, exam, admin, name="Failed",
        essays=(None, {"status": "failed"}),
    )
    s_reviewed, _ = _seed_student_review(
        fake_db, exam, admin, name="Reviewed",
        essays=(None, {"status": "reviewed"}),
        writing_submission={"task2": {"text": "essay text", "word_count": 260}},
    )
    s_skipped, _ = _seed_student_review(
        fake_db, exam, admin, name="Skipped",
        essays=(None, {"status": "pending", "grading_skipped_at": "2026-12-28T00:00:00+00:00"}),
    )

    out = wf.bulk_save_final_bands(
        [s_pending["id"], s_graded["id"], s_failed["id"], s_reviewed["id"], s_skipped["id"]],
        admin,
    )
    assert set(out["saved"]) == {s_reviewed["id"], s_skipped["id"]}
    reasons = _skip_map(out)
    for sid in (s_pending["id"], s_graded["id"], s_failed["id"]):
        assert reasons[sid] == (
            "Writing chưa duyệt xong (Task 2). Chấm và duyệt trước, "
            "hoặc mở bài này để chốt không có band Writing."
        )

    roster_by_id = {r["sitting_id"]: r for r in wf.roster_response(exam["id"])["roster"]}
    assert roster_by_id[s_pending["id"]]["writing_pending"] == [
        {"label": "Task 2", "essay_id": s_pending["essay_task2_id"], "can_skip": True},
    ]
    assert roster_by_id[s_graded["id"]]["writing_pending"] == [
        {"label": "Task 2", "essay_id": s_graded["essay_task2_id"], "can_skip": False},
    ]
    assert roster_by_id[s_failed["id"]]["writing_pending"] == [
        {"label": "Task 2", "essay_id": s_failed["essay_task2_id"], "can_skip": False},
    ]
    assert roster_by_id[s_reviewed["id"]]["writing_pending"] == []
    assert roster_by_id[s_skipped["id"]]["writing_pending"] == []

    # Single-student save_final_bands still lets examiner leave Writing blank.
    saved_one = wf.save_final_bands(
        r_pending["id"], admin, {"listening": 7.0, "reading": 7.0, "writing": None},
    )
    assert saved_one["status"] == "reviewed"
    assert saved_one["final_bands"].get("writing") is None


def test_two_task_and_two_task1_dynamic_labels(fake_db, wf):
    admin = str(uuid4())
    # Standard Task 1 + Task 2: Task 1 reviewed, Task 2 pending -> only Task 2 named.
    exam_std = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=("task1_academic", "task2"))
    s_std, _ = _seed_student_review(
        fake_db, exam_std, admin, name="Std",
        essays=({"status": "reviewed"}, {"status": "pending"}),
    )
    out_std = wf.bulk_save_final_bands([s_std["id"]], admin)
    assert out_std["saved"] == []
    assert "(Task 2)" in _skip_map(out_std)[s_std["id"]]
    assert "Task 1" not in _skip_map(out_std)[s_std["id"]]
    assert wf.roster_response(exam_std["id"])["roster"][0]["writing_pending"] == [
        {"label": "Task 2", "essay_id": s_std["essay_task2_id"], "can_skip": True},
    ]

    # Two Task 1 prompts: labels must be Task 1A / Task 1B from _writing_labels.
    exam_dup = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=("task1_academic", "task1_general"))
    s_dup_b, _ = _seed_student_review(
        fake_db, exam_dup, admin, name="DupB",
        essays=({"status": "reviewed"}, {"status": "failed"}),
    )
    s_dup_both, _ = _seed_student_review(
        fake_db, exam_dup, admin, name="DupBoth",
        essays=({"status": "pending"}, {"status": "grading"}),
    )
    out_dup = wf.bulk_save_final_bands([s_dup_b["id"], s_dup_both["id"]], admin)
    assert out_dup["saved"] == []
    reasons = _skip_map(out_dup)
    assert "(Task 1B)" in reasons[s_dup_b["id"]]
    assert "Task 2" not in reasons[s_dup_b["id"]]
    assert "(Task 1A, Task 1B)" in reasons[s_dup_both["id"]]

    roster_by_id = {r["sitting_id"]: r for r in wf.roster_response(exam_dup["id"])["roster"]}
    assert roster_by_id[s_dup_b["id"]]["writing_pending"] == [
        {"label": "Task 1B", "essay_id": s_dup_b["essay_task2_id"], "can_skip": False},
    ]
    assert roster_by_id[s_dup_both["id"]]["writing_pending"] == [
        {"label": "Task 1A", "essay_id": s_dup_both["essay_task1_id"], "can_skip": True},
        {"label": "Task 1B", "essay_id": s_dup_both["essay_task2_id"], "can_skip": False},
    ]


def test_unpromoted_writing_text_and_blank_task(fake_db, wf):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))
    s_text, _ = _seed_student_review(
        fake_db, exam, admin, name="Unpromoted",
        writing_submission={"task2": {"text": "Some submitted essay content."}},
    )
    s_blank, _ = _seed_student_review(
        fake_db, exam, admin, name="Blank",
        writing_submission={"task2": {"text": "   \n\t  "}},
    )
    s_unconfigured_slot, _ = _seed_student_review(
        fake_db, exam, admin, name="ExtraSlot",
        writing_submission={"task1": {"text": "Stray task1 text on task2-only exam"}},
    )

    out = wf.bulk_save_final_bands([s_text["id"], s_blank["id"], s_unconfigured_slot["id"]], admin)
    assert set(out["saved"]) == {s_blank["id"], s_unconfigured_slot["id"]}
    assert _skip_map(out)[s_text["id"]] == (
        "Bài Task 2 đã nộp nhưng chưa vào danh sách chấm. "
        "Hệ thống đang tự tạo lại, chờ vài phút rồi tải lại bảng, hoặc mở bài này để chốt không có band Writing."
    )

    roster_by_id = {r["sitting_id"]: r for r in wf.roster_response(exam["id"])["roster"]}
    assert roster_by_id[s_text["id"]]["writing_pending"] == [
        {"label": "Task 2", "essay_id": None, "can_skip": False},
    ]
    assert roster_by_id[s_blank["id"]]["writing_pending"] == []
    assert roster_by_id[s_unconfigured_slot["id"]]["writing_pending"] == []


def test_exemptions_retake_na_needs_retest(fake_db, wf):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))
    s_retake, _ = _seed_student_review(
        fake_db, exam, admin, name="Retake",
        assigned_skills=["listening", "reading"],
        essays=(None, {"status": "pending"}),
        writing_submission={"task2": {"text": "ignored"}},
    )
    s_na, _ = _seed_student_review(
        fake_db, exam, admin, name="NA",
        writing_not_applicable_at="2026-12-28T00:00:00+00:00",
        essays=(None, {"status": "pending"}),
    )
    s_retest, _ = _seed_student_review(
        fake_db, exam, admin, name="Retest",
        needs_retest=True,
        essays=(None, {"status": "pending"}),
    )

    out = wf.bulk_save_final_bands([s_retake["id"], s_na["id"], s_retest["id"]], admin)
    assert set(out["saved"]) == {s_retake["id"], s_na["id"], s_retest["id"]}
    roster_by_id = {r["sitting_id"]: r for r in wf.roster_response(exam["id"])["roster"]}
    assert roster_by_id[s_retake["id"]]["writing_pending"] == []
    assert roster_by_id[s_na["id"]]["writing_pending"] == []
    assert roster_by_id[s_retest["id"]]["writing_pending"] == []


def test_writing_read_failure_fails_closed_without_leaking_error_and_roster_batches(fake_db, wf, monkeypatch):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))
    s1, _ = _seed_student_review(fake_db, exam, admin, name="One", essays=(None, {"status": "pending"}))
    s2, _ = _seed_student_review(fake_db, exam, admin, name="Two", essays=(None, {"status": "reviewed"}))

    real_table = fake_db.table
    essay_queries = 0

    def _counting_table(name: str):
        nonlocal essay_queries
        if name == "writing_essays":
            essay_queries += 1
        return real_table(name)

    monkeypatch.setattr(wf.supabase_admin, "table", _counting_table)
    res = wf.roster_response(exam["id"])
    assert len(res["roster"]) == 2
    assert essay_queries == 1  # single batch read for the whole class

    def _boom_table(name: str):
        if name == "writing_essays":
            raise RuntimeError("SECRET_INTERNAL_PG_TOKEN_12345")
        return real_table(name)

    monkeypatch.setattr(wf.supabase_admin, "table", _boom_table)
    out = wf.bulk_save_final_bands([s1["id"], s2["id"]], admin)
    assert out["saved"] == []
    for reason in _skip_map(out).values():
        assert reason == "Chưa kiểm được bài Writing. Bấm lại sau."
        assert "SECRET_INTERNAL_PG_TOKEN_12345" not in reason

    res_fail = wf.roster_response(exam["id"])
    assert len(res_fail["roster"]) == 2
    assert all(row["writing_pending"] is None for row in res_fail["roster"])
