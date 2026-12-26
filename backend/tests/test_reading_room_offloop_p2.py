"""Mục 711 PR 2 (READING-ROOM-OFFLOOP-1): 4 Reading exam-room routes off the event loop.

Covers:
  - POST /api/reading/test/{test_id}/unlock (unlock_reading_test)
  - POST /api/reading/test/attempts/{attempt_id}/renderer-affinity (claim_reading_attempt_renderer_affinity)
  - GET /api/reading/test/attempts/{attempt_id}/review (review_reading_test_attempt)
  - GET /api/reading/test/{test_id}/attempts/in-progress (get_in_progress_reading_attempt)

Proves with ``tests/loop_gate.py`` that two concurrent learners park inside worker
threads simultaneously while the event loop keeps ticking and serves ``/ping``, and
explicitly verifies the ``review`` gate ordering:
  ownership/submitted (409) -> sealed mock (403) -> confidence required (409)
  -> _assemble_reading_review -> my_flagged_q_nums.
"""

from __future__ import annotations

import asyncio
import copy
import threading
import uuid
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from routers import reading_student as rs
from services import mock_correction_service, mock_exam_service, mock_paper_policy, review_notes
from tests.loop_gate import WAIT, LoopGate, until

U1 = "00000000-0000-0000-0000-0000000000a1"
U2 = "00000000-0000-0000-0000-0000000000a2"
ADMIN = "00000000-0000-0000-0000-000000000099"
TOKENS = {"Bearer u1": U1, "Bearer u2": U2, "Bearer admin": ADMIN}
T_UUID = "11111111-1111-1111-1111-111111111111"
T_ID = "TST-711-P2"
SITTING = "33333333-3333-3333-3333-333333333333"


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
        self.filters = []
        self.orders = []
        self.limit_n = None

    def select(self, _cols="*", count=None):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: str(r.get(col)) == str(val))
        return self

    def gt(self, col, val):
        self.filters.append(lambda r: r.get(col) is not None and str(r.get(col)) > str(val))
        return self

    def order(self, col, desc=False):
        self.orders.append((col, desc))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        with self.db.lock:
            hook = self.db.on_execute.get(self.name)
        if hook is not None:
            hook()
        with self.db.lock:
            rows = [r for r in self.db.tables[self.name] if all(f(r) for f in self.filters)]
            for col, desc in reversed(self.orders):
                rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
            if self.limit_n is not None:
                rows = rows[: self.limit_n]
            return _Res(copy.deepcopy(rows))


class _RpcCall:
    def __init__(self, db, name, params):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        with self.db.lock:
            hook = self.db.on_execute.get(f"rpc:{self.name}")
        if hook is not None:
            hook()
        if self.name == "fn_claim_reading_attempt_renderer_affinity":
            return _Res([{"renderer_affinity": self.params["p_renderer_affinity"]}])
        raise AssertionError(f"unexpected rpc {self.name}")


class _FakeDB:
    def __init__(self):
        self.tables = defaultdict(list)
        self.lock = threading.Lock()
        self.on_execute = {}

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        return _RpcCall(self, name, params)


class _Env:
    def __init__(self, monkeypatch):
        self.db = _FakeDB()
        self.sealed = False
        self.confidence_required = False
        self.review_trace: list[str] = []
        self.flagged = [2]
        self._seed()

        async def fake_user(authorization):
            if authorization not in TOKENS:
                raise HTTPException(401, "Invalid token")
            uid = TOKENS[authorization]
            return {"id": uid, "email": f"{uid}@example.com"}

        async def fake_is_admin(authorization):
            return authorization == "Bearer admin"

        def fake_is_sealed(_sitting_id):
            self.review_trace.append("is_sealed")
            return self.sealed

        def fake_capture_required(_skill, _attempt, _details):
            self.review_trace.append("capture_required_envelope")
            return (
                {"attempt_id": _attempt["id"], "question_states": []}
                if self.confidence_required
                else None
            )

        def fake_assemble(attempt, attempt_id, **kwargs):
            self.review_trace.append("assemble_review")
            return {
                "attempt_id": attempt_id,
                "test_id": T_ID,
                "status": attempt.get("status"),
                "score": 1,
                "max_score": 1,
                "questions": [],
            }

        def fake_flagged(_db, *, attempt_id, user_id, anon_id):
            self.review_trace.append("my_flagged_q_nums")
            return list(self.flagged)

        monkeypatch.setattr(rs, "supabase_admin", self.db)
        monkeypatch.setattr(rs, "get_supabase_user", fake_user)
        monkeypatch.setattr(rs, "_is_admin", fake_is_admin)
        monkeypatch.setattr(rs, "_assemble_reading_review", fake_assemble)
        monkeypatch.setattr(mock_exam_service, "is_sealed", fake_is_sealed)
        monkeypatch.setattr(mock_correction_service, "capture_required_envelope", fake_capture_required)
        monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", lambda *a, **k: None)
        monkeypatch.setattr(review_notes, "my_flagged_q_nums", fake_flagged)

    def _seed(self):
        self.db.tables["reading_tests"].append({
            "id": T_UUID,
            "test_id": T_ID,
            "title": "Reading Practice 711 P2",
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
            "updated_at": _iso(_now()),
            "metadata": {"access": {"locked": True, "password": "secret-password"}},
        })

    def attempt(self, user_id=U1, *, status="in_progress", sitting_id=None, **extra):
        started = _now() - timedelta(minutes=5)
        row = {
            "id": str(uuid.uuid4()),
            "test_id": T_UUID,
            "user_id": user_id,
            "anon_id": None,
            "attempt_purpose": "practice",
            "status": status,
            "sitting_id": sitting_id,
            "class_assignment_item_id": None,
            "grading_details": [],
            "started_at": _iso(started),
            "resume_expires_at": _iso(started + timedelta(hours=24)),
            "renderer_affinity": None,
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


@pytest.mark.parametrize("kind,park_table", [
    ("unlock", "reading_tests"),
    ("claim_affinity", "rpc:fn_claim_reading_attempt_renderer_affinity"),
    ("review", "reading_test_attempts"),
    ("in_progress", "reading_test_attempts"),
])
def test_exam_room_route_runs_off_the_event_loop(env, kind, park_table):
    """Two concurrent learners must park inside worker threads while the loop ticks and serves /ping."""
    gate = LoopGate()
    env.db.on_execute[park_table] = gate.park
    status = "submitted" if kind == "review" else "in_progress"
    a1 = env.attempt(U1, status=status)["id"]
    a2 = env.attempt(U2, status=status)["id"]
    ids = {"Bearer u1": a1, "Bearer u2": a2}

    def send(client, auth):
        headers = {"Authorization": auth}
        if kind == "unlock":
            return client.post(
                f"/api/reading/test/{T_ID}/unlock", headers=headers, json={"password": "secret-password"}
            )
        if kind == "claim_affinity":
            return client.post(
                f"/api/reading/test/attempts/{ids[auth]}/renderer-affinity",
                headers=headers,
                json={"renderer_affinity": "next"},
            )
        if kind == "review":
            return client.get(f"/api/reading/test/attempts/{ids[auth]}/review", headers=headers)
        return client.get(f"/api/reading/test/{T_ID}/attempts/in-progress", headers=headers)

    async def scenario(client):
        ticks, done = [0], asyncio.Event()

        async def heartbeat():
            while not done.is_set():
                await asyncio.sleep(0.001)
                ticks[0] += 1

        beat = asyncio.create_task(heartbeat())
        calls = asyncio.gather(send(client, "Bearer u1"), send(client, "Bearer u2"))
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
    assert not gate.timed_out, f"{kind}: parked call timed out (ran on event loop?)"
    assert parked, f"{kind}: {gate.inside} of 2 learners parked while loop ticked and served /ping"
    assert threading.get_ident() not in gate.threads


def test_review_gate_order_sealed_403_before_confidence_409_before_assemble(env):
    """Exact order invariant: submitted (409) -> sealed mock (403) -> confidence (409) -> assemble -> flags."""
    in_prog = env.attempt(U1, status="in_progress", sitting_id=SITTING)
    submitted = env.attempt(U1, status="submitted", sitting_id=SITTING)

    async def scenario(client):
        h = {"Authorization": "Bearer u1"}
        r_unsubmitted = await client.get(f"/api/reading/test/attempts/{in_prog['id']}/review", headers=h)
        t_unsubmitted = list(env.review_trace)

        env.review_trace.clear()
        env.sealed = True
        env.confidence_required = True
        r_sealed = await client.get(f"/api/reading/test/attempts/{submitted['id']}/review", headers=h)
        t_sealed = list(env.review_trace)

        env.review_trace.clear()
        env.sealed = False
        env.confidence_required = True
        r_conf = await client.get(f"/api/reading/test/attempts/{submitted['id']}/review", headers=h)
        t_conf = list(env.review_trace)

        env.review_trace.clear()
        env.sealed = False
        env.confidence_required = False
        r_ok = await client.get(f"/api/reading/test/attempts/{submitted['id']}/review", headers=h)
        t_ok = list(env.review_trace)

        env.review_trace.clear()
        env.sealed = True
        env.confidence_required = True
        r_admin = await client.get(
            f"/api/reading/test/attempts/{submitted['id']}/review",
            headers={"Authorization": "Bearer admin"},
        )
        t_admin = list(env.review_trace)
        return (
            (r_unsubmitted, t_unsubmitted),
            (r_sealed, t_sealed),
            (r_conf, t_conf),
            (r_ok, t_ok),
            (r_admin, t_admin),
        )

    (r_unsub, t_unsub), (r_sealed, t_sealed), (r_conf, t_conf), (r_ok, t_ok), (r_admin, t_admin) = _run(env, scenario)

    assert (r_unsub.status_code, r_unsub.json()["detail"]) == (409, "Chưa có chữa bài — attempt chưa submit.")
    assert t_unsub == []

    assert (r_sealed.status_code, r_sealed.json()["detail"]) == (
        403,
        "Kết quả đang chờ giám khảo duyệt — chưa thể xem chữa bài.",
    )
    assert t_sealed == ["is_sealed"]

    detail_conf = r_conf.json()["detail"]
    assert (r_conf.status_code, detail_conf["code"], detail_conf["message"]) == (
        409,
        "capture_required",
        "Hãy hoàn tất confidence trước khi xem đáp án và chữa bài.",
    )
    assert t_conf == ["is_sealed", "capture_required_envelope"]

    assert r_ok.status_code == 200
    assert r_ok.json()["my_flagged_q_nums"] == [2]
    assert t_ok == ["is_sealed", "capture_required_envelope", "assemble_review", "my_flagged_q_nums"]

    assert r_admin.status_code == 200
    assert t_admin == ["assemble_review", "my_flagged_q_nums"]


def test_unlock_claim_and_in_progress_contracts(env):
    other_attempt = env.attempt(U2, status="in_progress")

    async def scenario(client):
        h1 = {"Authorization": "Bearer u1"}
        return {
            "unlock_bad_auth": await client.post(f"/api/reading/test/{T_ID}/unlock", json={"password": "secret-password"}),
            "unlock_wrong_pw": await client.post(f"/api/reading/test/{T_ID}/unlock", headers=h1, json={"password": "nope"}),
            "unlock_ok": await client.post(f"/api/reading/test/{T_ID}/unlock", headers=h1, json={"password": "secret-password"}),
            "claim_forbidden": await client.post(
                f"/api/reading/test/attempts/{other_attempt['id']}/renderer-affinity",
                headers=h1,
                json={"renderer_affinity": "next"},
            ),
            "claim_missing": await client.post(
                f"/api/reading/test/attempts/{uuid.uuid4()}/renderer-affinity",
                headers=h1,
                json={"renderer_affinity": "next"},
            ),
            "in_progress_404": await client.get(f"/api/reading/test/{T_ID}/attempts/in-progress", headers=h1),
            "in_progress_401": await client.get(f"/api/reading/test/{T_ID}/attempts/in-progress"),
        }

    out = _run(env, scenario)
    assert out["unlock_bad_auth"].status_code == 401
    assert out["unlock_wrong_pw"].status_code == 403
    assert out["unlock_ok"].status_code == 200 and out["unlock_ok"].json() == {"ok": True}
    assert out["claim_forbidden"].status_code == 403
    assert out["claim_missing"].status_code == 404
    assert out["in_progress_404"].status_code == 404
    assert out["in_progress_401"].status_code == 401
