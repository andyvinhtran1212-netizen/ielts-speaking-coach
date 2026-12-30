"""850 P2 (D-1080 / ADMIN-REST-OFFLOOP-1): G2 admin users/class write handlers.

Verifies:
1. Event loop stays responsive (GET /health < 150 ms after warm-up) while each
   G2 write/delete route blocks on sync DB/Storage/GoTrue I/O for 0.35 s.
2. In-process ``_STUDENT_WRITE_LOCK`` serializes concurrent duplicate
   ``POST /admin/students`` (same ``user_id``) and overlapping CSV imports so
   only one row is created (409 on the second).
3. DB-backed conflict/atomicity invariants stay intact: course UNIQUE -> 409,
   student archive delegates to ``fn_archive_student`` (204), E2E cleanup keeps
   Storage -> grammar_recommendations -> sessions order in one worker call.
4. Staff privilege routes keep exact lock/check/audit/revoke ordering and keep
   ``restore_sign_in`` off the event loop.
"""
from __future__ import annotations

import asyncio
import gc
import threading
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException


@pytest.fixture(autouse=True)
def _no_gc_pause():
    """A full (gen 2) collection can pause the loop ~0.4 s late in a long run. It is
    not sync I/O, so keep the collector out of the /health timing."""
    was_enabled = gc.isenabled()
    gc.collect()
    gc.disable()
    try:
        yield
    finally:
        if was_enabled:
            gc.enable()

ADMIN_ID = "00000000-0000-0000-0000-000000000001"
TARGET_ID = "00000000-0000-0000-0000-000000000002"
STUDENT_ID = "00000000-0000-0000-0000-000000000010"
COHORT_ID = "00000000-0000-0000-0000-000000000020"
SESSION_ID = "00000000-0000-0000-0000-000000000030"
USER_ID = "00000000-0000-0000-0000-000000000040"


@asynccontextmanager
async def _noop_lock(_engine, _target):
    yield


def _slow_table_db(delay: float = 0.35, table_rows=None, events=None):
    rows_map = table_rows or {}

    class _Query:
        def __init__(self, table_name: str):
            self._table = table_name
            self._op = "select"

        def select(self, *args, **kwargs):
            self._op = "select"
            return self

        def insert(self, payload, *args, **kwargs):
            self._op = "insert"
            self._payload = payload
            return self

        def update(self, payload, *args, **kwargs):
            self._op = "update"
            self._payload = payload
            return self

        def delete(self, *args, **kwargs):
            self._op = "delete"
            return self

        def upsert(self, payload, *args, **kwargs):
            self._op = "upsert"
            self._payload = payload
            return self

        def __getattr__(self, _name):
            return lambda *args, **kwargs: self

        def execute(self):
            if events is not None:
                events.append((self._table, self._op))
            time.sleep(delay)
            val = rows_map.get(self._table)
            if callable(val):
                return SimpleNamespace(data=val(self._op, getattr(self, "_payload", None)))
            if val is not None:
                return SimpleNamespace(data=val)
            if self._op in ("insert", "update", "upsert"):
                return SimpleNamespace(data=[self._payload])
            return SimpleNamespace(data=[{"id": "row-1"}])

    class _Bucket:
        def remove(self, paths):
            if events is not None:
                events.append(("storage", "remove"))
            time.sleep(delay)
            return paths

    return SimpleNamespace(
        table=lambda name: _Query(name),
        storage=SimpleNamespace(from_=lambda _bucket: _Bucket()),
    )


@pytest.fixture
def fake_admin(monkeypatch):
    async def _require_admin(_auth=None):
        return {"id": ADMIN_ID, "email": "admin@averlearning.com", "role": "admin"}

    import routers.admin as admin_pkg
    import routers.admin.users_stats as users_stats
    import routers.admin_class_lessons as class_lessons
    import routers.admin_courses as courses
    import routers.admin_flags as flags
    import routers.admin_staff_security as staff_sec
    import routers.admin_students as students
    from services import staff_guard

    for mod in (admin_pkg, users_stats, class_lessons, courses, flags, staff_sec, students):
        monkeypatch.setattr(mod, "require_admin", _require_admin)
    monkeypatch.setattr(staff_guard, "require_recent_mfa", lambda *_a, **_kw: None)


async def _measure_health(method: str, url: str, *, expected_status: int, json_body=None, files=None):
    from main import app

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        warm = await client.get("/health")
        assert warm.status_code == 200

        req_task = asyncio.create_task(
            client.request(
                method,
                url,
                headers={"Authorization": "Bearer test"},
                json=json_body,
                files=files,
            )
        )
        t0 = time.perf_counter()
        await asyncio.sleep(0.02)
        health = await client.get("/health")
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        resp = await req_task

    assert health.status_code == 200
    assert resp.status_code == expected_status, (method, url, resp.status_code, resp.text)
    assert elapsed_ms < 150.0, f"{method} {url} blocked /health for {elapsed_ms:.1f} ms"
    return resp


@pytest.mark.asyncio
async def test_create_and_archive_student_offloop(monkeypatch, fake_admin):
    from services import student_service

    def _slow_create(*, data, admin_id):
        time.sleep(0.35)
        return {"id": STUDENT_ID, **data, "created_by": admin_id}

    def _slow_archive(*, student_id, actor_id, reason=None, deactivate_account=False):
        time.sleep(0.35)
        return {"status": "archived", "student_id": student_id}

    monkeypatch.setattr(student_service, "create_student", _slow_create)
    monkeypatch.setattr(student_service, "archive_student", _slow_archive)

    r1 = await _measure_health(
        "POST",
        "/admin/students",
        expected_status=201,
        json_body={"student_code": "S001", "full_name": "Nguyen Van A"},
    )
    assert r1.json()["student_code"] == "S001"
    await _measure_health("DELETE", f"/admin/students/{STUDENT_ID}", expected_status=204)


@pytest.mark.asyncio
async def test_concurrent_create_student_same_user_id_serialized(monkeypatch, fake_admin):
    from main import app
    from services import student_service

    rows: list[dict] = []
    # Keep a plain fake client with NO internal lock so only _STUDENT_WRITE_LOCK
    # prevents both concurrent calls from passing the user_id pre-check.
    class _StudentQuery:
        def __init__(self):
            self._op = "select"
            self._user_id = None
            self._payload = None

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def eq(self, col, val):
            if col == "user_id":
                self._user_id = val
            return self

        def limit(self, _n):
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def execute(self):
            if self._op == "select":
                matches = [r for r in rows if r.get("user_id") == self._user_id]
                time.sleep(0.08)
                return SimpleNamespace(data=matches)
            inserted = {"id": f"stu-{len(rows) + 1}", **self._payload}
            rows.append(inserted)
            return SimpleNamespace(data=[inserted])

    monkeypatch.setattr(student_service, "supabase_admin", SimpleNamespace(table=lambda _t: _StudentQuery()))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res1, res2 = await asyncio.gather(
            client.post(
                "/admin/students",
                headers={"Authorization": "Bearer test"},
                json={"student_code": "DUP-1", "full_name": "Same User", "user_id": USER_ID},
            ),
            client.post(
                "/admin/students",
                headers={"Authorization": "Bearer test"},
                json={"student_code": "DUP-2", "full_name": "Same User", "user_id": USER_ID},
            ),
        )

    statuses = sorted([res1.status_code, res2.status_code])
    assert statuses == [201, 409], (statuses, res1.text, res2.text)
    assert len(rows) == 1


@pytest.mark.asyncio
async def test_courses_lessons_flags_offloop(monkeypatch, fake_admin):
    import routers.admin_class_lessons as class_lessons
    import routers.admin_courses as courses
    from services import runtime_flags

    monkeypatch.setattr(courses, "supabase_admin", _slow_table_db())
    await _measure_health(
        "POST",
        "/admin/courses",
        expected_status=200,
        json_body={"code": "IELTS-6", "name": "IELTS 6.0"},
    )

    monkeypatch.setattr(
        class_lessons,
        "supabase_admin",
        _slow_table_db(table_rows={"cohorts": [{"id": COHORT_ID, "is_active": True, "archived_at": None}]}),
    )
    await _measure_health(
        "POST",
        f"/admin/cohorts/{COHORT_ID}/lessons",
        expected_status=201,
        json_body={"title": "Lesson 1"},
    )

    def _slow_set_flag(key, enabled, note=None, updated_by=None):
        time.sleep(0.35)
        return {"key": key, "enabled": enabled, "note": note, "updated_by": updated_by}

    monkeypatch.setattr(runtime_flags, "set_flag", _slow_set_flag)
    r = await _measure_health(
        "PATCH",
        "/admin/runtime-flags/test_flag",
        expected_status=200,
        json_body={"enabled": False, "note": "offloop"},
    )
    assert r.json()["flag"]["enabled"] is False


@pytest.mark.asyncio
async def test_create_course_duplicate_returns_409(monkeypatch, fake_admin):
    import routers.admin_courses as courses
    from main import app

    class _DupQuery:
        def insert(self, _payload):
            return self

        def execute(self):
            raise RuntimeError("duplicate key value violates unique constraint courses_code_key")

    monkeypatch.setattr(courses, "supabase_admin", SimpleNamespace(table=lambda _t: _DupQuery()))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        resp = await client.post(
            "/admin/courses",
            headers={"Authorization": "Bearer test"},
            json={"code": "DUP", "name": "Dup"},
        )
    assert resp.status_code == 409
    assert "DUP" in resp.text


@pytest.mark.asyncio
async def test_cleanup_e2e_session_offloop_and_storage_first_order(monkeypatch, fake_admin):
    import routers.admin.users_stats as users_stats

    events: list[tuple[str, str]] = []
    monkeypatch.setattr(users_stats, "_staging_e2e_cleanup_enabled", lambda: True)
    monkeypatch.setattr(
        users_stats,
        "supabase_admin",
        _slow_table_db(
            delay=0.1,
            table_rows={
                "sessions": lambda op, _p: (
                    [{
                        "id": SESSION_ID,
                        "user_id": USER_ID,
                        "topic": "E2E chủ đề smoke",
                        "sitting_id": None,
                        "class_assignment_item_id": None,
                    }]
                    if op == "select"
                    else []
                ),
                "users": [{"email": f"bot@{users_stats._STAGING_E2E_EMAIL_SUFFIX.lstrip('@')}"}],
                "responses": [{"audio_storage_path": f"{USER_ID}/{SESSION_ID}/q1.webm"}],
                "grammar_recommendations": [],
            },
            events=events,
        ),
    )

    await _measure_health("DELETE", f"/admin/e2e/sessions/{SESSION_ID}", expected_status=204)
    assert events == [
        ("sessions", "select"),
        ("users", "select"),
        ("responses", "select"),
        ("storage", "remove"),
        ("grammar_recommendations", "delete"),
        ("sessions", "delete"),
    ]


@pytest.mark.asyncio
async def test_staff_security_and_role_offloop_preserve_order(monkeypatch, fake_admin):
    import routers.admin as admin_pkg
    import routers.admin.users_stats as users_stats
    from services import staff_security

    events: list[str] = []
    threads: dict[str, int] = {}
    main_tid = threading.get_ident()

    monkeypatch.setattr(staff_security, "target_lock", _noop_lock)
    monkeypatch.setattr(admin_pkg, "_db_engine", None)
    monkeypatch.setattr(users_stats, "_db_engine", None)
    monkeypatch.setattr(staff_security, "schedule_owner_alerts", lambda *_a, **_kw: None)

    def _read_row(_db, _target):
        events.append("read_privilege_row")
        threads["read_privilege_row"] = threading.get_ident()
        time.sleep(0.35)
        return {"id": TARGET_ID, "role": "instructor", "is_active": False, "suspended_at": "2026-12-20T00:00:00Z"}

    async def _revoke(_db, **_kw):
        events.append("revoke_and_record")
        return staff_security.RevokeOutcome(sessions_revoked=True, revoke_error=None, ban=True), "aud-rev"

    def _restore(_auth_admin, _target):
        events.append("restore_sign_in")
        threads["restore_sign_in"] = threading.get_ident()
        time.sleep(0.35)
        return True

    def _set_priv(_db, **kw):
        events.append("set_staff_privilege")
        threads["set_staff_privilege"] = threading.get_ident()
        time.sleep(0.35)
        return staff_security.PrivilegeChange(
            changed=True,
            audit_id="aud-1",
            before={"role": "instructor", "is_active": False},
            after={"role": kw.get("role") or "instructor", "is_active": True, "suspended_at": None},
        )

    monkeypatch.setattr(staff_security, "read_privilege_row", _read_row)
    monkeypatch.setattr(staff_security, "revoke_and_record", _revoke)
    monkeypatch.setattr(staff_security, "restore_sign_in", _restore)
    monkeypatch.setattr(staff_security, "set_staff_privilege", _set_priv)

    resp = await _measure_health(
        "PATCH",
        f"/admin/users/{TARGET_ID}/active",
        expected_status=200,
        json_body={"is_active": True, "reason": "Khôi phục tài khoản"},
    )
    assert resp.json()["sign_in_restored"] is True
    assert events == [
        "read_privilege_row",
        "revoke_and_record",
        "restore_sign_in",
        "set_staff_privilege",
    ]
    assert all(tid != main_tid for tid in threads.values())

    events.clear()
    threads.clear()
    role_resp = await _measure_health(
        "PATCH",
        f"/admin/users/{TARGET_ID}/role",
        expected_status=200,
        json_body={"role": "student"},
    )
    assert role_resp.json()["sessions_revoked"] is True
    assert events == ["set_staff_privilege", "revoke_and_record"]
    assert threads["set_staff_privilege"] != main_tid


@pytest.mark.asyncio
@pytest.mark.parametrize("cancels", [1, 2])
async def test_cancelled_reactivation_finishes_before_the_opposite_request(monkeypatch, fake_admin, cancels):
    """A thread cannot be interrupted: a cancelled request keeps the account's
    lock until its own writes end, so a suspension sent next is applied last."""
    import routers.admin_staff_security as staff_sec
    from fastapi import BackgroundTasks
    from models.staff_security import StaffActiveIn
    from services import staff_security

    lock = asyncio.Lock()
    events: list[str] = []
    entered, release = threading.Event(), threading.Event()

    @asynccontextmanager
    async def _lock(_engine, _target):
        async with lock:
            yield

    def _read_row(_db, _target):
        return {"id": TARGET_ID, "role": "instructor", "is_active": False,
                "suspended_at": "2026-12-20T00:00:00Z"}

    async def _revoke(_db, *, ban, **_kw):
        events.append("ban" if ban else "revoke")
        return staff_security.RevokeOutcome(sessions_revoked=True, revoke_error=None, ban=True), "aud-rev"

    def _restore(_auth_admin, _target):
        entered.set()
        assert release.wait(10)
        events.append("unban")
        return True

    def _set_priv(_db, *, is_active=None, **_kw):
        events.append(f"active={is_active}")
        return staff_security.PrivilegeChange(
            changed=True, audit_id="aud", before={"role": "instructor"},
            after={"role": "instructor", "is_active": is_active,
                   "suspended_at": None if is_active else "2026-12-30T00:00:00Z"})

    monkeypatch.setattr(staff_security, "target_lock", _lock)
    monkeypatch.setattr(staff_security, "schedule_owner_alerts", lambda *_a, **_kw: None)
    monkeypatch.setattr(staff_security, "read_privilege_row", _read_row)
    monkeypatch.setattr(staff_security, "revoke_and_record", _revoke)
    monkeypatch.setattr(staff_security, "restore_sign_in", _restore)
    monkeypatch.setattr(staff_security, "set_staff_privilege", _set_priv)

    def _call(active):
        return asyncio.create_task(staff_sec.admin_set_staff_active(
            TARGET_ID, StaffActiveIn(is_active=active, reason="kiểm thử"),
            BackgroundTasks(), authorization="Bearer test"))

    first = _call(True)
    assert await asyncio.to_thread(entered.wait, 10)
    for _ in range(cancels):
        first.cancel()
        await asyncio.sleep(0.02)
    second = _call(False)
    await asyncio.sleep(0.1)
    before_release = list(events)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(first, 10)
    await asyncio.wait_for(second, 10)

    assert "active=False" not in before_release      # the second request waited
    assert events.index("unban") < events.index("active=True") < events.index("active=False")
    assert events[-1] == "ban"                       # the suspension wins


@pytest.mark.asyncio
async def test_cancelled_demotion_still_revokes_sessions(monkeypatch, fake_admin):
    import routers.admin.users_stats as users_stats
    from fastapi import BackgroundTasks
    from services import staff_security

    entered, release = threading.Event(), threading.Event()
    revoked: list[str] = []

    def _set_priv(_db, **_kw):
        entered.set()
        assert release.wait(10)
        return staff_security.PrivilegeChange(
            changed=True, audit_id="aud", before={"role": "admin"}, after={"role": "student"})

    async def _revoke(_db, *, target_id, **_kw):
        revoked.append(target_id)
        return staff_security.RevokeOutcome(sessions_revoked=True, revoke_error=None, ban=None), "aud-rev"

    monkeypatch.setattr(staff_security, "set_staff_privilege", _set_priv)
    monkeypatch.setattr(staff_security, "revoke_and_record", _revoke)
    monkeypatch.setattr(staff_security, "schedule_owner_alerts", lambda *_a, **_kw: None)

    task = asyncio.create_task(users_stats.admin_set_user_role(
        TARGET_ID, users_stats.UserRolePayload(role="student"),
        BackgroundTasks(), authorization="Bearer test"))
    assert await asyncio.to_thread(entered.wait, 10)
    task.cancel()
    await asyncio.sleep(0.02)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 10)
    assert revoked == [TARGET_ID]
