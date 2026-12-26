"""SEPAY-STEP0-CONFIRM-EXTRACT-1 (D-342): the confirm logic shared by the
admin button and the coming bank webhook, and the order-code finder for bank
memos. Real functions over a fake database; no network, no source reading."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import main
from routers import admin_commerce
from services import enrollment_orders as eo
from tests._commerce_fake_db import FakeDB

OID = "11111111-1111-1111-1111-111111111111"
AUTH = {"Authorization": "Bearer t"}


@pytest.fixture
def world(monkeypatch):
    calls: list[str] = []
    state = {"answer": {"status": "confirmed", "entitlement_id": "e1", "credits_granted": 40}}
    db = FakeDB(tables={"enrollment_orders": [{"id": OID, "user_id": "u-from-db", "status": "awaiting_transfer"}]})

    def confirm(params):
        calls.append("rpc")
        state["params"] = params
        return state["answer"]

    def lifecycle(params):
        calls.append("expire")
        state["lifecycle"] = params
        return {"closed": 0, "carried": 0, "carry_expired": 0}

    db.handlers = {"fn_enrollment_order_confirm": confirm, "fn_credit_expire_entitlements": lifecycle}
    real_table = db.table

    def table(name):
        if name == "enrollment_orders":
            calls.append("read_order")
        return real_table(name)

    monkeypatch.setattr(db, "table", table)
    monkeypatch.setattr(eo, "supabase_admin", db)
    monkeypatch.setattr(eo.settings, "CREDIT_CARRY_PERCENT", 100)
    monkeypatch.setattr(eo.settings, "CREDIT_CARRY_VALID_DAYS", 60)
    return {"db": db, "calls": calls, "state": state}


def _confirm(**kw):
    args = {"admin_id": "admin-1", "note": "Đã nhận đủ", "allow_expired": False, "received_vnd": 1990000}
    args.update(kw)
    return asyncio.run(eo.confirm_order(OID, **args))


def test_confirmed_runs_rpc_then_reads_the_order_then_expires_for_the_db_user(world):
    result = _confirm()
    assert result["status"] == "confirmed" and result["credits_granted"] == 40
    assert world["calls"] == ["rpc", "read_order", "expire"]
    params = world["state"]["params"]
    assert params["p_admin_id"] == "admin-1" and params["p_order_id"] == OID
    assert params["p_note"] == "Đã nhận đủ" and params["p_allow_expired"] is False
    assert params["p_received_vnd"] == 1990000 and params["p_carry_window_days"] == 60
    assert world["state"]["lifecycle"] == {"p_user_id": "u-from-db", "p_limit": 100, "p_carry_percent": 100,
                                           "p_carry_valid_days": 60}


def test_already_confirmed_does_not_expire(world):
    world["state"]["answer"] = {"status": "already_confirmed", "entitlement_id": "e1"}
    assert _confirm()["status"] == "already_confirmed"
    assert world["calls"] == ["rpc"]


@pytest.mark.parametrize("status", ["not_found", "invalid_transition", "has_open_order", "account_suspended"])
def test_refusals_are_typed_and_never_expire(world, status):
    world["state"]["answer"] = {"status": status}
    with pytest.raises(eo.ConfirmRefused) as ei:
        _confirm()
    assert ei.value.status == status and world["calls"] == ["rpc"]


def test_an_unknown_answer_is_unavailable(world):
    world["state"]["answer"] = {"status": "something_new"}
    with pytest.raises(eo.OrdersUnavailable):
        _confirm()
    assert world["calls"] == ["rpc"]


def _drop_order(world, monkeypatch):
    world["db"].tables["enrollment_orders"] = []


def _break_order_read(world, monkeypatch):
    world["db"].broken.add("enrollment_orders")


def _break_lifecycle(world, monkeypatch):
    def boom(_user_id):
        world["calls"].append("expire")
        raise RuntimeError("lifecycle down for u-from-db")
    monkeypatch.setattr(eo, "expire_entitlements_after_confirm", boom)


@pytest.mark.parametrize("breakage,calls", [
    (_drop_order, ["rpc", "read_order"]),
    (_break_order_read, ["rpc", "read_order"]),
    (_break_lifecycle, ["rpc", "read_order", "expire"]),
])
def test_a_committed_confirm_succeeds_when_the_follow_up_fails(world, monkeypatch, caplog, breakage, calls):
    breakage(world, monkeypatch)
    with caplog.at_level("WARNING", logger=eo.logger.name):
        assert _confirm() == {"status": "confirmed", "entitlement_id": "e1", "credits_granted": 40}
    assert world["calls"] == calls
    assert "lifecycle left to the sweep" in caplog.text
    assert OID not in caplog.text and "u-from-db" not in caplog.text


def test_a_failing_confirm_rpc_is_still_unavailable(world):
    def down(_params):
        raise RuntimeError("db down")
    world["db"].handlers["fn_enrollment_order_confirm"] = down
    with pytest.raises(eo.OrdersUnavailable):
        _confirm()
    assert world["calls"] == []


def test_the_admin_route_calls_confirm_order_with_its_arguments(monkeypatch):
    seen = {}

    async def fake_confirm(order_id, **kw):
        seen.update(kw, order_id=order_id)
        return {"status": "already_confirmed", "entitlement_id": "e1"}

    async def fake_reload(order_id):
        return {"id": order_id, "status": "confirmed"}

    monkeypatch.setattr(eo, "confirm_order", fake_confirm)
    monkeypatch.setattr(admin_commerce, "_reload", fake_reload)
    monkeypatch.setattr(admin_commerce, "require_admin", AsyncMock(return_value={"id": "admin-9"}))
    monkeypatch.setattr(admin_commerce.staff_guard, "require_fresh_admin_session", AsyncMock(), raising=False)
    client = TestClient(main.app)
    res = client.post(f"/admin/enrollment-orders/{OID}/confirm",
                      json={"note": "  ghi chú  ", "allow_expired": True, "received_vnd": 5000}, headers=AUTH)
    assert res.status_code == 200, res.text
    assert seen == {"order_id": OID, "admin_id": "admin-9", "note": "ghi chú", "allow_expired": True,
                    "received_vnd": 5000}
    assert res.json()["status"] == "already_confirmed"


@pytest.mark.parametrize("memo,expected", [
    ("TRAN AVERYNGUYEN", None),
    ("AVER7K2QXMCHUYEN", None),
    ("MBVCB.123.AVER7K2QXM.CT", "AVER-7K2QXM"),
    ("aver-7k2qxm", "AVER-7K2QXM"),
    ("CK AVER-7K2QXM hoc phi", "AVER-7K2QXM"),
    ("AVER-7K2QXM AVER-9ABCDE", None),
    ("AVER-7K2QXM lan 2 AVER7K2QXM", "AVER-7K2QXM"),
    ("AVER-7K2QX", None),
    ("AVER-7K2QXMM", None),
    ("AVER-7K2QX1", None),
    ("AVER-7K2QXO", None),
    ("", None),
    (None, None),
    ("XAVER-7K2QXM", None),
])
def test_extract_order_code(memo, expected):
    assert eo.extract_order_code(memo) == expected


def test_extract_matches_every_code_the_generator_can_make():
    for _ in range(200):
        code = eo.new_order_code()
        assert eo.extract_order_code(f"NGUYEN VAN A CK {code.replace('-', '')} HP") == code
