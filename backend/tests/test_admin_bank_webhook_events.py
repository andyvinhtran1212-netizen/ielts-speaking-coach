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
    # Waiting rows newest first; e-refused's order is confirmed (settled) → last.
    assert [i["id"] for i in body["items"]] == ["e-nocode", "e-amount", "e-account", "e-refused"]
    assert body["window_days"] == 30 and body["limit"] == 100
    assert body["counts"] == {"need_action": 1, "no_order": 2}
    assert (body["total"], body["truncated"], body["scan_complete"]) == (4, False, True)
    refused = body["items"][3]
    assert refused == {
        "id": "e-refused", "received_at": refused["received_at"], "transaction_at": refused["transaction_at"],
        "amount_vnd": 1990000, "order_code": "AVER-9ABCDE", "order_id": "o2", "outcome": "rpc_refused",
        "rpc_error": "has_open_order", "content": "AVER9ABCDE", "stuck": False, "order_status": "confirmed",
    }
    assert body["items"][1]["order_status"] == "transfer_reported"
    # No order_id → no order_status, whatever the outcome.
    assert body["items"][0]["order_status"] is None and body["items"][2]["order_status"] is None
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


def test_at_most_100_rows_but_counts_cover_the_whole_window(world):
    world["db"].tables["bank_webhook_events"] = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(130)]
    body = world["client"].get(URL, headers=AUTH).json()
    assert len(body["items"]) == 100 and body["items"][0]["id"] == "e0"
    assert body["counts"] == {"need_action": 0, "no_order": 130}
    assert (body["total"], body["truncated"], body["scan_complete"]) == (130, True, True)


def test_a_waiting_row_older_than_100_settled_ones_is_listed_and_counted(world):
    """Andy's HOLD on #3400: the cut to 100 rows comes after the waiting rows
    are put first, so an old waiting transfer is never hidden behind settled
    ones and the header never says 0."""
    db = world["db"]
    db.tables["enrollment_orders"] = [{"id": f"o-done-{i}", "status": "confirmed" if i % 2 else "cancelled"}
                                      for i in range(100)] + [{"id": "o-wait", "status": "transfer_reported"}]
    db.tables["bank_webhook_events"] = [
        _event(f"settled-{i}", "amount_mismatch", minutes_ago=i, order_code="AVER-7K2QXM", order_id=f"o-done-{i}")
        for i in range(100)
    ] + [_event("old-wait", "amount_mismatch", days_ago=20, order_code="AVER-9ABCDE", order_id="o-wait")]
    body = world["client"].get(URL, headers=AUTH).json()
    assert body["items"][0]["id"] == "old-wait"
    assert len(body["items"]) == 100
    assert body["counts"] == {"need_action": 1, "no_order": 0}
    assert (body["total"], body["truncated"]) == (101, True)


def test_the_window_is_read_in_pages_and_order_ids_in_chunks(world, monkeypatch):
    monkeypatch.setattr(mod, "PAGE", 40)
    monkeypatch.setattr(mod, "ORDER_ID_CHUNK", 30)
    db = world["db"]
    db.tables["enrollment_orders"] = [{"id": f"o{i}", "status": "transfer_reported"} for i in range(90)]
    db.tables["bank_webhook_events"] = [_event(f"e{i}", "amount_mismatch", minutes_ago=i, order_code="AVER-7K2QXM",
                                               order_id=f"o{i}") for i in range(90)]
    body = world["client"].get(URL, headers=AUTH).json()
    assert body["counts"] == {"need_action": 90, "no_order": 0}
    assert body["total"] == 90 and body["scan_complete"] is True
    reads = [t for t, op in db.calls if op == "select"]
    # 40 + 40 + 10, each followed by an (empty) same-timestamp tail read, and
    # the empty "older" page that ends the scan.
    assert reads.count("bank_webhook_events") == 7
    assert reads.count("enrollment_orders") == 3  # 30 + 30 + 30


def test_a_server_that_caps_pages_below_page_size_never_ends_the_scan_early(world, monkeypatch):
    """Phản biện (c): PostgREST max-rows can answer fewer rows than asked; a
    short page must not count as the end of the window."""
    db = world["db"]
    real = db.table

    class _Capped:
        def __init__(self, q):
            self._q = q

        def __getattr__(self, name):
            attr = getattr(self._q, name)
            if name == "limit":
                return lambda n: _Capped(attr(min(n, 500)))
            if callable(attr) and name != "execute":
                return lambda *a, **k: _Capped(attr(*a, **k))
            return attr

    monkeypatch.setattr(db, "table", lambda name: _Capped(real(name)) if name == "bank_webhook_events"
                        else real(name))
    db.tables["bank_webhook_events"] = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(1200)]
    body = world["client"].get(URL, headers=AUTH).json()
    assert body["total"] == 1200 and body["scan_complete"] is True
    assert body["counts"] == {"need_action": 0, "no_order": 1200}


def test_a_row_seen_on_two_pages_counts_once(world, monkeypatch):
    monkeypatch.setattr(mod, "PAGE", 2)
    # first page, empty same-timestamp tail, an older page that repeats b,
    # empty tail, empty older page (end).
    pages = [[_event("a", "no_code"), _event("b", "no_code")], [],
             [_event("b", "no_code"), _event("c", "no_code")], [], []]
    monkeypatch.setattr(mod, "_page", lambda *_a, **_k: pages.pop(0))
    body = world["client"].get(URL, headers=AUTH).json()
    assert [i["id"] for i in body["items"]] == ["a", "b", "c"]
    assert body["counts"] == {"need_action": 0, "no_order": 3} and body["total"] == 3


def test_a_row_that_leaves_the_set_between_pages_does_not_hide_the_next_one(world, monkeypatch):
    """Andy's HOLD on #3400 (c704352): with OFFSET paging, a row of the page
    just read that the webhook marks confirmed shrinks the set and the next
    page skips the row right after the boundary. Keyset paging does not."""
    monkeypatch.setattr(mod, "PAGE", 3)
    db = world["db"]
    db.tables["enrollment_orders"] = [{"id": "o-wait", "status": "transfer_reported"}]
    rows = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(6)]
    rows[3] = _event("e3", "amount_mismatch", minutes_ago=3, order_code="AVER-9ABCDE", order_id="o-wait")
    db.tables["bank_webhook_events"] = rows
    real_page = mod._page
    calls = {"n": 0}

    def _page(*a, **k):
        out = real_page(*a, **k)
        calls["n"] += 1
        if calls["n"] == 1:  # after the first page, the webhook confirms e0
            db.tables["bank_webhook_events"][0]["outcome"] = "confirmed"
        return out

    monkeypatch.setattr(mod, "_page", _page)
    body = world["client"].get(URL, headers=AUTH).json()
    ids = [i["id"] for i in body["items"]]
    assert "e3" in ids  # never skipped at the page boundary
    assert body["counts"] == {"need_action": 1, "no_order": 5}
    assert body["total"] == 6 and body["scan_complete"] is True


def test_rows_sharing_a_timestamp_across_a_page_boundary_are_all_read(world, monkeypatch):
    monkeypatch.setattr(mod, "PAGE", 2)
    at = (_now() - timedelta(minutes=5)).isoformat()
    rows = [_event(f"e{i}", "no_code") for i in range(5)]
    for row in rows:
        row["received_at"] = at
    world["db"].tables["bank_webhook_events"] = rows
    body = world["client"].get(URL, headers=AUTH).json()
    assert sorted(i["id"] for i in body["items"]) == [f"e{i}" for i in range(5)]
    assert body["total"] == 5 and body["scan_complete"] is True


def test_exactly_at_the_scan_cap_is_complete(world, monkeypatch):
    monkeypatch.setattr(mod, "PAGE", 10)
    monkeypatch.setattr(mod, "SCAN_MAX", 25)
    world["db"].tables["bank_webhook_events"] = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(25)]
    body = world["client"].get(URL, headers=AUTH).json()
    assert body["total"] == 25 and body["scan_complete"] is True


def test_past_the_scan_cap_counts_are_marked_incomplete(world, monkeypatch):
    monkeypatch.setattr(mod, "PAGE", 10)
    monkeypatch.setattr(mod, "SCAN_MAX", 25)
    world["db"].tables["bank_webhook_events"] = [_event(f"e{i}", "no_code", minutes_ago=i) for i in range(40)]
    body = world["client"].get(URL, headers=AUTH).json()
    assert body["total"] == 25 and body["scan_complete"] is False
    assert body["counts"] == {"need_action": 0, "no_order": 25}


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


def test_header_counts_split_by_order_id_not_by_outcome(world):
    db = world["db"]
    db.tables["enrollment_orders"] = [
        {"id": "o-wait", "status": "awaiting_transfer"}, {"id": "o-info", "status": "needs_info"},
        {"id": "o-done", "status": "confirmed"}, {"id": "o-gone", "status": "cancelled"},
    ]
    db.tables["bank_webhook_events"] = [
        _event("multi", "multi_code"), _event("nocode", "no_code"),
        _event("stuck", "processing", minutes_ago=30),
        _event("acct", "account_mismatch", order_code="AVER-7K2QXM", order_id="o-wait"),
        _event("amount", "amount_mismatch", order_code="AVER-7K2QXM", order_id="o-info"),
        _event("refused", "rpc_refused", rpc_error="x", order_code="AVER-7K2QXM", order_id="o-done"),
        _event("late", "order_not_waiting", order_code="AVER-7K2QXM", order_id="o-gone"),
    ]
    body = world["client"].get(URL, headers=AUTH).json()
    # multi_code / no_code / processing have no order → "không có đơn";
    # account_mismatch WITH an order → "cần xử lý"; confirmed/cancelled → neither.
    assert body["counts"] == {"need_action": 2, "no_order": 3}
    assert [i["id"] for i in body["items"]][-2:] in (["refused", "late"], ["late", "refused"])
