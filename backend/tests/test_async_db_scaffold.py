"""P0-1 (C-1.1) async-DB scaffold — flag OFF must be a perfect no-op.

These pin the facade's dual-path semantics, the flag default, the loop-lag
monitor surface, the /health/async-db endpoint, and — critically — that the
scaffold is NOT yet wired into any router (so flag-off changes nothing).
"""

from __future__ import annotations

import asyncio
import glob
import os
from pathlib import Path

from fastapi.testclient import TestClient

import database
from config import settings
from services import loop_monitor
from services.db_async import aexecute


def test_flag_defaults_off():
    assert settings.USE_ASYNC_DB is False


def test_aexecute_off_uses_sync_singleton_directly(monkeypatch):
    # Flag OFF → facade must call build(supabase_admin).execute() directly and
    # NEVER touch the async client.
    monkeypatch.setattr(settings, "USE_ASYNC_DB", False)
    sentinel_client = object()
    monkeypatch.setattr(database, "supabase_admin", sentinel_client)

    async def _boom():  # must not be called when flag is off
        raise AssertionError("async client must not be used when USE_ASYNC_DB is off")

    monkeypatch.setattr(database, "get_supabase_async", _boom)

    seen = {}

    class FakeBuilder:
        def __init__(self, client):
            seen["client"] = client

        def execute(self):  # sync — exactly today's call
            seen["executed"] = True
            return "SYNC_RESULT"

    result = asyncio.run(aexecute(lambda c: FakeBuilder(c)))
    assert result == "SYNC_RESULT"
    assert seen["client"] is sentinel_client
    assert seen["executed"] is True


def test_aexecute_on_awaits_async_client(monkeypatch):
    # Flag ON → facade awaits build(async_client).execute().
    monkeypatch.setattr(settings, "USE_ASYNC_DB", True)
    fake_client = object()

    async def _fake_get():
        return fake_client

    monkeypatch.setattr(database, "get_supabase_async", _fake_get)

    seen = {}

    class FakeAsyncBuilder:
        def __init__(self, client):
            seen["client"] = client

        async def execute(self):  # coroutine — awaited
            seen["executed"] = True
            return "ASYNC_RESULT"

    result = asyncio.run(aexecute(lambda c: FakeAsyncBuilder(c)))
    assert result == "ASYNC_RESULT"
    assert seen["client"] is fake_client
    assert seen["executed"] is True


def test_loop_monitor_snapshot_shape():
    snap = loop_monitor.snapshot()
    for key in (
        "samples",
        "interval_s",
        "lag_ms_last",
        "lag_ms_max",
        "lag_ms_p50",
        "lag_ms_p95",
        "running",
    ):
        assert key in snap, f"missing {key}"


def test_health_async_db_endpoint_reports_baseline(monkeypatch):
    # PC-J275: the saturation snapshot is admin-only, so this baseline reads it
    # as an admin. The anonymous status-only body is pinned in test_health.py
    # (test_health_async_db_anonymous_gets_status_only and the non-admin token
    # case through the real _is_admin).
    from main import app
    from routers import health as health_module

    async def _admin(_authorization):
        return True

    monkeypatch.setattr(health_module, "_is_admin", _admin)

    client = TestClient(app)
    r = client.get("/health/async-db", headers={"Authorization": "Bearer admin"})
    assert r.status_code == 200
    body = r.json()
    assert body["use_async_db"] is False
    assert body["async_client_initialised"] is False
    assert "event_loop_lag" in body
    assert "lag_ms_p95" in body["event_loop_lag"]
    # PC-J55 stall instrumentation: flag-ON call stats, async pool (none with
    # the flag off) and the default executor shared by to_thread sections.
    for key in ("calls", "transport_errors", "retries", "in_flight",
                "oldest_in_flight_ms", "ms_p95", "ms_max"):
        assert key in body["aexecute"], f"missing aexecute.{key}"
    assert body["postgrest_pool"] is None
    assert "executor" in body


_BACKEND = Path(__file__).resolve().parent.parent


def _facade_users(subdir, root=_BACKEND):
    # PC-J96 (spec 0036 FR-005): every module under the package, subpackages
    # included (e.g. services/grading_providers/), keyed by its path relative
    # to the package so a nested user can't hide behind a top-level basename.
    base = Path(root) / subdir
    wired = set()
    for path in base.rglob("*.py"):
        if " 2.py" in path.name:  # ignore stray ` 2` dupes
            continue
        rel = path.relative_to(base).as_posix()
        if rel == "db_async.py":
            continue
        src = path.read_text(encoding="utf-8")
        if "services.db_async" in src or "aexecute(" in src:
            wired.add(rel)
    return wired


def test_facade_scanner_reaches_subpackages(tmp_path):
    # The allowlist pin below is only as strong as this scan: a facade user in
    # a nested package must be reported, with its subpackage path.
    pkg = tmp_path / "services"
    (pkg / "nested" / "deeper").mkdir(parents=True)
    (pkg / "db_async.py").write_text("async def aexecute(build): ...\n")
    (pkg / "top.py").write_text("x = 1\n")
    (pkg / "nested" / "__init__.py").write_text("")
    (pkg / "nested" / "uses_import.py").write_text(
        "from services.db_async import aexecute\n")
    (pkg / "nested" / "deeper" / "uses_call.py").write_text(
        "async def f(db):\n    return await db.aexecute(lambda c: c)\n")
    assert _facade_users("services", root=tmp_path) == {
        "nested/uses_import.py",
        "nested/deeper/uses_call.py",
    }


def test_only_grading_and_auth_layer_are_wired_to_facade():
    # P0-1 Phase 2 wired grading.py; PC-J05 (D1a) wired the per-request auth and
    # permission checks. Flipping USE_ASYNC_DB on may change ONLY these paths —
    # sessions/reading/listening/admin data routes are later phases.
    #   routers/admin/__init__.py — require_admin / require_instructor role read only
    #   routers/auth.py  — /auth/me and /auth/check-active
    assert _facade_users("routers") == {"grading.py", "admin/__init__.py", "auth.py"}
    assert _facade_users("services") == {
        "activation_gate.py",          # learner gate is_active read
        "account_deletion_gate.py",    # learner gate pending-deletion read (0100 FR-003, called from activation_gate)
        "access_code_permissions.py",  # live permissions + /api/student/permissions
        "student_service.py",          # afetch_linked_student (writing bridge)
    }


def test_admin_router_uses_facade_only_in_staff_role_guard():
    # admin.py is wired for the guard's role read, not for any admin data route.
    src = open(os.path.join(os.path.dirname(__file__), "..", "routers", "admin", "__init__.py"),
               encoding="utf-8").read()
    assert src.count("aexecute(") == 1
    guard = src[src.index("async def _staff_role_row"):src.index("async def require_admin")]
    assert "aexecute(" in guard


def test_flag_twins_take_the_facade_only_from_auth_me():
    # PC-J05 (Codex P2 on #1835): /auth/me's per-user flag and runtime-flag
    # reads have async twins that await whatever executor the caller passes.
    # The two flag modules never pick a client or read USE_ASYNC_DB, and only
    # routers/auth.py hands them the facade, so the flag still switches only
    # the /auth/me path in scope.
    backend = os.path.join(os.path.dirname(__file__), "..")
    for name in ("feature_flags.py", "runtime_flags.py"):
        src = open(os.path.join(backend, "services", name), encoding="utf-8").read()
        assert "services.db_async" not in src and "aexecute(" not in src, name
        assert "settings.USE_ASYNC_DB" not in src, name
    callers = set()
    for sub in ("routers", "services"):
        for path in glob.glob(os.path.join(backend, sub, "**", "*.py"), recursive=True):
            src = open(path, encoding="utf-8").read()
            if "ais_flashcard_enabled(" in src or "ais_enabled(" in src:
                callers.add(os.path.relpath(path, backend))
    assert callers == {
        os.path.join("routers", "auth.py"),
        # 1098: hands in its own executor (shared async client with a 2 s
        # deadline), never the facade, and does not read USE_ASYNC_DB.
        os.path.join("services", "ai_budget.py"),
        os.path.join("services", "feature_flags.py"),
        os.path.join("services", "runtime_flags.py"),
    }
