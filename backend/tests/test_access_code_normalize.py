"""ACCESS-CODE-NORMALIZE-1 (#219): shared normalization + lookup + revoke confirm_code."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from routers import admin as admin_module
from routers import auth as auth_module
from services.access_code_gen import access_code_candidates, normalize_access_code

_FIXTURE_PATH = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "tests"
    / "fixtures"
    / "access-code-normalize-cases.json"
)
_GENERIC = "Access code không hợp lệ hoặc không thể sử dụng. Kiểm tra lại mã hoặc liên hệ admin."
_USER_ID = "00000000-0000-4000-8000-000000000219"


def _load_cases() -> list[dict]:
    cases = json.loads(_FIXTURE_PATH.read_text(encoding="utf-8"))
    assert len(cases) >= 10
    return cases


@pytest.mark.parametrize("case", _load_cases(), ids=lambda c: c["name"])
def test_shared_normalize_and_candidates_cases(case: dict):
    assert normalize_access_code(case["input"]) == case["normalized"]
    assert access_code_candidates(case["input"]) == case["candidates"]


def test_normalize_non_string_returns_empty():
    assert normalize_access_code(None) == ""  # type: ignore[arg-type]
    assert access_code_candidates(None) == []  # type: ignore[arg-type]


class _FakeQuery:
    def __init__(self, db, table: str):
        self._db = db
        self._table = table
        self._filters: list = []
        self._limit: int | None = None
        self._op = "select"
        self._payload = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._db.in_lookups.append((self._table, col, list(vals)))
        self._filters.append(("in", col, list(vals)))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def execute(self):
        self._db.events.append(f"table:{self._table}:{self._op}")
        if self._table == "access_codes" and self._op == "select":
            rows = list(self._db.access_codes)
            for kind, col, val in self._filters:
                if kind == "eq":
                    rows = [r for r in rows if r.get(col) == val]
                elif kind == "in":
                    rows = [r for r in rows if r.get(col) in set(val)]
            if self._limit is not None:
                rows = rows[: self._limit]
            return SimpleNamespace(data=rows)
        if self._table == "user_code_assignments" and self._op == "select":
            return SimpleNamespace(data=[])
        if self._table == "students" and self._op == "select":
            self._db.student_lookups.append(list(self._filters))
            rows = list(self._db.students)
            for kind, col, val in self._filters:
                if kind == "eq":
                    rows = [r for r in rows if r.get(col) == val]
            return SimpleNamespace(data=rows)
        if self._table == "access_code_audit" and self._op == "insert":
            self._db.audits.append(self._payload)
            return SimpleNamespace(data=[self._payload])
        if self._table == "access_codes" and self._op == "update":
            for r in self._db.access_codes:
                r.update(self._payload)
            return SimpleNamespace(data=list(self._db.access_codes))
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, access_codes: list[dict], students: list[dict] | None = None):
        self.access_codes = access_codes
        self.students = list(students or [])
        self.events: list[str] = []
        self.in_lookups: list[tuple[str, str, list]] = []
        self.student_lookups: list[list] = []
        self.audits: list[dict] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


def _activate_client(db: _FakeDB, monkeypatch) -> tuple[TestClient, list[str]]:
    events = db.events
    monkeypatch.setattr(auth_module, "supabase_admin", db)
    monkeypatch.setattr(
        auth_module,
        "get_supabase_user",
        AsyncMock(return_value={"id": _USER_ID, "email": "qa@example.com", "user_metadata": {}}),
    )

    def _rl(uid: str):
        events.append(f"rate_limit:{uid}")

    monkeypatch.setattr(auth_module, "_rate_limit_activate", _rl)
    app = FastAPI()
    app.include_router(auth_module.router)
    return TestClient(app), events


def test_activate_prefers_exact_unhyphenated_row_over_hyphenated(monkeypatch):
    # Put hyphenated row FIRST in DB to prove exact-match preference doesn't depend on row order.
    # Mark exact unhyphenated row as used-by-self so we distinguish which row was chosen cleanly
    # without invoking the full claim RPC.
    db = _FakeDB([
        {"id": "c-hyph", "code": "ABCD-2345-EFGH", "is_used": False, "is_revoked": False, "used_by": None},
        {"id": "c-exact", "code": "ABCD2345EFGH", "is_used": True, "is_revoked": False, "used_by": _USER_ID},
    ])
    client, events = _activate_client(db, monkeypatch)

    resp = client.post(
        "/auth/activate",
        json={"access_code": "  abcd\u200b2345 efgh "},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == "Bạn đã kích hoạt mã này rồi."
    assert events[0] == f"rate_limit:{_USER_ID}"
    assert db.in_lookups == [("access_codes", "code", ["ABCD2345EFGH", "ABCD-2345-EFGH"])]


def test_activate_matches_hyphenated_code_from_unicode_dash_paste(monkeypatch):
    db = _FakeDB([
        {"id": "c-hyph", "code": "ABCD-2345-EFGH", "is_used": True, "is_revoked": False, "used_by": _USER_ID},
    ])
    client, events = _activate_client(db, monkeypatch)

    resp = client.post(
        "/auth/activate",
        json={"access_code": "\ufeffabcd\u20132345\u2010efgh"},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == "Bạn đã kích hoạt mã này rồi."
    assert events[0] == f"rate_limit:{_USER_ID}"
    assert db.in_lookups == [("access_codes", "code", ["ABCD-2345-EFGH"])]


def test_activate_matches_hyphenated_row_when_pasted_without_hyphens(monkeypatch):
    db = _FakeDB([
        {"id": "c-hyph", "code": "ABCD-2345-EFGH", "is_used": True, "is_revoked": False, "used_by": _USER_ID},
    ])
    client, events = _activate_client(db, monkeypatch)

    resp = client.post(
        "/auth/activate",
        json={"access_code": "abcd2345efgh"},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == "Bạn đã kích hoạt mã này rồi."
    assert events[0] == f"rate_limit:{_USER_ID}"
    assert db.in_lookups == [("access_codes", "code", ["ABCD2345EFGH", "ABCD-2345-EFGH"])]


@pytest.mark.parametrize("raw", ["", "   ", "\u200b\u200c\u200d\u2060\ufeff"])
def test_activate_empty_or_zero_width_still_consumes_rate_limit_and_returns_generic(raw: str, monkeypatch):
    db = _FakeDB([
        {"id": "c-hyph", "code": "ABCD-2345-EFGH", "is_used": False, "is_revoked": False, "used_by": None},
    ])
    client, events = _activate_client(db, monkeypatch)

    resp = client.post(
        "/auth/activate",
        json={"access_code": raw},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == _GENERIC
    assert events == [f"rate_limit:{_USER_ID}"]
    assert db.in_lookups == []


@pytest.mark.parametrize(
    "raw",
    [
        'X",ABCD-2345-EFGH,"Y',
        "ABCD-2345-EFGH,OTHER-CODE",
        "ABCD(2345)EFGH",
        "ABCD\\2345",
        "A" * 33,
    ],
)
def test_activate_rejects_postgrest_filter_injection_before_lookup(raw: str, monkeypatch):
    db = _FakeDB([
        {"id": "c-hyph", "code": "ABCD-2345-EFGH", "is_used": False, "is_revoked": False, "used_by": None},
    ])
    client, events = _activate_client(db, monkeypatch)

    resp = client.post(
        "/auth/activate",
        json={"access_code": raw},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == _GENERIC
    assert events == [f"rate_limit:{_USER_ID}"]
    assert db.in_lookups == []


def test_activate_post_lookup_filter_rejects_unmatched_db_row(monkeypatch):
    class _InjectedDB(_FakeDB):
        def table(self, name: str):
            q = super().table(name)
            if name == "access_codes":
                orig_execute = q.execute

                def _spoofed():
                    orig_execute()
                    return SimpleNamespace(data=[
                        {"id": "c-other", "code": "ZZZZ-9999-XXXX", "is_used": False, "is_revoked": False, "used_by": None}
                    ])

                q.execute = _spoofed
            return q

    db = _InjectedDB([])
    client, events = _activate_client(db, monkeypatch)
    resp = client.post(
        "/auth/activate",
        json={"access_code": "ABCD2345EFGH"},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"] == _GENERIC
    assert events[0] == f"rate_limit:{_USER_ID}"


def test_activate_rebinds_matched_hyphenated_code_for_archived_profile_check(monkeypatch):
    db = _FakeDB(
        access_codes=[
            {
                "id": "c-hyph",
                "code": "ABCD-2345-EFGH",
                "is_used": False,
                "is_revoked": False,
                "used_by": None,
                "expires_at": None,
                "cohort_id": None,
                "grants_role": None,
                "product_id": None,
            }
        ],
        students=[
            {
                "id": "stu-arch",
                "user_id": None,
                "student_code": "ABCD-2345-EFGH",
                "archived_at": "2026-10-01T00:00:00Z",
            }
        ],
    )
    client, events = _activate_client(db, monkeypatch)
    resp = client.post(
        "/auth/activate",
        json={"access_code": "abcd2345efgh"},
        headers={"Authorization": "Bearer fake"},
    )
    assert resp.status_code == 403
    assert events[0] == f"rate_limit:{_USER_ID}"
    assert [("eq", "student_code", "ABCD-2345-EFGH")] in db.student_lookups


def test_revoke_used_normalizes_confirm_code_and_rejects_mismatch():
    row = {
        "id": "code-1",
        "code": "ABCD-2345-EFGH",
        "is_revoked": False,
        "is_active": True,
        "used_by": None,
    }
    db = _FakeDB([dict(row)])
    with (
        patch.object(admin_module, "supabase_admin", db),
        patch.object(
            admin_module,
            "require_admin",
            new=AsyncMock(return_value={"id": "admin-1", "email": "admin@x.test", "role": "admin"}),
        ),
        patch("routers.admin.access_code_admin.supabase_admin", db),
        patch(
            "routers.admin.access_code_admin.require_admin",
            new=AsyncMock(return_value={"id": "admin-1", "email": "admin@x.test", "role": "admin"}),
        ),
    ):
        body_ok = admin_module.RevokeUsedCodeRequest(
            confirm_code="  abcd\u20132345 \u200b \u2010 efgh ",
            reason="Thu hồi mã thử nghiệm đã phát nhầm",
        )
        out = asyncio.run(admin_module.revoke_used_access_code("code-1", body_ok, authorization="Bearer a"))
        assert out["is_revoked"] is True

        db_bad = _FakeDB([dict(row)])
        with (
            patch("routers.admin.access_code_admin.supabase_admin", db_bad),
            patch(
                "routers.admin.access_code_admin.require_admin",
                new=AsyncMock(return_value={"id": "admin-1", "email": "admin@x.test", "role": "admin"}),
            ),
        ):
            body_bad = admin_module.RevokeUsedCodeRequest(
                confirm_code="  abcd-2345-efgj ",
                reason="Thu hồi mã thử nghiệm đã phát nhầm",
            )
            with pytest.raises(HTTPException) as exc:
                asyncio.run(admin_module.revoke_used_access_code("code-1", body_bad, authorization="Bearer a"))
            assert exc.value.status_code == 422
            assert exc.value.detail["code"] == "confirm_code_mismatch"
