"""Mục 1254 (D-1649) — ERROR-LOG-WHO-WHERE-1.

Tests that `unhandled_exception_handler` and `http_exception_handler` record
only `user.id` from the request's auth memo attached to `request.state` (even
after the ContextVar is reset), retry once without `user_id` on FK 23503 only,
never leak tokens/email/name/body, and keep all error-log caps intact.
"""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from fastapi import HTTPException
import httpx
import pytest
from starlette.requests import Request

import main
from services import activation_gate

# conftest._no_live_error_log_insert replaces main._insert_error_log_safely per test;
# keep the real implementation here so the 23503 retry tests execute it against FakeDB.
_REAL_INSERT_ERROR_LOG = main._insert_error_log_safely


def _run(coro):
    return asyncio.run(coro)


def _req(path: str = "/api/demo", *, memo: dict | None = None, method: str = "POST") -> Request:
    req = Request({
        "type": "http",
        "method": method,
        "path": path,
        "query_string": b"",
        "headers": [(b"authorization", b"Bearer secret-jwt-token")],
        "scheme": "http",
        "server": ("testserver", 80),
        "route": SimpleNamespace(path=path),
    })
    if memo is not None:
        req.state.activation_memo = memo
    return req


class _FKError(RuntimeError):
    def __init__(self, msg: str, code: str | None = None):
        super().__init__(msg)
        self.code = code


class _FakeInsertDB:
    def __init__(self, outcomes: list[Exception | None]):
        self.outcomes = list(outcomes)
        self.inserts: list[dict] = []

    def table(self, name: str):
        assert name == "error_logs"
        return self

    def insert(self, payload: dict):
        self.pending = dict(payload)
        return self

    def execute(self):
        self.inserts.append(dict(self.pending))
        outcome = self.outcomes.pop(0) if self.outcomes else None
        if outcome is not None:
            raise outcome
        return SimpleNamespace(data=[self.pending])


def _reset_caps(monkeypatch):
    monkeypatch.setattr(main, "_handled_5xx_log_windows", {})
    monkeypatch.setattr(main, "_handled_5xx_log_global_window", [float("-inf"), 0, False])
    monkeypatch.setattr(main, "_handled_5xx_log_tasks", set())
    monkeypatch.setattr(
        main, "_handled_5xx_log_dropped",
        {"key_limit": 0, "key_table_full": 0, "global_limit": 0, "in_flight": 0},
    )
    monkeypatch.setattr(main, "_unhandled_error_log_tasks", set())
    monkeypatch.setattr(main, "_unhandled_error_log_dropped", {"in_flight": 0})
    monkeypatch.setattr(main, "_unhandled_error_log_window", [float("-inf"), False])


def test_unhandled_and_handled_5xx_record_only_user_id_after_contextvar_reset(monkeypatch):
    _reset_caps(monkeypatch)
    captured: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", captured.append)

    memo = {
        "token": "SUPER-SECRET-TOKEN",
        "user": {"id": "11111111-1111-4111-8111-111111111111", "email": "alice@example.test", "name": "Alice"},
        "active": {"11111111-1111-4111-8111-111111111111"},
    }
    # Confirm ContextVar is cleared (simulating outer ServerErrorMiddleware after finally reset).
    assert activation_gate.current_memo() is None

    async def _exercise():
        r1 = await main.unhandled_exception_handler(_req("/api/boom", memo=memo), RuntimeError("boom"))
        await asyncio.gather(*main._unhandled_error_log_tasks)
        r2 = await main.http_exception_handler(_req("/api/handled", memo=memo), HTTPException(503, "down"))
        await asyncio.gather(*main._handled_5xx_log_tasks)
        return r1, r2

    r1, r2 = _run(_exercise())
    assert r1.status_code == 500
    assert r2.status_code == 503
    assert len(captured) == 2

    for row in captured:
        assert row["user_id"] == "11111111-1111-4111-8111-111111111111"
        blob = json.dumps(row)
        assert "SUPER-SECRET-TOKEN" not in blob
        assert "secret-jwt-token" not in blob
        assert "alice@example.test" not in blob
        assert "Alice" not in blob
        assert isinstance(row["user_id"], str)


def test_listening_unhandled_keeps_fixed_envelope_plus_user_id_only(monkeypatch):
    _reset_caps(monkeypatch)
    captured: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", captured.append)
    memo = {
        "token": "LIS-SECRET-TOKEN",
        "user": {"id": "22222222-2222-4222-8222-222222222222", "email": "bob@example.test"},
        "active": set(),
    }

    async def _exercise():
        resp = await main.unhandled_exception_handler(
            _req("/api/listening/tests/abc", memo=memo),
            RuntimeError("leaked row secret"),
        )
        await asyncio.gather(*main._unhandled_error_log_tasks)
        return resp

    resp = _run(_exercise())
    assert resp.status_code == 500
    assert len(captured) == 1
    row = captured[0]
    assert row["message"] == "Listening request failed"
    assert row["stack"] == ""
    assert row["extra"]["query"] is None
    assert row["user_id"] == "22222222-2222-4222-8222-222222222222"
    blob = json.dumps(row)
    assert "leaked row secret" not in blob
    assert "LIS-SECRET-TOKEN" not in blob
    assert "bob@example.test" not in blob


def test_unauthenticated_and_bad_token_omit_user_id(monkeypatch):
    _reset_caps(monkeypatch)
    captured: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", captured.append)

    async def _exercise():
        await main.unhandled_exception_handler(_req("/api/anon"), RuntimeError("anon boom"))
        await asyncio.gather(*main._unhandled_error_log_tasks)
        await main.http_exception_handler(
            _req("/api/bad", memo={"token": "bad", "user": None, "active": set()}),
            HTTPException(500, "fail"),
        )
        await asyncio.gather(*main._handled_5xx_log_tasks)

    _run(_exercise())
    assert len(captured) == 2
    assert "user_id" not in captured[0]
    assert "user_id" not in captured[1]


def test_middleware_attaches_same_memo_dict_and_isolates_concurrent_users(monkeypatch):
    _reset_caps(monkeypatch)
    captured: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", captured.append)

    user_a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    user_b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    barrier = asyncio.Event()
    entered = 0

    async def _route(request: Request):
        nonlocal entered
        uid = request.headers["x-test-uid"]
        tok = f"tok-{uid}"
        activation_gate.remember_user(tok, {"id": uid, "email": f"{uid}@example.test"})
        entered += 1
        if entered == 2:
            barrier.set()
        await barrier.wait()
        raise RuntimeError(f"boom-{uid}")

    from fastapi import FastAPI
    from starlette.exceptions import HTTPException as StarletteHTTPException

    sub = FastAPI()
    sub.middleware("http")(main.access_perm_memo_middleware)
    sub.add_exception_handler(Exception, main.unhandled_exception_handler)
    sub.add_exception_handler(StarletteHTTPException, main.http_exception_handler)
    sub.add_api_route("/test-1254-concurrent", _route, methods=["POST"])

    async def _exercise():
        transport = httpx.ASGITransport(app=sub, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            r1, r2 = await asyncio.gather(
                client.post("/test-1254-concurrent", headers={"x-test-uid": user_a}, json={"body_secret": "nope-a"}),
                client.post("/test-1254-concurrent", headers={"x-test-uid": user_b}, json={"body_secret": "nope-b"}),
            )
        await asyncio.gather(*main._unhandled_error_log_tasks)
        return r1, r2

    r1, r2 = _run(_exercise())
    assert r1.status_code == 500
    assert r2.status_code == 500
    by_msg = {row["message"]: row for row in captured}
    assert by_msg[f"boom-{user_a}"]["user_id"] == user_a
    assert by_msg[f"boom-{user_b}"]["user_id"] == user_b
    blob = json.dumps(captured)
    assert "nope-a" not in blob and "nope-b" not in blob
    assert "@example.test" not in blob
    assert f"tok-{user_a}" not in blob and f"tok-{user_b}" not in blob
    assert activation_gate.current_memo() is None


@pytest.mark.parametrize("exc", [
    _FKError("insert or update violates foreign key constraint", code="23503"),
    _FKError('{"code": "23503", "message": "fk violation"}'),
])
def test_fk_23503_retries_exactly_once_without_user_id(monkeypatch, exc):
    db = _FakeInsertDB([exc, None])
    monkeypatch.setattr(main, "supabase_admin", db)
    original = {
        "level": "error", "source": "backend", "message": "boom",
        "url": "/api/x", "request_id": "req-1", "user_id": "33333333-3333-4333-8333-333333333333",
    }

    _REAL_INSERT_ERROR_LOG(original)

    assert len(db.inserts) == 2
    assert db.inserts[0]["user_id"] == "33333333-3333-4333-8333-333333333333"
    assert "user_id" not in db.inserts[1]
    assert db.inserts[1]["message"] == "boom"
    # Original payload dict is not mutated.
    assert "user_id" in original


def test_non_fk_error_or_fk_without_user_id_never_retries(monkeypatch):
    db1 = _FakeInsertDB([_FKError("syntax error", code="42601"), None])
    monkeypatch.setattr(main, "supabase_admin", db1)
    _REAL_INSERT_ERROR_LOG({"message": "x", "user_id": "44444444-4444-4444-8444-444444444444"})
    assert len(db1.inserts) == 1

    db2 = _FakeInsertDB([_FKError("fk error", code="23503"), None])
    monkeypatch.setattr(main, "supabase_admin", db2)
    _REAL_INSERT_ERROR_LOG({"message": "x"})
    assert len(db2.inserts) == 1
