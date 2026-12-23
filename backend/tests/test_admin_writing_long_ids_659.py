"""Tests for mục 659 PR 1 (D-794) — chunked keyset reads in admin_writing_cohorts."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

import pytest

from routers import admin_writing_cohorts as mod
from services.supabase_paging import fetch_in_chunks, fetch_keyset_all


_C1 = "10000000-0000-4000-8000-000000000001"
_C2 = "10000000-0000-4000-8000-000000000002"
_ROW_CAP = 1000
_IN_CAP = 100


class _CappedQuery:
    def __init__(self, db: "_CappedDB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple[str, str, object]] = []
        self._order_col: str | None = None
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        values = list(vals)
        if len(values) > _IN_CAP:
            raise AssertionError(f"{self._table}.in_({col}) exceeded {_IN_CAP} ids: got {len(values)}")
        self._db.in_sizes.append((self._table, col, len(values)))
        self._filters.append(("in", col, set(values)))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def or_(self, _expr):
        # Defense-in-depth filter in _cohort_detail_sync applies cohort scope.
        return self

    def order(self, col, **_k):
        self._order_col = col
        return self

    def range(self, start, end):
        if self._table in ("writing_assignments", "writing_essays", "writing_feedback_current", "writing_prompts"):
            raise AssertionError(f".range() must not be called on {self._table}")
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            rv = row.get(col)
            if kind == "eq" and rv != val:
                return False
            if kind == "in" and rv not in val:
                return False
            if kind == "gt" and not (rv is not None and str(rv) > str(val)):
                return False
            if kind == "is":
                if val == "null" and rv is not None:
                    return False
                if val != "null" and rv is not val:
                    return False
        return True

    def execute(self):
        self._db.call_count += 1
        self._db.tables_read.append(self._table)
        if self._db.fail_on and self._db.fail_on(self._table, self._db.call_count):
            raise RuntimeError(f"injected failure on {self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, []) if self._matches(r)]
        if self._order_col:
            rows.sort(key=lambda r: str(r.get(self._order_col) or ""))
        if hasattr(self, "_range"):
            start, end = self._range
            rows = rows[start : end + 1]
        cap = min(_ROW_CAP, self._limit) if self._limit is not None else _ROW_CAP
        return SimpleNamespace(data=rows[:cap])


class _CappedDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_on=None):
        self.tables = tables
        self.in_sizes: list[tuple[str, str, int]] = []
        self.tables_read: list[str] = []
        self.call_count = 0
        self.fail_on = fail_on

    def table(self, name: str) -> _CappedQuery:
        return _CappedQuery(self, name)


def _seed_large_cohorts():
    # 120 students (> 100 in_ cap!) split across 2 active cohorts.
    sids = [f"s-{i:04d}" for i in range(120)]
    memberships = [
        {"student_id": sid, "cohort_id": _C1 if i < 60 else _C2, "is_active": True}
        for i, sid in enumerate(sids)
    ]
    students = [
        {"id": sid, "full_name": f"Học viên {i:04d}", "student_code": f"HV{i:04d}"}
        for i, sid in enumerate(sids)
    ]
    # 1,200 assignments (> 1,000 PostgREST cap!) and 450 distinct essays (> 4x in_ cap!).
    essays = [
        {"id": f"e-{i:04d}", "status": "delivered" if i % 2 == 0 else "graded", "is_flagged": False, "deleted_at": None}
        for i in range(450)
    ]
    bands = [{"essay_id": e["id"], "overall_band_score": 6.5} for e in essays]
    assignments = []
    for i in range(1200):
        sid = sids[i % 120]
        cid = _C1 if (i % 120) < 60 else _C2
        essay_id = f"e-{i % 450:04d}" if i < 900 else None
        assignments.append(
            {
                "id": f"a-{i:04d}",
                "student_id": sid,
                "cohort_id": cid,
                "prompt_id": f"p-{i % 3}",
                "essay_id": essay_id,
                "status": "submitted" if essay_id else "pending",
                "deadline": "2027-01-10T00:00:00+00:00",
                "submitted_at": None,
                "created_at": f"2026-12-01T{i % 24:02d}:{i % 60:02d}:00+00:00",
                "updated_at": "2026-12-02T00:00:00+00:00",
                "assignment_group_id": f"g-{i % 3}",
                "name": f"Buổi {i % 3}",
            }
        )
    prompts = [{"id": f"p-{i}", "title": f"Đề {i}", "task_type": "task2"} for i in range(3)]
    return {
        "cohorts": [
            {"id": _C1, "name": "Lớp 1", "description": "", "is_active": True},
            {"id": _C2, "name": "Lớp 2", "description": "", "is_active": True},
        ],
        "student_cohort_memberships": memberships,
        "students": students,
        "writing_assignments": assignments,
        "writing_essays": essays,
        "writing_feedback_current": bands,
        "writing_prompts": prompts,
    }


def test_list_cohorts_handles_1200_assignments_450_essays_and_skips_bands():
    db = _CappedDB(_seed_large_cohorts())
    with (
        patch.object(mod, "supabase_admin", db),
        patch.object(mod.test_data_visibility, "hide_for", return_value=False),
    ):
        out = mod._list_cohorts_sync({"email": "admin@x"})

    by_id = {c["id"]: c for c in out["cohorts"]}
    assert by_id[_C1]["student_count"] == 60
    assert by_id[_C2]["student_count"] == 60
    # Total across both cohorts matches all 1,200 assignments (nothing truncated at 1,000!).
    total_accounted = sum(c["active_assignments"] + c["essays_delivered"] for c in out["cohorts"])
    assert total_accounted == 1200
    assert "writing_feedback_current" not in db.tables_read
    assert all(size <= _IN_CAP for _t, _c, size in db.in_sizes)


def test_list_cohorts_pages_single_chunk_over_1000_rows():
    # Put all 1,200 assignments on ONE student so keyset pagination (not chunking) must fetch page 2.
    tables = _seed_large_cohorts()
    tables["cohorts"] = [tables["cohorts"][0]]
    tables["student_cohort_memberships"] = [tables["student_cohort_memberships"][0]]
    one_sid = tables["student_cohort_memberships"][0]["student_id"]
    for a in tables["writing_assignments"]:
        a["student_id"] = one_sid
        a["cohort_id"] = _C1
    db = _CappedDB(tables)

    with (
        patch.object(mod, "supabase_admin", db),
        patch.object(mod.test_data_visibility, "hide_for", return_value=False),
    ):
        out = mod._list_cohorts_sync({"email": "admin@x"})

    c1 = out["cohorts"][0]
    assert c1["active_assignments"] + c1["essays_delivered"] == 1200


def test_cohort_detail_preserves_created_at_then_id_order_even_when_id_order_differs():
    # id 'a-z' was created BEFORE 'a-a' — keyset read returns 'a-a' first,
    # so _cohort_detail_sync MUST re-sort by (created_at, id).
    tables = {
        "cohorts": [{"id": _C1, "name": "Lớp 1", "description": "", "is_active": True}],
        "students": [{"id": "s-1", "full_name": "An", "student_code": "HV1"}],
        "student_cohort_memberships": [{"student_id": "s-1", "cohort_id": _C1, "is_active": True}],
        "writing_prompts": [
            {"id": "p-early", "title": "Đề sớm", "task_type": "task1"},
            {"id": "p-late", "title": "Đề muộn", "task_type": "task2"},
        ],
        "writing_essays": [],
        "writing_feedback_current": [],
        "writing_assignments": [
            {
                "id": "a-a",
                "student_id": "s-1",
                "cohort_id": _C1,
                "prompt_id": "p-late",
                "essay_id": None,
                "status": "pending",
                "deadline": None,
                "submitted_at": None,
                "created_at": "2026-12-10T00:00:00+00:00",
                "updated_at": "2026-12-10T00:00:00+00:00",
                "assignment_group_id": "g-same",
                "name": "Buổi 2",
            },
            {
                "id": "a-z",
                "student_id": "s-1",
                "cohort_id": _C1,
                "prompt_id": "p-early",
                "essay_id": None,
                "status": "pending",
                "deadline": None,
                "submitted_at": None,
                "created_at": "2026-12-01T00:00:00+00:00",
                "updated_at": "2026-12-01T00:00:00+00:00",
                "assignment_group_id": "g-same",
                "name": "Buổi 1",
            },
            # Same column & same created_at as a-a: higher id ('a-b') must win last-write-wins.
            {
                "id": "a-b",
                "student_id": "s-1",
                "cohort_id": _C1,
                "prompt_id": "p-late",
                "essay_id": None,
                "status": "delivered",
                "deadline": None,
                "submitted_at": None,
                "created_at": "2026-12-10T00:00:00+00:00",
                "updated_at": "2026-12-10T00:00:00+00:00",
                "assignment_group_id": "g-same",
                "name": "Buổi 2",
            },
        ],
    }
    db = _CappedDB(tables)
    with patch.object(mod, "supabase_admin", db):
        out = mod._cohort_detail_sync(UUID(_C1))

    assert [c["prompt_id"] for c in out["assignments"]] == ["p-early", "p-late"]
    late_col = "group:g-same:prompt:p-late"
    assert out["matrix"]["s-1"][late_col]["assignment_id"] == "a-b"
    assert out["matrix"]["s-1"][late_col]["status"] == "delivered"


def test_chunk_failure_raises_instead_of_returning_partial_counts():
    tables = _seed_large_cohorts()
    seen_essays_calls = 0

    def fail_second_essay_chunk(table: str, _call_no: int) -> bool:
        nonlocal seen_essays_calls
        if table == "writing_essays":
            seen_essays_calls += 1
            return seen_essays_calls == 2
        return False

    db = _CappedDB(tables, fail_on=fail_second_essay_chunk)
    with (
        patch.object(mod, "supabase_admin", db),
        patch.object(mod.test_data_visibility, "hide_for", return_value=False),
    ):
        with pytest.raises(RuntimeError, match="injected failure on writing_essays"):
            mod._list_cohorts_sync({"email": "admin@x"})


def test_fetch_in_chunks_deduplicates_and_rejects_stalled_cursor():
    seen: list[list[str]] = []

    def build_for_chunk(chunk: list[str]):
        seen.append(chunk)

        class _Q:
            def order(self, *_a):
                return self

            def gt(self, *_a):
                return self

            def limit(self, *_a):
                return self

            def execute(self):
                return SimpleNamespace(data=[{"id": c} for c in chunk])

        return _Q()

    rows = fetch_in_chunks(build_for_chunk, ["e-1", "e-2", "e-1", "", None, "e-2", "e-3"], chunk_size=2)
    assert seen == [["e-1", "e-2"], ["e-3"]]
    assert [r["id"] for r in rows] == ["e-1", "e-2", "e-3"]

    def build_stalled():
        class _Q:
            def order(self, *_a):
                return self

            def gt(self, *_a):
                return self

            def limit(self, *_a):
                return self

            def execute(self):
                # Always returns same last id -> cursor cannot progress.
                return SimpleNamespace(data=[{"id": "same"}, {"id": "same"}])

        return _Q()

    with pytest.raises(RuntimeError, match="progressing id cursor"):
        fetch_keyset_all(build_stalled, page_size=2)
