"""Mục 1300 (SPEAKING-REPAIR-ABANDONED-500-1 · D-1709) — fast unit tests (no Postgres).

Simulates ``fn_guard_active_player_terminal_mutation`` (mig 224) strictly in
memory so we verify all two-step transitions, 409/503 guards, zero-AI gates,
and Full Test 3-part ordering without needing a Postgres cluster.
Real Postgres verification lives in ``test_speaking_repair_abandoned_1300_postgres.py``.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

import routers.admin as admin
import routers.admin.sessions as admin_sessions


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def _hours_ago(hours: float) -> str:
    return _iso(datetime.now(timezone.utc) - timedelta(hours=hours))


def _hours_from_now(hours: float) -> str:
    return _iso(datetime.now(timezone.utc) + timedelta(hours=hours))


def _parse_ts(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _fb(band: float) -> str:
    return json.dumps({"band_fc": band, "band_lr": band, "band_gra": band, "band_p": None})


class _GuardQuery:
    def __init__(self, db: "_GuardedFakeDB", table: str):
        self._db = db
        self._table = table
        self._action = "select"
        self._payload = None
        self._filters: list = []
        self._limit: int | None = None
        self._negate = False

    def select(self, *_a, **_k):
        return self

    def update(self, payload):
        self._action = "update"
        self._payload = dict(payload)
        return self

    def insert(self, payload):
        self._action = "insert"
        self._payload = payload
        return self

    def _add(self, pred):
        if self._negate:
            self._filters.append(lambda r, p=pred: not p(r))
            self._negate = False
        else:
            self._filters.append(pred)
        return self

    @property
    def not_(self):
        self._negate = True
        return self

    def eq(self, k, v):
        return self._add(lambda r: r.get(k) == v)

    def neq(self, k, v):
        return self._add(lambda r: r.get(k) != v)

    def in_(self, k, vs):
        vals = set(vs)
        return self._add(lambda r: r.get(k) in vals)

    def is_(self, k, v):
        if v == "null":
            return self._add(lambda r: r.get(k) is None)
        return self._add(lambda r: r.get(k) is v)

    def lte(self, k, v):
        target = _parse_ts(v)
        def _pred(r):
            cur = _parse_ts(r.get(k))
            if cur is None or target is None:
                return False
            return cur <= target
        return self._add(_pred)

    def gt(self, *_a, **_k):
        return self

    gte = lt = order = range = gt

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._db.fail_select_tables.get(self._table):
            raise RuntimeError(f"simulated read failure on {self._table}")
        rows = self._db.tables.setdefault(self._table, [])
        if self._action == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(dict(i) for i in items)
            return SimpleNamespace(data=[dict(i) for i in items])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._action == "update":
            if self._table == "sessions" and self._db.before_session_update is not None:
                hook = self._db.before_session_update
                self._db.before_session_update = None
                hook(self._db, self._payload)
                matched = [r for r in rows if all(f(r) for f in self._filters)]
            for r in matched:
                if self._table == "sessions":
                    new_status = self._payload.get("status", r.get("status"))
                    old_status = r.get("status")
                    # Exact replica of mig 224 fn_guard_active_player_terminal_mutation:
                    if old_status == "in_progress" and new_status in ("submitted", "completed"):
                        exp = _parse_ts(r.get("resume_expires_at"))
                        if exp is None or exp <= datetime.now(timezone.utc):
                            raise RuntimeError("active_player_expired")
                    if self._db.fail_step2 and new_status == "completed":
                        raise RuntimeError("simulated step 2 failure")
                    self._db.session_updates.append((r["id"], dict(self._payload)))
                r.update(self._payload)
        out = [dict(r) for r in matched]
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out)


class _GuardedFakeDB:
    def __init__(self, **tables):
        self.tables = tables
        self.session_updates: list[tuple[str, dict]] = []
        self.before_session_update = None
        self.fail_step2 = False
        self.fail_select_tables: dict[str, bool] = {}

    def table(self, name: str) -> _GuardQuery:
        return _GuardQuery(self, name)


def _setup(monkeypatch, db: _GuardedFakeDB):
    monkeypatch.setattr(admin_sessions, "supabase_admin", db)
    monkeypatch.setattr(admin_sessions, "require_admin", AsyncMock(return_value={"id": "adm-1", "email": "adm@test"}))
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda *_a, **_k: None)
    monkeypatch.setattr(admin_sessions, "note_operation_failure", lambda *_a, **_k: None)
    monkeypatch.setattr(admin_sessions, "bind_owned_attempt", lambda *_a, **_k: None)
    ai_calls: list[str] = []

    async def _fake_regrade_resp(resp, _session, _qtext, _admin_email):
        ai_calls.append(resp["id"])
        for row in db.tables["responses"]:
            if row["id"] == resp["id"]:
                row.update({
                    "grading_status": "completed",
                    "overall_band": 6.5,
                    "band_fc": 6.5,
                    "band_lr": 6.5,
                    "band_gra": 6.5,
                    "band_p": None,
                    "ai_feedback": _fb(6.5),
                })
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _fake_regrade_resp)
    return ai_calls


def _session_row(sid: str, *, hours_old: float = 25, status: str = "in_progress", mode: str = "practice",
                 part: int = 1, attempt_id: str | None = None, user_id: str = "u-1",
                 item_id: str | None = None, completed_at: str | None = None,
                 purged_at: str | None = None) -> dict:
    return {
        "id": sid,
        "user_id": user_id,
        "mode": mode,
        "part": part,
        "status": status,
        "started_at": _hours_ago(hours_old),
        "resume_expires_at": _hours_ago(hours_old - 24),
        "completed_at": completed_at,
        "content_purged_at": purged_at,
        "full_test_attempt_id": attempt_id,
        "class_assignment_item_id": item_id,
        "overall_band": None,
        "error_code": None,
        "error_message": None,
    }


def _complete_qa(sid: str, rid: str, qid: str, persisted_at: str, *, user_id: str = "u-1"):
    q = {"id": qid, "session_id": sid, "question_text": "Tell me about your town."}
    r = {
        "id": rid,
        "session_id": sid,
        "question_id": qid,
        "user_id": user_id,
        "transcript": "My town is quiet.",
        "grading_status": "completed",
        "overall_band": 6.5,
        "band_fc": 6.5,
        "band_lr": 6.5,
        "band_gra": 6.5,
        "band_p": None,
        "ai_feedback": _fb(6.5),
        "persisted_at": persisted_at,
    }
    return q, r


def test_25h_complete_all_three_paths(monkeypatch):
    for path in ("response", "session", "rebuild"):
        ts = _hours_ago(24.5)
        q, r = _complete_qa("s1", "r1", "q1", ts)
        db = _GuardedFakeDB(sessions=[_session_row("s1")], questions=[q], responses=[r])
        _setup(monkeypatch, db)
        if path == "response":
            out = asyncio.run(admin_sessions.admin_regrade_response("r1", "Bearer x"))
        elif path == "session":
            out = asyncio.run(admin_sessions.admin_regrade_session("s1", False, "Bearer x"))
        else:
            out = asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))
        assert out["ok"] is True
        sess = db.tables["sessions"][0]
        assert sess["status"] == "completed"
        assert sess["overall_band"] == 6.5
        assert sess["completed_at"] == ts
        assert sess["error_code"] is None
        assert len(db.session_updates) == 2
        assert db.session_updates[0][1]["status"] == "grading_failed"
        assert "completed_at" not in db.session_updates[0][1]
        assert db.session_updates[0][1]["error_message"] == admin_sessions._ABANDONED_RESCUE_MESSAGE
        assert db.session_updates[1][1]["status"] == "completed"


def test_step2_failure_leaves_grading_failed_and_retry_completes(monkeypatch):
    ts = _hours_ago(24.5)
    q, r = _complete_qa("s1", "r1", "q1", ts)
    db = _GuardedFakeDB(sessions=[_session_row("s1")], questions=[q], responses=[r])
    db.fail_step2 = True
    _setup(monkeypatch, db)

    with pytest.raises(RuntimeError, match="simulated step 2 failure"):
        asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))

    sess = db.tables["sessions"][0]
    assert sess["status"] == "grading_failed"
    assert sess["completed_at"] is None
    assert sess["error_message"] == admin_sessions._ABANDONED_RESCUE_MESSAGE

    db.fail_step2 = False
    out = asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))
    assert out["ok"] is True
    assert db.tables["sessions"][0]["status"] == "completed"
    assert db.tables["sessions"][0]["completed_at"] == ts
    assert db.tables["sessions"][0]["error_code"] is None
    # Retry runs only step 2 (total 2 writes across both attempts).
    assert len(db.session_updates) == 2


def test_25h_missing_question_uses_single_write(monkeypatch):
    ts = _hours_ago(24.5)
    q1, r1 = _complete_qa("s1", "r1", "q1", ts)
    q2 = {"id": "q2", "session_id": "s1", "question_text": "Missing answer question."}
    db = _GuardedFakeDB(sessions=[_session_row("s1")], questions=[q1, q2], responses=[r1])
    _setup(monkeypatch, db)

    out = asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))
    assert out["sessions"][0]["ok"] is False
    assert db.tables["sessions"][0]["status"] == "grading_failed"
    assert len(db.session_updates) == 1
    assert db.session_updates[0][1]["error_message"] != admin_sessions._ABANDONED_RESCUE_MESSAGE


def test_active_and_completed_sessions_use_single_write(monkeypatch):
    # Active 2h session
    ts_active = _hours_ago(1.5)
    q, r = _complete_qa("s-act", "r-act", "q-act", ts_active)
    db_act = _GuardedFakeDB(sessions=[_session_row("s-act", hours_old=2)], questions=[q], responses=[r])
    _setup(monkeypatch, db_act)
    asyncio.run(admin_sessions.admin_rebuild_summary("s-act", None, None, "Bearer x"))
    assert len(db_act.session_updates) == 1
    assert db_act.tables["sessions"][0]["status"] == "completed"

    # Already completed session
    ts_done = _hours_ago(24.5)
    q2, r2 = _complete_qa("s-done", "r-done", "q-done", ts_done)
    db_done = _GuardedFakeDB(
        sessions=[_session_row("s-done", status="completed", completed_at=ts_done)],
        questions=[q2],
        responses=[r2],
    )
    _setup(monkeypatch, db_done)
    asyncio.run(admin_sessions.admin_rebuild_summary("s-done", None, None, "Bearer x"))
    assert len(db_done.session_updates) == 1
    assert db_done.tables["sessions"][0]["status"] == "completed"


def test_purged_session_409_no_transition(monkeypatch):
    ts = _hours_ago(24.5)
    q, r = _complete_qa("s1", "r1", "q1", ts)
    db = _GuardedFakeDB(
        sessions=[_session_row("s1", purged_at=_hours_ago(1))],
        questions=[q],
        responses=[r],
    )
    _setup(monkeypatch, db)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))
    assert exc.value.status_code == 409
    assert db.session_updates == []


def test_concurrent_reopen_returns_409_no_overwrite(monkeypatch):
    ts = _hours_ago(24.5)
    q, r = _complete_qa("s1", "r1", "q1", ts)
    db = _GuardedFakeDB(sessions=[_session_row("s1")], questions=[q], responses=[r])
    _setup(monkeypatch, db)

    def _reopen(target_db, _payload):
        target_db.tables["sessions"][0]["resume_expires_at"] = _hours_from_now(12)

    db.before_session_update = _reopen
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_rebuild_summary("s1", None, None, "Bearer x"))
    assert exc.value.status_code == 409
    assert db.tables["sessions"][0]["status"] == "in_progress"
    assert db.session_updates == []

    # Concurrent learner submit between read and step 1: never downgraded or
    # overwritten with step 1's grading_failed; learner completed_at preserved.
    learner_ts = _hours_ago(0.1)
    q2, r2 = _complete_qa("s2", "r2", "q2", ts)
    db2 = _GuardedFakeDB(sessions=[_session_row("s2")], questions=[q2], responses=[r2])
    _setup(monkeypatch, db2)

    def _submit(target_db, _payload):
        target_db.tables["sessions"][0]["status"] = "completed"
        target_db.tables["sessions"][0]["completed_at"] = learner_ts

    db2.before_session_update = _submit
    out = asyncio.run(admin_sessions.admin_rebuild_summary("s2", None, None, "Bearer x"))
    assert out["ok"] is True
    assert db2.tables["sessions"][0]["status"] == "completed"
    assert db2.tables["sessions"][0]["completed_at"] == learner_ts
    assert all(u[1]["status"] != "grading_failed" for u in db2.session_updates)


def test_full_test_25h_rebuild_all_three_parts_get_completed_at(monkeypatch):
    t1, t2, t3 = _hours_ago(24.8), _hours_ago(24.6), _hours_ago(24.4)
    sessions = [
        _session_row("p1", mode="test_full", part=1, attempt_id="att-1"),
        _session_row("p2", mode="test_full", part=2, attempt_id="att-1"),
        _session_row("p3", mode="test_full", part=3, attempt_id="att-1"),
    ]
    q1, r1 = _complete_qa("p1", "r1", "q1", t1)
    q2, r2 = _complete_qa("p2", "r2", "q2", t2)
    q3, r3 = _complete_qa("p3", "r3", "q3", t3)
    db = _GuardedFakeDB(sessions=sessions, questions=[q1, q2, q3], responses=[r1, r2, r3])
    _setup(monkeypatch, db)

    out = asyncio.run(admin_sessions.admin_rebuild_summary("p1", "p2", "p3", "Bearer x"))
    assert all(row["ok"] for row in out["sessions"])
    for row in db.tables["sessions"]:
        assert row["status"] == "completed"
        assert row["overall_band"] == 6.5
        assert row["completed_at"] == t3
    # All 3 step-1 updates occurred BEFORE any step-2 completed update.
    statuses = [u[1]["status"] for u in db.session_updates]
    assert statuses == [
        "grading_failed", "grading_failed", "grading_failed",
        "completed", "completed", "completed",
    ]


def test_full_test_25h_one_part_missing_question_not_transitioned(monkeypatch):
    t1, t2, t3 = _hours_ago(24.8), _hours_ago(24.6), _hours_ago(24.4)
    sessions = [
        _session_row("p1", mode="test_full", part=1, attempt_id="att-1"),
        _session_row("p2", mode="test_full", part=2, attempt_id="att-1"),
        _session_row("p3", mode="test_full", part=3, attempt_id="att-1"),
    ]
    q1, r1 = _complete_qa("p1", "r1", "q1", t1)
    q2, r2 = _complete_qa("p2", "r2", "q2", t2)
    q3, r3 = _complete_qa("p3", "r3", "q3", t3)
    q3_missing = {"id": "q3-miss", "session_id": "p3", "question_text": "Unanswered"}
    db = _GuardedFakeDB(sessions=sessions, questions=[q1, q2, q3, q3_missing], responses=[r1, r2, r3])
    _setup(monkeypatch, db)

    out = asyncio.run(admin_sessions.admin_rebuild_summary("p1", "p2", "p3", "Bearer x"))
    assert [row["ok"] for row in out["sessions"]] == [True, True, False]
    p3_updates = [u[1] for u in db.session_updates if u[0] == "p3"]
    assert len(p3_updates) == 1
    assert p3_updates[0]["status"] == "grading_failed"
    assert p3_updates[0]["error_message"] != admin_sessions._ABANDONED_RESCUE_MESSAGE
    # One click is enough: the two finished parts get the time of the last answer.
    by_id = {row["id"]: row for row in db.tables["sessions"]}
    assert (by_id["p1"]["completed_at"], by_id["p2"]["completed_at"]) == (t3, t3)
    assert by_id["p3"]["completed_at"] is None


def _run_repair(path: str):
    if path == "response":
        return asyncio.run(admin_sessions.admin_regrade_response("r-old", "Bearer x"))
    if path == "session":
        return asyncio.run(admin_sessions.admin_regrade_session("old", True, "Bearer x"))
    return asyncio.run(admin_sessions.admin_rebuild_summary("old", None, None, "Bearer x"))


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
@pytest.mark.parametrize("completed", [False, True])
def test_retry_after_step2_failure_respects_a_retake_started_in_between(monkeypatch, path, completed):
    ts = _hours_ago(24.5)
    q_old, r_old = _complete_qa("old", "r-old", "q-old", ts)
    db = _GuardedFakeDB(
        sessions=[_session_row("old", hours_old=26, item_id="item-1")], questions=[q_old], responses=[r_old],
    )
    ai_calls = _setup(monkeypatch, db)
    handins: list[str] = []
    monkeypatch.setattr(admin_sessions, "_record_repaired_class_handin",
                        lambda sess, *_a: handins.append(sess["id"]) or True)
    db.fail_step2 = True
    with pytest.raises(RuntimeError):
        _run_repair("rebuild")
    db.fail_step2 = False
    if completed:  # a session the learner handed in keeps today's rule: always repairable
        db.tables["sessions"][0]["completed_at"] = ts

    q_new, r_new = _complete_qa("new", "r-new", "q-new", _hours_ago(0.2))
    db.tables["sessions"].append(_session_row("new", hours_old=0.5, item_id="item-1"))
    db.tables["questions"].append(q_new)
    db.tables["responses"].append(r_new)
    writes = len(db.session_updates)

    if completed:
        _run_repair(path)
        assert db.tables["sessions"][0]["status"] == "completed"
        assert handins == ["old"]
        return
    with pytest.raises(HTTPException) as exc:
        _run_repair(path)
    assert (exc.value.status_code, exc.value.detail) == (409, admin_sessions._CLASS_RETAKE_ACTIVE_DETAIL)
    assert (ai_calls, handins, len(db.session_updates)) == ([], [], writes)
    assert db.tables["sessions"][0]["status"] == "grading_failed"


def test_retake_answered_while_the_retry_is_grading_is_seen_before_the_final_write(monkeypatch):
    ts = _hours_ago(24.5)
    q_old, r_old = _complete_qa("old", "r-old", "q-old", ts)
    old = _session_row("old", hours_old=26, item_id="item-1", status="grading_failed")
    db = _GuardedFakeDB(sessions=[old], questions=[q_old], responses=[r_old])
    _setup(monkeypatch, db)
    grade = admin_sessions._run_regrade_response

    async def _grade_then_retake(*args):
        out = await grade(*args)
        q_new, r_new = _complete_qa("new", "r-new", "q-new", _hours_ago(0.1))
        db.tables["sessions"].append(_session_row("new", hours_old=0.5, item_id="item-1"))
        db.tables["questions"].append(q_new)
        db.tables["responses"].append(r_new)
        return out

    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _grade_then_retake)
    with pytest.raises(HTTPException) as exc:
        _run_repair("response")
    assert exc.value.status_code == 409
    assert db.session_updates == []
    assert db.tables["sessions"][0]["status"] == "grading_failed"


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
def test_retake_answered_between_step1_and_step2_stops_the_final_write(monkeypatch, path):
    q_old, r_old = _complete_qa("old", "r-old", "q-old", _hours_ago(24.5))
    db = _GuardedFakeDB(
        sessions=[_session_row("old", hours_old=26, item_id="item-1")], questions=[q_old], responses=[r_old],
    )
    _setup(monkeypatch, db)
    handins: list[str] = []
    monkeypatch.setattr(admin_sessions, "_record_repaired_class_handin",
                        lambda sess, *_a: handins.append(sess["id"]) or True)
    step1 = admin_sessions._transition_abandoned_to_grading_failed

    def _step1_then_retake(*args, **kwargs):
        out = step1(*args, **kwargs)
        q_new, r_new = _complete_qa("new", "r-new", "q-new", _hours_ago(0.1))
        db.tables["sessions"].append(_session_row("new", hours_old=0.5, item_id="item-1"))
        db.tables["questions"].append(q_new)
        db.tables["responses"].append(r_new)
        return out

    monkeypatch.setattr(admin_sessions, "_transition_abandoned_to_grading_failed", _step1_then_retake)
    with pytest.raises(HTTPException) as exc:
        _run_repair(path)
    assert (exc.value.status_code, exc.value.detail) == (409, admin_sessions._CLASS_RETAKE_ACTIVE_DETAIL)
    assert handins == []
    old = db.tables["sessions"][0]
    assert (old["status"], old["completed_at"]) == ("grading_failed", None)
    assert [u[1]["status"] for u in db.session_updates] == ["grading_failed"]


def test_class_retake_guards_all_three_paths(monkeypatch):
    ts = _hours_ago(24.5)
    # 1) No retake -> succeeds and calls class hand-in with last response timestamp
    q, r = _complete_qa("old", "r-old", "q-old", ts)
    db_ok = _GuardedFakeDB(sessions=[_session_row("old", item_id="item-1")], questions=[q], responses=[r])
    _setup(monkeypatch, db_ok)
    handin_calls: list[tuple] = []
    monkeypatch.setattr(
        admin_sessions,
        "_record_repaired_class_handin",
        lambda sess, band, cat: handin_calls.append((sess["id"], band, cat)) or True,
    )
    out = asyncio.run(admin_sessions.admin_rebuild_summary("old", None, None, "Bearer x"))
    assert out["ok"] is True
    assert handin_calls == [("old", 6.5, ts)]

    # 2) Active retake WITH answer -> 409 before AI and before any write (all 3 paths)
    for path in ("response", "session", "rebuild"):
        q_old, r_old = _complete_qa("old", "r-old", "q-old", ts)
        q_new, r_new = _complete_qa("new", "r-new", "q-new", _hours_ago(0.2))
        db_blk = _GuardedFakeDB(
            sessions=[
                _session_row("old", hours_old=26, item_id="item-1"),
                _session_row("new", hours_old=0.5, item_id="item-1"),
            ],
            questions=[q_old, q_new],
            responses=[r_old, r_new],
        )
        ai_calls = _setup(monkeypatch, db_blk)
        with pytest.raises(HTTPException) as exc:
            if path == "response":
                asyncio.run(admin_sessions.admin_regrade_response("r-old", "Bearer x"))
            elif path == "session":
                asyncio.run(admin_sessions.admin_regrade_session("old", True, "Bearer x"))
            else:
                asyncio.run(admin_sessions.admin_rebuild_summary("old", None, None, "Bearer x"))
        assert exc.value.status_code == 409
        assert exc.value.detail == admin_sessions._CLASS_RETAKE_ACTIVE_DETAIL
        assert ai_calls == []
        assert db_blk.session_updates == []

    # 3) Active EMPTY retake (0 responses) -> allowed!
    q_old, r_old = _complete_qa("old", "r-old", "q-old", ts)
    db_empty = _GuardedFakeDB(
        sessions=[
            _session_row("old", hours_old=26, item_id="item-1"),
            _session_row("new", hours_old=0.5, item_id="item-1"),
        ],
        questions=[q_old],
        responses=[r_old],
    )
    _setup(monkeypatch, db_empty)
    out = asyncio.run(admin_sessions.admin_rebuild_summary("old", None, None, "Bearer x"))
    assert out["ok"] is True
    assert db_empty.tables["sessions"][0]["status"] == "completed"

    # 4) Retake lookup failure -> 503 before AI and before any write
    q_old, r_old = _complete_qa("old", "r-old", "q-old", ts)
    db_err = _GuardedFakeDB(
        sessions=[_session_row("old", hours_old=26, item_id="item-1")],
        questions=[q_old],
        responses=[r_old],
    )
    ai_calls = _setup(monkeypatch, db_err)
    original_table = db_err.table

    call_count = {"sessions": 0}
    def _flaky_table(name: str):
        if name == "sessions":
            call_count["sessions"] += 1
            if call_count["sessions"] >= 2:
                q_fail = original_table(name)
                def _boom():
                    raise RuntimeError("db timeout")
                q_fail.execute = _boom
                return q_fail
        return original_table(name)

    db_err.table = _flaky_table
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_regrade_session("old", True, "Bearer x"))
    assert exc.value.status_code == 503
    assert ai_calls == []
    assert db_err.session_updates == []
