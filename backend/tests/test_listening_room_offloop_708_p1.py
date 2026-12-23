"""LoopGate & concurrency tests for Mục 708 PR 1 (D-834, LISTENING-ROOM-OFFLOOP-1)."""

from __future__ import annotations

import asyncio
import threading
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers.listening import _common as common
from routers.listening import attempts as mod
from services import listening_programme_feedback as lpf
from services import mock_correction_service
from services import mock_paper_policy
from tests.loop_gate import LoopGate, until

USER_ID = "user-708"
TEST_ID = str(uuid.UUID("70800000-0000-4000-8000-000000000001"))
ATTEMPT_ID = uuid.UUID("70800000-0000-4000-8000-000000000010")
SECTION_ID = str(uuid.UUID("70800000-0000-4000-8000-000000000020"))
FUTURE_ISO = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDb, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple] = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, set(vals)))
        return self

    def limit(self, _n):
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            rv = row.get(col)
            if kind == "eq" and rv != val:
                return False
            if kind == "is" and val == "null" and rv is not None:
                return False
            if kind == "in" and rv not in val:
                return False
        return True

    def execute(self):
        if self.db.on_query is not None:
            self.db.on_query(self.table, self.op)
        with self.db.lock:
            rows = self.db.tables.get(self.table, [])
            if self.op == "select":
                return _Result([dict(r) for r in rows if self._matches(r)])
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self.payload)
                    updated.append(dict(row))
            return _Result(updated)


class _Rpc:
    def __init__(self, db: _FakeDb, name: str, params: dict):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        if self.db.on_rpc is not None:
            self.db.on_rpc(self.name, self.params)
        return self.db.handle_rpc(self.name, self.params)


class _FakeDb:
    def __init__(self, tables: dict[str, list[dict]], rpc_handler=None):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.lock = threading.Lock()
        self.on_query = None
        self.on_rpc = None
        self.rpc_handler = rpc_handler

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        return _Rpc(self, name, params)

    def handle_rpc(self, name: str, params: dict):
        if self.rpc_handler is not None:
            return self.rpc_handler(self, name, params)
        return _Result(None)


def _base_tables(
    *,
    status: str = "in_progress",
    test_type: str = "full",
    scoring_policy: str = "diagnostic",
    replay_policy: str = "allowed",
    answers: list[dict] | None = None,
) -> dict[str, list[dict]]:
    return {
        "listening_test_attempts": [
            {
                "id": str(ATTEMPT_ID),
                "user_id": USER_ID,
                "test_id": TEST_ID,
                "status": status,
                "scoring_policy": scoring_policy,
                "answers": list(answers or []),
                "active_player_expires_at": FUTURE_ISO,
                "resume_expires_at": FUTURE_ISO,
                "attempt_purpose": "diagnostic",
                "sitting_id": None,
                "class_assignment_item_id": None,
                "write_generation": None,
                "write_holder_id": None,
                "write_expires_at": None,
                "playback_started_at": None,
                "playback_claim_id": None,
                "renderer_affinity": None,
            }
        ],
        "listening_tests": [
            {
                "id": TEST_ID,
                "test_type": test_type,
                "status": "published",
                "scoring_policy": scoring_policy,
                "replay_policy": replay_policy,
                "programme_id": None,
                "metadata": {"section_offsets": {SECTION_ID: 0}},
            }
        ],
        "listening_content": [{"id": SECTION_ID, "test_id": TEST_ID, "status": "published"}],
        "listening_exercises": [
            {
                "content_id": SECTION_ID,
                "status": "published",
                "payload": {
                    "answers": [{"q_num": 1, "answer": "cat"}, {"q_num": 2, "answer": "dog"}],
                    "audio_windows": {"1": {"start": 0, "end": 5}, "2": {"start": 5, "end": 10}},
                    "solutions": {"1": {"quote": "a cat"}, "2": {"quote": "a dog"}},
                },
            }
        ],
    }


def _wire_common(monkeypatch, db: _FakeDb):
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(common, "supabase_admin", db)
    monkeypatch.setattr(mod, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(mod.blackeye, "attempt_is_blackeye", lambda *_a, **_k: False)
    monkeypatch.setattr(mod, "require_class_attempt_accepts_work", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_paper_policy, "load_marking_snapshot", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_paper_policy, "frozen_answer_key", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_correction_service, "record_answer_commit", lambda *_a, **_k: True)


def _rpc_upsert_answer(db: _FakeDb, name: str, params: dict):
    assert name == "fn_upsert_listening_answer"
    with db.lock:
        row = db.tables["listening_test_attempts"][0]
        if row["status"] != "in_progress":
            return _Result(None)
        answers = [a for a in (row.get("answers") or []) if a.get("q_num") != params["p_q_num"]]
        answers.append({"q_num": params["p_q_num"], "user_answer": params["p_user_answer"]})
        row["answers"] = answers
        return _Result(len(answers))


def _rpc_insert_once(db: _FakeDb, name: str, params: dict):
    assert name == "fn_insert_listening_answer_once"
    with db.lock:
        row = db.tables["listening_test_attempts"][0]
        if row["status"] != "in_progress":
            return _Result(None)
        answers = list(row.get("answers") or [])
        if any(a.get("q_num") == params["p_q_num"] for a in answers):
            return _Result(False)
        answers.append({"q_num": params["p_q_num"], "user_answer": params["p_user_answer"]})
        row["answers"] = answers
        return _Result(True)


def test_patch_answer_loop_gate_bind_on_loop_and_concurrent_saves(monkeypatch):
    async def run():
        gate = LoopGate()
        loop_thread = threading.get_ident()
        bind_threads: list[int] = []
        db = _FakeDb(_base_tables(), rpc_handler=_rpc_upsert_answer)
        db.on_rpc = lambda _name, _params: gate.park()
        _wire_common(monkeypatch, db)
        monkeypatch.setattr(mod, "bind_owned_attempt", lambda _a: bind_threads.append(threading.get_ident()))

        t1 = asyncio.create_task(mod.patch_listening_test_attempt_answer(
            ATTEMPT_ID, mod.TestAttemptAnswerPatchRequest(q_num=1, user_answer="alpha"), authorization="Bearer t",
        ))
        t2 = asyncio.create_task(mod.patch_listening_test_attempt_answer(
            ATTEMPT_ID, mod.TestAttemptAnswerPatchRequest(q_num=2, user_answer="beta"), authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 2, stop=t1)
        assert not gate.timed_out
        assert bind_threads == [loop_thread, loop_thread]
        gate.release()
        r1, r2 = await asyncio.gather(t1, t2)
        assert r1["performance_event_recorded"] is True
        assert r2["performance_event_recorded"] is True
        saved = {a["q_num"]: a["user_answer"] for a in db.tables["listening_test_attempts"][0]["answers"]}
        assert saved == {1: "alpha", 2: "beta"}

    asyncio.run(run())


def test_patch_answer_null_rpc_reread_raises_lease_required_without_commit_mark(monkeypatch):
    commits: list = []

    def null_and_guard(db: _FakeDb, _name: str, _params: dict):
        with db.lock:
            row = db.tables["listening_test_attempts"][0]
            row["write_guard_at"] = FUTURE_ISO
            row["write_holder_id"] = "holder-other"
            row["write_expires_at"] = FUTURE_ISO
        return _Result(None)

    db = _FakeDb(_base_tables(), rpc_handler=null_and_guard)
    _wire_common(monkeypatch, db)
    monkeypatch.setattr(mod, "bind_owned_attempt", lambda _a: None)
    monkeypatch.setattr(mock_correction_service, "record_answer_commit", lambda *a, **k: commits.append((a, k)) or True)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.patch_listening_test_attempt_answer(
            ATTEMPT_ID, mod.TestAttemptAnswerPatchRequest(q_num=1, user_answer="x"), authorization="Bearer t",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail == {"reason": "lease_required"}
    assert commits == []


def test_check_practice_answer_loop_gate_and_concurrent_first_answer_wins(monkeypatch):
    async def run():
        gate = LoopGate()
        loop_thread = threading.get_ident()
        bind_threads: list[int] = []
        reread_threads: list[int] = []
        grade_threads: list[int] = []
        select_counts = 0

        db = _FakeDb(_base_tables(test_type="practice", scoring_policy="diagnostic"), rpc_handler=_rpc_insert_once)

        def on_query(table, op):
            nonlocal select_counts
            if table == "listening_test_attempts" and op == "select":
                select_counts += 1
                if select_counts >= 3:
                    reread_threads.append(threading.get_ident())

        db.on_query = on_query
        db.on_rpc = lambda _name, _params: gate.park()
        _wire_common(monkeypatch, db)
        monkeypatch.setattr(mod, "bind_owned_attempt", lambda _a: bind_threads.append(threading.get_ident()))
        from services import listening_test_grader as grader
        orig_grade = grader.grade_attempt

        def spy_grade(*args, **kwargs):
            grade_threads.append(threading.get_ident())
            return orig_grade(*args, **kwargs)

        monkeypatch.setattr(grader, "grade_attempt", spy_grade)

        t1 = asyncio.create_task(mod.check_listening_practice_answer(
            ATTEMPT_ID, mod.PracticeCheckRequest(q_num=1, user_answer="cat", reveal=False), authorization="Bearer t",
        ))
        t2 = asyncio.create_task(mod.check_listening_practice_answer(
            ATTEMPT_ID, mod.PracticeCheckRequest(q_num=1, user_answer="wrong", reveal=False), authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 2, stop=t1)
        assert not gate.timed_out
        assert bind_threads == [loop_thread, loop_thread]
        gate.release()
        r1, r2 = await asyncio.gather(t1, t2)
        assert sorted([r1["recorded"], r2["recorded"]]) == [False, True]
        loser = r2 if not r2["recorded"] else r1
        assert loser["answered_before"] is True
        assert set(reread_threads) <= set(grade_threads)
        assert all(t != loop_thread for t in grade_threads)

    asyncio.run(run())


def test_check_practice_answer_reveal_skips_bind_owned_attempt(monkeypatch):
    bind_threads: list[int] = []
    db = _FakeDb(_base_tables(test_type="practice", scoring_policy="diagnostic"), rpc_handler=_rpc_insert_once)
    _wire_common(monkeypatch, db)
    monkeypatch.setattr(mod, "bind_owned_attempt", lambda _a: bind_threads.append(threading.get_ident()))

    # Seed the exact correct first answer deterministically before testing reveal.
    first = asyncio.run(mod.check_listening_practice_answer(
        ATTEMPT_ID, mod.PracticeCheckRequest(q_num=1, user_answer="cat", reveal=False), authorization="Bearer t",
    ))
    assert first["recorded"] is True
    bind_threads.clear()

    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.check_listening_practice_answer(
            ATTEMPT_ID, mod.PracticeCheckRequest(q_num=1, user_answer="", reveal=True), authorization="Bearer t",
        ))
    assert exc.value.status_code == 422
    assert bind_threads == []


def test_playback_started_loop_gate_and_two_devices_one_accepted(monkeypatch):
    async def run():
        gate = LoopGate()
        db = _FakeDb(_base_tables(scoring_policy="report_only", replay_policy="once"))
        db.on_query = lambda table, op: gate.park() if table == "listening_test_attempts" and op == "update" else None
        _wire_common(monkeypatch, db)

        t1 = asyncio.create_task(mod.acknowledge_listening_attempt_playback_started(
            ATTEMPT_ID,
            mod._ListeningAttemptPlaybackStartedRequest(playback_claim_id=uuid.uuid4()),
            authorization="Bearer t",
        ))
        t2 = asyncio.create_task(mod.acknowledge_listening_attempt_playback_started(
            ATTEMPT_ID,
            mod._ListeningAttemptPlaybackStartedRequest(playback_claim_id=uuid.uuid4()),
            authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 2, stop=t1)
        assert not gate.timed_out
        gate.release()
        r1, r2 = await asyncio.gather(t1, t2)
        assert sorted([r1["accepted"], r2["accepted"]]) == [False, True]

    asyncio.run(run())


def test_renderer_affinity_loop_gate(monkeypatch):
    async def run():
        gate = LoopGate()
        db = _FakeDb(
            _base_tables(),
            rpc_handler=lambda _db, _n, p: _Result([{"renderer_affinity": p["p_renderer_affinity"]}]),
        )
        db.on_rpc = lambda _name, _params: gate.park()
        _wire_common(monkeypatch, db)

        task = asyncio.create_task(mod.claim_listening_attempt_renderer_affinity(
            ATTEMPT_ID,
            mod._ListeningAttemptRendererAffinityRequest(renderer_affinity="next"),
            authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert not gate.timed_out
        gate.release()
        out = await task
        assert out == {"attempt_id": str(ATTEMPT_ID), "renderer_affinity": "next"}

    asyncio.run(run())


def test_reveal_programme_question_loop_gate(monkeypatch):
    async def run():
        gate = LoopGate()
        db = _FakeDb(
            _base_tables(scoring_policy="report_only", replay_policy="allowed"),
            rpc_handler=lambda _db, _n, _p: _Result([{"first_answer": "dog", "revealed_at": FUTURE_ISO}]),
        )
        db.on_rpc = lambda _name, _params: gate.park()
        _wire_common(monkeypatch, db)
        monkeypatch.setattr(mod, "_programme_guided_context", lambda _a: (
            {"replay_policy": "allowed", "programme_id": None, "metadata": {}}, [],
        ))
        monkeypatch.setattr(lpf, "build_guided_feedback", lambda *_a, **_k: {"ok": True})
        monkeypatch.setattr(mod, "_programme_guided_item", lambda *_a, **_k: {"q_num": 1, "correct": False})

        task = asyncio.create_task(mod.reveal_listening_programme_question(
            ATTEMPT_ID, 1, authorization="Bearer t",
        ))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert not gate.timed_out
        gate.release()
        out = await task
        assert out == {"attempt_id": str(ATTEMPT_ID), "assisted": True, "items": [{"q_num": 1, "correct": False}]}

    asyncio.run(run())


def test_submitted_attempt_stays_422_on_write_routes(monkeypatch):
    db = _FakeDb(_base_tables(status="submitted", test_type="practice", scoring_policy="diagnostic"))
    _wire_common(monkeypatch, db)
    monkeypatch.setattr(mod, "bind_owned_attempt", lambda _a: None)

    with pytest.raises(HTTPException) as e1:
        asyncio.run(mod.patch_listening_test_attempt_answer(
            ATTEMPT_ID, mod.TestAttemptAnswerPatchRequest(q_num=1, user_answer="a"), authorization="Bearer t",
        ))
    assert e1.value.status_code == 422

    with pytest.raises(HTTPException) as e2:
        asyncio.run(mod.check_listening_practice_answer(
            ATTEMPT_ID, mod.PracticeCheckRequest(q_num=1, user_answer="a", reveal=False), authorization="Bearer t",
        ))
    assert e2.value.status_code == 422

    with pytest.raises(HTTPException) as e3:
        asyncio.run(mod.acknowledge_listening_attempt_playback_started(
            ATTEMPT_ID,
            mod._ListeningAttemptPlaybackStartedRequest(playback_claim_id=uuid.uuid4()),
            authorization="Bearer t",
        ))
    assert e3.value.status_code == 422
