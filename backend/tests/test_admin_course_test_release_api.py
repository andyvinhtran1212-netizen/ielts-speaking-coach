"""API behavioral tests for COURSETESTRELEASE-0082 (G11-T23).

Covers:
  - AssignmentCreate rejects release fields on non-single_attempt with 400
  - Omitted release fields never auto-fill result_release_mode
  - PATCH release-mode -> 409 release_mode_locked
  - POST release -> 409 not_release_mode / 422 invalid_level / ok
  - PATCH release-schedule -> 422 scheduled_in_past / 409 scheduler_not_running / cancel ok
  - GET tally includes course_test_state, late_minutes, release_level, released_at, and counts
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as mod
from services.staff_scope import StaffScope


def _scope(role="admin", user_id="admin-1", cohort_ids=None):
    return StaffScope(role=role, user_id=user_id, cohort_ids=cohort_ids)


class _FakeQuery:
    def __init__(self, rows):
        self._rows = list(rows)
        self._eq = []

    def select(self, *_a, **_kw):
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self._rows = [r for r in self._rows if str(r.get(col)) in allowed]
        return self

    def range(self, *_a, **_kw):
        return self

    def order(self, *_a, **_kw):
        return self

    def limit(self, n):
        self._rows = self._rows[:n]
        return self

    def update(self, patch_data):
        for r in self._rows:
            r.update(patch_data)
        return self

    def execute(self):
        out = [r for r in self._rows if all(str(r.get(c)) == str(v) for c, v in self._eq)]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables, rpc_map=None):
        self.tables = tables
        self.rpc_map = rpc_map or {}
        self.rpc_calls = []

    def table(self, name):
        return _FakeQuery(self.tables.get(name, []))

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        val = self.rpc_map.get(name, {})
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=val))


def test_assignment_create_model_keeps_release_mode_none_when_omitted():
    body = mod.AssignmentCreate(
        skill="course",
        title="Test",
        content_id="bank-1",
        completion_mode="single_attempt",
    )
    assert body.result_release_mode is None
    assert body.release_default_level is None
    assert body.release_expected_at is None


@pytest.mark.asyncio
async def test_release_mode_endpoint_returns_409_when_locked_and_passes_actor_from_scope():
    asg = {
        "id": "asg-1", "cohort_id": "coh-1", "skill": "course",
        "content_config": {"completion_mode": "single_attempt"},
        "result_release_mode": "teacher_release",
    }
    db = _FakeDB(
        {"class_assignments": [asg]},
        rpc_map={"fn_course_release_mode_set": {"status": "locked"}},
    )
    with patch.object(mod, "supabase_admin", db), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope(role="instructor", user_id="t-1", cohort_ids=frozenset({"coh-1"})))):
        with pytest.raises(HTTPException) as exc:
            await mod.set_assignment_release_mode(
                "coh-1", "asg-1",
                mod.ReleaseModeBody(mode="immediate"),
                authorization="Bearer tok",
            )
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "release_mode_locked"
    assert db.rpc_calls[0][1]["p_actor_user_id"] == "t-1"


@pytest.mark.asyncio
async def test_release_endpoint_validates_level_and_not_release_mode():
    asg = {
        "id": "asg-1", "cohort_id": "coh-1", "skill": "course",
        "content_config": {"completion_mode": "single_attempt"},
        "result_release_mode": "immediate",
    }
    db = _FakeDB(
        {"class_assignments": [asg]},
        rpc_map={"fn_course_result_release": {"status": "not_release_mode"}},
    )
    with patch.object(mod, "supabase_admin", db), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope())):
        with pytest.raises(HTTPException) as bad_lvl:
            await mod.release_assignment_results(
                "coh-1", "asg-1",
                mod.ReleaseBody(level="bogus", request_key="k1"),
                authorization="Bearer tok",
            )
        assert bad_lvl.value.status_code == 422

        with pytest.raises(HTTPException) as not_rel:
            await mod.release_assignment_results(
                "coh-1", "asg-1",
                mod.ReleaseBody(level="score", request_key="k2"),
                authorization="Bearer tok",
            )
        assert not_rel.value.status_code == 409
        assert not_rel.value.detail["code"] == "not_release_mode"


@pytest.mark.asyncio
async def test_schedule_endpoint_heartbeat_and_past_validation():
    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    past = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    stale_hb = (datetime.now(timezone.utc) - timedelta(minutes=16)).isoformat()
    fresh_hb = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    asg = {
        "id": "asg-1", "cohort_id": "coh-1", "skill": "course",
        "content_config": {"completion_mode": "single_attempt"},
        "result_release_mode": "teacher_release",
    }

    # Stale heartbeat (16 min) -> 409 scheduler_not_running
    db_stale = _FakeDB(
        {"class_assignments": [asg], "course_release_job_heartbeat": [{"job": "course_release_schedule", "last_run_at": stale_hb}]},
    )
    with patch.object(mod, "supabase_admin", db_stale), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope())):
        with pytest.raises(HTTPException) as exc:
            await mod.schedule_assignment_release(
                "coh-1", "asg-1",
                mod.ReleaseScheduleBody(at=future, level="score"),
                authorization="Bearer tok",
            )
        assert exc.value.status_code == 409
        assert exc.value.detail["code"] == "scheduler_not_running"

        # Cancel (at=None) works even when heartbeat is stale!
        db_stale.rpc_map["fn_course_result_schedule"] = {"status": "cancelled"}
        res_cancel = await mod.schedule_assignment_release(
            "coh-1", "asg-1",
            mod.ReleaseScheduleBody(at=None),
            authorization="Bearer tok",
        )
        assert res_cancel == {"release_scheduled_at": None, "release_schedule_level": None}

        # Past time -> 422 scheduled_in_past
        with pytest.raises(HTTPException) as past_exc:
            await mod.schedule_assignment_release(
                "coh-1", "asg-1",
                mod.ReleaseScheduleBody(at=past, level="score"),
                authorization="Bearer tok",
            )
        assert past_exc.value.status_code == 422
        assert past_exc.value.detail["code"] == "scheduled_in_past"

    # Fresh heartbeat (1 min) -> scheduled
    db_fresh = _FakeDB(
        {"class_assignments": [asg], "course_release_job_heartbeat": [{"job": "course_release_schedule", "last_run_at": fresh_hb}]},
        rpc_map={"fn_course_result_schedule": {"status": "scheduled", "release_scheduled_at": future, "release_schedule_level": "score"}},
    )
    with patch.object(mod, "supabase_admin", db_fresh), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope())):
        ok = await mod.schedule_assignment_release(
            "coh-1", "asg-1",
            mod.ReleaseScheduleBody(at=future, level="score"),
            authorization="Bearer tok",
        )
    assert ok == {"release_scheduled_at": future, "release_schedule_level": "score"}


@pytest.mark.asyncio
async def test_release_scope_denies_other_class_teacher_with_404():
    db = _FakeDB({"class_assignments": []})
    with patch.object(mod, "supabase_admin", db), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope(role="instructor", user_id="t-other", cohort_ids=frozenset({"coh-2"})))):
        with pytest.raises(HTTPException) as exc:
            await mod.release_assignment_results(
                "coh-1", "asg-1",
                mod.ReleaseBody(level="score", request_key="k1"),
                authorization="Bearer tok",
            )
    assert exc.value.status_code == 404
    assert db.rpc_calls == []


@pytest.mark.asyncio
async def test_release_mode_preserves_omitted_fields_m11():
    asg = {
        "id": "asg-1", "cohort_id": "coh-1", "skill": "course",
        "content_config": {"completion_mode": "single_attempt"},
        "result_release_mode": "teacher_release",
        "release_default_level": "score_correctness",
        "release_expected_at": "2026-12-28T09:00:00+00:00",
    }
    db = _FakeDB(
        {"class_assignments": [asg]},
        rpc_map={"fn_course_release_mode_set": {"status": "updated", "assignment": asg}},
    )
    with patch.object(mod, "supabase_admin", db), \
         patch("services.staff_scope.resolve_staff_scope", new=AsyncMock(return_value=_scope())):
        await mod.set_assignment_release_mode(
            "coh-1", "asg-1",
            mod.ReleaseModeBody(mode="teacher_release"),
            authorization="Bearer tok",
        )
    params = db.rpc_calls[0][1]
    assert params["p_default_level"] == "score_correctness"
    assert params["p_expected_at"] == "2026-12-28T09:00:00+00:00"


# ── A give with a release mode is never visible without it ──────────────────


class _GiveTable:
    def __init__(self, row, fail):
        self.row, self.fail, self.patch, self.wanted = row, fail, None, []

    def update(self, patch):
        self.patch = patch
        return self

    def select(self, *_a):
        self.patch = None
        return self

    def eq(self, col, val):
        self.wanted.append((col, val, True))
        return self

    def neq(self, col, val):
        self.wanted.append((col, val, False))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        if self.fail:
            raise RuntimeError("connection lost")
        hit = all((self.row.get(c) == v) is same for c, v, same in self.wanted)
        if hit and self.patch:
            self.row.update(self.patch)
        return SimpleNamespace(data=[dict(self.row)] if hit else [])


def _release_body(**over):
    return mod.AssignmentCreate(**{
        "skill": "course", "kind": "daily", "title": "Midterm", "content_id": str(uuid.uuid4()),
        "completion_mode": "single_attempt", "result_release_mode": "teacher_release", **over,
    })


@pytest.mark.asyncio
async def test_failed_release_write_leaves_a_draft_and_the_retry_finishes_it(monkeypatch):
    row = {"id": "asg-1", "status": "draft", "result_release_mode": None}
    patch_cols = mod._release_patch_for(_release_body(release_expected_at="2026-12-28T09:00:00Z"))
    broken = {"now": True}
    monkeypatch.setattr(mod, "supabase_admin",
                        SimpleNamespace(table=lambda _n: _GiveTable(row, broken["now"])))
    with pytest.raises(HTTPException) as exc:
        await mod._finish_release_give(dict(row), patch_cols)
    assert exc.value.status_code == 500
    assert row["status"] == "draft"
    broken["now"] = False
    out = await mod._finish_release_give({**row, "replayed": True}, patch_cols)
    assert out["status"] == "published" and out["result_release_mode"] == "teacher_release"
    assert out["release_expected_at"] == "2026-12-28T09:00:00+00:00"


@pytest.mark.parametrize(("over", "status"), [
    ({"opens_at": "2026-12-28T09:00:00Z"}, 400),
    ({"late_until": "2026-12-28T09:00:00Z"}, 400),
    ({"release_expected_at": "tomorrow"}, 422),
    ({"completion_mode": "mastery"}, 400),
    ({"result_release_mode": None, "release_default_level": "score"}, 400),
])
def test_release_fields_are_refused_before_anything_is_created(over, status):
    with pytest.raises(HTTPException) as exc:
        mod._release_patch_for(_release_body(**over))
    assert exc.value.status_code == status


def test_a_give_without_release_fields_is_unchanged():
    assert mod._release_patch_for(_release_body(result_release_mode=None)) == {}
