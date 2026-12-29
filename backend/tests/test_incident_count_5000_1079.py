"""Tests for 1079 (INCIDENT-COUNT-5000-1, D-1405).

Verifies incident_inbox / staff_attention / admin_incidents behavior when
``error_logs`` exceeds ``SCAN_LIMIT`` (5,000), using an in-memory fake DB
that enforces PostgREST's 1,000-row cap per query.
"""

from __future__ import annotations

import asyncio
import copy
from datetime import timedelta

import pytest

from models.admin_attention import QueueOut
from routers import admin_incidents
from services import error_log_grouping as grouping
from services import incident_inbox, staff_attention
from tests.test_admin_incidents import ADMIN, NOW, U1, _Res, err

THRESHOLDS = {"incident_unclaimed_hours": 24, "feedback_unanswered_hours": 72}
_DB_MAX_ROWS = 1000


def _ts(seconds_ago: int) -> str:
    return (NOW - timedelta(seconds=seconds_ago)).isoformat()


class _CappedQuery:
    def __init__(self, db: "_CappedDB", table: str):
        self.db = db
        self.table = table
        self.filters: list = []
        self.orders: list = []
        self.rng = None
        self.limit_n = None
        self.head = False
        self._negate = False
        self.is_open_filter = False

    def select(self, *_a, count=None, head=False):
        self.head = head
        return self

    @property
    def not_(self):
        self._negate = True
        return self

    def _add(self, fn):
        negate, self._negate = self._negate, False
        self.filters.append((lambda r: not fn(r)) if negate else fn)
        return self

    def eq(self, col, val):
        return self._add(lambda r: r.get(col) == val)

    def neq(self, col, val):
        return self._add(lambda r: r.get(col) != val)

    def in_(self, col, vals):
        s = set(vals)
        return self._add(lambda r: r.get(col) in s)

    def lte(self, col, val):
        return self._add(lambda r: r.get(col) is not None and incident_inbox._parse(r.get(col)) <= incident_inbox._parse(val))

    def is_(self, col, val):
        assert val == "null"
        if self.table == "error_logs" and col == "dismissed_at" and not self._negate:
            self.is_open_filter = True
        return self._add(lambda r: r.get(col) is None)

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def range(self, a, b):
        self.rng = (a, b)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        if self.table == "error_logs" and self.is_open_filter:
            self.db.open_error_queries += 1
            if self.db.fail_open_errors:
                raise RuntimeError("open errors read failed")
        if self.table in self.db.fail:
            raise RuntimeError(f"{self.table} down")
        if self.table == "error_logs" and not self.is_open_filter:
            self.db.main_error_queries += 1
        rows = [r for r in self.db.tables.setdefault(self.table, []) if all(f(r) for f in self.filters)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self.rng is not None:
            start, end = self.rng
            rows = rows[start : end + 1]
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        # Enforce PostgREST 1,000-row ceiling per response.
        rows = rows[:_DB_MAX_ROWS]
        if self.head:
            return _Res([], count=len(rows))
        return _Res(copy.deepcopy(rows))


class _CappedDB:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {}
        self.fail: set[str] = set()
        self.fail_open_errors = False
        self.main_error_queries = 0
        self.open_error_queries = 0

    def table(self, name: str):
        return _CappedQuery(self, name)


@pytest.fixture
def db(monkeypatch):
    fake = _CappedDB()
    monkeypatch.setattr(incident_inbox, "supabase_admin", fake)
    monkeypatch.setattr(admin_incidents, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_incidents, "_thresholds", _fake_thresholds)
    return fake


async def _fake_admin(_auth):
    return ADMIN


async def _fake_thresholds():
    return THRESHOLDS


def _ctx():
    return staff_attention._Ctx(now=NOW, thresholds=THRESHOLDS, cohort_ids=None, viewer_id=None, hide_test=False)


def _attention_row():
    ctx = _ctx()
    out = staff_attention._attempt(
        ctx,
        "incident_groups_open",
        lambda: staff_attention.q_incident_groups_open(ctx),
        staff_attention._failed_queue(),
    )
    return out, ctx


def _page_body():
    return asyncio.run(admin_incidents.list_groups(authorization="Bearer test", page=1))


def _make_errors(n: int, *, msg: str = "alpha boom", start_sec: int = 10, dismissed: bool = False) -> list[dict]:
    out = []
    for i in range(n):
        row = err(i + 1, msg, at=_ts(start_sec + i))
        row["id"] = f"e-{start_sec}-{i:05d}"
        if dismissed:
            row["dismissed_at"] = _ts(1)
        out.append(row)
    return out


def _fp(rows: list[dict]) -> str:
    (fp,) = grouping.group_errors(rows).keys()
    return fp


def _state(fp: str, status: str, last_seen: str | None, source: str = "errors") -> dict:
    return {
        "source": source,
        "fingerprint": fp,
        "status": status,
        "claimed_by": None,
        "claimed_at": None,
        "resolved_by": None,
        "resolved_at": None,
        "last_seen_at": last_seen,
    }


def test_4990_rows_returns_1_without_second_read(db):
    db.tables["error_logs"] = _make_errors(4990)
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out.get("at_least", False) is False and out["error"] is False
    assert ctx.failed == []
    assert db.open_error_queries == 0
    assert page["truncated"] is False
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_5010_rows_with_open_under_cap_returns_1_and_matches_page(db):
    open_rows = _make_errors(100, msg="alpha boom", start_sec=10, dismissed=False)
    closed_rows = _make_errors(4910, msg="alpha boom", start_sec=200, dismissed=True)
    db.tables["error_logs"] = open_rows + closed_rows
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out.get("at_least", False) is False and out["error"] is False
    assert ctx.failed == []
    assert db.open_error_queries > 0
    assert page["truncated"] is True
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_5010_all_open_same_group_returns_1_at_least_and_matches_page(db):
    db.tables["error_logs"] = _make_errors(5010)
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out["at_least"] is True and out["error"] is False
    assert ctx.failed == []
    assert db.open_error_queries > 0
    assert page["truncated"] is True
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_5010_dismissed_rows_returns_0_and_not_at_least(db):
    db.tables["error_logs"] = _make_errors(5010, dismissed=True)
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 0 and out.get("at_least", False) is False and out["error"] is False
    assert ctx.failed == []
    assert page["truncated"] is True
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_open_group_older_than_newest_5000_appears_in_both_count_and_page(db):
    newest_dismissed = _make_errors(5005, msg="old noise", start_sec=10, dismissed=True)
    older_open = _make_errors(1, msg="rare open bug", start_sec=6000, dismissed=False)
    db.tables["error_logs"] = newest_dismissed + older_open
    # Feedback stays in its own row and must not affect Sự cố count.
    db.tables["user_feedback"] = [
        {"id": "fb-1", "type": "flag", "skill": "reading", "test_id": "T1", "status": "new",
         "created_by": U1, "created_at": _ts(5)},
    ]
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out.get("at_least", False) is False and out["error"] is False
    assert ctx.failed == []
    assert page["truncated"] is True
    assert page["counts"]["errors"] == 1
    assert page["counts"]["grading"] == 0
    assert page["counts"]["feedback"] == 1
    assert any(item["title"] == "rare open bug" for item in page["items"])
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_over_5000_open_rows_sets_at_least_and_model_default(db):
    rows_a = _make_errors(4000, msg="alpha boom", start_sec=10)
    rows_b = _make_errors(1010, msg="beta boom", start_sec=5000)
    db.tables["error_logs"] = rows_a + rows_b
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 2 and out["at_least"] is True and out["error"] is False
    assert ctx.failed == []
    assert page["truncated"] is True
    assert QueueOut(**out).at_least is True
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_ignored_not_counted_and_resolved_reopens_with_new_error(db):
    ignored = _make_errors(1, msg="ignored boom", start_sec=50)
    reopened_old = _make_errors(1, msg="reopen boom", start_sec=100)
    reopened_new = _make_errors(1, msg="reopen boom", start_sec=5)
    db.tables["error_logs"] = ignored + reopened_old + reopened_new
    db.tables["incident_groups"] = [
        _state(_fp(ignored), "ignored", ignored[0]["occurred_at"]),
        _state(_fp(reopened_old), "resolved", reopened_old[0]["occurred_at"]),
    ]
    out, _ = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out.get("at_least", False) is False
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_secondary_open_read_failure_keeps_first_pass_and_marks_at_least(db):
    db.tables["error_logs"] = _make_errors(5010, msg="noisy open", start_sec=10)
    db.fail_open_errors = True
    out, ctx = _attention_row()
    page = _page_body()
    assert out["count"] == 1 and out["at_least"] is True and out["error"] is False
    assert ctx.failed == []
    assert "errors" not in page["sources_failed"]
    assert page["counts"]["errors"] == 1
    assert out["count"] == page["counts"]["errors"] + page["counts"]["grading"]


def test_secondary_open_read_failure_with_zero_open_groups_is_error(db):
    db.tables["error_logs"] = _make_errors(5010, msg="all closed", start_sec=10, dismissed=True)
    db.fail_open_errors = True
    out, ctx = _attention_row()
    assert out["count"] is None and out["error"] is True
    assert ctx.failed == ["incident_groups_open"]


@pytest.mark.parametrize("table", ["error_logs", "sessions"])
def test_missing_or_failed_main_table_still_errors(db, table):
    db.tables["error_logs"] = _make_errors(2)
    db.fail.add(table)
    out, ctx = _attention_row()
    assert out["count"] is None and out["error"] is True
    assert ctx.failed == ["incident_groups_open"]


def test_first_read_dedupes_duplicate_ids_from_concurrent_inserts(db, monkeypatch):
    orig = err(1, "dup boom", at=_ts(10))
    orig["id"] = "dup-1"
    other = err(2, "other boom", at=_ts(20))
    other["id"] = "dup-2"

    def fake_paged(_make_query, limit=None):
        return [orig, copy.deepcopy(orig), other], False

    monkeypatch.setattr(incident_inbox, "_paged", fake_paged)
    groups, more, open_more = incident_inbox._read_errors()
    assert more is False and open_more is False
    assert groups[_fp([orig])].count == 1
    assert groups[_fp([other])].count == 1


def test_grading_truncation_marks_open_truncated_and_at_least(db, monkeypatch):
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 2)
    db.tables["sessions"] = [
        {"id": f"s-{i}", "user_id": U1, "mode": "practice", "part": i % 3 + 1,
         "error_code": f"err_{i}", "failed_step": "transcribe",
         "last_error_at": _ts(10 + i), "started_at": _ts(10 + i)}
        for i in range(3)
    ]
    snap = incident_inbox.snapshot(("grading",))
    assert "grading" in snap.truncated
    assert "grading" in snap.open_truncated
    out, ctx = _attention_row()
    assert out["count"] == 2 and out["at_least"] is True and out["error"] is False
    assert ctx.failed == []
