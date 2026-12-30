"""Behavioral RED-first tests for Mục 839 (D-1065) · Nhánh 3:
  1. ``describe_code_grant`` computes calendar dates in Vietnam time (UTC+7).
  2. ``extract_order_code`` supports loose separators (space/dot/underscore)
     after ``AVER`` strictly as a fallback hint when no tight/hyphenated match
     exists, never guessing between two distinct codes in the same tier.
  3. ``_homework_punctuality`` selects ``publish_at`` and excludes assignments
     whose ``publish_at`` is still in the future from both ``assigned`` and
     ``missing``.
"""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from services import cohort_progress_aggregator as agg
from services import enrollment_orders as eo
from services import entitlements as ent


class _FakeQuery:
    def __init__(self, rows, select_log=None, table=None):
        self._rows = list(rows)
        self._select_log = select_log
        self._table = table
        self._filters = []
        self._in_filters = []
        self._limit = None

    def select(self, cols, *args, **kwargs):
        if self._select_log is not None:
            self._select_log.append((self._table, cols))
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._in_filters.append((col, set(vals)))
        return self

    def order(self, *args, **kwargs):
        return self

    def range(self, start, end):
        self._rows = self._rows[start : end + 1]
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        out = [
            r
            for r in self._rows
            if all(r.get(c) == v for c, v in self._filters)
            and all(r.get(c) in vs for c, vs in self._in_filters)
        ]
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out, count=len(out))


class _FakeDB:
    def __init__(self, **tables):
        self._tables = tables
        self.selects = []

    def table(self, name):
        return _FakeQuery(self._tables.get(name, []), select_log=self.selects, table=name)


# ── 1. describe_code_grant: Vietnam time (UTC+7) ─────────────────────────────

def test_describe_code_grant_uses_vietnam_date_at_0630_vn(monkeypatch):
    # 2026-12-23T23:30:00+00:00 == 2026-12-24 06:30:00+07:00 (Vietnam morning)
    vn_morning_utc = datetime(2026, 12, 23, 23, 30, 0, tzinfo=timezone.utc)

    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return vn_morning_utc.astimezone(tz) if tz else vn_morning_utc

    db = _FakeDB(
        course_products=[
            {
                "id": "prod-1",
                "course_id": "course-1",
                "kind": "class",
                "title": "Khoa A",
                "short_title": "A",
                "access_days": 365,
            }
        ],
    )
    monkeypatch.setattr(ent, "supabase_admin", db)
    monkeypatch.setattr(ent, "datetime", _FrozenDateTime)
    monkeypatch.setattr(ent, "has_course_entitlement", lambda *_a, **_k: False)

    out = ent.describe_code_grant(
        {
            "id": "code-1",
            "product_id": "prod-1",
            "grant_days": 30,
            "grant_credits": 5,
            "expires_at": "2026-12-23T23:30:00+00:00",
        },
        "user-1",
    )
    assert out["code_expires_on"] == "2026-12-24"
    # 2026-12-24 + 30 days = 2027-01-23
    assert out["expires_on"] == "2027-01-23"


# ── 2. extract_order_code: tight/hyphenated before loose separators ──────────

@pytest.mark.parametrize(
    "memo,expected",
    [
        ("CK AVER 7K2QXM hoc phi", "AVER-7K2QXM"),
        ("CK AVER.7K2QXM hoc phi", "AVER-7K2QXM"),
        ("CK AVER_7K2QXM hoc phi", "AVER-7K2QXM"),
        ("aver   7k2qxm", "AVER-7K2QXM"),
        # Tight/hyphenated MUST win and ignore loose words like "AVER THANKS"
        ("HOC PHI AVER THANKS AVER-7K2QXM", "AVER-7K2QXM"),
        ("AVER7K2QXM AVER 9ABCDE", "AVER-7K2QXM"),
        ("AVER-7K2QXM AVER THANKS", "AVER-7K2QXM"),
        # Same code repeated across tiers
        ("AVER 7K2QXM AVER-7K2QXM", "AVER-7K2QXM"),
        # Two distinct loose codes -> never guess
        ("AVER 7K2QXM AVER 9ABCDE", None),
        # Two distinct tight codes -> never guess
        ("AVER-7K2QXM AVER-9ABCDE", None),
        # Existing boundary regressions
        ("TRAN AVERYNGUYEN", None),
        ("AVER7K2QXMCHUYEN", None),
        ("XAVER-7K2QXM", None),
        ("XAVER 7K2QXM", None),
    ],
)
def test_extract_order_code_two_tier_precedence(memo, expected):
    assert eo.extract_order_code(memo) == expected


def test_extract_order_code_loose_thanks_is_only_hint_when_in_alphabet():
    thanks_expected = "AVER-THANKS" if all(ch in eo.ALPHABET for ch in "THANKS") else None
    assert eo.extract_order_code("HOC PHI AVER THANKS") == thanks_expected


# ── 3. _homework_punctuality: ignore assignments before publish_at ───────────

def test_homework_punctuality_excludes_future_publish_at(monkeypatch):
    now = "2026-12-24T10:00:00+00:00"
    db = _FakeDB(
        class_assignments=[
            # Already open and past due -> assigned + missing
            {
                "id": "a-open",
                "cohort_id": "c-1",
                "status": "published",
                "skill": "reading",
                "publish_at": "2026-12-20T00:00:00+00:00",
                "due_at": "2026-12-22T00:00:00+00:00",
                "content_config": {},
            },
            # Opening exactly at now -> counts ("tới giờ mở mới tính")
            {
                "id": "a-exact",
                "cohort_id": "c-1",
                "status": "published",
                "skill": "reading",
                "publish_at": now,
                "due_at": "2026-12-26T00:00:00+00:00",
                "content_config": {},
            },
            # Not open yet (future publish_at) -> MUST NOT count as assigned or missing
            {
                "id": "a-future",
                "cohort_id": "c-1",
                "status": "published",
                "skill": "reading",
                "publish_at": "2026-12-25T00:00:00+00:00",
                "due_at": "2026-12-23T00:00:00+00:00",
                "content_config": {},
            },
        ],
        class_assignment_items=[
            {"id": "i1", "assignment_id": "a-open", "student_id": "s-1", "submitted_at": None},
            {"id": "i2", "assignment_id": "a-exact", "student_id": "s-1", "submitted_at": None},
            {"id": "i3", "assignment_id": "a-future", "student_id": "s-1", "submitted_at": None},
        ],
    )
    monkeypatch.setattr(agg, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
    monkeypatch.setattr(agg, "reconcile_test_attempts", lambda *_a, **_k: None)
    monkeypatch.setattr("services.quiz_service.reconcile_course_items", lambda *_a, **_k: None)

    out = agg._homework_punctuality(db, "c-1", ["s-1"], now=now)
    assert out["s-1"]["assigned"] == 2
    assert out["s-1"]["missing"] == 1
    assert out["s-1"]["submitted"] == 0
    assert any(tbl == "class_assignments" and "publish_at" in cols for tbl, cols in db.selects)


def test_homework_punctuality_all_future_returns_zeros(monkeypatch):
    now = "2026-12-24T10:00:00+00:00"
    db = _FakeDB(
        class_assignments=[
            {
                "id": "a-future",
                "cohort_id": "c-1",
                "status": "published",
                "skill": "reading",
                "publish_at": "2026-12-25T00:00:00+00:00",
                "due_at": "2026-12-23T00:00:00+00:00",
                "content_config": {},
            },
        ],
        class_assignment_items=[
            {"id": "i1", "assignment_id": "a-future", "student_id": "s-1", "submitted_at": None},
        ],
    )
    monkeypatch.setattr(agg, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
    monkeypatch.setattr(agg, "reconcile_test_attempts", lambda *_a, **_k: None)
    monkeypatch.setattr("services.quiz_service.reconcile_course_items", lambda *_a, **_k: None)

    out = agg._homework_punctuality(db, "c-1", ["s-1"], now=now)
    assert out["s-1"] == {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None}
