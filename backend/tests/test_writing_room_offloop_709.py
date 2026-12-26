"""Mục 709 (D-835, WRITING-ROOM-OFFLOOP-1) behavioral tests.

Verifies that all Writing student room reads, docx exports, and writes keep
the event loop responsive (blocking calls run in worker threads via LoopGate)
and preserve exact auth/gate ordering, CAS safety, and error swallowing.
"""

from __future__ import annotations

import asyncio
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from routers import writing_student as ws
from services import essay_service, writing_word_exporter

AID = "70900000-0000-4000-8000-000000000001"
EID = "70900000-0000-4000-8000-000000000002"
RID = "70900000-0000-4000-8000-000000000003"
SID = "student-709"
UID = "user-709"
FUTURE = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
FIRST_START = "2026-12-23T09:00:00+00:00"
STUDENT = {"id": SID, "user_id": UID, "email": "s@example.com", "full_name": "Lan"}


class _LoopGate:
    """Blocks a sync DB/service call until a sibling coroutine releases it."""

    def __init__(self, loop_tid: int):
        self.loop_tid = loop_tid
        self.entered = threading.Event()
        self.release = threading.Event()
        self.tids: list[tuple[str, int]] = []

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
                res = await task
                assert self.tids, "Expected at least one recorded thread hit"
                assert all(tid != self.loop_tid for _lbl, tid in self.tids), self.tids
                return res
            assert time.monotonic() < deadline, "Sync call never entered worker thread"
            await asyncio.sleep(0.005)
        # Sibling coroutine runs freely while the worker thread is blocked.
        self.release.set()
        res = await task
        assert self.tids, "Expected at least one recorded thread hit"
        assert all(tid != self.loop_tid for _lbl, tid in self.tids), self.tids
        return res


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload, **_k):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append((col, "eq", val))
        return self

    def in_(self, col, vals):
        self.filters.append((col, "in", tuple(vals)))
        return self

    def gt(self, col, val):
        self.filters.append((col, "gt", val))
        return self

    def is_(self, col, val):
        self.filters.append((col, "is", val))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, _n):
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeRPC:
    def __init__(self, db: _FakeDB, fn: str, params: dict):
        self.db = db
        self.fn = fn
        self.params = params

    def execute(self):
        self.db.events.append(f"rpc:{self.fn}")
        self.db.rpc_calls.append((self.fn, dict(self.params)))
        if self.db.gate:
            self.db.gate.hit(f"rpc:{self.fn}")
        if self.fn == "fn_claim_writing_assignment_renderer_affinity":
            return SimpleNamespace(data=[{"renderer_affinity": self.params["p_renderer_affinity"]}])
        if self.fn == "append_paste_event":
            return SimpleNamespace(data=4)
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, handler, gate: _LoopGate | None = None):
        self.handler = handler
        self.gate = gate
        self.events: list[str] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str):
        return _FakeQuery(self, name)

    def rpc(self, fn: str, params: dict):
        return _FakeRPC(self, fn, params)

    def execute(self, q: _FakeQuery):
        self.events.append(f"{q.table}.{q.op}")
        if self.gate:
            self.gate.hit(f"{q.table}.{q.op}")
        return self.handler(q)


def _dummy_request(path: str = "/api/writing/prompt-bank") -> Request:
    return Request({
        "type": "http",
        "method": "GET",
        "path": path,
        "headers": [],
        "query_string": b"",
    })


def _assignment_row(**overrides) -> dict:
    base = {
        "id": AID,
        "student_id": SID,
        "status": "pending",
        "deadline": None,
        "instructions": "",
        "created_at": FIRST_START,
        "submitted_at": None,
        "delivered_at": None,
        "essay_id": None,
        "cohort_id": None,
        "assignment_group_id": None,
        "name": "Essay 1",
        "allow_soft_check": False,
        "is_timed": True,
        "time_limit_minutes": 40,
        "started_at": None,
        "auto_submitted": False,
        "renderer_affinity": "next",
        "renderer_affinity_claimed_at": FIRST_START,
        "renderer_affinity_expires_at": FUTURE,
        "writing_prompts": {"id": "p1", "title": "T", "prompt_text": "P", "task_type": "task2", "difficulty": "medium", "prompt_image_url": "img.png"},
    }
    base.update(overrides)
    return base


# ── LoopGate: Read Groups ─────────────────────────────────────────────


def test_prompt_bank_and_image_viewer_keep_loop_responsive(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())
        events: list[str] = []

        def _handler(q: _FakeQuery):
            assert q.table == "writing_prompts"
            return SimpleNamespace(data=[{
                "id": "p1",
                "title": "Chart",
                "prompt_text": "Describe",
                "task_type": "task1_academic",
                "difficulty": "medium",
                "prompt_image_url": "private/chart.png",
                "updated_at": FIRST_START,
                "tags": [],
            }])

        async def _get_user(auth):
            assert threading.get_ident() == gate.loop_tid
            events.append("get_supabase_user_awaited")
            return {"id": UID}

        def _is_active(uid):
            gate.hit("account_is_active", hold=False)
            events.append(f"active:{uid}")
            return True

        def _sign(items):
            gate.hit("attach_signed_image_urls", hold=False)
            events.append("signed")
            for item in items:
                if item and item.get("prompt_image_url"):
                    item["prompt_image_url"] = "https://signed.example/chart.png"

        monkeypatch.setattr(ws.settings, "WRITING_PROMPT_BANK_ENABLED", True)
        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(ws.test_data_visibility, "hide_for", lambda: (gate.hit("hide_for", hold=False), False)[1])
        monkeypatch.setattr(ws, "get_supabase_user", _get_user)
        monkeypatch.setattr(ws.activation_gate, "account_is_active", _is_active)
        monkeypatch.setattr(ws, "attach_signed_image_urls", _sign)

        res = await gate.run_with_sibling(
            ws.get_prompt_bank(_dummy_request(), task_type=None, authorization="Bearer tok")
        )
        assert res.status_code == 200
        assert events == ["get_supabase_user_awaited", f"active:{UID}", "signed"]

    asyncio.run(_run())


def test_list_and_get_my_essays_keep_loop_responsive_and_swallow_seen_error(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())
        essay_row = {
            "id": EID,
            "task_type": "task2",
            "prompt_text": "Prompt text",
            "prompt_image_url": "private/e.png",
            "essay_text": "My essay",
            "status": "delivered",
            "created_at": FIRST_START,
            "delivered_at": FIRST_START,
            "student_first_viewed_at": None,
            "hide_subbands": False,
            "is_flagged": False,
            "flag_reasons": [],
            "flagged_at": None,
            "error_message": None,
            "sitting_id": None,
        }

        def _handler(q: _FakeQuery):
            if q.table == "writing_essays" and q.op == "update":
                raise RuntimeError("seen stamp failed")
            if q.table == "writing_essays" and q.op == "select":
                if any("instructor_note" in str(a) for a in []):
                    return SimpleNamespace(data=[{"instructor_note": "Note"}])
                return SimpleNamespace(data=[dict(essay_row, instructor_note="Good job")])
            if q.table == "writing_feedback_current":
                return SimpleNamespace(data=[{
                    "essay_id": EID,
                    "overall_band_score": 7.0,
                    "feedback_json": {"summary": "ok"},
                    "band_main_criterion": 7.0,
                    "band_coherence_cohesion": 7.0,
                    "band_lexical_resource": 7.0,
                    "band_grammatical_range": 7.0,
                    "created_at": FIRST_START,
                    "version": 1,
                    "source": "ai",
                    "parent_version": None,
                    "provenance": None,
                }])
            return SimpleNamespace(data=[])

        monkeypatch.setattr(ws, "_content_window_closed", AsyncMock(return_value=False))
        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(ws.writing_self_practice, "fetch_self_practice_flags_by_essay_ids", lambda *_a, **_k: (gate.hit("sp_flags", hold=False), {})[1])
        monkeypatch.setattr(ws.writing_self_practice, "resolve_essay_retry_metadata_sync", lambda *_a, **_k: (gate.hit("retry_meta", hold=False), {"is_self_practice": False})[1])
        monkeypatch.setattr(ws, "_band_source", lambda *_a, **_k: (gate.hit("band_source", hold=False), "ai")[1])
        monkeypatch.setattr(ws, "_essay_review_meta", lambda *_a, **_k: (gate.hit("review_meta", hold=False), (ws._REVIEW_MODE_UNKNOWN, None))[1])
        monkeypatch.setattr(ws, "attach_signed_image_urls", lambda *_a, **_k: gate.hit("sign_essay", hold=False))

        lst = await gate.run_with_sibling(ws.list_my_essays(student=STUDENT))
        assert lst["essays"][0]["overall_band_score"] == 7.0

        gate.entered.clear()
        gate.release.clear()
        gate.tids.clear()
        detail = await gate.run_with_sibling(ws.get_my_essay(EID, student=STUDENT))
        assert detail["essay"]["id"] == EID
        assert detail["feedback"]["overall_band_score"] == 7.0
        assert detail["instructor_note"] == "Good job"

    asyncio.run(_run())


def test_list_assignments_tips_and_regrade_read_keep_loop_responsive(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())

        def _handler(q: _FakeQuery):
            if q.table == "writing_assignments":
                return SimpleNamespace(data=[_assignment_row()])
            if q.table == "writing_drafts":
                return SimpleNamespace(data=[{"assignment_id": AID, "word_count": 120, "updated_at": FIRST_START}])
            if q.table == "writing_tips":
                return SimpleNamespace(data=[{"id": "t1", "slug": "s1", "title": "Tip"}])
            if q.table == "essay_regrade_requests":
                return SimpleNamespace(data=[{"id": "r1", "status": "pending", "reason": "x" * 60, "reason_code": None, "note": None, "admin_response": None, "created_at": FIRST_START}])
            return SimpleNamespace(data=[])

        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID}))
        monkeypatch.setattr(ws, "attach_signed_image_urls", lambda *_a, **_k: gate.hit("sign_assignments", hold=False))

        la = await gate.run_with_sibling(ws.list_my_assignments(student=STUDENT))
        assert la["assignments"][0]["draft_word_count"] == 120

        for label, coro in [
            ("tips", ws.list_published_tips(task_type=None, content_type=None, authorization="Bearer tok")),
            ("tip", ws.get_published_tip("s1", authorization="Bearer tok")),
            ("regrade", ws.get_my_regrade_request(EID, student=STUDENT)),
        ]:
            gate.entered.clear()
            gate.release.clear()
            gate.tids.clear()
            out = await gate.run_with_sibling(coro)
            assert out is not None, label

    asyncio.run(_run())


# ── LoopGate: Write Endpoints ─────────────────────────────────────────


def test_claim_affinity_paste_log_and_request_regrade_keep_loop_responsive(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())

        def _handler(q: _FakeQuery):
            if q.table == "writing_assignments":
                return SimpleNamespace(data=[_assignment_row()])
            if q.table == "writing_essays":
                return SimpleNamespace(data=[{"id": EID, "status": "delivered", "self_practice_committed": True}])
            if q.table == "essay_regrade_requests" and q.op == "insert":
                return SimpleNamespace(data=[{"id": "rg-1", "status": "pending"}])
            return SimpleNamespace(data=[])

        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(ws, "_require_class_accepts_work", lambda *_a: gate.hit("class_accepts", hold=False))
        monkeypatch.setattr(ws, "_refresh_writing_renderer_lease", lambda *_a: gate.hit("refresh_lease", hold=False))

        out_aff = await gate.run_with_sibling(
            ws.claim_writing_assignment_renderer_affinity(
                AID,
                ws.WritingAssignmentRendererAffinityRequest(renderer_affinity="next"),
                student=STUDENT,
            )
        )
        assert out_aff["renderer_affinity"] == "next"

        gate.entered.clear()
        gate.release.clear()
        gate.tids.clear()
        out_paste = await gate.run_with_sibling(
            ws.log_paste(AID, ws.PasteLog(char_count=90, blocked=False), student=STUDENT)
        )
        assert out_paste == {"logged": True, "total_events": 4}

        gate.entered.clear()
        gate.release.clear()
        gate.tids.clear()
        out_rg = await gate.run_with_sibling(
            ws.request_regrade(EID, ws.RegradeRequestBody(reason="r" * 60), student=STUDENT)
        )
        assert out_rg["id"] == "rg-1"

    asyncio.run(_run())


def test_request_regrade_duplicate_unique_violation_returns_409(monkeypatch):
    def _handler(q: _FakeQuery):
        if q.table == "writing_essays":
            return SimpleNamespace(data=[{"id": EID, "status": "delivered", "self_practice_committed": True}])
        raise RuntimeError("23505 duplicate key value violates unique constraint")

    monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ws.request_regrade(EID, ws.RegradeRequestBody(reason="r" * 60), student=STUDENT))
    assert exc.value.status_code == 409


def test_claim_affinity_passes_authenticated_student_id_to_rpc(monkeypatch):
    def _handler(q: _FakeQuery):
        if q.table == "writing_assignments":
            return SimpleNamespace(data=[_assignment_row()])
        return SimpleNamespace(data=[])

    db = _FakeDB(_handler)
    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda *_a: None)
    monkeypatch.setattr(ws, "_refresh_writing_renderer_lease", lambda *_a: None)

    spoofed = ws.WritingAssignmentRendererAffinityRequest.model_validate(
        {"renderer_affinity": "next", "student_id": "attacker-student-id"}
    )
    out = asyncio.run(
        ws.claim_writing_assignment_renderer_affinity(AID, spoofed, student=STUDENT)
    )
    assert out["renderer_affinity"] == "next"
    assert db.rpc_calls == [
        (
            "fn_claim_writing_assignment_renderer_affinity",
            {
                "p_assignment_id": AID,
                "p_student_id": STUDENT["id"],
                "p_renderer_affinity": "next",
            },
        )
    ]


# ── start_assignment: LoopGate + Bind Order + Concurrent Double-Click ──


def test_start_assignment_offloop_bind_order_and_concurrent_double_click(monkeypatch):
    async def _run():
        gate = _LoopGate(threading.get_ident())
        state = {"status": "pending", "started_at": None, "block_calls": 0}
        lock = threading.Lock()
        bind_calls: list[tuple[int, bool | None]] = []

        def _handler(q: _FakeQuery):
            with lock:
                if q.op == "select":
                    return SimpleNamespace(data=[_assignment_row(status=state["status"], started_at=state["started_at"])])
                if q.op == "update":
                    has_null_guard = any(c == "started_at" and op == "is" and v == "null" for c, op, v in q.filters)
                    if "started_at" in q.payload:
                        assert has_null_guard
                        if state["started_at"] is not None:
                            return SimpleNamespace(data=[])
                        state["started_at"] = FIRST_START
                    state["status"] = q.payload.get("status", state["status"])
                    return SimpleNamespace(data=[_assignment_row(status=state["status"], started_at=state["started_at"])])
            return SimpleNamespace(data=[])

        def _block():
            gate.hit("block_new_work", hold=False)
            with lock:
                state["block_calls"] += 1

        def _bind(_row, started=None):
            bind_calls.append((threading.get_ident(), started))

        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate))
        monkeypatch.setattr(ws, "_require_class_accepts_work", lambda *_a: gate.hit("class_accepts", hold=False))
        monkeypatch.setattr(ws, "_refresh_writing_renderer_lease", lambda *_a: gate.hit("refresh_lease", hold=False))
        monkeypatch.setattr(ws, "block_new_work", _block)
        monkeypatch.setattr(ws, "bind_owned_attempt", _bind)

        # First call runs off-loop with bind before and after.
        first = await gate.run_with_sibling(ws.start_assignment(AID, student=STUDENT))
        assert first["started"] is True
        assert first["timer"]["started_at"] == FIRST_START
        assert state["block_calls"] == 1
        assert bind_calls == [(gate.loop_tid, None), (gate.loop_tid, True)]

        # Second click (already started) never overwrites started_at and never calls block_new_work.
        gate.entered.clear()
        gate.release.clear()
        gate.tids.clear()
        second = await gate.run_with_sibling(ws.start_assignment(AID, student=STUDENT))
        assert second["timer"]["started_at"] == FIRST_START
        assert state["block_calls"] == 1
        assert bind_calls[-1] == (gate.loop_tid, False)

        # Two concurrent clicks from pending: CAS ensures started_at is set once and stays identical.
        state.update({"status": "pending", "started_at": None, "block_calls": 0})
        monkeypatch.setattr(ws, "supabase_admin", _FakeDB(_handler, gate=None))
        r1, r2 = await asyncio.gather(
            ws.start_assignment(AID, student=STUDENT),
            ws.start_assignment(AID, student=STUDENT),
        )
        assert r1["timer"]["started_at"] == FIRST_START
        assert r2["timer"]["started_at"] == FIRST_START
        assert state["started_at"] == FIRST_START

    asyncio.run(_run())


# ── export_my_essay_docx: LoopGate + Gate Order 410 -> 404 -> 409 -> 403 ──


def test_export_docx_gate_order_offloop_and_seen_only_after_all_gates(monkeypatch):
    async def _run():
        # 1) 410 wins over everything (no DB query).
        db_410 = _FakeDB(lambda _q: (_ for _ in ()).throw(AssertionError("DB must not run on 410")))
        monkeypatch.setattr(ws, "supabase_admin", db_410)
        monkeypatch.setattr(ws, "_content_window_closed", AsyncMock(return_value=True))
        with pytest.raises(HTTPException) as exc410:
            await ws.export_my_essay_docx(EID, student=STUDENT)
        assert exc410.value.status_code == 410

        # 2) 404 when not owned / missing; no seen update.
        monkeypatch.setattr(ws, "_content_window_closed", AsyncMock(return_value=False))
        db_404 = _FakeDB(lambda _q: SimpleNamespace(data=[]))
        monkeypatch.setattr(ws, "supabase_admin", db_404)
        with pytest.raises(HTTPException) as exc404:
            await ws.export_my_essay_docx(EID, student=STUDENT)
        assert exc404.value.status_code == 404
        assert db_404.events == ["writing_essays.select"]

        # 3) 409 (sealed mock sitting) beats 403 (not delivered); no seen update.
        db_409 = _FakeDB(lambda _q: SimpleNamespace(data=[{
            "status": "graded", "hide_subbands": False, "sitting_id": "sit-1", "self_practice_committed": True,
        }]))
        monkeypatch.setattr(ws, "supabase_admin", db_409)
        monkeypatch.setattr(ws.mock_exam_service, "is_sitting_sealed_fail_closed", lambda *_a, **_k: True)
        with pytest.raises(HTTPException) as exc409:
            await ws.export_my_essay_docx(EID, student=STUDENT)
        assert exc409.value.status_code == 409
        assert "writing_essays.update" not in db_409.events

        # 4) 403 (undelivered, unsealed); no seen update.
        db_403 = _FakeDB(lambda _q: SimpleNamespace(data=[{
            "status": "graded", "hide_subbands": False, "sitting_id": None, "self_practice_committed": True,
        }]))
        monkeypatch.setattr(ws, "supabase_admin", db_403)
        with pytest.raises(HTTPException) as exc403:
            await ws.export_my_essay_docx(EID, student=STUDENT)
        assert exc403.value.status_code == 403
        assert "writing_essays.update" not in db_403.events

        # 5) 200 delivered: off-loop DB + docx render, seen update runs AFTER all 4 gates, error swallowed.
        gate = _LoopGate(threading.get_ident())

        def _handler_ok(q: _FakeQuery):
            if q.op == "update":
                raise RuntimeError("best effort seen failed")
            return SimpleNamespace(data=[{
                "status": "delivered", "hide_subbands": False, "sitting_id": None, "self_practice_committed": True,
            }])

        db_ok = _FakeDB(_handler_ok, gate)
        monkeypatch.setattr(ws, "supabase_admin", db_ok)
        monkeypatch.setattr(essay_service, "get_essay_render_context", lambda _eid: (gate.hit("render_ctx", hold=False), {
            "feedback": None, "essay_text": "e", "prompt_text": "p", "task_type": "task2",
            "student_name": "Lan", "student_code": "S1", "instructor_note": "Note",
        })[1])
        monkeypatch.setattr(writing_word_exporter, "render_essay_to_docx", lambda **_kw: (gate.hit("render_docx", hold=False), (b"PK\x03\x04", "essay.docx"))[1])

        resp = await gate.run_with_sibling(ws.export_my_essay_docx(EID, student=STUDENT))
        assert resp.status_code == 200
        assert db_ok.events == ["writing_essays.select", "writing_essays.update"]

    asyncio.run(_run())
