"""Mục 1276 PR 1 (D-1672, PRODUCT-EDIT-LIVE-MAP-1): lock course product slug.

TESTPOLICY-0057 compliant: behavioral tests over real update_product().
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from postgrest.exceptions import APIError

from routers import admin_commerce as ac

PID_LOWER = "abcdef11-1111-4111-8111-1111111111ab"
PID_UPPER = PID_LOWER.upper()
SLUG_MSG = (
    "Khoá đã có đơn, mã, người học hoặc thư đã gửi nên không đổi được đường dẫn. "
    "Link trong thư đã gửi sẽ hỏng."
)


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []
        self.limit_n: int | None = None

    def select(self, _cols: str = "*"):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, tuple(vals)))
        return self

    def is_(self, col: str, val):
        self.filters.append(("is", col, None if val == "null" else val))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        return self.db.execute(self)


class _NotProxy:
    def __init__(self, q: _Query):
        self.q = q

    def is_(self, col: str, val):
        self.q.filters.append(("is_not", col, None if val == "null" else val))
        return self.q


class _FakeDB:
    def __init__(
        self,
        *,
        archived: bool = False,
        orders: list[dict] | None = None,
        entitlements: list[dict] | None = None,
        codes: list[dict] | None = None,
        alerts: list[dict] | None = None,
        fail_table: str | None = None,
        missing_table: str | None = None,
    ):
        self.tables = {
            "course_products": [{
                "id": PID_LOWER,
                "course_id": "22222222-2222-2222-2222-222222222222",
                "slug": "ielts-old",
                "kind": "full",
                "title": "IELTS Old",
                "short_title": None,
                "summary": None,
                "status": "open",
                "is_public": True,
                "tuition_vnd": 1000000,
                "access_days": 90,
                "ai_credits": 10,
                "credit_valid_days": None,
                "features": ["reading"],
                "review_mode": "ai",
                "presentation": {},
                "sort_order": 0,
                "archived_at": "2026-12-01T00:00:00+00:00" if archived else None,
            }],
            "enrollment_orders": list(orders or []),
            "entitlements": list(entitlements or []),
            "access_codes": list(codes or []),
            "course_open_alerts": list(alerts or []),
        }
        self.fail_table = fail_table
        self.missing_table = missing_table
        self.updates: list[dict] = []
        self.limits_seen: list[tuple[str, int | None]] = []

    def table(self, name: str):
        return _Query(self, name)

    def _matches(self, row: dict, filters: list[tuple[str, str, object]]) -> bool:
        for op, col, val in filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "is" and row.get(col) is not val:
                return False
            if op == "is_not" and row.get(col) is val:
                return False
        return True

    def execute(self, q: _Query):
        if q.table == self.fail_table:
            raise RuntimeError(f"{q.table} down")
        if q.table == self.missing_table:
            raise APIError({"message": f"Could not find the table 'public.{q.table}'", "code": "PGRST205"})
        if q.op == "select":
            if q.table != "course_products":
                self.limits_seen.append((q.table, q.limit_n))
            rows = [dict(r) for r in self.tables[q.table] if self._matches(r, q.filters)]
            if q.limit_n is not None:
                rows = rows[: q.limit_n]
            return SimpleNamespace(data=rows)
        if q.op == "update":
            matched = []
            for r in self.tables[q.table]:
                if self._matches(r, q.filters):
                    r.update(q.payload)
                    self.updates.append(dict(q.payload))
                    matched.append(dict(r))
            return SimpleNamespace(data=matched)
        raise AssertionError(f"Unexpected op: {q.table} {q.op}")


def _wire(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(ac, "supabase_admin", db)
    monkeypatch.setattr(
        ac,
        "_product_views",
        lambda rows: [{**r, "open_orders": 0, "active_learners": 0} for r in rows],
    )


def test_slug_can_change_when_unused(monkeypatch):
    db = _FakeDB()
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert out["slug"] == "ielts-new"
    assert db.updates == [{"slug": "ielts-new"}]
    assert all(lim == 1 for _, lim in db.limits_seen)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"orders": [{"id": "o1", "product_id": PID_LOWER, "status": "cancelled"}]},
        {"orders": [{"id": "o2", "product_id": PID_LOWER, "status": "expired"}]},
        {"entitlements": [{"id": "e1", "product_id": PID_LOWER}]},
        {"codes": [{"id": "c1", "product_id": PID_LOWER}]},
        {"alerts": [{"id": "a1", "product_id": PID_LOWER, "notified_at": "2026-12-01T00:00:00+00:00"}]},
    ],
)
def test_slug_change_refused_with_409_product_locked(monkeypatch, kwargs):
    db = _FakeDB(**kwargs)
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert exc.value.status_code == 409
    assert exc.value.detail == {"error_code": "product_locked", "message": SLUG_MSG}
    assert db.updates == []


def test_unsent_open_alert_does_not_lock_slug(monkeypatch):
    db = _FakeDB(alerts=[{"id": "a1", "product_id": PID_LOWER, "notified_at": None}])
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert out["slug"] == "ielts-new"


def test_same_slug_with_price_edit_allowed(monkeypatch):
    db = _FakeDB(orders=[{"id": "o1", "product_id": PID_LOWER, "status": "cancelled"}])
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"slug": "ielts-old", "tuition_vnd": 1500000})
    assert out["tuition_vnd"] == 1500000
    assert db.limits_seen == []


def test_archived_product_returns_product_archived_before_lock(monkeypatch):
    db = _FakeDB(archived=True, orders=[{"id": "o1", "product_id": PID_LOWER, "status": "cancelled"}])
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "product_archived"
    assert db.updates == []


def test_uppercase_path_id_still_locks_using_db_id(monkeypatch):
    db = _FakeDB(orders=[{"id": "o1", "product_id": PID_LOWER, "status": "cancelled"}])
    _wire(monkeypatch, db)
    # Match case-insensitively on course_products lookup just like Postgres UUID columns.
    orig_matches = db._matches
    db._matches = lambda row, filters: (
        orig_matches(row, [(op, col, val.lower() if col == "id" and isinstance(val, str) else val) for op, col, val in filters])
        if "archived_at" in row
        else orig_matches(row, filters)
    )

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_UPPER, {"slug": "ielts-new"})
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "product_locked"
    assert db.updates == []


@pytest.mark.parametrize("table", ["enrollment_orders", "entitlements", "access_codes", "course_open_alerts"])
def test_read_failure_returns_503_and_does_not_write(monkeypatch, table):
    db = _FakeDB(fail_table=table)
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert exc.value.status_code == 503
    assert db.updates == []


def test_slug_can_change_without_the_optional_alert_table(monkeypatch):
    """Migration 394 is applied on its own: where it is not, no alert was ever sent."""
    db = _FakeDB(missing_table="course_open_alerts")
    _wire(monkeypatch, db)

    assert ac.update_product(PID_LOWER, {"slug": "ielts-new"})["slug"] == "ielts-new"
    assert db.updates == [{"slug": "ielts-new"}]


@pytest.mark.parametrize("table", ["enrollment_orders", "entitlements", "access_codes"])
def test_missing_core_table_still_refuses_the_change(monkeypatch, table):
    db = _FakeDB(missing_table=table)
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"slug": "ielts-new"})
    assert exc.value.status_code == 503
    assert db.updates == []
