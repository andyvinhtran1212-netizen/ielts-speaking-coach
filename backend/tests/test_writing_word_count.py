"""WR-WORD-COUNT-RULE-1 (D-221): shared IELTS word-count contract across Writing services and routes."""

from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path

import pytest
from starlette.datastructures import UploadFile

from models.writing_feedback import GraderConfig
from routers import admin_writing, writing_student
from services import essay_service, mock_exam_service
from services.gemini_writing_grader import GeminiWritingGrader
from services.writing_word_count import writing_word_count

_CASES_PATH = Path(__file__).resolve().parents[1] / "data" / "writing_word_count_cases.json"
_CASES = json.loads(_CASES_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", _CASES, ids=lambda c: c["name"])
def test_shared_word_count_cases(case: dict):
    text = case["text"]
    expected = case["expected"]
    assert writing_word_count(text) == expected
    assert essay_service._word_count(text) == expected
    assert mock_exam_service._word_count(text) == expected


def test_writing_word_count_handles_none_and_non_string():
    assert writing_word_count(None) == 0
    assert writing_word_count(123) == 0  # type: ignore[arg-type]


def test_grader_prompt_fallback_uses_writing_word_count():
    grader = GeminiWritingGrader.__new__(GeminiWritingGrader)
    config = GraderConfig(
        task_type="task2",
        prompt_text="Discuss both views.",
        essay_text="shows , in 2010 , a rise — quickly .",
        analysis_level=3,
        word_count=None,
    )
    prompt = grader._build_user_prompt(config)
    assert "## Số từ (đã đếm chính xác)\n6 từ." in prompt


def test_student_extract_text_endpoint_uses_writing_word_count():
    raw_text = "shows , in 2010 , a rise — quickly ."
    upload = UploadFile(filename="draft.txt", file=io.BytesIO(raw_text.encode("utf-8")))
    out = asyncio.run(
        writing_student.extract_essay_text(
            file=upload,
            student={"id": "stu-1", "user_id": "u-1"},
        )
    )
    assert out["text"] == raw_text
    assert out["word_count"] == 6


def test_admin_extract_text_endpoint_uses_writing_word_count(monkeypatch):
    async def fake_admin(_authorization):
        return {"id": "admin-1", "role": "admin"}

    monkeypatch.setattr(admin_writing, "require_admin", fake_admin)
    raw_text = "well–known 2010–2015 - item one"
    upload = UploadFile(filename="essay.txt", file=io.BytesIO(raw_text.encode("utf-8")))
    out = asyncio.run(admin_writing.extract_essay_file(file=upload, authorization="Bearer tok"))
    assert out["extracted_text"] == raw_text
    assert out["word_count"] == 5


def test_mock_writing_minimum_word_gate_rejects_standalone_punctuation_padding():
    # 145 real words padded with 10 standalone punctuation tokens must count as 145 (< 150)
    # and fail the Task 1 auto-grade minimum gate; 150 real words pass.
    padded_145 = " ".join(["word"] * 145 + [",", ".", "-", "–", "—", "•", "…", "?", "!", "/"])
    wc_short = mock_exam_service._word_count(padded_145)
    assert wc_short == 145
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "word_count": wc_short}
        )
        is False
    )

    exact_150 = " ".join(["word"] * 148 + ["well–known"])  # 148 + 2 = 150
    wc_ok = mock_exam_service._word_count(exact_150)
    assert wc_ok == 150
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "essay_text": exact_150, "word_count": wc_ok}
        )
        is True
    )


def test_claim_and_skip_mock_writing_recount_stale_word_count(monkeypatch):
    stale_149 = " ".join(["word"] * 149 + ["—"])
    essay_row = {
        "id": "e-stale",
        "sitting_id": "sit-1",
        "task_type": "task1_academic",
        "essay_text": stale_149,
        "word_count": 150,  # stale pre-change count that counted standalone "—"
        "status": "pending",
        "grading_skipped_at": None,
        "grading_skipped_by": None,
    }
    updates: list[dict] = []

    class _FakeQuery:
        def __init__(self):
            self._payload: dict | None = None

        def select(self, *_args, **_kwargs):
            return self

        def update(self, payload: dict):
            self._payload = payload
            return self

        def in_(self, *_args, **_kwargs):
            return self

        def eq(self, *_args, **_kwargs):
            return self

        def is_(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def execute(self):
            if self._payload is not None:
                essay_row.update(self._payload)
                updates.append(dict(self._payload))
            return type("Resp", (), {"data": [dict(essay_row)]})()

    class _FakeDB:
        def table(self, name: str):
            assert name == "writing_essays"
            return _FakeQuery()

    monkeypatch.setattr(mock_exam_service, "supabase_admin", _FakeDB())
    monkeypatch.setattr(
        essay_service,
        "claim_pending_for_grading",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("should not claim short essay")),
    )

    claimed = mock_exam_service.claim_mock_writing_grading(["e-stale"])
    assert claimed == {"queued": [], "short": ["e-stale"], "skipped": []}

    skipped = mock_exam_service.skip_mock_writing_grading("e-stale", admin_id="admin-1")
    assert skipped == {"ok": True, "essay_id": "e-stale", "grading_skipped": True}
    assert len(updates) == 1
    assert updates[0]["grading_skipped_by"] == "admin-1"


def test_undelivered_mock_writing_task_states_agrees_with_min_word_gate_on_stale_count():
    stale_149 = " ".join(["word"] * 149 + ["—"])
    assert (
        mock_exam_service.writing_meets_min_words(
            {"task_type": "task1_academic", "essay_text": stale_149, "word_count": 150}
        )
        is False
    )

    sitting = {
        "essay_task1_id": "e-stale-t1",
        "essay_task2_id": "e-delivered-t2",
        "writing_submission": {
            "task1": {"text": stale_149, "word_count": 150},
            "task2": {"text": " ".join(["word"] * 249 + ["—"]), "word_count": 250},
        },
    }
    states = {
        item["task"]: item
        for item in mock_exam_service.writing_task_states(sitting, delivered={"e-delivered-t2"})
    }
    assert states["task1"] == {
        "task": "task1",
        "state": "too_short",
        "word_count": 149,
        "min_words": 150,
        "essay_id": None,
    }
    # Already-delivered historical tasks keep their stored word_count untouched.
    assert states["task2"] == {
        "task": "task2",
        "state": "delivered",
        "word_count": 250,
        "min_words": 250,
        "essay_id": "e-delivered-t2",
    }
