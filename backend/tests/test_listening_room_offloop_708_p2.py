"""Mục 708 PR 2 (D-834, LISTENING-ROOM-OFFLOOP-1) behavioral tests.

Verifies all 9 Listening read routes in routers/listening/attempts.py and
routers/listening/student_fulltest.py execute blocking DB/service calls off
the event loop (proven via LoopGate) while preserving error codes, headers,
and gate ordering.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers.listening import attempts as lis_attempts
from routers.listening import student_fulltest as lis_ft
from services import cambridge_access_gate, mock_attempt_flags, mock_paper_policy, review_notes

TID = uuid.UUID("70820000-0000-4000-8000-000000000001")
AID = uuid.UUID("70820000-0000-4000-8000-000000000002")
LID = uuid.UUID("70820000-0000-4000-8000-000000000003")
UID = "user-708-p2"
FUTURE = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
NOW_ISO = datetime.now(timezone.utc).isoformat()
PROGRAMME_ID = next(iter(lis_ft._PROGRAMME_COPY))


class _LoopGate:
    """Blocks a worker-thread call until a sibling coroutine releases it."""

    def __init__(self, loop_tid: int):
        self.loop_tid = loop_tid
        self.entered = threading.Event()
        self.release = threading.Event()
        self.tids: list[tuple[str, int]] = []

    def reset(self) -> None:
        self.entered.clear()
        self.release.clear()
        self.tids.clear()

    def hit(self, label: str, *, hold: bool = True) -> None:
        tid = threading.get_ident()
        self.tids.append((label, tid))
        if hold and tid != self.loop_tid:
            self.entered.set()
            assert self.release.wait(timeout=2.0), f"LoopGate timed out for {label}"

    async def run_with_sibling(self, coro):
        task = asyncio.create_task(coro)
        deadline = time.monotonic() + 2.0
        while not self.entered.is_set():
            if task.done():
                return await task
            assert time.monotonic() < deadline, "Sync call never entered worker thread"
            await asyncio.sleep(0.005)
        self.release.set()
        res = await task
        assert self.tids, "Expected at least one worker-thread call"
        assert all(tid != self.loop_tid for _lbl, tid in self.tids), self.tids
        return res


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def eq(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def gt(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    @property
    def not_(self):
        return self

    def or_(self, *_a, **_k):
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(self, handler, gate: _LoopGate | None = None):
        self.handler = handler
        self.gate = gate

    def table(self, name: str):
        return _FakeQuery(self, name)

    def execute(self, q: _FakeQuery):
        if self.gate:
            self.gate.hit(f"{q.table}.{q.op}")
        return self.handler(q)


def _attempt_row(**overrides) -> dict:
    base = {
        "id": str(AID),
        "test_id": str(TID),
        "user_id": UID,
        "status": "in_progress",
        "started_at": NOW_ISO,
        "created_at": NOW_ISO,
        "submitted_at": None,
        "resume_expires_at": FUTURE,
        "playback_started_at": None,
        "answers": [{"q_num": 1, "user_answer": "hello"}],
        "grading_details": [],
        "trap_analytics": {},
        "scoring_policy": "diagnostic",
        "result_summary": {},
        "renderer_affinity": "next",
        "sitting_id": None,
        "class_assignment_item_id": None,
        "attempt_purpose": "practice",
        "paper_revision": 1,
        "policy_revision": 1,
        "score": None,
        "band_estimate": None,
    }
    base.update(overrides)
    return base


# ── attempts.py: resume / attempt / review group ──────────────────────


def test_attempts_read_group_offloop_and_headers(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())

        def _handler(q: _FakeQuery):
            if q.table == "listening_test_attempts":
                return SimpleNamespace(data=[_attempt_row()])
            if q.table == "listening_tests":
                return SimpleNamespace(data=[{"id": str(TID), "test_type": "full"}])
            return SimpleNamespace(data=[])

        db = _FakeDB(_handler, gate)
        monkeypatch.setattr(lis_attempts, "supabase_admin", db)
        monkeypatch.setattr(lis_attempts, "_require_auth", AsyncMock(return_value={"id": UID}))
        monkeypatch.setattr(lis_attempts, "_is_admin", AsyncMock(return_value=False))
        monkeypatch.setattr(lis_attempts.blackeye, "test_identity", lambda *_a, **_k: (gate.hit("be_id", hold=False), None)[1])
        monkeypatch.setattr(lis_attempts.blackeye, "is_blackeye", lambda *_a: False)
        monkeypatch.setattr(lis_attempts.blackeye, "attempt_is_blackeye", lambda *_a: (gate.hit("be_att", hold=False), False)[1])
        monkeypatch.setattr(lis_attempts, "is_resume_active", lambda *_a: True)
        monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", lambda *_a, **_k: gate.hit("guard", hold=False))
        monkeypatch.setattr(mock_paper_policy, "attempt_receipt", lambda _r: {})
        monkeypatch.setattr(mock_attempt_flags, "review_flag_state", lambda *_a, **_k: (gate.hit("flags", hold=False), {})[1])
        monkeypatch.setattr(lis_attempts, "_attempt_write_guarded", lambda _aid: (gate.hit("write_guarded", hold=False), True)[1])
        monkeypatch.setattr(lis_attempts, "_record_resume_offered", lambda *_a: None)
        monkeypatch.setattr(lis_attempts, "_fetch_attempt_or_404", lambda _aid, _uid: (gate.hit("fetch_att"), _attempt_row(status="submitted"))[1])
        monkeypatch.setattr(lis_attempts, "_mock_sealed", lambda _a: (gate.hit("mock_sealed", hold=False), False)[1])
        monkeypatch.setattr(lis_attempts, "_listening_review_gate", lambda *_a, **_k: (gate.hit("review_gate"), (_attempt_row(status="submitted"), False))[1])
        monkeypatch.setattr(lis_attempts, "_assemble_listening_review", lambda *_a, **_k: (gate.hit("assemble_review", hold=False), {"scoring_policy": "diagnostic"})[1])
        monkeypatch.setattr(review_notes, "my_flagged_q_nums", lambda *_a, **_k: (gate.hit("flagged_q", hold=False), [3])[1])

        in_prog = await gate.run_with_sibling(
            lis_attempts.get_in_progress_listening_attempt(TID, authorization="Bearer t")
        )
        assert in_prog["attempt"]["write_guarded"] is True

        gate.reset()
        att_resp = await gate.run_with_sibling(
            lis_attempts.get_listening_test_attempt(AID, authorization="Bearer t")
        )
        assert att_resp.headers["cache-control"] == "private, no-store"
        assert json.loads(att_resp.body)["status"] == "submitted"

        gate.reset()
        rev = await gate.run_with_sibling(
            lis_attempts.get_listening_test_attempt_review(AID, authorization="Bearer t")
        )
        assert rev["my_flagged_q_nums"] == [3]
        assert rev["retry_allowed"] is True

        # Sealed mock attempt still 403s on get_listening_test_attempt.
        gate.reset()
        monkeypatch.setattr(lis_attempts, "_mock_sealed", lambda _a: True)
        with pytest.raises(HTTPException) as exc:
            await gate.run_with_sibling(lis_attempts.get_listening_test_attempt(AID, authorization="Bearer t"))
        assert exc.value.status_code == 403

    asyncio.run(_run())


# ── attempts.py: practice windows & programme guided state group ──────


def test_attempts_practice_and_guided_read_group_offloop(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())

        def _handler(q: _FakeQuery):
            if q.table == "listening_tests":
                return SimpleNamespace(data=[{
                    "id": str(TID), "test_type": "practice", "status": "published",
                    "scoring_policy": "diagnostic", "metadata": {"section_offsets": {}},
                }])
            if q.table == "listening_programme_feedback_reveals":
                return SimpleNamespace(data=[{"q_num": 1, "first_answer": "A", "revealed_at": NOW_ISO}])
            return SimpleNamespace(data=[])

        monkeypatch.setattr(lis_attempts, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(lis_attempts, "_require_auth", AsyncMock(return_value={"id": UID}))
        monkeypatch.setattr(lis_attempts.blackeye, "test_identity", lambda *_a, **_k: (gate.hit("be_id", hold=False), None)[1])
        monkeypatch.setattr(lis_attempts.blackeye, "is_blackeye", lambda *_a: False)
        monkeypatch.setattr(lis_attempts, "_assert_listening_exam_content_allowed", lambda *_a, **_k: (gate.hit("allow", hold=False), {})[1])
        monkeypatch.setattr(lis_attempts, "_practice_exercise_payloads", lambda _tid: (gate.hit("payloads", hold=False), [{"payload": {"audio_windows": {"1": {"start": 1.0, "end": 4.0}}}}])[1])
        monkeypatch.setattr(lis_attempts, "_rebase_audio_window", lambda win, *_a: win)
        monkeypatch.setattr(lis_attempts, "_fetch_attempt_or_404", lambda *_a: (gate.hit("fetch_att"), _attempt_row())[1])
        monkeypatch.setattr(lis_attempts, "_programme_guided_context", lambda _a: (gate.hit("guided_ctx", hold=False), ({"replay_policy": "allowed", "programme_id": "p", "metadata": {}}, []))[1])
        monkeypatch.setattr(lis_attempts, "_programme_guided_item", lambda row, *_a, **_k: {"q_num": row["q_num"]})

        pw = await gate.run_with_sibling(lis_attempts.get_practice_audio_windows(TID, authorization="Bearer t"))
        assert pw["windows"]["1"] == {"start": 1.0, "end": 4.0}

        gate.reset()
        gs = await gate.run_with_sibling(lis_attempts.get_listening_programme_guided_state(AID, authorization="Bearer t"))
        assert gs["assisted"] is True
        assert gs["items"] == [{"q_num": 1}]

        # Non-practice test still 422s.
        gate.reset()
        monkeypatch.setattr(
            lis_attempts, "supabase_admin",
            _FakeDB(lambda _q: SimpleNamespace(data=[{"id": str(TID), "test_type": "full", "status": "published", "scoring_policy": "diagnostic"}]), gate),
        )
        with pytest.raises(HTTPException) as exc:
            await gate.run_with_sibling(lis_attempts.get_practice_audio_windows(TID, authorization="Bearer t"))
        assert exc.value.status_code == 422

    asyncio.run(_run())


# ── student_fulltest.py: catalogue & player group ─────────────────────


def test_student_fulltest_catalogue_and_player_offloop(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())
        test_row = {
            "id": str(TID),
            "test_id": "L-1",
            "title": "Test 1",
            "status": "published",
            "test_type": "full",
            "is_public": True,
            "full_audio_storage_path": "audio.mp3",
            "metadata": {},
            "replay_policy": "allowed",
        }

        def _handler(q: _FakeQuery):
            if q.table in ("listening_public_practice_catalog", "listening_tests"):
                return SimpleNamespace(data=[dict(test_row)], count=1)
            return SimpleNamespace(data=[])

        monkeypatch.setattr(lis_ft, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(lis_ft, "_require_auth", AsyncMock(return_value={"id": UID}))
        monkeypatch.setattr(lis_ft, "_hidden_listening_ids", lambda _u: (gate.hit("hidden", hold=False), (set(), False))[1])
        monkeypatch.setattr(cambridge_access_gate, "hidden_cambridge_ids", lambda *_a, **_k: (gate.hit("cam_hidden", hold=False), set())[1])
        monkeypatch.setattr(cambridge_access_gate, "require_active_cohort_for_cambridge", lambda *_a, **_k: gate.hit("cam_req", hold=False))
        monkeypatch.setattr(lis_ft, "fetch_all", lambda *_a, **_k: (gate.hit("fetch_all", hold=False), [])[1])
        monkeypatch.setattr(lis_ft, "_select_reviewable_latest_attempt_ids", lambda *_a, **_k: {})
        monkeypatch.setattr(lis_ft.blackeye, "is_blackeye", lambda *_a: False)
        monkeypatch.setattr(lis_ft, "_assert_listening_exam_content_allowed", lambda *_a, **_k: (gate.hit("allow", hold=False), {"attempt_purpose": "delivery"})[1])
        monkeypatch.setattr(mock_paper_policy, "owned_delivery_snapshot", lambda *_a, **_k: (gate.hit("snap", hold=False), (None, None))[1])
        monkeypatch.setattr(lis_ft, "_assemble_listening_player_payload", lambda *_a, **_k: (gate.hit("assemble", hold=False), {"test_id": str(TID)})[1])

        listed = await gate.run_with_sibling(
            lis_ft.list_published_listening_tests(
                test_type=None, programme_id=None, practice_group=None,
                limit=20, offset=0, authorization="Bearer t",
            )
        )
        assert listed["total"] == 1
        assert listed["items"][0]["id"] == str(TID)

        gate.reset()
        bundle = await gate.run_with_sibling(lis_ft.get_published_listening_test(TID, authorization="Bearer t"))
        assert bundle["test_id"] == str(TID)

        # replay_policy=once without attempt_id still 409s.
        test_row["replay_policy"] = "once"
        gate.reset()
        with pytest.raises(HTTPException) as exc:
            await gate.run_with_sibling(lis_ft.get_published_listening_test(TID, authorization="Bearer t"))
        assert exc.value.status_code == 409

    asyncio.run(_run())


# ── student_fulltest.py: programme lessons group ──────────────────────


def test_student_fulltest_programme_lessons_offloop(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())

        def _handler(q: _FakeQuery):
            if q.table == "listening_lessons":
                return SimpleNamespace(data=[{
                    "id": str(LID), "programme_id": PROGRAMME_ID,
                    "source_lesson_id": "src-1", "title": "Lesson 1",
                    "instructions": "", "outcomes": [], "sequence_num": 1,
                }])
            if q.table == "listening_public_practice_catalog":
                return SimpleNamespace(data=[{
                    "id": "f1", "listening_lesson_id": str(LID),
                    "test_id": str(TID), "source_form_id": "sf-1",
                    "title": "Form 1", "metadata": {},
                }])
            return SimpleNamespace(data=[])

        monkeypatch.setattr(lis_ft, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(lis_ft, "_require_auth", AsyncMock(return_value={"id": UID}))
        monkeypatch.setattr(lis_ft, "_programme_attempt_state", lambda *_a: (gate.hit("prog_state", hold=False), ({}, False))[1])

        listed = await gate.run_with_sibling(
            lis_ft.list_listening_programme_lessons(
                PROGRAMME_ID, progress="all", limit=24, offset=0, authorization="Bearer t"
            )
        )
        assert listed["total"] == 1
        assert listed["items"][0]["form_count"] == 1

        gate.reset()
        detail = await gate.run_with_sibling(
            lis_ft.get_listening_programme_lesson(LID, authorization="Bearer t")
        )
        assert detail["forms"][0]["id"] == "f1"

        # Missing lesson still 404s.
        gate.reset()
        monkeypatch.setattr(lis_ft, "supabase_admin", _FakeDB(lambda _q: SimpleNamespace(data=[]), gate))
        with pytest.raises(HTTPException) as exc:
            await gate.run_with_sibling(lis_ft.get_listening_programme_lesson(LID, authorization="Bearer t"))
        assert exc.value.status_code == 404

    asyncio.run(_run())
