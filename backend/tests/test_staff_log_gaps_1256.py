"""Tests for Mục 1256 · D-1651 — STAFF-LOG-GAPS-1.

Drives all 11 traced staff actions through FastAPI TestClient API routes with
an in-memory fake DB (zero real Postgres, zero AI, zero network):
  1. POST /admin/users/{id}/learner-v2-flag
  2. POST /admin/users/{id}/vocab-flag
  3. PATCH /admin/listening/exercises/{id}/questions/{q_num}
  4. DELETE /admin/listening/tests/{id} (archive)
  5. DELETE /admin/listening/tests/{id}/hard (hard-delete + attempt_count)
  6. DELETE /admin/reading/content/tests/{id}
  7. DELETE /admin/reading/content/passages/{slug}
  8. DELETE /admin/quiz/banks/{id}
  9. DELETE /admin/topics/{id} & POST /admin/topics/bulk-delete (shared action, cap 200)
 10. POST /admin/vocabulary/bulk-delete (cap 200)
 11. DELETE /admin/cohorts/{cohort_id}/lessons/{lesson_id}
"""

from __future__ import annotations

import copy
import json
import threading
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_class_lessons
from routers import admin_flags
from routers import admin_quiz
from routers import admin_reading
from routers import admin_vocab
from routers.admin import topics as admin_topics
from routers.admin import vocab as admin_vocab_flags
from routers.listening import admin_audit as listening_audit
from routers.listening import admin_import as listening_import
from services import staff_action_trace as sat

ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
USER_ID = "11111111-1111-4111-8111-111111111111"
QUIZ_BANK_ID = "22222222-2222-4222-8222-222222222222"
COHORT_ID = "33333333-3333-4333-8333-333333333333"
LESSON_ID = "44444444-4444-4444-8444-444444444444"
HEADERS = {"Authorization": "Bearer fake-admin"}

SECRET_NAME = "TRAN THI BI MAT 1256"
SECRET_EMAIL = "bimat1256@example.invalid"
SECRET_OLD_ANSWER = "OLD_ANSWER_TOP_SECRET_1256"
SECRET_NEW_ANSWER = "NEW_ANSWER_TOP_SECRET_1256"
SECRET_ALT = "ALT_ANSWER_TOP_SECRET_1256"
SECRET_SOLUTION = "SOLUTION_EXPLANATION_SECRET_1256"
SECRET_TITLE = "TITLE_SHOULD_NOT_LEAK_1256"


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list = []
        self._count_mode: str | None = None
        self._single = False
        self._limit: int | None = None

    def select(self, *_a, count: str | None = None, **_k):
        self._op = "select"
        self._count_mode = count
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = copy.deepcopy(payload)
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self._filters.append(lambda r, c=col, s=allowed: str(r.get(c)) in s)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def single(self):
        self._single = True
        return self

    def execute(self):
        if self._table == "governance_audit" and self._op == "insert":
            self._db.audit_attempts += 1
            if self._db.audit_gate is not None:
                self._db.audit_gate.wait(timeout=5.0)
            if self._db.audit_exc is not None:
                raise self._db.audit_exc
        if self._table in self._db.fail_selects and self._op == "select":
            raise RuntimeError(f"{self._table} select failed")
        if self._table in self._db.fail_select_once and self._op == "select":
            self._db.fail_select_once.discard(self._table)
            raise RuntimeError(f"{self._table} pre-read failed")
        if self._table in self._db.fail_deletes and self._op == "delete":
            exc = self._db.fail_deletes[self._table]
            raise exc if isinstance(exc, Exception) else RuntimeError(str(exc))

        rows = self._db.tables.setdefault(self._table, [])
        matched = [r for r in rows if all(f(r) for f in self._filters)]

        if self._op == "select":
            out = copy.deepcopy(matched)
            total = len(out)
            if self._limit is not None:
                out = out[: self._limit]
            if self._single:
                if len(out) != 1:
                    raise RuntimeError("expected single row")
                return SimpleNamespace(data=out[0], count=total if self._count_mode else None)
            return SimpleNamespace(data=out, count=total if self._count_mode else None)

        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(copy.deepcopy(items))
            return SimpleNamespace(data=copy.deepcopy(items), count=None)

        if self._op == "update":
            updated = []
            for r in matched:
                r.update(copy.deepcopy(self._payload))
                updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated, count=None)

        if self._op == "delete":
            kept = []
            deleted = []
            for r in rows:
                if all(f(r) for f in self._filters):
                    deleted.append(copy.deepcopy(r))
                else:
                    kept.append(r)
            self._db.tables[self._table] = kept
            if self._db.delete_return_override is not None:
                return SimpleNamespace(data=self._db.delete_return_override, count=None)
            return SimpleNamespace(data=deleted, count=None)

        return SimpleNamespace(data=[], count=None)


class _FakeStorageBucket:
    def remove(self, _paths):
        return None


class _FakeStorage:
    def from_(self, _bucket):
        return _FakeStorageBucket()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None):
        self.tables = copy.deepcopy(tables or {})
        self.tables.setdefault("governance_audit", [])
        self.audit_exc: Exception | None = None
        self.audit_gate: threading.Event | None = None
        self.audit_attempts = 0
        self.fail_selects: set[str] = set()
        self.fail_select_once: set[str] = set()
        self.fail_deletes: dict[str, Exception] = {}
        self.delete_return_override = None
        self.storage = _FakeStorage()

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


class _FakeAsyncEngine:
    def __init__(self, users: dict[str, dict], *, fail_connect=False, fail_begin=False):
        self.users = copy.deepcopy(users)
        self.fail_connect = fail_connect
        self.fail_begin = fail_begin
        self.connect_calls = 0
        self.begin_calls = 0
        self.statements: list[tuple[str, dict]] = []

    def connect(self):
        eng = self

        class _ReadConn:
            async def __aenter__(self):
                eng.connect_calls += 1
                if eng.fail_connect:
                    raise RuntimeError("pre-read unavailable")
                return self

            async def __aexit__(self, *_a):
                return False

            async def execute(self, stmt, params):
                eng.statements.append(("SELECT", dict(params)))
                row = eng.users.get(params["user_id"])

                class _Res:
                    def first(self_inner):
                        if row is None:
                            return None
                        return (copy.deepcopy(row.get("feature_flags")),)

                return _Res()

        return _ReadConn()

    def begin(self):
        eng = self

        class _WriteConn:
            async def __aenter__(self):
                eng.begin_calls += 1
                if eng.fail_begin:
                    raise RuntimeError("write failed")
                return self

            async def __aexit__(self, *_a):
                return False

            async def execute(self, stmt, params):
                eng.statements.append(("UPDATE", dict(params)))
                row = eng.users.get(params["user_id"])

                class _Res:
                    def first(self_inner):
                        if row is None:
                            return None
                        flags = dict(row.get("feature_flags") or {})
                        flags["learner_v2"] = params["enabled"]
                        row["feature_flags"] = flags
                        return (copy.deepcopy(flags),)

                return _Res()

        return _WriteConn()


def _make_client(router) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    return TestClient(app)


def _patch_admin(monkeypatch, module, *, allow=True):
    async def _fake(_auth):
        if not allow:
            raise HTTPException(403, "Admin only")
        return {"id": ADMIN_ID, "email": "admin@example.invalid"}

    monkeypatch.setattr(module, "require_admin", _fake)


def _assert_clean_detail(row: dict, *, allow_target_user_id: bool = False):
    raw = row["detail"]
    detail = json.loads(raw)
    assert isinstance(detail, dict)
    for secret in (
        SECRET_NAME,
        SECRET_EMAIL,
        SECRET_OLD_ANSWER,
        SECRET_NEW_ANSWER,
        SECRET_ALT,
        SECRET_SOLUTION,
        SECRET_TITLE,
    ):
        assert secret not in raw
    if not allow_target_user_id:
        assert "target_user_id" not in detail
        assert "user_id" not in detail
    return detail


def _listening_exercise_row(updated_at="2026-12-28T00:00:00+00:00"):
    return {
        "id": "ex-1",
        "content_id": "lc-1",
        "updated_at": updated_at,
        "payload": {
            "template_kind": "short_answer",
            "questions": [{"q_num": 1, "prompt": "What color?"}],
            "answers": [{"q_num": 1, "answer": SECRET_OLD_ANSWER, "alternatives": []}],
        },
    }


def _listening_audit_env(monkeypatch, db: _FakeDB):
    _patch_admin(monkeypatch, listening_audit)
    monkeypatch.setattr(listening_audit, "supabase_admin", db)
    monkeypatch.setattr(
        listening_audit,
        "_require_standard_audit_contract",
        lambda _exs: None,
    )
    monkeypatch.setattr(
        listening_audit.listening_audit_svc,
        "hydrate_test",
        lambda _t, _c, exs: {"all_questions": exs[0]["payload"]["questions"]},
    )
    monkeypatch.setattr(listening_audit.listening_audit_svc, "structural_checks", lambda _h: [])
    monkeypatch.setattr(listening_audit.listening_audit_svc, "audio_bounds_checks", lambda _h: [])


def test_1_learner_v2_flag_trace_noop_partial_errors_and_timeout(monkeypatch):
    db = _FakeDB()
    engine = _FakeAsyncEngine({
        USER_ID: {"name": SECRET_NAME, "email": SECRET_EMAIL, "feature_flags": {"learner_v2": False}},
    })
    _patch_admin(monkeypatch, admin_flags)
    monkeypatch.setattr(admin_flags, "supabase_admin", db)
    monkeypatch.setattr(admin_flags, "_db_engine", engine)
    client = _make_client(admin_flags.router)

    # False -> True logs 1 row with target_user_id and before/after
    r = client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": True}, headers=HEADERS)
    assert r.status_code == 200 and r.json() == {"user_id": USER_ID, "learner_v2": True}
    assert engine.begin_calls == 1
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "learner_v2_flag_set" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row, allow_target_user_id=True) == {
        "target_user_id": USER_ID, "before": False, "after": True,
    }

    # No-op True -> True logs 0 new rows
    r2 = client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": True}, headers=HEADERS)
    assert r2.status_code == 200
    assert len(db.tables["governance_audit"]) == 1

    # Pre-read failure still performs UPDATE and logs partial: True
    engine.fail_connect = True
    r3 = client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": False}, headers=HEADERS)
    assert r3.status_code == 200 and r3.json() == {"user_id": USER_ID, "learner_v2": False}
    assert len(db.tables["governance_audit"]) == 2
    assert _assert_clean_detail(db.tables["governance_audit"][1], allow_target_user_id=True) == {
        "target_user_id": USER_ID, "before": None, "after": False, "partial": True,
    }
    engine.fail_connect = False

    # 404 (bad uuid + missing user), 503, 403 write 0 new rows
    assert client.post("/admin/users/bad-id/learner-v2-flag", json={"enabled": True}, headers=HEADERS).status_code == 404
    assert client.post(
        "/admin/users/99999999-9999-4999-8999-999999999999/learner-v2-flag",
        json={"enabled": True}, headers=HEADERS,
    ).status_code == 404
    engine.fail_begin = True
    assert client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": True}, headers=HEADERS).status_code == 503
    engine.fail_begin = False
    _patch_admin(monkeypatch, admin_flags, allow=False)
    assert client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": True}, headers=HEADERS).status_code == 403
    assert len(db.tables["governance_audit"]) == 2

    # Trace throw -> 200 with audit_logged: False
    _patch_admin(monkeypatch, admin_flags, allow=True)
    db.audit_exc = RuntimeError("audit down")
    r_err = client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": True}, headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False

    # Trace hang -> 200 with audit_logged: False, no retry
    db.audit_exc = None
    gate = threading.Event()
    db.audit_gate = gate
    orig_timeout = sat.DEFAULT_TRACE_TIMEOUT_SECONDS
    monkeypatch.setattr(sat, "DEFAULT_TRACE_TIMEOUT_SECONDS", 0.05)
    attempts_before = db.audit_attempts
    orig_record_bounded = sat.record_bounded

    async def _fast_timeout(action, actor_id, detail, **kw):
        return await orig_record_bounded(action, actor_id, detail, timeout_seconds=0.05, db=kw.get("db"))

    monkeypatch.setattr(sat, "record_bounded", _fast_timeout)
    try:
        r_hang = client.post(f"/admin/users/{USER_ID}/learner-v2-flag", json={"enabled": False}, headers=HEADERS)
        assert r_hang.status_code == 200 and r_hang.json()["audit_logged"] is False
        assert db.audit_attempts == attempts_before + 1
    finally:
        monkeypatch.setattr(sat, "DEFAULT_TRACE_TIMEOUT_SECONDS", orig_timeout)
        gate.set()


def test_2_vocab_flag_trace_noop_403_404_and_audit_failure(monkeypatch):
    db = _FakeDB({
        "users": [{"id": USER_ID, "name": SECRET_NAME, "email": SECRET_EMAIL, "feature_flags": {"vocab_enabled": False}}],
    })
    _patch_admin(monkeypatch, admin_vocab_flags)
    monkeypatch.setattr(admin_vocab_flags, "supabase_admin", db)
    client = _make_client(admin_vocab_flags.router)

    r = client.post(f"/admin/users/{USER_ID}/vocab-flag", json={"enabled": True}, headers=HEADERS)
    assert r.status_code == 200 and r.json()["ok"] is True
    assert "audit_logged" not in r.json()
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "vocab_flag_set" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row, allow_target_user_id=True) == {
        "target_user_id": USER_ID, "before": False, "after": True,
    }

    # No-op True -> True logs 0 new rows
    assert client.post(f"/admin/users/{USER_ID}/vocab-flag", json={"enabled": True}, headers=HEADERS).status_code == 200
    assert len(db.tables["governance_audit"]) == 1

    # 404 / 403 log 0 new rows
    assert client.post("/admin/users/missing/vocab-flag", json={"enabled": True}, headers=HEADERS).status_code == 404
    _patch_admin(monkeypatch, admin_vocab_flags, allow=False)
    assert client.post(f"/admin/users/{USER_ID}/vocab-flag", json={"enabled": False}, headers=HEADERS).status_code == 403
    assert len(db.tables["governance_audit"]) == 1

    # Trace failure still returns 200 with audit_logged: False
    _patch_admin(monkeypatch, admin_vocab_flags, allow=True)
    db.audit_exc = RuntimeError("locked")
    r_err = client.post(f"/admin/users/{USER_ID}/vocab-flag", json={"enabled": False}, headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_3_listening_question_edit_logs_field_names_only_never_answers(monkeypatch):
    db = _FakeDB({
        "listening_exercises": [_listening_exercise_row()],
        "listening_content": [{"id": "lc-1", "test_id": "lt-1", "section_num": 1}],
        "listening_tests": [{"id": "lt-1", "test_id": "CAM-1"}],
    })
    _listening_audit_env(monkeypatch, db)
    client = _make_client(listening_audit.admin_router)

    r = client.patch(
        "/admin/listening/exercises/ex-1/questions/1",
        json={
            "answer": SECRET_NEW_ANSWER,
            "alternatives": [SECRET_ALT],
            "solution": SECRET_SOLUTION,
        },
        headers=HEADERS,
    )
    assert r.status_code == 200 and "audit_logged" not in r.json()
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "listening_question_edit" and row["admin_id"] == ADMIN_ID
    detail = _assert_clean_detail(row)
    assert detail == {
        "exercise_id": "ex-1",
        "q_num": 1,
        "changed_fields": ["answer", "alternatives", "solution"],
    }

    # 409 stale timestamp, 404 missing question, 422 empty, 403 write 0 new rows
    assert client.patch(
        "/admin/listening/exercises/ex-1/questions/1",
        json={"answer": "x", "expected_updated_at": "2020-01-01T00:00:00+00:00"},
        headers=HEADERS,
    ).status_code == 409
    assert client.patch("/admin/listening/exercises/ex-1/questions/99", json={"answer": "x"}, headers=HEADERS).status_code == 404
    assert client.patch("/admin/listening/exercises/ex-1/questions/1", json={}, headers=HEADERS).status_code == 422
    _patch_admin(monkeypatch, listening_audit, allow=False)
    assert client.patch("/admin/listening/exercises/ex-1/questions/1", json={"answer": "x"}, headers=HEADERS).status_code == 403
    assert len(db.tables["governance_audit"]) == 1

    # Trace throw -> 200 with audit_logged: False
    _patch_admin(monkeypatch, listening_audit, allow=True)
    db.audit_exc = RuntimeError("down")
    r_err = client.patch("/admin/listening/exercises/ex-1/questions/1", json={"answer": "red"}, headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_3b_listening_question_edit_names_only_fields_that_differ(monkeypatch):
    """The audit page sends every field on each save (buildListeningAuditQuestionPatch)."""
    row = _listening_exercise_row()
    question = next(q for q in row["payload"]["questions"] if q["q_num"] == 1)
    answer = next(a for a in row["payload"]["answers"] if a["q_num"] == 1)
    db = _FakeDB({
        "listening_exercises": [row],
        "listening_content": [{"id": "lc-1", "test_id": "lt-1", "section_num": 1}],
        "listening_tests": [{"id": "lt-1", "test_id": "CAM-1"}],
    })
    _listening_audit_env(monkeypatch, db)
    client = _make_client(listening_audit.admin_router)
    whole_form = {
        "prompt": question.get("prompt") or "",
        "options": question.get("options") or [],
        "answer": answer.get("answer") or "",
        "alternatives": answer.get("alternatives") or [],
        "trap_mechanisms": answer.get("trap_mechanisms") or [],
        "solution": answer.get("notes") or "",
    }
    url = "/admin/listening/exercises/ex-1/questions/1"

    assert client.patch(url, json=whole_form, headers=HEADERS).status_code == 200
    assert db.tables.get("governance_audit", []) == []

    r = client.patch(url, json={**whole_form, "solution": SECRET_SOLUTION}, headers=HEADERS)
    assert r.status_code == 200
    assert [_assert_clean_detail(x)["changed_fields"] for x in db.tables["governance_audit"]] == [["solution"]]


def test_4_and_5_listening_test_archive_and_hard_delete(monkeypatch):
    db = _FakeDB({
        "listening_tests": [
            {"id": "lt-pub", "test_id": "CAM-PUB", "status": "published", "title": SECRET_TITLE},
            {"id": "lt-arc", "test_id": "CAM-ARC", "status": "archived"},
            {"id": "lt-hard", "test_id": "CAM-HARD", "status": "draft"},
        ],
        "listening_content": [
            {"id": "lc-pub", "test_id": "lt-pub", "status": "published"},
            {"id": "lc-h1", "test_id": "lt-hard", "status": "draft"},
        ],
        "listening_exercises": [{"id": "ex-h1", "content_id": "lc-h1"}],
        "listening_test_attempts": [
            {"id": "att-1", "test_id": "lt-hard"},
            {"id": "att-2", "test_id": "lt-hard"},
            {"id": "att-3", "test_id": "lt-hard"},
        ],
    })
    _patch_admin(monkeypatch, listening_import)
    monkeypatch.setattr(listening_import, "supabase_admin", db)
    refs = [[]]
    monkeypatch.setattr(listening_import, "active_exam_assignment_references", lambda *_a, **_k: refs[0])
    client = _make_client(listening_import.admin_router)

    # Archive published -> archived
    r = client.delete("/admin/listening/tests/lt-pub", headers=HEADERS)
    assert r.status_code == 200 and r.json() == {"id": "lt-pub", "status": "archived"}
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "listening_test_archive" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row) == {
        "test_id": "lt-pub", "before_status": "published", "after_status": "archived",
    }

    # Already archived -> 0 new rows
    assert client.delete("/admin/listening/tests/lt-arc", headers=HEADERS).status_code == 200
    assert len(db.tables["governance_audit"]) == 1

    # 409 / 404 / 403 -> 0 new rows
    refs[0] = [{"id": "asg-1", "title": "HW"}]
    assert client.delete("/admin/listening/tests/lt-hard", headers=HEADERS).status_code == 409
    assert client.delete("/admin/listening/tests/lt-hard/hard", headers=HEADERS).status_code == 409
    refs[0] = []
    assert client.delete("/admin/listening/tests/missing", headers=HEADERS).status_code == 404
    assert client.delete("/admin/listening/tests/missing/hard", headers=HEADERS).status_code == 404
    _patch_admin(monkeypatch, listening_import, allow=False)
    assert client.delete("/admin/listening/tests/lt-hard/hard", headers=HEADERS).status_code == 403
    assert len(db.tables["governance_audit"]) == 1

    # Hard delete includes lost attempt_count
    _patch_admin(monkeypatch, listening_import, allow=True)
    r_hard = client.delete("/admin/listening/tests/lt-hard/hard", headers=HEADERS)
    assert r_hard.status_code == 200 and r_hard.json()["cascade_count"]["attempts"] == 3
    assert len(db.tables["governance_audit"]) == 2
    row_h = db.tables["governance_audit"][1]
    assert row_h["action"] == "listening_test_hard_delete" and row_h["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row_h) == {
        "test_id": "lt-hard",
        "test_code": "CAM-HARD",
        "content_count": 1,
        "exercise_count": 1,
        "attempt_count": 3,
    }

    # Trace throw on archive -> 200 with audit_logged: False
    db.tables["listening_tests"].append({"id": "lt-err", "test_id": "CAM-ERR", "status": "published"})
    db.audit_exc = RuntimeError("down")
    r_err = client.delete("/admin/listening/tests/lt-err", headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_6_and_7_reading_test_archive_and_passage_delete(monkeypatch):
    db = _FakeDB({
        "reading_tests": [
            {"id": "rt-u1", "test_id": "RT-1", "status": "published", "title": SECRET_TITLE},
            {"id": "rt-u2", "test_id": "RT-2", "status": "archived"},
        ],
        "reading_test_attempts": [{"id": "ra-1", "test_id": "rt-u1"}, {"id": "ra-2", "test_id": "rt-u1"}],
        "reading_passages": [
            {"id": "rp-1", "slug": "l1-pass", "library": "l1_vocab", "title": SECRET_TITLE},
            {"id": "rp-3", "slug": "l3-pass", "library": "l3_test", "title": SECRET_TITLE},
        ],
    })
    _patch_admin(monkeypatch, admin_reading)
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    refs = [[]]
    monkeypatch.setattr(admin_reading, "active_exam_assignment_references", lambda *_a, **_k: refs[0])

    def _fetch(tid):
        for r in db.tables["reading_tests"]:
            if r["test_id"] == tid:
                return r
        raise HTTPException(404, "not found")

    monkeypatch.setattr(admin_reading, "_fetch_admin_test_or_404", _fetch)
    client = _make_client(admin_reading.router)

    # Reading test archive
    r = client.delete("/admin/reading/content/tests/RT-1", headers=HEADERS)
    assert r.status_code == 200 and r.json()["attempts_preserved"] == 2
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "reading_test_archive" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row) == {
        "test_id": "RT-1",
        "test_uuid": "rt-u1",
        "before_status": "published",
        "after_status": "archived",
        "attempts_preserved": 2,
        "count_known": True,
    }

    # Already archived / 409 / 404 -> 0 new rows
    assert client.delete("/admin/reading/content/tests/RT-2", headers=HEADERS).status_code == 200
    assert client.delete("/admin/reading/content/tests/NOPE", headers=HEADERS).status_code == 404
    refs[0] = [{"id": "asg-1", "title": "HW"}]
    assert client.delete("/admin/reading/content/tests/RT-1", headers=HEADERS).status_code == 409
    refs[0] = []
    assert len(db.tables["governance_audit"]) == 1

    # Reading passage L3 -> 409, missing -> 404, L1 -> 200 + trace without title
    assert client.delete("/admin/reading/content/passages/l3-pass", headers=HEADERS).status_code == 409
    assert client.delete("/admin/reading/content/passages/missing", headers=HEADERS).status_code == 404
    assert len(db.tables["governance_audit"]) == 1

    rp = client.delete("/admin/reading/content/passages/l1-pass", headers=HEADERS)
    assert rp.status_code == 200 and rp.json()["action"] == "deleted"
    assert len(db.tables["governance_audit"]) == 2
    row_p = db.tables["governance_audit"][1]
    assert row_p["action"] == "reading_passage_delete" and row_p["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row_p) == {
        "passage_id": "rp-1", "slug": "l1-pass", "library": "l1_vocab",
    }

    # Trace throw -> 200 with audit_logged: False
    db.tables["reading_passages"].append({"id": "rp-2", "slug": "l2-pass", "library": "l2_skill", "title": SECRET_TITLE})
    db.audit_exc = RuntimeError("down")
    r_err = client.delete("/admin/reading/content/passages/l2-pass", headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_8_quiz_bank_delete(monkeypatch):
    grammar_id = "55555555-5555-4555-8555-555555555555"
    av_id = "66666666-6666-4666-8666-666666666666"
    missing_id = "77777777-7777-4777-8777-777777777777"
    db = _FakeDB({
        "quiz_banks": [
            {"id": QUIZ_BANK_ID, "meta": {}, "grammar_canonical_code": None, "title": SECRET_TITLE},
            {"id": grammar_id, "meta": {}, "grammar_canonical_code": "G1"},
            {"id": av_id, "meta": {"runtime": {"kind": "advanced_vocab"}}, "grammar_canonical_code": None},
        ],
    })
    _patch_admin(monkeypatch, admin_quiz)
    monkeypatch.setattr(admin_quiz, "supabase_admin", db)
    client = _make_client(admin_quiz.router)

    # 404 / 409 / 403 -> 0 rows
    assert client.delete(f"/admin/quiz/banks/{missing_id}", headers=HEADERS).status_code == 404
    assert client.delete(f"/admin/quiz/banks/{grammar_id}", headers=HEADERS).status_code == 409
    assert client.delete(f"/admin/quiz/banks/{av_id}", headers=HEADERS).status_code == 409
    _patch_admin(monkeypatch, admin_quiz, allow=False)
    assert client.delete(f"/admin/quiz/banks/{QUIZ_BANK_ID}", headers=HEADERS).status_code == 403
    assert db.tables["governance_audit"] == []

    # Delete ok -> 1 row
    _patch_admin(monkeypatch, admin_quiz, allow=True)
    r = client.delete(f"/admin/quiz/banks/{QUIZ_BANK_ID}", headers=HEADERS)
    assert r.status_code == 200 and r.json() == {"id": QUIZ_BANK_ID, "deleted": True}
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "quiz_bank_delete" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row) == {"bank_id": QUIZ_BANK_ID}

    # Trace throw -> 200 with audit_logged: False
    db.tables["quiz_banks"].append({"id": QUIZ_BANK_ID, "meta": {}, "grammar_canonical_code": None})
    db.audit_exc = RuntimeError("down")
    r_err = client.delete(f"/admin/quiz/banks/{QUIZ_BANK_ID}", headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_9_speaking_topics_single_and_bulk_share_action_and_cap_200(monkeypatch):
    many_ids = [f"tp-{i:03d}" for i in range(205)]
    db = _FakeDB({
        "topics": [
            {"id": "tp-single", "part": 2, "title": SECRET_TITLE},
            {"id": "tp-partial", "part": 3, "title": SECRET_TITLE},
            *[{"id": tid, "part": 1, "title": SECRET_TITLE} for tid in many_ids],
        ],
    })
    _patch_admin(monkeypatch, admin_topics)
    monkeypatch.setattr(admin_topics, "supabase_admin", db)
    client = _make_client(admin_topics.router)

    # Single nonexistent -> 204, 0 trace rows
    assert client.delete("/admin/topics/tp-none", headers=HEADERS).status_code == 204
    assert db.tables["governance_audit"] == []

    # Single existing -> 204, 1 trace row
    assert client.delete("/admin/topics/tp-single", headers=HEADERS).status_code == 204
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "speaking_topic_delete" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row) == {"topic_ids": ["tp-single"], "total_count": 1, "part": 2}

    # Single pre-read failure -> still deletes (204), partial: True
    db.fail_select_once.add("topics")
    assert client.delete("/admin/topics/tp-partial", headers=HEADERS).status_code == 204
    assert len(db.tables["governance_audit"]) == 2
    assert _assert_clean_detail(db.tables["governance_audit"][1]) == {
        "topic_ids": ["tp-partial"], "total_count": 1, "partial": True,
    }

    # Bulk 0 found -> 200, 0 new trace rows
    r_none = client.post("/admin/topics/bulk-delete", json={"topic_ids": ["missing-1"]}, headers=HEADERS)
    assert r_none.status_code == 200 and r_none.json()["deleted_count"] == 0
    assert len(db.tables["governance_audit"]) == 2

    # Bulk 205 -> shared action, capped at 200 + total_count=205
    r_bulk = client.post("/admin/topics/bulk-delete", json={"topic_ids": many_ids}, headers=HEADERS)
    assert r_bulk.status_code == 200 and r_bulk.json()["deleted_count"] == 205
    assert len(db.tables["governance_audit"]) == 3
    row_b = db.tables["governance_audit"][2]
    assert row_b["action"] == "speaking_topic_delete" and row_b["admin_id"] == ADMIN_ID
    detail_b = _assert_clean_detail(row_b)
    assert detail_b["total_count"] == 205
    assert len(detail_b["topic_ids"]) == 200
    assert detail_b["topic_ids"] == many_ids[:200]

    # Trace throw -> single still 204, bulk returns audit_logged: False
    db.tables["topics"].append({"id": "tp-e1", "part": 1})
    db.tables["topics"].append({"id": "tp-e2", "part": 1})
    db.audit_exc = RuntimeError("down")
    assert client.delete("/admin/topics/tp-e1", headers=HEADERS).status_code == 204
    r_err = client.post("/admin/topics/bulk-delete", json={"topic_ids": ["tp-e2"]}, headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_10_vocab_cards_bulk_delete_cap_200_and_noop(monkeypatch):
    card_uuids = [str(UUID(int=i + 1)) for i in range(205)]
    missing_uuids = [str(UUID(int=1001)), str(UUID(int=1002))]
    db = _FakeDB({
        "vocab_cards": [{"id": cid, "word": SECRET_TITLE} for cid in card_uuids],
    })
    _patch_admin(monkeypatch, admin_vocab)
    monkeypatch.setattr(admin_vocab, "supabase_admin", db)
    reloads = []

    async def _fake_reload(bg):
        reloads.append(bg)

    monkeypatch.setattr(admin_vocab, "_reload_and_invalidate", _fake_reload)
    client = _make_client(admin_vocab.router)

    # 400 empty, 0 matched -> 0 trace rows
    assert client.post("/admin/vocabulary/bulk-delete", json={"ids": []}, headers=HEADERS).status_code == 400
    assert client.post("/admin/vocabulary/bulk-delete", json={"ids": missing_uuids}, headers=HEADERS).status_code == 200
    assert db.tables["governance_audit"] == []

    # 205 deleted + 2 missing -> capped at 200 + total_count=205
    r = client.post(
        "/admin/vocabulary/bulk-delete",
        json={"ids": card_uuids + missing_uuids},
        headers=HEADERS,
    )
    assert r.status_code == 200 and r.json()["deleted_count"] == 205
    assert len(reloads) == 1
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "vocab_card_bulk_delete" and row["admin_id"] == ADMIN_ID
    detail = _assert_clean_detail(row)
    assert detail["total_count"] == 205
    assert detail["not_found_count"] == 2
    assert len(detail["card_ids"]) == 200
    assert detail["card_ids"] == card_uuids[:200]

    # Trace throw -> 200 with audit_logged: False
    db.tables["vocab_cards"].append({"id": card_uuids[0]})
    db.audit_exc = RuntimeError("down")
    r_err = client.post("/admin/vocabulary/bulk-delete", json={"ids": [card_uuids[0]]}, headers=HEADERS)
    assert r_err.status_code == 200 and r_err.json()["audit_logged"] is False


def test_11_class_lesson_delete_partial_404_and_trace_throw(monkeypatch):
    db = _FakeDB({
        "class_lessons": [
            {
                "id": LESSON_ID,
                "cohort_id": COHORT_ID,
                "lesson_no": 5,
                "lesson_date": "2027-01-10",
                "title": SECRET_TITLE,
            },
            {
                "id": "88888888-8888-4888-8888-888888888888",
                "cohort_id": COHORT_ID,
                "lesson_no": 6,
                "lesson_date": "2027-01-12",
                "title": SECRET_TITLE,
            },
        ],
    })
    _patch_admin(monkeypatch, admin_class_lessons)
    monkeypatch.setattr(admin_class_lessons, "supabase_admin", db)
    client = _make_client(admin_class_lessons.router)

    # 404 / 403 -> 0 rows
    assert client.delete(f"/admin/cohorts/{COHORT_ID}/lessons/missing", headers=HEADERS).status_code == 404
    _patch_admin(monkeypatch, admin_class_lessons, allow=False)
    assert client.delete(f"/admin/cohorts/{COHORT_ID}/lessons/{LESSON_ID}", headers=HEADERS).status_code == 403
    assert db.tables["governance_audit"] == []

    # Delete ok -> 204, 1 trace row
    _patch_admin(monkeypatch, admin_class_lessons, allow=True)
    assert client.delete(f"/admin/cohorts/{COHORT_ID}/lessons/{LESSON_ID}", headers=HEADERS).status_code == 204
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "class_lesson_delete" and row["admin_id"] == ADMIN_ID
    assert _assert_clean_detail(row) == {
        "lesson_id": LESSON_ID,
        "cohort_id": COHORT_ID,
        "lesson_no": 5,
        "lesson_date": "2027-01-10",
    }

    # Pre-read failure -> still 204, partial: True
    db.fail_selects.add("class_lessons")
    assert client.delete(
        f"/admin/cohorts/{COHORT_ID}/lessons/88888888-8888-4888-8888-888888888888",
        headers=HEADERS,
    ).status_code == 204
    assert len(db.tables["governance_audit"]) == 2
    assert _assert_clean_detail(db.tables["governance_audit"][1]) == {
        "lesson_id": "88888888-8888-4888-8888-888888888888",
        "cohort_id": COHORT_ID,
        "partial": True,
    }

    # Trace throw -> still 204
    db.fail_selects.clear()
    db.tables["class_lessons"].append({"id": LESSON_ID, "cohort_id": COHORT_ID, "lesson_no": 7})
    db.audit_exc = RuntimeError("down")
    assert client.delete(f"/admin/cohorts/{COHORT_ID}/lessons/{LESSON_ID}", headers=HEADERS).status_code == 204
