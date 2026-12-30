"""Mục 918 (D-1190) — CLASS-CLOSE-WARN-OPENED-1 backend tests."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as aca
from services import class_assignment_service as cas
from services.quiz_service import sessions as quiz_sessions


class _FakeQ:
    def __init__(self, table: str, rows: list[dict], *, fail_on: str | None = None):
        self._table = table
        self._rows = rows
        self._fail_on = fail_on
        self._op = "select"
        self._payload: dict | None = None
        self._filters: list = []

    def select(self, _cols: str):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._filters.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def limit(self, _n: int):
        return self

    def order(self, col: str, desc: bool = False):
        self._rows = sorted(self._rows, key=lambda r: str(r.get(col) or ""), reverse=desc)
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def execute(self):
        if self._fail_on == self._table:
            raise RuntimeError(f"boom on {self._table}")
        matched = [r for r in self._rows if all(f(r) for f in self._filters)]
        if hasattr(self, "_range"):
            s, e = self._range
            matched = matched[s:e + 1]
        if self._op == "update":
            out = []
            for r in matched:
                r.update(self._payload or {})
                out.append(dict(r))
            return type("Resp", (), {"data": out})()
        return type("Resp", (), {"data": [dict(r) for r in matched]})()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_on: str | None = None, rpc_result=False, rpc_exc: Exception | None = None):
        self.tables = tables
        self.fail_on = fail_on
        self.rpc_result = rpc_result
        self.rpc_exc = rpc_exc

    def table(self, name: str):
        return _FakeQ(name, self.tables.get(name, []), fail_on=self.fail_on)

    def rpc(self, _name: str, _params: dict):
        class _R:
            def __init__(self, res, exc):
                self._res = res
                self._exc = exc

            def execute(self):
                if self._exc:
                    raise self._exc
                return type("Resp", (), {"data": self._res})()

        return _R(self.rpc_result, self.rpc_exc)


FUTURE_DUE = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
PAST_DUE = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()


def _setup_patch(monkeypatch, *, asg: dict, opened_count: int | None = 2, count_exc: Exception | None = None):
    db = _FakeDB({"class_assignments": [asg]})
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(aca, "supabase_admin", db)
    if count_exc is not None:
        monkeypatch.setattr(aca, "count_opened_unsubmitted", lambda *_a, **_kw: (_ for _ in ()).throw(count_exc))
    else:
        monkeypatch.setattr(aca, "count_opened_unsubmitted", lambda *_a, **_kw: opened_count)
    return db


@pytest.mark.parametrize("skill,expected_suffix", [
    ("speaking", "Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được."),
    ("reading", "Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được."),
    ("listening", "Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được."),
    ("course", "Đóng bài thì các em không nộp được nữa."),
    ("grammar", "Đóng bài thì các em không nộp được nữa."),
])
def test_close_warns_with_skill_specific_message(monkeypatch, skill, expected_suffix):
    asg = {"id": "a1", "cohort_id": "c1", "status": "published", "skill": skill, "due_at": FUTURE_DUE}
    db = _setup_patch(monkeypatch, asg=asg, opened_count=2)

    with pytest.raises(HTTPException) as err:
        asyncio.run(aca.update_assignment("c1", "a1", aca.AssignmentPatch(status="archived"), authorization="Bearer tok"))
    assert err.value.status_code == 409
    assert err.value.detail["needs_confirm"] is True
    assert err.value.detail["opened_unsubmitted"] == 2
    assert err.value.detail["message"] == f"2 em đã mở bài mà chưa nộp. {expected_suffix}"
    assert db.tables["class_assignments"][0]["status"] == "published"


def test_close_confirm_grows_reasks_and_shrink_allows(monkeypatch):
    asg = {"id": "a1", "cohort_id": "c1", "status": "published", "skill": "course", "due_at": FUTURE_DUE}
    db = _setup_patch(monkeypatch, asg=asg, opened_count=3)

    # Grew from 2 -> 3: re-ask with stale_confirmation=True
    with pytest.raises(HTTPException) as err:
        asyncio.run(aca.update_assignment(
            "c1", "a1",
            aca.AssignmentPatch(status="archived", confirm_close=True, confirmed_opened_unsubmitted=2),
            authorization="Bearer tok",
        ))
    assert err.value.status_code == 409
    assert err.value.detail["stale_confirmation"] is True
    assert err.value.detail["opened_unsubmitted"] == 3

    # Shrunk from 4 -> 3: allow closing
    res = asyncio.run(aca.update_assignment(
        "c1", "a1",
        aca.AssignmentPatch(status="archived", confirm_close=True, confirmed_opened_unsubmitted=4),
        authorization="Bearer tok",
    ))
    assert res["status"] == "archived"
    assert db.tables["class_assignments"][0]["status"] == "archived"


def test_close_count_error_twice_allows_and_recovery_reasks(monkeypatch):
    asg = {"id": "a1", "cohort_id": "c1", "status": "published", "skill": "course", "due_at": FUTURE_DUE}
    db = _setup_patch(monkeypatch, asg=asg, count_exc=RuntimeError("db down"))

    # First failure -> 409 with null count (no number in message)
    with pytest.raises(HTTPException) as err:
        asyncio.run(aca.update_assignment("c1", "a1", aca.AssignmentPatch(status="archived"), authorization="Bearer tok"))
    assert err.value.status_code == 409
    assert err.value.detail["opened_unsubmitted"] is None
    assert err.value.detail["count_failed"] is True
    assert "Không đếm được số em đang làm dở" in err.value.detail["message"]

    # If next confirm recovers and sees 2 learners -> MUST re-ask with count 2
    monkeypatch.setattr(aca, "count_opened_unsubmitted", lambda *_a, **_kw: 2)
    with pytest.raises(HTTPException) as err2:
        asyncio.run(aca.update_assignment(
            "c1", "a1",
            aca.AssignmentPatch(status="archived", confirm_close=True, confirmed_count_failed=True),
            authorization="Bearer tok",
        ))
    assert err2.value.status_code == 409
    assert err2.value.detail["opened_unsubmitted"] == 2
    assert err2.value.detail["stale_confirmation"] is True

    # Two consecutive count errors -> allow closing
    monkeypatch.setattr(aca, "count_opened_unsubmitted", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("still down")))
    res = asyncio.run(aca.update_assignment(
        "c1", "a1",
        aca.AssignmentPatch(status="archived", confirm_close=True, confirmed_count_failed=True),
        authorization="Bearer tok",
    ))
    assert res["status"] == "archived"
    assert db.tables["class_assignments"][0]["status"] == "archived"


@pytest.mark.parametrize("status,due_at,target", [
    ("archived", FUTURE_DUE, "archived"),   # already closed
    ("archived", FUTURE_DUE, "published"),  # re-publish
    ("published", PAST_DUE, "archived"),    # past due
])
def test_close_skips_prompt_when_not_active_transition(monkeypatch, status, due_at, target):
    asg = {"id": "a1", "cohort_id": "c1", "status": status, "skill": "course", "due_at": due_at}
    _setup_patch(monkeypatch, asg=asg, opened_count=5)
    res = asyncio.run(aca.update_assignment("c1", "a1", aca.AssignmentPatch(status=target), authorization="Bearer tok"))
    assert res["status"] == target


def test_close_zero_opened_goes_straight_through(monkeypatch):
    asg = {"id": "a1", "cohort_id": "c1", "status": "published", "skill": "course", "due_at": FUTURE_DUE}
    _setup_patch(monkeypatch, asg=asg, opened_count=0)
    res = asyncio.run(aca.update_assignment("c1", "a1", aca.AssignmentPatch(status="archived"), authorization="Bearer tok"))
    assert res["status"] == "archived"


def test_delete_409_messages_use_dong_bai(monkeypatch):
    expected = "Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài."
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value={"id": "admin-1"}))

    monkeypatch.setattr(aca, "supabase_admin", _FakeDB({}, rpc_result=False))
    with pytest.raises(HTTPException) as err1:
        asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer tok"))
    assert (err1.value.status_code, err1.value.detail) == (409, expected)

    monkeypatch.setattr(
        aca, "supabase_admin",
        _FakeDB({}, rpc_exc=RuntimeError("cannot delete assignment item with advanced vocabulary evidence")),
    )
    with pytest.raises(HTTPException) as err2:
        asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer tok"))
    assert (err2.value.status_code, err2.value.detail) == (409, expected)


def test_shared_count_opened_unsubmitted_excludes_left_and_keeps_raw_on_error(monkeypatch):
    items = [
        {"id": "i1", "assignment_id": "a1", "student_id": "s1", "opened_at": "2026-12-20T00:00:00Z", "submitted_at": None},
        {"id": "i2", "assignment_id": "a1", "student_id": "s2", "opened_at": "2026-12-20T00:00:00Z", "submitted_at": None},
        {"id": "i3", "assignment_id": "a1", "student_id": "s3", "opened_at": "2026-12-20T00:00:00Z", "submitted_at": "2026-12-21T00:00:00Z"},
    ]
    db = _FakeDB({"class_assignment_items": items})
    monkeypatch.setattr("services.class_membership_service.left_memberships_for_cohort", lambda *_a, **_kw: {"s2": "2026-12-21T00:00:00Z"})
    assert cas.count_opened_unsubmitted(db, "c1", "a1") == 1

    monkeypatch.setattr("services.class_membership_service.left_memberships_for_cohort", lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("boom")))
    assert cas.count_opened_unsubmitted(db, "c1", "a1") == 2


def test_quiz_closed_mid_attempt_returns_closed_message_not_overdue(monkeypatch):
    db = _FakeDB({
        "class_assignment_items": [{"id": "it-1", "assignment_id": "a1", "user_id": "u1"}],
        "class_assignments": [{"id": "a1", "skill": "course", "status": "archived", "due_at": FUTURE_DUE, "content_config": {}}],
    })
    monkeypatch.setattr(quiz_sessions, "supabase_admin", db)
    monkeypatch.setattr(quiz_sessions, "assignment_timer_state", lambda *_a, **_kw: {"is_timed": False, "is_expired": False})
    with pytest.raises(HTTPException) as err:
        quiz_sessions._assert_course_session_accepting(
            {"id": "qs-1", "class_assignment_item_id": "it-1", "user_id": "u1"},
            ended_by="completed",
        )
    assert err.value.status_code == 409
    assert err.value.detail == "Bài này đã đóng nên không nhận nộp nữa."
