"""Chấm Writing ở nền: không lệnh DB nào chạy trên vòng sự kiện, con trỏ bản hiện hành vẫn ghi sau cùng."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import AsyncMock, MagicMock

import pytest

import test_essay_service as base
from services import essay_service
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
        assert status[0] < pointer[0] < done[0]
    else:
        assert pointer == [] and ("writing_jobs", "queued") in [(t, p.get("status")) for t, p in writes]
