"""Mục 699 (D-823, WRITING-WORD-TEACHER-NOTE-1) behavioral tests."""

from __future__ import annotations

import asyncio
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from docx import Document
from fastapi import HTTPException

from models.writing_feedback import WritingFeedback
from routers import admin_writing, instructor, writing_student
from services import essay_service, writing_word_exporter
from services.writing_render import (
    render_feedback_html,
    render_plain_text,
    split_teacher_note_paragraphs,
)
from services.writing_word_exporter import render_essay_to_docx
from tests.test_writing_word_exporter import _l1_payload

ESSAY_ID = UUID("69900000-0000-4000-8000-000000000001")
STUDENT_ID = "student-699"


def _fb() -> WritingFeedback:
    return WritingFeedback(**_l1_payload())


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self._cols = ""

    def select(self, cols: str):
        self._cols = cols
        return self

    def eq(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def limit(self, _n):
        return self

    def update(self, *_a, **_k):
        return self

    def execute(self):
        self.db.selects.append((self.table, self._cols))
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"boom:{self.table}")
        return SimpleNamespace(data=list(self.db.tables.get(self.table, [])))


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = tables
        self.fail_tables = set(fail_tables or ())
        self.selects: list[tuple[str, str]] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


def _docx_texts(docx_bytes: bytes) -> list[tuple[str, str]]:
    doc = Document(io.BytesIO(docx_bytes))
    return [(p.style.name if p.style else "", p.text) for p in doc.paragraphs]


# ── get_essay_render_context ─────────────────────────────────────────────────

@pytest.mark.parametrize(
    "raw_note,expected",
    [
        ("  Đoạn 1\r\n\r\nĐoạn 2  ", "Đoạn 1\r\n\r\nĐoạn 2"),
        ("   \r\n\t  ", None),
        ("", None),
        (None, None),
    ],
)
def test_render_context_reads_instructor_note_in_single_essay_query(monkeypatch, raw_note, expected):
    db = _FakeDB({
        "writing_essays": [
            {
                "id": str(ESSAY_ID),
                "student_id": STUDENT_ID,
                "sitting_id": None,
                "task_type": "task2",
                "prompt_text": "Prompt.",
                "essay_text": "My essay.",
                "status": "delivered",
                "instructor_note": raw_note,
            }
        ],
        "writing_feedback_current": [{"feedback_json": _l1_payload()}],
        "students": [{"student_code": "S699", "full_name": "Lan Nguyen"}],
    })
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    ctx = essay_service.get_essay_render_context(str(ESSAY_ID))
    assert ctx["instructor_note"] == expected
    essay_reads = [cols for table, cols in db.selects if table == "writing_essays"]
    assert len(essay_reads) == 1
    assert "instructor_note" in essay_reads[0]


def test_render_context_propagates_essay_read_error(monkeypatch):
    monkeypatch.setattr(essay_service, "supabase_admin", _FakeDB({}, fail_tables={"writing_essays"}))
    with pytest.raises(RuntimeError, match="boom:writing_essays"):
        essay_service.get_essay_render_context(str(ESSAY_ID))


# ── Word export ──────────────────────────────────────────────────────────────

def test_docx_teacher_note_before_band_with_crlf_paragraphs_and_hide_scores():
    note = "Mở bài tốt.\r\nGiữ mạch này.\r\n\r\nCó thể nhắm Band 7.0."
    raw, _ = render_essay_to_docx(
        feedback=_fb(),
        essay_text="My essay.",
        prompt_text="Prompt.",
        task_type="task2",
        student_name="Lan Nguyen",
        student_code="S699",
        instructor_note=note,
    )
    items = _docx_texts(raw)
    texts = [t for _, t in items]
    idx_student = texts.index("Lan Nguyen")
    idx_heading = texts.index("Ghi chú của giáo viên")
    idx_band_heading = texts.index("Overall Band Score")
    assert idx_student < idx_heading < idx_band_heading

    # Same heading level as "Key Takeaways".
    h_note = next(s for s, t in items if t == "Ghi chú của giáo viên")
    h_kt = next(s for s, t in items if t == "Key Takeaways")
    assert h_note == h_kt == "Heading 2"

    # Windows CRLF\r\n\r\n splits into 2 separate Word paragraphs; single \r\n stays inside p1.
    between = [t for _, t in items[idx_heading + 1 :] if t and "Mở bài tốt" in t or "Có thể nhắm" in t]
    assert len(between) == 2
    assert "Mở bài tốt." in between[0] and "Giữ mạch này." in between[0]
    assert between[1] == "Có thể nhắm Band 7.0."

    # Plain body run (not bold, not italic).
    doc = Document(io.BytesIO(raw))
    p_second = next(p for p in doc.paragraphs if p.text == "Có thể nhắm Band 7.0.")
    assert not p_second.runs[0].bold
    assert not p_second.runs[0].italic

    # "Ẩn điểm" keeps verbatim note (never filtered) while omitting numeric band block.
    hidden_raw, _ = render_essay_to_docx(
        feedback=_fb(),
        essay_text="My essay.",
        prompt_text="Prompt.",
        task_type="task2",
        student_name="Lan Nguyen",
        student_code="S699",
        hide_scores=True,
        audience="student",
        instructor_note=note,
    )
    hidden_texts = [t for _, t in _docx_texts(hidden_raw)]
    assert "Ghi chú của giáo viên" in hidden_texts
    assert "Có thể nhắm Band 7.0." in hidden_texts
    assert not any("6.0 / 9.0" in t or t.strip() == "6.0" for t in hidden_texts)


@pytest.mark.parametrize("empty_note", [None, "", "   \r\n\t  "])
def test_docx_and_html_omit_heading_when_note_empty(empty_note):
    raw, _ = render_essay_to_docx(
        feedback=_fb(),
        essay_text="My essay.",
        prompt_text="Prompt.",
        task_type="task2",
        student_name="Lan Nguyen",
        student_code="S699",
        instructor_note=empty_note,
    )
    assert all(t != "Ghi chú của giáo viên" for _, t in _docx_texts(raw))
    html_doc = render_feedback_html(
        feedback=_fb(),
        essay_text="My essay.",
        prompt_text="Prompt.",
        task_type="task2",
        student_name="Lan Nguyen",
        instructor_note=empty_note,
    )
    assert "Ghi chú của giáo viên" not in html_doc
    assert "Ghi chú của giáo viên" not in render_plain_text(html_doc)


# ── HTML & plain-text render ─────────────────────────────────────────────────

def test_html_escapes_note_and_plain_text_preserves_literal_tags_and_crlf():
    note = "Dùng thẻ <b>quan trọng</b>.\r\nDòng hai.\r\n\r\nĐoạn hai."
    assert split_teacher_note_paragraphs(note) == [
        ["Dùng thẻ <b>quan trọng</b>.", "Dòng hai."],
        ["Đoạn hai."],
    ]
    html_doc = render_feedback_html(
        feedback=_fb(),
        essay_text="My essay.",
        prompt_text="Prompt.",
        task_type="task2",
        student_name="Lan Nguyen",
        instructor_note=note,
    )
    assert html_doc.index("Lan Nguyen") < html_doc.index("Ghi chú của giáo viên") < html_doc.index("/ 9.0")
    assert "&lt;b&gt;quan trọng&lt;/b&gt;" in html_doc
    assert "<b>quan trọng</b>" not in html_doc
    assert "Dùng thẻ &lt;b&gt;quan trọng&lt;/b&gt;.<br />Dòng hai." in html_doc
    assert "Đoạn hai.</p>" in html_doc

    plain = render_plain_text(html_doc)
    assert "Ghi chú của giáo viên" in plain
    assert "<b>quan trọng</b>" in plain
    assert "Dòng hai." in plain
    assert "Đoạn hai." in plain
    assert plain.index("Ghi chú của giáo viên") < plain.index("/ 9.0")


# ── All 5 routes forward ctx["instructor_note"] ──────────────────────────────

def test_all_five_routes_forward_instructor_note_and_undelivered_stays_403(monkeypatch):
    ctx = {
        "feedback": _fb(),
        "essay_text": "My essay.",
        "prompt_text": "Prompt.",
        "task_type": "task2",
        "student_name": "Lan Nguyen",
        "student_code": "S699",
        "essay_id": str(ESSAY_ID),
        "instructor_note": "Lời nhận xét riêng của giáo viên.",
    }
    captured_html: list[str | None] = []
    captured_docx: list[str | None] = []

    orig_html = render_feedback_html
    orig_docx = render_essay_to_docx

    def spy_html(**kw):
        captured_html.append(kw.get("instructor_note"))
        return orig_html(**kw)

    def spy_docx(**kw):
        captured_docx.append(kw.get("instructor_note"))
        return orig_docx(**kw)

    monkeypatch.setattr(essay_service, "get_essay_render_context", lambda _eid: ctx)
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value={"id": "adm"}))
    monkeypatch.setattr(admin_writing, "render_feedback_html", spy_html)
    monkeypatch.setattr(admin_writing, "render_essay_to_docx", spy_docx)

    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value={"id": "inst"}))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda *_a: None)
    monkeypatch.setattr(instructor, "render_feedback_html", spy_html)
    monkeypatch.setattr(instructor, "render_essay_to_docx", spy_docx)

    monkeypatch.setattr(writing_student, "_content_window_closed", AsyncMock(return_value=False))
    monkeypatch.setattr(writing_word_exporter, "render_essay_to_docx", spy_docx)

    # 1 & 2) Admin routes
    r1 = asyncio.run(admin_writing.render_essay_output(ESSAY_ID, authorization="Bearer t"))
    assert "Lời nhận xét riêng của giáo viên." in r1["html"]
    assert "Lời nhận xét riêng của giáo viên." in r1["plain_text"]
    asyncio.run(admin_writing.export_essay_docx(ESSAY_ID, authorization="Bearer t"))

    # 3 & 4) Instructor routes
    r3 = asyncio.run(instructor.render_essay(None, ESSAY_ID, authorization="Bearer t"))
    assert "Lời nhận xét riêng của giáo viên." in r3["html"]
    assert "Lời nhận xét riêng của giáo viên." in r3["plain_text"]
    asyncio.run(instructor.export_docx(None, ESSAY_ID, authorization="Bearer t"))

    # 5) Student route (delivered -> 200 with note)
    delivered_db = _FakeDB({
        "writing_essays": [
            {"id": str(ESSAY_ID), "student_id": STUDENT_ID, "status": "delivered", "hide_subbands": False},
        ],
    })
    monkeypatch.setattr(writing_student, "supabase_admin", delivered_db)
    asyncio.run(writing_student.export_my_essay_docx(str(ESSAY_ID), student={"id": STUDENT_ID}))

    assert captured_html == ["Lời nhận xét riêng của giáo viên."] * 2
    assert captured_docx == ["Lời nhận xét riêng của giáo viên."] * 3

    # Undelivered essay -> still 403!
    undelivered_db = _FakeDB({
        "writing_essays": [
            {"id": str(ESSAY_ID), "student_id": STUDENT_ID, "status": "graded", "hide_subbands": False},
        ],
    })
    monkeypatch.setattr(writing_student, "supabase_admin", undelivered_db)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(writing_student.export_my_essay_docx(str(ESSAY_ID), student={"id": STUDENT_ID}))
    assert exc.value.status_code == 403
