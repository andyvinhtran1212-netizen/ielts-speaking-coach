"""Mục 898 (D-1170, ACCESS-CODE-FALLBACK-ON-ERROR-1): keep valid learners'
access-code permissions when a transient read fails.

Covers all Phản biện conditions in 898.md:
1. Legacy ``used_by`` fallback skips only codes that are genuinely removed
   (inactive row and NO active row). If a code has both an inactive row and an
   active row, it is treated as active. ``_split_assignments`` stays untouched
   for ``entitlements.py:130``.
2. Each of the 3 reads retries at most once immediately on connection errors
   and HTTP 5xx (``APIError`` / ``HTTPStatusError``), never on timeouts
   (``TimeoutError``, ``httpx.TimeoutException``) or 4xx / ``57014``.
3. When ``USE_ASYNC_DB`` is on, ``_aexec_read`` does NOT wrap transport errors
   already retried once by ``db_async.aexecute``; it still retries 5xx once.
4. Normal path executes exactly 3 reads in the exact same order.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from postgrest.exceptions import APIError

import database
from config import settings
from services import access_code_permissions as acp

USER_ID = "u-898"
FUTURE = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()


def _code(cid: str, perms: list[str], *, used_by: str | None = USER_ID, **kw) -> dict:
    return {
        "id": cid,
        "permissions": perms,
        "session_limit": None,
        "is_revoked": False,
        "is_active": True,
        "expires_at": FUTURE,
        "used_by": used_by,
        **kw,
    }


def _http_status_error(status: int) -> httpx.HTTPStatusError:
    req = httpx.Request("GET", "https://example.supabase.co/rest/v1/access_codes")
    resp = httpx.Response(status, request=req)
    return httpx.HTTPStatusError(f"HTTP {status}", request=req, response=resp)


def _api_error(code: str | int) -> APIError:
    return APIError({"message": "upstream failure", "code": code, "hint": "", "details": ""})


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_k):
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def _op_name(self) -> str:
        if self._table == "user_code_assignments":
            return "assignments"
        if any(kind == "in" and col == "id" for kind, col, _ in self._filters):
            return "codes"
        return "legacy"

    def _run(self) -> _Resp:
        op = self._op_name()
        idx = self._db.calls.count(op)
        self._db.calls.append(op)
        script = self._db.errors.get(op, [])
        if idx < len(script) and script[idx] is not None:
            raise script[idx]
        rows = list(self._db.tables.get(self._table, []))
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "in":
                rows = [r for r in rows if r.get(col) in val]
        return _Resp(rows)

    def execute(self) -> _Resp:
        return self._run()


class _AsyncQuery(_Query):
    async def execute(self) -> _Resp:  # type: ignore[override]
        return self._run()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], errors: dict[str, list[Exception | None]] | None = None):
        self.tables = tables
        self.errors = errors or {}
        self.calls: list[str] = []
        db = self

        class _AClient:
            def table(self, name: str):
                return _AsyncQuery(db, name)

        self.aclient = _AClient()

    def table(self, name: str):
        return _Query(self, name)


def _base_tables() -> dict[str, list[dict]]:
    return {
        "user_code_assignments": [
            {"user_id": USER_ID, "code_id": "c-active", "is_active": True},
            {"user_id": USER_ID, "code_id": "c-removed", "is_active": False},
            {"user_id": USER_ID, "code_id": "c-both", "is_active": False},
            {"user_id": USER_ID, "code_id": "c-both", "is_active": True},
        ],
        "access_codes": [
            _code("c-active", ["practice_single"]),
            _code("c-removed", ["all"]),
            _code("c-both", ["writing"]),
            _code("c-legacy", ["practice_full"]),
        ],
    }


def _patch_sync(monkeypatch, db: _FakeDB) -> None:
    monkeypatch.setattr(acp, "supabase_admin", db)
    monkeypatch.setattr(database, "supabase_admin", db)


def _patch_async(monkeypatch, db: _FakeDB, *, use_async_db: bool) -> None:
    monkeypatch.setattr(settings, "USE_ASYNC_DB", use_async_db)
    monkeypatch.setattr(acp, "supabase_admin", db)
    monkeypatch.setattr(database, "supabase_admin", db)

    async def _get_async():
        return db.aclient

    monkeypatch.setattr(database, "get_supabase_async", _get_async)


def test_normal_path_uses_exact_three_reads_and_preserves_split_assignments(monkeypatch):
    db = _FakeDB(_base_tables())
    _patch_sync(monkeypatch, db)
    perms = acp.get_user_access_code_permissions(USER_ID)
    assert perms == ["practice_full", "practice_single", "writing"]
    assert db.calls == ["assignments", "codes", "legacy"]

    # _split_assignments contract stays unchanged for entitlements.py:130.
    assigned: set = set()
    active_ids = acp._split_assignments(_base_tables()["user_code_assignments"], assigned)
    assert active_ids == ["c-active", "c-both"]
    assert assigned == {"c-active", "c-removed", "c-both"}


def test_codes_read_fails_preserves_active_and_mixed_codes_without_resurrecting_removed(monkeypatch):
    # Permanent failure on access_codes IN lookup -> active and mixed (inactive+active)
    # codes still come through used_by fallback; inactive-only code stays suppressed.
    db = _FakeDB(
        _base_tables(),
        errors={"codes": [_api_error("503"), _api_error("503")]},
    )
    _patch_sync(monkeypatch, db)
    perms = acp.get_user_access_code_permissions(USER_ID)
    assert perms == ["practice_full", "practice_single", "writing"]
    assert "all" not in perms
    assert db.calls == ["assignments", "codes", "codes", "legacy"]

    # Same contract on async path.
    adb = _FakeDB(
        _base_tables(),
        errors={"codes": [_api_error("503"), _api_error("503")]},
    )
    _patch_async(monkeypatch, adb, use_async_db=True)
    aperms = asyncio.run(acp.aget_user_access_code_permissions(USER_ID))
    assert aperms == ["practice_full", "practice_single", "writing"]
    assert "all" not in aperms
    assert adb.calls == ["assignments", "codes", "codes", "legacy"]


def test_mixed_inactive_and_active_row_stays_active_on_codes_error(monkeypatch):
    # Confirm mixed row (inactive then active) is treated as active even if modern
    # path succeeds and legacy carries the same code id.
    tables = {
        "user_code_assignments": [
            {"user_id": USER_ID, "code_id": "c-both", "is_active": False},
            {"user_id": USER_ID, "code_id": "c-both", "is_active": True},
            {"user_id": USER_ID, "code_id": "c-removed", "is_active": False},
        ],
        "access_codes": [
            _code("c-both", ["writing"]),
            _code("c-removed", ["all"]),
        ],
    }
    db = _FakeDB(tables, errors={"codes": [RuntimeError("boom")]})
    _patch_sync(monkeypatch, db)
    assert acp.get_user_access_code_permissions(USER_ID) == ["writing"]
    assert db.calls == ["assignments", "codes", "legacy"]


@pytest.mark.parametrize("failing_op", ["assignments", "codes", "legacy"])
@pytest.mark.parametrize(
    "exc",
    [
        httpx.ConnectError("reset"),
        httpx.ReadError("dropped"),
        httpx.RemoteProtocolError("closed"),
        _api_error("502"),
        _api_error(503),
        _http_status_error(504),
        _api_error("PGRST000"),
        _api_error("PGRST001"),
        _api_error("PGRST002"),
        _api_error("57P01"),
        _api_error("08006"),
        _api_error("08P01"),
    ],
)
def test_each_read_retries_once_independently_on_connection_or_5xx(monkeypatch, failing_op, exc):
    db = _FakeDB(_base_tables(), errors={failing_op: [exc]})
    _patch_sync(monkeypatch, db)
    perms = acp.get_user_access_code_permissions(USER_ID)
    assert perms == ["practice_full", "practice_single", "writing"]
    expected_calls = ["assignments", "codes", "legacy"]
    idx = expected_calls.index(failing_op)
    expected_calls.insert(idx, failing_op)
    assert db.calls == expected_calls


@pytest.mark.parametrize(
    "exc",
    [
        TimeoutError("timed out"),
        httpx.ReadTimeout("read timeout"),
        httpx.ConnectTimeout("connect timeout"),
        httpx.WriteTimeout("write timeout"),
        httpx.PoolTimeout("pool timeout"),
        _api_error("400"),
        _api_error("57014"),
        _api_error("PGRST003"),
        _api_error("PGRST301"),
        _http_status_error(403),
    ],
)
def test_timeouts_and_non_5xx_errors_are_never_retried(monkeypatch, exc):
    db = _FakeDB(_base_tables(), errors={"legacy": [exc]})
    _patch_sync(monkeypatch, db)
    perms = acp.get_user_access_code_permissions(USER_ID)
    assert perms == ["practice_single", "writing"]
    assert db.calls == ["assignments", "codes", "legacy"]


def test_async_with_flag_on_does_not_double_retry_transport_error_from_aexecute(monkeypatch):
    monkeypatch.setattr(settings, "USE_ASYNC_DB", True)
    seen = 0

    async def _failing_aexecute(_build):
        nonlocal seen
        seen += 1
        raise httpx.ConnectError("already retried by db_async.aexecute")

    monkeypatch.setattr(acp, "aexecute", _failing_aexecute)
    with pytest.raises(httpx.ConnectError):
        asyncio.run(acp._aexec_read(acp._assignments_query(USER_ID)))
    assert seen == 1

    # 5xx is NOT retried by db_async.aexecute, so _aexec_read retries it once.
    seen_5xx = 0

    async def _failing_5xx(_build):
        nonlocal seen_5xx
        seen_5xx += 1
        if seen_5xx == 1:
            raise _api_error("503")
        return _Resp([])

    monkeypatch.setattr(acp, "aexecute", _failing_5xx)
    res = asyncio.run(acp._aexec_read(acp._assignments_query(USER_ID)))
    assert res.data == []
    assert seen_5xx == 2
