"""Mục 689 PR 1 (D-811): GET /admin/contact-messages behavioral tests."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_contact_messages as mod

NOW = datetime.now(timezone.utc)


def _iso(days_ago: float) -> str:
    return (NOW - timedelta(days=days_ago)).isoformat()


def _msg(idx: int, *, topic="enrollment", days_ago=1.0, created_at=None,
         name=None, email=None, body=None, user_id=None, ip_hash="secret-ip-hash"):
    row_id = f"00000000-0000-0000-0000-{idx:012d}"
    return {
        "id": row_id,
        "name": name if name is not None else f"Sender {idx}",
        "email": email if email is not None else f"sender{idx}@example.test",
        "topic": topic,
        "body": body if body is not None else f"Question number {idx} about Aver Learning.",
        "created_at": created_at if created_at is not None else _iso(days_ago),
        "user_id": user_id,
        "ip_hash": ip_hash,
    }


class _Res:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters = []
        self.orders = []
        self.rng = None
        self.count_mode = None
        self.selected = "*"

    def select(self, cols="*", count=None):
        self.selected = cols
        self.count_mode = count
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def gte(self, col, val):
        target = datetime.fromisoformat(val.replace("Z", "+00:00"))
        self.filters.append(
            lambda r: datetime.fromisoformat(str(r.get(col)).replace("Z", "+00:00")) >= target
        )
        return self

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def range(self, start, end):
        self.rng = (start, end)
        return self

    def execute(self):
        self.db.exec_threads.append(threading.get_ident())
        self.db.selected_cols.append(self.selected)
        if self.db.fail_with is not None:
            raise self.db.fail_with
        rows = [dict(r) for r in self.db.rows if all(f(r) for f in self.filters)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        total = len(rows)
        if self.rng is not None:
            rows = rows[self.rng[0] : self.rng[1] + 1]
        if self.selected != "*":
            cols = [c.strip() for c in self.selected.split(",")]
            rows = [{c: r.get(c) for c in cols} for r in rows]
        return _Res(rows, total if self.count_mode == "exact" else None)


class _FakeDB:
    def __init__(self, rows=None, *, fail_with=None):
        self.rows = list(rows or [])
        self.fail_with = fail_with
        self.exec_threads: list[int] = []
        self.selected_cols: list[str] = []

    def table(self, name: str):
        assert name == "contact_messages"
        return _Query(self, name)


@pytest.fixture
def app_and_db(monkeypatch):
    db = _FakeDB()
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": "admin-1", "role": "admin"}))
    app = FastAPI()
    app.include_router(mod.router)
    return app, db


@pytest.mark.parametrize("role,status_code", [("instructor", 403), ("student", 403), ("anon", 401)])
def test_non_admin_callers_are_rejected(app_and_db, monkeypatch, role, status_code):
    app, db = app_and_db
    monkeypatch.setattr(mod, "require_admin", AsyncMock(side_effect=HTTPException(status_code=status_code, detail="denied")))
    with TestClient(app) as client:
        res = client.get("/admin/contact-messages")
    assert res.status_code == status_code
    assert db.exec_threads == []


def test_51_messages_paginate_50_then_1_without_overlap_and_preserve_cache_header(app_and_db):
    app, db = app_and_db
    db.rows = [_msg(i, days_ago=0.01 * i, user_id="u-1" if i == 1 else None) for i in range(1, 52)]

    with TestClient(app) as client:
        p1 = client.get("/admin/contact-messages?page=1")
        p2 = client.get("/admin/contact-messages?page=2")

    assert p1.status_code == 200
    assert p1.headers["cache-control"] == "private, no-store"
    b1, b2 = p1.json(), p2.json()
    assert b1["total"] == 51 and b2["total"] == 51
    assert b1["page"] == 1 and b2["page"] == 2 and b1["page_size"] == 50
    assert len(b1["items"]) == 50 and len(b2["items"]) == 1
    ids1 = {r["id"] for r in b1["items"]}
    ids2 = {r["id"] for r in b2["items"]}
    assert ids1.isdisjoint(ids2) and len(ids1 | ids2) == 51

    # No ip_hash or user_id leaked; has_account reflects user_id presence.
    first = b1["items"][0]
    assert "ip_hash" not in first and "user_id" not in first
    assert first["has_account"] is True
    assert b2["items"][0]["has_account"] is False
    assert "ip_hash" not in db.selected_cols[0]


def test_same_created_at_orders_by_id_desc_without_losing_rows(app_and_db):
    app, db = app_and_db
    same_ts = _iso(1)
    rows = [_msg(i, created_at=same_ts) for i in range(1, 52)]
    db.rows = rows

    with TestClient(app) as client:
        p1 = client.get("/admin/contact-messages?page=1").json()
        p2 = client.get("/admin/contact-messages?page=2").json()

    all_ids = [r["id"] for r in p1["items"]] + [r["id"] for r in p2["items"]]
    expected = sorted((r["id"] for r in rows), reverse=True)
    assert all_ids == expected


def test_topic_and_days_filters_and_422_validation(app_and_db):
    app, db = app_and_db
    db.rows = [
        _msg(1, topic="enrollment", days_ago=2),
        _msg(2, topic="account", days_ago=10),
        _msg(3, topic="content", days_ago=45),
    ]

    with TestClient(app) as client:
        assert [r["id"] for r in client.get("/admin/contact-messages").json()["items"]] == [
            db.rows[0]["id"], db.rows[1]["id"],
        ]
        assert [r["id"] for r in client.get("/admin/contact-messages?days=7").json()["items"]] == [
            db.rows[0]["id"],
        ]
        assert len(client.get("/admin/contact-messages?days=0").json()["items"]) == 3
        assert [r["id"] for r in client.get("/admin/contact-messages?topic=content&days=0").json()["items"]] == [
            db.rows[2]["id"],
        ]
        assert client.get("/admin/contact-messages?topic=invalid").status_code == 422
        assert client.get("/admin/contact-messages?days=14").status_code == 422
        assert client.get("/admin/contact-messages?days=-1").status_code == 422


def test_anonymized_flag_matches_migration_513_514_marker(app_and_db):
    app, db = app_and_db
    erased_id = "00000000-0000-0000-0000-000000000099"
    db.rows = [
        {
            "id": erased_id,
            "name": "Đã ẩn danh",
            "email": f"erased-{erased_id}@erased.invalid",
            "topic": "other",
            "body": "Nội dung còn giữ lại",
            "created_at": _iso(1),
            "user_id": None,
            "ip_hash": None,
        },
        _msg(2, name="Đã ẩn danh", email="real@example.test"),
    ]

    with TestClient(app) as client:
        items = {r["id"]: r for r in client.get("/admin/contact-messages").json()["items"]}

    assert items[erased_id]["anonymized"] is True
    assert items["00000000-0000-0000-0000-000000000002"]["anonymized"] is False


def test_db_error_returns_503_and_logs_only_exception_class_without_pii(app_and_db, caplog):
    app, db = app_and_db
    secret_name = "PRIVATE-NAME-9911"
    secret_email = "private9911@example.test"
    secret_body = "PRIVATE-BODY-SENTINEL-8822"
    db.fail_with = RuntimeError(f"boom {secret_name} {secret_email} {secret_body}")

    with caplog.at_level("DEBUG"), TestClient(app) as client:
        res = client.get("/admin/contact-messages")

    assert res.status_code == 503
    assert res.json()["detail"]["code"] == "contact_messages_unavailable"
    combined = " ".join(r.getMessage() for r in caplog.records)
    assert "RuntimeError" in combined
    assert secret_name not in combined
    assert secret_email not in combined
    assert secret_body not in combined
    for rec in caplog.records:
        assert rec.exc_info is None
