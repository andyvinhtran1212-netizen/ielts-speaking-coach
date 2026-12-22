"""Tests for WR-HIDE-SCORES-BACKEND-1 (#525 / D-614).

Verifies that delivered Writing essays with ``hide_subbands=True`` do not leak
attained band scores via the student detail API or student Word export, while
leaving stored source objects, non-hidden essays, instructor notes, and admin
exports unchanged.
"""

from __future__ import annotations

import copy
import io
import json

from docx import Document

from models.writing_feedback import WritingFeedback
from routers import writing_student as ws_module
from services.gemini_writing_grader import GeminiWritingGrader
from services.writing_band_consistency import (
    _HIDDEN_SCORE_SUMMARY_FALLBACK,
    redact_hidden_scores_for_student,
    strip_attained_band_sentences,
)
from services.writing_word_exporter import render_essay_to_docx
from tests.test_writing_student import _ESSAY_ID, _patch, _run, _student_row


def _rich_feedback_json(*, summary: str) -> dict:
    return {
        "overallBandScore": 6.5,
        "overallBandScoreSummary": summary,
        "bandTrajectoryAnalysis": {
            "current_band": 6.5,
            "average_last_5": 6.0,
            "trend_explanation": "Bài này đạt band 6.5, cao hơn mức trung bình 5 bài gần nhất (6).",
            "next_target": "Mục tiêu tiếp theo là band 7.0.",
        },
        "keyTakeaways": {
            "strengths": ["Bố cục rõ ràng."],
            "areasForImprovement": ["Mở rộng ví dụ."],
        },
        "criteriaFeedback": {
            "mainCriterion": {"title": "Task Response", "explanation": "Rõ ý.", "feedback": "Khá.", "bandScore": 6},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "Mạch lạc.", "feedback": "Ổn.", "bandScore": 7},
            "lexicalResource": {"title": "Lexical Resource", "explanation": "Từ vựng cơ bản.", "feedback": "Cần thêm collocation.", "bandScore": 6},
            "grammaticalRange": {"title": "Grammatical Range", "explanation": "Ít lỗi.", "feedback": "Đa dạng hơn.", "bandScore": 7},
        },
        "mistakeAnalysis": [],
        "improvedEssay": "Improved version.",
    }


def _fb_row(*, summary: str, as_json_str: bool = False) -> dict:
    fj = _rich_feedback_json(summary=summary)
    return {
        "feedback_json": json.dumps(fj, ensure_ascii=False) if as_json_str else fj,
        "overall_band_score": 6.5,
        "band_main_criterion": 6.5,
        "band_coherence_cohesion": 6.5,
        "band_lexical_resource": 6.0,
        "band_grammatical_range": 6.5,
        "created_at": "2026-12-22T10:00:00Z",
    }


def _essay_row(*, hide_subbands: bool, note: str | None = None) -> dict:
    return {
        "id": _ESSAY_ID,
        "task_type": "task1_academic",
        "prompt_text": "Describe the chart.",
        "essay_text": "The chart illustrates three trends.",
        "status": "delivered",
        "created_at": "2026-12-22T09:00:00Z",
        "delivered_at": "2026-12-22T10:00:00Z",
        "hide_subbands": hide_subbands,
        "instructor_note": note,
    }


def _docx_text(docx_bytes: bytes) -> str:
    doc = Document(io.BytesIO(docx_bytes))
    parts = [p.text for p in doc.paragraphs]
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                parts.append(cell.text)
    return "\n".join(parts)


# ── strip_attained_band_sentences ────────────────────────────────────


def test_strip_attained_band_sentences_keeps_qualitative_caveat_and_counts():
    caveat = GeminiWritingGrader._MISSING_IMAGE_CAVEAT
    raw = (
        f"{caveat}"
        "Bài viết đạt band 6.5. "
        "Overall 5.5. "
        "Overall 3 main points are well developed. "
        "Bố cục mạch lạc và dễ theo dõi."
    )
    cleaned = strip_attained_band_sentences(raw)
    assert caveat in cleaned
    assert "6.5" not in cleaned
    assert "5.5" not in cleaned
    assert "Overall 3 main points are well developed." in cleaned
    assert "Bố cục mạch lạc và dễ theo dõi." in cleaned


def test_strip_attained_band_sentences_fallback_when_nothing_left():
    assert strip_attained_band_sentences("Bài viết đạt band 6.5.") == _HIDDEN_SCORE_SUMMARY_FALLBACK
    assert strip_attained_band_sentences("Overall 5.5.") == _HIDDEN_SCORE_SUMMARY_FALLBACK
    assert strip_attained_band_sentences("Bài viết đạt band 0.0.") == _HIDDEN_SCORE_SUMMARY_FALLBACK
    assert strip_attained_band_sentences("") == ""
    assert strip_attained_band_sentences(None) == ""


def test_strip_attained_band_sentences_keeps_pure_target_advice():
    mixed = "Bài viết đạt band 6.0; để lên band 7.0 cần mở rộng ví dụ."
    assert strip_attained_band_sentences(mixed) == "Để lên band 7.0 cần mở rộng ví dụ."
    pure = "Mục tiêu tiếp theo là band 7.0."
    assert strip_attained_band_sentences(pure) == pure
    goal_only = "Cần mở rộng ví dụ để lên band 7."
    assert strip_attained_band_sentences(goal_only) == goal_only


def test_strip_attained_band_sentences_catches_r2_forms_and_splits_newlines():
    from services import essay_service

    for leaked in (
        "Bài viết của bạn được 6.5/9.",
        "Band điểm tổng thể: 6.5.",
        "Điểm tổng: 6,5.",
        "Bài đạt khoảng 6.5.",
        "Band 6.5 từ giám khảo AI.",
        "Bài nằm ở band 6 từ góc nhìn giám khảo.",
        "6.5/9 từ giám khảo",
        "Band 6 lỗi ngữ pháp nhiều.",
        "Band 6 errors remain.",
        "Bài đạt 6.5 từ giám khảo.",
    ):
        assert strip_attained_band_sentences(leaked) == _HIDDEN_SCORE_SUMMARY_FALLBACK, leaked
        assert essay_service._strip_band_claims(leaked, empty_fallback="EMPTY") == "EMPTY", leaked

    assert strip_attained_band_sentences("Overall Band Score: 6.5\nBố cục rõ.") == "Bố cục rõ."
    assert strip_attained_band_sentences("Điểm tổng: 6,5.\nCần mở rộng ví dụ.") == "Cần mở rộng ví dụ."
    # Non-band integer counts in num2 stay intact.
    for kept in (
        "Em đạt 3 ý chính rõ ràng.",
        "Bài được 4 đoạn",
        "Bạn đạt 2 ý chính",
        "Bài được 5 ví dụ tốt",
    ):
        assert strip_attained_band_sentences(kept) == kept, kept
        assert essay_service._strip_band_claims(kept, empty_fallback="EMPTY") == kept, kept


def test_get_my_essay_and_word_export_redact_takeaways_and_criteria_prose(monkeypatch):
    fb = _fb_row(summary="Overall Band Score: 6.5\nBố cục rõ.")
    fb["feedback_json"]["keyTakeaways"] = {
        "strengths": ["Bố cục rõ ràng.", "Bài viết của bạn được 6.5/9."],
        "areasForImprovement": ["Band điểm tổng thể: 6.5. Mở rộng ví dụ để lên band 7."],
    }
    fb["feedback_json"]["criteriaFeedback"]["mainCriterion"]["explanation"] = (
        "Điểm tổng: 6,5. Trả lời đúng trọng tâm."
    )
    fb["feedback_json"]["criteriaFeedback"]["mainCriterion"]["feedback"] = (
        "Bài đạt khoảng 6.5."
    )
    before = copy.deepcopy(fb)

    _patch(
        monkeypatch,
        students_data=[_student_row()],
        essays_data=[_essay_row(hide_subbands=True)],
        feedback_data=[fb],
    )
    student = _run(ws_module.get_current_student(authorization="Bearer x"))
    out = _run(ws_module.get_my_essay(_ESSAY_ID, student=student))
    fj = out["feedback"]["feedback_json"]
    assert fj["overallBandScoreSummary"] == "Bố cục rõ."
    assert fj["keyTakeaways"]["strengths"] == ["Bố cục rõ ràng."]
    assert fj["keyTakeaways"]["areasForImprovement"] == ["Mở rộng ví dụ để lên band 7."]
    assert fj["criteriaFeedback"]["mainCriterion"]["explanation"] == "Trả lời đúng trọng tâm."
    assert fj["criteriaFeedback"]["mainCriterion"]["feedback"] == ""
    assert "6.5" not in json.dumps(fj, ensure_ascii=False)
    assert "6,5" not in json.dumps(fj, ensure_ascii=False)
    assert {k: v for k, v in fb.items() if k != "band_source"} == before

    # Word export redacts keyTakeaways for hidden student export, keeps for admin & visible.
    word_fb = WritingFeedback(**fb["feedback_json"])
    student_bytes, _ = render_essay_to_docx(
        feedback=word_fb,
        essay_text="My essay.",
        prompt_text="Describe chart.",
        task_type="task1_academic",
        student_name="Test Student",
        student_code="S001",
        hide_scores=True,
        audience="student",
    )
    student_text = _docx_text(student_bytes)
    assert "6.5" not in student_text
    assert "6,5" not in student_text
    assert "Bố cục rõ ràng." in student_text
    assert "Mở rộng ví dụ để lên band 7." in student_text

    admin_bytes, _ = render_essay_to_docx(
        feedback=word_fb,
        essay_text="My essay.",
        prompt_text="Describe chart.",
        task_type="task1_academic",
        student_name="Test Student",
        student_code="S001",
        hide_scores=True,
        audience="admin",
    )
    assert "Bài viết của bạn được 6.5/9." in _docx_text(admin_bytes)


# ── redact_hidden_scores_for_student (pure, non-mutating) ────────────


def test_redact_hidden_scores_does_not_mutate_source_dict():
    source = _fb_row(summary="Bài viết đạt band 6.5. Overall 3 main points.")
    before = copy.deepcopy(source)

    redacted = redact_hidden_scores_for_student(source, hide_scores=True)

    assert source == before
    assert redacted is not source
    assert "overall_band_score" not in redacted
    for col in (
        "band_main_criterion",
        "band_coherence_cohesion",
        "band_lexical_resource",
        "band_grammatical_range",
    ):
        assert col not in redacted
    fj = redacted["feedback_json"]
    assert "overallBandScore" not in fj
    assert "bandTrajectoryAnalysis" not in fj
    for entry in fj["criteriaFeedback"].values():
        assert "bandScore" not in entry
        assert "title" in entry
    assert "6.5" not in fj["overallBandScoreSummary"]
    assert "Overall 3 main points." in fj["overallBandScoreSummary"]


def test_redact_hidden_scores_handles_list_criteria_and_json_string():
    source = _fb_row(summary="Overall 5.5. Bạn lập luận chặt chẽ.", as_json_str=True)
    loaded = json.loads(source["feedback_json"])
    loaded["criteriaFeedback"] = [
        {"title": "Task Response", "bandScore": 6.0, "band": 6.0, "explanation": "Rõ."}
    ]
    source["feedback_json"] = json.dumps(loaded, ensure_ascii=False)
    before = copy.deepcopy(source)

    redacted = redact_hidden_scores_for_student(source, hide_scores=True)
    assert source == before
    assert isinstance(redacted["feedback_json"], str)
    out_fj = json.loads(redacted["feedback_json"])
    assert "overallBandScore" not in out_fj
    assert "bandTrajectoryAnalysis" not in out_fj
    assert out_fj["criteriaFeedback"] == [{"title": "Task Response", "explanation": "Rõ."}]
    assert out_fj["overallBandScoreSummary"] == "Bạn lập luận chặt chẽ."


# ── API get_my_essay ─────────────────────────────────────────────────


def test_get_my_essay_hidden_scores_dict_and_string(monkeypatch):
    for as_str in (False, True):
        summary = (
            "Bài viết đạt band 6.5. Overall 5.5. "
            "Overall 3 main points are clear. Cần thêm ví dụ cụ thể."
        )
        fb = _fb_row(summary=summary, as_json_str=as_str)
        fb_snapshot = copy.deepcopy(fb)
        note = "Nhận xét riêng của giáo viên: em giữ nhịp viết tốt."

        _patch(
            monkeypatch,
            students_data=[_student_row()],
            essays_data=[_essay_row(hide_subbands=True, note=note)],
            feedback_data=[fb],
        )
        student = _run(ws_module.get_current_student(authorization="Bearer x"))
        out = _run(ws_module.get_my_essay(_ESSAY_ID, student=student))

        assert out["essay"]["hide_subbands"] is True
        assert out["instructor_note"] == note
        out_fb = out["feedback"]
        for col in (
            "overall_band_score",
            "band_main_criterion",
            "band_coherence_cohesion",
            "band_lexical_resource",
            "band_grammatical_range",
        ):
            assert col not in out_fb

        fj = json.loads(out_fb["feedback_json"]) if as_str else out_fb["feedback_json"]
        assert "overallBandScore" not in fj
        assert "bandTrajectoryAnalysis" not in fj
        for entry in fj["criteriaFeedback"].values():
            assert "bandScore" not in entry
        assert "6.5" not in fj["overallBandScoreSummary"]
        assert "5.5" not in fj["overallBandScoreSummary"]
        assert "Overall 3 main points are clear." in fj["overallBandScoreSummary"]
        assert "Cần thêm ví dụ cụ thể." in fj["overallBandScoreSummary"]
        assert {k: v for k, v in fb.items() if k != "band_source"} == fb_snapshot


def test_get_my_essay_visible_scores_unchanged(monkeypatch):
    summary = "Bài viết đạt band 6.5. Diễn đạt mạch lạc."
    fb = _fb_row(summary=summary, as_json_str=False)
    _patch(
        monkeypatch,
        students_data=[_student_row()],
        essays_data=[_essay_row(hide_subbands=False)],
        feedback_data=[fb],
    )
    student = _run(ws_module.get_current_student(authorization="Bearer x"))
    out = _run(ws_module.get_my_essay(_ESSAY_ID, student=student))

    out_fb = out["feedback"]
    assert out_fb["overall_band_score"] == 6.5
    assert out_fb["band_main_criterion"] == 6.5
    assert out_fb["feedback_json"]["overallBandScore"] == 6.5
    assert out_fb["feedback_json"]["bandTrajectoryAnalysis"]["current_band"] == 6.5
    assert out_fb["feedback_json"]["overallBandScoreSummary"] == summary


# ── Word exporter ────────────────────────────────────────────────────


def test_word_export_student_hidden_scores_strips_band_sentences():
    caveat = GeminiWritingGrader._MISSING_IMAGE_CAVEAT
    summary = (
        f"{caveat}"
        "Bài viết đạt band 6.5. Overall 5.5. "
        "Overall 3 main points. Nhận xét định tính rõ ràng."
    )
    fb = WritingFeedback(**_rich_feedback_json(summary=summary))
    original_summary = fb.overallBandScoreSummary

    docx_bytes, _ = render_essay_to_docx(
        feedback=fb,
        essay_text="My essay.",
        prompt_text="Describe chart.",
        task_type="task1_academic",
        student_name="Test Student",
        student_code="S001",
        hide_scores=True,
        audience="student",
    )
    text = _docx_text(docx_bytes)

    assert "6.5" not in text
    assert "5.5" not in text
    assert "Criteria Breakdown" not in text
    assert caveat in text
    assert "Overall 3 main points." in text
    assert "Nhận xét định tính rõ ràng." in text
    assert fb.overallBandScoreSummary == original_summary


def test_word_export_admin_and_non_hidden_student_unchanged():
    summary = "Bài viết đạt band 6.5. Nhận xét định tính rõ ràng."
    fb = WritingFeedback(**_rich_feedback_json(summary=summary))

    # Admin export keeps full band summary & criteria breakdown even if hide_scores=True
    admin_bytes, _ = render_essay_to_docx(
        feedback=fb,
        essay_text="My essay.",
        prompt_text="Describe chart.",
        task_type="task1_academic",
        student_name="Test Student",
        student_code="S001",
        hide_scores=True,
        audience="admin",
    )
    admin_text = _docx_text(admin_bytes)
    assert "Bài viết đạt band 6.5." in admin_text

    # Student export with hide_scores=False keeps everything
    visible_bytes, _ = render_essay_to_docx(
        feedback=fb,
        essay_text="My essay.",
        prompt_text="Describe chart.",
        task_type="task1_academic",
        student_name="Test Student",
        student_code="S001",
        hide_scores=False,
        audience="student",
    )
    visible_text = _docx_text(visible_bytes)
    assert "Bài viết đạt band 6.5." in visible_text
    assert "Criteria Breakdown" in visible_text
