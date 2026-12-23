"""TOPBAR-CREDITS-1 (mục 690 · D-812, Bản 1.1) — GET /api/me/credits/summary."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import me_access
from services import activation_gate, trial_evidence
from services import credits as credits_svc

AUTH = {"Authorization": "Bearer token"}
NOW = datetime.now(timezone.utc)
PAST = (NOW - timedelta(days=5)).isoformat()
FUTURE = (NOW + timedelta(days=5)).isoformat()


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def env(monkeypatch):
    state = {
        "user": {"id": "u-690"},
        "plans": {
            "speaking_grading": credits_svc.ChargePlan(True, "entitlement"),
            "writing_grading": credits_svc.ChargePlan(True, "entitlement"),
        },
        "plan_error": None,
        "balance_items": [],
        "balance_calls": 0,
        "balance_error": None,
        "features": {},
        "features_calls": 0,
        "features_error": None,
        "thread_ids": [],
    }

    async def fake_user(authorization):
        if not authorization:
            raise HTTPException(401, "Missing or invalid Authorization header")
        return state["user"]

    def fake_charge_plan(uid, feature, **kwargs):
        state["thread_ids"].append(threading.get_ident())
        if state["plan_error"] is not None:
            raise state["plan_error"]
        return state["plans"][feature]

    def fake_balance(uid):
        state["balance_calls"] += 1
        state["thread_ids"].append(threading.get_ident())
        if state["balance_error"] is not None:
            raise state["balance_error"]
        return {"total": sum(int(i.get("balance") or 0) for i in state["balance_items"]), "items": state["balance_items"]}

    def fake_features(product_ids):
        state["features_calls"] += 1
        state["thread_ids"].append(threading.get_ident())
        if state["features_error"] is not None:
            raise state["features_error"]
        return {str(pid): list(state["features"].get(str(pid), ())) for pid in product_ids if str(pid) in state["features"]}

    monkeypatch.setattr(me_access, "get_supabase_user", AsyncMock(side_effect=fake_user))
    monkeypatch.setattr(credits_svc, "charge_plan", fake_charge_plan)
    monkeypatch.setattr(me_access, "fetch_credit_balance", fake_balance)
    monkeypatch.setattr(credits_svc, "fetch_product_features", fake_features)
    return state


def test_requires_auth(client, env):
    assert client.get("/api/me/credits/summary").status_code == 401


def test_flag_off_returns_not_metered_without_balance_rpc(client, env):
    env["plans"]["speaking_grading"] = credits_svc.ChargePlan(False, "flag_off")
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "not_metered", "remaining": None}
    assert env["balance_calls"] == 0
    assert env["features_calls"] == 0


def test_legacy_speaking_code_with_online_writing_counts_only_writing(client, env):
    env["plans"]["speaking_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["plans"]["writing_grading"] = credits_svc.ChargePlan(True, "entitlement")
    env["features"] = {"p-speak": ["speaking"], "p-write": ["writing"], "p-read": ["reading"]}
    env["balance_items"] = [
        {"product_id": "p-speak", "product_kind": "online", "balance": 5, "usable_from": PAST},
        {"product_id": "p-write", "product_kind": "online", "balance": 8, "usable_from": PAST},
        {"product_id": "p-read", "product_kind": "online", "balance": 20, "usable_from": PAST},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 8}


def test_dual_skill_package_counted_once(client, env):
    env["features"] = {"p-both": ["speaking", "writing"]}
    env["balance_items"] = [
        {"product_id": "p-both", "product_kind": "online", "balance": 12, "usable_from": PAST},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 12}


def test_dual_skill_package_counted_once_when_only_one_skill_metered(client, env):
    env["plans"]["speaking_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["plans"]["writing_grading"] = credits_svc.ChargePlan(True, "entitlement")
    env["features"] = {"p-both": ["speaking", "writing"]}
    env["balance_items"] = [
        {"product_id": "p-both", "product_kind": "online", "balance": 11, "usable_from": PAST},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 11}


def test_converted_class_learner_with_legacy_codes_still_sees_balance(client, env):
    # Bản 1.1 mandatory case: both self-practice charge plans are exempt by legacy_code,
    # yet class / repractice packages opening speaking or writing MUST still be summed.
    env["plans"]["speaking_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["plans"]["writing_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["features"] = {
        "p-class": ["speaking"],
        "p-repractice": ["writing"],
        "p-online-sp": ["speaking"],
        "p-class-read": ["reading"],
    }
    env["balance_items"] = [
        {"product_id": "p-class", "product_kind": "class", "balance": 6, "usable_from": PAST},
        {"product_id": "p-repractice", "product_kind": "repractice", "balance": 4, "usable_from": PAST},
        {"product_id": "p-online-sp", "product_kind": "online", "balance": 99, "usable_from": PAST},
        {"product_id": "p-class-read", "product_kind": "class", "balance": 50, "usable_from": PAST},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 10}


def test_future_only_package_returns_none(client, env):
    env["features"] = {"p-both": ["speaking", "writing"]}
    env["balance_items"] = [
        {"product_id": "p-both", "product_kind": "online", "balance": 40, "usable_from": FUTURE},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "none", "remaining": None}


def test_zero_balance_usable_package_returns_metered_zero(client, env):
    env["features"] = {"p-write": ["writing"]}
    env["balance_items"] = [
        {"product_id": "p-write", "product_kind": "online", "balance": 0, "usable_from": PAST},
    ]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 0}


def test_no_matching_package_and_no_metered_skill_returns_not_metered(client, env):
    env["plans"]["speaking_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["plans"]["writing_grading"] = credits_svc.ChargePlan(False, "legacy_code")
    env["balance_items"] = []
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "not_metered", "remaining": None}


@pytest.mark.parametrize("error_key,exc", [
    ("plan_error", credits_svc.CreditUnavailable("flag_lookup")),
    ("balance_error", RuntimeError("rpc timeout")),
    ("features_error", RuntimeError("course_products unavailable")),
])
def test_read_errors_return_200_unknown_and_log(client, env, caplog, error_key, exc):
    env["balance_items"] = [{"product_id": "p1", "product_kind": "online", "balance": 5, "usable_from": PAST}]
    env["features"] = {"p1": ["speaking"]}
    env[error_key] = exc
    with caplog.at_level("WARNING"):
        res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "unknown", "remaining": None}
    assert any("credits summary failed" in rec.message for rec in caplog.records)


def test_summary_exempt_in_activation_gate_and_trial_evidence():
    assert ("GET", "/api/me/credits/summary") in activation_gate.ACTIVATION_EXEMPT_ROUTES
    assert ("GET", "/api/me/credits/summary") in trial_evidence.REVIEWED_EXEMPT_ROUTES


def test_summary_runs_sync_reads_off_event_loop(client, env):
    caller_thread = threading.get_ident()
    env["features"] = {"p1": ["speaking"]}
    env["balance_items"] = [{"product_id": "p1", "product_kind": "online", "balance": 3, "usable_from": PAST}]
    res = client.get("/api/me/credits/summary", headers=AUTH)
    assert res.status_code == 200
    assert res.json() == {"status": "metered", "remaining": 3}
    assert env["thread_ids"]
    assert all(tid != caller_thread for tid in env["thread_ids"])


def test_openapi_exposes_credits_summary_schema():
    schema = main.app.openapi()
    path = schema["paths"]["/api/me/credits/summary"]["get"]
    ref = path["responses"]["200"]["content"]["application/json"]["schema"]["$ref"]
    model_name = ref.rsplit("/", 1)[-1]
    props = schema["components"]["schemas"][model_name]["properties"]
    assert set(props.keys()) == {"status", "remaining"}
