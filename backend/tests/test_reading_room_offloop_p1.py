"""Mục 711 PR 1 (READING-ROOM-OFFLOOP-1): 6 read-only Reading routes off the event loop.

Covers:
  - GET /api/reading/vocab (list_vocab_passages)
  - GET /api/reading/vocab/{slug} (get_vocab_passage)
  - GET /api/reading/skill (list_skill_exercises)
  - GET /api/reading/skill/{slug} (get_skill_exercise)
  - GET /api/reading/test (list_reading_tests)
  - GET /api/reading/test/{test_id} (get_reading_test)

Proves with ``tests/loop_gate.py`` that two concurrent learners park inside worker
threads simultaneously while the event loop keeps ticking a heartbeat and serves
``/ping``, and checks that auth (401) and validation (422) gates still fire before
touching the DB or worker thread.
"""

from __future__ import annotations

import asyncio
import copy
import threading
from collections import defaultdict

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from routers import reading_student as rs
from services import mock_paper_policy, test_data_visibility as tdv
from tests.loop_gate import WAIT, LoopGate, until

U1 = "00000000-0000-0000-0000-0000000000a1"
U2 = "00000000-0000-0000-0000-0000000000a2"
TOKENS = {"Bearer u1": U1, "Bearer u2": U2}
T_UUID = "11111111-1111-1111-1111-111111111111"
T_ID = "TST-711-P1"


class _Res:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _NotFilter:
    def __init__(self, query):
        self._q = query

    def in_(self, col, vals):
        excluded = {str(v) for v in vals}
        self._q.filters.append(lambda r: str(r.get(col)) not in excluded)
        return self._q


class _Query:
    def __init__(self, db, name):
        self.db = db
        self.name = name
        self.count = None
        self.filters = []
        self.orders = []
        self.slice_range = None
        self.limit_n = None
        self.not_ = _NotFilter(self)

    def select(self, _cols="*", count=None):
        self.count = count
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def contains(self, col, vals):
        wanted = set(vals)
        self.filters.append(lambda r: wanted.issubset(set(r.get(col) or [])))
        return self

    def ilike(self, col, pattern):
        needle = pattern.strip("%").lower()
        self.filters.append(lambda r: needle in str(r.get(col) or "").lower())
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r: str(r.get(col)) in allowed)
        return self

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def range(self, start, end):
        self.slice_range = (start, end + 1)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        with self.db.lock:
            self.db.calls.append(self.name)
            hook = self.db.on_execute.get(self.name)
        if hook is not None:
            hook()
        with self.db.lock:
            rows = [r for r in self.db.tables[self.name] if all(f(r) for f in self.filters)]
            total = len(rows)
            for col, desc in reversed(self.orders):
                rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
            if self.slice_range is not None:
                start, stop = self.slice_range
                rows = rows[start:stop]
            if self.limit_n is not None:
                rows = rows[: self.limit_n]
            return _Res(copy.deepcopy(rows), total if self.count else None)


class _FakeDB:
    def __init__(self):
        self.tables = defaultdict(list)
        self.lock = threading.Lock()
        self.calls = []
        self.on_execute = {}

    def table(self, name):
        return _Query(self, name)


class _Env:
    def __init__(self, monkeypatch):
        self.db = _FakeDB()
        self._seed()

        async def fake_user(authorization):
            if authorization not in TOKENS:
                raise HTTPException(401, "Invalid token")
            return {"id": TOKENS[authorization], "email": "learner@example.com"}

        monkeypatch.setattr(rs, "supabase_admin", self.db)
        monkeypatch.setattr(tdv, "supabase_admin", self.db)
        monkeypatch.setattr(rs, "get_supabase_user", fake_user)
        monkeypatch.setattr(rs, "hidden_cambridge_ids", lambda *a, **k: [])
        monkeypatch.setattr(rs, "require_active_cohort_for_cambridge", lambda *a, **k: None)
        monkeypatch.setattr(
            mock_paper_policy, "authorize", lambda *a, **k: {"attempt_purpose": "practice"}
        )
        monkeypatch.setattr(
            mock_paper_policy, "owned_delivery_snapshot", lambda *a, **k: (None, None)
        )

    def _seed(self):
        self.db.tables["reading_passages"].extend([
            {
                "id": "p-vocab-1",
                "slug": "vocab-one",
                "library": "l1_vocab",
                "status": "published",
                "title": "Urban Farming",
                "body_markdown": "Growing vegetables in cities saves water.",
                "difficulty_level": "intermediate",
                "topic_tags": ["environment"],
                "image_url": None,
                "glossary": [],
                "skill_focus": None,
                "word_count": 6,
                "estimated_minutes": 4,
                "metadata": {},
                "created_at": "2026-12-01T00:00:00Z",
            },
            {
                "id": "p-skill-1",
                "slug": "skill-one",
                "library": "l2_skill",
                "status": "published",
                "title": "Skimming Practice",
                "body_markdown": "Read headings before reading every sentence.",
                "difficulty_level": "intermediate",
                "topic_tags": [],
                "image_url": None,
                "glossary": [],
                "skill_focus": "skimming",
                "word_count": 6,
                "estimated_minutes": 5,
                "metadata": {},
                "created_at": "2026-12-01T00:00:00Z",
            },
            {
                "id": "p-test-1",
                "slug": "test-p1",
                "test_id": T_UUID,
                "library": "l3_test",
                "status": "published",
                "title": "Passage 1",
                "body_markdown": "Reading exam passage body.",
                "passage_order": 1,
                "word_count": 4,
                "estimated_minutes": 20,
                "topic_tags": [],
            },
        ])
        for pid, q_num in (("p-vocab-1", 1), ("p-skill-1", 1), ("p-test-1", 1)):
            self.db.tables["reading_questions"].append({
                "id": f"q-{pid}-{q_num}",
                "passage_id": pid,
                "q_num": q_num,
                "order_num": q_num,
                "question_type": "true_false_not_given",
                "prompt": "Sample prompt",
                "payload": {"solution": {"steps": ["secret"]}},
                "skill_tag": "detail",
                "sub_skill": None,
            })
        self.db.tables["reading_public_practice_catalog"].append({
            "id": T_UUID,
            "test_id": T_ID,
            "title": "Reading Practice 711",
            "module": "academic",
            "test_type": "full",
            "time_limit_minutes": 60,
            "passage_count": 1,
            "total_questions": 1,
            "band_target": None,
            "status": "published",
            "is_public": True,
            "created_at": "2026-12-01T00:00:00Z",
        })
        self.db.tables["reading_tests"].append({
            "id": T_UUID,
            "test_id": T_ID,
            "title": "Reading Practice 711",
            "module": "academic",
            "test_type": "full",
            "time_limit_minutes": 60,
            "passage_count": 1,
            "total_questions": 1,
            "band_target": None,
            "status": "published",
            "is_public": True,
            "public_practice_enabled": True,
            "exam_only": False,
            "updated_at": "2026-12-01T00:00:00Z",
            "metadata": {},
        })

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


ROUTES = [
    ("list_vocab_passages", "/api/reading/vocab", "reading_passages"),
    ("get_vocab_passage", "/api/reading/vocab/vocab-one", "reading_questions"),
    ("list_skill_exercises", "/api/reading/skill", "reading_passages"),
    ("get_skill_exercise", "/api/reading/skill/skill-one", "reading_questions"),
    ("list_reading_tests", "/api/reading/test", "reading_public_practice_catalog"),
    ("get_reading_test", f"/api/reading/test/{T_ID}", "reading_tests"),
]


@pytest.mark.parametrize("name,path,park_table", ROUTES)
def test_read_only_route_runs_off_the_event_loop(env, name, path, park_table):
    """Two concurrent learners must park inside worker threads while the loop ticks and serves /ping."""
    gate = LoopGate()
    env.db.on_execute[park_table] = gate.park

    async def scenario(client):
        ticks, done = [0], asyncio.Event()

        async def heartbeat():
            while not done.is_set():
                await asyncio.sleep(0.001)
                ticks[0] += 1

        beat = asyncio.create_task(heartbeat())
        calls = asyncio.gather(*[
            client.get(path, headers={"Authorization": auth}) for auth in ("Bearer u1", "Bearer u2")
        ])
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
    assert [r.status_code for r in responses] == [200, 200], [r.text for r in responses]
    assert ping.status_code == 200
    assert not gate.timed_out, f"{name}: parked call timed out (ran on event loop?)"
    assert parked, f"{name}: {gate.inside} of 2 learners parked while loop ticked and served /ping"
    assert threading.get_ident() not in gate.threads


@pytest.mark.parametrize("name,path,_park_table", ROUTES)
def test_read_only_route_rejects_bad_auth_before_db(env, name, path, _park_table):
    async def scenario(client):
        return await asyncio.gather(
            client.get(path),
            client.get(path, headers={"Authorization": "Bearer invalid"}),
        )

    responses = _run(env, scenario)
    assert [r.status_code for r in responses] == [401, 401], name
    assert env.db.calls == [], name


@pytest.mark.parametrize("path", [
    "/api/reading/vocab?difficulty=impossible",
    "/api/reading/skill?difficulty=impossible",
    "/api/reading/skill?skill=nonexistent",
    "/api/reading/test?module=speaking",
    "/api/reading/test?test_type=mega",
])
def test_read_only_route_validation_422_fires_before_db(env, path):
    async def scenario(client):
        return await client.get(path, headers={"Authorization": "Bearer u1"})

    res = _run(env, scenario)
    assert res.status_code == 422
    assert env.db.calls == []


def test_read_only_route_payload_shapes_and_404s(env):
    async def scenario(client):
        h = {"Authorization": "Bearer u1"}
        return {
            "vocab_list": await client.get("/api/reading/vocab", headers=h),
            "vocab_detail": await client.get("/api/reading/vocab/vocab-one", headers=h),
            "vocab_404": await client.get("/api/reading/vocab/missing", headers=h),
            "skill_list": await client.get("/api/reading/skill", headers=h),
            "skill_detail": await client.get("/api/reading/skill/skill-one", headers=h),
            "skill_404": await client.get("/api/reading/skill/missing", headers=h),
            "test_list": await client.get("/api/reading/test", headers=h),
            "test_detail": await client.get(f"/api/reading/test/{T_ID}", headers=h),
            "test_404": await client.get("/api/reading/test/NOPE", headers=h),
        }

    out = _run(env, scenario)
    assert out["vocab_list"].status_code == 200
    assert [i["slug"] for i in out["vocab_list"].json()["items"]] == ["vocab-one"]
    assert out["vocab_detail"].status_code == 200
    assert "solution" not in (out["vocab_detail"].json()["questions"][0]["payload"] or {})
    assert out["vocab_404"].status_code == 404

    assert out["skill_list"].status_code == 200
    assert [i["slug"] for i in out["skill_list"].json()["items"]] == ["skill-one"]
    assert out["skill_detail"].status_code == 200
    assert "solution" not in (out["skill_detail"].json()["questions"][0]["payload"] or {})
    assert out["skill_404"].status_code == 404

    assert out["test_list"].status_code == 200
    assert [i["test_id"] for i in out["test_list"].json()["items"]] == [T_ID]
    assert out["test_detail"].status_code == 200
    assert out["test_detail"].json()["test_id"] == T_ID
    assert "solution" not in (out["test_detail"].json()["questions"][0]["payload"] or {})
    assert out["test_404"].status_code == 404
