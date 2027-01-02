"""Behavioral tests for 1419 ACTIVATE-PREVIEW-1 (POST /auth/activate/preview).

Covers:
  - Read-only preview never modifies is_used / used_by / used_at, and a
    subsequent POST /auth/activate succeeds.
  - Shared rejection table: every rejection case reaches the same verdict on
    both /auth/activate/preview and /auth/activate, in the exact same order.
  - All five `code_unusable` cases (invalid/missing, used by someone else,
    revoked, expired, archived cohort) return the exact same HTTP 400 body and
    Vietnamese message.
  - The three non-collapsed 403 cases (archived profile, suspended account,
    instructor email mismatch / cross-instructor student) preserve the exact
    /auth/activate status and message.
  - Rejection audits fire ONLY at the two existing sites (instructor email
    mismatch, archived cohort), tagged with `preview: true`; logs never leak
    the raw access code.
  - Preview and activate share the exact same `_rate_limit_activate` budget
    (429 over limit, 503 on counter error).
  - Product code, legacy class code (populates `cohort_label` with null
    `kind`/`days`/`ai_credits`), credits code, no-expiry code, and two VN
    calendar-day checks at 01:30 Asia/Ho_Chi_Minh (18:30 UTC previous day).
"""

from __future__ import annotations

import copy
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import auth as auth_router
from services import activation_gate, entitlements, trial_evidence


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self._db = db
        self._table = table
        self._op = "select"
        self._payload: Any = None
        self._filters: List = []
        self._limit: Optional[int] = None

    def select(self, _cols: str = "*"):
        self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = payload
        return self

    def upsert(self, payload: dict, on_conflict: str = ""):
        self._op = "upsert"
        self._payload = payload
        return self

    def eq(self, col: str, val: Any):
        self._filters.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def in_(self, col: str, vals: List[Any]):
        allowed = set(vals)
        self._filters.append(lambda r, c=col, a=allowed: r.get(c) in a)
        return self

    def is_(self, col: str, val: str):
        if val == "null":
            self._filters.append(lambda r, c=col: r.get(c) is None)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def order(self, _col: str, desc: bool = False):
        return self

    def execute(self):
        return self._db._exec(self)


class _FakeDB:
    def __init__(self, tables: Dict[str, List[Dict[str, Any]]]) -> None:
        self.tables: Dict[str, List[Dict[str, Any]]] = copy.deepcopy(tables)
        self.attempts: List[str] = []
        self.max_attempts = 5
        self.rate_limit_error: Optional[Exception] = None
        self.rpc_calls: List[tuple[str, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, fn: str, params: dict):
        self.rpc_calls.append((fn, copy.deepcopy(params)))

        class _RpcCall:
            def __init__(self, db: _FakeDB) -> None:
                self._db = db

            def execute(self):
                if fn == "fn_activate_attempt_check":
                    if self._db.rate_limit_error is not None:
                        raise self._db.rate_limit_error
                    uid = params["p_user_id"]
                    count = sum(1 for u in self._db.attempts if u == uid)
                    if count >= self._db.max_attempts:
                        return SimpleNamespace(data={"allowed": False, "retry_after_s": 120})
                    self._db.attempts.append(uid)
                    return SimpleNamespace(data={"allowed": True, "retry_after_s": 0})
                if fn == "fn_activation_serialize":
                    code_id = params["p_code_id"]
                    uid = params["p_user_id"]
                    for row in self._db.tables["access_codes"]:
                        if row["id"] == code_id:
                            row["is_used"] = True
                            row["used_by"] = uid
                            row["used_at"] = "2026-12-30T18:30:00+00:00"
                    return SimpleNamespace(data={
                        "status": "ok",
                        "role": "user",
                        "student_id": None,
                        "promote_role": None,
                        "cohort_id": None,
                    })
                raise AssertionError(f"unexpected rpc {fn}")

        return _RpcCall(self)

    def _exec(self, q: _FakeQuery):
        rows = self.tables.setdefault(q._table, [])
        if q._op == "insert":
            rows.append(copy.deepcopy(q._payload))
            return SimpleNamespace(data=[copy.deepcopy(q._payload)])
        if q._op == "upsert":
            rows.append(copy.deepcopy(q._payload))
            return SimpleNamespace(data=[copy.deepcopy(q._payload)])
        matched = [r for r in rows if all(f(r) for f in q._filters)]
        if q._limit is not None:
            matched = matched[:q._limit]
        if q._op == "update":
            for r in matched:
                r.update(copy.deepcopy(q._payload))
        return SimpleNamespace(data=[copy.deepcopy(r) for r in matched])


def _make_client(monkeypatch: pytest.MonkeyPatch, db: _FakeDB, user: Dict[str, Any]):
    monkeypatch.setattr(auth_router, "supabase_admin", db)
    monkeypatch.setattr(auth_router, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(entitlements, "supabase_admin", db)

    async def _fake_user(_auth=None):
        return user

    monkeypatch.setattr(auth_router, "get_supabase_user", _fake_user)
    app = FastAPI()
    app.include_router(auth_router.router)
    return TestClient(app)


def _base_db() -> _FakeDB:
    future = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
    past = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
    return _FakeDB({
        "users": [
            {"id": "u-me", "email": "me@example.com", "role": "user", "is_active": False, "suspended_at": None},
            {"id": "u-inst-1", "email": "inst1@example.com", "role": "instructor", "is_active": True, "suspended_at": None},
            {"id": "u-inst-2", "email": "inst2@example.com", "role": "instructor", "is_active": True, "suspended_at": None},
        ],
        "cohorts": [
            {"id": "c-live", "name": "IELTS K12", "is_active": True, "archived_at": None},
            {"id": "c-arch", "name": "Lớp Đã Đóng", "is_active": False, "archived_at": past},
        ],
        "course_products": [
            {"id": "p-1", "course_id": "crs-1", "kind": "class", "title": "Course 1 Full",
             "short_title": "Course 1", "access_days": 90},
            {"id": "p-no-exp", "course_id": "crs-2", "kind": "repractice", "title": "Repractice",
             "short_title": None, "access_days": None},
        ],
        "entitlements": [],
        "students": [],
        "access_code_audit": [],
        "access_codes": [
            {"id": "ac-valid-prod", "code": "PROD-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": future, "product_id": "p-1", "cohort_id": "c-live",
             "grant_days": None, "grant_credits": 12, "grants_role": None, "intended_email": None, "issued_by": None},
            {"id": "ac-valid-legacy", "code": "LEGC-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": "c-live",
             "grant_days": None, "grant_credits": None, "grants_role": None, "intended_email": None, "issued_by": None},
            {"id": "ac-no-exp", "code": "NOEX-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": None, "product_id": "p-no-exp", "cohort_id": None,
             "grant_days": None, "grant_credits": 0, "grants_role": None, "intended_email": None, "issued_by": None},
            {"id": "ac-used-me", "code": "MINE-0001", "is_used": True, "used_by": "u-me", "used_at": past,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": None},
            {"id": "ac-used-other", "code": "OTHR-0001", "is_used": True, "used_by": "u-other", "used_at": past,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": None},
            {"id": "ac-revoked", "code": "REVK-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": True, "expires_at": future, "product_id": None, "cohort_id": None},
            {"id": "ac-expired", "code": "EXPD-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": past, "product_id": None, "cohort_id": None},
            {"id": "ac-cohort-arch", "code": "ARCH-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": "c-arch"},
            {"id": "ac-inst-code", "code": "INST-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": None,
             "grants_role": "instructor", "intended_email": "boss@example.com", "issued_by": None},
            {"id": "ac-other-gv", "code": "OGVX-0001", "is_used": False, "used_by": None, "used_at": None,
             "is_revoked": False, "expires_at": future, "product_id": None, "cohort_id": None,
             "grants_role": None, "intended_email": None, "issued_by": "u-inst-2"},
        ],
    })


def test_exempt_route_and_trial_evidence_registered():
    assert ("POST", "/auth/activate/preview") in activation_gate.ACTIVATION_EXEMPT_ROUTES
    assert ("POST", "/auth/activate/preview") in trial_evidence.REVIEWED_EXEMPT_ROUTES
    assert trial_evidence.EXEMPT_ROUTE_WRITES[("POST", "/auth/activate/preview")] == frozenset({
        "activation_attempts", "access_code_audit",
    })


def test_preview_does_not_consume_code_and_confirm_succeeds(monkeypatch):
    db = _base_db()
    user = {"id": "u-me", "email": "me@example.com", "user_metadata": {}}
    client = _make_client(monkeypatch, db, user)

    r_prev = client.post("/auth/activate/preview", json={"access_code": "PROD-0001"},
                         headers={"Authorization": "Bearer tok"})
    assert r_prev.status_code == 200
    body = r_prev.json()
    assert body["ok"] is True
    assert body["grants"]["kind"] == "class"
    assert body["grants"]["course_label"] == "Course 1"
    assert body["grants"]["cohort_label"] == "IELTS K12"
    assert body["grants"]["days"] == 90
    assert body["grants"]["ai_credits"] == 12
    assert body["grants"]["expires_on"] is not None
    assert body["grants"]["code_expires_on"] is not None

    row = next(r for r in db.tables["access_codes"] if r["id"] == "ac-valid-prod")
    assert row["is_used"] is False
    assert row["used_by"] is None
    assert row["used_at"] is None
    assert not any(fn == "fn_activation_serialize" for fn, _ in db.rpc_calls)

    # Confirm afterwards succeeds and consumes the code.
    r_act = client.post("/auth/activate", json={"access_code": "PROD-0001"},
                        headers={"Authorization": "Bearer tok"})
    assert r_act.status_code == 200
    assert r_act.json()["success"] is True
    row_after = next(r for r in db.tables["access_codes"] if r["id"] == "ac-valid-prod")
    assert row_after["is_used"] is True
    assert row_after["used_by"] == "u-me"


def test_legacy_class_code_and_no_expiry_code_and_vn_date_0130(monkeypatch):
    db = _base_db()
    user = {"id": "u-me", "email": "me@example.com", "user_metadata": {}}
    client = _make_client(monkeypatch, db, user)

    # Legacy class code: cohort_label populated; kind/days/ai_credits None.
    r_legacy = client.post("/auth/activate/preview", json={"access_code": "LEGC-0001"},
                           headers={"Authorization": "Bearer tok"})
    assert r_legacy.status_code == 200
    assert r_legacy.json()["grants"]["cohort_label"] == "IELTS K12"
    assert r_legacy.json()["grants"]["kind"] is None
    assert r_legacy.json()["grants"]["days"] is None
    assert r_legacy.json()["grants"]["ai_credits"] is None
    assert r_legacy.json()["grants"]["expires_on"] is None

    # No-expiry product code: expires_on & code_expires_on None; ai_credits = 0.
    r_noexp = client.post("/auth/activate/preview", json={"access_code": "NOEX-0001"},
                          headers={"Authorization": "Bearer tok"})
    assert r_noexp.status_code == 200
    grants = r_noexp.json()["grants"]
    assert grants["kind"] == "repractice"
    assert grants["course_label"] == "Repractice"
    assert grants["days"] is None
    assert grants["expires_on"] is None
    assert grants["code_expires_on"] is None
    assert grants["ai_credits"] == 0

    # Two VN calendar-day checks at 01:30 VN (2026-12-30T18:30:00Z -> 2026-12-31 in VN!).
    monkeypatch.setattr(entitlements, "supabase_admin", db)
    now_vn_0130 = datetime(2026, 12, 30, 18, 30, tzinfo=timezone.utc)
    described_1 = entitlements.describe_code_grant(
        {
            "id": "ac-vn-1",
            "product_id": "p-1",
            "cohort_id": "c-live",
            "grant_days": 10,
            "grant_credits": 5,
            "expires_at": "2026-12-30T18:30:00+00:00",  # 2026-12-31 01:30 VN
        },
        "u-me",
        now=now_vn_0130,
    )
    assert described_1["code_expires_on"] == "2026-12-31"
    assert described_1["expires_on"] == "2027-01-10"

    # UTC 16:59:59 is 23:59:59 VN same day; UTC 17:00:00 is 00:00:00 VN next day.
    described_2 = entitlements.describe_code_grant(
        {
            "id": "ac-vn-2",
            "product_id": None,
            "cohort_id": "c-live",
            "expires_at": "2026-12-30T16:59:59+00:00",
        },
        "u-me",
        now=datetime(2026, 12, 30, 16, 59, 59, tzinfo=timezone.utc),
    )
    assert described_2["code_expires_on"] == "2026-12-30"
    assert described_2["cohort_label"] == "IELTS K12"


def test_five_code_unusable_cases_return_identical_body_and_no_code_in_logs(monkeypatch, caplog):
    db = _base_db()
    db.max_attempts = 20
    user = {"id": "u-me", "email": "me@example.com", "user_metadata": {}}
    client = _make_client(monkeypatch, db, user)

    caplog.set_level(logging.INFO)
    unusable_codes = ["NOPE-9999", "OTHR-0001", "REVK-0001", "EXPD-0001", "ARCH-0001"]
    responses = []
    for code in unusable_codes:
        r_p = client.post("/auth/activate/preview", json={"access_code": code},
                          headers={"Authorization": "Bearer tok"})
        r_a = client.post("/auth/activate", json={"access_code": code},
                          headers={"Authorization": "Bearer tok"})
        assert r_p.status_code == 400
        assert r_a.status_code == 400
        responses.append(r_p.json())

    # All five code_unusable responses are byte-for-byte identical.
    assert all(body == responses[0] for body in responses)
    assert responses[0]["detail"] == {
        "error_code": "code_unusable",
        "message": auth_router._ACTIVATE_GENERIC_MESSAGE,
    }
    # Archived cohort preview wrote an audit row marked preview=True.
    arch_audits = [
        a for a in db.tables["access_code_audit"]
        if a["action"] == "enroll_rejected_cohort_archived" and a["after"]["detail"].get("preview") is True
    ]
    assert len(arch_audits) == 1
    # Server logs NEVER contain any raw access code.
    log_text = caplog.text
    for code in unusable_codes:
        assert code not in log_text


def test_shared_rejection_table_matches_between_preview_and_activate(monkeypatch):
    user = {"id": "u-me", "email": "me@example.com", "user_metadata": {}}

    # 1. already_used_by_you
    db = _base_db()
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "MINE-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "MINE-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 400
    assert rp.json()["detail"]["error_code"] == "already_used_by_you"
    assert rp.json()["detail"]["message"] == ra.json()["detail"]

    # 2. already_has_course
    db = _base_db()
    db.tables["entitlements"].append({
        "id": "e-1", "user_id": "u-me", "product_id": "p-1", "course_id": "crs-1",
        "source": "enrollment_order", "status": "active",
        "starts_at": "2026-01-01T00:00:00+00:00",
        "expires_at": "2028-01-01T00:00:00+00:00",
    })
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "PROD-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "PROD-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 409
    assert rp.json()["detail"]["error_code"] == ra.json()["detail"]["error_code"] == "already_has_course"
    assert rp.json()["detail"]["message"] == ra.json()["detail"]["message"]

    # 3. instructor email mismatch — audited with preview=True on preview
    db = _base_db()
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "INST-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "INST-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 403
    assert rp.json()["detail"] == ra.json()["detail"]
    audits = [a for a in db.tables["access_code_audit"] if a["action"] == "promote_role_rejected"]
    assert len(audits) == 2
    assert audits[0]["after"].get("preview") is True
    assert "preview" not in audits[1]["after"]

    # 4. archived profile
    db = _base_db()
    db.tables["students"].append({
        "id": "stu-arch", "user_id": "u-me", "student_code": "OLD",
        "instructor_id": None, "cohort_id": None, "archived_at": "2026-10-01T00:00:00+00:00",
    })
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "LEGC-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "LEGC-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 403
    assert rp.json()["detail"] == ra.json()["detail"]

    # 5. suspended account
    db = _base_db()
    db.tables["users"][0]["suspended_at"] = "2026-10-01T00:00:00+00:00"
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "LEGC-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "LEGC-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 403
    assert rp.json()["detail"] == ra.json()["detail"]

    # 6. student owned by another instructor — preview does NOT audit
    db = _base_db()
    db.tables["students"].append({
        "id": "stu-1", "user_id": "u-me", "student_code": "S1",
        "instructor_id": "u-inst-1", "cohort_id": None, "archived_at": None,
    })
    client = _make_client(monkeypatch, db, user)
    rp = client.post("/auth/activate/preview", json={"access_code": "OGVX-0001"}, headers={"Authorization": "Bearer t"})
    ra = client.post("/auth/activate", json={"access_code": "OGVX-0001"}, headers={"Authorization": "Bearer t"})
    assert rp.status_code == ra.status_code == 403
    assert rp.json()["detail"] == ra.json()["detail"]
    enroll_audits = [a for a in db.tables["access_code_audit"] if a["action"] == "enroll_reassign_rejected"]
    assert len(enroll_audits) == 1  # only activate wrote an audit row


def test_preview_and_activate_share_rate_limit_budget_and_fail_closed(
    monkeypatch, live_activate_rate_limit,
):
    db = _base_db()
    db.max_attempts = 5
    user = {"id": "u-me", "email": "me@example.com", "user_metadata": {}}
    client = _make_client(monkeypatch, db, user)

    # 3 previews + 2 activates consume all 5 shared slots.
    for _ in range(3):
        assert client.post("/auth/activate/preview", json={"access_code": "NOPE-1"},
                           headers={"Authorization": "Bearer t"}).status_code == 400
    for _ in range(2):
        assert client.post("/auth/activate", json={"access_code": "NOPE-2"},
                           headers={"Authorization": "Bearer t"}).status_code == 400
    # 6th call (preview) hits 429; 7th call (activate) hits 429 too.
    r6 = client.post("/auth/activate/preview", json={"access_code": "PROD-0001"},
                     headers={"Authorization": "Bearer t"})
    assert r6.status_code == 429
    assert r6.json()["detail"]["error_code"] == "activate_rate_limited"
    assert r6.headers.get("retry-after") == "120"
    r7 = client.post("/auth/activate", json={"access_code": "PROD-0001"},
                     headers={"Authorization": "Bearer t"})
    assert r7.status_code == 429

    # Counter failure fails closed with 503 activation_unavailable.
    db.rate_limit_error = RuntimeError("rpc down")
    r_err = client.post("/auth/activate/preview", json={"access_code": "PROD-0001"},
                        headers={"Authorization": "Bearer t"})
    assert r_err.status_code == 503
    assert r_err.json()["detail"]["error_code"] == "activation_unavailable"


@pytest.mark.parametrize("table", [
    "access_codes", "course_products", "entitlements", "students", "cohorts", "users",
])
def test_a_failed_read_says_unavailable_and_never_unusable(monkeypatch, table):
    db = _base_db()
    db.tables["access_codes"][0]["issued_by"] = "u-inst-1"
    real = db._exec

    def fail_reads(q):
        if q._table == table and q._op == "select":
            raise RuntimeError("PROD-0001")
        return real(q)

    monkeypatch.setattr(db, "_exec", fail_reads)
    client = _make_client(monkeypatch, db, {"id": "u-me", "email": "me@example.com"})
    r = client.post("/auth/activate/preview", json={"access_code": "PROD-0001"},
                    headers={"Authorization": "Bearer t"})
    assert (r.status_code, r.json()["detail"]["error_code"]) == (503, "activation_unavailable")
    assert "PROD-0001" not in r.text
