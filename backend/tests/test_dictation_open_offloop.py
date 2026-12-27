"""Mở bài chép chính tả không đọc DB trên vòng sự kiện; cổng đứng trước lần đọc bản chép."""

from __future__ import annotations

import threading
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers.listening import dictation
from offloop_harness import SID, FakeDB, recorder, run_route


def _dictation_db():
    return FakeDB({
        "listening_tests": [{"id": SID, "test_id": "L-01", "title": "T", "status": "published"}],
        "listening_content": [{"id": "c1", "section_num": 1, "title": "S1", "transcript": "Hello there."}],
        "dictation_sessions": [{"id": "d1", "attempt_id": None}],
    })


def _open_gates(monkeypatch, seen):
    monkeypatch.setattr(dictation, "_assert_listening_exam_content_allowed", recorder(seen))
    monkeypatch.setattr(dictation.cambridge_access_gate, "require_active_cohort_for_cambridge",
                        lambda *_a: None)


def test_open_dictation(monkeypatch):
    seen = []
    _open_gates(monkeypatch, seen)
    monkeypatch.setattr(dictation, "_student_audio_url_for_test", recorder(seen, ("https://a", "p", 10)))
    monkeypatch.setattr(dictation, "_dictation_units_for_content",
                        lambda _s: [{"text": "Hello there.", "start": None, "end": None}])
    out, _ = run_route(monkeypatch, dictation, _dictation_db(),
                  lambda: dictation.get_listening_test_dictation(uuid.UUID(SID), authorization="x"),
                      auth="_require_auth")
    assert out["sections"][0]["sentences"] == ["Hello there."]
    assert len(seen) == 2 and threading.get_ident() not in seen


def test_dictation_gate_runs_before_any_transcript_read(monkeypatch):
    def refuse(*_a, **_k):
        raise HTTPException(403, "no")
    monkeypatch.setattr(dictation, "_assert_listening_exam_content_allowed", refuse)

    async def call():
        with pytest.raises(HTTPException) as exc:
            await dictation.get_listening_test_dictation(uuid.UUID(SID), authorization="x")
        return exc.value.status_code
    status, calls = run_route(monkeypatch, dictation, _dictation_db(), call, auth="_require_auth")
    assert status == 403 and calls == [("select", "listening_tests")]


def test_flag_dictation_sentence(monkeypatch):
    monkeypatch.setattr(dictation, "_published_test_for_dictation", lambda *_a: {"test_id": "L-01"})
    body = SimpleNamespace(category="typo", note=None, test_id=SID, section_num=1, sentence_idx=0)
    out, calls = run_route(monkeypatch, dictation, _dictation_db(),
                      lambda: dictation.flag_listening_dictation(body, authorization="x"),
                      auth="_require_auth")
    assert out["status"] == "new" and calls == [("insert", "user_feedback")]
