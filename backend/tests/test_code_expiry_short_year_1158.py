"""Mục 1158 (CODE-EXPIRY-SHORT-YEAR-1, D-1516): reject short/implausible years in access code expiry."""
from __future__ import annotations

import asyncio
from datetime import date
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from routers.admin import access_code_admin, access_codes
from services.class_assignment_service import SHORT_YEAR_ERROR


TODAY = date(2026, 12, 27)


@pytest.mark.parametrize("bad_expiry", ["0001-01-01", "0026-12-30", "0202-05-01T23:59:59+07:00", "2037-01-01", "9999-12-31T23:59:59Z"])
def test_validate_code_expires_at_rejects_out_of_range(bad_expiry: str) -> None:
    with pytest.raises(HTTPException) as exc_info:
        access_codes.validate_code_expires_at(bad_expiry, today=TODAY)
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR


def test_validate_code_expires_at_accepts_none_and_ten_year_bound() -> None:
    assert access_codes.validate_code_expires_at(None, today=TODAY) is None
    assert access_codes.validate_code_expires_at("2020-01-01", today=TODAY) is None
    assert access_codes.validate_code_expires_at("2026-12-27T23:59:59+07:00", today=TODAY) is None
    assert access_codes.validate_code_expires_at("2036-12-31T23:59:59+07:00", today=TODAY) is None


@pytest.mark.parametrize("malformed", ["not-a-date", "", " ", "2030-W52-1", "2030-02-30", "30/12/2030"])
def test_validate_code_expires_at_rejects_malformed_string(malformed: str) -> None:
    with pytest.raises(HTTPException) as exc_info:
        access_codes.validate_code_expires_at(malformed, today=TODAY)
    assert exc_info.value.status_code == 422


def test_generate_access_codes_rejects_short_year_before_write(monkeypatch) -> None:
    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(access_codes, "require_admin", _fake_admin)
    monkeypatch.setattr(access_codes, "_refuse_archived_cohort", lambda *_a, **_k: asyncio.sleep(0))
    insert_mock = MagicMock(side_effect=AssertionError("DB insert must not run"))
    monkeypatch.setattr(access_codes, "insert_with_unique_codes", insert_mock)

    body = access_codes.GenerateCodesRequest(count=1, expires_at="0026-12-30T23:59:59+07:00")
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(access_codes.generate_access_codes(body, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR
    insert_mock.assert_not_called()


def test_patch_access_code_rejects_short_year_and_allows_omitted_field(monkeypatch) -> None:
    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(access_code_admin, "require_admin", _fake_admin)

    # Bad expires_at -> 422 before any DB access
    bad_body = access_code_admin.PatchCodeRequest(expires_at="0026-12-30T23:59:59+07:00")
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(access_code_admin.patch_access_code("c-1", bad_body, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR

    # Omitted expires_at -> does NOT trip year check even when updating notes on a legacy code
    fake_db = MagicMock()
    table = fake_db.table.return_value
    table.update.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"id": "c-1", "notes": "ok"}])
    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)

    notes_body = access_code_admin.PatchCodeRequest(notes="ok")
    out = asyncio.run(access_code_admin.patch_access_code("c-1", notes_body, authorization="Bearer x"))
    assert out["notes"] == "ok"


def test_refill_code_rejects_legacy_0026_expiry_before_mint(monkeypatch) -> None:
    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(access_code_admin, "require_admin", _fake_admin)
    monkeypatch.setattr(access_code_admin, "_refuse_archived_cohort", lambda *_a, **_k: asyncio.sleep(0))
    issue_mock = MagicMock(side_effect=AssertionError("_issue_code_and_assign must not run"))
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", issue_mock)

    fake_db = MagicMock()
    fake_db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
        data=[{"id": "c-old", "used_by": "u-1", "expires_at": "0026-12-30T23:59:59+07:00", "product_id": None}]
    )
    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(access_code_admin.refill_code("c-old", access_code_admin.RefillRequest(), authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == access_codes.REFILL_SHORT_YEAR_ERROR
    issue_mock.assert_not_called()


def test_generate_and_assign_rejects_short_year_before_write(monkeypatch) -> None:
    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(access_code_admin, "require_admin", _fake_admin)
    issue_mock = MagicMock(side_effect=AssertionError("_issue_code_and_assign must not run"))
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", issue_mock)

    body = access_code_admin.GenerateAndAssignRequest(
        user_id="u-1",
        expires_at="0001-01-01T00:00:00Z",
    )
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(access_code_admin.generate_and_assign_code(body, authorization="Bearer x"))
    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == SHORT_YEAR_ERROR
    issue_mock.assert_not_called()
