"""Tests for mục 658 (D-793) — accent-insensitive admin name search & offloop reads."""

from __future__ import annotations

import threading
import unicodedata
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from routers import admin_students
from routers.listening import attempts as attempts_mod
from routers.listening import dictation as dictation_mod
from services import admin_learner_directory, name_search, student_service


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set]] = []
        self._not_in: list[tuple[str, set]] = []
        self._is: list[tuple[str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._negate = False
        self._want_count = False
        self._or_exprs: list[str] = []

    @property
    def not_(self):
        self._negate = True
        return self

    def select(self, *_a, count=None, **_k):
        self._want_count = count == "exact"
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        values = list(vals)
        if not self._negate and len(values) > 100:
            raise AssertionError(f"{self._table}.in_({col}) exceeded 100 ids: {len(values)}")
        if self._negate:
            self._not_in.append((col, set(values)))
            self._negate = False
        else:
            self._db.in_calls.append((self._table, col, values))
            self._in.append((col, set(values)))
        return self

    def is_(self, col, val):
        self._is.append((col, val))
        return self

    def or_(self, expr):
        self._or_exprs.append(expr)
        return self

    def order(self, col, desc=False):
        self._orders.append((col, bool(desc)))
        return self

    def limit(self, n):
        self._range = (0, n - 1)
        return self

    def range(self, s, e):
        self._range = (s, e)
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self._eq:
            if row.get(col) != val:
                return False
        for col, vals in self._in:
            if row.get(col) not in vals:
                return False
        for col, vals in self._not_in:
            if row.get(col) in vals:
                return False
        for col, val in self._is:
            if val == "null" and row.get(col) is not None:
                return False
        return True

    def execute(self):
        self._db.threads.append(threading.get_ident())
        self._db.orders.append((self._table, tuple(self._orders)))
        self._db.calls += 1
        if self._db.on_execute:
            override = self._db.on_execute(self._table, self._db.calls, self._range)
            if override is not None:
                return override
        rows = [dict(r) for r in self._db.tables.get(self._table, []) if self._matches(r)]
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        total = len(rows)
        if self._range is not None:
            s, e = self._range
            rows = rows[s:e + 1]
        return SimpleNamespace(data=rows, count=total if self._want_count else None)


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, on_execute=None):
        self.tables = tables
        self.in_calls: list[tuple[str, str, list]] = []
        self.orders: list[tuple[str, tuple]] = []
        self.threads: list[int] = []
        self.calls = 0
        self.on_execute = on_execute

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def test_fold_reexported_and_handles_vietnamese_nfd_and_literals():
    assert admin_learner_directory.fold is name_search.fold
    nfd_huu = unicodedata.normalize("NFD", "Hữu")
    db = _DB({
        "users": [
            {"id": "u1", "display_name": "Nguyễn Văn An", "email": "an@example.test"},
            {"id": "u2", "display_name": "Đặng Thị Bình", "email": "binh@example.test"},
            {"id": "u3", "display_name": f"Trần {nfd_huu}", "email": "huu@example.test"},
            {"id": "u4", "display_name": "50%_special", "email": "spec@example.test"},
            {"id": "u5", "display_name": "500Xspecial", "email": "other@example.test"},
            {"id": "u6", "display_name": "ab", "email": "cd@example.test"},
        ]
    })
    q = lambda: db.table("users").select("id,display_name,email")
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="nguyen") == ["u1"]
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="dang") == ["u2"]
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="huu") == ["u3"]
    # % and _ are literal characters, not SQL wildcards.
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="50%_") == ["u4"]
    # Columns are matched independently (never concatenated across display_name + email).
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="abcd") == []
    # Whitespace-only query means no filter.
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="   ") is None
    # Email lookup still works.
    assert name_search.matching_ids(q, columns=("email", "display_name"), term="binh@example") == ["u2"]


def test_list_students_accent_paging_filters_and_unfiltered_query():
    same_ts = "2026-12-01T00:00:00+00:00"
    db = _DB({
        "students": [
            {"id": "s-1", "student_code": "HV1", "full_name": "Nguyễn An", "created_at": same_ts, "archived_at": None},
            {"id": "s-2", "student_code": "HV2", "full_name": "Nguyễn Bình", "created_at": same_ts, "archived_at": None},
            {"id": "s-3", "student_code": "HV3", "full_name": "Nguyễn Châu", "created_at": same_ts, "archived_at": None},
            {"id": "s-arch", "student_code": "HV4", "full_name": "Nguyễn Ẩn", "created_at": same_ts, "archived_at": same_ts},
            {"id": "s-test", "student_code": "HV5", "full_name": "Nguyễn Thử", "created_at": same_ts, "archived_at": None},
            {"id": "s-other", "student_code": "HV6", "full_name": "Trần Minh", "created_at": same_ts, "archived_at": None},
        ],
        "student_cohort_memberships": [],
        "cohorts": [],
    })
    with patch.object(student_service, "supabase_admin", db):
        # Unfiltered: single students query with (created_at desc, id desc).
        calls_before = db.calls
        unfiltered = student_service.list_students(search="   ", limit=2, offset=0, exclude_ids=["s-test"])
        student_orders = [o for t, o in db.orders if t == "students"]
        assert student_orders[-1] == (("created_at", True), ("id", True))
        assert len(unfiltered) == 2
        # Only 1 students query + 1 membership query (no search scan).
        assert db.calls - calls_before == 2

        # Filtered: archived and exclude_ids stay out; pages 1 & 2 never overlap or drop rows.
        p1 = student_service.list_students(search="nguyen", limit=2, offset=0, exclude_ids=["s-test"])
        p2 = student_service.list_students(search="nguyen", limit=2, offset=2, exclude_ids=["s-test"])
        assert [r["id"] for r in p1] == ["s-3", "s-2"]
        assert [r["id"] for r in p2] == ["s-1"]


def test_list_students_skips_deleted_row_and_propagates_read_error():
    same_ts = "2026-12-01T00:00:00+00:00"
    db = _DB({
        "students": [
            {"id": "s-1", "student_code": "HV1", "full_name": "Nguyễn Một", "created_at": same_ts, "archived_at": None},
            {"id": "s-2", "student_code": "HV2", "full_name": "Nguyễn Hai", "created_at": same_ts, "archived_at": None},
        ],
        "student_cohort_memberships": [],
    })
    deleted_once = False

    def disappear_on_hydrate(table, call_no, _rng):
        nonlocal deleted_once
        if table == "students" and call_no == 2 and not deleted_once:
            deleted_once = True
            return SimpleNamespace(data=[db.tables["students"][0]], count=1)
        return None

    db.on_execute = disappear_on_hydrate
    with patch.object(student_service, "supabase_admin", db):
        rows = student_service.list_students(search="nguyen", limit=10, offset=0)
    assert [r["id"] for r in rows] == ["s-1"]

    def boom_on_page_2(table, call_no, _rng):
        if table == "users" and call_no == 2:
            raise RuntimeError("page 2 down")
        return None

    users_1001 = [{"id": f"u-{i:04d}", "display_name": "Nguyễn", "email": f"u{i}@x.test"} for i in range(1001)]
    err_db = _DB({"users": users_1001}, on_execute=boom_on_page_2)
    with pytest.raises(RuntimeError, match="page 2 down"):
        name_search.matching_ids(
            lambda: err_db.table("users").select("id,display_name,email"),
            columns=("email", "display_name"),
            term="nguyen",
        )


def test_fetch_ordered_rows_deduplicates_user_ids_and_attempt_ids():
    # Two duplicate user ids in input, and two overlapping pages returning 'att-dup' twice.
    seen_batches: list[list[str]] = []
    call_idx = 0

    def build_for_batch(batch: list[str]):
        seen_batches.append(batch)

        class _Q:
            def order(self, *_a, **_k):
                return self

            def range(self, *_a):
                return self

            def execute(self):
                nonlocal call_idx
                call_idx += 1
                if call_idx == 1:
                    return SimpleNamespace(
                        data=[{"id": f"att-{i:04d}", "created_at": "2026-12-01T00:00:00Z"} for i in range(1000)],
                        count=1001,
                    )
                return SimpleNamespace(
                    data=[
                        {"id": "att-0999", "created_at": "2026-12-01T00:00:00Z"},
                        {"id": "att-1000", "created_at": "2026-12-01T00:00:00Z"},
                    ],
                    count=1001,
                )

        return _Q()

    rows, total = name_search.fetch_ordered_rows_for_user_batches(
        build_for_batch, ["u-1", "u-1", "u-2"], 1002, batch_size=100, page_size=1000
    )
    assert seen_batches == [["u-1", "u-2"], ["u-1", "u-2"]]
    assert total == 1001
    assert len(rows) == 1001
    assert len({r["id"] for r in rows}) == 1001


@pytest.mark.asyncio
async def test_listening_attempts_user_205_offloop_and_hidden_ids_read_once():
    loop_tid = threading.get_ident()
    users = [
        {"id": f"u-{i:04d}", "display_name": f"Nguyễn Học Viên {i:04d}", "email": f"u{i}@gmail.com"}
        for i in range(205)
    ]
    tests = [{"id": "t-1", "test_id": "ILR-1", "title": "Listening 1", "test_type": "practice"}]
    # User #205 has the newest attempt!
    attempts = [
        {
            "id": "att-old",
            "user_id": "u-0001",
            "test_id": "t-1",
            "status": "submitted",
            "score": 7.0,
            "grading_details": [],
            "started_at": "2026-12-01T00:00:00Z",
            "submitted_at": "2026-12-01T00:05:00Z",
            "created_at": "2026-12-01T00:00:00Z",
            "scoring_policy": None,
        },
        {
            "id": "att-205",
            "user_id": "u-0204",
            "test_id": "t-1",
            "status": "submitted",
            "score": 8.0,
            "grading_details": [],
            "started_at": "2026-12-10T00:00:00Z",
            "submitted_at": "2026-12-10T00:05:00Z",
            "created_at": "2026-12-10T00:00:00Z",
            "scoring_policy": None,
        },
    ]
    db = _DB({"users": users, "listening_tests": tests, "listening_test_attempts": attempts})
    with (
        patch.object(attempts_mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(attempts_mod, "supabase_admin", db),
        patch.object(attempts_mod.blackeye, "hidden_test_ids", return_value=["t-hidden"]) as hidden_mock,
    ):
        out = await attempts_mod.admin_list_listening_attempts(
            user_query="nguyen",
            test_query=None,
            test_type="practice",
            status="submitted",
            limit=50,
            offset=0,
            authorization="Bearer x",
        )

    assert out["total"] == 2
    assert [i["id"] for i in out["items"]] == ["att-205", "att-old"]
    assert hidden_mock.call_count == 1
    assert all(len(vals) <= 100 for _t, _c, vals in db.in_calls)
    assert db.threads and loop_tid not in db.threads


@pytest.mark.asyncio
async def test_dictation_list_and_aggregate_accent_search_and_offloop():
    loop_tid = threading.get_ident()
    db = _DB({
        "users": [
            {"id": "u-1", "display_name": "Nguyễn Văn An", "email": "an@x.test"},
            {"id": "u-2", "display_name": "Trần Minh", "email": "minh@x.test"},
        ],
        "dictation_sessions": [
            {
                "id": "d-1",
                "user_id": "u-1",
                "test_id_external": "T1",
                "section_num": 1,
                "section_title": "S1",
                "total_sentences": 10,
                "correct_count": 8,
                "accuracy": 0.8,
                "total_time_seconds": 60,
                "completed_at": "2026-12-01T00:00:00Z",
                "created_at": "2026-12-01T00:00:00Z",
                "grading_version": "v1",
                "reference_sha256": "abc",
                "error_trends": None,
            },
            {
                "id": "d-2",
                "user_id": "u-2",
                "test_id_external": "T1",
                "section_num": 1,
                "section_title": "S1",
                "total_sentences": 10,
                "correct_count": 9,
                "accuracy": 0.9,
                "total_time_seconds": 50,
                "completed_at": "2026-12-02T00:00:00Z",
                "created_at": "2026-12-02T00:00:00Z",
                "grading_version": "v1",
                "reference_sha256": "abc",
                "error_trends": None,
            },
        ],
    })
    with (
        patch.object(dictation_mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(dictation_mod, "supabase_admin", db),
        patch.object(dictation_mod, "persisted_policy_identity", return_value={"grading_version": "v1", "reference_sha256": "a" * 64}),
    ):
        listed = await dictation_mod.admin_list_dictation_reports(
            test_id=None, user_query="nguyen", limit=30, offset=0, authorization="Bearer x"
        )
        unfiltered = await dictation_mod.admin_list_dictation_reports(
            test_id=None, user_query="   ", limit=30, offset=0, authorization="Bearer x"
        )
        agg = await dictation_mod.admin_dictation_reports_aggregate(
            test_id=None, user_query="nguyen", authorization="Bearer x"
        )

    assert listed["total"] == 1
    assert listed["items"][0]["id"] == "d-1"
    assert unfiltered["total"] == 2
    assert agg["session_count"] == 1
    assert agg["mean_accuracy"] == 0.8
    assert db.threads and loop_tid not in db.threads


@pytest.mark.asyncio
async def test_admin_students_route_runs_off_event_loop():
    loop_tid = threading.get_ident()
    db = _DB({
        "students": [{"id": "s-1", "student_code": "HV1", "full_name": "Nguyễn An", "created_at": "2026-12-01T00:00:00Z", "archived_at": None}],
        "student_cohort_memberships": [],
    })
    with (
        patch.object(admin_students, "require_admin", new=AsyncMock(return_value={"email": "admin@x"})),
        patch.object(admin_students.test_data_visibility, "hide_for", return_value=False),
        patch.object(student_service, "supabase_admin", db),
    ):
        out = await admin_students.list_students(
            search="nguyen", limit=50, offset=0, include_archived=False, authorization="Bearer x"
        )
    assert [r["id"] for r in out] == ["s-1"]
    assert db.threads and loop_tid not in db.threads
