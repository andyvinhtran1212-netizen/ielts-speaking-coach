"""Tests for mục 624 (D-740): ``enrollments_reported`` queue row on /admin/attention."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import staff_attention

NOW = datetime(2026, 12, 23, 4, 0, tzinfo=timezone.utc)
THRESHOLDS = {"order_confirm_hours": 24}


def _ago(hours: int) -> str:
    return (NOW - timedelta(hours=hours)).isoformat()


class _MissingTable(Exception):
    code = "PGRST205"


class _OrderQuery:
    def __init__(self, db: "_OrderDB", table: str):
        self._db = db
        self._table = table
        self._cols = ""
        self._filters: list[tuple] = []
        self._range: tuple[int, int] | None = None

    def select(self, cols: str = "*"):
        self._cols = cols
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def execute(self):
        self._db.calls.append((self._table, self._cols, list(self._filters)))
        if self._db.error is not None:
            raise self._db.error
        rows = [dict(r) for r in self._db.orders]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
        rows.sort(key=lambda r: str(r.get("id") or ""))
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        return SimpleNamespace(data=rows)


class _OrderDB:
    def __init__(self, orders: list[dict] | None = None, *, error: Exception | None = None):
        self.orders = orders or []
        self.error = error
        self.calls: list[tuple] = []

    def table(self, name: str):
        return _OrderQuery(self, name)


def _ctx(*, thresholds=THRESHOLDS, hide_test=False, cohorts=None):
    return staff_attention._Ctx(
        now=NOW, thresholds=thresholds, cohort_ids=cohorts, viewer_id=None, hide_test=hide_test
    )


def _row(ctx):
    fn = staff_attention._QUEUES["enrollments_reported"]
    return staff_attention._attempt(ctx, "enrollments_reported", lambda: fn(ctx), staff_attention._failed_queue())


def test_registry_marks_enrollments_reported_live_and_admin_only():
    assert "enrollments_reported" not in staff_attention.UNAVAILABLE
    assert "enrollments_reported" in staff_attention.ADMIN_ONLY_QUEUES
    assert staff_attention._QUEUES["enrollments_reported"] is staff_attention.q_enrollments_reported


def test_counts_only_transfer_reported_with_oldest_and_no_pii_columns(monkeypatch):
    db = _OrderDB([
        {"id": "o-1", "status": "transfer_reported", "transfer_reported_at": _ago(30), "user_id": "u-test"},
        {"id": "o-2", "status": "transfer_reported", "transfer_reported_at": _ago(5), "user_id": "u-real"},
        {"id": "o-3", "status": "expired", "late_transfer_reported_at": _ago(10)},
        {"id": "o-4", "status": "needs_info", "transfer_reported_at": _ago(50)},
        {"id": "o-5", "status": "awaiting_transfer", "transfer_reported_at": None},
        {"id": "o-6", "status": "confirmed", "transfer_reported_at": _ago(60)},
        {"id": "o-7", "status": "cancelled", "transfer_reported_at": _ago(70)},
    ])
    monkeypatch.setattr(staff_attention, "supabase_admin", db)

    ctx = _ctx(hide_test=True)
    out = _row(ctx)

    assert out == {
        "count": 2,
        "oldest_at": NOW - timedelta(hours=30),
        "overdue": True,
        "error": False,
        "unavailable": False,
    }
    assert ctx.failed == []
    assert db.calls
    for table, cols, _filters in db.calls:
        assert table == "enrollment_orders"
        assert cols == "id, transfer_reported_at"


def test_overdue_follows_order_confirm_hours_threshold(monkeypatch):
    db = _OrderDB([{"id": "o-1", "status": "transfer_reported", "transfer_reported_at": _ago(12)}])
    monkeypatch.setattr(staff_attention, "supabase_admin", db)

    assert _row(_ctx(thresholds={"order_confirm_hours": 24}))["overdue"] is False
    assert _row(_ctx(thresholds={"order_confirm_hours": 10}))["overdue"] is True
    assert _row(_ctx(thresholds=None))["overdue"] is False


def test_missing_table_returns_unavailable_without_failing(monkeypatch):
    db = _OrderDB(error=_MissingTable('{"code":"PGRST205","message":"table missing"}'))
    monkeypatch.setattr(staff_attention, "supabase_admin", db)

    ctx = _ctx()
    out = _row(ctx)
    assert out == {"count": None, "oldest_at": None, "overdue": False, "error": False, "unavailable": True}
    assert ctx.failed == []


def test_read_error_returns_error_never_zero(monkeypatch):
    db = _OrderDB(error=RuntimeError("connection reset"))
    monkeypatch.setattr(staff_attention, "supabase_admin", db)

    ctx = _ctx()
    out = _row(ctx)
    assert out == {"count": None, "oldest_at": None, "overdue": False, "error": True, "unavailable": False}
    assert ctx.failed == ["enrollments_reported"]


def test_teacher_build_excludes_enrollments_reported_and_does_not_read_orders(monkeypatch):
    db = _OrderDB([{"id": "o-1", "status": "transfer_reported", "transfer_reported_at": _ago(30)}])
    monkeypatch.setattr(staff_attention, "supabase_admin", db)
    for key in ("writing_review", "assignments_overdue", "regrade_new", "speaking_mock_pending"):
        monkeypatch.setitem(staff_attention._QUEUES, key, lambda ctx: staff_attention._queue(0, None, None, ctx.now))
    for block in ("classes_week", "attention_learners"):
        monkeypatch.setattr(staff_attention, block, lambda _ctx: None)

    out = staff_attention.build(cohort_ids=frozenset({"c1"}), viewer_id="t1", hide_test=False, thresholds=THRESHOLDS, now=NOW)
    assert "enrollments_reported" not in out["queues"]
    assert db.calls == []
    assert out["sources_failed"] == []
