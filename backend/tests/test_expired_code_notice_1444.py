"""Behavioral tests for LEARNER-CODE-EXPIRED-NOTICE-1 (mục 1444 · D-1931)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from models.auth import AuthMeResponse, StudentPermissionsResponse
from routers import auth as auth_router
from routers import me_access
from routers import sessions as sessions_router
from routers import student_home
from routers import writing_student
from services import entitlements as ent
from services import expired_code_notice as ecn
from services import writing_self_practice as wsp


_NOW = datetime(2026, 6, 15, 0, 0, tzinfo=timezone.utc)
# 2025-06-11T17:30:00Z == 2025-06-12 00:30:00 Asia/Ho_Chi_Minh (VN day boundary!)
_EXP_VN_JUN12 = "2025-06-11T17:30:00Z"
_EXP_VN_JUN01 = "2025-06-01T00:00:00Z"


def _code(
    cid: str,
    permissions: list[str],
    expires_at: str | None = _EXP_VN_JUN12,
    *,
    is_revoked: bool = False,
    is_active: bool = True,
    product_id: str | None = None,
) -> dict:
    return {
        "id": cid,
        "permissions": permissions,
        "expires_at": expires_at,
        "is_revoked": is_revoked,
        "is_active": is_active,
        "product_id": product_id,
    }


class _FakeQuery:
    def __init__(self, rows: list[dict], *, fail: bool = False):
        self._rows = rows
        self._fail = fail
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, set(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def gt(self, *_args, **_kwargs):
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError("db down")
        out = list(self._rows)
        for kind, col, val in self._filters:
            if kind == "eq":
                out = [r for r in out if r.get(col) == val]
            elif kind == "in":
                out = [r for r in out if r.get(col) in val]
            elif kind == "is" and val == "null":
                out = [r for r in out if r.get(col) is None]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self._tables = tables
        self._fail_tables = fail_tables or set()

    def table(self, name: str):
        return _FakeQuery(self._tables.get(name, []), fail=name in self._fail_tables)


# ── Pure + fetch helpers ────────────────────────────────────────────────────


def test_compute_expired_scopes_vn_day_latest_and_all_expansion():
    rows = [
        _code("c1", ["practice_part"], _EXP_VN_JUN01),
        _code("c2", ["all"], _EXP_VN_JUN12),
        _code("c3", ["writing"], "2027-07-01T00:00:00Z"),  # future -> ignored
        _code("c4", ["writing"], _EXP_VN_JUN12, product_id="prod-1"),  # product -> ignored
        _code("c5", ["writing"], _EXP_VN_JUN12, is_revoked=True),  # revoked -> ignored
        _code("c6", ["writing"], _EXP_VN_JUN12, is_active=False),  # locked -> ignored
    ]
    result = ecn.compute_expired_scopes(rows, [], now=_NOW)
    assert result == {
        "practice_single": "2025-06-12",
        "practice_part": "2025-06-12",
        "practice_full": "2025-06-12",
        "writing": "2025-06-12",
    }
    # Live scopes are omitted
    partial = ecn.compute_expired_scopes(rows, ["practice_single", "writing"], now=_NOW)
    assert partial == {
        "practice_part": "2025-06-12",
        "practice_full": "2025-06-12",
    }
    # Live wildcard 'all' -> empty dict
    assert ecn.compute_expired_scopes(rows, ["all"], now=_NOW) == {}


def test_fetch_expired_legacy_code_rows_reuses_revoked_assignment_rule(monkeypatch):
    fake_db = _FakeDB({
        "user_code_assignments": [
            {"user_id": "u1", "code_id": "c-live-assign", "is_active": True},
            {"user_id": "u1", "code_id": "c-removed", "is_active": False},
        ],
        "access_codes": [
            {**_code("c-live-assign", ["practice_part"], _EXP_VN_JUN12), "used_by": "u1"},
            {**_code("c-removed", ["practice_full"], _EXP_VN_JUN12), "used_by": "u1"},
            {**_code("c-legacy", ["writing"], _EXP_VN_JUN12), "used_by": "u1"},
            {**_code("c-prod", ["writing"], _EXP_VN_JUN12, product_id="p1"), "used_by": "u1"},
        ],
    })
    monkeypatch.setattr(ecn, "supabase_admin", fake_db)
    rows = ecn.fetch_expired_legacy_code_rows("u1", now=_NOW)
    assert sorted(r["id"] for r in rows) == ["c-legacy", "c-live-assign"]


def test_safe_helpers_degrade_silently_on_db_error(monkeypatch):
    monkeypatch.setattr(ecn, "supabase_admin", _FakeDB({}, fail_tables={"user_code_assignments"}))
    assert ecn.expired_speaking_scopes_safe("u1", [], now=_NOW) == {}
    assert ecn.expired_writing_scopes_safe("u1", [], now=_NOW) == {}
    assert ecn.expired_scope_403_detail("u1", ("writing",), "fallback msg", now=_NOW) == "fallback msg"
    assert ecn.expired_legacy_code_access_item("u1", [], _NOW) is None


# ── /auth/me & /api/student/permissions ─────────────────────────────────────


def test_auth_me_reads_expired_only_when_no_speaking_scope_and_returns_speaking_only(monkeypatch):
    user_row = {
        "id": "u1",
        "email": "a@test.vn",
        "display_name": "A",
        "avatar_url": None,
        "role": "user",
        "is_active": True,
        "suspended_at": None,
        "onboarding_completed": True,
        "target_band": None,
        "exam_date": None,
        "self_level": None,
        "preferred_topics": [],
        "feature_flags": {},
        "last_seen_at": datetime.now(timezone.utc).isoformat(),
    }

    async def _fake_user(_auth):
        return {"id": "u1", "email": "a@test.vn", "user_metadata": {}}

    async def _fake_me_db(_fn):
        return SimpleNamespace(data=[user_row])

    calls = {"expired": 0}

    def _fake_fetch(_uid, now=None):
        calls["expired"] += 1
        return [_code("c1", ["all"], _EXP_VN_JUN12)]

    monkeypatch.setattr(auth_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(auth_router, "_me_db", _fake_me_db)
    monkeypatch.setattr(auth_router.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(auth_router, "_me_sync_flags", lambda *_a, **_k: (False, False))
    monkeypatch.setattr(auth_router, "_me_sync_learner_v2", lambda *_a, **_k: False)
    monkeypatch.setattr(sessions_router, "_course_speaking_entitlement", lambda _uid: False)
    monkeypatch.setattr(ecn, "fetch_expired_legacy_code_rows", _fake_fetch)

    from services import access_code_permissions as acp

    # Case 1: no live Speaking scope -> 1 read, Speaking scopes ONLY (no writing)
    monkeypatch.setattr(acp, "get_user_access_code_permissions_with_status_cached", lambda _u: ([], False))
    resp = MagicMock(headers={})
    out = asyncio.run(auth_router.get_me(resp, "Bearer tok"))
    assert calls["expired"] == 1
    assert out["expired_scopes"] == {
        "practice_single": "2025-06-12",
        "practice_part": "2025-06-12",
        "practice_full": "2025-06-12",
    }
    assert "writing" not in out["expired_scopes"]
    dumped = AuthMeResponse(**out).model_dump(exclude_unset=True)
    assert "expired_scopes" in dumped

    # Case 2: speaking-only live code -> ZERO extra DB reads, field omitted
    calls["expired"] = 0
    monkeypatch.setattr(acp, "get_user_access_code_permissions_with_status_cached", lambda _u: (["practice_single"], False))
    out2 = asyncio.run(auth_router.get_me(resp, "Bearer tok"))
    assert calls["expired"] == 0
    assert "expired_scopes" not in out2
    dumped2 = AuthMeResponse(**out2).model_dump(exclude_unset=True)
    assert "expired_scopes" not in dumped2
    assert "target_band" in dumped2 and dumped2["target_band"] is None

    # Case 3: full permissions -> ZERO extra DB reads
    calls["expired"] = 0
    monkeypatch.setattr(acp, "get_user_access_code_permissions_with_status_cached", lambda _u: (["all"], False))
    out3 = asyncio.run(auth_router.get_me(resp, "Bearer tok"))
    assert calls["expired"] == 0
    assert "expired_scopes" not in out3


def test_student_permissions_writing_expired_only_and_zero_reads_when_live(monkeypatch):
    async def _fake_user(_auth):
        return {"id": "u1", "email": "a@test.vn", "user_metadata": {}}

    calls = {"expired": 0}

    def _fake_fetch(_uid, now=None):
        calls["expired"] += 1
        return [_code("c1", ["all"], _EXP_VN_JUN12)]

    monkeypatch.setattr(student_home, "get_supabase_user", _fake_user)
    monkeypatch.setattr(student_home, "account_display_name", lambda _u: "A")
    monkeypatch.setattr(ecn, "fetch_expired_legacy_code_rows", _fake_fetch)

    async def _no_writing(_u, _n):
        return {
            "writing": False,
            "speaking_practice_single": False,
            "speaking_practice_part": False,
            "speaking_practice_full": False,
            "is_admin_override": False,
            "permissions_unavailable": False,
        }

    monkeypatch.setattr(student_home, "aget_account_permissions_summary", _no_writing)
    res = asyncio.run(student_home.my_permissions("Bearer tok"))
    assert calls["expired"] == 1
    assert res["expired_scopes"] == {"writing": "2025-06-12"}
    assert "expired_scopes" in StudentPermissionsResponse(**res).model_dump(exclude_unset=True)

    # Speaking-only expired code -> no expired_scopes for Writing
    monkeypatch.setattr(ecn, "fetch_expired_legacy_code_rows", lambda _u, now=None: [_code("c2", ["practice_part"], _EXP_VN_JUN12)])
    res_spk = asyncio.run(student_home.my_permissions("Bearer tok"))
    assert "expired_scopes" not in res_spk

    # Live writing -> ZERO extra DB reads
    calls["expired"] = 0

    async def _has_writing(_u, _n):
        return {
            "writing": True,
            "speaking_practice_single": False,
            "speaking_practice_part": False,
            "speaking_practice_full": False,
            "is_admin_override": False,
            "permissions_unavailable": False,
        }

    monkeypatch.setattr(student_home, "aget_account_permissions_summary", _has_writing)
    res_live = asyncio.run(student_home.my_permissions("Bearer tok"))
    assert calls["expired"] == 0
    assert "expired_scopes" not in res_live


# ── 403 call sites ──────────────────────────────────────────────────────────


def test_all_five_403_sites_use_expired_date_and_keep_fallback(monkeypatch):
    expected = "Mã kích hoạt của bạn đã hết hạn ngày 12/06/2025. Liên hệ giáo viên để nhận mã mới."
    monkeypatch.setattr(sessions_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(sessions_router.activation_gate, "confirmed_active", lambda _u: True)
    monkeypatch.setattr(sessions_router, "get_user_access_code_permissions_cached", lambda _u: [])
    monkeypatch.setattr(sessions_router, "_course_speaking_entitlement", lambda _u: False)
    monkeypatch.setattr(writing_student.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(writing_student, "get_user_access_code_permissions", lambda _u: [])
    monkeypatch.setattr(writing_student, "student_has_writing_assignment", lambda _s: False)
    monkeypatch.setattr(wsp, "get_user_access_code_permissions", lambda _u: [])
    monkeypatch.setattr(
        wsp,
        "supabase_admin",
        _FakeDB({"students": [{"id": "s1", "user_id": "u1", "archived_at": None}]}),
    )

    # Expired code covering all scopes -> exact expired copy everywhere
    monkeypatch.setattr(ecn, "_fetch_legacy_code_candidates", lambda _u: [_code("c1", ["all"], _EXP_VN_JUN12)])
    monkeypatch.setattr(wsp, "is_enabled", lambda: True)
    with pytest.raises(HTTPException) as exc1:
        sessions_router._require_permission("u1", "test_part")
    assert exc1.value.status_code == 403 and exc1.value.detail == expected

    with pytest.raises(HTTPException) as exc2:
        sessions_router.require_speaking_entitlement("u1", None)
    assert exc2.value.status_code == 403 and exc2.value.detail == expected

    with pytest.raises(HTTPException) as exc3:
        writing_student._require_writing_permission_sync({"id": "s1", "user_id": "u1"})
    assert exc3.value.status_code == 403 and exc3.value.detail == expected

    with pytest.raises(HTTPException) as exc4:
        writing_student._check_submit_writing_permission_sync("u1", "s1")
    assert exc4.value.status_code == 403 and exc4.value.detail == expected

    with pytest.raises(HTTPException) as exc_wsp:
        wsp._require_enabled_and_eligible_sync({"id": "u1", "email": "a@test.vn"})
    assert exc_wsp.value.status_code == 403
    assert exc_wsp.value.detail == {
        "error_code": "writing_permission_required",
        "message": expected,
    }

    # _get_eligibility_sync must NOT spend expired-code queries
    called = {"n": 0}
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(
            ecn,
            "expired_scope_403_detail",
            lambda *_a, **_k: (called.__setitem__("n", called["n"] + 1) or expected),
        )
        elig = wsp._get_eligibility_sync({"id": "u1", "email": "a@test.vn"})
    assert elig["eligible"] is False
    assert elig["reason"] == "writing_permission_required"
    assert called["n"] == 0

    # If DB still holds an unrevoked live code for the scope (caller's first read failed), return fallback
    monkeypatch.setattr(
        ecn,
        "_fetch_legacy_code_candidates",
        lambda _u: [
            _code("c-exp", ["practice_part"], _EXP_VN_JUN12),
            _code("c-live", ["practice_part"], "2027-07-01T00:00:00Z"),
        ],
    )
    with pytest.raises(HTTPException) as exc_live_guard:
        sessions_router._require_permission("u1", "test_part")
    assert "không có quyền sử dụng chế độ này" in exc_live_guard.value.detail

    # Read error -> falls back to original copy
    monkeypatch.setattr(ecn, "_fetch_legacy_code_candidates", lambda _u: (_ for _ in ()).throw(RuntimeError("boom")))
    with pytest.raises(HTTPException) as exc5:
        sessions_router._require_permission("u1", "test_part")
    assert "không có quyền sử dụng chế độ này" in exc5.value.detail
    with pytest.raises(HTTPException) as exc6:
        writing_student._require_writing_permission_sync({"id": "s1", "user_id": "u1"})
    assert "chưa được kích hoạt" in exc6.value.detail


# ── /api/me/courses (me_access._my_courses_bundle) ──────────────────────────


def _entitlement_item(status: str = "active", *, course_id: str = "course-1") -> ent.AccessItem:
    return ent.AccessItem(
        course_id=course_id,
        product_id="prod-1",
        kind="online",
        source="enrollment_order",
        starts_at=None,
        expires_at=None,
        status=status,
        review_mode="ai",
        features=("speaking",),
        entitlement_id="ent-1",
        product={"id": "prod-1", "slug": "ielts", "title": "IELTS", "kind": "online", "features": ["speaking"]},
    )


def _class_item() -> ent.AccessItem:
    return ent.AccessItem(
        course_id="course-cls",
        product_id=None,
        kind=None,
        source="class_membership",
        starts_at=None,
        expires_at=None,
        status="active",
        review_mode=None,
    )


def test_me_courses_bundle_expired_legacy_row_rules(monkeypatch):
    monkeypatch.setattr(
        ecn,
        "fetch_expired_legacy_code_rows",
        lambda _u, now=None: [
            _code("c1", ["all"], _EXP_VN_JUN12),
            _code("c2", ["writing"], _EXP_VN_JUN12, product_id="prod-x"),
        ],
    )
    balance = {"total": 0, "items": []}
    monkeypatch.setattr(me_access, "resolve_product_features", lambda _b, _i: {})

    # 1) Expired legacy code only -> exactly 1 expired row
    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _u: ([], balance, {}, {}, (None, None)))
    items, *_ = me_access._my_courses_bundle("u1")
    built = me_access.build_my_courses(items, balance, {}, {}, _NOW)
    assert len(built["items"]) == 1
    row = built["items"][0]
    assert row["source"] == "legacy_access_code"
    assert row["state"] == "expired"
    assert row["can_renew"] is False
    assert row["features"] == ["speaking", "writing"]

    # 2) Expired legacy + active online entitlement -> hidden
    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _u: ([_entitlement_item("active")], balance, {}, {}, (None, None)))
    items2, *_ = me_access._my_courses_bundle("u1")
    assert all(i.source != "legacy_access_code" for i in items2)

    # 3) Expired legacy + active class_membership -> STILL shown
    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _u: ([_class_item()], balance, {}, {}, (None, None)))
    items3, *_ = me_access._my_courses_bundle("u1")
    assert sum(1 for i in items3 if i.source == "legacy_access_code" and i.status == "expired") == 1

    # 4) Live legacy code -> hidden
    live_legacy = ent.AccessItem(
        course_id=None, product_id=None, kind=None, source="legacy_access_code",
        starts_at=None, expires_at=None, status="active", review_mode=None, features=("speaking",),
    )
    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _u: ([live_legacy], balance, {}, {}, (None, None)))
    items4, *_ = me_access._my_courses_bundle("u1")
    assert sum(1 for i in items4 if i.source == "legacy_access_code") == 1


def test_me_courses_ignores_admin_only_expired_code_for_expiry_date(monkeypatch):
    balance = {"total": 0, "items": []}
    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _u: ([], balance, {}, {}, (None, None)))
    monkeypatch.setattr(me_access, "resolve_product_features", lambda _b, _i: {})

    # practice_part (2025-06-12 VN) + later admin-only code (2025-06-20) -> MUST keep 2025-06-12
    monkeypatch.setattr(
        ecn,
        "fetch_expired_legacy_code_rows",
        lambda _u, now=None: [
            _code("c-spk", ["practice_part"], _EXP_VN_JUN12),
            _code("c-adm", ["admin"], "2025-06-20T00:00:00Z"),
        ],
    )
    items, *_ = me_access._my_courses_bundle("u1")
    built = me_access.build_my_courses(items, balance, {}, {}, _NOW)
    assert len(built["items"]) == 1
    assert built["items"][0]["features"] == ["speaking"]
    assert built["items"][0]["expires_at"] == "2025-06-11T17:30:00Z"

    # admin-only expired code alone -> NO row emitted
    monkeypatch.setattr(
        ecn,
        "fetch_expired_legacy_code_rows",
        lambda _u, now=None: [_code("c-adm", ["admin"], "2025-06-20T00:00:00Z")],
    )
    items_adm, *_ = me_access._my_courses_bundle("u1")
    assert items_adm == []
