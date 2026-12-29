"""Mục 1252 · D-1648 — Inline skip-grading metadata & release_results hint.

Verifies (zero source-reading assertions, TESTPOLICY-0057 compliant):
- `can_skip` is True ONLY when promoted essay is `pending`, not already skipped,
  and below word minimum per `mock_exam_service.writing_meets_min_words`.
- Enough-words pending essay (including punctuation-free word recount vs stale
  word_count), grading/graded/failed, already-skipped, and unpromoted text all
  produce `can_skip=False`.
- Dynamic labels from `_writing_labels` (`Task 1A` / `Task 1B`) are preserved.
- `release_results` appends `"Bài dưới số từ tối thiểu thì có thể bấm Bỏ qua chấm."`
  IFF at least one blocking essay has `can_skip=True`.
- After `skip_mock_writing_grading` succeeds on a short essay, `bulk_save_final_bands`
  succeeds and leaves Writing band blank.
"""
from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_bulk_release_ungraded_writing_1248 import _seed_student_review
from tests.test_mock_custom_combo_1235 import _exam
from tests.test_mock_exam_workflow import fake_db, svc, wf  # noqa: F401


def _words(n: int) -> str:
    return " ".join(f"word{i}" for i in range(n))


def test_roster_writing_pending_can_skip_matrix(fake_db, wf):
    admin = str(uuid4())
    exam = _exam(
        fake_db,
        listening=("academic", 40),
        reading=("academic", 40),
        writing=("task1_academic", "task2"),
    )

    s_short, _ = _seed_student_review(
        fake_db, exam, admin, name="Short",
        essays=(
            {"status": "pending", "task_type": "task1_academic", "essay_text": _words(149), "word_count": 149},
            {"status": "pending", "task_type": "task2", "essay_text": _words(250), "word_count": 250},
        ),
    )
    # Stale high word_count must still be recounted from essay_text via writing_meets_min_words.
    s_stale_wc, _ = _seed_student_review(
        fake_db, exam, admin, name="StaleCount",
        essays=(
            {"status": "pending", "task_type": "task1_academic", "essay_text": _words(40), "word_count": 200},
            {"status": "reviewed"},
        ),
    )
    s_states, _ = _seed_student_review(
        fake_db, exam, admin, name="InFlight",
        essays=(
            {"status": "grading", "task_type": "task1_academic", "essay_text": _words(20), "word_count": 20},
            {"status": "graded", "task_type": "task2", "essay_text": _words(20), "word_count": 20},
        ),
    )
    s_failed, _ = _seed_student_review(
        fake_db, exam, admin, name="Failed",
        essays=(
            {"status": "failed", "task_type": "task1_academic", "essay_text": _words(20), "word_count": 20},
            {"status": "reviewed"},
        ),
    )
    s_skipped, _ = _seed_student_review(
        fake_db, exam, admin, name="Skipped",
        essays=(
            {"status": "pending", "task_type": "task1_academic", "essay_text": _words(20), "word_count": 20, "grading_skipped_at": "2026-12-28T00:00:00+00:00"},
            {"status": "reviewed"},
        ),
    )
    s_unpromoted, _ = _seed_student_review(
        fake_db, exam, admin, name="Unpromoted",
        writing_submission={"task2": {"text": _words(10)}},
    )

    roster_by_id = {r["sitting_id"]: r for r in wf.roster_response(exam["id"])["roster"]}
    assert roster_by_id[s_short["id"]]["writing_pending"] == [
        {"label": "Task 1", "essay_id": s_short["essay_task1_id"], "can_skip": True},
        {"label": "Task 2", "essay_id": s_short["essay_task2_id"], "can_skip": False},
    ]
    assert roster_by_id[s_stale_wc["id"]]["writing_pending"] == [
        {"label": "Task 1", "essay_id": s_stale_wc["essay_task1_id"], "can_skip": True},
    ]
    assert roster_by_id[s_states["id"]]["writing_pending"] == [
        {"label": "Task 1", "essay_id": s_states["essay_task1_id"], "can_skip": False},
        {"label": "Task 2", "essay_id": s_states["essay_task2_id"], "can_skip": False},
    ]
    assert roster_by_id[s_failed["id"]]["writing_pending"] == [
        {"label": "Task 1", "essay_id": s_failed["essay_task1_id"], "can_skip": False},
    ]
    assert roster_by_id[s_skipped["id"]]["writing_pending"] == []
    assert roster_by_id[s_unpromoted["id"]]["writing_pending"] == [
        {"label": "Task 2", "essay_id": None, "can_skip": False},
    ]


def test_release_results_hint_only_when_can_skip(fake_db, wf):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))

    _, r_short = _seed_student_review(
        fake_db, exam, admin, name="Short", status="reviewed",
        essays=(None, {"status": "pending", "task_type": "task2", "essay_text": _words(50), "word_count": 50}),
    )
    fake_db.table("mock_exam_reviews").update(
        {"final_bands": {"listening": 7.0, "reading": 7.0, "writing": 5.5, "overall": 6.5}},
    ).eq("id", r_short["id"]).execute()

    with pytest.raises(wf.ConflictError) as exc_short:
        wf.release_results(r_short["id"], admin)
    assert "Task 2" in str(exc_short.value)
    assert "Bài dưới số từ tối thiểu thì có thể bấm Bỏ qua chấm." in str(exc_short.value)

    _, r_long = _seed_student_review(
        fake_db, exam, admin, name="Long", status="reviewed",
        essays=(None, {"status": "pending", "task_type": "task2", "essay_text": _words(260), "word_count": 260}),
    )
    fake_db.table("mock_exam_reviews").update(
        {"final_bands": {"listening": 7.0, "reading": 7.0, "writing": 6.0, "overall": 6.5}},
    ).eq("id", r_long["id"]).execute()

    with pytest.raises(wf.ConflictError) as exc_long:
        wf.release_results(r_long["id"], admin)
    assert "Task 2" in str(exc_long.value)
    assert "Bỏ qua chấm" not in str(exc_long.value)

    _, r_grading = _seed_student_review(
        fake_db, exam, admin, name="Grading", status="reviewed",
        essays=(None, {"status": "grading", "task_type": "task2", "essay_text": _words(50), "word_count": 50}),
    )
    fake_db.table("mock_exam_reviews").update(
        {"final_bands": {"listening": 7.0, "reading": 7.0, "writing": 5.5, "overall": 6.5}},
    ).eq("id", r_grading["id"]).execute()

    with pytest.raises(wf.ConflictError) as exc_grading:
        wf.release_results(r_grading["id"], admin)
    assert "Task 2" in str(exc_grading.value)
    assert "Bỏ qua chấm" not in str(exc_grading.value)


def test_skip_short_essay_then_bulk_finalize_leaves_writing_blank(fake_db, svc, wf):
    admin = str(uuid4())
    exam = _exam(fake_db, listening=("academic", 40), reading=("academic", 40), writing=(None, "task2"))
    s_short, r_short = _seed_student_review(
        fake_db, exam, admin, name="Short", status="claimed",
        essays=(None, {"status": "pending", "task_type": "task2", "essay_text": _words(30), "word_count": 30}),
    )
    # skip_mock_writing_grading checks sitting_id on the writing_essays row.
    fake_db.table("writing_essays").update({"sitting_id": s_short["id"]}).eq(
        "id", s_short["essay_task2_id"],
    ).execute()

    before = wf.bulk_save_final_bands([s_short["id"]], admin)
    assert before["saved"] == []
    assert before["skipped"][0]["sitting_id"] == s_short["id"]

    skipped = svc.skip_mock_writing_grading(s_short["essay_task2_id"], admin_id=admin)
    assert skipped["grading_skipped"] is True

    after = wf.bulk_save_final_bands([s_short["id"]], admin)
    assert after["saved"] == [s_short["id"]]
    assert after["skipped"] == []

    updated_review = wf.get_review(r_short["id"])
    assert updated_review["status"] == "reviewed"
    assert updated_review["final_bands"].get("writing") is None
