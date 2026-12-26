"""Trang giáo viên phụ: DB không chạy trên vòng sự kiện; bấm chấm lại hai lần chỉ xếp một lượt AI."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, HTTPException

from offloop_harness import recorder
from routers import instructor
from services import essay_service


@pytest.mark.parametrize("level", [None, 4])
def test_two_quick_regrades_queue_one_paid_job(monkeypatch, level):
    essay = {"id": "e1", "status": "graded", "is_flagged": False, "analysis_level": 3, "regrade_count": 0}
    both_read, lock, db_threads, jobs = threading.Barrier(2), threading.Lock(), set(), []

    class Query:
        def __init__(self):
            self.payload, self.where = None, {}

        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def update(self, payload):
            self.payload = payload
            return self

        def eq(self, column, value):
            self.where[column] = value
            return self

        def execute(self):
            db_threads.add(threading.get_ident())
            if self.payload is None:
                row = dict(essay)
                both_read.wait(5)          # cả hai lượt bấm đều đọc thấy "graded"
                return SimpleNamespace(data=[row])
            with lock:
                if self.where.get("status", essay["status"]) != essay["status"]:
                    return SimpleNamespace(data=[])
                essay.update(self.payload)
                return SimpleNamespace(data=[dict(essay)])

    owned = []
    monkeypatch.setattr(instructor, "supabase_admin", SimpleNamespace(table=lambda _n: Query()))
    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value="gv"))
    monkeypatch.setattr(instructor, "assert_essay_owned", recorder(owned))
    monkeypatch.setattr(instructor, "observe_writing_batch", AsyncMock())
    monkeypatch.setattr(essay_service, "live_version_count", lambda _e: 1)
    monkeypatch.setattr(essay_service, "schedule_grading_job",
                        lambda **k: jobs.append(k) or {"job_id": str(uuid4()), "eta_seconds": 1})

    async def press():
        try:
            await instructor.regrade_essay(None, uuid4(), BackgroundTasks(), instructor.RegradeBody(analysis_level=level), "x")
            return 202
        except HTTPException as exc:
            return exc.status_code

    async def both():
        return await asyncio.gather(press(), press())
    assert sorted(asyncio.run(both())) == [202, 409]
    assert len(jobs) == 1 and jobs[0]["restore_status"] == "graded" and essay["regrade_count"] == 1
    assert threading.get_ident() not in db_threads | set(owned)


def test_a_note_never_overwrites_a_regrade_that_just_started(monkeypatch):
    essay, seen = {"status": "graded"}, []

    class Query:
        payload = None

        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def update(self, payload):
            self.payload = payload
            return self

        def eq(self, column, value):
            if column == "status":
                self.status = value
            return self

        def execute(self):
            if self.payload is None:
                row = dict(essay)
                essay["status"] = "grading"      # lượt chấm lại chen vào ngay sau khi đọc
                return SimpleNamespace(data=[row])
            seen.append(self.status)
            if self.status != essay["status"]:
                return SimpleNamespace(data=[])
            essay.update(self.payload)
            return SimpleNamespace(data=[dict(essay)])

    monkeypatch.setattr(instructor, "supabase_admin", SimpleNamespace(table=lambda _n: Query()))
    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value="gv"))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda *_a: None)
    with pytest.raises(HTTPException) as caught:
        asyncio.run(instructor.update_instructor_note(None, uuid4(), instructor.InstructorNoteBody(instructor_note="x"), "x"))
    assert caught.value.status_code == 409 and seen == ["graded"] and essay["status"] == "grading"


def test_two_quick_revoke_deliveries_only_one_succeeds(monkeypatch):
    essay = {"id": "e1", "status": "delivered", "delivered_at": "2026-12-26T00:00:00Z", "deleted_at": None}
    both_read, lock, synced, mutated = threading.Barrier(2), threading.Lock(), [], []

    class Query:
        def __init__(self):
            self.payload, self.where = None, {}

        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def update(self, payload):
            self.payload = payload
            return self

        def eq(self, column, value):
            self.where[column] = value
            return self

        def execute(self):
            if self.payload is None:
                row = dict(essay)
                both_read.wait(5)          # cả hai lượt bấm đều đọc thấy "delivered"
                return SimpleNamespace(data=[row])
            with lock:
                if self.where.get("status", essay["status"]) != essay["status"]:
                    return SimpleNamespace(data=[])
                essay.update(self.payload)
                return SimpleNamespace(data=[dict(essay)])

    monkeypatch.setattr(instructor, "supabase_admin", SimpleNamespace(table=lambda _n: Query()))
    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value="gv"))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda *_a: None)
    monkeypatch.setattr(instructor, "note_writing_mutation", lambda eid: mutated.append(eid))
    monkeypatch.setattr(instructor.instructor_workflow, "sync_revoke_review", lambda eid: synced.append(str(eid)))
    monkeypatch.setattr(instructor, "observe_writing_batch", AsyncMock())

    eid = uuid4()

    async def press():
        try:
            await instructor.revoke_delivery(None, eid, "x")
            return 200
        except HTTPException as exc:
            return exc.status_code

    async def both():
        return await asyncio.gather(press(), press())

    assert sorted(asyncio.run(both())) == [200, 409]
    assert essay["status"] == "reviewed" and essay["delivered_at"] is None
    assert len(mutated) == 1 and len(synced) == 1
