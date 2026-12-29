"""Chấm Writing ở nền: không lệnh DB nào chạy trên vòng sự kiện, trạng thái và con trỏ bản hiện hành ghi trong một lệnh."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import AsyncMock, MagicMock

import pytest

import test_essay_service as base
from services import essay_service, instructor_workflow
from models.writing_feedback import GradingTier
from services.gemini_writing_grader import APIRetryFailedError


@pytest.mark.parametrize("graded", [True, False])
def test_background_grade_never_waits_on_the_loop(monkeypatch, graded):
    fake = base._FakeSupabase(responses=base._bg_essay_responses())
    log, table = [], fake.table

    def recorded(name):
        query = table(name)
        execute = query.execute

        def run():
            log.append(threading.get_ident())
            return execute()
        query.execute = run
        return query
    fake.table = recorded
    result = MagicMock(feedback=base._valid_feedback_obj(), model_used="gemini-2.5-pro", tokens_input=1,
                       tokens_output=1, cost_usd=0.001, grading_duration_ms=10, prompt_version="v1.0")
    grade = AsyncMock(return_value=result) if graded else AsyncMock(side_effect=APIRetryFailedError("down"))
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "get_grader", lambda: MagicMock(grade_essay=grade))
    monkeypatch.setattr(essay_service.writing_assignment_status_sync, "mark_assignment_graded", lambda _e: True)
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda *_a, **_k: None)
    for name in ("get_recurring_patterns", "get_band_trajectory", "get_sentence_structure_history"):
        monkeypatch.setattr(essay_service, name, lambda *_a, **_k: log.append(threading.get_ident()))

    asyncio.run(essay_service._bg_grade_essay(base._ESSAY_ID, base._JOB_ID))

    assert len(log) > 6 and threading.get_ident() not in log
    writes = [(c["table"], c["payload"]) for c in fake.calls if c["op"] == "update"]
    pointer = [i for i, (_t, p) in enumerate(writes) if "current_version" in p]
    if graded:
        status = [i for i, (t, p) in enumerate(writes) if t == "writing_essays" and p.get("status") == "graded"]
        done = [i for i, (t, p) in enumerate(writes) if t == "writing_jobs" and p.get("status") == "completed"]
        # One write: no moment where the essay reads as graded with the old version current.
        assert status == pointer and len(pointer) == 1 and pointer[0] < done[0]
    else:
        assert pointer == [] and ("writing_jobs", "queued") in [(t, p.get("status")) for t, p in writes]


def test_cancelled_while_saving_still_finishes_the_grade(monkeypatch):
    """Tắt máy chủ đúng lúc đang ghi: các bước sau khi chấm vẫn xong và việc được đóng."""
    fake = base._FakeSupabase(responses=base._bg_essay_responses())
    table, box = fake.table, {}

    def cancelling(name):
        query = table(name)
        if name == "writing_essays":
            update = query.update

            def on_update(payload, *a, **k):
                if payload.get("status") == "graded":
                    box["loop"].call_soon_threadsafe(box["task"].cancel)
                return update(payload, *a, **k)
            query.update = on_update
        return query
    fake.table = cancelling
    result = MagicMock(feedback=base._valid_feedback_obj(), model_used="gemini-2.5-pro", tokens_input=1,
                       tokens_output=1, cost_usd=0.001, grading_duration_ms=10, prompt_version="v1.0",
                       grading_tier=GradingTier.INSTRUCTOR)
    after = []
    monkeypatch.setattr(essay_service.writing_assignment_status_sync, "mark_assignment_graded",
                        lambda _id: after.append("assignment") or True)
    monkeypatch.setattr(essay_service, "_settle_writing_credit_after_grade",
                        lambda _id, **_k: after.append("credit") or True)
    monkeypatch.setattr(instructor_workflow, "create_review", lambda _id: after.append("review"))
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "get_grader", lambda: MagicMock(grade_essay=AsyncMock(return_value=result)))
    for name in ("get_recurring_patterns", "get_band_trajectory", "get_sentence_structure_history"):
        monkeypatch.setattr(essay_service, name, lambda *_a, **_k: None)

    async def run():
        box["loop"] = asyncio.get_running_loop()
        box["task"] = asyncio.create_task(essay_service._bg_grade_essay(base._ESSAY_ID, base._JOB_ID))
        with pytest.raises(asyncio.CancelledError):
            await box["task"]
    asyncio.run(run())

    writes = [(c["table"], c["payload"]) for c in fake.calls if c["op"] == "update"]
    assert ("writing_jobs", "completed") in [(t, p.get("status")) for t, p in writes]
    assert any("current_version" in p for _t, p in writes)
    assert after == ["assignment", "credit", "review"]
