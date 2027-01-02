"""Mục 1332 (D-1774) — admin regrade reopens delivered instructor_reviews row."""

from __future__ import annotations

from unittest.mock import patch
from uuid import UUID

import pytest
from fastapi import BackgroundTasks

from routers import admin_writing
from services import instructor_workflow
from tests import test_instructor_regrade_647 as base
from tests.test_instructor_regrade_647 import world  # noqa: F401


@pytest.mark.asyncio
async def test_admin_regrade_delivered_teacher_essay_reopens_review_and_reaper_keeps_open(world, monkeypatch):
    base._wire_instructor(world, monkeypatch, base._db_from_world(world))
    world.essay["status"] = "delivered"

    tasks = BackgroundTasks()
    out = await admin_writing.trigger_regrade(world.id, tasks, admin_writing.RegradeRequest(), "auth")
    job = world.fake.store["writing_jobs"][0]
    assert out["job_id"] == job["id"]
    assert job["job_payload"] == {"restore_status": "delivered", "reopen_review": True}

    # Feed the exact job_payload emitted by admin_writing.trigger_regrade into _bg_grade_essay.
    db, essay_id, job_id, review_id, assignee = base._bg_world(
        job_payload=dict(job["job_payload"]),
        review_status="delivered",
    )
    order, _ = await base._run_bg(db, essay_id, job_id, restore_status_on_fail="delivered")
    assert order == ["settle_credit", "reopen_review"]
    rev = db.tables["instructor_reviews"][0]
    assert rev["status"] == "claimed"
    assert rev["claimed_by"] == assignee
    assert rev["delivered_at"] is None
    assert db.tables["writing_essays"][0]["status"] == "graded"

    # Reaper re-run keeps review claimed with same assignee.
    with patch.object(instructor_workflow, "supabase_admin", db):
        assert instructor_workflow.reopen_review_after_regrade(UUID(essay_id)) is None
    assert db.tables["instructor_reviews"][0]["status"] == "claimed"
    assert db.tables["instructor_reviews"][0]["claimed_by"] == assignee

    # Same assignee can deliver again without ConflictError.
    with patch.object(instructor_workflow, "supabase_admin", db):
        instructor_workflow.deliver(
            UUID(review_id),
            UUID(assignee),
            "Đã chấm lại",
            expected_essay_id=UUID(essay_id),
        )
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"
    assert db.tables["writing_essays"][0]["status"] == "delivered"


@pytest.mark.asyncio
async def test_admin_regrade_failure_leaves_essay_and_review_delivered(world, monkeypatch):
    base._wire_instructor(world, monkeypatch, base._db_from_world(world))
    world.essay["status"] = "delivered"

    tasks = BackgroundTasks()
    await admin_writing.trigger_regrade(world.id, tasks, admin_writing.RegradeRequest(), "auth")
    job = world.fake.store["writing_jobs"][0]

    db, essay_id, job_id, _review_id, _assignee = base._bg_world(
        job_payload=dict(job["job_payload"]),
        review_status="delivered",
    )
    order, _ = await base._run_bg(
        db,
        essay_id,
        job_id,
        restore_status_on_fail="delivered",
        error=base.AISafetyBlockError("blocked"),
    )
    assert order == []
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"


@pytest.mark.asyncio
async def test_admin_regrade_normal_tier_does_not_write_instructor_reviews(world, monkeypatch):
    base._wire_instructor(world, monkeypatch, base._db_from_world(world))
    world.essay["status"] = "delivered"

    tasks = BackgroundTasks()
    await admin_writing.trigger_regrade(world.id, tasks, admin_writing.RegradeRequest(), "auth")
    job = world.fake.store["writing_jobs"][0]

    db, essay_id, job_id, _review_id, _assignee = base._bg_world(
        job_payload=dict(job["job_payload"]),
        review_status=None,
    )
    db.tables["writing_essays"][0]["grading_tier"] = "standard"
    # Normal-tier essay: grader returns non-instructor tier -> zero writes to instructor_reviews.
    from services.essay_service import GradingTier
    from unittest.mock import AsyncMock

    fake_grader = base._fake_grader()
    orig_grade = fake_grader.grade_essay

    async def _normal_grade(*a, **k):
        res = await orig_grade(*a, **k)
        res.grading_tier = GradingTier.STANDARD
        return res

    fake_grader.grade_essay = _normal_grade
    inserts: list[str] = []
    mutated_review_rows: list[dict] = []
    orig_table = db.table

    def _spy(name: str):
        tbl = orig_table(name)
        orig_update = tbl.update
        orig_insert = tbl.insert

        def _wrap_exec(q, op: str):
            orig_exec = q.execute

            def _exec():
                resp = orig_exec()
                if name == "instructor_reviews" and resp.data:
                    mutated_review_rows.extend(resp.data)
                return resp

            q.execute = _exec
            return q

        def _u(*a, **k):
            return _wrap_exec(orig_update(*a, **k), "update")

        def _i(*a, **k):
            inserts.append(name)
            return _wrap_exec(orig_insert(*a, **k), "insert")

        tbl.update = _u
        tbl.insert = _i
        return tbl

    db.table = _spy
    with patch.object(base.essay_service, "get_grader", return_value=fake_grader):
        with (
            patch.object(base.essay_service, "supabase_admin", db),
            patch.object(instructor_workflow, "supabase_admin", db),
            patch.object(base.writing_assignment_status_sync, "supabase_admin", db),
            patch.object(base.essay_service, "get_recurring_patterns", return_value=None),
            patch.object(base.essay_service, "get_band_trajectory", return_value=None),
            patch.object(base.essay_service, "get_sentence_structure_history", return_value=None),
            patch.object(base.essay_service, "observe_writing_background", new=AsyncMock()),
            patch.object(base.essay_service, "_settle_writing_credit_after_grade"),
            patch.object(base.essay_service, "_owns_job", return_value=True),
        ):
            await base.essay_service._bg_grade_essay(
                essay_id, job_id, restore_status_on_fail="delivered"
            )
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert db.tables["instructor_reviews"] == []
    assert "instructor_reviews" not in inserts
    assert mutated_review_rows == []
