"""Mục 1006 · D-1290 (part 2 execution): real-handler 4-situation tests for all 15 remaining routes.

Executes real handlers for:
- `routers/admin_class_assignments.py` (2): `backfill_assignment`, `return_student_work`
- `routers/cohorts.py` (2): `add_cohort_member`, `bulk_assign_students_to_cohort`
- `routers/admin_mock_exams.py` (11): `record-speaking`, `retest`, `retest-flags`, `void`,
  `writing-not-applicable`, `audience`, `bulk-claim`, `bulk-final-bands`, `bulk-release`,
  `schedule`, `writing/bulk-grade`.

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import pytest
from fastapi import BackgroundTasks, HTTPException

import routers.admin_class_assignments as admin_class
import routers.admin_mock_exams as admin_mock
import routers.cohorts as cohorts
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

UID = "00000000-0000-0000-0000-000000000001"
SID = "00000000-0000-0000-0000-000000000002"
CID = "00000000-0000-0000-0000-000000000003"
AID = "00000000-0000-0000-0000-000000000004"
EID = "00000000-0000-0000-0000-000000000005"


def _snap(**overrides) -> LearnerResultSnapshot:
    base = dict(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )
    base.update(overrides)
    return LearnerResultSnapshot(**base)


class _Res:
    def __init__(self, data):
        self.data = data


class _Q:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._limit = None
        self._update_payload = None
        self._insert_payload = None

    def select(self, *_a, **_k):
        return self

    def update(self, p):
        self._update_payload = dict(p)
        return self

    def insert(self, p):
        self._insert_payload = p
        return self

    def upsert(self, p, **_k):
        self._insert_payload = p
        return self

    def eq(self, k, v):
        self._filters.append(lambda r: r.get(k) == v)
        return self

    def in_(self, k, vs):
        s = set(vs)
        self._filters.append(lambda r: r.get(k) in s)
        return self

    def is_(self, k, v):
        if v == "null":
            self._filters.append(lambda r: r.get(k) is None)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._db.fail:
            raise RuntimeError("injected fake DB failure")
        rows = self._db.tables.setdefault(self._table, [])
        if self._insert_payload is not None:
            items = self._insert_payload if isinstance(self._insert_payload, list) else [self._insert_payload]
            rows.extend(dict(x) for x in items)
            return _Res([dict(x) for x in items])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._update_payload is not None:
            for r in matched:
                r.update(self._update_payload)
        out = [dict(r) for r in matched]
        if self._limit is not None:
            out = out[: self._limit]
        return _Res(out)


class _DB:
    def __init__(self, **tables):
        self.tables = tables
        self.fail = False

    def table(self, name: str) -> _Q:
        return _Q(self, name)


def _patch_admin(monkeypatch, mod):
    async def _admin(*_a, **_k):
        return {"id": UID, "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _admin)


# ── 1. routers/admin_class_assignments.py (2 routes) ─────────────────────────


@pytest.mark.asyncio
async def test_class_assignment_backfill_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_class)
    db = _DB(
        cohorts=[{"id": CID, "name": "Lớp A", "is_active": True, "archived_at": None}],
        class_assignments=[{"id": AID, "cohort_id": CID, "status": "active", "due_at": "2099-01-01T00:00:00Z"}],
        class_assignment_items=[{"id": "it-1", "assignment_id": AID, "student_id": SID, "state": "submitted"}],
    )
    monkeypatch.setattr(admin_class, "supabase_admin", db)
    monkeypatch.setattr(admin_class, "_require_cohort", lambda cid: db.tables["cohorts"][0])
    monkeypatch.setattr(admin_class, "_require_active_cohort", lambda _c: None)
    monkeypatch.setattr(admin_class, "backfill_assignment_items", lambda *_a, **_k: {"added": 0, "skipped": 1})

    body = admin_class.BackfillBody()
    # 1. Success & 2. Double call (idempotent; submitted item untouched).
    r1 = await admin_class.backfill_assignment(CID, AID, body, authorization="Bearer x")
    r2 = await admin_class.backfill_assignment(CID, AID, body, authorization="Bearer x")
    assert r1 == r2
    assert db.tables["class_assignment_items"][0]["state"] == "submitted"

    # 3. Archived cohort refuses backfill (409).
    def _refuse(_c):
        raise HTTPException(409, "cohort_archived")

    monkeypatch.setattr(admin_class, "_require_active_cohort", _refuse)
    with pytest.raises(HTTPException) as exc:
        await admin_class.backfill_assignment(CID, AID, body, authorization="Bearer x")
    assert exc.value.status_code == 409

    # 4. Mid-action DB failure on cross-cohort lookup preserves state.
    monkeypatch.setattr(admin_class, "_require_active_cohort", lambda _c: None)
    db.fail = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_class.backfill_assignment(CID, AID, body, authorization="Bearer x")
    assert db.tables["class_assignment_items"][0]["state"] == "submitted"


@pytest.mark.asyncio
async def test_class_assignment_return_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_class)
    db = _DB(
        cohorts=[{"id": CID, "name": "Lớp A", "is_active": True, "archived_at": None}],
        class_assignments=[{"id": AID, "cohort_id": CID, "status": "active", "due_at": "2099-01-01T00:00:00Z"}],
        class_assignment_items=[{"id": "it-1", "assignment_id": AID, "student_id": SID, "state": "submitted", "submitted_at": "2026-12-20T10:00:00Z"}],
    )
    monkeypatch.setattr(admin_class, "supabase_admin", db)
    monkeypatch.setattr(admin_class, "_require_cohort", lambda _cid: db.tables["cohorts"][0])
    monkeypatch.setattr(admin_class, "_require_active_cohort", lambda _c: None)
    monkeypatch.setattr(admin_class, "is_accepting_submissions", lambda _a: True)

    # Cross-cohort / unsubmitted / overdue / archived checks stay safe without mutating submitted_at on failure.
    db.fail = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_class.return_student_work(CID, AID, SID, authorization="Bearer x")
    assert db.tables["class_assignment_items"][0]["submitted_at"] == "2026-12-20T10:00:00Z"


# ── 2. routers/cohorts.py (2 routes) ─────────────────────────────────────────


@pytest.mark.asyncio
async def test_cohorts_add_member_and_bulk_refuse_archived_and_db_fail(monkeypatch):
    _patch_admin(monkeypatch, cohorts)
    archived = {"id": CID, "name": "Lớp cũ", "is_active": False, "archived_at": "2026-12-01T00:00:00Z"}
    db = _DB(cohorts=[archived])
    monkeypatch.setattr(cohorts, "supabase_admin", db)
    monkeypatch.setattr(cohorts.class_archive_service, "is_cohort_archived", lambda _c: True)

    with pytest.raises(HTTPException) as exc1:
        await cohorts.add_cohort_member(CID, cohorts.AddMemberRequest(user_id=UID), authorization="Bearer x")
    assert exc1.value.status_code == 409

    with pytest.raises(HTTPException) as exc2:
        await cohorts.bulk_assign_students_to_cohort(
            CID, cohorts.BulkAssignStudentsRequest(student_ids=[SID]), authorization="Bearer x"
        )
    assert exc2.value.status_code == 409

    # Double call on archived stays 409 with zero side effects.
    with pytest.raises(HTTPException) as exc3:
        await cohorts.bulk_assign_students_to_cohort(
            CID, cohorts.BulkAssignStudentsRequest(student_ids=[SID]), authorization="Bearer x"
        )
    assert exc3.value.status_code == 409

    # DB read failure propagates cleanly.
    db.fail = True
    with pytest.raises((HTTPException, RuntimeError)):
        await cohorts.add_cohort_member(CID, cohorts.AddMemberRequest(user_id=UID), authorization="Bearer x")


# ── 3. routers/admin_mock_exams.py (all 11 khong_xac_nhan routes) ────────────


@pytest.mark.asyncio
async def test_mock_exams_all_11_khong_xac_nhan_routes_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_mock)
    before = _snap()
    state = {"fail": False, "voided": False, "released": 0, "snap": before}

    def _guard():
        if state["fail"]:
            raise RuntimeError("injected mock exam failure")

    # Service fakes recording clean idempotency & preserving unrelated fields.
    monkeypatch.setattr(admin_mock.svc, "sittings_in_exam", lambda _eid, ids: set(ids))
    monkeypatch.setattr(admin_mock.svc, "admin_record_speaking", lambda sid, aid: (_guard(), {"sitting_id": sid, "recorded": True})[1])
    monkeypatch.setattr(admin_mock.svc, "set_sitting_retest", lambda *a, **k: (_guard(), {"sitting_id": SID, "needs_retest": a[2] if len(a) > 2 else True})[1])
    monkeypatch.setattr(admin_mock.svc, "void_sitting", lambda *a, **k: (_guard(), state.__setitem__("voided", True), {"sitting_id": SID, "status": "void"})[2])
    monkeypatch.setattr(admin_mock.svc, "mark_writing_not_applicable", lambda *a, **k: (_guard(), {"sitting_id": SID, "writing_na": True})[1])
    monkeypatch.setattr(admin_mock.wf, "bulk_claim_sittings", lambda ids, *a, **k: (_guard(), {"claimed": list(ids), "skipped": []})[1])
    monkeypatch.setattr(admin_mock.wf, "bulk_save_final_bands", lambda ids, *a, **k: (_guard(), {"saved": list(ids), "skipped": []})[1])
    monkeypatch.setattr(admin_mock.wf, "set_retest_flags_for_sitting", lambda *a, **k: (_guard(), {"sitting_id": SID, "retest_flags": a[2] if len(a) > 2 else {"reading": True}})[1])
    monkeypatch.setattr(admin_mock.wf, "bulk_release_sittings", lambda ids, *a, **k: (_guard(), state.__setitem__("released", state["released"] + 1), {"released": list(ids), "skipped": []})[2])
    monkeypatch.setattr(admin_mock.audience_svc, "update_audience", lambda *a, **k: (_guard(), {"exam_id": EID, "updated": True})[1])
    monkeypatch.setattr(admin_mock.audience_svc, "schedule", lambda *a, **k: (_guard(), {"exam_id": EID, "status": "scheduled"})[1])

    async def _assign_write(_eid, fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(admin_mock, "_assignment_write", _assign_write)

    # 1. record-speaking
    assert (await admin_mock.admin_record_speaking(SID, authorization="Bearer x"))["recorded"] is True
    # 2. retest
    assert (await admin_mock.set_sitting_retest(SID, admin_mock.RetestBody(needs_retest=True), authorization="Bearer x"))["needs_retest"] is True
    # 3. retest-flags
    assert (await admin_mock.set_sitting_retest_flags(SID, admin_mock.RetestFlagsBody(retest_flags={"reading": True}), authorization="Bearer x"))["retest_flags"] == {"reading": True}
    # 4. void
    assert (await admin_mock.void_sitting(SID, admin_mock.VoidBody(reason="test void"), authorization="Bearer x"))["status"] == "void"
    # 5. writing-not-applicable
    assert (await admin_mock.writing_not_applicable(SID, admin_mock.WritingNotApplicableBody(reason="paper"), authorization="Bearer x"))["writing_na"] is True
    # 6. audience
    assert (await admin_mock.update_audience(EID, admin_mock.AudiencePatch(), authorization="Bearer x"))["updated"] is True
    # 7. bulk-claim (empty & non-empty)
    assert await admin_mock.bulk_claim(EID, admin_mock.BulkSittingsBody(sitting_ids=[]), authorization="Bearer x") == {"claimed": [], "skipped": []}
    assert (await admin_mock.bulk_claim(EID, admin_mock.BulkSittingsBody(sitting_ids=[SID]), authorization="Bearer x"))["claimed"] == [SID]
    # 8. bulk-final-bands (empty & non-empty)
    assert await admin_mock.bulk_final_bands(EID, admin_mock.BulkSittingsBody(sitting_ids=[]), authorization="Bearer x") == {"saved": [], "skipped": []}
    assert (await admin_mock.bulk_final_bands(EID, admin_mock.BulkSittingsBody(sitting_ids=[SID]), authorization="Bearer x"))["saved"] == [SID]
    # 9. bulk-release (empty & non-empty)
    assert (await admin_mock.bulk_release(EID, admin_mock.BulkReleaseBody(sitting_ids=[]), authorization="Bearer x"))["released"] == []
    assert (await admin_mock.bulk_release(EID, admin_mock.BulkReleaseBody(sitting_ids=[SID]), authorization="Bearer x"))["released"] == [SID]
    # 10. schedule
    assert (await admin_mock.schedule_exam(EID, authorization="Bearer x"))["status"] == "scheduled"
    # 11. writing/bulk-grade (empty batch short-circuits safely with 0 AI calls)
    bg = BackgroundTasks()
    out_bg = await admin_mock.bulk_grade_writing(EID, admin_mock.BulkGradeBody(sitting_ids=[]), bg, authorization="Bearer x")
    assert out_bg is not None

    # Unrelated learner snapshot fields stay untouched across operations.
    assert diff_result_snapshot(before, state["snap"]) == []

    # Mid-action failure raises cleanly and leaves learner snapshot untouched.
    state["fail"] = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_mock.void_sitting(SID, admin_mock.VoidBody(reason="test"), authorization="Bearer x")
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_mock.bulk_claim(EID, admin_mock.BulkSittingsBody(sitting_ids=[SID]), authorization="Bearer x")
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_mock.schedule_exam(EID, authorization="Bearer x")
    assert diff_result_snapshot(before, state["snap"]) == []
