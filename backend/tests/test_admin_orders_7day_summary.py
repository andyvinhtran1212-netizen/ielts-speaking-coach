"""ADMIN-ORDERS-7DAY-CARD-1 (D-337) — tests for 7-day VN window summary on
GET /admin/enrollment-orders/counts (`admin_commerce.order_counts`).
"""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from routers import admin_commerce


class _FakeQuery:
    def __init__(self, rows: list[dict], *, fail_exc: Exception | None = None):
        self._rows = list(rows)
        self._fail_exc = fail_exc
        self._filters: list = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._count_mode: str | None = None

    def select(self, _cols: str, count: str | None = None):
        self._count_mode = count
        return self

    def eq(self, col: str, val):
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col: str, vals):
        allowed = {str(v) for v in vals}
        self._filters.append(lambda r: str(r.get(col)) in allowed)
        return self

    def gte(self, col: str, val: str):
        self._filters.append(lambda r: (r.get(col) or "") >= val)
        return self

    def lt(self, col: str, val: str):
        self._filters.append(lambda r: (r.get(col) or "") < val)
        return self

    def like(self, col: str, pattern: str):
        prefix = pattern.rstrip("%")
        self._filters.append(lambda r: str(r.get(col) or "").startswith(prefix))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        if self._fail_exc is not None:
            raise self._fail_exc
        data = [r for r in self._rows if all(f(r) for f in self._filters)]
        for col, desc in reversed(self._orders):
            data.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        total = len(data)
        if self._range is not None:
            s, e = self._range
            data = data[s:e + 1]
        elif self._limit is not None:
            data = data[:self._limit]
        return SimpleNamespace(data=data, count=total)


class _NotProxy:
    def __init__(self, parent: _FakeQuery):
        self._parent = parent

    def is_(self, col: str, val: str):
        if val == "null":
            self._parent._filters.append(lambda r: r.get(col) is not None)
        return self._parent


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: dict[str, Exception] | None = None):
        self._tables = tables
        self._fail_tables = fail_tables or {}

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self._tables.get(name, []), fail_exc=self._fail_tables.get(name))


def _base_tables() -> dict[str, list[dict]]:
    # Reference now = 2026-12-21 15:00 VN = 2026-12-21 08:00 UTC.
    # 7-day VN window = [2026-12-15 00:00+07, 2026-12-22 00:00+07)
    #                 = [2026-12-14T17:00:00+00:00, 2026-12-21T17:00:00+00:00)
    return {
        "users": [
            {"id": "u-real-1", "email": "real1@example.com"},
            {"id": "u-real-2", "email": "real2@example.com"},
            {"id": "u-real-3", "email": "real3@example.com"},
            {"id": "u-real-4", "email": "real4@example.com"},
            {"id": "u-real-5", "email": "real5@example.com"},
            {"id": "u-real-6", "email": "real6@example.com"},
            {"id": "u-test", "email": "qa@staging-e2e.averlearning.com"},
        ],
        "enrollment_orders": [
            # Excluded: 23:30 VN on 2026-12-14 = 16:30 UTC on 2026-12-14 (< 17:00 UTC).
            {
                "id": "o-before",
                "user_id": "u-real-1",
                "product_title": "Course A",
                "status": "confirmed",
                "tuition_vnd": 1000000,
                "received_vnd": 1000000,
                "created_at": "2026-12-14T16:30:00+00:00",
                "transfer_reported_at": "2026-12-14T16:35:00+00:00",
                "late_transfer_reported_at": None,
                "confirmed_at": "2026-12-16T05:00:00+00:00",  # confirmed INSIDE window from prior!
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": None,
            },
            # Included at exact 00:00 VN on 2026-12-15 = 17:00 UTC on 2026-12-14; confirmed, started, received_vnd recorded.
            {
                "id": "o-1",
                "user_id": "u-real-1",
                "product_title": "Course A",
                "status": "confirmed",
                "tuition_vnd": 2000000,
                "received_vnd": 2000000,
                "created_at": "2026-12-14T17:00:00+00:00",
                "transfer_reported_at": "2026-12-16T02:00:00+00:00",  # overwritten by re-report!
                "late_transfer_reported_at": None,
                "confirmed_at": "2026-12-16T03:00:00+00:00",  # 26h after FIRST report (15th 01:00 UTC)!
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": None,
            },
            # Included: confirmed after expire (reopened_at set), late_transfer_reported_at set, received_vnd missing (NULL).
            {
                "id": "o-2",
                "user_id": "u-real-2",
                "product_title": "Course A",
                "status": "confirmed",
                "tuition_vnd": 3000000,
                "received_vnd": None,
                "created_at": "2026-12-15T05:00:00+00:00",
                "transfer_reported_at": None,
                "late_transfer_reported_at": "2026-12-16T01:00:00+00:00",
                "confirmed_at": "2026-12-16T05:00:00+00:00",  # 4h after report
                "reopened_at": "2026-12-16T04:59:00+00:00",
                "expired_at": "2026-12-15T23:00:00+00:00",
                "cancelled_at": None,
            },
            # Included: still open > 12h after report (reported 2026-12-20T12:00 UTC -> 20h open at now=2026-12-21T08:00 UTC).
            {
                "id": "o-3",
                "user_id": "u-real-3",
                "product_title": "Course B",
                "status": "transfer_reported",
                "tuition_vnd": 1500000,
                "received_vnd": None,
                "created_at": "2026-12-20T11:00:00+00:00",
                "transfer_reported_at": "2026-12-20T12:00:00+00:00",
                "late_transfer_reported_at": None,
                "confirmed_at": None,
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": None,
            },
            # Included: expired without report.
            {
                "id": "o-4",
                "user_id": "u-real-4",
                "product_title": "Course B",
                "status": "expired",
                "tuition_vnd": 1500000,
                "received_vnd": None,
                "created_at": "2026-12-18T05:00:00+00:00",
                "transfer_reported_at": None,
                "late_transfer_reported_at": None,
                "confirmed_at": None,
                "reopened_at": None,
                "expired_at": "2026-12-19T05:00:00+00:00",
                "cancelled_at": None,
            },
            # Included: cancelled; also re-reported inside window after an earlier pre-window report (must NOT enter wait_time).
            {
                "id": "o-5",
                "user_id": "u-real-5",
                "product_title": "Course C",
                "status": "cancelled",
                "tuition_vnd": 1000000,
                "received_vnd": None,
                "created_at": "2026-12-19T05:00:00+00:00",
                "transfer_reported_at": None,
                "late_transfer_reported_at": None,
                "confirmed_at": None,
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": "2026-12-19T08:00:00+00:00",
            },
            # Confirmed prior order re-reported inside window -> must NOT enter Block 3.
            {
                "id": "o-rereport-prior",
                "user_id": "u-real-6",
                "product_title": "Course Prior",
                "status": "confirmed",
                "tuition_vnd": 1000000,
                "received_vnd": 1000000,
                "created_at": "2026-12-10T05:00:00+00:00",
                "transfer_reported_at": "2026-12-17T01:00:00+00:00",
                "late_transfer_reported_at": None,
                "confirmed_at": "2026-12-17T02:00:00+00:00",
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": None,
            },
            # Test user order (must be excluded across ALL 4 blocks + prior confirm when hide_test=True).
            {
                "id": "o-test",
                "user_id": "u-test",
                "product_title": "Course TEST",
                "status": "confirmed",
                "tuition_vnd": 9999999,
                "received_vnd": 9999999,
                "created_at": "2026-12-18T05:00:00+00:00",
                "transfer_reported_at": "2026-12-18T06:00:00+00:00",
                "late_transfer_reported_at": None,
                "confirmed_at": "2026-12-18T06:30:00+00:00",
                "reopened_at": None,
                "expired_at": None,
                "cancelled_at": None,
            },
        ],
        "enrollment_order_events": [
            # o-before: first report BEFORE window (excluded from Block 3)
            {"id": "e1", "order_id": "o-before", "action": "report_transfer", "created_at": "2026-12-14T16:35:00+00:00"},
            # o-1: FIRST report at 2026-12-15T01:00 UTC, SECOND report (after needs_info) at 2026-12-16T02:00 UTC
            {"id": "e2", "order_id": "o-1", "action": "report_transfer", "created_at": "2026-12-15T01:00:00+00:00"},
            {"id": "e3", "order_id": "o-1", "action": "report_transfer", "created_at": "2026-12-16T02:00:00+00:00"},
            # o-2: single report at 2026-12-16T01:00 UTC -> confirmed 05:00 UTC (4h)
            {"id": "e4", "order_id": "o-2", "action": "report_transfer", "created_at": "2026-12-16T01:00:00+00:00"},
            # o-3: open order reported at 2026-12-20T12:00 UTC -> 20h open
            {"id": "e5", "order_id": "o-3", "action": "report_transfer", "created_at": "2026-12-20T12:00:00+00:00"},
            # o-rereport-prior: first report BEFORE window, re-report INSIDE window -> excluded from Block 3!
            {"id": "e6", "order_id": "o-rereport-prior", "action": "report_transfer", "created_at": "2026-12-10T06:00:00+00:00"},
            {"id": "e7", "order_id": "o-rereport-prior", "action": "report_transfer", "created_at": "2026-12-17T01:00:00+00:00"},
            # o-test: test user event -> excluded when hide_test=True
            {"id": "e8", "order_id": "o-test", "action": "report_transfer", "created_at": "2026-12-18T06:00:00+00:00"},
        ],
        "entitlements": [
            {"id": "ent-1", "user_id": "u-real-1", "course_id": "c-1", "source": "enrollment_order", "source_ref": "o-1"},
            {"id": "ent-2", "user_id": "u-real-2", "course_id": "c-1", "source": "enrollment_order", "source_ref": "o-2"},
            {"id": "ent-test", "user_id": "u-test", "course_id": "c-1", "source": "enrollment_order", "source_ref": "o-test"},
        ],
        "course_lessons": [
            {"id": "l-1", "course_id": "c-1", "is_published": True},
        ],
        "course_lesson_progress": [
            {"id": "p-1", "user_id": "u-real-1", "lesson_id": "l-1", "opened_at": "2026-12-17T00:00:00+00:00", "completed_at": None},
            # Empty progress row must NOT count as started.
            {"id": "p-2", "user_id": "u-real-2", "lesson_id": "l-1", "opened_at": None, "completed_at": None},
            {"id": "p-test", "user_id": "u-test", "lesson_id": "l-1", "opened_at": "2026-12-18T07:00:00+00:00", "completed_at": None},
        ],
    }


def _now_utc() -> datetime:
    return datetime(2026, 12, 21, 8, 0, 0, tzinfo=timezone.utc)


def test_window_summary_vn_bounds_funnel_wait_learning_and_hide_test():
    fake_db = _FakeDB(_base_tables())
    with patch.object(admin_commerce, "supabase_admin", fake_db), \
         patch("services.learner_attention.supabase_admin", fake_db):
        summary = admin_commerce._window_summary(_now_utc(), days=7, hide_test=True)

    assert summary["days"] == 7
    assert summary["start_day"] == "2026-12-15"
    assert summary["end_day"] == "2026-12-21"
    assert summary["channels"] is None
    # ADMIN-ORDERS-7DAY-COPY-1: plain wording, no internal ids, and never
    # "no data in the window" (channels are not counted at all yet).
    assert summary["channels_note"] == "thẻ này chưa tính nguồn khách."
    for internal in ("H10", "mục 280", "chưa có dữ liệu"):
        assert internal not in summary["channels_note"]

    # Block 1: by_course excludes o-before (23:30 VN Dec 14) and o-test.
    assert summary["by_course_error"] is False
    assert summary["by_course"] == [
        {"product_id": None, "product_title": "Course A", "count": 2},
        {"product_id": None, "product_title": "Course B", "count": 2},
        {"product_id": None, "product_title": "Course C", "count": 1},
    ]

    # Block 2: cohort funnel never exceeds 100%; prior confirms counted separately.
    assert summary["funnel_error"] is False
    f = summary["funnel"]
    assert f["created"] == 5
    assert f["reported"] == 3  # o-1, o-2 (late), o-3
    assert f["late_reported"] == 1  # o-2
    assert f["confirmed"] == 2  # o-1, o-2
    assert f["confirmed_after_expire"] == 1  # o-2 (reopened_at set)
    assert f["expired"] == 1  # o-4
    assert f["cancelled"] == 1  # o-5
    assert f["reported"] <= f["created"]
    assert f["confirmed"] <= f["created"]
    assert f["tuition_vnd_sum"] == 5000000
    assert f["received_vnd_sum"] == 2000000  # NEVER substitutes tuition_vnd for missing received_vnd!
    assert f["received_missing"] == 1  # o-2
    assert f["confirmed_from_prior"] == 2  # o-before + o-rereport-prior (excludes o-test)
    assert f["confirmed_from_prior_error"] is False

    # Block 3: first report_transfer event only; open > 12h included; pre-window first reports excluded.
    # Waits: o-1 = 26.0h (first event Dec 15 01:00 -> confirmed Dec 16 03:00),
    #        o-2 = 4.0h  (Dec 16 01:00 -> confirmed Dec 16 05:00),
    #        o-3 = 20.0h (Dec 20 12:00 -> open at now Dec 21 08:00).
    assert summary["wait_time_error"] is False
    assert summary["wait_time"] == {
        "count": 3,
        "open_count": 1,
        "median_hours": 20.0,
        "max_hours": 26.0,
        "over_12h": 2,
    }

    # Block 4: reuses item 304 join; u-real-1 started, u-real-2 empty progress row NOT started, u-test filtered out.
    assert summary["learning_start_error"] is False
    assert summary["learning_start"] == {
        "buyers": 2,
        "started": 1,
        "without_lessons": 0,
    }


def test_window_summary_isolates_block_failures():
    # entitlements fails -> learning_start_error=True while Blocks 1, 2, 3 still return numbers.
    fake_db = _FakeDB(_base_tables(), fail_tables={"entitlements": RuntimeError("db down")})
    with patch.object(admin_commerce, "supabase_admin", fake_db), \
         patch("services.learner_attention.supabase_admin", fake_db):
        summary = admin_commerce._window_summary(_now_utc(), days=7, hide_test=True)

    assert summary["learning_start_error"] is True
    assert summary["learning_start"] is None
    assert summary["by_course_error"] is False
    assert len(summary["by_course"]) == 3
    assert summary["funnel_error"] is False
    assert summary["funnel"]["created"] == 5
    assert summary["wait_time_error"] is False
    assert summary["wait_time"]["count"] == 3

    # enrollment_order_events fails -> wait_time_error=True while Blocks 1, 2, 4 still return numbers.
    fake_db_2 = _FakeDB(_base_tables(), fail_tables={"enrollment_order_events": RuntimeError("events down")})
    with patch.object(admin_commerce, "supabase_admin", fake_db_2), \
         patch("services.learner_attention.supabase_admin", fake_db_2):
        summary_2 = admin_commerce._window_summary(_now_utc(), days=7, hide_test=True)

    assert summary_2["wait_time_error"] is True
    assert summary_2["wait_time"] is None
    assert summary_2["by_course_error"] is False
    assert summary_2["funnel_error"] is False
    assert summary_2["learning_start_error"] is False
    assert summary_2["learning_start"] == {"buyers": 2, "started": 1, "without_lessons": 0}


def test_window_summary_excludes_zero_received_from_learning_start():
    tables = _base_tables()
    for row in tables["enrollment_orders"]:
        if row["id"] == "o-1":
            row["received_vnd"] = 0
    fake_db = _FakeDB(tables)
    with patch.object(admin_commerce, "supabase_admin", fake_db), \
         patch("services.learner_attention.supabase_admin", fake_db):
        summary = admin_commerce._window_summary(_now_utc(), days=7, hide_test=True)

    # o-1 (received_vnd == 0) excluded; only o-2 (received_vnd is None -> still paid) remains.
    assert summary["learning_start"] == {"buyers": 1, "started": 0, "without_lessons": 0}


def test_order_counts_includes_window_summary_with_days_param():
    fake_db = _FakeDB(_base_tables())
    with patch.object(admin_commerce, "supabase_admin", fake_db), \
         patch("services.learner_attention.supabase_admin", fake_db):
        counts = admin_commerce.order_counts(days=7, hide_test=False)

    assert "window_summary" in counts
    assert counts["window_summary"]["days"] == 7
    assert counts["window_summary"]["channels"] is None


def test_window_wait_time_includes_open_late_reported_expired_order():
    tables = _base_tables()
    # Expired order with a late transfer report inside the window, still unconfirmed 36h later.
    tables["enrollment_orders"].append({
        "id": "o-late-open",
        "user_id": "u-real-4",
        "product_title": "Course B",
        "status": "expired",
        "tuition_vnd": 1500000,
        "received_vnd": None,
        "created_at": "2026-12-18T00:00:00+00:00",
        "transfer_reported_at": None,
        "late_transfer_reported_at": "2026-12-19T20:00:00+00:00",
        "confirmed_at": None,
        "reopened_at": None,
        "expired_at": "2026-12-19T00:00:00+00:00",
        "cancelled_at": None,
    })
    tables["enrollment_order_events"].append({
        "id": "e-late-open",
        "order_id": "o-late-open",
        "action": "report_transfer",
        "created_at": "2026-12-19T20:00:00+00:00",
    })
    fake_db = _FakeDB(tables)
    with patch.object(admin_commerce, "supabase_admin", fake_db), \
         patch("services.learner_attention.supabase_admin", fake_db):
        summary = admin_commerce._window_summary(_now_utc(), days=7, hide_test=True)

    # Sorted waits: [4.0, 20.0, 26.0, 36.0] -> median 23.0, max 36.0, over_12h = 3, open_count = 2.
    assert summary["wait_time_error"] is False
    assert summary["wait_time"] == {
        "count": 4,
        "open_count": 2,
        "median_hours": 23.0,
        "max_hours": 36.0,
        "over_12h": 3,
    }


def test_window_by_course_groups_by_product_id_across_renames_and_duplicate_titles():
    cohort = [
        # (a) Same product_id created before and after a product title rename -> merged into 1 row, latest title.
        {"id": "o-ren-1", "product_id": "prod-renamed", "product_title": "Old Name", "created_at": "2026-12-16T01:00:00+00:00"},
        {"id": "o-ren-2", "product_id": "prod-renamed", "product_title": "New Name", "created_at": "2026-12-18T01:00:00+00:00"},
        # (b) Two distinct product_ids sharing identical product_title -> kept as 2 separate rows.
        {"id": "o-dup-1", "product_id": "prod-dup-1", "product_title": "Same Title", "created_at": "2026-12-17T01:00:00+00:00"},
        {"id": "o-dup-2", "product_id": "prod-dup-2", "product_title": "Same Title", "created_at": "2026-12-17T02:00:00+00:00"},
        # (c) Missing product_id falls back to product_title.
        {"id": "o-null-1", "product_id": None, "product_title": "Fallback Title", "created_at": "2026-12-17T03:00:00+00:00"},
    ]
    rows = admin_commerce._window_by_course(cohort)
    assert rows == [
        {"product_id": "prod-renamed", "product_title": "New Name", "count": 2},
        {"product_id": None, "product_title": "Fallback Title", "count": 1},
        {"product_id": "prod-dup-1", "product_title": "Same Title", "count": 1},
        {"product_id": "prod-dup-2", "product_title": "Same Title", "count": 1},
    ]


def test_window_summary_model_default_channels_note_is_plain():
    model = admin_commerce.AdminEnrollmentOrdersWindowSummary(days=7, start_day="2026-12-15", end_day="2026-12-21")
    assert model.channels is None
    assert model.channels_note == "thẻ này chưa tính nguồn khách."
