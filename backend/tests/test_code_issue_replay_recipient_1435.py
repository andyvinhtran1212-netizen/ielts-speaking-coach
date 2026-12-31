"""Mục 1435 · D-1915 — CODE-ISSUE-USED-BY-1.

Covers ``_issue_code_and_assign`` recipient check on lost-reply re-reads for
both ``refill_code`` and ``generate_and_assign_code`` (fake store, no Postgres,
no AI calls):
  - re-read returns another recipient's code -> HTTP 409, zero writes to
    ``user_code_assignments`` or ``users``, and the other recipient's code
    stays untouched;
  - re-read returns the requested recipient -> assigned exactly once;
  - returned row omits ``used_by`` -> previous behavior preserved.
"""
from __future__ import annotations

import asyncio
import sys
import uuid
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers.admin import access_code_admin as aca


_ADMIN_ID = "00000000-0000-4000-8000-00000000a001"
_USER_A = "00000000-0000-4000-8000-00000000b001"
_USER_B = "00000000-0000-4000-8000-00000000b002"
_SRC_CODE_ID = "00000000-0000-4000-8000-00000000c001"
_REQ_ID = uuid.UUID("00000000-0000-4000-8000-00000000d001")
_WRITE_OPS = {"insert", "update", "upsert", "delete"}


class _FakeDB:
    """Minimal PostgREST stub recording every operation by table and op."""

    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "access_codes": [
                {
                    "id": _SRC_CODE_ID,
                    "code": "SRC-1435",
                    "code_type": "mass",
                    "cohort_id": None,
                    "permissions": ["all"],
                    "session_limit": None,
                    "expires_at": None,
                    "is_active": True,
                    "is_revoked": False,
                    "is_used": True,
                    "used_by": _USER_A,
                    "product_id": None,
                }
            ],
            "user_code_assignments": [],
            "users": [
                {"id": _USER_A, "is_active": False, "access_code_used": None},
                {"id": _USER_B, "is_active": True, "access_code_used": "OTHER-1435"},
            ],
            "access_code_audit": [],
        }
        self.ops: list[tuple[str, str, object]] = []

    def table(self, name: str):
        return _Query(self, name)

    def writes_to(self, table: str) -> list[tuple[str, str, object]]:
        return [op for op in self.ops if op[0] == table and op[1] in _WRITE_OPS]


class _Query:
    def __init__(self, db: _FakeDB, name: str):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload, *_a, **_k):
        self.op = "insert"
        self.payload = deepcopy(payload)
        return self

    def update(self, payload, *_a, **_k):
        self.op = "update"
        self.payload = deepcopy(payload)
        return self

    def upsert(self, payload, *_a, **_k):
        self.op = "upsert"
        self.payload = deepcopy(payload)
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def limit(self, _n: int):
        return self

    def _matches(self, row: dict) -> bool:
        return all(row.get(c) == v for c, v in self.filters)

    def execute(self):
        rows = self.db.tables.setdefault(self.name, [])
        self.db.ops.append((self.name, self.op, deepcopy(self.payload)))
        if self.op == "select":
            return SimpleNamespace(data=[deepcopy(r) for r in rows if self._matches(r)])
        if self.op == "insert":
            item = deepcopy(self.payload)
            item.setdefault("id", str(uuid.uuid4()))
            rows.append(item)
            return SimpleNamespace(data=[deepcopy(item)])
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    updated.append(deepcopy(r))
            return SimpleNamespace(data=updated)
        if self.op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            self.db.tables[self.name] = kept
            return SimpleNamespace(data=[])
        return SimpleNamespace(data=[])


def _setup(monkeypatch, returned_row: dict):
    from routers import admin as admin_module

    db = _FakeDB()
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(admin_module, "supabase_admin", db)

    async def _fake_admin(_auth):
        return {"id": _ADMIN_ID}

    monkeypatch.setattr(aca, "require_admin", _fake_admin)

    def _fake_insert(_table_fn, row: dict):
        return SimpleNamespace(data=[deepcopy(returned_row)]), returned_row.get("code", "NEW-1435")

    monkeypatch.setattr(aca, "insert_one_with_unique_code", _fake_insert)
    return db


def _call_route(route: str):
    if route == "refill":
        return asyncio.run(
            aca.refill_code(
                _SRC_CODE_ID,
                aca.RefillRequest(to_user_id=_USER_A, reason="test", client_request_id=_REQ_ID),
                authorization="Bearer fake",
            )
        )
    return asyncio.run(
        aca.generate_and_assign_code(
            aca.GenerateAndAssignRequest(
                user_id=_USER_A,
                permissions=["all"],
                code_type="mass",
                client_request_id=_REQ_ID,
            ),
            authorization="Bearer fake",
        )
    )


def _derived_id(route: str) -> str:
    if route == "refill":
        return aca._derive_issuance_id(_ADMIN_ID, "refill", _REQ_ID, source_code_id=_SRC_CODE_ID)
    return aca._derive_issuance_id(_ADMIN_ID, "generate_and_assign", _REQ_ID)


@pytest.mark.parametrize("route", ["refill", "generate_and_assign"])
def test_lost_reply_other_recipient_raises_409_without_writes(monkeypatch, route):
    cid = _derived_id(route)
    other_code = {
        "id": cid,
        "code": "OTHER-1435",
        "used_by": _USER_B,
        "is_active": True,
        "is_revoked": False,
        "is_used": True,
        "code_type": "mass",
        "permissions": ["all"],
        "cohort_id": None,
    }
    db = _setup(monkeypatch, other_code)
    db.tables["access_codes"].append(deepcopy(other_code))
    # Simulate first lookup returning None (race), then _insert returning user B's row after lost reply.
    monkeypatch.setattr(aca, "_find_code_by_id", lambda code_id: (
        deepcopy(db.tables["access_codes"][0]) if code_id == _SRC_CODE_ID else None
    ))

    with pytest.raises(HTTPException) as exc_info:
        _call_route(route)

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["error_code"] == "client_request_id_conflict"
    assert exc_info.value.detail["code"] == "OTHER-1435"
    assert db.writes_to("user_code_assignments") == []
    assert db.writes_to("users") == []
    other_row = next(r for r in db.tables["access_codes"] if r["id"] == cid)
    assert other_row["used_by"] == _USER_B
    assert other_row["is_active"] is True
    assert other_row["is_revoked"] is False


@pytest.mark.parametrize("route", ["refill", "generate_and_assign"])
def test_lost_reply_same_recipient_assigns_once(monkeypatch, route):
    cid = _derived_id(route)
    same_code = {
        "id": cid,
        "code": "MINE-1435",
        "used_by": _USER_A,
        "is_active": True,
        "is_revoked": False,
        "is_used": True,
        "code_type": "mass",
        "permissions": ["all"],
        "cohort_id": None,
    }
    db = _setup(monkeypatch, same_code)

    result = _call_route(route)

    assert result["new_code" if route == "refill" else "code"] == "MINE-1435"
    assign_inserts = [
        op for op in db.writes_to("user_code_assignments") if op[1] == "insert"
    ]
    assert len(assign_inserts) == 1
    assert assign_inserts[0][2]["user_id"] == _USER_A
    assert assign_inserts[0][2]["code_id"] == cid


@pytest.mark.parametrize("route", ["refill", "generate_and_assign"])
def test_returned_row_without_used_by_keeps_previous_behavior(monkeypatch, route):
    cid = _derived_id(route)
    no_used_by = {
        "id": cid,
        "code": "NOUSER-1435",
        "is_active": True,
        "is_revoked": False,
        "is_used": True,
        "code_type": "mass",
        "permissions": ["all"],
        "cohort_id": None,
    }
    db = _setup(monkeypatch, no_used_by)

    result = _call_route(route)

    assert result["new_code" if route == "refill" else "code"] == "NOUSER-1435"
    assign_inserts = [
        op for op in db.writes_to("user_code_assignments") if op[1] == "insert"
    ]
    assert len(assign_inserts) == 1
    assert assign_inserts[0][2]["user_id"] == _USER_A
