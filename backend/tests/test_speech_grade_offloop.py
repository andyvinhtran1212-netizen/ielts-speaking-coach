"""Chấm câu nói, phát âm Full Test và bài phát âm của lớp không chờ DB hay ffmpeg trên vòng sự kiện."""

from __future__ import annotations

import asyncio
import threading
import time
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


def _cancel_from_thread(monkeypatch):
    """Returns a function that, called in a worker thread, cancels the running request."""
    held = {}
    real = grading.require_resume_active

    def note(session):
        held["task"], held["loop"] = asyncio.current_task(), asyncio.get_running_loop()
        return real(session)
    monkeypatch.setattr(grading, "require_resume_active", note)
    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)

    def cancel(times=1):
        for _ in range(times):
            held["loop"].call_soon_threadsafe(held["task"].cancel)
            time.sleep(0.05)   # the loop handles this cancel while the thread is still busy
    return cancel


@pytest.mark.parametrize("cancels", [1, 2])
@pytest.mark.parametrize("save_ok, grader_fails, status", [
    (True, False, "committed"),    # the grade reached the database: the credit is spent once
    (False, False, "released"),    # the write failed: nothing to pay for
    (True, True, "released"),      # only the recording was saved
])
def test_a_request_cancelled_while_saving_settles_by_what_was_saved(
        monkeypatch, world, cancels, save_ok, grader_fails, status):
    cancel = _cancel_from_thread(monkeypatch)
    writes = []

    def save(_db, _row, **_k):
        if not writes:
            cancel(cancels)
        assert world.fake.names("fn_credit_settle_attempt") == []
        writes.append(1)
        if not save_ok:
            raise RuntimeError("db down")
        return str(uuid4())
    with pytest.raises(asyncio.CancelledError):
        credit._grade(monkeypatch, credit._session(2), save=save, grader_fails=grader_fails)
    assert writes and credit._statuses(world.fake) == [status]
    assert len(world.fake.names("fn_credit_settle_attempt")) == 1


def test_a_request_cancelled_after_the_save_still_commits(monkeypatch, world):
    cancel = _cancel_from_thread(monkeypatch)
    monkeypatch.setattr(grading, "_increment_tokens", lambda *_a: cancel())
    with pytest.raises(asyncio.CancelledError):
        credit._grade(monkeypatch, credit._session(2))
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
