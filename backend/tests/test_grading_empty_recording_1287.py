"""Item 1287: a 0-byte recording answers 422 ``no_answer`` so the page asks for a
new take; nothing is transcribed, held or counted for a retry-safe upload."""

from __future__ import annotations

import logging
from io import BytesIO
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import grading
from test_admin_speaking_sessions import _DB
from test_grading_credit_metering import _session, world  # noqa: F401 — pytest fixture

SAFARI = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
          "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")


def test_empty_file_returns_no_answer_before_any_paid_step(monkeypatch, world, caplog):  # noqa: F811
    session = _session(2)
    question = {"id": str(uuid4()), "session_id": session["id"], "question_text": "Synthetic prompt"}
    db = _DB(sessions=[session], questions=[question])
    db.storage = MagicMock()
    monkeypatch.setattr(grading, "supabase_admin", db)
    monkeypatch.setattr(grading, "get_supabase_user", AsyncMock(
        return_value={"id": session["user_id"], "email": "learner@example.test"}))

    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)

    async def execute(builder):
        return builder(db).execute()

    monkeypatch.setattr(grading, "aexecute", execute)
    counted = MagicMock()
    monkeypatch.setattr(grading, "enforce_grading_rate_limit", counted)
    monkeypatch.setattr(grading, "record_grading_attempt", counted)
    monkeypatch.setattr(grading, "_mark_session_error", lambda *_a: None)
    stt = AsyncMock()
    monkeypatch.setattr(grading, "transcribe_from_bytes", stt)

    app = FastAPI()
    app.include_router(grading.router)
    with caplog.at_level(logging.WARNING, logger=grading.logger.name):
        res = TestClient(app).post(
            f"/sessions/{session['id']}/responses",
            data={"question_id": question["id"], "submission_id": str(uuid4()), "expected_revision": "rev"},
            files={"audio_file": ("a.webm", BytesIO(b""), "audio/webm")},
            headers={"Authorization": "Bearer x", "User-Agent": SAFARI},
        )

    assert res.status_code == 422
    assert res.json()["detail"] == {
        "code": "no_answer",
        "message": "File âm thanh trống. Hãy kiểm tra microphone và ghi âm lại.",
    }
    stt.assert_not_awaited()
    counted.assert_not_called()
    db.storage.from_.assert_not_called()
    assert world.fake.res == {} and world.fake.balance == 10

    line = next(r.getMessage() for r in caplog.records if "empty recording" in r.getMessage())
    for part in (session["id"], question["id"], "part=2", "audio/webm", "Safari trên iPhone"):
        assert part in line
    assert "learner@example.test" not in line and session["user_id"] not in line
