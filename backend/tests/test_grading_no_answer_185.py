"""SPK-NO-ANSWER-GATE-1 (D-221): the grading route refuses a near-silent take
before it is archived or graded, and gives the credit back."""

from __future__ import annotations

import asyncio
import logging
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, UploadFile

from routers import grading
from test_admin_speaking_sessions import _DB
from test_grading_credit_metering import _session, world  # noqa: F401 — pytest fixture

NEAR_SILENT = "Chưa nghe rõ câu trả lời. Hãy kiểm tra micro, nói to và nói thành câu rồi ghi lại."
EMPTY = "Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại."


def _run(monkeypatch, transcript, *, session=None, duration=95.0, storage_down=False):
    session = session or _session(2)
    question = {"id": str(uuid4()), "session_id": session["id"], "question_text": "Describe your hometown.", "part": 2}
    old_row = {"id": str(uuid4()), "session_id": session["id"], "question_id": question["id"],
               "transcript": "My hometown is a quiet place by the sea.", "overall_band": 6.0}
    db = _DB(sessions=[session], questions=[question], responses=[dict(old_row)])
    db.storage = MagicMock()
    upload = db.storage.from_.return_value.upload
    if storage_down:
        upload.side_effect = RuntimeError("storage down")
    monkeypatch.setattr(grading, "supabase_admin", db)
    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(grading, "get_supabase_user", AsyncMock(return_value={"id": session["user_id"]}))

    async def execute(builder):
        return builder(db).execute()

    monkeypatch.setattr(grading, "aexecute", execute)
    for name in ("enforce_grading_rate_limit", "record_grading_attempt", "_record_progress_mark",
                 "_mark_session_error", "check_submission"):
        monkeypatch.setattr(grading, name, lambda *_a: None)
    monkeypatch.setattr(grading, "refuse_if_class_session_archived", AsyncMock(return_value=None))
    usage = AsyncMock()
    monkeypatch.setattr(grading.ai_usage_logger, "log_whisper_async", usage)
    monkeypatch.setattr(grading, "transcribe_from_bytes", AsyncMock(return_value={
        "transcript": transcript, "duration_seconds": duration, "confidence": 0.1, "segments": []}))
    grade = AsyncMock(return_value={
        "band_fc": 3.0, "band_lr": 3.0, "band_gra": 3.0, "band_p": 3.0, "overall_band": 3.0,
        "fc_feedback": "", "lr_feedback": "", "gra_feedback": "", "p_feedback": "",
        "grammar_issues": [], "vocabulary_issues": [], "strengths": [], "improvements": [],
    })
    monkeypatch.setattr(grading.claude_grader, "grade_response", grade)
    judge = AsyncMock(return_value=None)
    monkeypatch.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=judge))
    monkeypatch.setattr(grading, "get_grammar_check_service",
                        lambda: SimpleNamespace(check=AsyncMock(return_value=None)))
    azure = AsyncMock(return_value=None)
    monkeypatch.setattr(grading, "_assess_pronunciation_safe", azure)
    save = MagicMock(return_value=str(uuid4()))
    monkeypatch.setattr(grading, "save_response", save)

    out = SimpleNamespace(error=None, upload=upload, grade=grade, judge=judge, azure=azure,
                          usage=usage, save=save, db=db, old_row=old_row)
    try:
        asyncio.run(grading.grade_response_endpoint(
            session["id"], question["id"], UploadFile(BytesIO(b"fake audio"), filename="a.wav"),
            submission_id=str(uuid4()), expected_revision="rev",
        ))
    except HTTPException as exc:
        out.error = exc
    return out


@pytest.mark.parametrize("storage_down", [False, True])
@pytest.mark.parametrize(("transcript", "message"), [("Thank you.", NEAR_SILENT), ("", EMPTY)])
def test_no_answer_is_refused_before_upload_and_grading(
        monkeypatch, world, transcript, message, storage_down):  # noqa: F811
    out = _run(monkeypatch, transcript, storage_down=storage_down)

    assert out.error is not None and out.error.status_code == 422
    assert out.error.detail == {"code": "no_answer", "message": message}
    out.upload.assert_not_called()
    out.grade.assert_not_awaited()
    out.judge.assert_not_awaited()
    out.azure.assert_not_awaited()
    out.usage.assert_called_once()   # Whisper was paid, so it stays in the cost log
    assert [r["status"] for r in world.fake.res.values()] == ["released"]
    assert world.fake.balance == 10 and sum(world.fake.ledger) == 0


def test_a_refused_new_take_leaves_the_graded_answer_alone(monkeypatch, world):  # noqa: F811
    out = _run(monkeypatch, "Thank you.")
    out.save.assert_not_called()
    assert out.db.table("responses").select("*").execute().data == [out.old_row]


def test_a_mock_sitting_still_grades_a_near_silent_answer(monkeypatch, world):  # noqa: F811
    monkeypatch.setattr("services.mock_exam_service.is_sealed", lambda _sid: True)
    out = _run(monkeypatch, "Thank you.", session=_session(2, sitting_id=str(uuid4())))
    assert out.error is None
    out.grade.assert_awaited_once()
    out.save.assert_called_once()


def test_a_mock_sitting_still_refuses_an_empty_transcript(monkeypatch, world):  # noqa: F811
    out = _run(monkeypatch, "", session=_session(2, sitting_id=str(uuid4())))
    assert out.error.status_code == 422
    assert out.error.detail == {"code": "no_answer", "message": EMPTY}


def test_a_too_short_take_is_reported_as_too_short_first(monkeypatch, world):  # noqa: F811
    out = _run(monkeypatch, "Thank you.", duration=5.0)
    assert out.error.status_code == 422
    assert out.error.detail["code"] == "audio_too_short"


def test_the_log_counts_words_and_never_quotes_the_learner(monkeypatch, world, caplog):  # noqa: F811
    with caplog.at_level(logging.INFO):
        _run(monkeypatch, "Zanzibar.")
    assert "no_answer: part=2 words=1 answer_words=1" in caplog.text
    assert "Zanzibar" not in caplog.text
