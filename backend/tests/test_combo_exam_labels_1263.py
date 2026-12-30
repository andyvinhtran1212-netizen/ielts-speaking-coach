"""Behavioral tests for Mục 1263 · D-1657 Commit 1 (backend pacing writing_labels).

Reuses the real `sitting_pacing` service and `FakeSupabase` fixture from
`test_mock_live_monitor.py`. Zero source-reading regexes (TESTPOLICY-0057).
"""

from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_live_monitor import (  # noqa: F401
    _seed_exam,
    _seed_sitting,
    _seed_student,
    fake_db,
    svc,
)


def _seed_prompt(fake_db, task_type: str) -> str:
    pid = str(uuid4())
    fake_db.seed(
        "writing_prompts",
        {
            "id": pid,
            "title": f"Prompt {task_type}",
            "task_type": task_type,
            "prompt_text": "Sample prompt text for 1263 pacing labels test.",
        },
    )
    return pid


@pytest.mark.parametrize(
    ("slot1_type", "slot2_type", "expected_labels"),
    [
        ("task1_academic", "task2", {"task1": "Task 1", "task2": "Task 2"}),
        ("task2", None, {"task1": "Task 2"}),
        ("task1_academic", "task1_general", {"task1": "Task 1A", "task2": "Task 1B"}),
        ("task2", "task1_academic", {"task1": "Task 2", "task2": "Task 1"}),
    ],
)
def test_sitting_pacing_emits_exam_writing_labels_by_prompt_type(
    fake_db, svc, slot1_type, slot2_type, expected_labels
):
    cohort = str(uuid4())
    p1 = _seed_prompt(fake_db, slot1_type) if slot1_type else None
    p2 = _seed_prompt(fake_db, slot2_type) if slot2_type else None
    exam = _seed_exam(fake_db, cohort_id=cohort)
    fake_db.table("mock_exams").update(
        {"writing_task1_prompt_id": p1, "writing_task2_prompt_id": p2}
    ).eq("id", exam["id"]).execute()
    uid = _seed_student(fake_db, cohort, "Minh")
    sitting = _seed_sitting(
        fake_db,
        exam,
        uid,
        writing_submission={
            "task1": {"word_count": 180, "submitted_at": "2026-12-28T03:00:00Z"},
            "task2": {"word_count": 0 if p2 is None else 250, "submitted_at": None if p2 is None else "2026-12-28T03:10:00Z"},
        },
    )

    out = svc.sitting_pacing(sitting["id"])
    assert out["writing_labels"] == expected_labels
    assert "writing" in out["sections"]


def test_sitting_pacing_omits_writing_labels_when_no_writing_section(fake_db, svc):
    cohort = str(uuid4())
    exam = _seed_exam(fake_db, cohort_id=cohort)
    fake_db.table("mock_exams").update(
        {"exam_mode": "retake", "writing_task1_prompt_id": None, "writing_task2_prompt_id": None}
    ).eq("id", exam["id"]).execute()
    uid = _seed_student(fake_db, cohort, "Lan")
    sitting = _seed_sitting(fake_db, exam, uid, assigned_skills=["listening"])

    out = svc.sitting_pacing(sitting["id"])
    assert "writing" not in out["sections"]
    assert out["writing_labels"] == {}
