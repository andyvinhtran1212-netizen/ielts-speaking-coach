"""Mục 1002 · D-1286 (Điểm 2 / kho 225): zero required skills yields Vietnamese error."""

from __future__ import annotations

import pytest

from services import essay_service, mock_review_workflow as mrw
from tests.test_mock_bulk_bands_reads_985 import _ADMIN_1, _CountingDB, _uid


def test_compute_overall_zero_skills_raises_vietnamese_validation_error():
    with pytest.raises(mrw.ValidationError, match="không có kỹ năng nào phải chấm"):
        mrw.compute_overall({}, ())


def test_bulk_save_final_bands_skips_zero_skill_sitting_with_vietnamese_reason(monkeypatch):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    exam_id = _uid(90, 1)
    sid = _uid(91, 1)
    rid = _uid(92, 1)
    db = _CountingDB(
        {
            "mock_exams": [
                {
                    "id": exam_id,
                    "exam_mode": "full",
                    "speaking_topic_set": None,
                    "listening_test_id": None,
                    "reading_test_id": None,
                    "is_open": False,
                    "writing_started_at": None,
                }
            ],
            "mock_exam_sittings": [
                {
                    "id": sid,
                    "mock_exam_id": exam_id,
                    "assigned_skills": [],
                    "writing_not_applicable_at": None,
                    "listening_attempt_id": None,
                    "reading_attempt_id": None,
                    "essay_task1_id": None,
                    "essay_task2_id": None,
                }
            ],
            "mock_exam_reviews": [
                {
                    "id": rid,
                    "sitting_id": sid,
                    "status": "claimed",
                    "claimed_by": _ADMIN_1,
                    "ai_draft": {},
                    "final_bands": {},
                    "per_skill_notes": {},
                }
            ],
            "listening_test_attempts": [],
            "reading_test_attempts": [],
            "writing_feedback_current": [],
            "writing_essays": [],
        }
    )
    monkeypatch.setattr(mrw, "supabase_admin", db)
    monkeypatch.setattr(mrw, "_required_skills", lambda *_a, **_k: ())

    out = mrw.bulk_save_final_bands([sid], _ADMIN_1)
    assert out["saved"] == []
    assert out["skipped"] == [
        {"sitting_id": sid, "reason": "Bài thi này không có kỹ năng nào phải chấm."}
    ]
