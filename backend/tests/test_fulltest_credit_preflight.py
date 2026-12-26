"""Tests for FULLTEST-CREDIT-PREFLIGHT-1 (#464 / D-526)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import grading, me_access, questions, sessions
from services import credits, entitlements

NOW = datetime(2026, 12, 22, 7, 0, tzinfo=timezone.utc)
USER_ID = "user-464"
FUTURE = (NOW + timedelta(days=30)).isoformat()


def _ent(product_id: str, *, status: str = "active") -> dict:
    return {"id": f"ent-{product_id}", "product_id": product_id, "status": status}


def _bal_item(product_id: str, balance: int) -> dict:
    return {"product_id": product_id, "balance": balance, "usable_from": None}


def test_required_credits_computed_from_constants_and_cluster_size(monkeypatch):
    # Default: 9 (cluster 3 -> 3) + 1 + 5 (cluster 3 -> 2) = 6
    default_cfg = SimpleNamespace(
        CREDIT_SPEAKING_CLUSTER_PARTS="1,3",
        CREDIT_SPEAKING_CLUSTER_SIZE=3,
        CREDIT_COST_SPEAKING_UNIT=1,
    )
    assert credits.speaking_full_test_required_credits(default_cfg) == 6

    # Cluster size 2: ceil(9/2)=5 + 1 + ceil(5/2)=3 = 9
    two_cfg = SimpleNamespace(
        CREDIT_SPEAKING_CLUSTER_PARTS="1,3",
        CREDIT_SPEAKING_CLUSTER_SIZE=2,
        CREDIT_COST_SPEAKING_UNIT=1,
    )
    assert credits.speaking_full_test_required_credits(two_cfg) == 9

    # grading._speaking_cluster_parts reuses credits.speaking_cluster_parts (C4).
    monkeypatch.setattr(grading, "settings", two_cfg)
    assert grading._speaking_cluster_parts() == frozenset({1, 3})
    assert questions._FULL_TEST_PART1_COUNT == 9
    assert questions._FULL_TEST_PART3_COUNT == 5


def _patch_check_env(monkeypatch, *, plan, balance_items, ent_rows, products):
    monkeypatch.setattr(credits, "charge_plan", lambda *_a, **_kw: plan)
    bal_calls = []

    def _fetch_bal(_uid):
        bal_calls.append(_uid)
        return {"total": sum(i["balance"] for i in balance_items), "items": balance_items}

    monkeypatch.setattr(me_access, "fetch_credit_balance", _fetch_bal)
    monkeypatch.setattr(entitlements, "fetch_entitlement_rows", lambda _uid: ent_rows)
    monkeypatch.setattr(entitlements, "fetch_products", lambda _ids: products)
    return bal_calls


def test_check_full_test_credits_unmetered_and_class_skip_balance_reads(monkeypatch):
    for plan in (
        credits.ChargePlan(False, "flag_off"),
        credits.ChargePlan(False, "legacy_code"),
        credits.ChargePlan(False, "mock"),
        credits.ChargePlan(True, "class", ["c1"], ["class", "repractice"]),  # C1
    ):
        bal_calls = _patch_check_env(monkeypatch, plan=plan, balance_items=[], ent_rows=[], products={})
        out = credits.check_full_test_credits(USER_ID, class_assignment_item_id="item-1" if plan.reason == "class" else None, now=NOW)
        assert out == {"metered": False}
        assert bal_calls == []


def test_check_full_test_credits_sources_and_writing_only_balance(monkeypatch):
    plan = credits.ChargePlan(True, "entitlement")

    # 10 Writing-only credits -> speaking balance = 0, no speaking package -> 'online' (C2)
    _patch_check_env(
        monkeypatch,
        plan=plan,
        balance_items=[_bal_item("p-wr", 10)],
        ent_rows=[_ent("p-wr")],
        products={"p-wr": {"id": "p-wr", "kind": "online", "features": ["writing"]}},
    )
    out = credits.check_full_test_credits(USER_ID, now=NOW)
    assert out == {"metered": True, "required": 6, "balance": 0, "credit_source": "online"}

    # Class Speaking package with 0 balance -> still 'class' (C2)
    _patch_check_env(
        monkeypatch,
        plan=plan,
        balance_items=[_bal_item("p-cls", 0)],
        ent_rows=[_ent("p-cls")],
        products={"p-cls": {"id": "p-cls", "kind": "class", "features": ["speaking"]}},
    )
    out = credits.check_full_test_credits(USER_ID, now=NOW)
    assert out == {"metered": True, "required": 6, "balance": 0, "credit_source": "class"}

    # Mixed class + online Speaking packages -> 'online'
    _patch_check_env(
        monkeypatch,
        plan=plan,
        balance_items=[_bal_item("p-cls", 2), _bal_item("p-onl", 3)],
        ent_rows=[_ent("p-cls"), _ent("p-onl")],
        products={
            "p-cls": {"id": "p-cls", "kind": "class", "features": ["speaking"]},
            "p-onl": {"id": "p-onl", "kind": "online", "features": ["speaking"]},
        },
    )
    out = credits.check_full_test_credits(USER_ID, now=NOW)
    assert out == {"metered": True, "required": 6, "balance": 5, "credit_source": "online"}


class _RpcResult:
    def __init__(self, data):
        self.data = data


class _FakeSessionsDb:
    def __init__(self):
        self.rpc_calls = []

    def rpc(self, name, params):
        self.rpc_calls.append((name, params))
        return self

    def table(self, _name):
        return self

    def update(self, _payload):
        return self

    def delete(self):
        return self

    def eq(self, *_a):
        return self

    def execute(self):
        return _RpcResult([{"id": "s-new", "mode": "test_full", "part": 1, "topic": "t", "started_at": NOW.isoformat(), "status": "in_progress", "full_test_attempt_id": "ft-1"}])


def _setup_create_session(monkeypatch, *, db: _FakeSessionsDb, preflight_fn, client_exists_fn=None):
    monkeypatch.setattr(sessions, "supabase_admin", db)
    monkeypatch.setattr(sessions, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(sessions, "_require_active", lambda _u: None)
    monkeypatch.setattr(sessions, "_require_permission", lambda _u, _m: None)
    monkeypatch.setattr(sessions, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions, "get_user_session_quota", lambda _u: {"unlimited": True, "used": 0, "limit": None})
    monkeypatch.setattr(sessions.staff_guard, "holds_admin_privilege", lambda *_a, **_kw: False)
    monkeypatch.setattr(sessions, "_resolve_full_test_attempt_id", lambda *_a, **_kw: None)
    monkeypatch.setattr(sessions, "_find_replayable_full_test_part", lambda *_a, **_kw: None)
    monkeypatch.setattr(sessions, "admit_start", lambda *_a, **_kw: None)
    monkeypatch.setattr(sessions, "bind_owned_attempt", lambda *_a, **_kw: None)
    monkeypatch.setattr(sessions, "settings", SimpleNamespace(
        MAX_SESSIONS_PER_USER_PER_DAY=20,
        CORE_ATTEMPT_EVIDENCE_ENABLED=False,
        SPEAKING_CREATION_RECEIPT_ENABLED=False,
    ))
    monkeypatch.setattr(credits, "check_full_test_credits", preflight_fn)
    if client_exists_fn is not None:
        monkeypatch.setattr(sessions, "_owned_session_exists", client_exists_fn)


def test_create_session_full_test_part1_402_with_5_credits_no_rpc(monkeypatch):
    db = _FakeSessionsDb()
    _setup_create_session(
        monkeypatch,
        db=db,
        preflight_fn=lambda *_a, **_kw: {"metered": True, "required": 6, "balance": 5, "credit_source": "online"},
    )
    body = sessions.CreateSessionBody(mode="test_full", part=1, topic="Home ||| Work ||| Travel")
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(sessions.create_session(body, authorization="Bearer t"))
    assert exc_info.value.status_code == 402
    assert exc_info.value.detail["error_code"] == "insufficient_credits"
    assert exc_info.value.detail["balance"] == 5
    assert exc_info.value.detail["required"] == 6
    assert exc_info.value.detail["credit_source"] == "online"
    assert db.rpc_calls == []


def test_create_session_full_test_part1_ok_with_6_credits(monkeypatch):
    db = _FakeSessionsDb()
    _setup_create_session(
        monkeypatch,
        db=db,
        preflight_fn=lambda *_a, **_kw: {"metered": True, "required": 6, "balance": 6, "credit_source": "online"},
    )
    body = sessions.CreateSessionBody(mode="test_full", part=1, topic="Home ||| Work ||| Travel")
    res = asyncio.run(sessions.create_session(body, authorization="Bearer t"))
    assert res["session_id"] == "s-new"
    assert len(db.rpc_calls) == 1


def test_create_session_skips_preflight_on_part2_resend_and_read_errors(monkeypatch):
    # Part 2 never calls preflight.
    db = _FakeSessionsDb()
    calls = []
    _setup_create_session(monkeypatch, db=db, preflight_fn=lambda *_a, **_kw: calls.append("preflight") or {"metered": True, "required": 6, "balance": 0, "credit_source": "online"})
    monkeypatch.setattr(sessions, "_resolve_full_test_attempt_id", lambda *_a, **_kw: "ft-existing")
    body_p2 = sessions.CreateSessionBody(mode="test_full", part=2, topic="Cue card", previous_session_id="p1")
    asyncio.run(sessions.create_session(body_p2, authorization="Bearer t"))
    assert calls == []

    # Resend with existing client_session_id skips preflight (C6).
    db2 = _FakeSessionsDb()
    _setup_create_session(
        monkeypatch,
        db=db2,
        preflight_fn=lambda *_a, **_kw: calls.append("preflight") or {"metered": True, "required": 6, "balance": 0, "credit_source": "online"},
        client_exists_fn=lambda *_a, **_kw: True,
    )
    body_resend = sessions.CreateSessionBody(
        mode="test_full", part=1, topic="Home ||| Work ||| Travel",
        client_session_id="11111111-1111-4111-8111-111111111111",
    )
    asyncio.run(sessions.create_session(body_resend, authorization="Bearer t"))
    assert calls == []

    # client_session_id lookup error -> fail-open, allows create (C6).
    db3 = _FakeSessionsDb()
    _setup_create_session(
        monkeypatch,
        db=db3,
        preflight_fn=lambda *_a, **_kw: calls.append("preflight") or {"metered": True, "required": 6, "balance": 0, "credit_source": "online"},
        client_exists_fn=lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("lookup failed")),
    )
    asyncio.run(sessions.create_session(body_resend, authorization="Bearer t"))
    assert calls == []

    # Preflight balance read error -> fail-open, allows create.
    db4 = _FakeSessionsDb()
    _setup_create_session(
        monkeypatch,
        db=db4,
        preflight_fn=lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("balance down")),
    )
    body_p1 = sessions.CreateSessionBody(mode="test_full", part=1, topic="Home ||| Work ||| Travel")
    res = asyncio.run(sessions.create_session(body_p1, authorization="Bearer t"))
    assert res["session_id"] == "s-new"


def test_get_full_test_credits_route_and_fail_open(monkeypatch):
    monkeypatch.setattr(sessions, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(
        credits,
        "check_full_test_credits",
        lambda _uid: {"metered": True, "required": 6, "balance": 4, "credit_source": "class"},
    )
    res = asyncio.run(sessions.get_full_test_credits(authorization="Bearer t"))
    assert res == {"metered": True, "required": 6, "balance": 4, "credit_source": "class"}

    # Error fails open to {"metered": False}.
    monkeypatch.setattr(
        credits,
        "check_full_test_credits",
        lambda _uid: (_ for _ in ()).throw(RuntimeError("db down")),
    )
    assert asyncio.run(sessions.get_full_test_credits(authorization="Bearer t")) == {"metered": False}
