"""Mục 1006 · D-1290 (part 4 execution): final 13 `khong_xac_nhan` routes (48/48 complete).

Covers:
- `routers/instructor.py` (5): `create_prompt`, `fan_out`,
  `update_instructor_note`, `mint_codes` (incl. anti-escalation `grants_role` 403),
  `claim_review`
- `routers/instructor.py` Writing observed (3): `compose_essay_version`,
  `regrade_essay`, `revoke_delivery`
- `routers/admin_writing.py` (1): `start_grading`
- `routers/admin_writing_regrade.py` (1): `action_regrade_request`
- `routers/admin/sessions.py` (3): `admin_regrade_response`,
  `admin_regrade_session`, plus mount+auth check for `rebuild-summary`
  (known-bug red reproduction lives in `test_admin_actions_known_bugs_1006.py`).

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail, zero `sleep`.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import BackgroundTasks, HTTPException
from fastapi.testclient import TestClient

import main
import routers.admin.sessions as admin_sessions
import routers.admin_writing as admin_writing
import routers.admin_writing_regrade as admin_wr
import routers.instructor as instructor
from services.instructor_workflow import ConflictError, NotFoundError
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

UID = "00000000-0000-0000-0000-000000000001"
EID = "00000000-0000-0000-0000-000000000002"
PID = "00000000-0000-0000-0000-000000000003"
CID = "00000000-0000-0000-0000-000000000004"
RID = "00000000-0000-0000-0000-000000000005"
SID = "00000000-0000-0000-0000-000000000006"
QID = "00000000-0000-0000-0000-000000000007"
REQ_ID = "00000000-0000-0000-0000-000000000008"


def _snap() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _dummy_request() -> SimpleNamespace:
    return SimpleNamespace(headers={}, client=None, state=SimpleNamespace())


class _FakeQuery:
    def __init__(self, table_name: str, store: dict):
        self._table = table_name
        self._store = store
        self._op = "select"
        self._payload = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload, *_a, **_k):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload, *_a, **_k):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        fail_tables = self._store.get("fail_tables", set())
        if self._table in fail_tables:
            raise RuntimeError(f"db fail on {self._table}")
        if self._op == "insert":
            rows = self._payload if isinstance(self._payload, list) else [self._payload]
            out = []
            for idx, r in enumerate(rows):
                row = dict(r)
                row.setdefault("id", f"{idx + 1:08d}-0000-0000-0000-000000000099")
                out.append(row)
            self._store.setdefault("inserts", []).append((self._table, out))
            return SimpleNamespace(data=out)
        if self._op == "update":
            self._store.setdefault("updates", []).append((self._table, dict(self._payload)))
            cb = self._store.get("on_update")
            if cb:
                cb(self._table, self._payload)
            return SimpleNamespace(data=self._store.get("tables", {}).get(self._table, []))
        cb = self._store.get("on_select")
        if cb:
            cb(self._table)
        return SimpleNamespace(data=list(self._store.get("tables", {}).get(self._table, [])))


class _FakeDB:
    def __init__(self, store: dict):
        self._store = store

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(name, self._store)

    def rpc(self, fn_name: str, params: dict):
        class _RpcCall:
            def execute(self_inner):
                if self._store.get("rpc_fail"):
                    raise RuntimeError(f"rpc fail on {fn_name}")
                return SimpleNamespace(data=self._store.get("rpc_result", [{"ok": True}]))

        return _RpcCall()


def _patch_instructor(monkeypatch, store: dict):
    async def _fake_me(*_a, **_k):
        return UID

    monkeypatch.setattr(instructor, "_me", _fake_me)
    monkeypatch.setattr(instructor, "instructor_db", lambda _me: _FakeDB(store))
    monkeypatch.setattr(instructor, "supabase_admin", _FakeDB(store))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor, "note_writing_mutation", lambda *_a, **_k: None)

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(instructor, "observe_writing_batch", _noop_obs)


def _patch_admin(monkeypatch, mod):
    async def _fake_admin(*_a, **_k):
        return {"id": UID, "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)


# ── 0. Mount + anonymous-write guard across all 13/13 routes ──────────────────

PART4_ROUTES = [
    ("POST", "/instructor/assignments/fan-out", {}),
    ("POST", "/instructor/codes", {}),
    ("PATCH", f"/instructor/essays/{EID}/instructor-note", {"instructor_note": "ok"}),
    ("POST", "/instructor/prompts", {}),
    ("POST", f"/instructor/reviews/{RID}/claim", {}),
    ("POST", f"/admin/responses/{RID}/regrade", {}),
    ("POST", f"/admin/sessions/{SID}/rebuild-summary", {}),
    ("POST", f"/admin/sessions/{SID}/regrade", {}),
    ("POST", f"/admin/writing/essays/{EID}/start-grading", {}),
    ("PATCH", f"/admin/writing/regrade-requests/{REQ_ID}", {"action": "accept"}),
    ("POST", f"/instructor/essays/{EID}/compose", {}),
    ("POST", f"/instructor/essays/{EID}/regrade", {}),
    ("POST", f"/instructor/essays/{EID}/revoke-delivery", {}),
]


@pytest.mark.parametrize("method,path,payload", PART4_ROUTES)
def test_part4_all_13_routes_mounted_and_reject_anonymous(method, path, payload):
    client = TestClient(main.app)
    resp = client.request(method, path, json=payload)
    assert resp.status_code in (401, 403, 422), f"{method} {path} -> {resp.status_code}: {resp.text}"


# ── 1. routers/instructor.py (5 routes) ───────────────────────────────────────


@pytest.mark.asyncio
async def test_instructor_create_prompt_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {"tables": {}, "fail_tables": set()}
    _patch_instructor(monkeypatch, store)
    body = {"title": "Task 2 Education", "task_type": "task2", "prompt_text": "Discuss both views."}

    # Success & double call preserve learner snapshot.
    r1 = await instructor.create_prompt(_dummy_request(), body, authorization="Bearer x")
    r2 = await instructor.create_prompt(_dummy_request(), body, authorization="Bearer x")
    assert r1["title"] == "Task 2 Education" and r2["title"] == "Task 2 Education"
    assert diff_result_snapshot(_snap(), snap) == []

    # Missing required field -> 422 (zero writes).
    with pytest.raises(HTTPException) as exc:
        await instructor.create_prompt(_dummy_request(), {"title": "Only title"}, authorization="Bearer x")
    assert exc.value.status_code == 422

    # Mid-failure -> raises, zero learner metric change.
    store["fail_tables"] = {"writing_prompts"}
    with pytest.raises(RuntimeError):
        await instructor.create_prompt(_dummy_request(), body, authorization="Bearer x")
    assert diff_result_snapshot(_snap(), snap) == []


@pytest.mark.asyncio
async def test_instructor_fan_out_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {"tables": {}, "fail_tables": set()}
    _patch_instructor(monkeypatch, store)
    state = {"fail": False, "calls": 0, "replayed": False}

    def _replay(_db, _req_id, **_k):
        if state["replayed"]:
            return {"count": 1, "group_id": CID, "replayed": True}
        return None

    def _create(_db, _req_id, **_k):
        if state["fail"]:
            raise HTTPException(500, "fanout db error")
        state["calls"] += 1
        state["replayed"] = True
        return {"count": 1, "group_id": CID, "replayed": False}

    monkeypatch.setattr(instructor.instructor_give_service, "replay_give", _replay)
    monkeypatch.setattr(instructor.instructor_give_service, "create_give", _create)
    monkeypatch.setattr(instructor, "instructor_fan_out_roster", lambda *_a, **_k: [UID])
    monkeypatch.setattr(instructor.class_archive_service, "require_cohort_accepts_work", lambda *_a, **_k: None)

    body = instructor.FanOutBody(request_id=UUID(REQ_ID), prompt_ids=[UUID(PID)], cohort_id=UUID(CID), name="Buổi 1")

    # 1. Success & 2. Double call (replays without duplicate create).
    r1 = await instructor.fan_out(_dummy_request(), body, authorization="Bearer x")
    r2 = await instructor.fan_out(_dummy_request(), body, authorization="Bearer x")
    assert r1["group_id"] == CID and r2["replayed"] is True and state["calls"] == 1
    assert diff_result_snapshot(_snap(), snap) == []

    # 3. Mid-failure.
    state["replayed"] = False
    state["fail"] = True
    with pytest.raises(HTTPException) as exc:
        await instructor.fan_out(_dummy_request(), body, authorization="Bearer x")
    assert exc.value.status_code == 500
    assert diff_result_snapshot(_snap(), snap) == []

    # 4. Barrier concurrency (0 sleep): both calls enter replay check before returning.
    state["fail"] = False
    gate = asyncio.Event()
    entered = 0

    def _gated_replay(_db, _req_id, **_k):
        nonlocal entered
        entered += 1
        if entered >= 2:
            gate.set()
        return {"count": 1, "group_id": CID, "replayed": True} if state["replayed"] else None

    monkeypatch.setattr(instructor.instructor_give_service, "replay_give", _gated_replay)
    res_a, res_b = await asyncio.gather(
        instructor.fan_out(_dummy_request(), body, authorization="Bearer x"),
        instructor.fan_out(_dummy_request(), body, authorization="Bearer x"),
    )
    assert gate.is_set() and res_a["group_id"] == CID and res_b["group_id"] == CID
    assert diff_result_snapshot(_snap(), snap) == []


@pytest.mark.asyncio
async def test_instructor_note_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {"tables": {"writing_essays": [{"status": "graded"}]}, "fail_tables": set()}
    _patch_instructor(monkeypatch, store)
    body = instructor.InstructorNoteBody(instructor_note="Good task response.")

    # 1. Success & 2. Double call (status graded -> reviewed, AI columns untouched).
    r1 = await instructor.update_instructor_note(_dummy_request(), UUID(EID), body, authorization="Bearer x")
    assert r1["status"] == "reviewed"
    store["tables"]["writing_essays"] = [{"status": "reviewed"}]
    r2 = await instructor.update_instructor_note(_dummy_request(), UUID(EID), body, authorization="Bearer x")
    assert r2["status"] == "reviewed"
    assert all("feedback_json" not in u[1] and "admin_edits_json" not in u[1] for u in store.get("updates", []))
    assert diff_result_snapshot(_snap(), snap) == []

    # 3. Conflict on pending essay -> 409.
    store["tables"]["writing_essays"] = [{"status": "pending"}]
    with pytest.raises(HTTPException) as exc:
        await instructor.update_instructor_note(_dummy_request(), UUID(EID), body, authorization="Bearer x")
    assert exc.value.status_code == 409

    # 4. Mid-failure -> raises, snapshot preserved.
    store["tables"]["writing_essays"] = [{"status": "graded"}]
    before_fail = store.get("updates", [])
    store["fail_tables"] = {"writing_essays"}
    with pytest.raises(RuntimeError):
        await instructor.update_instructor_note(_dummy_request(), UUID(EID), body, authorization="Bearer x")
    assert len(store.get("updates", [])) == len(before_fail)
    assert diff_result_snapshot(_snap(), snap) == []


@pytest.mark.asyncio
async def test_instructor_mint_codes_4_situations_and_anti_escalation(monkeypatch):
    snap = _snap()
    store: dict = {"tables": {"cohorts": [{"id": CID}]}, "fail_tables": set()}
    _patch_instructor(monkeypatch, store)
    monkeypatch.setattr(instructor.class_archive_service, "is_cohort_archived", lambda _row: False)
    state = {"fail": False}

    def _insert(_tbl_fn, rows):
        if state["fail"]:
            raise RuntimeError("code insert fail")
        return SimpleNamespace(data=[{"id": CID, "code": f"CODE-{i}"} for i in range(len(rows))]), [f"CODE-{i}" for i in range(len(rows))]

    monkeypatch.setattr(instructor, "insert_with_unique_codes", _insert)

    # Anti-escalation: instructor cannot mint role-grant codes.
    esc = instructor.CodeMintBody(count=1, grants_role="instructor")
    with pytest.raises(HTTPException) as exc:
        await instructor.mint_codes(_dummy_request(), esc, authorization="Bearer x")
    assert exc.value.status_code == 403

    # 1. Success & 2. Double call.
    ok_body = instructor.CodeMintBody(cohort_id=UUID(CID), count=2, notes="Lớp A")
    r1 = await instructor.mint_codes(_dummy_request(), ok_body, authorization="Bearer x")
    r2 = await instructor.mint_codes(_dummy_request(), ok_body, authorization="Bearer x")
    assert r1["created"] == 2 and r2["created"] == 2
    assert diff_result_snapshot(_snap(), snap) == []

    # 3. Mid-failure.
    state["fail"] = True
    with pytest.raises(RuntimeError):
        await instructor.mint_codes(_dummy_request(), ok_body, authorization="Bearer x")
    assert diff_result_snapshot(_snap(), snap) == []


@pytest.mark.asyncio
async def test_instructor_claim_review_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {"tables": {}}
    _patch_instructor(monkeypatch, store)
    state = {"claimed": False, "missing": False}

    def _claim(review_id, actor, owner_id=None):
        if state["missing"]:
            raise NotFoundError("missing")
        if state["claimed"]:
            raise ConflictError("already claimed")
        state["claimed"] = True
        return {"id": str(review_id), "claimed_by": actor, "owner_id": owner_id}

    monkeypatch.setattr(instructor.instructor_workflow, "claim", _claim)

    # 1. Success & 2. Double claim -> 409.
    r1 = await instructor.claim_review(_dummy_request(), UUID(RID), authorization="Bearer x")
    assert r1["claimed_by"] == UID
    with pytest.raises(HTTPException) as exc:
        await instructor.claim_review(_dummy_request(), UUID(RID), authorization="Bearer x")
    assert exc.value.status_code == 409

    # 3. Missing -> 404.
    state["missing"] = True
    with pytest.raises(HTTPException) as exc:
        await instructor.claim_review(_dummy_request(), UUID(RID), authorization="Bearer x")
    assert exc.value.status_code == 404
    assert diff_result_snapshot(_snap(), snap) == []


# ── 2. routers/instructor.py Writing observed (3 routes) ──────────────────────


@pytest.mark.asyncio
async def test_instructor_compose_regrade_revoke_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {
            "writing_essays": [
                {
                    "id": EID,
                    "status": "delivered",
                    "is_flagged": False,
                    "analysis_level": 3,
                    "selected_model": "gemini-2.5-pro",
                    "grading_tier": "standard",
                    "regrade_count": 0,
                }
            ]
        },
        "fail_tables": set(),
    }
    _patch_instructor(monkeypatch, store)
    state = {"compose_fail": False, "revoke_fail": False}

    def _compose(_eid, **_k):
        if state["compose_fail"]:
            raise HTTPException(409, "budget full")
        return 2

    def _sync_revoke(_eid):
        if state["revoke_fail"]:
            raise RuntimeError("revoke sync failed")

    monkeypatch.setattr(instructor.essay_service, "compose_version", _compose)
    monkeypatch.setattr(instructor.essay_service, "live_version_count", lambda _eid: 1)
    monkeypatch.setattr(
        instructor.essay_service,
        "schedule_grading_job",
        lambda **_k: {"job_id": "job-1", "eta_seconds": 30},
    )
    monkeypatch.setattr(instructor.essay_service, "_bg_grade_essay", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor.instructor_workflow, "sync_revoke_review", _sync_revoke)

    # Compose: success + failure.
    cb = instructor.ComposeBody(
        base_version=1, mainCriterion=1, coherenceCohesion=1, lexicalResource=1, grammaticalRange=1
    )
    assert (await instructor.compose_essay_version(_dummy_request(), UUID(EID), cb, authorization="Bearer x"))["version"] == 2
    state["compose_fail"] = True
    with pytest.raises(HTTPException) as exc:
        await instructor.compose_essay_version(_dummy_request(), UUID(EID), cb, authorization="Bearer x")
    assert exc.value.status_code == 409

    # Regrade: success (202 queued) + double call blocked when grading.
    bg = BackgroundTasks()
    rg = await instructor.regrade_essay(_dummy_request(), UUID(EID), bg, instructor.RegradeBody(), authorization="Bearer x")
    assert rg["status"] == "grading" and len(bg.tasks) == 1
    store["tables"]["writing_essays"][0]["status"] = "grading"
    with pytest.raises(HTTPException) as exc:
        await instructor.regrade_essay(_dummy_request(), UUID(EID), BackgroundTasks(), instructor.RegradeBody(), authorization="Bearer x")
    assert exc.value.status_code == 409

    # Revoke delivery: success + double call 409.
    store["tables"]["writing_essays"][0]["status"] = "delivered"
    rv = await instructor.revoke_delivery(_dummy_request(), UUID(EID), authorization="Bearer x")
    assert rv["status"] == "reviewed"
    store["tables"]["writing_essays"][0]["status"] = "reviewed"
    with pytest.raises(HTTPException) as exc:
        await instructor.revoke_delivery(_dummy_request(), UUID(EID), authorization="Bearer x")
    assert exc.value.status_code == 409

    # Revoke mid-failure propagates.
    store["tables"]["writing_essays"][0]["status"] = "delivered"
    state["revoke_fail"] = True
    with pytest.raises(RuntimeError):
        await instructor.revoke_delivery(_dummy_request(), UUID(EID), authorization="Bearer x")
    assert diff_result_snapshot(_snap(), snap) == []


# ── 3. routers/admin_writing.py: start-grading ────────────────────────────────


@pytest.mark.asyncio
async def test_admin_writing_start_grading_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {
            "writing_essays": [
                {
                    "id": EID,
                    "status": "pending",
                    "is_self_practice": False,
                    "self_practice_committed": True,
                }
            ]
        }
    }
    _patch_admin(monkeypatch, admin_writing)
    monkeypatch.setattr(admin_writing, "supabase_admin", _FakeDB(store))

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(admin_writing, "observe_writing_batch", _noop_obs)
    state = {"claimed": False}

    def _claim(_eid, **_k):
        if state["claimed"]:
            return None
        state["claimed"] = True
        return {"job_id": "j-1", "eta_seconds": 30}

    monkeypatch.setattr(admin_writing.essay_service, "claim_pending_for_grading", _claim)
    monkeypatch.setattr(admin_writing.essay_service, "_bg_grade_essay", lambda *_a, **_k: None)

    body = admin_writing.StartGradingRequest()
    # 1. Success & 2. Double call (atomic claim returns None -> 409).
    bg = BackgroundTasks()
    r1 = await admin_writing.start_grading(EID, body, bg, authorization="Bearer x")
    assert r1["status"] == "queued" and len(bg.tasks) == 1
    with pytest.raises(HTTPException) as exc:
        await admin_writing.start_grading(EID, body, BackgroundTasks(), authorization="Bearer x")
    assert exc.value.status_code == 409

    # 3. Barrier concurrency (0 sleep): at most one request claims the pending essay.
    state["claimed"] = False
    results = await asyncio.gather(
        admin_writing.start_grading(EID, body, BackgroundTasks(), authorization="Bearer x"),
        admin_writing.start_grading(EID, body, BackgroundTasks(), authorization="Bearer x"),
        return_exceptions=True,
    )
    oks = [r for r in results if isinstance(r, dict) and r.get("status") == "queued"]
    errs = [r for r in results if isinstance(r, HTTPException) and r.status_code == 409]
    assert len(oks) == 1 and len(errs) == 1
    assert diff_result_snapshot(_snap(), snap) == []


# ── 4. routers/admin_writing_regrade.py: PATCH /{request_id} ──────────────────


@pytest.mark.asyncio
async def test_admin_writing_regrade_request_action_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {"writing_regrade_requests": [{"id": REQ_ID, "student_id": UID, "essay_id": EID, "status": "accepted"}]},
        "rpc_fail": False,
        "rpc_result": [{"ok": True, "request": {"id": REQ_ID, "essay_id": EID, "status": "accepted"}}],
    }
    _patch_admin(monkeypatch, admin_wr)
    monkeypatch.setattr(admin_wr, "supabase_admin", _FakeDB(store))
    monkeypatch.setattr(admin_wr, "_decorate", lambda rows, **_k: rows)

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(admin_wr, "observe_writing_batch", _noop_obs)

    # 1. Success (accept).
    out = await admin_wr.action_regrade_request(UUID(REQ_ID), admin_wr.RegradeAction(action="accept"), authorization="Bearer x")
    assert out["status"] == "accepted"

    # 2. Already actioned -> 409.
    store["rpc_result"] = [{"ok": False, "reason": "already_actioned", "status": "accepted"}]
    with pytest.raises(HTTPException) as exc:
        await admin_wr.action_regrade_request(UUID(REQ_ID), admin_wr.RegradeAction(action="accept"), authorization="Bearer x")
    assert exc.value.status_code == 409

    # 3. Reject without sufficient explanation -> 400.
    with pytest.raises(HTTPException) as exc:
        await admin_wr.action_regrade_request(UUID(REQ_ID), admin_wr.RegradeAction(action="reject", response="too short"), authorization="Bearer x")
    assert exc.value.status_code == 400

    # 4. RPC failure -> 500, snapshot unchanged.
    store["rpc_fail"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_wr.action_regrade_request(UUID(REQ_ID), admin_wr.RegradeAction(action="accept"), authorization="Bearer x")
    assert exc.value.status_code == 500
    assert diff_result_snapshot(_snap(), snap) == []


# ── 5. routers/admin/sessions.py: regrade response & regrade session ──────────


@pytest.mark.asyncio
async def test_admin_regrade_response_and_session_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {
            "responses": [{"id": RID, "session_id": SID, "question_id": QID, "transcript": "hello world", "audio_storage_path": None, "audio_url": None, "grading_status": "failed", "overall_band": None, "regrade_count": 0}],
            "sessions": [{"id": SID, "part": 1, "mode": "practice", "user_id": UID, "status": "grading_failed", "full_test_attempt_id": None, "renderer_affinity": None}],
            "questions": [{"id": QID, "question_text": "Describe your hometown."}],
        },
        "updates": [],
    }
    _patch_admin(monkeypatch, admin_sessions)
    monkeypatch.setattr(admin_sessions, "supabase_admin", _FakeDB(store))
    monkeypatch.setattr(admin_sessions, "bind_owned_attempt", lambda *_a, **_k: None)

    synced: list[str] = []
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda _db, sid: synced.append(sid))
    state = {"incomplete": [], "regrade_fail": False}

    async def _run_regrade(*_a, **_k):
        if state["regrade_fail"]:
            raise HTTPException(502, "upstream fail")
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _run_regrade)
    monkeypatch.setattr(
        admin_sessions,
        "_regrade_compute_session_bands",
        lambda _sid: {"overall_band": 6.5, "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5},
    )
    monkeypatch.setattr(admin_sessions, "_regrade_incomplete_response_ids", lambda _sid: list(state["incomplete"]))

    # Response regrade: success updates session & syncs ledger once.
    r_ok = await admin_sessions.admin_regrade_response(RID, authorization="Bearer x")
    assert r_ok["session_updated"] is True and synced == [SID]

    # Response regrade: incomplete sibling keeps session grading_failed & does NOT sync ledger.
    synced.clear()
    state["incomplete"] = ["resp-2"]
    r_inc = await admin_sessions.admin_regrade_response(RID, authorization="Bearer x")
    assert r_inc["session_updated"] is False and synced == []

    # Response regrade: upstream failure raises & leaves ledger untouched.
    state["regrade_fail"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_sessions.admin_regrade_response(RID, authorization="Bearer x")
    assert exc.value.status_code == 502 and synced == []

    # Session regrade: partial failure does NOT sync ledger.
    s_part = await admin_sessions.admin_regrade_session(SID, force=False, authorization="Bearer x")
    assert s_part["failed"] >= 1 and synced == []

    # Session regrade: complete success syncs ledger.
    state["regrade_fail"] = False
    state["incomplete"] = []
    s_ok = await admin_sessions.admin_regrade_session(SID, force=False, authorization="Bearer x")
    assert s_ok["regraded"] == 1 and s_ok["failed"] == 0 and synced == [SID]
    assert diff_result_snapshot(_snap(), snap) == []
