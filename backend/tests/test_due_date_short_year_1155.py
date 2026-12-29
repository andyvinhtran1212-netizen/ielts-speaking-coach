"""Mục 1155 (DUE-DATE-SHORT-YEAR-1, D-1512): reject short/implausible years in user-supplied due dates."""
from __future__ import annotations

from datetime import date, datetime, time, timezone
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from services.class_assignment_service import (
    DUE_YEAR_MIN,
    SHORT_YEAR_ERROR,
    InvalidDueYearError,
    check_due_year,
    compose_due_at,
)
from services.cohort_assignment_service import normalize_deadline, parse_deadline


TODAY = date(2026, 12, 26)


@pytest.mark.parametrize("bad_year", [1, 26, 202, 2019, 2032, 9999])
def test_check_due_year_rejects_out_of_range(bad_year: int) -> None:
    with pytest.raises(InvalidDueYearError) as exc_info:
        check_due_year(bad_year, today=TODAY)
    assert isinstance(exc_info.value, ValueError)
    assert str(exc_info.value) == SHORT_YEAR_ERROR


@pytest.mark.parametrize("good_year", [DUE_YEAR_MIN, 2025, 2026, 2027, 2031])
def test_check_due_year_accepts_inclusive_bounds(good_year: int) -> None:
    check_due_year(good_year, today=TODAY)


@pytest.mark.parametrize("raw_date", ["0001-01-01", "0026-12-30", "0202-05-01", "9999-12-31"])
def test_compose_due_at_rejects_short_and_extreme_years(raw_date: str) -> None:
    with pytest.raises(InvalidDueYearError, match=SHORT_YEAR_ERROR):
        compose_due_at(raw_date, time(19, 0), today=TODAY)


def test_compose_due_at_accepts_past_today_next_year_and_none() -> None:
    assert compose_due_at(None, time(19, 0), today=TODAY) is None
    assert compose_due_at("2026-12-25", time(19, 0), today=TODAY) == "2026-12-25T19:00:00+07:00"
    assert compose_due_at("2026-12-26", time(19, 0), today=TODAY) == "2026-12-26T19:00:00+07:00"
    assert compose_due_at("2027-12-26", time(19, 0), today=TODAY) == "2027-12-26T19:00:00+07:00"


@pytest.mark.parametrize(
    "raw",
    [
        "0001-01-01T00:00:00+00:00",
        "0026-12-30",
        "0202-05-01T19:00:00+07:00",
        "9999-12-31T23:59:59+00:00",
        datetime(1, 1, 1, 0, 0, tzinfo=timezone.utc),
        datetime(9999, 12, 31, 23, 59, tzinfo=timezone.utc),
    ],
)
def test_normalize_deadline_rejects_short_and_extreme_years_without_overflow(raw) -> None:
    with pytest.raises(InvalidDueYearError, match=SHORT_YEAR_ERROR):
        normalize_deadline(raw, today=TODAY)


def test_normalize_deadline_accepts_valid_and_none() -> None:
    assert normalize_deadline(None, today=TODAY) is None
    assert normalize_deadline("2026-12-26", today=TODAY).isoformat() == "2026-12-26T19:00:00+07:00"
    assert normalize_deadline("2027-12-26T10:00:00+07:00", today=TODAY).year == 2027


def test_parse_deadline_still_reads_legacy_0026_value() -> None:
    parsed = parse_deadline("0026-12-30T19:00:00+07:00")
    assert parsed is not None
    assert parsed.year == 26


def test_update_assignment_due_returns_422_short_year_and_keeps_format_error(monkeypatch) -> None:
    import asyncio
    from routers import admin_class_assignments as mod

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)
    monkeypatch.setattr(mod, "_require_cohort", lambda _cid: {"id": _cid})
    change_mock = MagicMock()
    monkeypatch.setattr(mod, "change_assignment_due_at", change_mock)

    body_bad_year = mod.DuePatch(due_date="0026-12-30", due_time="19:00")
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(mod.update_assignment_due("c1", "a1", body_bad_year, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR
    change_mock.assert_not_called()

    body_bad_fmt = mod.DuePatch(due_date="30-12-2026", due_time="19:00")
    with pytest.raises(HTTPException) as exc_fmt:
        asyncio.run(mod.update_assignment_due("c1", "a1", body_bad_fmt, authorization="Bearer x"))
    assert exc_fmt.value.status_code == 422
    assert "cần dạng YYYY-MM-DD" in str(exc_fmt.value.detail)
    change_mock.assert_not_called()


def test_create_assignment_rejects_short_year_before_content_prepare(monkeypatch) -> None:
    import asyncio
    from routers import admin_class_assignments as mod

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)
    monkeypatch.setattr(mod, "_require_cohort", lambda _cid: {"id": _cid})
    monkeypatch.setattr(mod, "_require_active_cohort", lambda _c: None)
    prepare_mock = MagicMock(side_effect=AssertionError("content prepare must not run"))
    monkeypatch.setattr(mod, "_resolve_course_bank", prepare_mock)

    body = mod.AssignmentCreate(
        skill="course",
        kind="daily",
        title="Test",
        content_id="bank-1",
        due_date="0026-12-30",
        due_time="19:00",
    )
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(mod.create_assignment("c1", body, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR
    prepare_mock.assert_not_called()


def test_instructor_patch_assignment_returns_422_short_year(monkeypatch) -> None:
    import asyncio
    from uuid import uuid4
    from routers import instructor as mod

    async def _fake_me(_auth, _req):
        return {"id": "inst-1"}

    monkeypatch.setattr(mod, "_me", _fake_me)
    db_mock = MagicMock(side_effect=AssertionError("DB write must not run"))
    monkeypatch.setattr(mod, "instructor_db", db_mock)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(mod.patch_assignment(None, uuid4(), {"deadline": "0026-12-30"}, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR
    db_mock.assert_not_called()
