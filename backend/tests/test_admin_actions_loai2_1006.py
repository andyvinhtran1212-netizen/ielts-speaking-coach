"""Mục 1006 · D-1290 (loại 2): real-handler 4-case & read-access tests for all 35 `loai_2_mat_quyen_doc` routes.

Distinguishes **intended** visibility/access transitions (deleting an unsubmitted
assignment, `exam_only` reservation, archiving a cohort per spec 0030 FR-004,
soft-deleting a writing essay while preserving `writing_feedback`, closing/archiving
a mock exam, removing a single class membership, revoking a retake assignment
while keeping already-released sittings) from regressions that would hide or
destroy a learner's completed/in-progress result.

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import BackgroundTasks, HTTPException

import routers.admin_class_assignments as admin_class
import routers.admin_mock_exams as admin_mock
import routers.admin_reading as admin_reading
import routers.admin_writing as admin_writing
import routers.cohorts as cohorts
import routers.reading_student as reading_student
import services.mock_exam_assignment_service as mock_assign_svc
import services.mock_exam_service as mock_exam_svc

UID = "00000000-0000-0000-0000-000000000001"
SID = "00000000-0000-0000-0000-000000000002"
CID = "00000000-0000-0000-0000-000000000003"
CID2 = "00000000-0000-0000-0000-000000000033"
AID = "00000000-0000-0000-0000-000000000004"
EID = "00000000-0000-0000-0000-000000000005"
ESSAY_ID = "00000000-0000-0000-0000-000000000006"
ADMIN = {"id": "00000000-0000-0000-0000-000000000099", "email": "admin@example.test", "role": "admin"}


@dataclass(frozen=True)
class _LearnerSnapshot:
    attempt_count: int
    score_or_band: float | None
    class_ledger_count: int
    submitted_at: str | None
    late_label: bool


# Complete 35-route inventory from 1006-bang.tsv (`loai == loai_2_mat_quyen_doc`).
# Tuple: (method, path, classification)
LOAI2_ROUTES: list[tuple[str, str, str]] = [
    ("DELETE", "/api/admin/cohorts/{cohort_id}/assignments/{assignment_id}", "intended_unsubmitted_only"),
    ("POST", "/api/admin/mock-exams", "intended_exam_lifecycle"),
    ("POST", "/api/admin/mock-exams/sittings/{sitting_id}/retest", "covered_part2_exec"),
    ("POST", "/api/admin/mock-exams/sittings/{sitting_id}/retest-flags", "covered_part2_exec"),
    ("POST", "/api/admin/mock-exams/sittings/{sitting_id}/writing-not-applicable", "covered_part2_exec"),
    ("POST", "/api/admin/mock-exams/writing/essays/{essay_id}/skip-grading", "intended_short_pending_only"),
    ("PATCH", "/api/admin/mock-exams/{exam_id}", "intended_exam_lifecycle"),
    ("POST", "/api/admin/mock-exams/{exam_id}/advance", "intended_exam_lifecycle"),
    ("POST", "/api/admin/mock-exams/{exam_id}/assignments", "intended_exam_lifecycle"),
    ("DELETE", "/api/admin/mock-exams/{exam_id}/assignments/{student_id}", "intended_revoke_non_terminal_only"),
    ("PATCH", "/api/admin/mock-exams/{exam_id}/audience", "covered_part2_exec"),
    ("POST", "/api/admin/mock-exams/{exam_id}/open", "intended_exam_lifecycle"),
    ("POST", "/api/admin/mock-exams/{exam_id}/schedule", "covered_part2_exec"),
    ("POST", "/api/admin/mock-exams/{exam_id}/writing/promote", "intended_idempotent_backfill"),
    ("POST", "/api/admin/reading/content/tests/{test_id}/exam-only", "approved_exception_exam_only"),
    ("POST", "/api/admin/writing/essays", "intended_admin_submit"),
    ("DELETE", "/api/admin/writing/essays/{essay_id}", "intended_soft_delete_keeps_feedback"),
    ("PATCH", "/api/admin/writing/essays/{essay_id}/instructor-note", "intended_sibling_note_only"),
    ("POST", "/api/admin/writing/essays/{essay_id}/review-start", "intended_review_timestamp_only"),
    ("POST", "/api/admin/writing/extract-text", "covered_part3_exec"),
    ("DELETE", "/api/admin/writing/assignments/{assignment_id}", "covered_part3_exec"),
    ("POST", "/api/admin/writing/prompts", "covered_part3_exec"),
    ("POST", "/api/admin/writing/prompts/discard-image", "covered_part3_exec"),
    ("POST", "/api/admin/writing/prompts/upload-image", "covered_part3_exec"),
    ("DELETE", "/api/admin/writing/prompts/{prompt_id}", "covered_part3_exec"),
    ("PATCH", "/api/admin/writing/prompts/{prompt_id}", "covered_part3_exec"),
    ("PATCH", "/api/admin/writing/prompts/{prompt_id}/analysis", "covered_part3_exec"),
    ("POST", "/api/admin/writing/prompts/{prompt_id}/reanalyze", "covered_part3_exec"),
    ("POST", "/api/admin/cohorts", "intended_cohort_lifecycle"),
    ("PATCH", "/api/admin/cohorts/{cohort_id}", "approved_exception_cohort_archive_0030"),
    ("POST", "/api/admin/cohorts/{cohort_id}/members", "covered_part2_exec"),
    ("DELETE", "/api/admin/cohorts/{cohort_id}/members/{user_id}", "intended_code_roster_removal"),
    ("POST", "/api/admin/cohorts/{cohort_id}/students", "intended_cohort_lifecycle"),
    ("POST", "/api/admin/cohorts/{cohort_id}/students/bulk", "covered_part2_exec"),
    ("DELETE", "/api/admin/cohorts/{cohort_id}/students/{student_id}", "intended_single_class_removal"),
]


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_FakeDb", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters = []
        self._limit = None

    def select(self, *_a, **_k):
        self._op = "select"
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

    def eq(self, k, v):
        self._filters.append(lambda r: r.get(k) == v)
        return self

    def neq(self, k, v):
        self._filters.append(lambda r: r.get(k) != v)
        return self

    def in_(self, k, vals):
        s = set(vals)
        self._filters.append(lambda r: r.get(k) in s)
        return self

    @property
    def not_(self):
        parent = self

        class _Neg:
            def in_(self, k, vals):
                s = set(vals)
                parent._filters.append(lambda r: r.get(k) not in s)
                return parent

        return _Neg()

    def is_(self, k, v):
        if v == "null":
            self._filters.append(lambda r: r.get(k) is None)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        return all(fn(row) for fn in self._filters)

    def execute(self):
        if self._table in self._db.fail_tables.get(self._op, set()):
            raise RuntimeError(f"db {self._op} failure on {self._table}")
        if self._db.on_exec:
            self._db.on_exec(self._op, self._table)
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            matched = [dict(r) for r in rows if self._matches(r)]
            return _Res(matched[: self._limit] if self._limit is not None else matched)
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


class _FakeDb:
    def __init__(self, **tables):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.fail_tables: dict[str, set[str]] = {}
        self.rpc_handler = None
        self.on_exec = None
        self.events: list[tuple[str, str]] = []

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        if self.rpc_handler is None:
            raise AssertionError(f"Unexpected RPC {name}")
        return SimpleNamespace(execute=lambda: _Res(self.rpc_handler(name, params)))


def _patch_admin(monkeypatch, module):
    monkeypatch.setattr(module, "require_admin", AsyncMock(return_value=ADMIN))


# ── 0. Complete 35/35 mount & classification check ─────────────────────────


def test_all_35_loai2_routes_are_mounted_and_classified() -> None:
    import routers.admin_writing_assignments as admin_wa
    import routers.admin_writing_prompts as admin_wp

    mounted = set()
    for mod in (admin_class, admin_mock, admin_reading, admin_writing, admin_wa, admin_wp, cohorts):
        router = getattr(mod, "router", None)
        if router is None:
            continue
        for route in getattr(router, "routes", []):
            methods = getattr(route, "methods", None) or set()
            path = getattr(route, "path", None)
            if not path:
                continue
            for method in methods:
                mounted.add((method, path))
                if path.startswith("/admin/"):
                    mounted.add((method, "/api" + path))
    assert len(LOAI2_ROUTES) == 35
    missing = [(m, p) for m, p, _cls in LOAI2_ROUTES if (m, p) not in mounted]
    assert not missing, f"Unmounted loai_2 routes: {missing}"


# ── 1. DELETE /admin/cohorts/{cohort_id}/assignments/{assignment_id} ───────


def test_delete_class_assignment_protects_submitted_work(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_class)
    db = _FakeDb()
    state = {"status": "unsubmitted"}

    def rpc(name, params):
        assert name == "fn_delete_class_assignment_if_unsubmitted"
        assert params == {"p_assignment_id": AID, "p_cohort_id": CID}
        if state["status"] == "unsubmitted":
            state["status"] = "deleted"
            return True
        if state["status"] == "deleted":
            return None
        if state["status"] == "submitted":
            return False
        if state["status"] == "vocab_partial":
            raise RuntimeError("cannot delete assignment item with advanced vocabulary evidence")
        raise RuntimeError("rpc outage")

    db.rpc_handler = rpc
    monkeypatch.setattr(admin_class, "supabase_admin", db)

    # Case 1: unsubmitted deletes cleanly
    asyncio.run(admin_class.delete_assignment(CID, AID, authorization="Bearer t"))
    # Case 2: repeat returns 404 (idempotent)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_class.delete_assignment(CID, AID, authorization="Bearer t"))
    assert exc.value.status_code == 404
    # Case 3: submitted returns 409 — learner result preserved
    state["status"] = "submitted"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_class.delete_assignment(CID, AID, authorization="Bearer t"))
    assert exc.value.status_code == 409
    # Case 4: partial vocab evidence (mig 263) returns 409; unexpected error returns 500
    state["status"] = "vocab_partial"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_class.delete_assignment(CID, AID, authorization="Bearer t"))
    assert exc.value.status_code == 409
    state["status"] = "boom"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_class.delete_assignment(CID, AID, authorization="Bearer t"))
    assert exc.value.status_code == 500


# ── 2. POST /admin/reading/content/tests/{test_id}/exam-only (exception) ──


def test_reading_exam_only_is_approved_exception_and_keeps_old_attempts(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_reading)
    db = _FakeDb(
        reading_tests=[{
            "id": "rt-uuid-1",
            "test_id": "AVR-READ-SYN",
            "exam_only": False,
            "is_public": True,
            "policy_revision": 1,
        }],
        reading_test_attempts=[{
            "id": "att-1",
            "user_id": UID,
            "test_id": "rt-uuid-1",
            "status": "completed",
            "score": 30,
        }],
    )
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    import services.mock_paper_policy as paper_policy

    calls = {"fail": False}

    def fake_mutate(_db, skill, paper_id, patch, actor_id, expected_revision=None):
        assert skill == "reading" and paper_id == "rt-uuid-1"
        if calls["fail"]:
            raise HTTPException(500, "policy down")
        row = db.tables["reading_tests"][0]
        row["exam_only"] = bool(patch["exam_only"])
        row["is_public"] = not row["exam_only"]
        row["policy_revision"] += 1
        return dict(row)

    monkeypatch.setattr(paper_policy, "mutate", fake_mutate)

    # Case 1: success toggles exam_only=True (hides from public practice)
    out = asyncio.run(
        admin_reading.admin_set_reading_exam_only("AVR-READ-SYN", {"exam_only": True}, authorization="Bearer t")
    )
    assert out["exam_only"] is True
    assert reading_student._test_is_public(db.tables["reading_tests"][0]) is False
    # Historical learner attempt stays untouched
    assert db.tables["reading_test_attempts"][0]["score"] == 30
    # Case 2: repeat is idempotent
    out2 = asyncio.run(
        admin_reading.admin_set_reading_exam_only("AVR-READ-SYN", {"exam_only": True}, authorization="Bearer t")
    )
    assert out2["exam_only"] is True
    # Case 3: failure preserves current row
    calls["fail"] = True
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            admin_reading.admin_set_reading_exam_only("AVR-READ-SYN", {"exam_only": False}, authorization="Bearer t")
        )
    assert exc.value.status_code == 500
    assert db.tables["reading_tests"][0]["exam_only"] is True
    # Case 4: missing test returns 404
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_reading.admin_set_reading_exam_only("MISSING", {"exam_only": True}, authorization="Bearer t"))
    assert exc.value.status_code == 404


# ── 3. Cohorts routes (create, archive/patch, remove member, assign/remove student)


def test_create_cohort_four_cases(monkeypatch) -> None:
    _patch_admin(monkeypatch, cohorts)
    db = _FakeDb(cohorts=[])
    monkeypatch.setattr(cohorts, "supabase_admin", db)
    body = cohorts.CohortCreateRequest(name="Class A", code_prefix="CA")

    # Case 1: success
    created = asyncio.run(cohorts.create_cohort(body, authorization="Bearer t"))
    assert created["is_active"] is True
    # Case 2: repeat creates a second row without mutating the first
    created2 = asyncio.run(cohorts.create_cohort(body, authorization="Bearer t"))
    assert created2["id"] != created["id"]
    # Case 3: DB failure raises 500 cleanly
    db.fail_tables["insert"] = {"cohorts"}
    with pytest.raises(HTTPException) as exc:
        asyncio.run(cohorts.create_cohort(body, authorization="Bearer t"))
    assert exc.value.status_code == 500
    # Case 4: empty DB response raises 500
    db.fail_tables.clear()
    monkeypatch.setattr(cohorts, "supabase_admin", _FakeDb(cohorts=[]))
    monkeypatch.setattr(
        cohorts.supabase_admin,
        "table",
        lambda _n: SimpleNamespace(insert=lambda _p: SimpleNamespace(execute=lambda: _Res([]))),
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(cohorts.create_cohort(body, authorization="Bearer t"))
    assert exc.value.status_code == 500


def test_update_cohort_archive_is_approved_0030_exception_and_keeps_results(monkeypatch) -> None:
    _patch_admin(monkeypatch, cohorts)
    db = _FakeDb(
        cohorts=[{"id": CID, "name": "Class A", "is_active": True}],
        class_assignments=[{"id": AID, "cohort_id": CID, "submitted_at": "2026-12-20T09:00:00Z"}],
    )
    monkeypatch.setattr(cohorts, "supabase_admin", db)
    state = {"fail_rpc": False, "audit_count": 0}

    def rpc(name, params):
        if state["fail_rpc"]:
            raise RuntimeError("archive rpc failed")
        row = db.tables["cohorts"][0]
        zero_counts = {
            "active_members": 0,
            "open_writing_gives": 0,
            "open_class_items": 0,
            "unused_class_codes": 0,
        }
        if name == "fn_archive_cohort":
            changed = row["is_active"] is True
            row["is_active"] = False
            if changed:
                state["audit_count"] += 1
                return {"status": "archived", "counts": zero_counts, "legacy_upgrade": False}
            return {"status": "already_archived"}
        if name == "fn_restore_cohort":
            changed = row["is_active"] is False
            row["is_active"] = True
            return {"status": "restored", "was_legacy": False} if changed else {"status": "not_archived"}
        raise AssertionError(name)

    db.rpc_handler = rpc
    monkeypatch.setattr(cohorts.class_archive_service, "raise_if_cohort_archived", lambda _e: None)

    # Case 1: archive success — keeps historical assignment submission intact
    out = asyncio.run(
        cohorts.update_cohort(CID, cohorts.CohortPatchRequest(is_active=False), authorization="Bearer t")
    )
    assert out["is_active"] is False
    assert db.tables["class_assignments"][0]["submitted_at"] == "2026-12-20T09:00:00Z"
    # Case 2: repeat archive writes no duplicate audit row
    asyncio.run(cohorts.update_cohort(CID, cohorts.CohortPatchRequest(is_active=False), authorization="Bearer t"))
    assert state["audit_count"] == 1
    # Case 3: RPC failure leaves cohort state untouched
    state["fail_rpc"] = True
    with pytest.raises(HTTPException) as exc:
        asyncio.run(cohorts.update_cohort(CID, cohorts.CohortPatchRequest(is_active=True), authorization="Bearer t"))
    assert exc.value.status_code == 500
    assert db.tables["cohorts"][0]["is_active"] is False
    # Case 4: combining lifecycle + instructor_id is rejected before any write
    state["fail_rpc"] = False
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            cohorts.update_cohort(
                CID,
                cohorts.CohortPatchRequest(is_active=True, instructor_id=UID),
                authorization="Bearer t",
            )
        )
    assert exc.value.status_code == 422


def test_remove_cohort_member_deactivates_only_cohort_codes(monkeypatch) -> None:
    _patch_admin(monkeypatch, cohorts)
    db = _FakeDb(
        access_codes=[{"id": "code-1", "cohort_id": CID}, {"id": "code-2", "cohort_id": CID2}],
        user_code_assignments=[
            {"id": "uca-1", "code_id": "code-1", "user_id": UID, "is_active": True},
            {"id": "uca-2", "code_id": "code-2", "user_id": UID, "is_active": True},
        ],
    )
    monkeypatch.setattr(cohorts, "supabase_admin", db)

    # Case 1: success deactivates only cohort 1's code
    asyncio.run(cohorts.remove_cohort_member(CID, UID, authorization="Bearer t"))
    assert db.tables["user_code_assignments"][0]["is_active"] is False
    assert db.tables["user_code_assignments"][1]["is_active"] is True
    # Case 2: repeat is idempotent no-op
    asyncio.run(cohorts.remove_cohort_member(CID, UID, authorization="Bearer t"))
    assert db.tables["user_code_assignments"][1]["is_active"] is True
    # Case 3: cohort with no codes is clean no-op
    asyncio.run(cohorts.remove_cohort_member("no-codes-cohort", UID, authorization="Bearer t"))
    # Case 4: DB update failure raises 500 and leaves row untouched
    db.tables["user_code_assignments"][0]["is_active"] = True
    db.fail_tables["update"] = {"user_code_assignments"}
    with pytest.raises(HTTPException) as exc:
        asyncio.run(cohorts.remove_cohort_member(CID, UID, authorization="Bearer t"))
    assert exc.value.status_code == 500
    assert db.tables["user_code_assignments"][0]["is_active"] is True


def test_assign_and_remove_student_keep_other_classes(monkeypatch) -> None:
    _patch_admin(monkeypatch, cohorts)
    db = _FakeDb(
        cohorts=[
            {"id": CID, "is_active": True, "archived_at": None},
            {"id": CID2, "is_active": False, "archived_at": "2026-12-01T00:00:00Z"},
        ],
        students=[{"id": SID, "archived_at": None}],
    )
    memberships = {(CID2, SID)}
    state = {"fail_add": False, "fail_remove": False}
    monkeypatch.setattr(cohorts, "supabase_admin", db)
    monkeypatch.setattr(
        cohorts,
        "add_student",
        lambda _db, *, student_id, cohort_id, added_by=None: (
            (_ for _ in ()).throw(RuntimeError("add down"))
            if state["fail_add"]
            else memberships.add((cohort_id, student_id))
        ),
    )
    monkeypatch.setattr(
        cohorts,
        "remove_student",
        lambda _db, *, student_id, cohort_id: (
            (_ for _ in ()).throw(RuntimeError("rm down"))
            if state["fail_remove"]
            else memberships.discard((cohort_id, student_id))
        ),
    )
    monkeypatch.setattr(cohorts, "safe_backfill_late_joiner", AsyncMock(return_value={"backfilled": 0}))

    # assign: success, repeat, archived cohort refused, DB failure -> 500
    out = asyncio.run(
        cohorts.assign_student_to_cohort(CID, cohorts.AssignStudentRequest(student_id=SID), authorization="Bearer t")
    )
    assert out["ok"] is True and (CID, SID) in memberships and (CID2, SID) in memberships
    asyncio.run(
        cohorts.assign_student_to_cohort(CID, cohorts.AssignStudentRequest(student_id=SID), authorization="Bearer t")
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            cohorts.assign_student_to_cohort(CID2, cohorts.AssignStudentRequest(student_id=SID), authorization="Bearer t")
        )
    assert exc.value.status_code == 409
    state["fail_add"] = True
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            cohorts.assign_student_to_cohort(CID, cohorts.AssignStudentRequest(student_id=SID), authorization="Bearer t")
        )
    assert exc.value.status_code == 500

    # remove: success keeps other class, repeat ok, failure -> 500 keeps membership
    asyncio.run(cohorts.remove_student_from_cohort(CID, SID, authorization="Bearer t"))
    assert (CID, SID) not in memberships and (CID2, SID) in memberships
    asyncio.run(cohorts.remove_student_from_cohort(CID, SID, authorization="Bearer t"))
    state["fail_remove"] = True
    with pytest.raises(HTTPException) as exc:
        asyncio.run(cohorts.remove_student_from_cohort(CID2, SID, authorization="Bearer t"))
    assert exc.value.status_code == 500
    assert (CID2, SID) in memberships


# ── 4. Admin Writing (create, delete soft, instructor-note, review-start) ──


def test_admin_writing_create_essay_four_cases(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_writing)
    perms = {"val": ["writing"]}
    svc_state = {"fail": False, "created": 0}
    monkeypatch.setattr(admin_writing, "get_student_access_code_permissions", lambda _sid: perms["val"])
    monkeypatch.setattr(admin_writing, "has_writing_permission", lambda p: "writing" in p)
    monkeypatch.setattr(admin_writing, "student_has_writing_assignment", lambda _sid: False)
    monkeypatch.setattr(admin_writing.essay_service, "_bg_grade_essay", lambda *_a, **_k: None)

    def fake_create(data, admin_id):
        if svc_state["fail"]:
            raise RuntimeError("create down")
        svc_state["created"] += 1
        return {
            "essay_id": f"e-{svc_state['created']}",
            "job_id": f"j-{svc_state['created']}",
            "status": "pending",
            "estimated_seconds": 30,
        }

    monkeypatch.setattr(admin_writing.essay_service, "create_essay_with_job", fake_create)
    valid = admin_writing.CreateEssayRequest(
        student_id=UUID(SID),
        task_type="task2",
        prompt_text="Discuss both views on urban transport.",
        essay_text=" ".join(["word"] * 260),
        analysis_level=3,
        grading_tier="standard",
    )

    # Case 1: success queues BG task
    bg = BackgroundTasks()
    out = asyncio.run(admin_writing.create_essay(valid, bg, authorization="Bearer t"))
    assert out["essay_id"] == "e-1" and len(bg.tasks) == 1
    # Case 2: quick tier rejected with 400
    bad_tier = valid.model_copy(update={"grading_tier": "quick"})
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.create_essay(bad_tier, BackgroundTasks(), authorization="Bearer t"))
    assert exc.value.status_code == 400
    # Case 3: student without writing permission rejected with 403
    perms["val"] = []
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.create_essay(valid, BackgroundTasks(), authorization="Bearer t"))
    assert exc.value.status_code == 403
    # Case 4: service failure propagates without hiding
    perms["val"] = ["writing"]
    svc_state["fail"] = True
    with pytest.raises(RuntimeError):
        asyncio.run(admin_writing.create_essay(valid, BackgroundTasks(), authorization="Bearer t"))


def test_admin_writing_soft_delete_preserves_feedback_row(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_writing)
    db = _FakeDb(
        writing_essays=[{"id": ESSAY_ID, "student_id": SID, "status": "delivered", "deleted_at": None}],
        writing_feedback=[{"id": "fb-1", "essay_id": ESSAY_ID, "overall_band": 7.0}],
    )
    monkeypatch.setattr(admin_writing, "supabase_admin", db)

    # Case 1: soft-delete sets deleted_at and keeps writing_feedback intact
    asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer t"))
    assert db.tables["writing_essays"][0]["deleted_at"] is not None
    assert db.tables["writing_feedback"][0]["overall_band"] == 7.0
    # Case 2: repeat returns 404 (idempotent)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer t"))
    assert exc.value.status_code == 404
    # Case 3: missing returns 404
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.delete_essay(UUID(AID), authorization="Bearer t"))
    assert exc.value.status_code == 404
    # Case 4: DB failure preserves live row
    db.tables["writing_essays"][0]["deleted_at"] = None
    db.fail_tables["update"] = {"writing_essays"}
    with pytest.raises(RuntimeError):
        asyncio.run(admin_writing.delete_essay(UUID(ESSAY_ID), authorization="Bearer t"))
    assert db.tables["writing_essays"][0]["deleted_at"] is None


def test_admin_writing_instructor_note_and_review_start(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_writing)
    db = _FakeDb(
        writing_essays=[{
            "id": ESSAY_ID,
            "status": "delivered",
            "overall_band": 7.0,
            "instructor_note": "",
        }]
    )
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    monkeypatch.setattr(admin_writing, "_fetch_status_or_404", lambda _eid: db.tables["writing_essays"][0]["status"])

    # instructor-note: success, repeat, pending->409, DB error->500
    body = admin_writing.InstructorNoteUpdate(instructor_note="Good structure.")
    out = asyncio.run(admin_writing.update_instructor_note(UUID(ESSAY_ID), body, authorization="Bearer t"))
    assert out["instructor_note"] == "Good structure."
    assert db.tables["writing_essays"][0]["overall_band"] == 7.0
    asyncio.run(admin_writing.update_instructor_note(UUID(ESSAY_ID), body, authorization="Bearer t"))
    db.tables["writing_essays"][0]["status"] = "pending"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.update_instructor_note(UUID(ESSAY_ID), body, authorization="Bearer t"))
    assert exc.value.status_code == 409
    db.tables["writing_essays"][0]["status"] = "delivered"
    db.fail_tables["update"] = {"writing_essays"}
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_writing.update_instructor_note(UUID(ESSAY_ID), body, authorization="Bearer t"))
    assert exc.value.status_code == 500

    # review-start: success, repeat idempotent, service error propagates
    calls = {"n": 0, "fail": False}

    def fake_review_start(eid):
        if calls["fail"]:
            raise RuntimeError("review start down")
        calls["n"] += 1
        return {"essay_id": eid, "admin_review_started_at": "2026-12-25T10:00:00Z"}

    monkeypatch.setattr(admin_writing.essay_service, "mark_admin_review_started", fake_review_start)
    r1 = asyncio.run(admin_writing.mark_essay_review_start(UUID(ESSAY_ID), authorization="Bearer t"))
    r2 = asyncio.run(admin_writing.mark_essay_review_start(UUID(ESSAY_ID), authorization="Bearer t"))
    assert r1 == r2 and calls["n"] == 2
    calls["fail"] = True
    with pytest.raises(RuntimeError):
        asyncio.run(admin_writing.mark_essay_review_start(UUID(ESSAY_ID), authorization="Bearer t"))


# ── 5. Admin Mock Exams (8 chua_chay routes) ──────────────────────────────


def test_mock_exam_create_update_open_advance_keep_released_sittings(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_mock)
    monkeypatch.setattr(admin_mock, "_require_445_flag", lambda _p: None)
    db = _FakeDb(
        mock_exams=[{
            "id": EID,
            "exam_code": "M1",
            "status": "published",
            "is_open": True,
            "active_section": "done",
        }],
        mock_exam_sittings=[{
            "id": "sit-rel",
            "mock_exam_id": EID,
            "user_id": UID,
            "status": "released",
            "overall_band": 7.5,
        }],
    )
    monkeypatch.setattr(mock_exam_svc, "supabase_admin", db)

    async def fake_assign_write(_eid, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(admin_mock, "_assignment_write", fake_assign_write)

    # create_exam
    create_state = {"mode": "ok"}

    def fake_create_exam(payload, _admin_id):
        if create_state["mode"] == "dup":
            raise mock_exam_svc.DuplicateExamCodeError("dup")
        if create_state["mode"] == "bad":
            raise ValueError("bad")
        return {"id": EID, "code": payload.get("code", "M1"), "status": "draft"}

    monkeypatch.setattr(mock_exam_svc, "admin_create_exam", fake_create_exam)
    req_create = admin_mock.ExamCreate(code="M2", title="Mock 2")
    assert asyncio.run(admin_mock.create_exam(req_create, authorization="Bearer t"))["id"] == EID
    create_state["mode"] = "dup"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.create_exam(req_create, authorization="Bearer t"))
    assert exc.value.status_code == 409
    create_state["mode"] = "bad"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.create_exam(req_create, authorization="Bearer t"))
    assert exc.value.status_code == 400

    # update_exam (archive preserves released sitting)
    upd_state = {"mode": "ok"}

    def fake_update_exam(eid, patch, _admin_id):
        if upd_state["mode"] == "404":
            raise mock_exam_svc.NotFoundError("missing")
        if upd_state["mode"] == "400":
            raise ValueError("invalid")
        db.tables["mock_exams"][0].update(patch)
        return dict(db.tables["mock_exams"][0])

    monkeypatch.setattr(mock_exam_svc, "admin_update_exam", fake_update_exam)
    out = asyncio.run(
        admin_mock.update_exam(EID, admin_mock.ExamPatch(status="archived"), authorization="Bearer t")
    )
    assert out["status"] == "archived"
    assert db.tables["mock_exam_sittings"][0]["status"] == "released"
    assert db.tables["mock_exam_sittings"][0]["overall_band"] == 7.5
    upd_state["mode"] = "404"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.update_exam(EID, admin_mock.ExamPatch(status="archived"), authorization="Bearer t"))
    assert exc.value.status_code == 404
    upd_state["mode"] = "400"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.update_exam(EID, admin_mock.ExamPatch(status="archived"), authorization="Bearer t"))
    assert exc.value.status_code == 400

    # set_open: closing works from done; reopening done is refused with 409
    db.tables["mock_exams"][0]["status"] = "published"
    monkeypatch.setattr(mock_exam_svc, "get_published_exam_by_id", lambda _eid: db.tables["mock_exams"][0])
    closed = asyncio.run(admin_mock.set_open(EID, admin_mock.OpenBody(is_open=False), authorization="Bearer t"))
    assert closed["is_open"] is False
    closed2 = asyncio.run(admin_mock.set_open(EID, admin_mock.OpenBody(is_open=False), authorization="Bearer t"))
    assert closed2["is_open"] is False
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.set_open(EID, admin_mock.OpenBody(is_open=True), authorization="Bearer t"))
    assert exc.value.status_code == 409
    assert db.tables["mock_exam_sittings"][0]["status"] == "released"

    # advance_section
    adv_state = {"mode": "ok"}

    def fake_advance(_eid, _admin_id, _from):
        if adv_state["mode"] == "404":
            raise mock_exam_svc.NotFoundError("missing")
        if adv_state["mode"] == "409":
            raise mock_exam_svc.SittingConflictError("conflict")
        if adv_state["mode"] == "503":
            raise mock_exam_svc.MockExamError("down")
        return {"ok": True, "active_section": "listening"}

    monkeypatch.setattr(mock_exam_svc, "advance_section", fake_advance)
    adv_body = admin_mock.AdvanceBody(from_section="not_started")
    assert asyncio.run(admin_mock.advance_section(EID, adv_body, authorization="Bearer t"))["ok"] is True
    for mode, expected in (("404", 404), ("409", 409), ("503", 503)):
        adv_state["mode"] = mode
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_mock.advance_section(EID, adv_body, authorization="Bearer t"))
        assert exc.value.status_code == expected


def test_mock_exam_assignments_delete_keeps_released_sitting_and_deletes_first(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_mock)
    db = _FakeDb(
        mock_exam_assignments=[{"id": "asg-1", "exam_id": EID, "user_id": UID}],
        mock_exam_sittings=[
            {"id": "sit-open", "mock_exam_id": EID, "user_id": UID, "status": "in_progress"},
            {"id": "sit-rel", "mock_exam_id": EID, "user_id": UID, "status": "released", "overall_band": 7.0},
        ],
    )
    monkeypatch.setattr(mock_assign_svc, "supabase_admin", db)
    monkeypatch.setattr(
        mock_exam_svc,
        "void_sitting",
        lambda sid, _admin_id, reason="": db.tables["mock_exam_sittings"].__setitem__(
            next(i for i, r in enumerate(db.tables["mock_exam_sittings"]) if r["id"] == sid),
            {**next(r for r in db.tables["mock_exam_sittings"] if r["id"] == sid), "status": "void"},
        ),
    )

    async def fake_assign_write(_eid, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(admin_mock, "_assignment_write", fake_assign_write)

    # Record exact operation ordering: assignment DELETE must precede sitting scan.
    db.on_exec = lambda op, tbl: db.events.append((op, tbl))
    out = asyncio.run(admin_mock.delete_assignment(EID, UID, authorization="Bearer t"))
    assert out == {"ok": True, "voided": ["sit-open"]}
    statuses = {r["id"]: r["status"] for r in db.tables["mock_exam_sittings"]}
    assert statuses["sit-open"] == "void"
    assert statuses["sit-rel"] == "released"
    del_idx = db.events.index(("delete", "mock_exam_assignments"))
    scan_idx = db.events.index(("select", "mock_exam_sittings"))
    assert del_idx < scan_idx
    # Repeat is clean no-op
    out2 = asyncio.run(admin_mock.delete_assignment(EID, UID, authorization="Bearer t"))
    assert out2 == {"ok": True, "voided": []}
    # RevocationError maps to 409
    monkeypatch.setattr(
        mock_assign_svc,
        "remove",
        lambda *_a, **_k: (_ for _ in ()).throw(mock_assign_svc.RevocationError("sitting survived")),
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.delete_assignment(EID, UID, authorization="Bearer t"))
    assert exc.value.status_code == 409

    # create_assignments: success, repeat idempotent, InvalidWindowError -> 400
    a_state = {"mode": "ok"}

    def fake_assign(_eid, rows, **_k):
        if a_state["mode"] == "bad":
            raise mock_assign_svc.InvalidWindowError("bad window")
        return {"ok": True, "count": len(rows)}

    monkeypatch.setattr(mock_assign_svc, "assign", fake_assign)
    req_assign = admin_mock.AssignBody(
        assignments=[{
            "user_id": UID,
            "skills": ["reading"],
            "opens_at": "2026-12-26T00:00:00Z",
            "closes_at": "2026-12-27T00:00:00Z",
        }]
    )
    assert asyncio.run(admin_mock.create_assignments(EID, req_assign, authorization="Bearer t"))["count"] == 1
    assert asyncio.run(admin_mock.create_assignments(EID, req_assign, authorization="Bearer t"))["count"] == 1
    a_state["mode"] = "bad"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.create_assignments(EID, req_assign, authorization="Bearer t"))
    assert exc.value.status_code == 400


def test_mock_exam_skip_writing_grading_and_promote_writing(monkeypatch) -> None:
    _patch_admin(monkeypatch, admin_mock)
    db = _FakeDb(
        writing_essays=[{
            "id": ESSAY_ID,
            "sitting_id": "sit-1",
            "status": "pending",
            "task_type": "task_1",
            "essay_text": "Too short.",
            "word_count": 2,
            "grading_skipped_at": None,
        }]
    )
    monkeypatch.setattr(mock_exam_svc, "supabase_admin", db)

    # skip-grading: success, repeat -> 409, not-found -> 404, non-mock -> 409
    out = asyncio.run(admin_mock.skip_writing_grading(ESSAY_ID, authorization="Bearer t"))
    assert out["essay_id"] == ESSAY_ID and db.tables["writing_essays"][0]["grading_skipped_at"] is not None
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.skip_writing_grading(ESSAY_ID, authorization="Bearer t"))
    assert exc.value.status_code == 409
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.skip_writing_grading("missing-id", authorization="Bearer t"))
    assert exc.value.status_code == 404
    db.tables["writing_essays"][0]["sitting_id"] = None
    db.tables["writing_essays"][0]["grading_skipped_at"] = None
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_mock.skip_writing_grading(ESSAY_ID, authorization="Bearer t"))
    assert exc.value.status_code == 409

    # promote_writing: success, repeat idempotent, empty exam, error propagates
    p_state = {"mode": "ok"}

    async def fake_promote(eid):
        if p_state["mode"] == "boom":
            raise RuntimeError("promote down")
        if p_state["mode"] == "empty":
            return {"exam_id": eid, "promoted": 0}
        return {"exam_id": eid, "promoted": 1}

    monkeypatch.setattr(admin_mock, "_writing_promote", fake_promote)
    assert asyncio.run(admin_mock.promote_writing(EID, authorization="Bearer t"))["promoted"] == 1
    assert asyncio.run(admin_mock.promote_writing(EID, authorization="Bearer t"))["promoted"] == 1
    p_state["mode"] = "empty"
    assert asyncio.run(admin_mock.promote_writing(EID, authorization="Bearer t"))["promoted"] == 0
    p_state["mode"] = "boom"
    with pytest.raises(RuntimeError):
        asyncio.run(admin_mock.promote_writing(EID, authorization="Bearer t"))
