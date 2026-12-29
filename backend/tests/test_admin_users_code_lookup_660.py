"""Mục 660 (D-795): access-code lookup failure surfacing & admin users pagination."""

from __future__ import annotations

import asyncio
import threading
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from models.admin_users import AdminUserDirectoryRowOut
from routers.admin import users_stats
from services import access_code_permissions as perms


class _Resp:
    def __init__(self, data):
        self.data = data


class _PagingQuery:
    def __init__(self, db: _PagingDB, table_name: str):
        self.db = db
        self.table_name = table_name
        self.filters: list[tuple[str, str, object]] = []
        self.in_filter: tuple[str, list] | None = None
        self.order_col: str | None = None
        self.order_desc = False
        self.limit_n: int | None = None
        self.selected_cols: str = "*"

    def select(self, cols="*", **_kw):
        self.selected_cols = cols
        return self

    def eq(self, field, value):
        self.filters.append((field, "eq", value))
        return self

    def gt(self, field, value):
        self.filters.append((field, "gt", value))
        return self

    def gte(self, field, value):
        self.filters.append((field, "gte", value))
        return self

    def in_(self, field, values):
        vals = list(values)
        self.in_filter = (field, vals)
        self.db.in_calls.append((self.table_name, field, len(vals), list(vals)))
        return self

    def order(self, field, desc=False, **_kw):
        self.order_col = field
        self.order_desc = desc
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        self.db.exec_threads.append(threading.get_ident())
        call_index = self.db.table_exec_count.get(self.table_name, 0) + 1
        self.db.table_exec_count[self.table_name] = call_index
        key = (self.table_name, self.in_filter[0] if self.in_filter else None)
        field_call_index = self.db.key_exec_count.get(key, 0) + 1
        self.db.key_exec_count[key] = field_call_index

        if self.db.fail_hook and self.db.fail_hook(self.table_name, self.in_filter, call_index, field_call_index):
            raise RuntimeError(f"boom on {self.table_name}#{field_call_index}")

        rows = [dict(r) for r in self.db.tables.get(self.table_name, [])]
        matched = [r for r in rows if self._matches(r)]
        if self.order_col:
            matched.sort(key=lambda r: str(r.get(self.order_col) or ""), reverse=self.order_desc)
        rng = getattr(self, "_range", None)
        if rng is not None:
            matched = matched[rng[0] : rng[1] + 1]
        if self.limit_n is not None:
            matched = matched[: self.limit_n]
        if self.db.server_cap is not None:
            matched = matched[: self.db.server_cap]
        return _Resp(matched)

    def _matches(self, row):
        for field, op, value in self.filters:
            rv = row.get(field)
            if op == "eq":
                if rv != value:
                    return False
            elif op == "gt":
                if not (str(rv or "") > str(value)):
                    return False
            elif op == "gte":
                if not (str(rv or "") >= str(value)):
                    return False
        if self.in_filter:
            field, values = self.in_filter
            if row.get(field) not in values:
                return False
        return True


class _PagingDB:
    def __init__(self, *, server_cap: int | None = 1000, fail_hook=None, **tables):
        self.tables: dict[str, list[dict]] = {
            "users": [],
            "sessions": [],
            "students": [],
            "cohorts": [],
            "student_cohort_memberships": [],
            "user_code_assignments": [],
            "access_codes": [],
        }
        self.tables.update(tables)
        self.server_cap = server_cap
        self.fail_hook = fail_hook
        self.in_calls: list[tuple[str, str, int, list]] = []
        self.table_exec_count: dict[str, int] = {}
        self.key_exec_count: dict[tuple[str, str | None], int] = {}
        self.exec_threads: list[int] = []

    def table(self, name: str):
        return _PagingQuery(self, name)


def _assert_all_failed(summary: dict, user_ids: list[str]):
    assert set(summary.keys()) == set(user_ids)
    for uid in user_ids:
        assert summary[uid] == {
            "codes": [],
            "code_count": 0,
            "code_type": None,
            "permissions": [],
            "has_active_code": False,
            "lookup_failed": True,
        }


def test_read1_failure_marks_all_failed_and_blocks_revoked_legacy_resurface(monkeypatch):
    u_revoked = str(uuid4())
    u_clean = str(uuid4())
    c_revoked = str(uuid4())
    db = _PagingDB(
        user_code_assignments=[
            {"id": "a1", "user_id": u_revoked, "code_id": c_revoked, "is_active": False},
        ],
        access_codes=[
            {
                "id": c_revoked,
                "code": "REVOKED-LEGACY",
                "code_type": "direct",
                "permissions": ["all"],
                "is_revoked": False,
                "is_active": True,
                "used_by": u_revoked,
                "expires_at": None,
                "created_at": "2026-10-01T00:00:00+00:00",
            },
        ],
        fail_hook=lambda table, _inf, _tc, _fc: table == "user_code_assignments",
    )
    monkeypatch.setattr(perms, "supabase_admin", db)

    out = perms.get_users_code_summary([u_revoked, u_clean])
    _assert_all_failed(out, [u_revoked, u_clean])


def test_read2_failure_marks_all_failed_without_partial_legacy_merge(monkeypatch):
    u_modern = str(uuid4())
    u_legacy = str(uuid4())
    c_modern = str(uuid4())
    c_legacy = str(uuid4())
    db = _PagingDB(
        user_code_assignments=[
            {"id": "a1", "user_id": u_modern, "code_id": c_modern, "is_active": True},
        ],
        access_codes=[
            {
                "id": c_modern,
                "code": "MOD-1",
                "code_type": "mass",
                "permissions": ["writing"],
                "is_revoked": False,
                "is_active": True,
                "used_by": None,
                "expires_at": None,
                "created_at": "2026-10-01T00:00:00+00:00",
            },
            {
                "id": c_legacy,
                "code": "LEG-1",
                "code_type": "direct",
                "permissions": ["all"],
                "is_revoked": False,
                "is_active": True,
                "used_by": u_legacy,
                "expires_at": None,
                "created_at": "2026-10-01T00:00:00+00:00",
            },
        ],
        fail_hook=lambda table, inf, _tc, _fc: table == "access_codes" and inf is not None and inf[0] == "id",
    )
    monkeypatch.setattr(perms, "supabase_admin", db)

    out = perms.get_users_code_summary([u_modern, u_legacy])
    _assert_all_failed(out, [u_modern, u_legacy])


def test_read3_failure_marks_all_failed_even_after_reads_1_and_2_succeeded(monkeypatch):
    u_modern = str(uuid4())
    c_modern = str(uuid4())
    db = _PagingDB(
        user_code_assignments=[
            {"id": "a1", "user_id": u_modern, "code_id": c_modern, "is_active": True},
        ],
        access_codes=[
            {
                "id": c_modern,
                "code": "MOD-1",
                "code_type": "mass",
                "permissions": ["writing"],
                "is_revoked": False,
                "is_active": True,
                "used_by": None,
                "expires_at": None,
                "created_at": "2026-10-01T00:00:00+00:00",
            },
        ],
        fail_hook=lambda table, inf, _tc, _fc: table == "access_codes" and inf is not None and inf[0] == "used_by",
    )
    monkeypatch.setattr(perms, "supabase_admin", db)

    out = perms.get_users_code_summary([u_modern])
    _assert_all_failed(out, [u_modern])


@pytest.mark.parametrize(
    "fail_table,fail_col",
    [
        ("user_code_assignments", "user_id"),
        ("access_codes", "id"),
        ("access_codes", "used_by"),
    ],
)
def test_second_chunk_failure_in_250_users_marks_entire_summary_failed(monkeypatch, fail_table, fail_col):
    user_ids = [f"u-{i:04d}" for i in range(250)]
    assignments = [
        {"id": f"a-{i:04d}", "user_id": uid, "code_id": f"c-{i:04d}", "is_active": True}
        for i, uid in enumerate(user_ids)
    ]
    codes = [
        {
            "id": f"c-{i:04d}",
            "code": f"CODE-{i:04d}",
            "code_type": "mass",
            "permissions": ["writing"],
            "is_revoked": False,
            "is_active": True,
            "used_by": None,
            "expires_at": None,
            "created_at": "2026-10-01T00:00:00+00:00",
        }
        for i in range(250)
    ]
    db = _PagingDB(
        user_code_assignments=assignments,
        access_codes=codes,
        fail_hook=lambda table, inf, _tc, fc: (
            table == fail_table and inf is not None and inf[0] == fail_col and fc == 2
        ),
    )
    monkeypatch.setattr(perms, "supabase_admin", db)

    out = perms.get_users_code_summary(user_ids)
    _assert_all_failed(out, user_ids)


def test_250_users_chunks_every_in_filter_at_100(monkeypatch):
    user_ids = [f"u-{i:04d}" for i in range(250)]
    assignments = [
        {"id": f"a-{i:04d}", "user_id": uid, "code_id": f"c-{i:04d}", "is_active": i % 2 == 0}
        for i, uid in enumerate(user_ids)
    ]
    codes = [
        {
            "id": f"c-{i:04d}",
            "code": f"CODE-{i:04d}",
            "code_type": "direct",
            "permissions": ["writing"],
            "is_revoked": False,
            "is_active": True,
            "used_by": user_ids[i] if i % 2 == 1 else None,
            "expires_at": None,
            "created_at": "2026-10-01T00:00:00+00:00",
        }
        for i in range(250)
    ]
    db = _PagingDB(user_code_assignments=assignments, access_codes=codes)
    monkeypatch.setattr(perms, "supabase_admin", db)

    out = perms.get_users_code_summary(user_ids)
    assert len(out) == 250
    assert db.in_calls
    for table, col, size, _vals in db.in_calls:
        assert size <= 100, f"{table}.in_({col}) exceeded 100: {size}"
    for i, uid in enumerate(user_ids):
        assert out[uid]["lookup_failed"] is False
        assert out[uid]["has_active_code"] is (i % 2 == 0)


def test_list_users_paginates_1100_users_sorts_deterministically_and_pages_sessions(monkeypatch):
    base_time = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
    users = []
    for i in range(1100):
        # Introduce intentional timestamp ties and a few null created_at rows.
        created = None if i < 5 else (base_time + timedelta(minutes=i // 2)).isoformat()
        users.append(
            {
                "id": f"u-{i:04d}",
                "email": f"u{i:04d}@example.test",
                "display_name": f"User {i:04d}",
                "created_at": created,
                "is_active": True,
                "role": "student",
            }
        )
    # 1,050 sessions today (exceeds 1,000 PostgREST server cap)
    now_iso = datetime.now(timezone.utc).isoformat()
    sessions = [
        {"id": f"s-{i:04d}", "user_id": "u-1099" if i < 600 else "u-0500", "started_at": now_iso}
        for i in range(1050)
    ]
    # 250 students & 120 cohorts to assert <= 100 IDs per .in_ chunk
    students = [
        {"id": f"st-{i:04d}", "user_id": f"u-{i:04d}", "cohort_id": f"co-{i % 120:03d}"}
        for i in range(250)
    ]
    cohorts = [{"id": f"co-{i:03d}", "name": f"Class {i:03d}"} for i in range(120)]

    db = _PagingDB(
        server_cap=1000,
        users=users,
        sessions=sessions,
        students=students,
        cohorts=cohorts,
    )
    monkeypatch.setattr(users_stats, "supabase_admin", db)
    monkeypatch.setattr(perms, "supabase_admin", db)
    monkeypatch.setattr(users_stats, "active_memberships_for_students", lambda _db, _ids: [])
    monkeypatch.setattr(users_stats.test_data_visibility, "hide_for", lambda **_kw: False)

    async def _fake_admin(_auth):
        return {"id": "admin-1", "email": "admin@example.test"}

    monkeypatch.setattr(users_stats, "require_admin", _fake_admin)

    loop_thread = threading.get_ident()
    result = asyncio.run(users_stats.list_users(authorization="Bearer synthetic"))

    assert len(result) == 1100
    assert db.exec_threads and all(tid != loop_thread for tid in db.exec_threads)

    # Verify strict (created_at DESC, id DESC) ordering with nulls last.
    assert result[0]["id"] == "u-1099"
    assert result[1]["id"] == "u-1098"
    assert [r["id"] for r in result[-5:]] == ["u-0004", "u-0003", "u-0002", "u-0001", "u-0000"]

    # Sessions across pages (600 + 450 = 1050)
    by_id = {r["id"]: r for r in result}
    assert by_id["u-1099"]["sessions_today"] == 600
    assert by_id["u-0500"]["sessions_today"] == 450
    assert by_id["u-0001"]["sessions_today"] == 0

    for table, col, size, _vals in db.in_calls:
        assert size <= 100, f"{table}.in_({col}) exceeded 100: {size}"

    # Validate output against strict Pydantic contract.
    validated = [AdminUserDirectoryRowOut.model_validate(row) for row in result[:5]]
    assert all(row.code_summary.lookup_failed is False for row in validated)


def test_list_users_sessions_failure_returns_none_not_zero(monkeypatch):
    users = [
        {
            "id": "u-1",
            "email": "one@example.test",
            "display_name": "One",
            "created_at": "2026-12-20T00:00:00+00:00",
            "is_active": True,
            "role": "student",
        }
    ]
    db = _PagingDB(
        users=users,
        fail_hook=lambda table, _inf, _tc, _fc: table == "sessions",
    )
    monkeypatch.setattr(users_stats, "supabase_admin", db)
    monkeypatch.setattr(perms, "supabase_admin", db)
    monkeypatch.setattr(users_stats, "active_memberships_for_students", lambda _db, _ids: [])
    monkeypatch.setattr(users_stats.test_data_visibility, "hide_for", lambda **_kw: False)

    async def _fake_admin(_auth):
        return {"id": "admin-1", "email": "admin@example.test"}

    monkeypatch.setattr(users_stats, "require_admin", _fake_admin)

    result = asyncio.run(users_stats.list_users(authorization="Bearer synthetic"))
    assert len(result) == 1
    assert result[0]["sessions_today"] is None
    parsed = AdminUserDirectoryRowOut.model_validate(result[0])
    assert parsed.sessions_today is None
