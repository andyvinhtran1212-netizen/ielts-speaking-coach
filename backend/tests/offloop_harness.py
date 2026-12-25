"""DB giả ghi lại luồng của từng lệnh, dùng chung cho các test "không chặn vòng sự kiện"."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

USER = {"id": "11111111-1111-4111-8111-111111111111", "email": "u@example.test", "user_metadata": {}}
SID = "22222222-2222-4222-8222-222222222222"


class _Query:
    def __init__(self, db, name, rows):
        self.db, self.name, self.rows, self.op = db, name, rows, "select"
        self.payload = None

    def __getattr__(self, _name):
        return lambda *_a, **_k: self

    def insert(self, payload, **_k):
        self.op, self.payload = "insert", payload
        return self

    def update(self, payload, **_k):
        self.op, self.payload = "update", payload
        return self

    def execute(self):
        self.db.calls.append((self.op, self.name, threading.get_ident()))
        if self.op == "insert":
            rows = self.payload if isinstance(self.payload, list) else [self.payload]
        elif self.op == "update":
            rows = [{**row, **self.payload} for row in self.rows]
        else:
            rows = [dict(row) for row in self.rows]
        return SimpleNamespace(data=rows, count=len(rows))


class FakeDB:
    def __init__(self, tables=None, rpcs=None):
        self.tables, self.rpcs, self.calls = tables or {}, rpcs or {}, []

    def table(self, name):
        return _Query(self, name, self.tables.get(name, []))

    def rpc(self, name, _params):
        return _Query(self, name, self.rpcs.get(name, []))


async def _auth(*_a, **_k):
    return USER


def run_route(monkeypatch, module, db, call, *, auth="get_supabase_user"):
    """Chạy route; trả (kết quả, các bảng đã gọi). Đỏ nếu có lệnh nằm trên vòng sự kiện."""
    monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(module, auth, _auth)

    async def go():
        return threading.get_ident(), await call()

    loop_thread, result = asyncio.run(go())
    assert db.calls, "ca này phải thật sự chạm DB"
    assert [c[:2] for c in db.calls if c[2] == loop_thread] == []
    return result, [c[:2] for c in db.calls]


def recorder(record, value=None):
    def call(*_a, **_k):
        record.append(threading.get_ident())
        return value
    return call
