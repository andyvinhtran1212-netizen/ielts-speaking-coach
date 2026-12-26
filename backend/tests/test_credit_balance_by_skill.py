"""Behavioral tests for D-311 / CREDIT-BALANCE-BY-SKILL-1 (item 285)."""

from __future__ import annotations

import asyncio
import sys
import types
from datetime import datetime, timedelta, timezone

import pytest

from models.student_skill_hub import StudentSkillHubResponse
from models.student_today import StudentTodayResponse
from routers import me_access
from services import credits as credits_svc
from services import entitlements as ent
from services import student_skill_hub as hub
from services import student_tests
from services import student_today as st

NOW = datetime(2026, 12, 20, 9, 0, 0, tzinfo=timezone.utc)
PAST = (NOW - timedelta(days=5)).isoformat().replace("+00:00", "Z")
FUTURE = (NOW + timedelta(days=5)).isoformat().replace("+00:00", "Z")


class _FixedClock(datetime):
    """The endpoint reads the clock itself, so without this the fixed dates here expire."""

    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz)


class _Plan:
    def __init__(self, metered: bool, reason: str = "entitlement"):
        self.metered = metered
        self.reason = reason


def test_skill_balance_speaking_only_shared_future_and_split():
    # Speaking-only product: Writing 0, Speaking 120.
    speaking_items = [{"product_id": "p-spk", "balance": 120, "usable_from": PAST}]
    features = {"p-spk": ["speaking"], "p-both": ["writing", "speaking"], "p-wr": ["writing"]}
    assert credits_svc.skill_balance(speaking_items, features, "writing", NOW) == 0
    assert credits_svc.skill_balance(speaking_items, features, "speaking", NOW) == 120
    # Feature names follow fn_credit_feature_skill (mig 384:319-329).
    assert credits_svc.skill_balance(speaking_items, features, "speaking_grading", NOW) == 120
    assert credits_svc.skill_balance(speaking_items, features, "writing_grading", NOW) == 0
    assert credits_svc.skill_balance(speaking_items, features, "short_writing_feedback", NOW) == 0

    # Shared package ['writing', 'speaking'] matches total for both skills.
    shared_items = [{"product_id": "p-both", "balance": 80, "usable_from": PAST}]
    assert credits_svc.skill_balances(shared_items, features, NOW) == {"writing": 80, "speaking": 80}

    # Future usable_from excluded; two different-skill entitlements split accurately.
    mixed_items = [
        {"product_id": "p-spk", "balance": 70, "usable_from": PAST},
        {"product_id": "p-wr", "balance": 50, "usable_from": PAST},
        {"product_id": "p-both", "balance": 40, "usable_from": FUTURE},
    ]
    assert credits_svc.skill_balances(mixed_items, features, NOW) == {"writing": 50, "speaking": 70}


def test_skill_hub_credits_speaking_only_not_metered_and_features_error(monkeypatch):
    state = {
        "balance": {
            "total": 120,
            "items": [{"product_id": "p-spk", "product_kind": "online", "balance": 120, "usable_from": PAST}],
        },
        "features": {"p-spk": ["speaking"]},
        "plan": _Plan(True, "entitlement"),
    }

    fake_me = types.ModuleType("routers.me_access")
    fake_me.fetch_credit_balance = lambda _uid: state["balance"]
    monkeypatch.setitem(sys.modules, "routers.me_access", fake_me)
    monkeypatch.setattr(credits_svc, "fetch_product_features", lambda _pids: (
        (_ for _ in ()).throw(state["features"]) if isinstance(state["features"], Exception) else state["features"]
    ))
    monkeypatch.setattr(credits_svc, "charge_plan", lambda _uid, _feat, **_k: state["plan"])

    # Writing hub of a Speaking-only buyer reports total=120, skill_total=0.
    credits_out, degraded = hub._credits_for("u-1", "writing")
    assert degraded is False
    assert credits_out == {"total": 120, "skill_total": 0, "metering": "metered"}
    parsed = StudentSkillHubResponse(
        skill="writing",
        credits=credits_out,
        catalog_href="/writing/dashboard?view=all&tab=prompt-bank",
        history_href="/writing/dashboard?view=all",
    )
    assert parsed.credits is not None
    assert parsed.credits.total == 120
    assert parsed.credits.skill_total == 0

    # Speaking hub sees 120.
    spk_out, spk_deg = hub._credits_for("u-1", "speaking")
    assert spk_deg is False and spk_out == {"total": 120, "skill_total": 120, "metering": "metered"}

    # Legacy class (not_metered) with skill_total=0 stays not_metered.
    state["plan"] = _Plan(False, "legacy_class")
    nm_out, nm_deg = hub._credits_for("u-1", "writing")
    assert nm_deg is False and nm_out == {"total": 120, "skill_total": 0, "metering": "not_metered"}

    # course_products read failure -> degraded, None (never falls back to total).
    state["features"] = RuntimeError("course_products down")

    class _DummyDb:
        pass

    monkeypatch.setattr(hub, "_resume_for", lambda *_a: [])
    monkeypatch.setattr(hub, "_attempts_for", lambda *_a: [])
    monkeypatch.setattr(hub, "_catalog_groups", lambda *_a, **_k: [])
    monkeypatch.setattr(hub, "_history_for", lambda *_a: [])
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (False, [], False))

    async def _no_starters():
        return {"speaking": None, "writing": None, "listening": None, "reading": None}

    monkeypatch.setattr(hub, "_starter_values", _no_starters)
    res = asyncio.run(hub.get_skill_hub_concurrent(lambda: _DummyDb(), "u-1", "writing", now=NOW))
    assert res["credits"] is None
    assert "credits" in res["degraded"]


def test_today_credits_single_skill_multi_skill_and_features_error(monkeypatch):
    monkeypatch.setattr(st, "_credit_metering_on", lambda: True)

    # Single skill (Speaking-only): skill_total=120, total=120.
    monkeypatch.setattr(credits_svc, "fetch_product_features", lambda _pids: {"p-spk": ["speaking"]})
    single = st._build_credits(
        {
            "total": 120,
            "items": [{"product_id": "p-spk", "product_kind": "online", "balance": 120, "usable_from": PAST}],
        },
        NOW,
    )
    assert single is not None
    assert single["total"] == 120
    assert single["skill_total"] == 120
    assert single["by_skill"] == {"writing": 0, "speaking": 120}

    # Multiple skills: skill_total=None, total=120, by_skill populated.
    monkeypatch.setattr(
        credits_svc,
        "fetch_product_features",
        lambda _pids: {"p-spk": ["speaking"], "p-wr": ["writing"]},
    )
    multi = st._build_credits(
        {
            "total": 120,
            "items": [
                {"product_id": "p-spk", "product_kind": "online", "balance": 70, "usable_from": PAST},
                {"product_id": "p-wr", "product_kind": "online", "balance": 50, "usable_from": PAST},
            ],
        },
        NOW,
    )
    assert multi is not None
    assert multi["total"] == 120
    assert multi["skill_total"] is None
    assert multi["by_skill"] == {"writing": 50, "speaking": 70}
    model = StudentTodayResponse(student={"name": "An"}, state="learning", credits=multi)
    assert model.credits is not None and model.credits.total == 120 and model.credits.by_skill == {"writing": 50, "speaking": 70}

    # course_products failure -> Today returns credits=None (no fallback, no "credits" in _DEGRADABLE).
    monkeypatch.setattr(
        credits_svc,
        "fetch_product_features",
        lambda _pids: (_ for _ in ()).throw(RuntimeError("course_products down")),
    )
    failed = st._build_credits(
        {
            "total": 120,
            "items": [{"product_id": "p-spk", "product_kind": "online", "balance": 120, "usable_from": PAST}],
        },
        NOW,
    )
    assert failed is None
    assert "credits" not in st._DEGRADABLE

    # student_tests reuses student_today._credits_for cleanly.
    monkeypatch.setattr(me_access, "fetch_credit_balance", lambda _uid: {
        "total": 120,
        "items": [{"product_id": "p-spk", "product_kind": "online", "balance": 120, "usable_from": PAST}],
    })
    assert student_tests._credits_for("u-1") is None


def test_me_access_build_my_courses_includes_by_skill(monkeypatch):
    from fastapi.testclient import TestClient
    from unittest.mock import AsyncMock
    import main

    items = [
        ent.AccessItem(
            course_id="c-1", product_id="p-spk", kind="online", source="enrollment_order",
            starts_at=NOW - timedelta(days=5), expires_at=NOW + timedelta(days=25), status="active",
            review_mode="ai_instant", features=("speaking",), entitlement_id="e-1",
            product={"id": "p-spk", "slug": "spk", "kind": "online", "title": "Speaking 6.5",
                     "features": ["speaking"], "status": "open"},
        ),
        ent.AccessItem(
            course_id="c-2", product_id="p-wr", kind="online", source="enrollment_order",
            starts_at=NOW - timedelta(days=5), expires_at=NOW + timedelta(days=25), status="active",
            review_mode="ai_instant", features=("writing",), entitlement_id="e-2",
            product={"id": "p-wr", "slug": "wr", "kind": "online", "title": "Writing 6.5",
                     "features": ["writing"], "status": "open"},
        ),
    ]
    balance = {
        "total": 120,
        "items": [
            {"entitlement_id": "e-1", "product_id": "p-spk", "product_kind": "online",
             "balance": 90, "usable_from": PAST},
            {"entitlement_id": "e-2", "product_id": "p-wr", "product_kind": "online",
             "balance": 30, "usable_from": PAST},
            {"entitlement_id": "e-3", "product_id": "p-wr", "product_kind": "online",
             "balance": 40, "usable_from": FUTURE},
        ],
    }
    built = me_access.build_my_courses(items, balance, {}, {}, NOW)
    assert built["credits"] == {
        "total": 120,
        "by_kind": {"online": 120, "class": 0},
        "by_skill": {"writing": 30, "speaking": 90},
    }

    # M1: balance item referencing a product_id absent from `items` must fetch
    # its features from course_products (never silently count as 0).
    missing_balance = {
        "total": 150,
        "items": [
            *balance["items"],
            {"entitlement_id": "e-class", "product_id": "p-class-missing", "product_kind": "class",
             "balance": 30, "usable_from": PAST},
        ],
    }
    # Direct pure call without features_by_product omits by_skill rather than lying with 0.
    pure_missing = me_access.build_my_courses(items, missing_balance, {}, {}, NOW)
    assert "by_skill" not in pure_missing["credits"]

    # Endpoint /api/me/courses resolves missing product_id via fetch_product_features.
    fetched_ids: list[list[str]] = []

    def fake_fetch(pids):
        ids = list(pids)
        fetched_ids.append(ids)
        return {"p-class-missing": ["writing", "speaking"]}

    monkeypatch.setattr(credits_svc, "fetch_product_features", fake_fetch)
    monkeypatch.setattr(me_access, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(
        me_access, "_my_courses_reads",
        lambda _uid: (items, missing_balance, {}, {}, (None, None)),
    )
    monkeypatch.setattr(me_access, "datetime", _FixedClock)
    res = TestClient(main.app).get("/api/me/courses", headers={"Authorization": "Bearer tok"})
    assert res.status_code == 200
    assert fetched_ids == [["p-class-missing"]]
    assert res.json()["credits"] == {
        "total": 150,
        "by_kind": {"online": 120, "class": 30},
        "by_skill": {"writing": 60, "speaking": 120},
    }

    # Lookup error on missing product_id returns 503 rather than wrong zeros.
    monkeypatch.setattr(
        credits_svc, "fetch_product_features",
        lambda _pids: (_ for _ in ()).throw(RuntimeError("course_products down")),
    )
    res_err = TestClient(main.app).get("/api/me/courses", headers={"Authorization": "Bearer tok"})
    assert res_err.status_code == 503
    assert res_err.json()["detail"]["error_code"] == "access_unavailable"
