"""Tests for GET /admin/learners/{ref}/speaking-progress-4w (ADMIN-LEARNER-SPEAKING-4W-1, D-491)."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import patch

import pytest
from fastapi import HTTPException, Response

from routers import admin_learner_profile as admin_mod
from routers import speaking_insights as learner_mod
from services.admin_learner_directory import Person
from tests.test_speaking_progress_4w import _FakeDB, _mark, _session

_NOW = datetime(2026, 4, 29, 5, 0, tzinfo=timezone.utc)


def _person(ref: str = "u-1", user_id: str | None = "u-1") -> Person:
    user = {"id": user_id} if user_id is not None else None
    student_id = ref if (user_id is None and ref) else "s-1"
    return Person(user=user, student={"id": student_id})


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return _NOW if tz is not None else _NOW.replace(tzinfo=None)


def _sample_db(*, include_sitting: bool = False):
    sessions = [
        _session("w1-a", "2026-04-06T03:00:00Z", band_p=5.5, band_fc=6.0),
        _session("w1-b", "2026-04-07T03:00:00Z", band_p=6.5, band_fc=6.0),
        _session("w4-a", "2026-04-27T03:00:00Z", band_p=7.0, band_fc=6.5),
        _session("w4-b", "2026-04-28T03:00:00Z", band_p=7.0, band_fc=7.5),
    ]
    if include_sitting:
        sessions.append(
            _session("sit-1", "2026-04-28T04:00:00Z", band_p=9.0, band_fc=9.0, sitting_id="mock-1")
        )
    marks = [
        _mark("w1-a", "2026-04-06T03:10:00Z", 110, part=2),
        _mark("w1-a", "2026-04-06T03:11:00Z", 115, part=2),
        _mark("w1-a", "2026-04-06T03:12:00Z", 120, part=3),
        _mark("w1-b", "2026-04-07T03:10:00Z", 125, part=2),
        _mark("w1-b", "2026-04-07T03:11:00Z", 130, part=3),
        _mark("w4-a", "2026-04-27T03:10:00Z", 135, part=2),
        _mark("w4-a", "2026-04-27T03:11:00Z", 140, part=2),
        _mark("w4-a", "2026-04-27T03:12:00Z", 145, part=3),
        _mark("w4-b", "2026-04-28T03:10:00Z", 150, part=2),
        _mark("w4-b", "2026-04-28T03:11:00Z", 155, part=3),
    ]
    if include_sitting:
        marks.append(_mark("sit-1", "2026-04-28T04:10:00Z", 200, part=2))
    return _FakeDB(sessions=sessions, marks=marks)


async def _call_admin(db, *, person=None, auth_error: HTTPException | None = None, resolve_error: HTTPException | None = None):
    async def _require_admin(_hdr):
        if auth_error is not None:
            raise auth_error
        return {"id": "admin-1", "role": "admin"}

    async def _resolve_person(_ref):
        if resolve_error is not None:
            raise resolve_error
        return person if person is not None else _person()

    resp = Response()
    with patch.object(admin_mod, "supabase_admin", db), \
         patch.object(admin_mod, "require_admin", side_effect=_require_admin), \
         patch.object(admin_mod, "_person", side_effect=_resolve_person), \
         patch.object(admin_mod, "datetime", _FixedDatetime):
        out = await admin_mod.get_learner_speaking_progress_4w("u-1", resp, authorization="Bearer t")
    return out, resp


async def _call_learner(db, user_id="u-1"):
    async def _auth(_hdr):
        return {"id": user_id}

    resp = Response()
    with patch.object(learner_mod, "supabase_admin", db), \
         patch.object(learner_mod, "get_supabase_user", side_effect=_auth), \
         patch.object(learner_mod, "datetime", _FixedDatetime):
        out = await learner_mod.get_progress_4w(resp, authorization="Bearer t")
    return out, resp


@pytest.mark.asyncio
async def test_admin_payload_matches_learner_payload_exactly_and_sets_no_store():
    db_learner = _sample_db(include_sitting=True)
    db_admin = _sample_db(include_sitting=True)

    learner_out, learner_resp = await _call_learner(db_learner)
    admin_out, admin_resp = await _call_admin(db_admin)

    assert admin_out.model_dump() == learner_out.model_dump()
    assert admin_out.no_account is False
    assert learner_out.no_account is False
    assert admin_resp.headers["Cache-Control"] == "private, no-store"
    assert learner_resp.headers["Cache-Control"] == "private, no-store"


@pytest.mark.asyncio
async def test_sealed_sitting_sessions_are_excluded_for_admin():
    without_sitting, _ = await _call_admin(_sample_db(include_sitting=False))
    with_sitting, _ = await _call_admin(_sample_db(include_sitting=True))

    assert with_sitting.model_dump() == without_sitting.model_dump()
    assert with_sitting.weeks[3].band_p == 7.0
    assert with_sitting.weeks[3].band_fc == 7.0
    assert with_sitting.weeks[3].n_sessions == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["user", "instructor"])
async def test_non_admin_and_instructor_receive_403(role):
    err = HTTPException(status_code=403, detail=f"{role} forbidden")
    with pytest.raises(HTTPException) as exc:
        await _call_admin(_sample_db(), auth_error=err)
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_unknown_ref_returns_404():
    with pytest.raises(HTTPException) as exc:
        await _call_admin(_sample_db(), resolve_error=HTTPException(status_code=404, detail="not_found"))
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_unactivated_learner_returns_empty_weeks_with_no_account_true():
    out, resp = await _call_admin(_FakeDB(fail_table="sessions"), person=_person(ref="s-1", user_id=None))

    assert out.no_account is True
    assert len(out.weeks) == 4
    assert all(w.band_p is None and w.band_fc is None and w.wpm is None and w.n_sessions == 0 for w in out.weeks)
    assert resp.headers["Cache-Control"] == "private, no-store"


@pytest.mark.asyncio
async def test_read_failure_returns_503_speaking_insights_unavailable():
    with pytest.raises(HTTPException) as exc:
        await _call_admin(_FakeDB(fail_table="sessions"))
    assert exc.value.status_code == 503
    assert exc.value.detail["error_code"] == "speaking_insights_unavailable"
