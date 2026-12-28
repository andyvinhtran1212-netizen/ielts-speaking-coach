"""Backend test for #451 (D-513): empty STT transcript returns 422 code='no_answer'
with the original message, skips Claude grading, and releases the credit hold."""

from __future__ import annotations

import asyncio
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from fastapi import HTTPException, UploadFile

from routers import grading
from test_admin_speaking_sessions import _DB
from test_grading_credit_metering import _session, world  # noqa: F401 — pytest fixture


def test_empty_transcript_returns_422_no_answer_and_releases_hold(monkeypatch, world):  # noqa: F811
    session = _session(2)
    question = {"id": str(uuid4()), "session_id": session["id"], "question_text": "Describe your hometown.", "part": 2}
    db = _DB(sessions=[session], questions=[question])
    db.storage = MagicMock()
    monkeypatch.setattr(grading, "supabase_admin", db)
    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(grading, "get_supabase_user", AsyncMock(return_value={"id": session["user_id"]}))

    async def execute(builder):
        return builder(db).execute()

    monkeypatch.setattr(grading, "aexecute", execute)
    monkeypatch.setattr(grading, "enforce_grading_rate_limit", lambda *args: None)
    monkeypatch.setattr(grading, "record_grading_attempt", lambda *args: None)
    monkeypatch.setattr(grading.ai_usage_logger, "log_whisper_async", AsyncMock())
    monkeypatch.setattr(grading, "_record_progress_mark", lambda *args: None)
    monkeypatch.setattr(grading, "_mark_session_error", lambda *args: None)
    monkeypatch.setattr(grading, "refuse_if_class_session_archived", AsyncMock(return_value=None))
    monkeypatch.setattr(grading, "check_submission", lambda *_a: None)
    monkeypatch.setattr(
        grading,
        "transcribe_from_bytes",
        AsyncMock(return_value={"transcript": "", "duration_seconds": 95.0, "confidence": 0.1, "segments": []}),
    )
    grade = AsyncMock()
    monkeypatch.setattr(grading.claude_grader, "grade_response", grade)
    monkeypatch.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=AsyncMock(return_value=None)))
    monkeypatch.setattr(grading, "get_grammar_check_service",
                        lambda: SimpleNamespace(check=AsyncMock(return_value=None)))
    monkeypatch.setattr(grading, "_assess_pronunciation_safe", AsyncMock(return_value=None))

    exc = None
    try:
        asyncio.run(grading.grade_response_endpoint(
            session["id"], question["id"], UploadFile(BytesIO(b"fake audio"), filename="a.wav"),
            submission_id=str(uuid4()), expected_revision="rev",
        ))
    except HTTPException as caught:
        exc = caught

    assert exc is not None
    assert exc.status_code == 422
    assert exc.detail == {
        "code": "no_answer",
        "message": "Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.",
    }
    grade.assert_not_awaited()
    assert [r["status"] for r in world.fake.res.values()] == ["released"]
    assert world.fake.balance == 10 and sum(world.fake.ledger) == 0
