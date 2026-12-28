"""Mục 735 (D-879, DOCX-CONTROL-CHARS-1): characters Word files cannot hold."""

from __future__ import annotations

import copy
import io

import pytest
from docx import Document

from models.writing_feedback import WritingFeedback
from services import writing_word_exporter
from services.writing_word_exporter import render_essay_to_docx
from tests.test_writing_word_exporter import _l1_payload, _l5_payload

ILLEGAL = [chr(c) for c in range(0x20) if chr(c) not in "\t\n\r\x0b\x0c"] + ["\ud83d", "\ufffe", "\uffff"]
ODD = "trước\x0bsau" + "".join(ILLEGAL)


def _render(payload: dict | None = None, **overrides) -> bytes:
    args = {
        "feedback": WritingFeedback(**(payload or _l5_payload())),
        "essay_text": "My essay.",
        "prompt_text": "Sample prompt.",
        "task_type": "task2",
        "student_name": "Trần Trọng Vinh",
        "student_code": "S735",
        "instructor_note": "Ghi chú.",
    }
    args.update(overrides)
    return render_essay_to_docx(**args)[0]


def _lines(docx_bytes: bytes) -> list[str]:
    """Every paragraph's text, tables included, one item per visible line."""
    doc = Document(io.BytesIO(docx_bytes))
    paragraphs = list(doc.paragraphs)
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                paragraphs += cell.paragraphs
    return [line for p in paragraphs for line in p.text.split("\n")]


def _count(lines: list[str], text: str) -> int:
    return sum(line.endswith(text) for line in lines)


@pytest.mark.parametrize("field", ["essay_text", "prompt_text", "student_name", "instructor_note"])
def test_odd_characters_in_each_text_still_give_a_readable_file(field):
    lines = _lines(_render(**{field: ODD}))
    assert _count(lines, "trước") == 1
    assert _count(lines, "sau") == 1
    assert _count(lines, "trướcsau") == 0


def _taint(value):
    if isinstance(value, str):
        return value + ODD
    if isinstance(value, dict):
        return {k: _taint(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_taint(v) for v in value]
    return value


@pytest.mark.parametrize("audience", ["student", "staff"])
@pytest.mark.parametrize("hide_scores", [False, True])
def test_odd_characters_in_every_feedback_text(audience, hide_scores):
    payload = _taint(_l5_payload())
    lines = _lines(_render(payload, audience=audience, hide_scores=hide_scores))
    text = "\n".join(lines)
    assert "I have been studyingtrước\nsau" in text  # corrected sentence
    assert "Improved version.trước\nsau" in text
    assert "trướcsau" not in text


def test_a_mistake_is_still_highlighted_when_the_essay_has_a_soft_line_break():
    essay = "Now I has\x0bbeen study."
    payload = _l1_payload()
    payload["mistakeAnalysis"][0]["original"] = "I has\x0bbeen study"
    doc = Document(io.BytesIO(_render(payload, essay_text=essay)))
    shaded = [r.text for p in doc.paragraphs for r in p.runs if r._r.xpath("./w:rPr/w:shd")]
    assert shaded == ["I has\nbeen study"]


def test_text_that_word_can_hold_is_kept_as_is():
    line = "Tiếng Việt\tđủ dấu 🙂 — “ok”"
    lines = _lines(_render(essay_text=f"{line}\nDòng hai\n\nĐoạn hai"))
    assert [t for t in lines if t in (line, "Dòng hai", "Đoạn hai")] == [line, "Dòng hai", "Đoạn hai"]


def test_a_normal_essay_gives_the_same_document_as_without_the_cleaning(monkeypatch):
    cleaned = Document(io.BytesIO(_render())).element.xml
    monkeypatch.setattr(writing_word_exporter, "_docx_safe", lambda value: value)
    assert Document(io.BytesIO(_render())).element.xml == cleaned


def test_the_callers_feedback_is_not_changed():
    feedback = WritingFeedback(**_taint(_l1_payload()))
    before = copy.deepcopy(feedback)
    _render(feedback=feedback)
    assert feedback == before
