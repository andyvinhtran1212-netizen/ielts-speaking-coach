"""Mục 711 PR 3 (READING-ROOM-OFFLOOP-1): anonymous share-link routes off the event loop.

Covers:
  - GET /api/reading/test/share/{share_token}/boot (boot_shared_reading_test)
  - POST /api/reading/test/share/{share_token}/attempts (start_shared_reading_test_attempt)

Pins all four Phản biện conditions in 711.md:
  1. Per-session lock key is ``anon:<anon_id>:<test_id>`` (never bare ``_learner_key``)
     and is only taken when the browser supplies ``X-Reading-Anon``.
  2. ``ablock_new_work`` runs outside ``_learner_write`` and before lock acquisition,
     preserving order: throttle -> resolve -> 403/404 gates -> maintenance -> mint anon_id.
  3. ``admit_start``, ``note_abandoned_exam_attempts``, ``bind_owned_attempt`` preserve
     ``attempt_id``, ``started=True``, and ``abandoned_exams`` on the emitted Observation.
  4. Overlapping anonymous starts for the same ``(anon_id, test_id)`` leave strictly
     ONE ``in_progress`` attempt.
"""

from __future__ import annotations

import asyncio
import copy
import dataclasses
import threading
import uuid
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from config import settings
from routers import reading_student as rs
from services import core_attempt_observation as obs
from services import mock_attempt_flags, mock_paper_policy
from tests.loop_gate import WAIT, LoopGate, until

T1_UUID = "11111111-1111-1111-1111-111111111111"
T2_UUID = "22222222-2222-2222-2222-222222222222"
TOKEN_1 = "share-token-711-a"
TOKEN_2 = "share-token-711-b"
ANON = "anon-cap-711-p3"


def _now():
    return datetime.now(timezone.utc)


def _iso(dt):
    return dt.isoformat()


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, name):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload = None
        self.filters = []
        self.orders = []
        self.limit_n = None

    def select(self, _cols="*", count=None):
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: str(r.get(col)) == str(val))
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r: str(r.get(col)) in allowed)
        return self

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        with self.db.lock:
            hook = self.db.on_execute.get((self.name, self.op))
        if hook is not None:
            hook(self)
        with self.db.lock:
            table = self.db.tables[self.name]
            if self.op == "select":
                rows = [r for r in table if all(f(r) for f in self.filters)]
                for col, desc in reversed(self.orders):
                    rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
                if self.limit_n is not None:
                    rows = rows[: self.limit_n]
                return _Res(copy.deepcopy(rows))
            if self.op == "update":
                changed = []
                for row in table:
                    if all(f(row) for f in self.filters):
                        row.update(copy.deepcopy(self.payload))
                        changed.append(copy.deepcopy(row))
                return _Res(changed)
            if self.op == "insert":
                row = copy.deepcopy(self.payload)
                table.append(row)
                return _Res([copy.deepcopy(row)])
            raise AssertionError(self.op)


class _FakeDB:
    def __init__(self):
        self.tables = defaultdict(list)
        self.lock = threading.Lock()
        self.on_execute = {}

    def table(self, name):
        return _Query(self, name)

    def rows(self, name):
        with self.lock:
            return copy.deepcopy(self.tables[name])


class _Env:
    def __init__(self, monkeypatch):
        self.db = _FakeDB()
        self.trace: list[str] = []
        self.write_keys: list[tuple[str, ...]] = []
        self.observations = []
        self.throttle_error: Exception | None = None
        self.maintenance_error: Exception | None = None
        self.share_rows = {
            TOKEN_1: {
                "id": T1_UUID,
                "test_id": "TST-711-P3-A",
                "title": "Share A",
                "module": "academic",
                "time_limit_minutes": 60,
                "status": "published",
                "is_public": True,
                "public_practice_enabled": True,
                "exam_only": False,
                "metadata": {"share": {"token": TOKEN_1}},
            },
            TOKEN_2: {
                "id": T2_UUID,
                "test_id": "TST-711-P3-B",
                "title": "Share B",
                "module": "academic",
                "time_limit_minutes": 60,
                "status": "published",
                "is_public": True,
                "public_practice_enabled": True,
                "exam_only": False,
                "metadata": {"share": {"token": TOKEN_2}},
            },
        }
        self._seed()

        def fake_throttle(_request):
            self.trace.append("throttle")
            if self.throttle_error:
                raise self.throttle_error

        def fake_resolve(token, *, by_token=False):
            self.trace.append("resolve")
            if token not in self.share_rows:
                raise HTTPException(404, "Share link not found")
            return copy.deepcopy(self.share_rows[token])

        def fake_exam_allowed(*args, **kwargs):
            self.trace.append("exam_allowed")
            return {"attempt_purpose": "practice"}

        async def fake_ablock():
            self.trace.append("ablock_new_work")
            if self.maintenance_error:
                raise self.maintenance_error

        def fake_gen_anon():
            self.trace.append("gen_anon_id")
            return f"minted-{uuid.uuid4()}"

        real_write = rs._learner_write

        async def tracked_write(keys, fn, *args):
            self.trace.append("learner_write")
            self.write_keys.append(keys)
            return await real_write(keys, fn, *args)

        async def capture_emit(current, error):
            self.observations.append((dataclasses.replace(current), type(error).__name__ if error else None))

        monkeypatch.setattr(rs, "supabase_admin", self.db)
        monkeypatch.setattr(rs, "_throttle_share_start", fake_throttle)
        monkeypatch.setattr(rs, "_resolve_share", fake_resolve)
        monkeypatch.setattr(rs, "_assert_exam_content_allowed", fake_exam_allowed)
        monkeypatch.setattr(rs, "ablock_new_work", fake_ablock)
        monkeypatch.setattr(rs, "_gen_anon_id", fake_gen_anon)
        monkeypatch.setattr(rs, "_learner_write", tracked_write)
        monkeypatch.setattr(rs, "_hash_anon_src", lambda ip: f"hashed:{ip}" if ip else None)
        monkeypatch.setattr(mock_paper_policy, "attempt_receipt", lambda row: {"attempt_id": row["id"], "status": row["status"]})
        monkeypatch.setattr(mock_attempt_flags, "review_flag_state", lambda *a, **k: {"review_flags": []})
        monkeypatch.setattr(obs, "_emit_safely", capture_emit)
        monkeypatch.setattr(settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", True)

    def _seed(self):
        self.db.tables["reading_passages"].extend([
            {
                "id": "p-t1",
                "test_id": T1_UUID,
                "library": "l3_test",
                "slug": "p-t1",
                "title": "P1",
                "body_markdown": "Body 1",
                "passage_order": 1,
                "word_count": 2,
                "estimated_minutes": 20,
                "topic_tags": [],
            },
            {
                "id": "p-t2",
                "test_id": T2_UUID,
                "library": "l3_test",
                "slug": "p-t2",
                "title": "P2",
                "body_markdown": "Body 2",
                "passage_order": 1,
                "word_count": 2,
                "estimated_minutes": 20,
                "topic_tags": [],
            },
        ])

    def attempt(self, test_uuid=T1_UUID, *, anon_id=ANON, status="in_progress", **extra):
        started = _now() - timedelta(minutes=5)
        row = {
            "id": str(uuid.uuid4()),
            "test_id": test_uuid,
            "user_id": None,
            "anon_id": anon_id,
            "attempt_purpose": "practice",
            "status": status,
            "answers": [],
            "started_at": _iso(started),
            "resume_expires_at": _iso(started + timedelta(hours=24)),
            **extra,
        }
        self.db.tables["reading_test_attempts"].append(row)
        return row

    def app(self):
        app = FastAPI()
        app.include_router(rs.router)

        @app.get("/ping")
        async def ping():
            return {"ok": True}

        return app


@pytest.fixture
def env(monkeypatch):
    return _Env(monkeypatch)


def _run(env, scenario):
    async def main():
        transport = httpx.ASGITransport(app=env.app())
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            return await scenario(client)

    return asyncio.run(main())


def test_boot_shared_runs_off_the_event_loop(env):
    gate = LoopGate()
    env.db.on_execute[("reading_passages", "select")] = lambda _q: gate.park()

    async def scenario(client):
        ticks, done = [0], asyncio.Event()

        async def heartbeat():
            while not done.is_set():
                await asyncio.sleep(0.001)
                ticks[0] += 1

        beat = asyncio.create_task(heartbeat())
        calls = asyncio.gather(
            client.get(f"/api/reading/test/share/{TOKEN_1}/boot"),
            client.get(f"/api/reading/test/share/{TOKEN_2}/boot"),
        )
        try:
            overlapped = await until(lambda: gate.inside >= 2, stop=calls)
            seen = ticks[0]
            beat_while_parked = await until(lambda: ticks[0] >= seen + 3, stop=calls)
            ping = await asyncio.wait_for(client.get("/ping"), WAIT)
            parked = overlapped and beat_while_parked and not calls.done() and not gate.released
        finally:
            gate.release()
            done.set()
        responses = await asyncio.wait_for(calls, WAIT)
        await beat
        return responses, ping, parked

    responses, ping, parked = _run(env, scenario)
    assert [r.status_code for r in responses] == [200, 200]
    assert ping.status_code == 200
    assert not gate.timed_out
    assert parked
    assert threading.get_ident() not in gate.threads


def test_start_shared_without_anon_id_runs_in_parallel_without_lock(env):
    gate = LoopGate()
    env.db.on_execute[("reading_test_attempts", "insert")] = lambda _q: gate.park()

    async def scenario(client):
        calls = asyncio.gather(
            client.post(f"/api/reading/test/share/{TOKEN_1}/attempts"),
            client.post(f"/api/reading/test/share/{TOKEN_1}/attempts"),
        )
        try:
            overlapped = await until(lambda: gate.inside >= 2, stop=calls)
            ping = await asyncio.wait_for(client.get("/ping"), WAIT)
            parked = overlapped and not calls.done() and not gate.released
        finally:
            gate.release()
        return await asyncio.wait_for(calls, WAIT), ping, parked

    responses, ping, parked = _run(env, scenario)
    assert [r.status_code for r in responses] == [200, 200]
    assert ping.status_code == 200
    assert parked and not gate.timed_out
    assert threading.get_ident() not in gate.threads
    assert env.write_keys == []
    assert len({r.json()["anon_id"] for r in responses}) == 2


def test_start_shared_same_anon_same_test_serializes_leaves_one_in_progress(env):
    prior = env.attempt(T1_UUID, anon_id=ANON)
    entered = threading.Event()
    gate = LoopGate()
    first_only = threading.Lock()
    entered_once = [False]

    def park_first_insert(_q):
        with first_only:
            if not entered_once[0]:
                entered_once[0] = True
                entered.set()
                gate.park()

    env.db.on_execute[("reading_test_attempts", "insert")] = park_first_insert

    async def scenario(client):
        h = {"X-Reading-Anon": ANON}
        c1 = asyncio.create_task(client.post(f"/api/reading/test/share/{TOKEN_1}/attempts", headers=h))
        await until(entered.is_set, stop=c1)
        c2 = asyncio.create_task(client.post(f"/api/reading/test/share/{TOKEN_1}/attempts", headers=h))
        # Give c2 a few loop turns; it must wait behind the (anon_id, test_id) lock.
        for _ in range(5):
            await asyncio.sleep(0.002)
        ping = await asyncio.wait_for(client.get("/ping"), WAIT)
        c2_blocked = not c2.done() and gate.inside == 1
        gate.release()
        return await asyncio.wait_for(asyncio.gather(c1, c2), WAIT), ping, c2_blocked

    responses, ping, c2_blocked = _run(env, scenario)
    assert [r.status_code for r in responses] == [200, 200]
    assert ping.status_code == 200
    assert c2_blocked and not gate.timed_out
    assert env.write_keys == [(f"anon:{ANON}:{T1_UUID}",), (f"anon:{ANON}:{T1_UUID}",)]
    rows = env.db.rows("reading_test_attempts")
    active = [r for r in rows if r["status"] == "in_progress"]
    assert len(active) == 1
    assert active[0]["id"] != prior["id"]


def test_start_shared_same_anon_different_tests_do_not_queue(env):
    gate = LoopGate()
    env.db.on_execute[("reading_test_attempts", "insert")] = lambda _q: gate.park()

    async def scenario(client):
        h = {"X-Reading-Anon": ANON}
        calls = asyncio.gather(
            client.post(f"/api/reading/test/share/{TOKEN_1}/attempts", headers=h),
            client.post(f"/api/reading/test/share/{TOKEN_2}/attempts", headers=h),
        )
        try:
            overlapped = await until(lambda: gate.inside >= 2, stop=calls)
            ping = await asyncio.wait_for(client.get("/ping"), WAIT)
            parked = overlapped and not calls.done() and not gate.released
        finally:
            gate.release()
        return await asyncio.wait_for(calls, WAIT), ping, parked

    responses, ping, parked = _run(env, scenario)
    assert [r.status_code for r in responses] == [200, 200]
    assert ping.status_code == 200
    assert parked and not gate.timed_out
    assert sorted(env.write_keys) == sorted([(f"anon:{ANON}:{T1_UUID}",), (f"anon:{ANON}:{T2_UUID}",)])


def test_start_shared_order_and_gates_before_maintenance_and_lock(env):
    # 1. With X-Reading-Anon: ablock_new_work runs strictly outside & before learner_write.
    async def run_with_anon(client):
        return await client.post(
            f"/api/reading/test/share/{TOKEN_1}/attempts",
            headers={"X-Reading-Anon": ANON},
        )

    res = _run(env, run_with_anon)
    assert res.status_code == 200
    assert env.trace == ["throttle", "resolve", "exam_allowed", "ablock_new_work", "learner_write"]

    # 2. Without X-Reading-Anon: gen_anon_id runs after ablock_new_work, no learner_write.
    env.trace.clear()
    res = _run(env, lambda client: client.post(f"/api/reading/test/share/{TOKEN_1}/attempts"))
    assert res.status_code == 200
    assert env.trace == ["throttle", "resolve", "exam_allowed", "ablock_new_work", "gen_anon_id"]

    # 3. Maintenance 503 blocks before minting anon_id or entering lock.
    env.trace.clear()
    env.write_keys.clear()
    env.maintenance_error = HTTPException(503, "maintenance")
    res = _run(env, lambda client: client.post(f"/api/reading/test/share/{TOKEN_1}/attempts"))
    assert res.status_code == 503
    assert env.trace == ["throttle", "resolve", "exam_allowed", "ablock_new_work"]
    assert env.write_keys == []
    env.maintenance_error = None

    # 4. Throttle 429 fires before any DB read / resolve.
    env.trace.clear()
    env.throttle_error = HTTPException(429, "rate limited")
    res = _run(env, lambda client: client.post(f"/api/reading/test/share/{TOKEN_1}/attempts"))
    assert res.status_code == 429
    assert env.trace == ["throttle"]
    env.throttle_error = None

    # 5. Non-public paper 404 fires before maintenance / mint / lock and writes no attempt row.
    env.trace.clear()
    attempts_before = len(env.db.rows("reading_test_attempts"))
    env.share_rows[TOKEN_1]["is_public"] = False
    res = _run(env, run_with_anon)
    assert res.status_code == 404
    assert env.trace == ["throttle", "resolve", "exam_allowed"]
    assert len(env.db.rows("reading_test_attempts")) == attempts_before
    env.share_rows[TOKEN_1]["is_public"] = True


def test_start_shared_observation_records_attempt_id_started_and_abandoned(env):
    prior = env.attempt(T1_UUID, anon_id=ANON, renderer_affinity="next")

    async def scenario(client):
        return await client.post(
            f"/api/reading/test/share/{TOKEN_1}/attempts",
            headers={"X-Reading-Anon": ANON},
            json={"renderer_affinity_protocol": "claim-v1"},
        )

    res = _run(env, scenario)
    assert res.status_code == 200
    body = res.json()
    assert len(env.observations) == 1
    observed, err = env.observations[0]
    assert err is None
    assert observed.surface == "reading_exam"
    assert observed.operation == "start"
    assert observed.admitted is True
    assert observed.started is True
    assert observed.attempt_id == uuid.UUID(body["attempt_id"])
    assert observed.abandoned_exams == {uuid.UUID(prior["id"]): "next"}


def test_concurrent_shared_starts_same_anon_leave_one_active_attempt(env, monkeypatch):
    """Two concurrent anonymous starts for the same (anon_id, test_id) must
    serialize abandon + insert so at most one attempt stays in_progress."""
    test_row = {"id": T1_UUID, "time_limit_minutes": 60, "metadata": {"share": {"token": TOKEN_1}}}
    before_insert = threading.Barrier(2, timeout=0.25)

    def _pause_before_insert(_q):
        try:
            before_insert.wait()
        except threading.BrokenBarrierError:
            pass

    env.db.on_execute[("reading_test_attempts", "insert")] = _pause_before_insert
    monkeypatch.setattr(rs, "admit_start", lambda: None)
    monkeypatch.setattr(rs, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(rs, "note_abandoned_exam_attempts", lambda *_a, **_k: None)

    errors: list[BaseException] = []
    results: list[dict] = []
    res_lock = threading.Lock()

    def _start():
        try:
            out = rs._start_shared_reading_test_attempt_sync(test_row, None, ANON, "127.0.0.1")
            with res_lock:
                results.append(out)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=_start)
    t2 = threading.Thread(target=_start)
    t1.start(); t2.start()
    t1.join(timeout=10.0); t2.join(timeout=10.0)

    assert not errors, errors
    assert len(results) == 2
    active = [
        r for r in env.db.rows("reading_test_attempts")
        if r.get("anon_id") == ANON and r.get("test_id") == T1_UUID and r.get("status") == "in_progress"
    ]
    abandoned = [
        r for r in env.db.rows("reading_test_attempts")
        if r.get("anon_id") == ANON and r.get("test_id") == T1_UUID and r.get("status") == "abandoned"
    ]
    assert len(active) == 1
    assert len(abandoned) == 1
    assert rs._anon_start_locks == {}
