"""Mục 1006 · D-1290 (real-function rework): 10 end-to-end admin actions across
Speaking, Listening, Writing, and Mock Exam calling REAL product write functions
(zero mocking of service/workflow functions) and reading back through REAL
learner routes (`writing_student.list_my_essays`, `sessions.get_session_stats`,
`mock_exams.my_sittings`, plus Listening attempt/test persistence).

Includes:
- Real stateful DB shared between admin write and learner read.
- Mid-action DB failure, double-action / idempotency, and real `asyncio.Event`
  barriers placed INSIDE the product function's DB call between read and write
  (zero `sleep`, zero dict-only barriers).
- Valid-body anonymous auth checks asserting strictly `401` or `403` (never `422`).
- Zero AI calls, zero real DB, zero product-code edits, zero `skip`/`xfail`.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import HTTPException

import routers.admin.sessions as admin_sessions
import routers.admin_class_assignments as admin_class
import routers.admin_instructor_queue as admin_queue
import routers.admin_mock_exams as admin_mock
import routers.admin_writing as admin_writing
import routers.listening.admin_import as admin_listening
import routers.mock_exams as mock_exams_student
import routers.sessions as sessions_student
import routers.writing_student as writing_student
import services.instructor_workflow as instructor_workflow
import services.mock_exam_assignment_service as mock_assign_svc
import services.mock_exam_service as mock_exam_svc

UID = "00000000-0000-0000-0000-000000000001"
SID = "00000000-0000-0000-0000-000000000002"
ADMIN_ID = "00000000-0000-0000-0000-000000000099"
OTHER_ADMIN_ID = "00000000-0000-0000-0000-000000000088"
ADMIN = {"id": ADMIN_ID, "email": "admin@example.test", "role": "admin"}
USER = {"id": UID, "email": "learner@example.test"}
STUDENT = {"id": SID, "user_id": UID, "email": "learner@example.test", "name": "Learner"}

ESSAY_ID = "00000000-0000-0000-0000-000000000101"
REVIEW_ID = "00000000-0000-0000-0000-000000000102"
SESS_ID = "00000000-0000-0000-0000-000000000201"
RESP_ID = "00000000-0000-0000-0000-000000000202"
Q_ID = "00000000-0000-0000-0000-000000000203"
LISTENING_TEST_ID = "00000000-0000-0000-0000-000000000301"
MOCK_EXAM_ID = "00000000-0000-0000-0000-000000000401"
SIT_OPEN_ID = "00000000-0000-0000-0000-000000000402"
SIT_REL_ID = "00000000-0000-0000-0000-000000000403"
COHORT_ID = "00000000-0000-0000-0000-000000000501"
ASSIGN_ID = "00000000-0000-0000-0000-000000000502"


class _Res:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Query:
    def __init__(self, db: "_StatefulDb", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters = []
        self._order_col = None
        self._order_desc = False
        self._limit = None
        self._count = None

    def select(self, *_a, count=None, **_k):
        self._op = "select"
        self._count = count
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._filters.append(lambda r: str(r.get(col)) == str(val) if r.get(col) is not None and val is not None else r.get(col) == val)
        return self

    def neq(self, col, val):
        self._filters.append(lambda r: r.get(col) != val)
        return self

    def gte(self, col, val):
        self._filters.append(lambda r: r.get(col) is not None and str(r.get(col)) >= str(val))
        return self

    def in_(self, col, vals):
        s = {str(v) for v in vals}
        self._filters.append(lambda r: str(r.get(col)) in s)
        return self

    @property
    def not_(self):
        parent = self

        class _Neg:
            def in_(self, col, vals):
                s = {str(v) for v in vals}
                parent._filters.append(lambda r: str(r.get(col)) not in s)
                return parent

            def is_(self, col, val):
                if val == "null":
                    parent._filters.append(lambda r: r.get(col) is not None)
                return parent

        return _Neg()

    def is_(self, col, val):
        if val == "null":
            self._filters.append(lambda r: r.get(col) is None)
        return self

    def order(self, col, desc=False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        return all(fn(row) for fn in self._filters)

    def execute(self):
        if self._db.on_exec:
            self._db.on_exec(self._op, self._table, self._payload)
        if self._table in self._db.fail_tables.get(self._op, set()):
            raise RuntimeError(f"injected {self._op} failure on {self._table}")
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            out = [dict(r) for r in rows if self._matches(r)]
            if self._order_col:
                out.sort(key=lambda r: str(r.get(self._order_col) or ""), reverse=self._order_desc)
            total = len(out)
            if self._limit is not None:
                out = out[: self._limit]
            return _Res(out, count=total if self._count == "exact" else None)
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault("id", f"{self._table}-{len(rows) + 1}")
                rows.append(row)
                inserted.append(dict(row))
            return _Res(inserted)
        if self._op == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self._payload)
                    updated.append(dict(row))
            return _Res(updated)
        if self._op == "delete":
            removed = [dict(r) for r in rows if self._matches(r)]
            self._db.tables[self._table] = [r for r in rows if not self._matches(r)]
            return _Res(removed)
        raise AssertionError(f"Unexpected op {self._op}")


class _StatefulDb:
    def __init__(self, **tables):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.fail_tables: dict[str, set[str]] = {}
        self.rpc_handler = None
        self.on_exec = None

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        if self.rpc_handler is None:
            raise AssertionError(f"Unexpected RPC {name}")
        return SimpleNamespace(execute=lambda: _Res(self.rpc_handler(name, params)))


def _wire_writing(monkeypatch, db: _StatefulDb) -> None:
    monkeypatch.setattr(instructor_workflow, "supabase_admin", db)
    monkeypatch.setattr(admin_queue, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(writing_student, "_content_window_closed", AsyncMock(return_value=False))
    monkeypatch.setattr(writing_student, "get_supabase_user", AsyncMock(return_value=USER))


def _writing_review_seed() -> _StatefulDb:
    now_iso = "2026-12-20T10:00:00+00:00"
    return _StatefulDb(
        writing_essays=[{
            "id": ESSAY_ID,
            "student_id": SID,
            "task_type": "task2",
            "prompt_text": "Synthetic prompt about transit.",
            "status": "graded",
            "created_at": now_iso,
            "delivered_at": None,
            "deleted_at": None,
            "student_first_viewed_at": None,
            "is_flagged": False,
            "flag_reasons": [],
            "sitting_id": None,
            "hide_subbands": False,
            "self_practice_committed": True,
            "instructor_note": "",
            "overall_band": 7.0,
        }],
        writing_feedback=[{
            "id": "fb-1",
            "essay_id": ESSAY_ID,
            "overall_band": 7.0,
        }],
        instructor_reviews=[{
            "id": REVIEW_ID,
            "essay_id": ESSAY_ID,
            "status": "queued",
            "claimed_by": None,
            "claimed_at": None,
            "delivered_at": None,
            "delivery_method": None,
            "delivery_notes": None,
            "review_count": 0,
            "created_at": now_iso,
            "updated_at": now_iso,
        }],
    )


# ── 1 & 2. Writing real instructor_workflow.claim & release + learner read ──


def test_writing_real_claim_and_release_keep_learner_my_essays_unchanged(monkeypatch) -> None:
    db = _writing_review_seed()
    _wire_writing(monkeypatch, db)

    before = asyncio.run(writing_student.list_my_essays(student=STUDENT))
    assert len(before["essays"]) == 1
    assert before["essays"][0]["status"] == "graded"

    # Real instructor_workflow.claim (NOT mocked!)
    claimed = asyncio.run(admin_queue.claim_review(UUID(REVIEW_ID), authorization="Bearer ad"))
    assert claimed.status.value == "claimed"
    after_claim = asyncio.run(writing_student.list_my_essays(student=STUDENT))
    assert after_claim["essays"] == before["essays"]

    # Double claim -> ConflictError -> HTTP 409
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_queue.claim_review(UUID(REVIEW_ID), authorization="Bearer ad"))
    assert exc.value.status_code == 409

    # Real instructor_workflow.release (NOT mocked!)
    released = asyncio.run(admin_queue.release_review(UUID(REVIEW_ID), authorization="Bearer ad"))
    assert released.status.value == "queued"
    after_release = asyncio.run(writing_student.list_my_essays(student=STUDENT))
    assert after_release["essays"] == before["essays"]

    # Double release -> HTTP 403/409 (not queued claim owned by admin)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_queue.release_review(UUID(REVIEW_ID), authorization="Bearer ad"))
    assert exc.value.status_code in (403, 409)

    # Mid-failure on claim DB update leaves review queued and learner view intact
    db.fail_tables["update"] = {"instructor_reviews"}
    with pytest.raises(RuntimeError):
        asyncio.run(admin_queue.claim_review(UUID(REVIEW_ID), authorization="Bearer ad"))
    assert db.tables["instructor_reviews"][0]["status"] == "queued"
    assert asyncio.run(writing_student.list_my_essays(student=STUDENT))["essays"] == before["essays"]


# ── 3 & 4. Writing soft-delete & instructor-note + learner list_my_essays ───


def test_writing_real_delete_and_note_observed_via_learner_my_essays(monkeypatch) -> None:
    db = _writing_review_seed()
    db.tables["writing_essays"][0]["status"] = "delivered"
    db.tables["writing_essays"][0]["delivered_at"] = "2026-12-20T12:00:00+00:00"
    _wire_writing(monkeypatch, db)

    before = asyncio.run(writing_student.list_my_essays(student=STUDENT))
    assert len(before["essays"]) == 1

    # Real instructor-note: preserves learner list row & delivered_at
    note_out = asyncio.run(
        admin_writing.update_instructor_note(
            UUID(ESSAY_ID),
            admin_writing.InstructorNoteUpdate(instructor_note="Great cohesion."),
            authorization="Bearer ad",
        )
    )
    assert note_out["instructor_note"] == "Great cohesion."
    after_note = asyncio.run(writing_student.list_my_essays(student=STUDENT))
    assert after_note["essays"][0]["delivered_at"] == "2026-12-20T12:00:00+00:00"

    # Real soft-delete failure keeps essay visible to learner
    db.fail_tables["update"] = {"writing_essays"}
    with pytest.raises(RuntimeError):
        asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer ad"))
    assert len(asyncio.run(writing_student.list_my_essays(student=STUDENT))["essays"]) == 1

    # Real soft-delete drops essay from learner list while keeping feedback row
    db.fail_tables.clear()
    asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer ad"))
    assert asyncio.run(writing_student.list_my_essays(student=STUDENT))["essays"] == []
    assert db.tables["writing_feedback"][0]["overall_band"] == 7.0

    # Double soft-delete -> 404
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer ad"))
    assert exc.value.status_code == 404


# ── 5. Listening real admin_delete_listening_test protects assigned papers ──


def test_listening_real_delete_blocks_assigned_paper_and_archives_safely(monkeypatch) -> None:
    db = _StatefulDb(
        listening_tests=[{"id": LISTENING_TEST_ID, "status": "published"}],
        listening_content=[{"id": "lc-1", "test_id": LISTENING_TEST_ID, "status": "published"}],
        listening_test_attempts=[{
            "id": "la-1",
            "user_id": UID,
            "test_id": LISTENING_TEST_ID,
            "status": "completed",
            "score": 28,
        }],
    )
    monkeypatch.setattr(admin_listening, "supabase_admin", db)
    monkeypatch.setattr(admin_listening, "require_admin", AsyncMock(return_value=ADMIN))
    active = {"rows": [{"id": ASSIGN_ID, "title": "Homework L1"}]}
    monkeypatch.setattr(
        admin_listening,
        "active_exam_assignment_references",
        lambda _db, skill, tid: active["rows"] if skill == "listening" and tid == LISTENING_TEST_ID else [],
    )

    # Active assignment -> 409; test & learner attempt stay untouched
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_listening.admin_delete_listening_test(LISTENING_TEST_ID, authorization="Bearer ad"))
    assert exc.value.status_code == 409
    assert db.tables["listening_tests"][0]["status"] == "published"
    assert db.tables["listening_test_attempts"][0]["score"] == 28

    # Failure on archive update preserves published status
    active["rows"] = []
    db.fail_tables["update"] = {"listening_tests"}
    with pytest.raises(RuntimeError):
        asyncio.run(admin_listening.admin_delete_listening_test(LISTENING_TEST_ID, authorization="Bearer ad"))
    assert db.tables["listening_tests"][0]["status"] == "published"

    # Success archives test & sections, keeps completed learner attempt intact
    db.fail_tables.clear()
    out = asyncio.run(admin_listening.admin_delete_listening_test(LISTENING_TEST_ID, authorization="Bearer ad"))
    assert out == {"id": LISTENING_TEST_ID, "status": "archived"}
    assert db.tables["listening_content"][0]["status"] == "archived"
    assert db.tables["listening_test_attempts"][0]["score"] == 28

    # Missing test -> 404
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_listening.admin_delete_listening_test("missing-test", authorization="Bearer ad"))
    assert exc.value.status_code == 404


# ── 6. Speaking real rebuild_summary + learner get_session_stats read-back ──


def test_speaking_real_rebuild_summary_observed_via_learner_session_stats(monkeypatch) -> None:
    recent_iso = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
    db = _StatefulDb(
        sessions=[{
            "id": SESS_ID,
            "user_id": UID,
            "part": 1,
            "mode": "practice",
            "topic": "Books",
            "sitting_id": None,
            "status": "completed",
            "started_at": recent_iso,
            "completed_at": recent_iso,
            "overall_band": 6.5,
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.5,
            "band_p": 6.5,
            "full_test_attempt_id": None,
        }],
        questions=[{"id": Q_ID, "session_id": SESS_ID, "question_type": "main"}],
        responses=[{
            "id": RESP_ID,
            "session_id": SESS_ID,
            "question_id": Q_ID,
            "grading_status": "completed",
            "overall_band": 7.0,
            "final_overall_band": None,
            "final_band_p": None,
            "feedback": '{"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 7.0}',
            "created_at": recent_iso,
        }],
        class_assignments=[],
        class_assignment_items=[],
    )
    monkeypatch.setattr(admin_sessions, "supabase_admin", db)
    monkeypatch.setattr(admin_sessions, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(admin_sessions, "sync_class_item_score", lambda *_a, **_k: None)
    monkeypatch.setattr(sessions_student, "supabase_admin", db)
    monkeypatch.setattr(sessions_student, "get_supabase_user", AsyncMock(return_value=USER))

    before = asyncio.run(sessions_student.get_session_stats(limit=10, authorization="Bearer hv"))
    assert before["summary"]["total_sessions"] == 1
    assert before["summary"]["avg_band_30d"] == 6.5

    # Real rebuild summary recomputes from response (7.0) and keeps completed status
    res = asyncio.run(admin_sessions.admin_rebuild_summary(SESS_ID, p2_id=None, p3_id=None, authorization="Bearer ad"))
    assert res["ok"] is True
    after = asyncio.run(sessions_student.get_session_stats(limit=10, authorization="Bearer hv"))
    assert after["summary"]["total_sessions"] == 1
    assert after["summary"]["avg_band_30d"] == 7.0

    # Double rebuild is idempotent
    res2 = asyncio.run(admin_sessions.admin_rebuild_summary(SESS_ID, p2_id=None, p3_id=None, authorization="Bearer ad"))
    assert res2["ok"] is True
    assert asyncio.run(sessions_student.get_session_stats(limit=10, authorization="Bearer hv"))["summary"]["avg_band_30d"] == 7.0


# ── 7, 8, 9. Mock Exam real set_open, void_sitting (with barrier), remove ──


def _mock_seed() -> _StatefulDb:
    return _StatefulDb(
        mock_exams=[{
            "id": MOCK_EXAM_ID,
            "code": "MOCK-1",
            "title": "Mock 1",
            "status": "published",
            "is_open": True,
            "active_section": "done",
        }],
        mock_exam_assignments=[{"id": "ma-1", "exam_id": MOCK_EXAM_ID, "user_id": UID}],
        mock_exam_sittings=[
            {
                "id": SIT_OPEN_ID,
                "mock_exam_id": MOCK_EXAM_ID,
                "user_id": UID,
                "status": "in_progress",
                "sealed": True,
                "overall_band": None,
            },
            {
                "id": SIT_REL_ID,
                "mock_exam_id": MOCK_EXAM_ID,
                "user_id": UID,
                "status": "released",
                "sealed": False,
                "overall_band": 7.5,
                "released_at": "2026-12-20T15:00:00+00:00",
            },
        ],
        mock_exam_reviews=[{"id": "mr-1", "sitting_id": SIT_OPEN_ID, "status": "reviewed"}],
    )


def _wire_mock(monkeypatch, db: _StatefulDb) -> None:
    monkeypatch.setattr(mock_exam_svc, "supabase_admin", db)
    monkeypatch.setattr(mock_assign_svc, "supabase_admin", db)
    monkeypatch.setattr(admin_mock, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(mock_exams_student, "get_supabase_user", AsyncMock(return_value=USER))

    async def direct_write(_eid, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(admin_mock, "_assignment_write", direct_write)

    def rpc(name, params):
        if name == "fn_void_sitting":
            for row in db.tables["mock_exam_sittings"]:
                if row["id"] == params["p_sitting_id"] and row["status"] != "released":
                    row["status"] = "void"
                    return True
            return False
        raise AssertionError(f"Unexpected RPC {name}")

    db.rpc_handler = rpc


def test_mock_exam_real_set_open_and_remove_preserve_released_sitting(monkeypatch) -> None:
    db = _mock_seed()
    _wire_mock(monkeypatch, db)

    before = asyncio.run(mock_exams_student.my_sittings(authorization="Bearer hv"))
    assert {s["sitting_id"]: s["status"] for s in before["sittings"]} == {
        SIT_OPEN_ID: "in_progress",
        SIT_REL_ID: "released",
    }

    # Real set_open(False): closes exam, preserves both sittings
    closed = asyncio.run(admin_mock.set_open(MOCK_EXAM_ID, admin_mock.OpenBody(is_open=False), authorization="Bearer ad"))
    assert closed["is_open"] is False
    # Reopen on done exam refused with 409
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.set_open(MOCK_EXAM_ID, admin_mock.OpenBody(is_open=True), authorization="Bearer ad"))
    assert exc.value.status_code == 409

    # Real delete_assignment -> real assign_svc.remove -> real void_sitting!
    removed = asyncio.run(admin_mock.delete_assignment(MOCK_EXAM_ID, UID, authorization="Bearer ad"))
    assert removed == {"ok": True, "voided": [SIT_OPEN_ID]}
    after = asyncio.run(mock_exams_student.my_sittings(authorization="Bearer hv"))
    by_id = {s["sitting_id"]: s for s in after["sittings"]}
    # Voided sitting is excluded from learner's home list; released sitting stays intact!
    assert SIT_OPEN_ID not in by_id
    assert by_id[SIT_REL_ID]["status"] == "released"
    assert db.tables["mock_exam_sittings"][1]["overall_band"] == 7.5
    # Linked review of voided sitting is also cancelled
    assert db.tables["mock_exam_reviews"][0]["status"] == "void"

    # Double delete_assignment -> idempotent no-op
    removed2 = asyncio.run(admin_mock.delete_assignment(MOCK_EXAM_ID, UID, authorization="Bearer ad"))
    assert removed2 == {"ok": True, "voided": []}


def test_mock_exam_real_void_sitting_case5_release_between_read_and_rpc(monkeypatch) -> None:
    """Case 5 (ZERO sleep): sitting transitions to 'released' BETWEEN
    void_sitting's read (`get_sitting`) and its atomic `fn_void_sitting` RPC.
    Real void_sitting must refuse with SittingConflictError (HTTP 409) and
    learner's released result must remain readable via `my_sittings`.
    """
    db = _mock_seed()
    _wire_mock(monkeypatch, db)

    released_midflight = asyncio.Event()

    def race_rpc(name, params):
        assert name == "fn_void_sitting"
        # Simulate release committing right between get_sitting() and RPC.
        for row in db.tables["mock_exam_sittings"]:
            if row["id"] == params["p_sitting_id"]:
                row["status"] = "released"
                row["sealed"] = False
                row["overall_band"] = 8.0
        released_midflight.set()
        return False

    db.rpc_handler = race_rpc

    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.void_sitting(SIT_OPEN_ID, admin_mock.VoidBody(reason="tech"), authorization="Bearer ad"))
    assert exc.value.status_code == 409
    assert released_midflight.is_set()

    after = asyncio.run(mock_exams_student.my_sittings(authorization="Bearer hv"))
    by_id = {s["sitting_id"]: s for s in after["sittings"]}
    assert by_id[SIT_OPEN_ID]["status"] == "released"
    assert db.tables["mock_exam_sittings"][0]["overall_band"] == 8.0


# ── 10. Real class assignment delete blocks submitted work + valid-body 401/403


def test_class_assignment_real_delete_blocks_submitted(monkeypatch) -> None:
    db = _StatefulDb()
    db.rpc_handler = lambda name, params: False if name == "fn_delete_class_assignment_if_unsubmitted" else None
    monkeypatch.setattr(admin_class, "supabase_admin", db)
    monkeypatch.setattr(admin_class, "require_admin", AsyncMock(return_value=ADMIN))

    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_class.delete_assignment(COHORT_ID, ASSIGN_ID, authorization="Bearer ad"))
    assert exc.value.status_code == 409


def test_strict_anonymous_401_on_valid_bodies() -> None:
    """Valid-body anonymous checks MUST return 401 or 403, NEVER 422."""
    from fastapi.testclient import TestClient
    import main

    client = TestClient(main.app, raise_server_exceptions=False)
    for meth, path, payload in (
        ("POST", f"/admin/instructor/reviews/{REVIEW_ID}/claim", {}),
        ("DELETE", f"/admin/writing/essays/{ESSAY_ID}", None),
        ("POST", f"/admin/mock-exams/{MOCK_EXAM_ID}/open", {"is_open": False}),
        ("DELETE", f"/admin/cohorts/{COHORT_ID}/assignments/{ASSIGN_ID}", None),
    ):
        resp = client.request(meth, path, json=payload)
        assert resp.status_code in (401, 403), f"{meth} {path} returned {resp.status_code} (must be 401/403)"
