"""Mục 701 (D-825, SPEAKING-PDF-WARNINGS-1) behavioral tests.

Tests extract rendered text directly from ReportLab flowables produced by
_build_question_blocks (no cross-file .mjs source reads per TESTPOLICY-0057)
and render a real PDF with Vietnamese diacritics.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from reportlab.platypus import Paragraph

from services import pdf_generator as pg


def _texts(blocks: list) -> list[str]:
    return [b.getPlainText() for b in blocks if isinstance(b, Paragraph)]


def _q(qid: str = "q1", text: str = "Do you enjoy reading?") -> dict:
    return {"id": qid, "question_text": text}


def _fb(**extra) -> dict:
    base = {
        "fc_feedback": "Trôi chảy.",
        "strengths": ["Ý rõ ràng."],
    }
    base.update(extra)
    return base


def test_1_missing_response_says_no_answer():
    texts = _texts(pg._build_question_blocks([_q()], {}))
    assert "Chưa có câu trả lời." in texts
    assert not any(t.startswith("Band ") for t in texts)


def test_2_grading_failed_beats_stt_failed_hides_band_and_keeps_transcript():
    rsp = {
        "question_id": "q1",
        "grading_status": "failed",
        "stt_status": "failed",
        "overall_band": 5.5,
        "transcript": "I like books because they relax me.",
        "feedback": _fb(_failed=True),
    }
    texts = _texts(pg._build_question_blocks([_q()], {"q1": rsp}))
    assert "Hệ thống chấm điểm gặp lỗi với câu trả lời này." in texts
    assert "Không nhận dạng được giọng nói (STT thất bại)." not in texts
    assert "Chưa có câu trả lời." not in texts
    assert not any(t.startswith("Band ") for t in texts)
    assert "I like books because they relax me." in texts


def test_3_stt_failed_without_grading_failed_shows_stt_message_and_no_band():
    rsp = {
        "question_id": "q1",
        "grading_status": "completed",
        "stt_status": "failed",
        "overall_band": 4.0,
        "transcript": "",
        "feedback": None,
    }
    texts = _texts(pg._build_question_blocks([_q()], {"q1": rsp}))
    assert "Không nhận dạng được giọng nói (STT thất bại)." in texts
    assert "Chưa có câu trả lời." not in texts
    assert not any(t.startswith("Band ") for t in texts)


def test_4_incomplete_grading_in_progress_session_shows_retry_message():
    rsp = {
        "question_id": "q1",
        "grading_status": "pending",
        "stt_status": "completed",
        "overall_band": None,
        "transcript": "Hello examiner",
        "feedback": None,
    }
    texts = _texts(pg._build_question_blocks([_q()], {"q1": rsp}))
    assert "Chấm điểm chưa hoàn thành. Vui lòng thử lại sau." in texts
    assert "Chưa có câu trả lời." not in texts
    assert "Hello examiner" in texts
    assert not any(t.startswith("Band ") for t in texts)


def test_5_content_purged_scored_keeps_band_and_shows_retention_message():
    rsp = {
        "question_id": "q1",
        "grading_status": "completed",
        "stt_status": "completed",
        "overall_band": 6.5,
        "transcript": "",
        "feedback": None,
    }
    texts = _texts(
        pg._build_question_blocks(
            [_q()], {"q1": rsp}, content_purged_at="2026-12-01T00:00:00Z",
        )
    )
    assert (
        "Nội dung câu trả lời và nhận xét chi tiết đã được xoá theo chính sách lưu trữ; điểm số vẫn được giữ lại."
        in texts
    )
    assert "Chưa có câu trả lời." not in texts
    assert "Band 6.5" in texts

    # _failed feedback is NOT treated as purged-scored even when content_purged_at is set.
    rsp_failed = dict(rsp, feedback={"_failed": True})
    failed_texts = _texts(
        pg._build_question_blocks(
            [_q()], {"q1": rsp_failed}, content_purged_at="2026-12-01T00:00:00Z",
        )
    )
    assert "Chấm điểm chưa hoàn thành. Vui lòng thử lại sau." in failed_texts
    assert not any(t.startswith("Band ") for t in failed_texts)


def test_6_off_topic_warning_with_reason_and_xml_escaping_below_band():
    rsp = {
        "question_id": "q1",
        "grading_status": "completed",
        "overall_band": 4.0,
        "transcript": "I went to the beach.",
        "feedback": _fb(
            off_topic_verdict={
                "is_on_topic": False,
                "reasoning": "Nói về biển <không liên quan> & sách.",
            },
        ),
    }
    texts = _texts(pg._build_question_blocks([_q()], {"q1": rsp}))
    expected = (
        "Cảnh báo: Câu trả lời có thể chưa bám sát đề, nên band cho câu này "
        "đã bị giới hạn (không phản ánh năng lực thật của bạn). "
        "Lý do: Nói về biển <không liên quan> & sách."
    )
    assert expected in texts
    assert texts.index(expected) == texts.index("Band 4.0") + 1
    assert "⚠️" not in expected


def test_7_length_warning_formats_numbers_and_question_marks_when_missing():
    rsp_full = {
        "question_id": "q1",
        "grading_status": "completed",
        "overall_band": 5.0,
        "transcript": "Short answer.",
        "feedback": _fb(
            length_warning=True,
            audio_duration_seconds=8.24,
            length_soft_threshold=20.6,
        ),
    }
    texts_full = _texts(pg._build_question_blocks([_q()], {"q1": rsp_full}))
    expected_full = (
        "Cảnh báo: Câu trả lời chỉ 8.2s, ngắn hơn ngưỡng tham khảo 21s. "
        "Có thể giới hạn band tối đa."
    )
    assert expected_full in texts_full
    assert texts_full.index(expected_full) == texts_full.index("Band 5.0") + 1

    rsp_missing = {
        "question_id": "q1",
        "grading_status": "completed",
        "overall_band": 5.0,
        "transcript": "Short answer.",
        "feedback": _fb(
            length_warning=True,
            audio_duration_seconds=None,
            length_soft_threshold=None,
        ),
    }
    texts_missing = _texts(pg._build_question_blocks([_q()], {"q1": rsp_missing}))
    assert (
        "Cảnh báo: Câu trả lời chỉ ?s, ngắn hơn ngưỡng tham khảo ?s. "
        "Có thể giới hạn band tối đa."
        in texts_missing
    )


def test_8_normal_question_unchanged_and_empty_transcript_when_graded_has_no_no_answer():
    rsp = {
        "question_id": "q1",
        "grading_status": "completed",
        "overall_band": 7.0,
        "transcript": "I read every night before bed.",
        "feedback": _fb(),
    }
    texts = _texts(pg._build_question_blocks([_q()], {"q1": rsp}))
    assert "Band 7.0" in texts
    assert "BẢN GHI LỜI NÓI" in texts
    assert "I read every night before bed." in texts
    assert "Chưa có câu trả lời." not in texts
    assert not any("Cảnh báo:" in t for t in texts)

    rsp_empty_tx = dict(rsp, transcript="")
    texts_empty_tx = _texts(pg._build_question_blocks([_q()], {"q1": rsp_empty_tx}))
    assert "Band 7.0" in texts_empty_tx
    assert "Chưa có câu trả lời." not in texts_empty_tx


def test_9_real_pdf_render_with_warnings_and_vietnamese_diacritics(monkeypatch):
    pdf_bytes = pg._render_pdf(
        user_display="Nguyễn Thị Ánh",
        date_str="23/12/2026",
        topic="Reading",
        part_label="Part 2",
        overall_band=5.5,
        band_vals={"band_fc": 5.5, "band_lr": 5.5, "band_gra": 5.5, "band_p": 5.5},
        fb_texts={"fc_feedback": "Tốt", "lr_feedback": "Tốt", "gra_feedback": "Tốt", "p_feedback": "Tốt"},
        questions=[_q("q1", "Describe a book"), _q("q2", "Why do people read?")],
        responses_by_qid={
            "q1": {
                "question_id": "q1",
                "grading_status": "completed",
                "overall_band": 5.0,
                "transcript": "Short answer.",
                "feedback": _fb(
                    off_topic_verdict={"is_on_topic": False, "reasoning": "Lạc đề rõ rệt."},
                    length_warning=True,
                    audio_duration_seconds=9.5,
                    length_soft_threshold=20,
                ),
            },
            "q2": {
                "question_id": "q2",
                "grading_status": "completed",
                "overall_band": 6.0,
                "transcript": "",
                "feedback": None,
            },
        },
        strengths=["Ý rõ ràng."],
        improvements=["Mở rộng câu trả lời."],
        gen_date="23/12/2026",
        content_purged_at="2026-12-10T00:00:00Z",
    )
    assert pdf_bytes.startswith(b"%PDF")
    assert len(pdf_bytes) > 1000
    assert pg._VI_FONT != "Helvetica", "Expected Unicode TTF font for Vietnamese diacritics"
    # Verify generate_session_pdf forwards session.content_purged_at cleanly.
    captured: dict = {}

    def _fake_render(**kwargs):
        captured.update(kwargs)
        return b"%PDF-fake"

    class _FakeTable:
        def __init__(self, rows):
            self._rows = rows

        def select(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self): return SimpleNamespace(data=self._rows)

    class _FakeDB:
        def table(self, name: str):
            if name == "sessions":
                return _FakeTable([{"id": "s1", "user_id": "u1", "overall_band": 6.0, "status": "completed", "content_purged_at": "2026-12-10T00:00:00Z"}])
            if name == "users":
                return _FakeTable([{"display_name": "Lan"}])
            if name == "questions":
                return _FakeTable([_q("q1")])
            return _FakeTable([{"question_id": "q1", "grading_status": "completed", "overall_band": 6.0, "feedback": None}])

    monkeypatch.setattr(pg, "supabase_admin", _FakeDB())
    monkeypatch.setattr(pg, "_render_pdf", _fake_render)
    out = asyncio.run(pg.generate_session_pdf("s1"))
    assert out == b"%PDF-fake"
    assert captured["content_purged_at"] == "2026-12-10T00:00:00Z"
