"""Behavioral tests for Mục 1214 (D-1580) — single-task Writing mock exams."""

from __future__ import annotations

import logging
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from routers import mock_exams
from services import mock_exam_service as svc

_USER = {"id": "00000000-0000-0000-0000-0000000000aa"}
_AUTH = {"Authorization": "Bearer faketoken"}
_SITTING_ID = "00000000-0000-0000-0000-0000000000bb"
_EXAM_ID = "00000000-0000-0000-0000-0000000000cc"


async def _get_json(path: str):
    import main as app_main

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app_main.app, raise_app_exceptions=False),
        base_url="http://test",
    ) as client:
        return await client.get(path, headers=_AUTH)


def _call_result_sync(sitting: dict, review: dict, exam_fn, delivered: set[str] | None = None):
    with patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.get_published_exam_by_id", side_effect=exam_fn), \
         patch("routers.mock_exams.svc.lr_skill_states", return_value=[]), \
         patch("routers.mock_exams.svc._audience_row", return_value=None), \
         patch("routers.mock_exams.review_wf.get_review_for_sitting", return_value=review), \
         patch("routers.mock_exams.essay_service.delivered_essay_ids", return_value=delivered or set()):
        return mock_exams._result_sync(_SITTING_ID, _USER["id"])


def test_task1_only_exam_omits_task2_on_trf():
    exam = {
        "id": _EXAM_ID,
        "listening_test_id": "lt-1",
        "reading_test_id": "rt-1",
        "writing_task1_prompt_id": "wp-1",
        "writing_task2_prompt_id": None,
    }
    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
        "writing_submission": {"task1": {"text": "word " * 160, "word_count": 160}},
    }
    res = _call_result_sync(sitting, {"final_bands": {"writing": 6.5}}, lambda _eid: dict(exam))
    assert [t["task"] for t in res["writing_tasks"]] == ["task1"]


def test_task2_only_exam_omits_task1_on_trf():
    exam = {
        "id": _EXAM_ID,
        "listening_test_id": "lt-1",
        "reading_test_id": "rt-1",
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": "wp-2",
    }
    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
        "essay_task2_id": "essay-2",
        "writing_submission": {"task2": {"word_count": 280}},
    }
    res = _call_result_sync(
        sitting,
        {"final_bands": {"writing": 7.0}},
        lambda _eid: dict(exam),
        delivered={"essay-2"},
    )
    assert [t["task"] for t in res["writing_tasks"]] == ["task2"]
    assert res["writing_tasks"][0]["state"] == "delivered"


def test_both_tasks_configured_keeps_missing_task():
    exam = {
        "id": _EXAM_ID,
        "writing_task1_prompt_id": "wp-1",
        "writing_task2_prompt_id": "wp-2",
    }
    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
        "essay_task2_id": "essay-2",
        "writing_submission": {"task2": {"word_count": 260}},
    }
    res = _call_result_sync(
        sitting,
        {"final_bands": {"writing": 6.0}},
        lambda _eid: dict(exam),
        delivered={"essay-2"},
    )
    by_task = {t["task"]: t for t in res["writing_tasks"]}
    assert set(by_task) == {"task1", "task2"}
    assert by_task["task1"]["state"] == "missing"
    assert by_task["task2"]["state"] == "delivered"


def test_task2_only_keeps_task1_when_text_or_word_count_or_essay_id_present():
    # (a) raw text in task1
    s_text = {
        "writing_submission": {"task1": {"text": "Some learner response", "word_count": 3}},
    }
    assert [t["task"] for t in svc.writing_task_states(s_text, set(), tasks_set=["task2"])] == ["task1", "task2"]

    # (b) purged text but word_count still stored
    s_wc = {
        "writing_submission": {"task1": {"text": None, "word_count": 170}},
    }
    assert [t["task"] for t in svc.writing_task_states(s_wc, set(), tasks_set=["task2"])] == ["task1", "task2"]

    # (c) essay_task1_id attached even with empty submission blob
    s_eid = {
        "essay_task1_id": "essay-1",
        "writing_submission": {},
    }
    assert [t["task"] for t in svc.writing_task_states(s_eid, {"essay-1"}, tasks_set=["task2"])] == ["task1", "task2"]

    # (d) default tasks_set=None keeps legacy behavior (both tasks)
    assert [t["task"] for t in svc.writing_task_states({}, set())] == ["task1", "task2"]


def test_room_content_reports_writing_tasks_set_from_prompt_ids_even_when_unreadable(monkeypatch):
    exam = {
        "id": _EXAM_ID,
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": "dangling-wp-2",
    }

    class _EmptyTable:
        def select(self, *_a, **_k):
            return self

        def eq(self, *_a, **_k):
            return self

        def limit(self, *_a, **_k):
            return self

        def execute(self):
            return SimpleNamespace(data=[])

    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda _eid: dict(exam))
    monkeypatch.setattr(svc, "supabase_admin", SimpleNamespace(table=lambda _t: _EmptyTable()))

    content = svc.get_exam_content_for_sitting({"mock_exam_id": _EXAM_ID, "assigned_skills": None})
    assert content["writing_task1"] is None
    assert content["writing_task2"] is None
    assert content["writing_tasks_set"] == ["task2"]

    # Retake without Writing -> empty list
    retake = svc.get_exam_content_for_sitting({"mock_exam_id": _EXAM_ID, "assigned_skills": ["listening", "reading"]})
    assert retake["writing_tasks_set"] == []


@pytest.mark.anyio
async def test_sitting_state_endpoint_exposes_writing_tasks_set():
    exam = {
        "id": _EXAM_ID,
        "exam_mode": "sequential",
        "active_section": "writing",
        "writing_task1_prompt_id": "wp-1",
        "writing_task2_prompt_id": None,
    }
    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "in_progress",
        "assigned_skills": None,
    }

    class _EmptyTable:
        def select(self, *_a, **_k):
            return self

        def eq(self, *_a, **_k):
            return self

        def limit(self, *_a, **_k):
            return self

        def execute(self):
            return SimpleNamespace(data=[])

    with patch("routers.mock_exams.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.mock_exams.svc.get_sitting", return_value=sitting), \
         patch("routers.mock_exams.svc.get_published_exam_by_id", return_value=exam), \
         patch("routers.mock_exams.svc.supabase_admin", SimpleNamespace(table=lambda _t: _EmptyTable())), \
         patch("routers.mock_exams.attach_signed_image_urls"):
        resp = await _get_json(f"/api/mock-exams/sittings/{_SITTING_ID}")

    assert resp.status_code == 200, resp.text
    assert resp.json()["exam"]["writing_tasks_set"] == ["task1"]


def test_result_reads_exam_row_exactly_once():
    calls = 0

    def _exam_lookup(_eid):
        nonlocal calls
        calls += 1
        return {
            "id": _EXAM_ID,
            "cohort_id": "cohort-1",
            "writing_task1_prompt_id": None,
            "writing_task2_prompt_id": "wp-2",
        }

    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
    }
    res = _call_result_sync(sitting, {"final_bands": {"writing": 6.0}}, _exam_lookup)
    assert calls == 1
    assert res["is_assigned"] is True
    assert [t["task"] for t in res["writing_tasks"]] == ["task2"]


def test_result_exam_lookup_error_keeps_both_tasks_and_logs(caplog):
    def _boom(_eid):
        raise RuntimeError("db timeout")

    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
    }
    with caplog.at_level(logging.WARNING, logger="routers.mock_exams"):
        res = _call_result_sync(sitting, {"final_bands": {"writing": 6.0}}, _boom)

    assert [t["task"] for t in res["writing_tasks"]] == ["task1", "task2"]
    assert res["is_assigned"] is None
    assert any("exam lookup failed" in rec.message for rec in caplog.records)


def test_result_both_prompts_empty_with_writing_keeps_both_tasks_and_logs(caplog):
    exam = {
        "id": _EXAM_ID,
        "cohort_id": "cohort-1",
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": None,
    }
    sitting = {
        "id": _SITTING_ID,
        "mock_exam_id": _EXAM_ID,
        "user_id": _USER["id"],
        "status": "released",
        "assigned_skills": ["writing"],
    }
    with caplog.at_level(logging.WARNING, logger="routers.mock_exams"):
        res = _call_result_sync(sitting, {"final_bands": {"writing": 6.0}}, lambda _eid: dict(exam))

    assert [t["task"] for t in res["writing_tasks"]] == ["task1", "task2"]
    assert any("writing_tasks_set empty" in rec.message for rec in caplog.records)
