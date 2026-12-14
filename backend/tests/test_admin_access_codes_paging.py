"""
tests/test_admin_access_codes_paging.py — D-196 (ADMIN-ACCESS-CODES-PAGING-1).

GET /admin/access-codes used to execute a single unpaged `.execute()` on
`access_codes`, hitting PostgREST's implicit ~1000-row cap. Pins:
  - all rows across multiple 1000-row pages (e.g. 2,500 codes / 3 pages) are returned;
  - Python sorting orders by `(created_at desc, id desc)` using parsed datetimes
    across `Z` and `+00:00` without mutating `created_at` on the returned dicts;
  - rows with `created_at=None` sort last without raising;
  - errors on page 2 (including non-progressing keyset cursor) fail with HTTP 500
    and the existing detail message instead of returning a truncated list.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

from routers import admin as admin_module


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _Exec:
    def __init__(self, data):
        self.data = data


class _Builder:
    def __init__(self, name: str, db: _DB):
        self._name = name
        self._db = db
        self._gt: tuple[str, str] | None = None
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def eq(self, *_a, **_k):
        return self

    def gt(self, col: str, value: str):
        self._gt = (col, value)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        call_no = self._db.exec_counts.get(self._name, 0) + 1
        self._db.exec_counts[self._name] = call_no
        if self._name == "access_codes" and self._db.fail_on_page == call_no:
            raise RuntimeError("page 2 read failed")
        if self._name == "access_codes" and self._db.stall_on_page == call_no:
            # Duplicate previous cursor id on a full page so _usage_paged stalls.
            return _Exec([{"id": self._gt[1] if self._gt else "c00999"}] * 1000)

        rows = list(self._db.tables.get(self._name, []))
        if self._gt is not None:
            col, value = self._gt
            rows = [r for r in rows if r[col] > value]
        rows = sorted(rows, key=lambda r: r.get("id", ""))
        if self._limit is not None:
            rows = rows[: self._limit]
        return _Exec(rows)


class _DB:
    def __init__(self, tables: dict[str, list[dict]], fail_on_page: int | None = None, stall_on_page: int | None = None):
        self.tables = tables
        self.fail_on_page = fail_on_page
        self.stall_on_page = stall_on_page
        self.exec_counts: dict[str, int] = {}

    def table(self, name: str):
        return _Builder(name, self)


def _install(monkeypatch, tables: dict[str, list[dict]], fail_on_page: int | None = None, stall_on_page: int | None = None) -> _DB:
    db = _DB(tables, fail_on_page=fail_on_page, stall_on_page=stall_on_page)

    async def _ok(_authz):
        return {"id": "admin", "role": "admin"}

    monkeypatch.setattr(admin_module, "require_admin", _ok)
    monkeypatch.setattr(admin_module, "supabase_admin", db)
    monkeypatch.setattr(admin_module, "get_completed_session_counts", lambda _uids: {})
    return db


def _row(idx: int, created_at: str | None) -> dict:
    return {
        "id": f"c{idx:05d}",
        "code": f"CODE-{idx:05d}",
        "is_used": False,
        "is_revoked": False,
        "is_active": True,
        "used_by": None,
        "used_at": None,
        "created_at": created_at,
        "permissions": None,
        "session_limit": None,
        "expires_at": None,
        "code_type": "individual",
        "cohort_id": None,
        "notes": None,
        "product_id": None,
        "grant_days": None,
        "grant_credits": None,
    }


def test_list_access_codes_pages_2500_rows_and_sorts_desc_with_nulls_last(monkeypatch):
    # Mix timestamps across 3 pages (1000 + 1000 + 500) so keyset id order
    # differs from display order `(created_at desc, id desc)`.
    rows: list[dict] = []
    for i in range(2500):
        if i == 5:
            rows.append(_row(i, None))
        elif i in (10, 2200):
            # Equivalent instant written with Z vs +00:00: tie breaks by id desc (c02200 > c00010).
            ts = "2026-12-13T12:00:00Z" if i == 10 else "2026-12-13T12:00:00+00:00"
            rows.append(_row(i, ts))
        else:
            day = 1 + (i % 28)
            hour = (i // 28) % 24
            minute = (i // 672) % 60
            rows.append(_row(i, f"2026-11-{day:02d}T{hour:02d}:{minute:02d}:00Z"))

    db = _install(monkeypatch, {"access_codes": rows, "user_code_assignments": [], "users": []})

    out = _run(admin_module.list_access_codes(authorization="Bearer t"))

    assert len(out) == 2500
    assert db.exec_counts["access_codes"] == 3  # 1000 + 1000 + 500
    # Tie at newest instant breaks by id desc and preserves original created_at strings.
    assert [out[0]["id"], out[1]["id"]] == ["c02200", "c00010"]
    assert out[0]["created_at"] == "2026-12-13T12:00:00+00:00"
    assert out[1]["created_at"] == "2026-12-13T12:00:00Z"
    # Null created_at row sorts last without failing.
    assert out[-1]["id"] == "c00005"
    assert out[-1]["created_at"] is None


def test_list_access_codes_page_2_error_returns_500_without_partial_rows(monkeypatch):
    rows = [_row(i, "2026-12-01T00:00:00Z") for i in range(1500)]
    _install(monkeypatch, {"access_codes": rows}, fail_on_page=2)

    with pytest.raises(HTTPException) as exc_info:
        _run(admin_module.list_access_codes(authorization="Bearer t"))

    assert exc_info.value.status_code == 500
    assert exc_info.value.detail == "Lỗi khi tải access codes. Vui lòng thử lại."


def test_list_access_codes_cursor_stall_raises_500(monkeypatch):
    rows = [_row(i, "2026-12-01T00:00:00Z") for i in range(1500)]
    _install(monkeypatch, {"access_codes": rows}, stall_on_page=2)

    with pytest.raises(HTTPException) as exc_info:
        _run(admin_module.list_access_codes(authorization="Bearer t"))

    assert exc_info.value.status_code == 500
    assert exc_info.value.detail == "Lỗi khi tải access codes. Vui lòng thử lại."
