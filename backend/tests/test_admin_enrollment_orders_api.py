"""COURSEACCESS-0055 G04-T04 — admin enrollment-order API (plan 5.9)."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import main
from routers import admin_commerce, site_info
from services import enrollment_orders as eo
from services import learner_email, runtime_flags
from services.learner_email import OPEN_ALERT_SKIPS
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
    assert counts["today"] == {
        "confirmed": 0,
        "tuition_vnd_sum": 0,
        "received_vnd_sum": 0,
        "received_missing": 0,
        "open": 0,
    }
    assert counts["today_lookup_failed"] is False
    assert counts["window_summary"]["days"] == 7
    assert counts["window_summary"]["channels"] is None
    assert set(counts) == set(eo.STATUSES) | {
        "expired_late_reported",
        "emails_stuck",
        "emails_stuck_lookup_failed",
        "orders_overdue",
        "orders_overdue_lookup_failed",
        "today",
        "today_lookup_failed",
        "open_alerts_waiting",
        "open_alerts_unsent_after_open",
        "open_alerts_lookup_failed",
        "window_summary",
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


def _break_reload(world, monkeypatch, failure):
    """Fail only the re-read that follows the RPC, as a dropped connection would."""
    if failure == "gone":
        monkeypatch.setattr(admin_commerce, "fetch_order", lambda order_id: None)
    elif failure == "read_error":
        def fetch(order_id):
            raise RuntimeError("connection lost")
        monkeypatch.setattr(admin_commerce, "fetch_order", fetch)
    else:
        def views(orders):
            raise RuntimeError("connection lost")
        monkeypatch.setattr(admin_commerce, "_admin_views", views)


@pytest.mark.parametrize("failure", ["gone", "read_error", "view_error"])
def test_confirm_stays_a_success_when_the_order_cannot_be_reloaded(client, world, monkeypatch, caplog, failure):
    _break_reload(world, monkeypatch, failure)
    with caplog.at_level("WARNING"):
        first = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH)
        again = client.post(f"/admin/enrollment-orders/{OID}/confirm", json={}, headers=AUTH)
    assert first.status_code == 200 and again.status_code == 200
    body = first.json()
    assert body["status"] == "confirmed" and body["order"] is None
    assert body["entitlement"]["id"] == "e1" and body["entitlement"]["expires_at"]
    assert body["credits_granted"] == 40
    assert again.json()["status"] == "already_confirmed" and again.json()["order"] is None
    assert world["order"]["status"] == "confirmed" and len(world["lifecycle"]) == 1
    assert caplog.text.count("order reload failed") == 2
    for private in (OID, "AVER-7K2QXM", "minhanh@example.com", "Minh Anh"):
        assert private not in caplog.text


@pytest.mark.parametrize("failure,status", [("gone", 404), ("read_error", 503)])
def test_request_info_and_cancel_still_report_a_failed_reload(client, world, monkeypatch, failure, status):
    real = admin_commerce.fetch_order
    rpcs = world["db"].rpcs

    def fetch(order_id):
        if not rpcs:  # cancel reads the order once before its RPC
            return real(order_id)
        if failure == "gone":
            return None
        raise RuntimeError("connection lost")

    monkeypatch.setattr(admin_commerce, "fetch_order", fetch)
    res = client.post(f"/admin/enrollment-orders/{OID}/request-info",
                      json={"info_kind": "not_found", "message": "Chưa thấy khoản chuyển"}, headers=AUTH)
    assert res.status_code == status
    rpcs.clear()
    res = client.post(f"/admin/enrollment-orders/{OID}/cancel",
                      json={"message": "Trùng đơn", "confirm_order_code": "AVER-7K2QXM"}, headers=AUTH)
    assert res.status_code == status and [name for name, _ in rpcs] == ["fn_enrollment_order_admin_action"]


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
    assert counts2["today"]["open"] == 1
    assert counts2["today_lookup_failed"] is False


def test_counts_today_lookup_failure_isolated(client, world, monkeypatch):
    monkeypatch.setattr(
        admin_commerce,
        "_today_summary",
        lambda _now, _open: (_ for _ in ()).throw(RuntimeError("today boom")),
    )
    res = client.get("/admin/enrollment-orders/counts", headers=AUTH)
    assert res.status_code == 200
    counts = res.json()
    assert counts["today"] is None
    assert counts["today_lookup_failed"] is True
    assert counts["awaiting_transfer"] == 1
    assert counts["emails_stuck"] == 0
    assert counts["emails_stuck_lookup_failed"] is False
    assert counts["orders_overdue"] == 0
    assert counts["orders_overdue_lookup_failed"] is False


def test_confirmed_date_range_vn_boundaries_implicit_confirmed_and_search(client, world):
    # Remove the default awaiting_transfer order and populate boundary cases around 2026-12-18 (VN, +07:00).
    world["db"].tables["enrollment_orders"] = [
        # 2026-12-17 23:59:59 +07:00 (= 2026-12-17T16:59:59Z) -> excluded before start of 2026-12-18 VN
        {
            **_order("AVER-PREV99", status="confirmed"),
            "id": "10000000-2222-3333-4444-555555555555",
            "confirmed_at": "2026-12-17T16:59:59+00:00",
            "created_at": "2026-12-17T16:00:00+00:00",
        },
        # 2026-12-18 00:00:00 +07:00 (= 2026-12-17T17:00:00Z) -> INCLUDED (exact start boundary)
        {
            **_order("AVER-START7", status="confirmed"),
            "id": "20000000-2222-3333-4444-555555555555",
            "confirmed_at": "2026-12-17T17:00:00+00:00",
            "created_at": "2026-12-17T17:00:00+00:00",
        },
        # 2026-12-18 23:59:59 +07:00 (= 2026-12-18T16:59:59Z) -> INCLUDED (inclusive end-of-day boundary)
        {
            **_order("AVER-END999", status="confirmed"),
            "id": "30000000-2222-3333-4444-555555555555",
            "confirmed_at": "2026-12-18T23:59:59+07:00",
            "created_at": "2026-12-18T16:00:00+00:00",
        },
        # 2026-12-19 00:00:00 +07:00 (= 2026-12-18T17:00:00Z) -> excluded (start of next VN day)
        {
            **_order("AVER-NEXT22", status="confirmed"),
            "id": "40000000-2222-3333-4444-555555555555",
            "confirmed_at": "2026-12-18T17:00:00+00:00",
            "created_at": "2026-12-18T17:00:00+00:00",
        },
        # Unconfirmed order inside window -> excluded by implicit status=confirmed
        {
            **_order("AVER-UNCNF2", status="awaiting_transfer"),
            "id": "50000000-2222-3333-4444-555555555555",
            "confirmed_at": "2026-12-18T05:00:00+00:00",
            "created_at": "2026-12-18T05:00:00+00:00",
        },
    ]

    res = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-12-18", "confirmed_to": "2026-12-18"},
        headers=AUTH,
    )
    assert res.status_code == 200
    codes = [item["order_code"] for item in res.json()["items"]]
    assert codes == ["AVER-END999", "AVER-START7"]

    # Explicit status=confirmed is compatible with date range, as is q filter.
    res_explicit = client.get(
        "/admin/enrollment-orders",
        params={
            "confirmed_from": "2026-12-18",
            "confirmed_to": "2026-12-18",
            "status": "confirmed",
            "q": "averstart7",
        },
        headers=AUTH,
    )
    assert res_explicit.status_code == 200
    assert [item["order_code"] for item in res_explicit.json()["items"]] == ["AVER-START7"]


def test_confirmed_date_range_validation_422_cases(client, world):
    # 1) confirmed_from > confirmed_to -> 422
    r_reversed = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-12-19", "confirmed_to": "2026-12-18"},
        headers=AUTH,
    )
    assert r_reversed.status_code == 422
    assert r_reversed.json()["detail"]["error_code"] == "invalid_date_range"

    # 2) span > 92 days -> 422 (while 92 days is 200)
    r_92 = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-01-01", "confirmed_to": "2026-04-03"},
        headers=AUTH,
    )
    assert r_92.status_code == 200

    r_93 = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-01-01", "confirmed_to": "2026-04-04"},
        headers=AUTH,
    )
    assert r_93.status_code == 422
    assert r_93.json()["detail"]["error_code"] == "invalid_date_range"

    # 3) status != 'confirmed' with date range -> 422
    for bad_status in ("awaiting_transfer", "transfer_reported", "needs_info", "expired", "cancelled"):
        r_status = client.get(
            "/admin/enrollment-orders",
            params={
                "confirmed_from": "2026-12-18",
                "confirmed_to": "2026-12-18",
                "status": bad_status,
            },
            headers=AUTH,
        )
        assert r_status.status_code == 422, bad_status
        assert r_status.json()["detail"]["error_code"] == "conflicting_filters"

    # 4) late=true with date range -> 422
    r_late = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-12-18", "confirmed_to": "2026-12-18", "late": "true"},
        headers=AUTH,
    )
    assert r_late.status_code == 422
    assert r_late.json()["detail"]["error_code"] == "conflicting_filters"

    # 5) Single-sided date bound -> 422
    r_half_from = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_from": "2026-12-18"},
        headers=AUTH,
    )
    assert r_half_from.status_code == 422
    assert r_half_from.json()["detail"]["error_code"] == "invalid_date_range"

    r_half_to = client.get(
        "/admin/enrollment-orders",
        params={"confirmed_to": "2026-12-18"},
        headers=AUTH,
    )
    assert r_half_to.status_code == 422
    assert r_half_to.json()["detail"]["error_code"] == "invalid_date_range"


def test_counts_today_summary_received_missing_open_and_multipage_sum(client, world, monkeypatch):
    vn_today = datetime.now(timezone.utc).astimezone(admin_commerce.VN_TZ).date()
    start_vn = datetime.combine(vn_today, time(0, 0, 0), admin_commerce.VN_TZ)
    end_vn = datetime.combine(vn_today, time(23, 59, 59), admin_commerce.VN_TZ)
    prev_vn = start_vn - timedelta(seconds=1)
    next_vn = datetime.combine(vn_today + timedelta(days=1), time(0, 0, 0), admin_commerce.VN_TZ)

    # Force multi-page reading across 5 confirmed orders today (_PAGE=2 -> 3 pages).
    monkeypatch.setattr(admin_commerce, "_PAGE", 2)
    world["db"].max_rows = 2

    world["db"].tables["enrollment_orders"] = [
        # 5 confirmed orders today (VN): 2 have received_vnd=None, 1 has explicit 0, 2 have positive amounts.
        {
            **_order("AVER-TDAY01", status="confirmed"),
            "id": "01000000-2222-3333-4444-555555555555",
            "tuition_vnd": 1_990_000,
            "received_vnd": 1_990_000,
            "confirmed_at": start_vn.astimezone(timezone.utc).isoformat(),
        },
        {
            **_order("AVER-TDAY02", status="confirmed"),
            "id": "02000000-2222-3333-4444-555555555555",
            "tuition_vnd": 1_990_000,
            "received_vnd": None,
            "confirmed_at": (start_vn + timedelta(hours=3)).astimezone(timezone.utc).isoformat(),
        },
        {
            **_order("AVER-TDAY03", status="confirmed"),
            "id": "03000000-2222-3333-4444-555555555555",
            "tuition_vnd": 2_500_000,
            "received_vnd": 2_500_000,
            "confirmed_at": (start_vn + timedelta(hours=8)).astimezone(timezone.utc).isoformat(),
        },
        {
            **_order("AVER-TDAY04", status="confirmed"),
            "id": "04000000-2222-3333-4444-555555555555",
            "tuition_vnd": 1_500_000,
            "received_vnd": None,
            "confirmed_at": (start_vn + timedelta(hours=14)).astimezone(timezone.utc).isoformat(),
        },
        {
            **_order("AVER-TDAY05", status="confirmed"),
            "id": "05000000-2222-3333-4444-555555555555",
            "tuition_vnd": 1_000_000,
            "received_vnd": 0,
            "confirmed_at": end_vn.astimezone(timezone.utc).isoformat(),
        },
        # Confirmed yesterday at 23:59:59 VN -> excluded from today
        {
            **_order("AVER-YEST99", status="confirmed"),
            "id": "06000000-2222-3333-4444-555555555555",
            "tuition_vnd": 9_999_999,
            "received_vnd": 9_999_999,
            "confirmed_at": prev_vn.astimezone(timezone.utc).isoformat(),
        },
        # Confirmed tomorrow at 00:00:00 VN -> excluded from today
        {
            **_order("AVER-TMRW00", status="confirmed"),
            "id": "07000000-2222-3333-4444-555555555555",
            "tuition_vnd": 8_888_888,
            "received_vnd": 8_888_888,
            "confirmed_at": next_vn.astimezone(timezone.utc).isoformat(),
        },
        # Open orders: awaiting_transfer + transfer_reported + needs_info = 3
        {
            **_order("AVER-OPEN01", status="awaiting_transfer"),
            "id": "08000000-2222-3333-4444-555555555555",
        },
        {
            **_order("AVER-OPEN02", status="transfer_reported"),
            "id": "09000000-2222-3333-4444-555555555555",
        },
        {
            **_order("AVER-OPEN03", status="needs_info"),
            "id": "0a000000-2222-3333-4444-555555555555",
        },
        # Terminal non-confirmed orders -> excluded from open
        {
            **_order("AVER-EXP001", status="expired"),
            "id": "0b000000-2222-3333-4444-555555555555",
        },
        {
            **_order("AVER-CAN001", status="cancelled"),
            "id": "0c000000-2222-3333-4444-555555555555",
        },
    ]

    res = client.get("/admin/enrollment-orders/counts", headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert body["today_lookup_failed"] is False
    assert body["today"] == {
        "confirmed": 5,
        "tuition_vnd_sum": 8_980_000,
        "received_vnd_sum": 4_490_000,
        "received_missing": 2,
        "open": 3,
    }
    assert body["confirmed"] == 7


# ── OPEN-ALERT-WAITING-COUNT-1 (D-332): "Báo cho tôi khi mở" counts ─────────────


def _course(title, *, status="closed", is_public=True, archived_at=None, slug=None):
    return {"slug": slug or title.lower().replace(" ", "-"), "title": title, "status": status,
            "is_public": is_public, "archived_at": archived_at}


def _alert_mail(mail_id, title, status, *, slug=None, error=None):
    return {"id": mail_id, "template": "course_open_alert", "dedupe_key": f"open_alert:{mail_id}",
            "to_email": f"{mail_id}@example.com", "status": status, "last_error_code": error,
            "payload": {"alert_id": mail_id, "product_slug": slug or title.lower().replace(" ", "-"),
                        "product_title": title, "unsubscribe_token": "t"}}


def _alert(alert_id, product_id, course, *, notified_at=None, unsubscribed_at=None):
    # The fake returns rows as stored, so each row carries the embedded
    # course_products object PostgREST would return for the select.
    return {"id": alert_id, "product_id": product_id, "email": f"{alert_id}@example.com",
            "notified_at": notified_at, "unsubscribed_at": unsubscribed_at, "course_products": course}


def _counts(client):
    res = client.get("/admin/enrollment-orders/counts", headers=AUTH)
    assert res.status_code == 200, res.text
    return res.json()


def test_open_alerts_waiting_counts_pending_alerts_of_a_closed_public_course(client, world):
    course = _course("IELTS 6.5 online")
    world["db"].tables["course_open_alerts"] = [_alert("a1", "p1", course), _alert("a2", "p1", course)]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == [{"product_title": "IELTS 6.5 online", "waiting": 2}]
    assert counts["open_alerts_unsent_after_open"] == []
    assert counts["open_alerts_lookup_failed"] is False
    assert "a1@example.com" not in str(counts)


def test_open_alerts_of_an_open_course_are_unsent_not_waiting(client, world):
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", _course("Writing nền tảng", status="open")),
        _alert("a2", "p2", _course("Speaking 7.0")),
        _alert("a3", "p2", _course("Speaking 7.0")),
        _alert("a4", "p3", _course("Reading 6.0")),
    ]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == [
        {"product_title": "Speaking 7.0", "waiting": 2},
        {"product_title": "Reading 6.0", "waiting": 1},
    ]
    assert counts["open_alerts_unsent_after_open"] == [
        {"product_title": "Writing nền tảng", "unsent": 1, "not_queued": 1, "pending": 0, "failed": 0},
    ]


def test_open_alerts_queued_mail_still_counts_until_the_outbox_sends_it(client, world):
    """HOLD f9a55d2: the sweep sets notified_at when it QUEUES the mail, so an
    opened course whose alerts are all queued but pending/failed/skipped in the
    outbox must still show as unsent. 'sent' (accepted by the mail provider,
    not proof of inbox delivery) is the only status left out."""
    opened = _course("Writing nền tảng", status="open")
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a2", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a3", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a4", "p1", opened, notified_at=NOW.isoformat()),
    ]
    world["db"].tables["learner_email_outbox"] = [
        _alert_mail("a1", "Writing nền tảng", "pending"),
        _alert_mail("a2", "Writing nền tảng", "failed", error="provider_5xx"),
        _alert_mail("a3", "Writing nền tảng", "skipped", error="no_sender"),
        _alert_mail("a4", "Writing nền tảng", "sent"),
        # An order mail never counts here.
        {"id": "o1", "template": "order_created", "dedupe_key": "order:x:created", "status": "failed",
         "payload": {"order_code": "AVER-XXXXXX"}},
    ]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == []
    assert counts["open_alerts_unsent_after_open"] == [
        {"product_title": "Writing nền tảng", "unsent": 3, "not_queued": 0, "pending": 1, "failed": 2},
    ]
    assert "a1@example.com" not in str(counts)


@pytest.mark.parametrize("skip", sorted(OPEN_ALERT_SKIPS))
def test_open_alerts_a_deliberate_skip_is_not_unsent(client, world, skip):
    """Phản biện (b218ebd9): the dispatcher skips on purpose when the reader
    unsubscribed, changed e-mail, bought the course, or the course closed or
    went away (learner_email.OPEN_ALERT_SKIPS). That row never changes again,
    so counting it would warn "chưa gửi" for ever. Other skips still count."""
    opened = _course("Writing nền tảng", status="open")
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a2", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a3", "p1", opened, notified_at=NOW.isoformat()),
    ]
    world["db"].tables["learner_email_outbox"] = [
        _alert_mail("a1", "Writing nền tảng", "skipped", error=skip),
        _alert_mail("a2", "Writing nền tảng", "skipped", error="send_check_missing"),
        _alert_mail("a3", "Writing nền tảng", "skipped", error=None),
    ]
    assert _counts(client)["open_alerts_unsent_after_open"] == [
        {"product_title": "Writing nền tảng", "unsent": 2, "not_queued": 0, "pending": 0, "failed": 2},
    ]


def test_open_alerts_only_deliberate_skips_show_no_unsent_line(client, world):
    opened = _course("Writing nền tảng", status="open")
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", opened, notified_at=NOW.isoformat()),
        _alert("a2", "p1", opened, notified_at=NOW.isoformat()),
    ]
    world["db"].tables["learner_email_outbox"] = [
        _alert_mail("a1", "Writing nền tảng", "skipped", error="skipped_unsubscribed"),
        _alert_mail("a2", "Writing nền tảng", "skipped", error="skipped_has_course"),
    ]
    assert _counts(client)["open_alerts_unsent_after_open"] == []


def test_open_alerts_all_sent_shows_no_unsent_line(client, world):
    opened = _course("Writing nền tảng", status="open")
    world["db"].tables["course_open_alerts"] = [_alert("a1", "p1", opened, notified_at=NOW.isoformat())]
    world["db"].tables["learner_email_outbox"] = [_alert_mail("a1", "Writing nền tảng", "sent")]
    counts = _counts(client)
    assert counts["open_alerts_unsent_after_open"] == []


def test_open_alerts_not_queued_and_outbox_merge_per_course(client, world):
    opened = _course("Writing nền tảng", status="open")
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", opened),
        _alert("a2", "p1", opened, notified_at=NOW.isoformat()),
    ]
    world["db"].tables["course_open_alerts"].append(
        _alert("b1", "p2", _course("Speaking 7.0", status="open"), notified_at=NOW.isoformat()))
    world["db"].tables["learner_email_outbox"] = [
        _alert_mail("a2", "Writing nền tảng", "pending"),
        _alert_mail("b1", "Speaking 7.0", "failed"),
        # A mail whose alert row is gone is not tied to any course: dropped.
        _alert_mail("zz", "Không rõ", "failed"),
    ]
    counts = _counts(client)
    assert counts["open_alerts_unsent_after_open"] == [
        {"product_title": "Writing nền tảng", "unsent": 2, "not_queued": 1, "pending": 1, "failed": 0},
        {"product_title": "Speaking 7.0", "unsent": 1, "not_queued": 0, "pending": 0, "failed": 1},
    ]


@pytest.mark.parametrize("course", [
    _course("Writing nền tảng", status="closed"),
    _course("Writing nền tảng", status="open", is_public=False),
    _course("Writing nền tảng", status="closed", is_public=False, archived_at=NOW.isoformat()),
])
def test_open_alerts_old_mail_of_a_course_no_longer_open_is_not_shown_as_opened(client, world, course):
    """HOLD 11d9897: the course was open when the mail was queued, then got
    closed, hidden or archived; a leftover failed/pending mail must not make
    the screen say "{khoá} đã mở". The course is read through the alert row
    (stable product_id), not the title/slug copied into the payload."""
    world["db"].tables["course_open_alerts"] = [_alert("a1", "p1", course, notified_at=NOW.isoformat()),
                                                _alert("a2", "p1", course, notified_at=NOW.isoformat())]
    world["db"].tables["learner_email_outbox"] = [_alert_mail("a1", "Writing nền tảng", "failed"),
                                                  _alert_mail("a2", "Writing nền tảng", "pending")]
    counts = _counts(client)
    assert counts["open_alerts_unsent_after_open"] == []
    assert counts["open_alerts_waiting"] == []
    assert counts["open_alerts_lookup_failed"] is False


def test_open_alerts_group_by_course_not_by_payload_title(client, world):
    """A course renamed after the mail was queued still counts under its
    current title, in one group."""
    opened = _course("Writing 2.0", status="open")
    world["db"].tables["course_open_alerts"] = [_alert("a1", "p1", opened, notified_at=NOW.isoformat()),
                                                _alert("a2", "p1", opened)]
    world["db"].tables["learner_email_outbox"] = [_alert_mail("a1", "Writing nền tảng", "failed",
                                                              slug="writing-cu")]
    counts = _counts(client)
    assert counts["open_alerts_unsent_after_open"] == [
        {"product_title": "Writing 2.0", "unsent": 2, "not_queued": 1, "pending": 0, "failed": 1},
    ]


def test_open_alerts_outbox_read_failure_is_isolated(client, world):
    world["db"].broken.add("learner_email_outbox")
    counts = _counts(client)
    assert counts["open_alerts_waiting"] is None
    assert counts["open_alerts_unsent_after_open"] is None
    assert counts["open_alerts_lookup_failed"] is True
    assert counts["awaiting_transfer"] == 1


def test_open_alerts_skip_archived_and_hidden_courses(client, world):
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", _course("Đã lưu trữ", archived_at=NOW.isoformat())),
        _alert("a2", "p2", _course("Ẩn", is_public=False)),
        _alert("a3", "p3", _course("Ẩn đã mở", status="open", is_public=False)),
        _alert("a4", "p4", None),
    ]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == []
    assert counts["open_alerts_unsent_after_open"] == []
    assert counts["open_alerts_lookup_failed"] is False


def test_open_alerts_skip_notified_and_unsubscribed(client, world):
    course = _course("IELTS 6.5 online")
    world["db"].tables["course_open_alerts"] = [
        _alert("a1", "p1", course, notified_at=NOW.isoformat()),
        _alert("a2", "p1", course, unsubscribed_at=NOW.isoformat()),
        _alert("a3", "p1", _course("IELTS 6.5 online", status="open"), notified_at=NOW.isoformat()),
    ]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == []
    assert counts["open_alerts_unsent_after_open"] == []


def test_open_alerts_read_failure_is_isolated(client, world):
    world["db"].broken.add("course_open_alerts")
    counts = _counts(client)
    assert counts["open_alerts_waiting"] is None
    assert counts["open_alerts_unsent_after_open"] is None
    assert counts["open_alerts_lookup_failed"] is True
    assert counts["awaiting_transfer"] == 1
    assert counts["emails_stuck"] == 0 and counts["emails_stuck_lookup_failed"] is False
    assert counts["orders_overdue"] == 0 and counts["orders_overdue_lookup_failed"] is False
    assert counts["today"]["open"] == 1 and counts["today_lookup_failed"] is False


@pytest.mark.parametrize("code", ["PGRST205", "42P01"])
def test_open_alerts_table_not_there_yet_hides_the_line_without_a_warning(client, world, monkeypatch, code):
    db = world["db"]
    real_table = db.table

    class _Missing:
        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def execute(self):
            raise APIError({"message": "relation course_open_alerts does not exist", "code": code})

    monkeypatch.setattr(db, "table", lambda name: _Missing() if name == "course_open_alerts" else real_table(name))
    counts = _counts(client)
    assert counts["open_alerts_waiting"] is None
    assert counts["open_alerts_unsent_after_open"] is None
    assert counts["open_alerts_lookup_failed"] is False
    assert counts["awaiting_transfer"] == 1


def test_open_alerts_count_every_page(client, world, monkeypatch):
    monkeypatch.setattr(admin_commerce, "_PAGE", 2)
    course = _course("IELTS 6.5 online")
    world["db"].tables["course_open_alerts"] = [_alert(f"a{i}", "p1", course) for i in range(5)]
    counts = _counts(client)
    assert counts["open_alerts_waiting"] == [{"product_title": "IELTS 6.5 online", "waiting": 5}]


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
