"""Mục 1261 · Commit 2 (D-1654): refuse NEW Writing assignment on promptless retake exams.

TESTPOLICY-0057 compliant: behavioral tests over real service functions + FakeSupabase.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from services import mock_exam_assignment_service as assign_svc
from services import mock_exam_audience_service as audience_svc
from services import mock_exam_service as exam_svc
from tests.test_mock_exam_workflow import FakeSupabase, _seed_exam


@pytest.fixture
def fake_db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_assignment_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_audience_service.supabase_admin", fake)
    return fake


def _window(days: int = 7) -> dict:
    now = datetime.now(timezone.utc)
    return {
        "open_from": (now - timedelta(hours=1)).isoformat(),
        "open_until": (now + timedelta(days=days)).isoformat(),
    }


def _seed_retake(fake, *, slot1=None, slot2=None, writing_started_at=None):
    exam = _seed_exam(fake, listening=True, reading=True)
    fake.table("mock_exams").update({
        "exam_mode": "retake",
        "writing_task1_prompt_id": slot1,
        "writing_task2_prompt_id": slot2,
        "writing_started_at": writing_started_at,
    }).eq("id", exam["id"]).execute()
    return fake.table("mock_exams").select("*").eq("id", exam["id"]).execute().data[0]


def test_new_writing_assignment_refused_atomically_even_if_writing_started_at_set(fake_db):
    exam = _seed_retake(
        fake_db,
        slot1=None,
        slot2=None,
        writing_started_at=datetime.now(timezone.utc).isoformat(),
    )
    # exam_has_writing() is True because writing_started_at is set — guard MUST use writing_tasks_set!
    assert exam_svc.exam_has_writing(exam) is True
    assert exam_svc.writing_tasks_set(exam) == []

    u_valid, u_new_w = str(uuid4()), str(uuid4())
    with pytest.raises(assign_svc.UnservableSkillError, match="Writing"):
        assign_svc.assign(
            exam["id"],
            [
                {"user_id": u_valid, "skills": ["listening"], **_window()},
                {"user_id": u_new_w, "skills": ["writing"], **_window()},
            ],
            created_by=str(uuid4()),
        )
    # Whole batch refused: 0 rows written even for the valid Listening-only student.
    assert fake_db.rows("mock_exam_assignments") == []


def test_precheck_mirror_refuses_new_writing_with_unservable_message(fake_db):
    exam = _seed_retake(fake_db, slot1=None, slot2=None)
    u_new = str(uuid4())
    with pytest.raises(audience_svc.AudienceError) as exc:
        audience_svc._precheck_mirror(
            exam,
            [{"student_id": str(uuid4()), "user_id": u_new, "skills": ["writing"], **_window()}],
        )
    assert exc.value.code == "skill_not_servable"
    assert "Writing" in str(exc.value)


def test_slot2_only_exam_allows_new_writing_assignment(fake_db):
    exam = _seed_retake(fake_db, slot1=None, slot2=str(uuid4()))
    u = str(uuid4())
    res = assign_svc.assign(
        exam["id"],
        [{"user_id": u, "skills": ["writing"], **_window()}],
        created_by=str(uuid4()),
    )
    assert res["assigned"] == [u]
    assert len(fake_db.rows("mock_exam_assignments")) == 1


def test_existing_writing_assignee_can_still_renew_and_start_section(fake_db):
    exam = _seed_retake(fake_db, slot1=None, slot2=None)
    u_old = str(uuid4())
    fake_db.seed("mock_exam_assignments", {
        "id": str(uuid4()),
        "exam_id": exam["id"],
        "user_id": u_old,
        "skills": ["listening", "writing"],
        **_window(days=3),
    })

    # servable_skills MUST keep "writing" so an already-assigned learner can start.
    assert "writing" in assign_svc.servable_skills(exam)

    # Renewing window via assign() must NOT be refused.
    res = assign_svc.assign(
        exam["id"],
        [{"user_id": u_old, "skills": ["listening", "writing"], **_window(days=10)}],
        created_by=str(uuid4()),
    )
    assert res["assigned"] == [u_old]

    # Mirror precheck also allows the existing Writing assignee to renew.
    audience_svc._precheck_mirror(
        exam,
        [{"student_id": str(uuid4()), "user_id": u_old, "skills": ["writing"], **_window(days=12)}],
    )


def test_failed_exam_read_assigns_nobody_then_a_retry_gets_the_real_verdict(fake_db, monkeypatch):
    exam = _seed_retake(fake_db, slot1=None, slot2=None)
    rows = [
        {"user_id": str(uuid4()), "skills": ["listening"], **_window()},
        {"user_id": str(uuid4()), "skills": ["writing"], **_window()},
    ]
    real_table = fake_db.table

    def table(name):
        if name == "mock_exams":  # only this read fails; assignment writes stay healthy
            raise RuntimeError("connection reset")
        return real_table(name)

    monkeypatch.setattr(fake_db, "table", table)
    with pytest.raises(assign_svc.ServableCheckError, match="chưa giao cho học viên nào"):
        assign_svc.assign(exam["id"], rows, created_by=str(uuid4()))
    assert fake_db.rows("mock_exam_assignments") == []

    monkeypatch.setattr(fake_db, "table", real_table)
    with pytest.raises(assign_svc.UnservableSkillError, match="Writing"):
        assign_svc.assign(exam["id"], rows, created_by=str(uuid4()))
    assert fake_db.rows("mock_exam_assignments") == []


def test_route_answers_a_retryable_503_with_the_reason(monkeypatch):
    import asyncio

    from fastapi import HTTPException

    from routers import admin_mock_exams as router

    async def admin(_authorization):
        return {"id": str(uuid4())}

    def unavailable(*_args, **_kwargs):
        raise assign_svc.ServableCheckError("chưa giao cho học viên nào")

    monkeypatch.setattr(router, "require_admin", admin)
    monkeypatch.setattr(router.assign_svc, "assign", unavailable)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(router.create_assignments(
            str(uuid4()), router.AssignBody(assignments=[]), authorization="Bearer x"))
    assert exc.value.status_code == 503
    assert exc.value.detail == {
        "error_code": "exam_check_unavailable", "message": "chưa giao cho học viên nào"}
