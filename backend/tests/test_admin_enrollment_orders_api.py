"""COURSEACCESS-0055 G04-T04 — admin enrollment-order API (plan 5.9)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import main
from routers import admin_commerce, site_info
from services import enrollment_orders as eo
from services import learner_email, runtime_flags
from tests._commerce_fake_db import FakeDB
from tests.test_enrollment_orders_api import PRODUCT, _order

AUTH = {"Authorization": "Bearer admin"}
NOW = datetime.now(timezone.utc)
OID = "11111111-2222-3333-4444-555555555555"


@pytest.fixture
def client():
    return TestClient(main.app)


@pytest.fixture
def world(monkeypatch):
    state = {"admin": True}
    order = {**_order("AVER-7K2QXM"), "id": OID}
    db = FakeDB(tables={
        "course_products": [dict(PRODUCT)],
        "entitlements": [{"id": "e1", "expires_at": (NOW + timedelta(days=180)).isoformat()}],
        "enrollment_orders": [order],
        "enrollment_order_events": [
            {"id": 1, "order_id": OID, "from_status": None, "to_status": "awaiting_transfer", "action": "create",
             "actor_id": "u1", "actor_kind": "learner", "note": None, "created_at": NOW.isoformat()}],
        "users": [{"id": "u1", "email": "minhanh@example.com", "display_name": "Minh Anh"}],
    })

    def confirm(params):
        row = next((o for o in db.tables["enrollment_orders"] if o["id"] == params["p_order_id"]), None)
        if row is None:
            return {"status": "not_found"}
        if row["status"] == "confirmed":
            return {"status": "already_confirmed", "entitlement_id": "e1", "credits_granted": 40,
                    "reopened": False}
        if row["status"] == "cancelled" or (row["status"] == "expired" and not params["p_allow_expired"]):
            return {"status": "invalid_transition", "order_status": row["status"]}
        reopened = row["status"] == "expired"
        row.update(status="confirmed", entitlement_id="e1", confirmed_at=NOW.isoformat())
        return {"status": "confirmed", "entitlement_id": "e1", "starts_at": NOW.isoformat(),
                "expires_at": (NOW + timedelta(days=180)).isoformat(), "credits_expire_at": None,
                "credits_granted": 40, "reopened": reopened, "renews_entitlement_id": None}

    def admin_action(params):
        row = next((o for o in db.tables["enrollment_orders"] if o["id"] == params["p_order_id"]), None)
        if row is None:
            return {"status": "not_found"}
        if row["status"] not in eo.OPEN_STATUSES:
            return {"status": "invalid_transition", "order_status": row["status"]}
        if params["p_action"] == "request_info":
            row.update(status="needs_info", info_kind=params["p_reason"], admin_message=params["p_message"],
                       supplement_by=params["p_supplement_by"], received_vnd=params["p_received_vnd"])
        else:
            row.update(status="cancelled", cancelled_by="admin-1", cancel_reason=params["p_message"])
        return {"status": "ok", "order": row}

    state["lifecycle"] = []

    def lifecycle(params):
        state["lifecycle"].append(params)
        return state.get("lifecycle_answer", {"closed": 0, "carried": 0, "carry_expired": 0})

    db.handlers = {"fn_enrollment_order_confirm": confirm, "fn_enrollment_order_admin_action": admin_action,
                   "fn_credit_expire_entitlements": lifecycle}
    runtime_flags.clear_cache()
    for module in (eo, admin_commerce, runtime_flags):
        monkeypatch.setattr(module, "supabase_admin", db)

    async def require_admin(authorization):
        if not state["admin"]:
            raise HTTPException(403, "Chỉ admin mới truy cập được.")
        return {"id": "admin-1"}

    monkeypatch.setattr(admin_commerce, "require_admin", AsyncMock(side_effect=require_admin))
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_ACCOUNT_NO", "0123456789")
    monkeypatch.setattr(eo.settings, "CREDIT_CARRY_VALID_DAYS", 60)
    monkeypatch.setattr(eo.settings, "CREDIT_CARRY_PERCENT", 100)
    monkeypatch.setattr(eo.settings, "ENROLL_SUPPLEMENT_HOURS", 72)
    state["db"], state["order"] = db, order
    return state


def test_every_route_needs_an_admin_and_touches_no_data(client, world):
    world["admin"] = False
    calls = [("get", "/admin/enrollment-orders", None), ("get", "/admin/enrollment-orders/counts", None),
             ("get", f"/admin/enrollment-orders/{OID}", None),
             ("post", f"/admin/enrollment-orders/{OID}/confirm", {}),
             ("post", f"/admin/enrollment-orders/{OID}/request-info",
              {"info_kind": "other", "message": "Bổ sung giúp"}),
             ("post", f"/admin/enrollment-orders/{OID}/cancel",
              {"message": "Trùng đơn", "confirm_order_code": "AVER-7K2QXM"})]
    for method, path, body in calls:
        res = getattr(client, method)(path, headers=AUTH, **({"json": body} if body is not None else {}))
        assert res.status_code == 403, path
    assert world["db"].calls == [] and world["db"].rpcs == []


def test_list_with_user_and_search_by_code_without_the_dash(client, world):
    items = client.get("/admin/enrollment-orders", headers=AUTH).json()["items"]
    assert items[0]["id"] == OID and items[0]["user"]["email"] == "minhanh@example.com"
    for q in ("AVER-7K2QXM", "aver7k2qxm", "AVER 7K2QXM"):
        found = client.get("/admin/enrollment-orders", params={"q": q}, headers=AUTH).json()["items"]
        assert [o["order_code"] for o in found] == ["AVER-7K2QXM"], q
    assert client.get("/admin/enrollment-orders", params={"q": "Minhanh@Example.com"},
                      headers=AUTH).json()["items"][0]["id"] == OID
    assert client.get("/admin/enrollment-orders", params={"q": "nobody@example.com"},
                      headers=AUTH).json()["items"] == []
    assert client.get("/admin/enrollment-orders", params={"status": "confirmed"},
                      headers=AUTH).json()["items"] == []


def test_email_search_treats_like_wildcards_as_text(client, world):
    # % and _ in the admin's search box are characters, not ILIKE wildcards.
    for q in ("%@example.com", "minhanh@example.co_", "m_nhanh@example.com", "%"):
        found = client.get("/admin/enrollment-orders", params={"q": q}, headers=AUTH).json()["items"]
        assert found == [], q
    world["db"].tables["users"].append({"id": "u2", "email": "a_b@example.com", "display_name": None})
    assert admin_commerce._user_ids_by_email("A_B@example.com") == ["u2"]
    assert admin_commerce._like_literal("50%_off\\x") == "50\\%\\_off\\\\x"


def test_late_filter_and_counts(client, world):
    world["order"].update(status="expired", late_transfer_reported_at=NOW.isoformat())
    world["db"].tables["enrollment_orders"].append({**_order("AVER-BBBBBB", status="expired"),
                                                    "id": "99999999-2222-3333-4444-555555555555"})
    late = client.get("/admin/enrollment-orders", params={"late": 1}, headers=AUTH).json()["items"]
    assert [o["order_code"] for o in late] == ["AVER-7K2QXM"]
    counts = client.get("/admin/enrollment-orders/counts", headers=AUTH).json()
    assert counts["expired"] == 2 and counts["expired_late_reported"] == 1 and counts["confirmed"] == 0
    assert counts["emails_stuck"] == 0 and counts["emails_stuck_lookup_failed"] is False
    assert counts["orders_overdue"] == 0 and counts["orders_overdue_lookup_failed"] is False
    assert set(counts) == set(eo.STATUSES) | {
        "expired_late_reported",
        "emails_stuck",
        "emails_stuck_lookup_failed",
        "orders_overdue",
        "orders_overdue_lookup_failed",
    }


def test_detail_has_events_and_the_other_open_order(client, world):
    world["db"].tables["enrollment_orders"].append({**_order("AVER-BBBBBB"),
                                                    "id": "99999999-2222-3333-4444-555555555555"})
    detail = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()
    assert detail["events"][0]["action"] == "create" and detail["events"][0]["actor_kind"] == "learner"
    assert detail["other_open_order_code"] == "AVER-BBBBBB"
    missing = client.get("/admin/enrollment-orders/00000000-0000-0000-0000-000000000000", headers=AUTH)
    assert missing.status_code == 404


def test_confirm_grants_and_runs_the_lifecycle_with_server_values(client, world):
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm",
                      json={"note": "Đã nhận đủ", "received_vnd": 1990000}, headers=AUTH)
    body = res.json()
    assert res.status_code == 200 and body["status"] == "confirmed" and body["credits_granted"] == 40
    assert body["order"]["status"] == "confirmed" and body["order"]["entitlement_expires_at"]
    assert body["entitlement"]["id"] == "e1" and body["reopened"] is False
    name, params = next(r for r in world["db"].rpcs if r[0] == "fn_enrollment_order_confirm")
    assert params["p_carry_window_days"] == 60 and params["p_admin_id"] == "admin-1"
    assert params["p_received_vnd"] == 1990000 and params["p_allow_expired"] is False
    assert world["lifecycle"] == [{"p_user_id": "u1", "p_limit": 100, "p_carry_percent": 100,
                                   "p_carry_valid_days": 60}]
    again = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH).json()
    assert again["status"] == "already_confirmed" and len(world["lifecycle"]) == 1


def test_confirm_lifecycle_ignores_body_fields(client, world):
    """SA-2335-R7-C2: nothing from the body reaches fn_credit_expire_entitlements."""
    client.post(f"/admin/enrollment-orders/{OID}/confirm",
                json={"p_user_id": "evil", "p_carry_percent": 0, "user_id": "evil"}, headers=AUTH)
    assert world["lifecycle"][0]["p_user_id"] == "u1" and world["lifecycle"][0]["p_carry_percent"] == 100


def test_confirm_missing_lifecycle_function_is_skipped(client, world):
    world["db"].handlers["fn_credit_expire_entitlements"] = \
        lambda p: APIError({"code": "PGRST202", "message": "Could not find the function"})
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH)
    assert res.status_code == 200 and res.json()["status"] == "confirmed"


def test_confirm_an_expired_order_needs_allow_expired_and_reopens(client, world):
    world["order"]["status"] = "expired"
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH)
    assert res.status_code == 409 and res.json()["detail"]["error_code"] == "invalid_transition"
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={"allow_expired": True}, headers=AUTH)
    assert res.json()["reopened"] is True


@pytest.mark.parametrize("answer,status,code", [
    ({"status": "has_open_order"}, 409, "has_open_order"),
    ({"status": "account_suspended"}, 409, "account_suspended"),
    ({"status": "not_found"}, 404, "order_not_found"),
    (APIError({"code": "22023", "message": "order_confirm_overpaid_needs_note"}), 422, "note_required"),
    (APIError({"code": "22023", "message": "order_confirm_invalid_argument"}), 422, "invalid_argument"),
    (APIError({"code": "57014", "message": "canceling statement"}), 503, "orders_unavailable"),
])
def test_confirm_answers(client, world, answer, status, code):
    world["db"].handlers["fn_enrollment_order_confirm"] = lambda p: answer
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH)
    assert (res.status_code, res.json()["detail"]["error_code"]) == (status, code)
    assert world["lifecycle"] == []


def test_request_info_defaults_the_deadline_and_checks_underpaid(client, world):
    # The route takes "now" while it runs; bracket that moment instead of the
    # module-load NOW, which can be minutes old in a full suite run.
    before = datetime.now(timezone.utc)
    res = client.post(f"/admin/enrollment-orders/{OID}/request-info",
                      json={"info_kind": "not_found", "message": "Chưa thấy khoản chuyển"}, headers=AUTH)
    assert res.status_code == 200 and res.json()["order"]["status"] == "needs_info"
    params = world["db"].rpcs[-1][1]
    after = datetime.now(timezone.utc)
    deadline = datetime.fromisoformat(params["p_supplement_by"])
    assert before + timedelta(hours=72) <= deadline <= after + timedelta(hours=72)
    world["order"]["status"] = "awaiting_transfer"
    res = client.post(f"/admin/enrollment-orders/{OID}/request-info",
                      json={"info_kind": "underpaid", "message": "Thiếu tiền"}, headers=AUTH)
    assert res.status_code == 422 and res.json()["detail"]["error_code"] == "received_required"
    past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    res = client.post(f"/admin/enrollment-orders/{OID}/request-info",
                      json={"info_kind": "other", "message": "abc", "supplement_by": past}, headers=AUTH)
    assert res.status_code == 422 and res.json()["detail"]["error_code"] == "invalid_supplement_by"
    assert client.post(f"/admin/enrollment-orders/{OID}/request-info",
                       json={"info_kind": "refund", "message": "abc"}, headers=AUTH).status_code == 422


def test_cancel_requires_typing_the_order_code(client, world):
    res = client.post(f"/admin/enrollment-orders/{OID}/cancel",
                      json={"message": "Trùng đơn", "confirm_order_code": "AVER-AAAAAA"}, headers=AUTH)
    assert res.status_code == 422 and res.json()["detail"]["error_code"] == "order_code_mismatch"
    assert world["db"].rpcs == []
    res = client.post(f"/admin/enrollment-orders/{OID}/cancel",
                      json={"message": "Trùng đơn", "confirm_order_code": "aver7k2qxm"}, headers=AUTH)
    order = res.json()["order"]
    assert (order["status"], order["cancel_reason"], order["cancel_note"]) == ("cancelled", "admin", "Trùng đơn")
    again = client.post(f"/admin/enrollment-orders/{OID}/cancel",
                        json={"message": "Trùng đơn", "confirm_order_code": "AVER-7K2QXM"}, headers=AUTH)
    assert again.status_code == 409


def test_invalid_body_is_422_before_the_admin_check(client, world):
    world["admin"] = False
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={"received_vnd": -1}, headers=AUTH)
    assert res.status_code == 422 and world["db"].rpcs == []


def test_detail_emails_shape_sanitization_isolation_and_no_pii(client, world):
    other_oid = "99999999-2222-3333-4444-555555555555"
    # 1) Empty outbox -> emails == [], emails_lookup_failed is False.
    empty_detail = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()
    assert empty_detail["emails"] == []
    assert empty_detail["emails_lookup_failed"] is False

    # 2) Populate outbox rows for OID, another order, a prefix-collision decoy, and a course_open_alert.
    t1 = (NOW - timedelta(minutes=10)).isoformat()
    t2 = (NOW - timedelta(minutes=5)).isoformat()
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "m1",
            "user_id": "u1",
            "to_email": None,
            "template": "order_created",
            "dedupe_key": f"order:{OID}:created",
            "payload": {"order_code": "AVER-7K2QXM", "secret_token": "DO-NOT-LEAK"},
            "status": "sent",
            "attempts": 1,
            "last_error_code": None,
            "created_at": t1,
            "sent_at": t1,
            "next_attempt_at": t1,
        },
        {
            "id": "m2",
            "user_id": "u1",
            "to_email": "leak-email@example.com",
            "template": "order_pay_reminder",
            "dedupe_key": f"order:{OID}:pay_reminder",
            "payload": {"order_code": "AVER-7K2QXM"},
            "status": "failed",
            "attempts": 5,
            "last_error_code": "Resend rejected leak-email@example.com: 422",
            "created_at": t2,
            "sent_at": None,
            "next_attempt_at": t2,
        },
        {
            "id": "m3",
            "user_id": "u1",
            "to_email": None,
            "template": "order_confirmed",
            "dedupe_key": f"order:{OID}:confirmed",
            "payload": {"order_code": "AVER-7K2QXM"},
            "status": "skipped",
            "attempts": 0,
            "last_error_code": "sender_unconfigured",
            "created_at": NOW.isoformat(),
            "sent_at": None,
            "next_attempt_at": NOW.isoformat(),
        },
        {
            "id": "m-other-order",
            "user_id": "u2",
            "to_email": None,
            "template": "order_created",
            "dedupe_key": f"order:{other_oid}:created",
            "payload": {},
            "status": "sent",
            "attempts": 1,
            "last_error_code": None,
            "created_at": t1,
            "sent_at": t1,
            "next_attempt_at": t1,
        },
        {
            "id": "m-prefix-decoy",
            "user_id": "u2",
            "to_email": None,
            "template": "order_created",
            "dedupe_key": f"order:{OID}extra:created",
            "payload": {},
            "status": "sent",
            "attempts": 1,
            "last_error_code": None,
            "created_at": t1,
            "sent_at": t1,
            "next_attempt_at": t1,
        },
        {
            "id": "m-open-alert",
            "user_id": None,
            "to_email": "guest-alert@example.com",
            "template": "course_open_alert",
            "dedupe_key": "open_alert:alert-1",
            "payload": {},
            "status": "failed",
            "attempts": 5,
            "last_error_code": "template_missing",
            "created_at": t1,
            "sent_at": None,
            "next_attempt_at": t1,
        },
    ]

    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert body["emails_lookup_failed"] is False
    assert len(body["emails"]) == 3
    assert [e["template"] for e in body["emails"]] == [
        "order_created",
        "order_pay_reminder",
        "order_confirmed",
    ]
    expected_keys = {
        "template",
        "status",
        "attempts",
        "last_error_code",
        "created_at",
        "sent_at",
        "next_attempt_at",
    }
    for row in body["emails"]:
        assert set(row) == expected_keys
        assert "to_email" not in row
        assert "payload" not in row
        assert "user_id" not in row
    assert body["emails"][0]["last_error_code"] is None
    assert body["emails"][1]["last_error_code"] == "other"
    assert body["emails"][2]["last_error_code"] == "sender_unconfigured"
    assert "leak-email@example.com" not in res.text
    assert "DO-NOT-LEAK" not in res.text
    assert "guest-alert@example.com" not in res.text


def test_detail_outbox_read_failure_returns_200_with_null_and_lookup_failed_flag(client, world):
    world["db"].broken.add("learner_email_outbox")
    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert body["id"] == OID
    assert body["emails"] is None
    assert body["emails_lookup_failed"] is True


def test_counts_emails_stuck_three_states_excludes_no_longer_applies_and_non_order_mail(client, world):
    now = datetime.now(timezone.utc)
    world["db"].tables["learner_email_outbox"] = [
        # Stuck 1: failed order email -> COUNTED
        {
            "id": "s1",
            "template": "order_created",
            "dedupe_key": f"order:{OID}:created",
            "status": "failed",
            "attempts": 5,
            "last_error_code": "attempts_exhausted",
            "next_attempt_at": now.isoformat(),
        },
        # Stuck 2a: skipped order email with sender_unconfigured -> COUNTED
        {
            "id": "s2a",
            "template": "order_confirmed",
            "dedupe_key": f"order:{OID}:confirmed",
            "status": "skipped",
            "attempts": 1,
            "last_error_code": "sender_unconfigured",
            "next_attempt_at": now.isoformat(),
        },
        # Stuck 2b: skipped order email with NULL last_error_code -> COUNTED
        {
            "id": "s2b",
            "template": "order_needs_info",
            "dedupe_key": f"order:{OID}:needs_info:1",
            "status": "skipped",
            "attempts": 1,
            "last_error_code": None,
            "next_attempt_at": now.isoformat(),
        },
        # Benign skip: no_longer_applies -> NOT counted
        {
            "id": "b1",
            "template": "order_pay_reminder",
            "dedupe_key": f"order:{OID}:pay_reminder",
            "status": "skipped",
            "attempts": 1,
            "last_error_code": "no_longer_applies",
            "next_attempt_at": now.isoformat(),
        },
        # Stuck 3: pending > 30 min overdue -> COUNTED
        {
            "id": "s3",
            "template": "order_created",
            "dedupe_key": "order:22222222-2222-3333-4444-555555555555:created",
            "status": "pending",
            "attempts": 2,
            "last_error_code": "resend_503",
            "next_attempt_at": (now - timedelta(minutes=31)).isoformat(),
        },
        # Fresh pending (< 30 min) -> NOT counted
        {
            "id": "b2",
            "template": "order_created",
            "dedupe_key": "order:33333333-2222-3333-4444-555555555555:created",
            "status": "pending",
            "attempts": 0,
            "last_error_code": None,
            "next_attempt_at": (now - timedelta(minutes=10)).isoformat(),
        },
        # Sent order email -> NOT counted
        {
            "id": "b3",
            "template": "order_created",
            "dedupe_key": "order:44444444-2222-3333-4444-555555555555:created",
            "status": "sent",
            "attempts": 1,
            "last_error_code": None,
            "next_attempt_at": (now - timedelta(hours=2)).isoformat(),
        },
        # Failed course_open_alert (non-order dedupe_key) -> NOT counted
        {
            "id": "b4",
            "template": "course_open_alert",
            "dedupe_key": "open_alert:alert-99",
            "status": "failed",
            "attempts": 5,
            "last_error_code": "attempts_exhausted",
            "next_attempt_at": (now - timedelta(hours=2)).isoformat(),
        },
    ]

    counts = client.get("/admin/enrollment-orders/counts", headers=AUTH).json()
    assert counts["emails_stuck"] == 4
    assert counts["emails_stuck_lookup_failed"] is False


def test_counts_orders_overdue_16m_and_excludes_reported_or_needs_info(client, world):
    now = datetime.now(timezone.utc)
    # Initial order in `world` is awaiting_transfer with pay_by in the future -> not overdue.
    world["order"]["pay_by"] = (now + timedelta(hours=12)).isoformat()
    world["db"].tables["enrollment_orders"].extend([
        # Overdue by 16 min in awaiting_transfer -> COUNTED
        {
            **_order("AVER-OVER16", status="awaiting_transfer"),
            "id": "22222222-2222-3333-4444-555555555555",
            "pay_by": (now - timedelta(minutes=16)).isoformat(),
        },
        # Past pay_by by only 10 min (< 15 min grace) -> NOT counted
        {
            **_order("AVER-OVER10", status="awaiting_transfer"),
            "id": "33333333-2222-3333-4444-555555555555",
            "pay_by": (now - timedelta(minutes=10)).isoformat(),
        },
        # transfer_reported past pay_by by 2 hours -> NOT counted
        {
            **_order("AVER-REP120", status="transfer_reported"),
            "id": "44444444-2222-3333-4444-555555555555",
            "pay_by": (now - timedelta(hours=2)).isoformat(),
        },
        # needs_info past pay_by by 2 hours -> NOT counted
        {
            **_order("AVER-INF120", status="needs_info"),
            "id": "55555555-2222-3333-4444-555555555555",
            "pay_by": (now - timedelta(hours=2)).isoformat(),
        },
    ])

    counts = client.get("/admin/enrollment-orders/counts", headers=AUTH).json()
    assert counts["orders_overdue"] == 1
    assert counts["orders_overdue_lookup_failed"] is False
    assert counts["awaiting_transfer"] == 3
    assert counts["transfer_reported"] == 1
    assert counts["needs_info"] == 1


def test_counts_isolated_lookup_failures_keep_other_counts_intact(client, world, monkeypatch):
    # 1) Outbox broken -> emails_stuck is None + flag True; status & orders_overdue counts intact.
    world["db"].broken.add("learner_email_outbox")
    res = client.get("/admin/enrollment-orders/counts", headers=AUTH)
    assert res.status_code == 200
    counts = res.json()
    assert counts["emails_stuck"] is None
    assert counts["emails_stuck_lookup_failed"] is True
    assert counts["awaiting_transfer"] == 1
    assert counts["orders_overdue"] == 0
    assert counts["orders_overdue_lookup_failed"] is False

    # 2) Overdue lookup broken -> orders_overdue is None + flag True; status & emails_stuck counts intact.
    world["db"].broken.clear()
    monkeypatch.setattr(admin_commerce, "_count_orders_overdue", lambda _now: (_ for _ in ()).throw(RuntimeError("boom")))
    res2 = client.get("/admin/enrollment-orders/counts", headers=AUTH)
    assert res2.status_code == 200
    counts2 = res2.json()
    assert counts2["orders_overdue"] is None
    assert counts2["orders_overdue_lookup_failed"] is True
    assert counts2["awaiting_transfer"] == 1
    assert counts2["emails_stuck"] == 0
    assert counts2["emails_stuck_lookup_failed"] is False


_ORDER_SETTINGS = {"ENROLLMENT_PAY_HOURS": 48, "ENROLL_BANK_BIN": "970436", "ENROLL_BANK_NAME": "VCB",
                   "ENROLL_BANK_ACCOUNT_NO": "0123456789", "ENROLL_BANK_ACCOUNT_NAME": "AVER"}


def _ready_config(monkeypatch):
    for name, value in _ORDER_SETTINGS.items():
        monkeypatch.setattr(eo.settings, name, value)
    monkeypatch.setenv("RESEND_API_KEY", "re_test")
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_FROM", "Aver <noreply@averlearning.com>")
    monkeypatch.setattr(learner_email.settings, "PUBLIC_SITE_URL", "https://averlearning.com")


def _set_flag(world, enabled):
    world["db"].tables["runtime_flags"] = [{"key": "enrollment_orders", "enabled": enabled}]
    runtime_flags.clear_cache()


def _config_status(client):
    res = client.get("/admin/enrollment-orders", headers=AUTH)
    assert res.status_code == 200
    return res.json()["config_status"]


def test_list_config_status_ready_paused_missing_and_flag_outage(client, world, monkeypatch):
    _ready_config(monkeypatch)
    _set_flag(world, True)
    assert _config_status(client) == {"orders_enabled": True, "orders_missing": [], "email_missing": [],
                                      "site_url_problem": None}

    _set_flag(world, False)
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_ACCOUNT_NO", "")
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_NAME", "  ")
    status = _config_status(client)
    assert status["orders_enabled"] is False
    assert status["orders_missing"] == ["ENROLL_BANK_NAME", "ENROLL_BANK_ACCOUNT_NO"]

    world["db"].broken.add("runtime_flags")
    runtime_flags.clear_cache()
    assert _config_status(client)["orders_enabled"] is None


def test_list_config_status_email_vars_site_url_and_never_leaks_values(client, world, monkeypatch):
    _ready_config(monkeypatch)
    _set_flag(world, True)

    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_FROM", "")
    assert _config_status(client)["email_missing"] == ["RESEND_API_KEY", "LEARNER_EMAIL_FROM"]

    monkeypatch.setattr(learner_email.settings, "PUBLIC_SITE_URL", "")
    assert _config_status(client)["site_url_problem"] == "missing"
    monkeypatch.setattr(learner_email.settings, "PUBLIC_SITE_URL", "http://averlearning.com")
    assert _config_status(client)["site_url_problem"] == "invalid"

    # Learner-email variables never close orders on the public site info.
    site_info._cache.clear()
    info = client.get("/api/public/site-info")
    assert info.status_code == 200
    assert info.json()["orders_open"] is True

    sentinels = {"ENROLL_BANK_BIN": "sentinel-bin-111", "ENROLL_BANK_NAME": "sentinel-bank-name-222",
                 "ENROLL_BANK_ACCOUNT_NO": "sentinel-acct-no-333",
                 "ENROLL_BANK_ACCOUNT_NAME": "sentinel-acct-name-444"}
    for name, value in sentinels.items():
        monkeypatch.setattr(eo.settings, name, value)
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_FROM", "sentinel-from@sentinel.internal")
    monkeypatch.setattr(learner_email.settings, "PUBLIC_SITE_URL", "http://sentinel-public-url.internal")
    monkeypatch.setenv("RESEND_API_KEY", "re_sentinel_secret_key_999")
    res = client.get("/admin/enrollment-orders", headers=AUTH)
    assert res.status_code == 200
    config_json = repr(res.json()["config_status"])
    all_sentinels = [*sentinels.values(), "sentinel-from@sentinel.internal", "sentinel-public-url.internal",
                     "re_sentinel_secret_key_999"]
    for value in all_sentinels:
        assert value not in config_json
    for mail_secret in ("sentinel-from@sentinel.internal", "sentinel-public-url.internal",
                        "re_sentinel_secret_key_999"):
        assert mail_secret not in res.text
    empty_res = client.get("/admin/enrollment-orders", params={"status": "confirmed"}, headers=AUTH)
    assert empty_res.status_code == 200
    for value in all_sentinels:
        assert value not in empty_res.text
