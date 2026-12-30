"""gói tải dữ liệu: phần Writing theo trang kết quả."""

from __future__ import annotations

import copy
import io
import json
import zipfile
from datetime import datetime, timezone

import pytest

from services import account_export as ex
from services.writing_band_consistency import sanitize_feedback_for_student

SENTINEL = "MARKER_1147_INTERNAL"
NOW = datetime(2026, 12, 27, 2, 0, tzinfo=timezone.utc)


def _base_essay(eid: str, status: str, **extra) -> dict:
    row = {
        "id": eid,
        "student_id": "stu-1",
        "task_type": "task2",
        "prompt_text": "Prompt",
        "prompt_image_url": None,
        "essay_text": "Essay body",
        "word_count": 250,
        "status": status,
        "created_at": "2026-12-20T00:00:00+00:00",
        "updated_at": "2026-12-20T01:00:00+00:00",
        "sitting_id": None,
        "review_mode": "teacher_review",
        "is_self_practice": False,
        "delivered_at": "2026-12-20T02:00:00+00:00" if status == "delivered" else None,
        "instructor_note": "Note" if status == "delivered" else SENTINEL,
        "grading_tier": "standard",
        "hide_subbands": False,
        "current_version": 2,
        "deleted_at": None,
        "admin_notes": SENTINEL,
        "admin_override": SENTINEL,
        "is_flagged": True,
        "flag_reasons": [SENTINEL],
        "flagged_at": SENTINEL,
        "paste_events": SENTINEL,
        "cost_usd": 9.99,
        "selected_model": SENTINEL,
        "future_unknown_col": SENTINEL,
    }
    row.update(extra)
    return row


def _fb(eid: str, version: int, overall: float, **extra) -> dict:
    row = {
        "id": f"fb-{eid}-{version}",
        "essay_id": eid,
        "version": version,
        "overall_band_score": overall,
        "band_main_criterion": overall,
        "band_coherence_cohesion": overall,
        "band_lexical_resource": overall,
        "band_grammatical_range": overall,
        "created_at": f"2026-12-20T0{version}:00:00+00:00",
        "feedback_json": {
            "overallBandScore": overall,
            "criteriaFeedback": {
                "mainCriterion": {"bandScore": overall, "summary": "Good"},
            },
            "aiContentAnalysis": {"raw": SENTINEL},
        },
        "model": SENTINEL,
        "cost_usd": 1.23,
        "admin_note": SENTINEL,
        "tokens_input": 100,
    }
    row.update(extra)
    return row


@pytest.mark.parametrize("status", ["pending", "grading", "graded", "reviewed", "failed"])
def test_non_delivered_essay_projection(status: str):
    data = {
        "writing_essays.student_id": [_base_essay("e1", status)],
        "writing_feedback.essay_id": [_fb("e1", 2, 6.5)],
    }
    left_out = ex.filter_writing_for_export(data)
    essays = data["writing_essays.student_id"]
    assert len(essays) == 1
    assert set(essays[0]) == ex._EXPORT_ESSAY_BASE_FIELDS
    assert data["writing_feedback.essay_id"] == []
    assert {"part": "writing", "essay_id": "e1", "reason": "results_not_published"} in left_out
    assert {"part": "writing", "reason": "internal_notes"} in left_out
    assert SENTINEL not in json.dumps(data, ensure_ascii=False)


def test_soft_deleted_delivered_essay_projection():
    data = {
        "writing_essays.student_id": [_base_essay("e-del", "delivered", deleted_at="2026-12-21T00:00:00+00:00")],
        "writing_feedback.essay_id": [_fb("e-del", 2, 7.0)],
    }
    left_out = ex.filter_writing_for_export(data)
    assert set(data["writing_essays.student_id"][0]) == ex._EXPORT_ESSAY_BASE_FIELDS
    assert data["writing_feedback.essay_id"] == []
    assert {"part": "writing", "essay_id": "e-del", "reason": "results_not_published"} in left_out


def test_delivered_keeps_current_version_and_matches_shared_sanitizer():
    fb_v1 = _fb("e-ok", 1, 5.5)
    fb_v2 = _fb("e-ok", 2, 7.0)
    fb_v3 = _fb("e-ok", 3, 8.0)
    data = {
        "writing_essays.student_id": [
            _base_essay("e-ok", "delivered", current_version=2, hide_subbands=False),
            _base_essay("e-hide", "delivered", current_version=2, hide_subbands=True),
            _base_essay("e-miss", "delivered", current_version=9),
        ],
        "writing_feedback.essay_id": [fb_v1, copy.deepcopy(fb_v2), fb_v3, _fb("e-hide", 2, 6.5), _fb("e-miss", 1, 6.0)],
    }
    left_out = ex.filter_writing_for_export(data)

    for row in data["writing_essays.student_id"]:
        assert set(row) == ex._EXPORT_ESSAY_DELIVERED_FIELDS
        assert "future_unknown_col" not in row

    fb_out = {r["essay_id"]: r for r in data["writing_feedback.essay_id"]}
    assert set(fb_out) == {"e-ok", "e-hide"}

    expected_ok = {
        k: v
        for k, v in sanitize_feedback_for_student(fb_v2, hide_scores=False).items()
        if k in ex._EXPORT_FEEDBACK_FIELDS
    }
    assert fb_out["e-ok"] == expected_ok
    assert set(fb_out["e-ok"]) == ex._EXPORT_FEEDBACK_FIELDS
    assert "aiContentAnalysis" not in fb_out["e-ok"]["feedback_json"]

    expected_hide = {
        k: v
        for k, v in sanitize_feedback_for_student(_fb("e-hide", 2, 6.5), hide_scores=True).items()
        if k in ex._EXPORT_FEEDBACK_FIELDS
    }
    assert fb_out["e-hide"] == expected_hide
    assert "overall_band_score" not in fb_out["e-hide"]
    assert "band_main_criterion" not in fb_out["e-hide"]
    assert {"part": "writing", "essay_id": "e-miss", "reason": "results_not_published"} in left_out
    assert SENTINEL not in json.dumps(data, ensure_ascii=False)


def test_internal_tables_columns_and_mock_review_projection():
    data = {
        "mock_exam_sittings.user_id": [
            {"id": "sit-pub", "user_id": "u1", "status": "released", "sealed": False},
            {"id": "sit-void", "user_id": "u1", "status": "void", "sealed": True},
        ],
        "mock_exam_reviews.sitting_id": [
            {
                "id": "rev-1",
                "sitting_id": "sit-pub",
                "final_bands": {"overall": 7.0},
                "examiner_comment_vi": "Tot",
                "per_skill_notes": {"writing": "ok", "writing_timing": SENTINEL},
                "retest_flags": [],
                "released_at": "2026-12-20T00:00:00+00:00",
                "created_at": "2026-12-20T00:00:00+00:00",
                "ai_draft": SENTINEL,
                "claimed_by": SENTINEL,
                "released_by": SENTINEL,
            }
        ],
        "writing_essays.student_id": [
            _base_essay("e-pub-graded", "graded", sitting_id="sit-pub"),
            _base_essay("e-void-graded", "graded", sitting_id="sit-void"),
        ],
        "writing_feedback.essay_id": [
            _fb("e-pub-graded", 2, 7.0),
            _fb("e-void-graded", 2, 6.0),
        ],
        "writing_jobs.essay_id": [{"id": "j1", "essay_id": "e-pub-graded", "error": SENTINEL}],
        "writing_grade_ratings.essay_id": [{"id": "g1", "essay_id": "e-pub-graded", "note": SENTINEL}],
        "instructor_reviews.essay_id": [{"id": "ir1", "essay_id": "e-pub-graded", "note": SENTINEL}],
        "essay_regrade_requests.student_id": [{"id": "rr1", "student_id": "stu-1", "admin_id": SENTINEL, "reason": "recheck"}],
        "students.user_id": [{
            "id": "stu-1",
            "user_id": "u1",
            "full_name": "Hoc vien",
            "persona_notes": SENTINEL,
            "is_flagged": True,
            "flag_count": 2,
            "flag_reasons": [SENTINEL],
            "flagged_at": SENTINEL,
            "is_under_review": True,
            "last_flagged_at": SENTINEL,
            "current_band_estimate": 6.5,
            "archived_by": SENTINEL,
            "archive_reason": SENTINEL,
            "created_by": SENTINEL,
        }],
        "course_writing_submissions.student_id": [{"id": "cws-1", "score": 80}],
        "kp_evidence.user_id": [{"id": "kp-1", "context": {}}],
        "class_assignment_items.student_id": [{"id": "cai-1", "skill": "writing", "score": None}],
    }

    mock_left_out = ex.withhold_sealed_mock(data, [])
    writing_left_out = ex.filter_writing_for_export(data)

    assert "writing_jobs.essay_id" not in data
    assert "writing_grade_ratings.essay_id" not in data
    assert "instructor_reviews.essay_id" not in data
    assert data["writing_feedback.essay_id"] == []
    assert data["essay_regrade_requests.student_id"] == [{"id": "rr1", "student_id": "stu-1", "reason": "recheck"}]
    assert data["students.user_id"] == [{"id": "stu-1", "user_id": "u1", "full_name": "Hoc vien"}]
    assert data["course_writing_submissions.student_id"] == [{"id": "cws-1", "score": 80}]
    assert data["kp_evidence.user_id"] == [{"id": "kp-1", "context": {}}]
    assert data["class_assignment_items.student_id"] == [{"id": "cai-1", "skill": "writing", "score": None}]

    rev = data["mock_exam_reviews.sitting_id"][0]
    assert set(rev) == ex._EXPORT_MOCK_REVIEW_FIELDS
    assert rev["per_skill_notes"] == {"writing": "ok"}

    blob = ex.build_zip(data, {}, {}, mock_left_out + writing_left_out, now=NOW, max_bytes=10_000_000)
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        for name in zf.namelist():
            content = zf.read(name).decode("utf-8")
            assert SENTINEL not in content, name
        manifest = json.loads(zf.read("manifest.json"))
        assert {"part": "writing", "essay_id": "e-pub-graded", "reason": "results_not_published"} in manifest["left_out"]
        assert {"part": "writing", "essay_id": "e-void-graded", "reason": "results_not_published"} in manifest["left_out"]
        assert {"part": "writing", "reason": "internal_notes"} in manifest["left_out"]
