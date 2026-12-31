"""Tests for shared advisory lock on exam import and diagnostic session creation (1447)."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import sys
import threading
import time
import weakref
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import yaml
from fastapi import FastAPI, HTTPException

from routers import admin_exams
from routers import grammar_diagnostic as diagnostic
from services import cross_process_lock


BUSY_MSG = "Đang có lượt nhập đề khác. Đợi một chút rồi nhập lại."
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.dirname(TESTS_DIR)
CHILD_PATH = os.pathsep.join((BACKEND_DIR, TESTS_DIR))


class _FakeConn:
    def __init__(self, *, begin_error=None, exec_error=None, lock_delay=0.0):
        self.begin_error = begin_error
        self.exec_error = exec_error
        self.lock_delay = lock_delay
        self.began = False
        self.closed = False
        self.statements: list[tuple[str, dict | None]] = []

    async def begin(self):
        if self.begin_error is not None:
            raise self.begin_error
        self.began = True

    async def execute(self, stmt, params=None):
        sql = str(stmt)
        self.statements.append((sql, params))
        if "pg_advisory_xact_lock" in sql:
            if self.lock_delay:
                await asyncio.sleep(self.lock_delay)
            if self.exec_error is not None:
                raise self.exec_error
        return SimpleNamespace()

    async def close(self):
        self.closed = True


class _Awaitable:
    def __init__(self, factory):
        self._factory = factory

    def __await__(self):
        return self._factory().__await__()


class _FakeEngine:
    def __init__(
        self,
        *,
        connect_error=None,
        connect_delay=0.0,
        begin_error=None,
        exec_error=None,
        lock_delay=0.0,
    ):
        self.connect_error = connect_error
        self.connect_delay = connect_delay
        self.begin_error = begin_error
        self.exec_error = exec_error
        self.lock_delay = lock_delay
        self.connect_calls = 0
        self.conns: list[_FakeConn] = []
        self.cancelled_connects = 0

    def connect(self):
        # Like SQLAlchemy's ``AsyncEngine.connect()``: awaitable, not a coroutine.
        return _Awaitable(self._connect)

    async def _connect(self):
        self.connect_calls += 1
        if self.connect_delay:
            try:
                await asyncio.sleep(self.connect_delay)
            except asyncio.CancelledError:
                self.cancelled_connects += 1
                raise
        if self.connect_error is not None:
            raise self.connect_error
        conn = _FakeConn(
            begin_error=self.begin_error,
            exec_error=self.exec_error,
            lock_delay=self.lock_delay,
        )
        self.conns.append(conn)
        return conn


def _exam_md(title: str = "Sample") -> str:
    return "---\n" + yaml.safe_dump({
        "exam_source": "toeic_rc",
        "code": "LOCK-1447",
        "title": title,
        "questions": [{
            "q_num": 1,
            "prompt": f"Prompt {title}",
            "answer": "A",
            "options": [{"label": "A", "text": "one"}, {"label": "B", "text": "two"}],
        }],
    }) + "---\n"


@pytest.fixture(autouse=True)
def _reset_lock_engine(monkeypatch):
    monkeypatch.setattr(cross_process_lock, "_engine", None)
    yield
    cross_process_lock.set_engine(None)


@pytest.fixture
def admin_app(monkeypatch):
    app = FastAPI()
    monkeypatch.setattr(admin_exams, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    app.include_router(admin_exams.router)
    return app


@pytest.fixture
def learner_env(monkeypatch):
    monkeypatch.setattr(diagnostic, "_learner_write_locks", weakref.WeakValueDictionary())
    monkeypatch.setattr(
        diagnostic,
        "get_supabase_user",
        AsyncMock(return_value={"id": "00000000-0000-0000-0000-000000001447"}),
    )

    def _fake_create_session(user_id, **kwargs):
        return {
            "id": "session-1447",
            "status": "in_progress",
            "phase": "BASELINE",
            "mode": kwargs.get("mode", "ENTRY"),
            "module": kwargs.get("module", "GENERAL"),
            "test_length": kwargs.get("test_length", "QUICK"),
            "objective_limit": 28,
            "answered": 0,
            "remaining": 28,
            "class_assignment_item_id": kwargs.get("class_assignment_item_id"),
            "calibration": "provisional",
            "live_calibrated_ready": False,
        }

    calls = []

    def _wrapped(user_id, **kwargs):
        calls.append((user_id, kwargs))
        return _fake_create_session(user_id, **kwargs)

    monkeypatch.setattr(diagnostic.service, "create_session", _wrapped)
    return calls


# ── Case 1: Lock unavailable ──────────────────────────────────────────────────

def test_admin_import_lock_unavailable_returns_503_with_zero_writes(admin_app, monkeypatch):
    engine = _FakeEngine(exec_error=TimeoutError("lock timeout"))
    cross_process_lock.set_engine(engine)
    writes = []
    monkeypatch.setattr(admin_exams.exam_service, "import_exam", lambda *a, **kw: writes.append((a, kw)))

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=admin_app), base_url="http://test") as client:
            return await client.post("/admin/exams/import?dry_run=false", files={"file": ("e.md", _exam_md())})

    resp = asyncio.run(scenario())
    assert resp.status_code == 503
    assert resp.json()["detail"] == {"error_code": "shared_lock_busy", "message": BUSY_MSG}
    assert writes == []
    assert engine.connect_calls == 1
    assert engine.conns[0].closed is True


def test_learner_diagnostic_open_lock_unavailable_proceeds_and_logs(learner_env, caplog):
    engine = _FakeEngine(exec_error=TimeoutError("lock timeout"))
    cross_process_lock.set_engine(engine)

    with caplog.at_level(logging.WARNING, logger=cross_process_lock.__name__):
        resp = asyncio.run(diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok"))

    assert resp["id"] == "session-1447"
    assert len(learner_env) == 1
    assert engine.connect_calls == 1
    assert engine.conns[0].closed is True
    assert any("lock failed" in r.message for r in caplog.records)


# ── Case 2: Missing DATABASE_URL & broken connection ─────────────────────────

def test_missing_database_url_admin_and_learner_proceed_and_log(
    admin_app, learner_env, monkeypatch, caplog,
):
    monkeypatch.setattr(cross_process_lock.settings, "DATABASE_URL", "")
    writes = []

    def _fake_import(text, *, dry_run):
        writes.append(dry_run)
        return {"ok": True, "committed": True, "test_id": "t-1", "questions": 1}

    monkeypatch.setattr(admin_exams.exam_service, "import_exam", _fake_import)

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=admin_app), base_url="http://test") as client:
            admin_resp = await client.post(
                "/admin/exams/import?dry_run=false", files={"file": ("e.md", _exam_md())}
            )
        learner_resp = await diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok")
        return admin_resp, learner_resp

    with caplog.at_level(logging.WARNING, logger=cross_process_lock.__name__):
        admin_resp, learner_resp = asyncio.run(scenario())

    assert admin_resp.status_code == 200
    assert writes == [False]
    assert learner_resp["id"] == "session-1447"
    assert len(learner_env) == 1
    unset_logs = [r for r in caplog.records if "DATABASE_URL unset" in r.message]
    assert len(unset_logs) == 2


def test_broken_connection_admin_503_and_learner_proceeds_with_log(
    admin_app, learner_env, monkeypatch, caplog,
):
    engine = _FakeEngine(connect_error=OSError("connection refused"))
    cross_process_lock.set_engine(engine)
    writes = []
    monkeypatch.setattr(admin_exams.exam_service, "import_exam", lambda *a, **kw: writes.append((a, kw)))

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=admin_app), base_url="http://test") as client:
            admin_resp = await client.post(
                "/admin/exams/import?dry_run=false", files={"file": ("e.md", _exam_md())}
            )
        learner_resp = await diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok")
        return admin_resp, learner_resp

    with caplog.at_level(logging.WARNING, logger=cross_process_lock.__name__):
        admin_resp, learner_resp = asyncio.run(scenario())

    assert admin_resp.status_code == 503
    assert admin_resp.json()["detail"] == {"error_code": "shared_lock_busy", "message": BUSY_MSG}
    assert writes == []
    assert learner_resp["id"] == "session-1447"
    assert len(learner_env) == 1
    connect_logs = [r for r in caplog.records if "connect failed" in r.message]
    assert len(connect_logs) == 2


# ── Case 3: Pool saturated -> learner still opens within 2s ──────────────────

def test_pool_full_learner_proceeds_within_2_seconds(learner_env, caplog):
    assert cross_process_lock.POOL_SIZE == 2
    assert cross_process_lock.MAX_OVERFLOW == 2
    assert cross_process_lock.ADMIN_LOCK_TIMEOUT_SECONDS == 5.0
    assert cross_process_lock.LEARNER_LOCK_TIMEOUT_SECONDS == 2.0

    engine = _FakeEngine(connect_delay=10.0)
    cross_process_lock.set_engine(engine)

    t0 = time.monotonic()
    with caplog.at_level(logging.WARNING, logger=cross_process_lock.__name__):
        resp = asyncio.run(diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok"))
    elapsed = time.monotonic() - t0

    assert resp["id"] == "session-1447"
    assert len(learner_env) == 1
    assert 1.9 <= elapsed <= 2.6
    assert engine.cancelled_connects == 1
    assert any("connect failed" in r.message for r in caplog.records)


# ── Case 4: Assigned diagnostic skips shared lock ────────────────────────────

def test_assigned_diagnostic_session_does_not_acquire_shared_lock(learner_env):
    engine = _FakeEngine()
    cross_process_lock.set_engine(engine)

    resp = asyncio.run(
        diagnostic.create_session(
            diagnostic.SessionCreate(class_assignment_item_id="assign-1"),
            authorization="tok",
        )
    )
    assert resp["id"] == "session-1447"
    assert len(learner_env) == 1
    assert engine.connect_calls == 0


# ── Case 5: Cancellation keeps shared lock until worker thread ends ──────────

def test_admin_import_cancelled_keeps_shared_lock_until_write_ends(admin_app, monkeypatch):
    engine = _FakeEngine()
    cross_process_lock.set_engine(engine)
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def _blocking_import(text, *, dry_run):
        started.set()
        assert release.wait(5)
        finished.set()
        return {"ok": True, "committed": True, "test_id": "t-1", "questions": 1}

    monkeypatch.setattr(admin_exams.exam_service, "import_exam", _blocking_import)

    async def scenario():
        loop = asyncio.get_running_loop()
        started_async = asyncio.Event()
        orig = _blocking_import

        def _wrapped(text, *, dry_run):
            loop.call_soon_threadsafe(started_async.set)
            return orig(text, dry_run=dry_run)

        monkeypatch.setattr(admin_exams.exam_service, "import_exam", _wrapped)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=admin_app), base_url="http://test") as client:
            task = asyncio.create_task(
                client.post("/admin/exams/import?dry_run=false", files={"file": ("e.md", _exam_md())})
            )
            await asyncio.wait_for(started_async.wait(), 5)
            task.cancel()
            await asyncio.sleep(0.05)
            task.cancel()
            await asyncio.sleep(0.05)
            closed_while_running = engine.conns[0].closed
            release.set()
            result, = await asyncio.gather(task, return_exceptions=True)
            assert isinstance(result, asyncio.CancelledError)
        assert finished.is_set()
        return closed_while_running, engine.conns[0].closed

    closed_while_running, closed_after = asyncio.run(scenario())
    assert closed_while_running is False
    assert closed_after is True


def test_learner_diagnostic_open_cancelled_keeps_shared_lock_until_write_ends(learner_env, monkeypatch):
    engine = _FakeEngine()
    cross_process_lock.set_engine(engine)
    release = threading.Event()
    finished = threading.Event()

    async def scenario():
        loop = asyncio.get_running_loop()
        started_async = asyncio.Event()

        def _blocking_create(user_id, **kwargs):
            loop.call_soon_threadsafe(started_async.set)
            assert release.wait(5)
            finished.set()
            return {"id": "session-1447"}

        monkeypatch.setattr(diagnostic.service, "create_session", _blocking_create)
        task = asyncio.create_task(
            diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok")
        )
        await asyncio.wait_for(started_async.wait(), 5)
        task.cancel()
        await asyncio.sleep(0.05)
        task.cancel()
        await asyncio.sleep(0.05)
        closed_while_running = engine.conns[0].closed
        release.set()
        result, = await asyncio.gather(task, return_exceptions=True)
        assert isinstance(result, asyncio.CancelledError)
        assert finished.is_set()
        return closed_while_running, engine.conns[0].closed

    closed_while_running, closed_after = asyncio.run(scenario())
    assert closed_while_running is False
    assert closed_after is True


# ── Cases 6–8: Real Postgres, two processes (TEST_PG_URL / REQUIRE_PG) ───────

def _pg_url() -> str:
    url = os.environ.get("TEST_PG_URL", "").strip()
    if not url:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("TEST_PG_URL is required")
        pytest.skip("Disposable TEST_PG_URL is not configured")
    return url


def _start_together(*procs):
    """Release every child only after all have finished importing, then collect output."""
    for proc in procs:
        line = proc.stdout.readline().strip()
        assert line == "READY", proc.stderr.read()
    for proc in procs:
        proc.stdin.write("go\n")
        proc.stdin.flush()
    return [proc.communicate(timeout=20) for proc in procs]


def test_pg_two_admin_imports_keep_single_version():
    url = _pg_url()
    script = r"""
import asyncio, json, os, sys, time
from types import SimpleNamespace
import sync_pg
from services import cross_process_lock, exam_service
from routers import admin_exams

url = os.environ["TEST_PG_URL"]
schema = os.environ["LOCK_TEST_SCHEMA"]
revision = os.environ["LOCK_TEST_REV"]
cross_process_lock.settings.DATABASE_URL = url

class _PGDB:
    def __init__(self):
        self.conn = sync_pg.connect(url)
    def table(self, name):
        return _PGTable(self.conn, schema, name)

class _PGTable:
    def __init__(self, conn, schema, name):
        self.conn, self.schema, self.name = conn, schema, name
        self.op = self.payload = None
        self.filters = {}
    def upsert(self, payload, *, on_conflict):
        self.op, self.payload = ("upsert", payload)
        return self
    def select(self, *_a):
        self.op = "select"
        return self
    def eq(self, k, v):
        self.filters[k] = v
        return self
    def limit(self, _n):
        return self
    def delete(self):
        self.op = "delete"
        return self
    def insert(self, rows):
        self.op, self.payload = ("insert", rows)
        return self
    def execute(self):
        with self.conn.cursor() as cur:
            if self.name == "exam_tests" and self.op == "upsert":
                cur.execute(
                    f'''INSERT INTO "{self.schema}".exam_tests (code, title, updated_at)
                        VALUES (%s, %s, %s)
                        ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title, updated_at = EXCLUDED.updated_at''',
                    (self.payload["code"], self.payload["title"], self.payload["updated_at"]),
                )
                return SimpleNamespace(data=[])
            if self.name == "exam_tests" and self.op == "select":
                cur.execute(f'SELECT id FROM "{self.schema}".exam_tests WHERE code = %s LIMIT 1', (self.filters["code"],))
                row = cur.fetchone()
                return SimpleNamespace(data=[{"id": row[0]}] if row else [])
            if self.name == "exam_questions" and self.op == "delete":
                cur.execute(f'DELETE FROM "{self.schema}".exam_questions WHERE test_id = %s', (self.filters["test_id"],))
                time.sleep(0.5)  # wide enough for the other process to interleave without the lock
                return SimpleNamespace(data=[])
            if self.name == "exam_questions" and self.op == "insert":
                for r in self.payload:
                    cur.execute(
                        f'INSERT INTO "{self.schema}".exam_questions (test_id, q_num, prompt) VALUES (%s, %s, %s)',
                        (r["test_id"], r["q_num"], r["prompt"]),
                    )
                return SimpleNamespace(data=self.payload)
        raise AssertionError((self.name, self.op))

exam_service.supabase_admin = _PGDB()
md = f"---\nexam_source: toeic_rc\ncode: LOCK-PG\ntitle: {revision}\nquestions:\n  - q_num: 1\n    prompt: Q-{revision}\n    answer: A\n    options:\n      - {{label: A, text: one}}\n      - {{label: B, text: two}}\n---\n"
print("READY", flush=True)
sys.stdin.readline()
res = asyncio.run(admin_exams._commit_import(md))
print(json.dumps(res))
"""
    import sync_pg

    schema = f"cpl_1447_{os.getpid()}_{int(time.time() * 1000)}"
    conn = sync_pg.connect(url)
    try:
        with conn.cursor() as cur:
            cur.execute(f'CREATE SCHEMA "{schema}"')
            cur.execute(
                f'CREATE TABLE "{schema}".exam_tests (id SERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL)'
            )
            cur.execute(
                f'CREATE TABLE "{schema}".exam_questions (id SERIAL PRIMARY KEY, test_id INT NOT NULL, q_num INT NOT NULL, prompt TEXT NOT NULL)'
            )
        env = {**os.environ, "TEST_PG_URL": url, "LOCK_TEST_SCHEMA": schema, "PYTHONPATH": CHILD_PATH}
        p1 = subprocess.Popen([sys.executable, "-c", script], env={**env, "LOCK_TEST_REV": "REV-A"}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        p2 = subprocess.Popen([sys.executable, "-c", script], env={**env, "LOCK_TEST_REV": "REV-B"}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        (o1, e1), (o2, e2) = _start_together(p1, p2)
        assert p1.returncode == 0, e1
        assert p2.returncode == 0, e2
        assert json.loads(o1)["committed"] is True
        assert json.loads(o2)["committed"] is True
        with conn.cursor() as cur:
            cur.execute(f'SELECT title FROM "{schema}".exam_tests WHERE code = %s', ("LOCK-PG",))
            titles = [r[0] for r in cur.fetchall()]
            cur.execute(f'SELECT prompt FROM "{schema}".exam_questions')
            prompts = [r[0] for r in cur.fetchall()]
        assert len(titles) == 1
        assert prompts == [f"Q-{titles[0]}"]
    finally:
        with conn.cursor() as cur:
            cur.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')


def test_pg_two_learner_diagnostic_opens_return_same_session():
    url = _pg_url()
    script = r"""
import asyncio, json, os, sys, time
from types import SimpleNamespace
import sync_pg
from routers import grammar_diagnostic as diagnostic
from services import cross_process_lock, grammar_diagnostic_service as service

url = os.environ["TEST_PG_URL"]
schema = os.environ["LOCK_TEST_SCHEMA"]
uid = "00000000-0000-0000-0000-000000001447"
cross_process_lock.settings.DATABASE_URL = url
service.runtime_flags.is_enabled = lambda *_a, **_kw: True
service._active_release = lambda: {"id": "release-1"}
service._responses = lambda *_a: []

async def _fake_user(_auth):
    return {"id": uid}
diagnostic.get_supabase_user = _fake_user

class _PGDB:
    def __init__(self):
        self.conn = sync_pg.connect(url)
    def table(self, name):
        return _PGQuery(self.conn, schema)

class _PGQuery:
    def __init__(self, conn, schema):
        self.conn, self.schema = conn, schema
        self.row = None
        self.max_rows = 1
    def select(self, *_a, **_kw): return self
    def order(self, *_a, **_kw): return self
    def eq(self, *_a, **_kw): return self
    def is_(self, *_a, **_kw): return self
    def limit(self, n):
        self.max_rows = n
        return self
    def insert(self, row):
        self.row = row
        return self
    def execute(self):
        with self.conn.cursor() as cur:
            if self.row is not None:
                cur.execute(
                    f'''INSERT INTO "{self.schema}".grammar_diagnostic_sessions
                        (user_id, status, current_phase, mode, module, test_length, objective_limit)
                        VALUES (%s, 'in_progress', 'BASELINE', %s, %s, %s, %s)
                        RETURNING id, user_id, status, current_phase, mode, module, test_length, objective_limit''',
                    (self.row["user_id"], self.row["mode"], self.row["module"], self.row["test_length"], self.row["objective_limit"]),
                )
                r = cur.fetchone()
            else:
                cur.execute(
                    f'''SELECT id, user_id, status, current_phase, mode, module, test_length, objective_limit
                        FROM "{self.schema}".grammar_diagnostic_sessions
                        WHERE user_id = %s AND status = 'in_progress' AND class_assignment_item_id IS NULL
                        LIMIT %s''',
                    (uid, self.max_rows),
                )
                r = cur.fetchone()
                time.sleep(0.5)  # wide enough for the other process to interleave without the lock
            if not r:
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[{
                "id": str(r[0]), "user_id": r[1], "status": r[2], "current_phase": r[3],
                "mode": r[4], "module": r[5], "test_length": r[6], "objective_limit": r[7],
                "class_assignment_item_id": None,
            }])

service.supabase_admin = _PGDB()
print("READY", flush=True)
sys.stdin.readline()
resp = asyncio.run(diagnostic.create_session(diagnostic.SessionCreate(), authorization="tok"))
print(json.dumps(resp))
"""
    import sync_pg

    schema = f"cpl_diag_{os.getpid()}_{int(time.time() * 1000)}"
    conn = sync_pg.connect(url)
    try:
        with conn.cursor() as cur:
            cur.execute(f'CREATE SCHEMA "{schema}"')
            cur.execute(
                f'''CREATE TABLE "{schema}".grammar_diagnostic_sessions (
                    id SERIAL PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    class_assignment_item_id TEXT,
                    status TEXT NOT NULL,
                    current_phase TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    module TEXT NOT NULL,
                    test_length TEXT NOT NULL,
                    objective_limit INT NOT NULL
                )'''
            )
        env = {**os.environ, "TEST_PG_URL": url, "LOCK_TEST_SCHEMA": schema, "PYTHONPATH": CHILD_PATH}
        p1 = subprocess.Popen([sys.executable, "-c", script], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        p2 = subprocess.Popen([sys.executable, "-c", script], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        (o1, e1), (o2, e2) = _start_together(p1, p2)
        assert p1.returncode == 0, e1
        assert p2.returncode == 0, e2
        s1 = json.loads(o1)["id"]
        s2 = json.loads(o2)["id"]
        assert s1 == s2
        with conn.cursor() as cur:
            cur.execute(f'SELECT count(*) FROM "{schema}".grammar_diagnostic_sessions WHERE status = %s', ("in_progress",))
            assert cur.fetchone()[0] == 1
    finally:
        with conn.cursor() as cur:
            cur.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')


def test_pg_held_lock_refuses_admin_and_lets_learner_pass_within_limits(monkeypatch):
    url = _pg_url()
    monkeypatch.setattr(cross_process_lock.settings, "DATABASE_URL", url)
    monkeypatch.setattr(cross_process_lock, "ADMIN_LOCK_TIMEOUT_SECONDS", 1.0)
    monkeypatch.setattr(cross_process_lock, "LEARNER_LOCK_TIMEOUT_SECONDS", 0.5)
    uid = "00000000-0000-0000-0000-000000001447"

    async def scenario():
        async with cross_process_lock.exam_import_lock() as first:
            assert first is True
            t0 = time.monotonic()
            with pytest.raises(HTTPException) as refused:
                async with cross_process_lock.exam_import_lock():
                    raise AssertionError("second import must not enter")
            admin_wait = time.monotonic() - t0
        async with cross_process_lock.learner_diagnostic_open_lock(uid) as mine:
            assert mine is True
            t0 = time.monotonic()
            async with cross_process_lock.learner_diagnostic_open_lock(uid) as second:
                learner_wait = time.monotonic() - t0
        async with cross_process_lock.exam_import_lock() as again:
            assert again is True
        await cross_process_lock.get_engine().dispose()
        return refused.value, admin_wait, second, learner_wait

    exc, admin_wait, second, learner_wait = asyncio.run(scenario())
    assert exc.status_code == 503
    assert exc.detail["message"] == BUSY_MSG
    assert 0.8 <= admin_wait <= 2.0
    assert second is False
    assert 0.3 <= learner_wait <= 1.5


def test_pg_killed_holder_allows_other_process_to_proceed():
    url = _pg_url()
    holder_script = r"""
import asyncio, os, sys
from services import cross_process_lock
cross_process_lock.settings.DATABASE_URL = os.environ["TEST_PG_URL"]
async def main():
    async with cross_process_lock.exam_import_lock():
        print("LOCKED", flush=True)
        await asyncio.sleep(60)
asyncio.run(main())
"""
    taker_script = r"""
import asyncio, os
from services import cross_process_lock
cross_process_lock.settings.DATABASE_URL = os.environ["TEST_PG_URL"]
async def main():
    async with cross_process_lock.exam_import_lock() as held:
        assert held is True
        print("ACQUIRED", flush=True)
asyncio.run(main())
"""
    env = {**os.environ, "TEST_PG_URL": url, "PYTHONPATH": CHILD_PATH}
    holder = subprocess.Popen([sys.executable, "-c", holder_script], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        line = holder.stdout.readline().strip()
        assert line == "LOCKED", holder.stderr.read()
        holder.kill()
        holder.wait(timeout=5)
        res = subprocess.run([sys.executable, "-c", taker_script], env=env, capture_output=True, text=True, timeout=10)
        assert res.returncode == 0, res.stderr
        assert "ACQUIRED" in res.stdout
    finally:
        if holder.poll() is None:
            holder.kill()
            holder.wait(timeout=5)
