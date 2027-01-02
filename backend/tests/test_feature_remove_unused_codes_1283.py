"""Mục 1283 · FEATURE-REMOVE-UNUSED-CODES-1 (D-1680).

Behavioral tests over real ``admin_commerce.update_product``:
- only unused code blocks with 409 ``feature_in_use`` mentioning code count
- used, revoked, inactive, and expired codes do not block
- adding a skill still succeeds even when unused codes exist
- read failure returns 503 and writes nothing
- uppercase path UUID still matches using DB-returned ``id``
- learner/order-only message remains unchanged when unused_codes == 0
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import admin_commerce as ac

PID_LOWER = "abcdef11-1111-4111-8111-1111111111cd"
PID_UPPER = PID_LOWER.upper()
NOW = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []
        self._range: tuple[int, int] | None = None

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

    def is_(self, col: str, val):
        self.filters.append(("is", col, None if val == "null" else val))
        return self

    def order(self, _col: str):
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        *,
        codes: list[dict] | None = None,
        fail_codes: bool = False,
    ):
        self.tables = {
            "course_products": [{
                "id": PID_LOWER,
                "course_id": "22222222-2222-2222-2222-222222222222",
                "slug": "cls-1283",
                "kind": "class",
                "title": "Lớp 1283",
                "short_title": None,
                "summary": None,
                "status": "open",
                "is_public": True,
                "tuition_vnd": None,
                "access_days": 90,
                "ai_credits": 10,
                "credit_valid_days": None,
                "features": ["reading", "writing"],
                "review_mode": "teacher_review",
                "presentation": {},
                "display_order": 0,
                "archived_at": None,
            }],
            "access_codes": list(codes or []),
        }
        self.fail_codes = fail_codes
        self.updates: list[dict] = []

    def table(self, name: str):
        return _Query(self, name)

    def _matches(self, row: dict, filters: list[tuple[str, str, object]]) -> bool:
        for op, col, val in filters:
            rv = row.get(col)
            if op == "eq":
                if col == "id" and "archived_at" in row and isinstance(rv, str) and isinstance(val, str):
                    if rv.lower() != val.lower():
                        return False
                elif rv != val:
                    return False
            elif op == "is" and rv is not val:
                return False
        return True

    def execute(self, q: _Query):
        if q.table == "access_codes" and self.fail_codes:
            raise RuntimeError("access_codes down")
        if q.op == "select":
            rows = [dict(r) for r in self.tables[q.table] if self._matches(r, q.filters)]
            if q._range is not None:
                start, end = q._range
                rows = rows[start : end + 1]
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


def _wire(monkeypatch, db: _FakeDB, *, open_orders: int = 0, active_learners: int = 0):
    monkeypatch.setattr(ac, "supabase_admin", db)
    monkeypatch.setattr(
        ac,
        "_product_views",
        lambda rows: [{**r, "open_orders": open_orders, "active_learners": active_learners} for r in rows],
    )


def _code(
    cid: str,
    *,
    is_used: bool = False,
    is_revoked: bool = False,
    is_active: bool = True,
    expires_at: str | None = None,
) -> dict:
    return {
        "id": cid,
        "product_id": PID_LOWER,
        "is_used": is_used,
        "is_revoked": is_revoked,
        "is_active": is_active,
        "expires_at": expires_at,
    }


def test_only_unused_codes_block_removal_with_409_and_code_count(monkeypatch):
    future = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
    db = _FakeDB(codes=[_code("c1"), _code("c2", expires_at=future)])
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"features": ["reading"]})
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "feature_in_use"
    assert "0 học viên, 0 đơn đang mở và 2 mã kích hoạt chưa dùng" in exc.value.detail["message"]
    assert db.updates == []


def test_uppercase_path_id_still_blocks_using_db_id(monkeypatch):
    db = _FakeDB(codes=[_code("c1")])
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_UPPER, {"features": ["reading"]})
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "feature_in_use"
    assert "1 mã kích hoạt chưa dùng" in exc.value.detail["message"]
    assert db.updates == []


@pytest.mark.parametrize("code_row", [
    _code("c-used", is_used=True),
    _code("c-revoked", is_revoked=True),
    _code("c-inactive", is_active=False),
    _code("c-expired", expires_at=(NOW - timedelta(days=1)).isoformat()),
])
def test_used_revoked_inactive_or_expired_code_does_not_block(monkeypatch, code_row):
    db = _FakeDB(codes=[code_row])
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"features": ["reading"]})
    assert out["features"] == ["reading"]
    assert db.updates == [{"features": ["reading"]}]


def test_no_codes_allows_feature_removal(monkeypatch):
    db = _FakeDB(codes=[])
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"features": ["reading"]})
    assert out["features"] == ["reading"]
    assert db.updates == [{"features": ["reading"]}]


def test_adding_skill_still_allowed_with_unused_codes(monkeypatch):
    db = _FakeDB(codes=[_code("c1")])
    _wire(monkeypatch, db)

    out = ac.update_product(PID_LOWER, {"features": ["reading", "writing", "speaking"]})
    assert out["features"] == ["reading", "writing", "speaking"]
    assert db.updates == [{"features": ["reading", "writing", "speaking"]}]


def test_read_failure_returns_503_and_does_not_write(monkeypatch):
    db = _FakeDB(fail_codes=True)
    _wire(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"features": ["reading"]})
    assert exc.value.status_code == 503
    assert db.updates == []


def test_existing_learner_and_order_message_unchanged_without_codes(monkeypatch):
    db = _FakeDB(codes=[])
    _wire(monkeypatch, db, active_learners=2, open_orders=1)

    with pytest.raises(HTTPException) as exc:
        ac.update_product(PID_LOWER, {"features": ["reading"]})
    assert exc.value.status_code == 409
    assert exc.value.detail["message"] == (
        "Khoá đang có 2 học viên và 1 đơn đang mở: chưa bỏ được kỹ năng, "
        "vì người đã mua hoặc đã đặt sẽ mất kỹ năng đó. Thêm kỹ năng thì được."
    )
    assert db.updates == []
