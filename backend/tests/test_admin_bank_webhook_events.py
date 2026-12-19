"""SEPAY-UNMATCHED-ADMIN-1 (mục 319): GET /admin/bank-webhook-events reads the
webhook log of mục 320 (schema-bank-webhook-events.md v1.3). Route over a fake
database; no network, no source reading."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import main
from routers import admin_bank_webhook as mod
from tests._commerce_fake_db import FakeDB

AUTH = {"Authorization": "Bearer t"}
URL = "/admin/bank-webhook-events?outcome=unmatched"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _event(eid, outcome, *, minutes_ago=10, days_ago=0, amount=1990000, order_code=None, order_id=None,
           rpc_error=None, content=None):
    received = _now() - timedelta(days=days_ago, minutes=minutes_ago)
    return {"id": eid, "provider": "sepay", "provider_txn_id": f"txn-{eid}", "received_at": received.isoformat(),
            "transaction_at": received.isoformat(), "amount_vnd": amount, "order_code": order_code,
            "order_id": order_id, "outcome": outcome, "rpc_error": rpc_error, "content": content,
            "content_erased_at": None}


@pytest.fixture
def world(monkeypatch):
    state = {"admin": True}
    db = FakeDB(tables={"bank_webhook_events": [], "enrollment_orders": [
        {"id": "o1", "status": "transfer_reported"}, {"id": "o2", "status": "confirmed"}]})
    monkeypatch.setattr(mod, "supabase_admin", db)

    async def require_admin(authorization):
        if not authorization:
            raise HTTPException(401, "Chưa đăng nhập.")
        if not state["admin"]:
            raise HTTPException(403, "Chỉ admin mới truy cập được.")
        return {"id": "admin-1"}

    monkeypatch.setattr(mod, "require_admin", AsyncMock(side_effect=require_admin))
    return {"db": db, "state": state, "client": TestClient(main.app)}


def test_not_signed_in_is_401_and_not_admin_is_403_without_a_read(world):
    assert world["client"].get(URL).status_code == 401
    world["state"]["admin"] = False
    assert world["client"].get(URL, headers=AUTH).status_code == 403
    assert world["db"].calls == []


def test_lists_unmatched_of_30_days_newest_first_without_confirmed(world):
    world["db"].tables["bank_webhook_events"] = [
        _event("e-old", "no_code", days_ago=31),
        _event("e-ok", "confirmed", order_code="AVER-7K2QXM", order_id="o1"),
        _event("e-amount", "amount_mismatch", minutes_ago=30, order_code="AVER-7K2QXM", order_id="o1",
               content="CK AVER7K2QXM thieu"),
        _event("e-refused", "rpc_refused", minutes_ago=20, order_code="AVER-9ABCDE", order_id="o2",
               rpc_error="has_open_order", content="AVER9ABCDE"),
        _event("e-nocode", "no_code", minutes_ago=5),
        _event("e-account", "account_mismatch", minutes_ago=40),
    ]
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 200, res.text
    body = res.json()
    assert [i["id"] for i in body["items"]] == ["e-nocode", "e-refused", "e-amount", "e-account"]
    assert body["window_days"] == 30 and body["limit"] == 100
    refused = body["items"][1]
    assert refused == {
        "id": "e-refused", "received_at": refused["received_at"], "transaction_at": refused["transaction_at"],
        "amount_vnd": 1990000, "order_code": "AVER-9ABCDE", "order_id": "o2", "outcome": "rpc_refused",
        "rpc_error": "has_open_order", "content": "AVER9ABCDE", "stuck": False, "order_status": "confirmed",
    }
    assert body["items"][2]["order_status"] == "transfer_reported"
    # No order_id → no order_status, whatever the outcome.
    assert body["items"][0]["order_status"] is None and body["items"][3]["order_status"] is None
    assert "provider_txn_id" not in str(body)


def test_a_row_without_an_order_code_never_returns_content(world):
    # The table CHECK forbids it; the route holds the line even if a row slips.
    world["db"].tables["bank_webhook_events"] = [_event("e1", "no_code", content="NGUYEN VAN A 0901234567")]
    item = world["client"].get(URL, headers=AUTH).json()["items"][0]
    assert item["content"] is None and item["order_code"] is None


def test_processing_older_than_five_minutes_is_stuck(world):
    world["db"].tables["bank_webhook_events"] = [_event("fresh", "processing", minutes_ago=2),
                                                 _event("old", "processing", minutes_ago=6)]
    items = {i["id"]: i["stuck"] for i in world["client"].get(URL, headers=AUTH).json()["items"]}
    assert items == {"fresh": False, "old": True}


def test_at_most_100_rows(world):
    world["db"].tables["bank_webhook_events"] = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(130)]
    items = world["client"].get(URL, headers=AUTH).json()["items"]
    assert len(items) == 100 and items[0]["id"] == "e0"


def _raising_table(monkeypatch, db, *, table, code):
    real = db.table

    class _Raising:
        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def execute(self):
            raise APIError({"message": f"{table} failed", "code": code})

    monkeypatch.setattr(db, "table", lambda name: _Raising() if name == table else real(name))


@pytest.mark.parametrize("code", ["PGRST205", "42P01"])
def test_only_a_missing_table_is_503_bank_log_unavailable(world, monkeypatch, code):
    _raising_table(monkeypatch, world["db"], table="bank_webhook_events", code=code)
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 503
    assert res.json()["detail"]["error_code"] == "bank_log_unavailable"


@pytest.mark.parametrize("code", ["57014", "08006", "PGRST301", None])
def test_any_other_log_read_failure_is_500_not_503(world, monkeypatch, code):
    _raising_table(monkeypatch, world["db"], table="bank_webhook_events", code=code)
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 500
    assert res.json()["detail"]["error_code"] == "bank_log_read_failed"


def test_a_broken_read_is_500_never_an_empty_list(world):
    world["db"].broken.add("bank_webhook_events")
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 500 and res.json()["detail"]["error_code"] == "bank_log_read_failed"


def test_order_status_read_failure_is_500(world):
    world["db"].tables["bank_webhook_events"] = [_event("e1", "amount_mismatch", order_code="AVER-7K2QXM",
                                                        order_id="o1")]
    world["db"].broken.add("enrollment_orders")
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 500 and res.json()["detail"]["error_code"] == "bank_log_read_failed"


def test_no_order_lookup_when_no_row_has_an_order(world):
    world["db"].tables["bank_webhook_events"] = [_event("e1", "no_code"), _event("e2", "multi_code")]
    world["db"].broken.add("enrollment_orders")
    res = world["client"].get(URL, headers=AUTH)
    assert res.status_code == 200
    assert [i["order_status"] for i in res.json()["items"]] == [None, None]


def test_only_the_unmatched_view_exists(world):
    assert world["client"].get("/admin/bank-webhook-events?outcome=confirmed", headers=AUTH).status_code == 422
