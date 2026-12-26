"""WRITING-DRAFT-SERIAL-1 (item 703): a draft save names the revision it
replaces, so a request the browser gave up on cannot land over a later save.

The fake below keeps `writing_drafts` rows with PostgREST's semantics for the
statements the route uses: a conditional UPDATE returns the rows it changed, an
upsert that ignores duplicates returns nothing when the row exists, and every
write moves `updated_at` (trigger of migration 037).
"""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import writing_student as ws
from routers.writing_student import DraftUpsert, upsert_my_draft

ASSIGNMENT = "5b0c3c52-6a0e-4a7e-9d0f-0d2f3a5b7c11"
STUDENT = {"id": "student-1", "user_id": "user-1"}


class _Query:
    def __init__(self, db, table):
        self.db, self.table, self.filters, self.action, self.payload = db, table, [], None, None
        self.ignore = False

    def select(self, *_a, **_k):
        self.action = "select"
        return self

    def update(self, payload):
        self.action, self.payload = "update", payload
        return self

    def upsert(self, payload, on_conflict=None, ignore_duplicates=False):
        self.action, self.payload, self.ignore = "upsert", payload, ignore_duplicates
        return self

    def delete(self):
        self.action = "delete"
        return self

    def eq(self, column, value):
        self.filters.append((column, value))
        return self

    def in_(self, *_a):
        return self

    gt = limit = in_

    def execute(self):
        return SimpleNamespace(data=self.db.run(self))


class _Db:
    def __init__(self, status="in_progress"):
        self.assignment = {
            "id": ASSIGNMENT, "student_id": STUDENT["id"], "status": status,
            "renderer_affinity": "legacy",
            "renderer_affinity_claimed_at": "2026-05-01T00:00:00+00:00",
            "renderer_affinity_expires_at": "2099-01-01T00:00:00+00:00",
        }
        self.draft = None
        self.clock = 0
        self.before_draft_write = None

    def table(self, name):
        return _Query(self, name)

    def stamp(self):
        self.clock += 1
        return f"2026-12-23T10:00:00.{self.clock:06d}+00:00"

    def run(self, q):
        if q.table == "writing_assignments":
            if q.action == "update":
                if any(self.assignment[c] != v for c, v in q.filters):
                    return []
                self.assignment.update(q.payload)
            return [dict(self.assignment)]
        assert q.table == "writing_drafts"
        if q.action in ("update", "upsert") and self.before_draft_write:
            hook, self.before_draft_write = self.before_draft_write, None
            hook()
        matches = self.draft is not None and all(self.draft[c] == v for c, v in q.filters)
        if q.action == "select":
            return [dict(self.draft)] if matches else []
        if q.action == "delete":
            if matches:
                self.draft = None
            return []
        if q.action == "update":
            if not matches:
                return []
            self.draft.update(q.payload)
        else:
            if self.draft is not None and q.ignore:
                return []
            self.draft = {**(self.draft or {}), **q.payload}
        self.draft["updated_at"] = self.stamp()
        return [dict(self.draft)]

    def submit(self):
        self.assignment["status"] = "submitted"
        self.draft = None


@pytest.fixture
def db(monkeypatch):
    fake = _Db()
    monkeypatch.setattr(ws, "supabase_admin", fake)
    return fake


async def _save(text, **base):
    return await upsert_my_draft(
        assignment_id=ASSIGNMENT, body=DraftUpsert(draft_text=text, **base), student=STUDENT,
    )


def save(text, **base):
    return asyncio.run(_save(text, **base))


def refused(text, **base):
    with pytest.raises(HTTPException) as caught:
        save(text, **base)
    assert caught.value.status_code == 409
    return caught.value.detail


def test_each_save_replaces_the_revision_before_it(db):
    first = save("one", base_updated_at=None)
    second = save("one two", base_updated_at=first["updated_at"])
    assert db.draft["draft_text"] == "one two"
    assert second["updated_at"] == db.draft["updated_at"] != first["updated_at"]


def test_an_older_request_held_up_in_the_server_cannot_replace_the_newer_text(db, monkeypatch):
    base = save("start", base_updated_at=None)["updated_at"]
    release = threading.Event()
    gates = iter([lambda: release.wait(5), lambda: None])
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _assignment: next(gates)())

    async def scenario():
        older = asyncio.create_task(_save("older", base_updated_at=base))
        await asyncio.sleep(0.05)  # it is past the checks, waiting before its write
        newer = await _save("newest", base_updated_at=base)
        release.set()
        with pytest.raises(HTTPException) as caught:
            await older
        return newer, caught.value

    newer, error = asyncio.run(scenario())
    assert (error.status_code, error.detail["code"]) == (409, "draft_changed")
    assert error.detail["updated_at"] == newer["updated_at"]
    assert db.draft["draft_text"] == "newest"


def test_when_the_older_request_lands_first_the_newer_one_learns_the_revision_and_saves(db):
    base = save("start", base_updated_at=None)["updated_at"]
    save("older", base_updated_at=base)
    detail = refused("newest", base_updated_at=base)
    save("newest", base_updated_at=detail["updated_at"])
    assert db.draft["draft_text"] == "newest"


def test_two_first_saves_only_one_creates_the_draft(db):
    save("newest", base_updated_at=None)
    detail = refused("older", base_updated_at=None)
    assert detail["code"] == "draft_changed"
    assert detail["updated_at"] == db.draft["updated_at"]
    assert db.draft["draft_text"] == "newest"


def test_a_late_save_over_a_submitted_draft_creates_nothing(db):
    base = save("start", base_updated_at=None)["updated_at"]
    db.before_draft_write = db.submit
    detail = refused("late", base_updated_at=base)
    assert (detail["code"], detail["updated_at"]) == ("draft_changed", None)
    assert db.draft is None


def test_a_late_first_save_after_the_submission_is_taken_back(db):
    db.before_draft_write = db.submit
    detail = refused("late", base_updated_at=None)
    assert detail == "Bài viết đã đổi trạng thái. Vui lòng tải lại."
    assert db.draft is None


def test_a_client_that_names_no_revision_writes_as_before(db):
    save("one", base_updated_at=None)
    save("from the exam room")
    assert db.draft["draft_text"] == "from the exam room"
