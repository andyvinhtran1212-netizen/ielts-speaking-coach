"""Mục 1300 (SPEAKING-REPAIR-ABANDONED-500-1 · D-1709) — disposable local Postgres tests.

Installs the VERBATIM ``fn_guard_active_player_terminal_mutation`` function and
``trg_guard_session_terminal_mutation`` trigger from ``backend/migrations/224_active_player_resume_ttl.sql``
in an isolated UUID schema, then runs all 12 cases required by ``1300.md`` against
real PostgreSQL ``UPDATE ... WHERE ... RETURNING`` semantics.

Set ``TEST_PG_URL`` to a local PostgreSQL cluster and ``REQUIRE_PG=1`` to forbid skips.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

import routers.admin.sessions as admin_sessions
import routers.sessions as sessions_router
import test_migration_240_core_attempt_evidence as evidence
import test_migration_326_student_archive as students
from test_migration_240_core_attempt_evidence import psql

MIG_224 = (Path(__file__).resolve().parents[1] / "migrations/224_active_player_resume_ttl.sql").read_text()


def _sql_lit(val) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "TRUE" if val else "FALSE"
    if isinstance(val, (int, float)):
        return str(val)
    text = str(val).replace("'", "''")
    return f"'{text}'"


def _build_schema(schema: str) -> None:
    guard_fn = students._function(MIG_224, "fn_guard_active_player_terminal_mutation")
    guard_fn = re.sub(r"SET search_path\s*=\s*[^;\n]+", f"SET search_path = {schema}, pg_temp", guard_fn)
    guard_fn = guard_fn.replace("public.", f"{schema}.")
    psql(f"""
        CREATE SCHEMA {schema};
        SET search_path = {schema}, pg_temp;
        CREATE TABLE class_assignments (
            id uuid PRIMARY KEY, cohort_id uuid, skill text, title text,
            due_at timestamptz, status text DEFAULT 'published', content_config jsonb DEFAULT '{{}}'::jsonb
        );
        CREATE TABLE class_assignment_items (
            id uuid PRIMARY KEY, assignment_id uuid REFERENCES class_assignments(id),
            student_id uuid, submitted_at timestamptz, artifact_kind text, artifact_id uuid,
            score numeric, status text DEFAULT 'assigned', state text DEFAULT 'pending'
        );
        CREATE TABLE sessions (
            id uuid PRIMARY KEY,
            user_id uuid,
            mode text,
            part integer,
            topic text,
            status text,
            started_at timestamptz,
            resume_expires_at timestamptz,
            completed_at timestamptz,
            content_purged_at timestamptz,
            class_assignment_item_id uuid,
            full_test_attempt_id uuid,
            renderer_affinity text,
            overall_band numeric,
            band_fc numeric,
            band_lr numeric,
            band_gra numeric,
            band_p numeric,
            error_code text,
            error_message text,
            failed_step text,
            last_error_at timestamptz,
            last_regraded_at timestamptz,
            last_regraded_by text,
            regrade_count integer DEFAULT 0
        );
        CREATE TABLE questions (
            id uuid PRIMARY KEY,
            session_id uuid REFERENCES sessions(id),
            question_text text,
            question_type text,
            order_num integer
        );
        CREATE TABLE responses (
            id uuid PRIMARY KEY,
            session_id uuid REFERENCES sessions(id),
            question_id uuid REFERENCES questions(id),
            user_id uuid,
            transcript text,
            audio_storage_path text,
            audio_url text,
            grading_status text,
            overall_band numeric,
            band_fc numeric,
            band_lr numeric,
            band_gra numeric,
            band_p numeric,
            final_band_p numeric,
            feedback text,
            ai_feedback text,
            persisted_at timestamptz,
            last_regraded_at timestamptz,
            last_regraded_by text,
            regrade_count integer DEFAULT 0
        );
        {guard_fn}
        CREATE TRIGGER trg_guard_session_terminal_mutation
            BEFORE UPDATE OF status ON {schema}.sessions
            FOR EACH ROW EXECUTE FUNCTION {schema}.fn_guard_active_player_terminal_mutation();
    """)


class _PgQuery:
    def __init__(self, db: "_PgDB", table: str):
        self._db = db
        self._table = table
        self._action = "select"
        self._select = "*"
        self._payload: dict | None = None
        self._wheres: list[str] = []
        self._orders: list[str] = []
        self._limit: int | None = None

    def select(self, cols: str = "*"):
        self._select = cols
        return self

    def update(self, payload: dict):
        self._action = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._wheres.append(f"{col} = {_sql_lit(val)}")
        return self

    def neq(self, col: str, val):
        self._wheres.append(f"{col} <> {_sql_lit(val)}")
        return self

    def in_(self, col: str, vals):
        items = list(vals)
        if not items:
            self._wheres.append("FALSE")
        else:
            self._wheres.append(f"{col} IN ({', '.join(_sql_lit(v) for v in items)})")
        return self

    def is_(self, col: str, val):
        if val == "null":
            self._wheres.append(f"{col} IS NULL")
        else:
            self._wheres.append(f"{col} IS {_sql_lit(val)}")
        return self

    def lte(self, col: str, val):
        self._wheres.append(f"{col} <= {_sql_lit(val)}")
        return self

    def gte(self, col: str, val):
        self._wheres.append(f"{col} >= {_sql_lit(val)}")
        return self

    def gt(self, col: str, val):
        self._wheres.append(f"{col} > {_sql_lit(val)}")
        return self

    def lt(self, col: str, val):
        self._wheres.append(f"{col} < {_sql_lit(val)}")
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append(f"{col} {'DESC' if desc else 'ASC'}")
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def execute(self):
        if self._action == "select" and self._db.fail_next_select.get(self._table):
            self._db.fail_next_select[self._table] = False
            raise RuntimeError(f"simulated read failure on {self._table}")
        qualified = f"{self._db.schema}.{self._table}"
        where_sql = (" WHERE " + " AND ".join(self._wheres)) if self._wheres else ""
        if self._action == "select":
            if self._table == "class_assignments" and "class_assignment_items!inner" in self._select:
                item_cond = next((w.split(" = ", 1)[1] for w in self._wheres if w.startswith("class_assignment_items.id = ")), None)
                if item_cond:
                    sql = (
                        f"SELECT COALESCE(json_agg(t), '[]'::json) FROM ("
                        f"SELECT a.* FROM {qualified} a "
                        f"JOIN {self._db.schema}.class_assignment_items i ON i.assignment_id = a.id "
                        f"WHERE i.id = {item_cond} LIMIT {self._limit or 1}) t;"
                    )
                    raw = psql(sql)
                    return SimpleNamespace(data=json.loads(raw or "[]"))
            order_sql = (" ORDER BY " + ", ".join(self._orders)) if self._orders else ""
            limit_sql = f" LIMIT {self._limit}" if self._limit is not None else ""
            sql = f"SELECT COALESCE(json_agg(t), '[]'::json) FROM (SELECT {self._select} FROM {qualified}{where_sql}{order_sql}{limit_sql}) t;"
            raw = psql(sql)
            return SimpleNamespace(data=json.loads(raw or "[]"))
        # update
        if self._table == "sessions" and self._db.before_session_update is not None:
            hook = self._db.before_session_update
            self._db.before_session_update = None
            hook(self._db)
        if self._table == "sessions" and self._db.fail_step2 and (self._payload or {}).get("status") == "completed":
            raise RuntimeError("simulated step 2 failure")
        if self._table == "sessions":
            self._db.session_updates.append(dict(self._payload or {}))
        sets = ", ".join(f"{k} = {_sql_lit(v)}" for k, v in (self._payload or {}).items())
        sql = f"WITH updated AS (UPDATE {qualified} SET {sets}{where_sql} RETURNING *) SELECT COALESCE(json_agg(updated), '[]'::json) FROM updated;"
        raw = psql(sql)
        return SimpleNamespace(data=json.loads(raw or "[]"))


class _PgDB:
    def __init__(self, schema: str):
        self.schema = schema
        self.session_updates: list[dict] = []
        self.before_session_update = None
        self.fail_step2 = False
        self.fail_next_select: dict[str, bool] = {}

    def table(self, name: str) -> _PgQuery:
        return _PgQuery(self, name)


def _ensure_local_pg() -> None:
    try:
        available = bool(shutil.which("psql") and evidence.DB and psql("SELECT 1") == "1")
    except Exception:
        available = False
    if not available:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for Mục 1300 verification")
        pytest.skip("Local PostgreSQL unavailable")


@pytest.fixture()
def pg_env(monkeypatch):
    _ensure_local_pg()
    schema = f"mig1300_{uuid4().hex[:12]}"
    _build_schema(schema)
    db = _PgDB(schema)
    monkeypatch.setattr(admin_sessions, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(admin_sessions, "require_admin", AsyncMock(return_value={"id": str(uuid4()), "email": "adm@test"}))
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda *_a, **_k: None)
    monkeypatch.setattr(admin_sessions, "note_operation_failure", lambda *_a, **_k: None)
    monkeypatch.setattr(admin_sessions, "bind_owned_attempt", lambda *_a, **_k: None)
    ai_calls: list[str] = []

    async def _fake_ai(resp, _sess, _qtext, _email):
        ai_calls.append(resp["id"])
        fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": None})
        psql(f"UPDATE {schema}.responses SET grading_status='completed', overall_band=6.0, band_fc=6.0, band_lr=6.0, band_gra=6.0, ai_feedback={_sql_lit(fb)} WHERE id={_sql_lit(resp['id'])};")
        return {"overall_band": 6.0, "re_transcribed": False}

    monkeypatch.setattr(admin_sessions, "_run_regrade_response", _fake_ai)
    try:
        yield SimpleNamespace(schema=schema, db=db, ai_calls=ai_calls)
    finally:
        psql(f"DROP SCHEMA IF EXISTS {schema} CASCADE;")


def _iso_ago(hours: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()


def _seed_session(schema: str, *, hours_old: float = 25, status: str = "in_progress", mode: str = "practice",
                  part: int = 1, user_id: str | None = None, attempt_id: str | None = None,
                  item_id: str | None = None, answers: int = 1, questions: int = 1,
                  completed_at: str | None = None, purged_at: str | None = None) -> tuple[str, list[str]]:
    sid = str(uuid4())
    uid = user_id or str(uuid4())
    psql(f"""
        INSERT INTO {schema}.sessions (id, user_id, mode, part, topic, status, started_at, resume_expires_at,
            completed_at, content_purged_at, class_assignment_item_id, full_test_attempt_id)
        VALUES ({_sql_lit(sid)}, {_sql_lit(uid)}, {_sql_lit(mode)}, {part}, 'x', {_sql_lit(status)},
            {_sql_lit(_iso_ago(hours_old))}, {_sql_lit(_iso_ago(hours_old - 24))},
            {_sql_lit(completed_at)}, {_sql_lit(purged_at)}, {_sql_lit(item_id)}, {_sql_lit(attempt_id)});
    """)
    fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": None})
    rids: list[str] = []
    for idx in range(questions):
        qid = str(uuid4())
        psql(f"INSERT INTO {schema}.questions (id, session_id, question_text, order_num) VALUES ({_sql_lit(qid)}, {_sql_lit(sid)}, 'q', {idx + 1});")
        if idx < answers:
            rid = str(uuid4())
            rids.append(rid)
            psql(f"""
                INSERT INTO {schema}.responses (id, session_id, question_id, user_id, transcript, grading_status,
                    overall_band, band_fc, band_lr, band_gra, ai_feedback, persisted_at)
                VALUES ({_sql_lit(rid)}, {_sql_lit(sid)}, {_sql_lit(qid)}, {_sql_lit(uid)}, 't', 'completed',
                    6.0, 6.0, 6.0, 6.0, {_sql_lit(fb)}, {_sql_lit(_iso_ago(hours_old - 0.5))});
            """)
    return sid, rids


def _get_session(schema: str, sid: str) -> dict:
    return json.loads(psql(f"SELECT row_to_json(s) FROM {schema}.sessions s WHERE id={_sql_lit(sid)};"))


def test_pg_01_25h_complete_all_three_paths(pg_env):
    for path in ("response", "session", "rebuild"):
        pg_env.db.session_updates.clear()
        sid, rids = _seed_session(pg_env.schema, hours_old=25)
        if path == "response":
            out = asyncio.run(admin_sessions.admin_regrade_response(rids[0], "Bearer x"))
        elif path == "session":
            out = asyncio.run(admin_sessions.admin_regrade_session(sid, False, "Bearer x"))
        else:
            out = asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
        assert out["ok"] is True
        row = _get_session(pg_env.schema, sid)
        assert row["status"] == "completed"
        assert float(row["overall_band"]) == 6.0
        assert row["completed_at"] is not None
        assert row["error_code"] is None
        assert len(pg_env.db.session_updates) == 2


def test_pg_02_step2_failure_leaves_grading_failed_then_retry_succeeds(pg_env):
    sid, _ = _seed_session(pg_env.schema, hours_old=25)
    pg_env.db.fail_step2 = True
    with pytest.raises(RuntimeError, match="simulated step 2 failure"):
        asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    mid = _get_session(pg_env.schema, sid)
    assert mid["status"] == "grading_failed"
    assert mid["completed_at"] is None
    assert mid["error_message"] == admin_sessions._ABANDONED_RESCUE_MESSAGE
    pg_env.db.fail_step2 = False
    out = asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert out["ok"] is True
    done = _get_session(pg_env.schema, sid)
    assert done["status"] == "completed"
    assert done["completed_at"] is not None
    assert done["error_code"] is None


def test_pg_03_25h_missing_question_single_write_grading_failed(pg_env):
    sid, _ = _seed_session(pg_env.schema, hours_old=25, answers=1, questions=2)
    out = asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert out["sessions"][0]["ok"] is False
    assert _get_session(pg_env.schema, sid)["status"] == "grading_failed"
    assert len(pg_env.db.session_updates) == 1


def test_pg_04_active_and_already_completed_single_write(pg_env):
    s_act, _ = _seed_session(pg_env.schema, hours_old=2)
    asyncio.run(admin_sessions.admin_rebuild_summary(s_act, None, None, "Bearer x"))
    assert _get_session(pg_env.schema, s_act)["status"] == "completed"
    assert len(pg_env.db.session_updates) == 1

    pg_env.db.session_updates.clear()
    s_done, _ = _seed_session(pg_env.schema, hours_old=25, status="completed", completed_at=_iso_ago(24.5))
    asyncio.run(admin_sessions.admin_rebuild_summary(s_done, None, None, "Bearer x"))
    assert _get_session(pg_env.schema, s_done)["status"] == "completed"
    assert len(pg_env.db.session_updates) == 1


def test_pg_05_purged_session_no_transition(pg_env):
    sid, _ = _seed_session(pg_env.schema, hours_old=25, purged_at=_iso_ago(1))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert exc.value.status_code == 409
    assert _get_session(pg_env.schema, sid)["status"] == "in_progress"
    assert pg_env.db.session_updates == []


def test_pg_06_concurrent_reopen_or_submit_returns_409_no_overwrite(pg_env):
    sid, _ = _seed_session(pg_env.schema, hours_old=25)
    future = (datetime.now(timezone.utc) + timedelta(hours=12)).isoformat()
    pg_env.db.before_session_update = lambda _db: psql(
        f"UPDATE {pg_env.schema}.sessions SET resume_expires_at={_sql_lit(future)} WHERE id={_sql_lit(sid)};"
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert exc.value.status_code == 409
    assert _get_session(pg_env.schema, sid)["status"] == "in_progress"


def test_pg_06b_content_purged_just_before_step_one_is_not_transitioned(pg_env):
    sid, _ = _seed_session(pg_env.schema, hours_old=25)
    pg_env.db.before_session_update = lambda _db: psql(
        f"UPDATE {pg_env.schema}.sessions SET content_purged_at=now() WHERE id={_sql_lit(sid)};"
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert exc.value.status_code == 409
    assert exc.value.detail == admin_sessions._CONTENT_PURGED_DETAIL
    assert _get_session(pg_env.schema, sid)["status"] == "in_progress"


def test_pg_07_full_test_25h_rebuild_all_three_parts_get_band_and_completed_at(pg_env):
    uid, att = str(uuid4()), str(uuid4())
    parts = [
        _seed_session(pg_env.schema, hours_old=25, mode="test_full", part=p, user_id=uid, attempt_id=att)[0]
        for p in (1, 2, 3)
    ]
    out = asyncio.run(admin_sessions.admin_rebuild_summary(*parts, "Bearer x"))
    assert all(row["ok"] for row in out["sessions"])
    for sid in parts:
        row = _get_session(pg_env.schema, sid)
        assert row["status"] == "completed"
        assert float(row["overall_band"]) == 6.0
        assert row["completed_at"] is not None


def test_pg_08_full_test_25h_one_part_missing_question_not_transitioned(pg_env):
    uid, att = str(uuid4()), str(uuid4())
    p1 = _seed_session(pg_env.schema, hours_old=25, mode="test_full", part=1, user_id=uid, attempt_id=att)[0]
    p2 = _seed_session(pg_env.schema, hours_old=25, mode="test_full", part=2, user_id=uid, attempt_id=att)[0]
    p3 = _seed_session(pg_env.schema, hours_old=25, mode="test_full", part=3, user_id=uid, attempt_id=att, answers=1, questions=2)[0]
    out = asyncio.run(admin_sessions.admin_rebuild_summary(p1, p2, p3, "Bearer x"))
    assert [row["ok"] for row in out["sessions"]] == [True, True, False]
    assert _get_session(pg_env.schema, p3)["error_message"] != admin_sessions._ABANDONED_RESCUE_MESSAGE
    assert _get_session(pg_env.schema, p1)["completed_at"] is not None
    assert _get_session(pg_env.schema, p2)["completed_at"] is not None


def _seed_class_item(schema: str, uid: str) -> str:
    asg, item = str(uuid4()), str(uuid4())
    psql(f"INSERT INTO {schema}.class_assignments (id, cohort_id, skill, title, status) VALUES ({_sql_lit(asg)}, {_sql_lit(str(uuid4()))}, 'speaking', 'x', 'published');")
    psql(f"INSERT INTO {schema}.class_assignment_items (id, assignment_id, student_id) VALUES ({_sql_lit(item)}, {_sql_lit(asg)}, {_sql_lit(uid)});")
    return item


def test_pg_09_class_25h_no_retake_records_handin_at_last_response(pg_env):
    uid = str(uuid4())
    item = _seed_class_item(pg_env.schema, uid)
    sid, _ = _seed_session(pg_env.schema, hours_old=26, user_id=uid, item_id=item)
    last_persisted = psql(f"SELECT max(persisted_at) FROM {pg_env.schema}.responses WHERE session_id={_sql_lit(sid)};")
    out = asyncio.run(admin_sessions.admin_rebuild_summary(sid, None, None, "Bearer x"))
    assert out["ok"] is True
    row = _get_session(pg_env.schema, sid)
    assert row["status"] == "completed"
    assert row["completed_at"] is not None
    item_row = json.loads(psql(f"SELECT row_to_json(i) FROM {pg_env.schema}.class_assignment_items i WHERE id={_sql_lit(item)};"))
    assert item_row["artifact_id"] == sid
    assert item_row["artifact_kind"] == "session"
    assert float(item_row["score"]) == 6.0
    assert item_row["submitted_at"] is not None
    assert psql(f"SELECT ({_sql_lit(item_row['submitted_at'])}::timestamptz = {_sql_lit(last_persisted)}::timestamptz);") == "t"


def test_pg_10_class_25h_active_retake_with_answer_returns_409_no_ai_no_write(pg_env):
    uid = str(uuid4())
    item = _seed_class_item(pg_env.schema, uid)
    s_old, r_old = _seed_session(pg_env.schema, hours_old=26, user_id=uid, item_id=item, answers=1)
    s_new, _ = _seed_session(pg_env.schema, hours_old=0.5, user_id=uid, item_id=item, answers=1)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_regrade_response(r_old[0], "Bearer x"))
    assert exc.value.status_code == 409
    assert exc.value.detail == admin_sessions._CLASS_RETAKE_ACTIVE_DETAIL
    assert pg_env.ai_calls == []
    assert _get_session(pg_env.schema, s_old)["status"] == "in_progress"
    assert _get_session(pg_env.schema, s_new)["status"] == "in_progress"
    item_row = json.loads(psql(f"SELECT row_to_json(i) FROM {pg_env.schema}.class_assignment_items i WHERE id={_sql_lit(item)};"))
    assert item_row["submitted_at"] is None
    assert item_row["artifact_id"] is None


def test_pg_11_class_25h_active_empty_retake_allows_rescue(pg_env):
    uid = str(uuid4())
    item = _seed_class_item(pg_env.schema, uid)
    s_old, _ = _seed_session(pg_env.schema, hours_old=26, user_id=uid, item_id=item, answers=1)
    _seed_session(pg_env.schema, hours_old=0.5, user_id=uid, item_id=item, answers=0, questions=1)
    out = asyncio.run(admin_sessions.admin_rebuild_summary(s_old, None, None, "Bearer x"))
    assert out["ok"] is True
    assert _get_session(pg_env.schema, s_old)["status"] == "completed"


def test_pg_12_class_25h_retake_lookup_failure_returns_503_no_ai_no_write(pg_env):
    uid = str(uuid4())
    item = _seed_class_item(pg_env.schema, uid)
    s_old, _ = _seed_session(pg_env.schema, hours_old=26, user_id=uid, item_id=item, answers=1)
    # Fail the second sessions SELECT (inside _assert_class_retake_not_active).
    orig_table = pg_env.db.table
    seen = {"sessions": 0}
    def _wrap(name: str):
        q = orig_table(name)
        if name == "sessions":
            seen["sessions"] += 1
            if seen["sessions"] == 2:
                pg_env.db.fail_next_select["sessions"] = True
        return q
    pg_env.db.table = _wrap
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions.admin_regrade_session(s_old, True, "Bearer x"))
    assert exc.value.status_code == 503
    assert pg_env.ai_calls == []
    assert _get_session(pg_env.schema, s_old)["status"] == "in_progress"
