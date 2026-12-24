"""Chấm lại hỏng ở bước xếp việc thì trả bài về như cũ; lưu duyệt không đè lên lượt chấm lại vừa bắt đầu."""

import pytest
from fastapi import BackgroundTasks, HTTPException

import test_admin_writing_regrade_claim as admin_case
from routers import admin_writing, instructor
from services import essay_service
from test_core_writing_admin_observation import world  # noqa: F401  (fixture)
from test_f2_compose_versions import _fj


def _press(world, monkeypatch, db):
    before = dict(status="delivered", analysis_level=3, is_manually_edited=True, regrade_count=2,
                  last_regraded_at="2026-11-01T00:00:00+00:00", last_regraded_by="gv-cu")
    admin_case._wire(world, monkeypatch, db)
    world.essay.update(before)
    monkeypatch.setattr(instructor, "supabase_admin", db)
    tasks = BackgroundTasks()
    return before, tasks, instructor.regrade_essay(
        None, world.id, tasks, instructor.RegradeBody(analysis_level=5), "auth")


@pytest.mark.asyncio
async def test_instructor_regrade_without_a_job_puts_the_essay_back(world, monkeypatch):
    before, tasks, press = _press(world, monkeypatch, admin_case._db(world, job_fails=True))
    with pytest.raises(HTTPException):
        await press
    assert {key: world.essay[key] for key in before} == before
    assert not tasks.tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("lookup_fails", [False, True])
async def test_instructor_regrade_stays_grading_while_a_job_may_exist(world, monkeypatch, lookup_fails):
    _before, tasks, press = _press(world, monkeypatch, admin_case._db(world, job_fails=lookup_fails))

    def boom(*_a, **_k):
        raise RuntimeError("down")
    monkeypatch.setattr(essay_service, "active_writing_job_exists" if lookup_fails else "estimate_eta_seconds", boom)
    with pytest.raises((HTTPException, RuntimeError)):
        await press
    assert world.essay["status"] == "grading"
    assert not tasks.tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("raced", [True, False])
async def test_admin_save_never_overwrites_a_regrade_that_just_started(world, monkeypatch, raced):
    monkeypatch.setattr(admin_writing, "supabase_admin", admin_case._db(world, lose_claim=raced))
    monkeypatch.setattr(essay_service, "upsert_composed_version", lambda *_a, **_k: 2)
    world.essay["status"] = "graded"
    save = admin_writing.update_feedback(world.id, _fj(2, (7, 7, 7, 7)), "auth")
    if raced:
        with pytest.raises(HTTPException) as caught:
            await save
        assert caught.value.status_code == 409 and world.essay["status"] == "grading"
    else:
        assert (await save)["status"] == "reviewed" == world.essay["status"]


def test_active_writing_job_exists_includes_running_status(monkeypatch):
    captured = {}

    class _Query:
        def select(self, *_a): return self
        def eq(self, col, val):
            captured[col] = val
            return self
        def in_(self, col, vals):
            captured[col] = list(vals)
            return self
        def limit(self, *_a): return self
        def execute(self):
            rows = [{"id": "j-run", "essay_id": "e-1", "status": "running"}]
            data = [r for r in rows if r["essay_id"] == captured.get("essay_id") and r["status"] in captured.get("status", [])]
            return type("R", (), {"data": data})()

    class _DB:
        def table(self, name):
            assert name == "writing_jobs"
            return _Query()

    monkeypatch.setattr(essay_service, "supabase_admin", _DB())
    assert essay_service.active_writing_job_exists("e-1") is True
    assert "running" in captured["status"]
