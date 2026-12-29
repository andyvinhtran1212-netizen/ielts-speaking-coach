"""Chấm câu nói, phát âm Full Test và bài phát âm của lớp không chờ DB hay ffmpeg trên vòng sự kiện."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

import test_fulltest_pron_reuse as full
import test_grading_credit_metering as credit
from offloop_harness import FakeDB, recorder
from routers import grading, pronunciation
from services import course_pronunciation as course

world = credit.world


def _on_loop(monkeypatch, module, names, values=None):
    """Thay từng hàm bằng bản ghi luồng; trả dict tên → các luồng đã chạy."""
    seen = {name: [] for name in names}
    for name in names:
        monkeypatch.setattr(module, name, recorder(seen[name], (values or {}).get(name)))
    return seen


def _assert_off_loop(seen):
    here = threading.get_ident()   # asyncio.run chạy vòng sự kiện ở chính luồng này
    assert [name for name, threads in seen.items() if not threads] == [], "ca này phải chạm đủ các hàm"
    assert [name for name, threads in seen.items() if here in threads] == []


def test_a_graded_answer_never_waits_on_the_loop(monkeypatch, world):
    seen = _on_loop(monkeypatch, grading, [
        "require_speaking_entitlement", "load_response", "_increment_tokens"])
    saved = []

    def save(_db, _row, **_k):
        assert world.fake.names("fn_credit_settle_attempt") == []   # lưu xong rồi mới chốt lượt
        saved.append(threading.get_ident())
        return str(uuid4())
    out = credit._grade(monkeypatch, credit._session(2), save=save)
    assert out.error is None and out.result["response_id"]
    _assert_off_loop({**seen, "save_response": saved})
    assert credit._statuses(world.fake) == ["committed"]


def test_the_daily_cap_is_checked_before_the_attempt_is_counted(monkeypatch):
    order = []
    monkeypatch.setattr(grading, "enforce_grading_rate_limit", lambda *_a: order.append("cap"))
    monkeypatch.setattr(grading, "record_grading_attempt", lambda *_a: order.append("count"))
    grading._check_and_count_grading("u")
    assert order == ["cap", "count"]


def test_full_test_audio_is_cut_off_the_loop(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    full._wire(monkeypatch, full._state([full._answer("a2", "q2", 90.0)]))
    seen = _on_loop(monkeypatch, pronunciation,
                    ["extract_audio_segment", "require_speaking_entitlement", "_upsert_pronunciation"],
                    {"extract_audio_segment": b"wav"})
    out = asyncio.run(pronunciation.assess_full_test_pronunciation(full.SESSION_ID, authorization="Bearer t"))
    assert out["samples"]["part2"]["pronunciation_score"] == 90.0
    _assert_off_loop(seen)


@pytest.mark.parametrize("azure_ok", [True, False])
def test_course_recordings(monkeypatch, azure_ok):
    db = FakeDB({"course_pronunciation_submissions": [{"id": "s1", "bank_id": "b1", "status": "completed"}]})
    monkeypatch.setattr(course, "supabase_admin", db)
    seen = _on_loop(monkeypatch, course, ["_assignment_item", "_set_for_bank", "_existing_by_client"], {
        "_assignment_item": {"id": "item-1"},
        "_existing_by_client": {"id": "s1", "bank_id": "b1", "status": "failed", "attempt_no": 1},
        "_set_for_bank": {"id": "set-1", "title": "t", "locale": "en-GB", "provider": "azure", "voice": "v",
                          "sentences": [{"id": "S1", "order": 1, "text": "Hi."}]}})
    monkeypatch.setattr(course, "_decode_all", lambda *_a: [])
    monkeypatch.setattr(course, "_pack_batches", lambda _d: [])
    monkeypatch.setattr(course, "_require_detected_speech", lambda _p: None)
    monkeypatch.setattr(course, "_weighted", lambda *_a: 80.0)
    monkeypatch.setattr(course, "_grade_batches", AsyncMock(
        return_value=[], side_effect=None if azure_ok else RuntimeError("down")))
    refreshed = []
    monkeypatch.setattr(course.quiz_service, "refresh_course_completion", recorder(refreshed, {"done": True}))

    call = course.submit(user_id="u1", bank_id="b1", client_id="c1",
                         recordings=[course.Recording("S1", b"a", "audio/webm")])
    if azure_ok:
        assert asyncio.run(call)["course"] == {"done": True}
        _assert_off_loop({**seen, "refresh": refreshed})
    else:
        with pytest.raises(course.CoursePronunciationError) as caught:
            asyncio.run(call)
        assert caught.value.status_code == 502 and refreshed == []
    assert [c[1] for c in db.calls] and threading.get_ident() not in {c[2] for c in db.calls}
    assert len(db.calls) == 2   # khởi tạo, rồi một lần ghi kết quả hoặc ghi hỏng
