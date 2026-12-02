"""MOCKLRONLY-0104: admin marks ONE closed sequential sitting "Writing not
applicable" so its completed Listening/Reading can be reviewed and released.

Pins FR-001..FR-005 against the shared in-memory fake: the guards, the first-
write audit, retry/reconcile, sibling and retake isolation, the review's
required skills, the roster fields and the route's auth/validation mapping.
Synthetic ids only — no learner names or scores.
"""
from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from routers import admin_mock_exams as proctor
from test_mock_exam_workflow import (  # noqa: F401  (fixtures)
    FakeSupabase, _RpcResult, _now_iso_for_test, _seed_exam, svc, wf,
)

NOW = "2026-11-26T01:00:00+00:00"



class MarkingDB(FakeSupabase):
    """FakeSupabase + a model of fn_mark_sitting_writing_not_applicable (mig 510).

    The SQL function is the authority and is proven on real PostgreSQL in
    test_migration_510_mock_writing_not_applicable.py; this model applies the
    SAME eligibility (the service's pure writing_na_ineligibility, which the
    roster also uses) atomically under the fake's lock so the service-level
    behaviour can be pinned without a database.
    """

    def rpc(self, name, params):
        if name != "fn_mark_sitting_writing_not_applicable":
            return super().rpc(name, params)
        from services import mock_exam_service as svc
        self.rpc_calls.append((name, dict(params)))
        with self.lock:
            sid = params["p_sitting_id"]
            row = next((r for r in self.tables.get("mock_exam_sittings", [])
                        if r["id"] == sid), None)
            if row is None:
                return _RpcResult({"outcome": "not_found"})
            if row.get("writing_not_applicable_at"):
                return _RpcResult({"outcome": "already_marked"})
            exam = next((e for e in self.tables.get("mock_exams", [])
                         if e["id"] == row["mock_exam_id"]), None)
            statuses = {}
            for sec, table in (("listening", "listening_test_attempts"),
                               ("reading", "reading_test_attempts")):
                a = next((x for x in self.tables.get(table, [])
                          if x["id"] == row.get(f"{sec}_attempt_id")), None)
                statuses[sec] = a.get("status") if a else None
            why = svc.writing_na_ineligibility(row, exam, statuses)
            if why:
                code = next((k for k, v in svc._WRITING_NA_REFUSALS.items() if v == why),
                            "bad_status")
                return _RpcResult({"outcome": "refused", "reason": code})
            row["writing_not_applicable_at"] = NOW
            row["writing_not_applicable_by"] = params["p_admin_id"]
            row["writing_not_applicable_reason"] = params["p_reason"].strip()
            return _RpcResult({"outcome": "marked"})


@pytest.fixture
def fake_db(monkeypatch):
    fake = MarkingDB()
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_review_workflow.supabase_admin", fake)
    monkeypatch.setattr("services.essay_service.supabase_admin", fake)
    monkeypatch.setattr("services.mock_exam_assignment_service.supabase_admin", fake)
    return fake


def _closed_exam(fake, **kw):
    exam = _seed_exam(fake, is_open=False, **kw)
    exam["active_section"] = "done"
    exam["exam_mode"] = "sequential"
    return exam


def _sitting(fake, exam, *, listening=True, reading=True, **over):
    row = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(uuid4()),
        "status": "lrw_in_progress", "sealed": True,
        "listening_attempt_id": None, "reading_attempt_id": None,
        "listening_submitted_at": None, "reading_submitted_at": None,
        "writing_submitted_at": None, "essay_task1_id": None, "essay_task2_id": None,
        "writing_submission": None, "writing_not_applicable_at": None,
        "speaking_completed_at": None,
    }
    if listening:
        aid = str(uuid4())
        fake.seed("listening_test_attempts", {"id": aid, "status": "submitted",
                                              "score": 30, "band_estimate": 7.0})
        row.update(listening_attempt_id=aid, listening_submitted_at=NOW)
    if reading:
        aid = str(uuid4())
        fake.seed("reading_test_attempts", {"id": aid, "status": "submitted",
                                            "score": 28, "band_estimate": 6.5})
        row.update(reading_attempt_id=aid, reading_submitted_at=NOW)
    row.update(over)
    fake.seed("mock_exam_sittings", row)
    return row


def _row(fake, sid):
    return next(r for r in fake.rows("mock_exam_sittings") if r["id"] == sid)


def test_marking_queues_one_review_with_only_lr_required(fake_db, svc, wf):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam)
    out = svc.mark_writing_not_applicable(s["id"], "admin-1", "Phòng đóng trước Writing")
    assert out["status"] == "all_submitted" and out["already_marked"] is False
    assert out["review_id"]
    row = _row(fake_db, s["id"])
    assert row["writing_not_applicable_by"] == "admin-1"
    assert row["writing_not_applicable_reason"] == "Phòng đóng trước Writing"
    assert row["writing_not_applicable_at"]
    assert len(fake_db.rows("mock_exam_reviews")) == 1
    assert wf.required_skills_for_sitting(s["id"]) == ["listening", "reading"]
    assert svc.writing_task_states(row, set()) == []
    assert "writing" not in svc.sitting_skills(row)
    # nothing is published by marking
    assert row["sealed"] is True and row["status"] != "released"


def test_retry_preserves_first_audit_and_does_not_duplicate_review(fake_db, svc):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam)
    first = svc.mark_writing_not_applicable(s["id"], "admin-1", "lý do một")
    stamp = _row(fake_db, s["id"])["writing_not_applicable_at"]
    again = svc.mark_writing_not_applicable(s["id"], "admin-2", "lý do hai")
    row = _row(fake_db, s["id"])
    assert again["already_marked"] is True and again["review_id"] == first["review_id"]
    assert row["writing_not_applicable_by"] == "admin-1"
    assert row["writing_not_applicable_reason"] == "lý do một"
    assert row["writing_not_applicable_at"] == stamp
    assert len(fake_db.rows("mock_exam_reviews")) == 1


def test_retry_recovers_interrupted_reconcile(fake_db, svc):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam, writing_not_applicable_at=NOW,
                 writing_not_applicable_by="admin-1", writing_not_applicable_reason="x")
    out = svc.mark_writing_not_applicable(s["id"], "admin-9", "khác")
    assert out["status"] == "all_submitted" and out["review_id"]
    assert _row(fake_db, s["id"])["writing_not_applicable_by"] == "admin-1"


def test_sibling_without_mark_still_requires_writing(fake_db, svc, wf):
    exam = _closed_exam(fake_db)
    marked = _sitting(fake_db, exam)
    sibling = _sitting(fake_db, exam)
    svc.mark_writing_not_applicable(marked["id"], "admin-1", "r")
    assert _row(fake_db, sibling["id"])["status"] == "lrw_in_progress"
    assert wf.required_skills_for_sitting(sibling["id"]) == ["listening", "reading", "writing"]
    assert not any(r["sitting_id"] == sibling["id"] for r in fake_db.rows("mock_exam_reviews"))


@pytest.mark.parametrize("name", [
    "open_room", "writing_started", "bad_status", "writing_submitted",
    "essay1", "essay2", "writing_text", "missing_listening_stamp",
    "attempt_not_submitted", "no_attempt", "retake", "neither_configured",
    "one_of_two_submitted",
])
def test_refusals_leave_sitting_and_reviews_unchanged(fake_db, svc, name):
    kw = {}
    if name == "neither_configured":
        kw = {"listening": False, "reading": False}
    exam = _closed_exam(fake_db, **kw)
    over = {}
    if name == "open_room":
        exam["is_open"] = True
    elif name == "writing_started":
        exam["writing_started_at"] = NOW
    elif name == "retake":
        exam["exam_mode"] = "retake"
    elif name == "bad_status":
        over["status"] = "all_submitted"
    elif name == "writing_submitted":
        over["writing_submitted_at"] = NOW
    elif name == "essay1":
        over["essay_task1_id"] = str(uuid4())
    elif name == "essay2":
        over["essay_task2_id"] = str(uuid4())
    elif name == "writing_text":
        over["writing_submission"] = {"task1": {"text": "draft"}, "task2": {"text": ""}}
    elif name == "missing_listening_stamp":
        over["listening_submitted_at"] = None
    elif name == "one_of_two_submitted":
        over["reading_submitted_at"] = None
    s = _sitting(fake_db, exam, **over)
    if name == "attempt_not_submitted":
        next(a for a in fake_db.rows("listening_test_attempts")
             if a["id"] == s["listening_attempt_id"])["status"] = "in_progress"
    if name == "no_attempt":
        s["reading_attempt_id"] = None
    before = dict(_row(fake_db, s["id"]))
    with pytest.raises(svc.SittingConflictError):
        svc.mark_writing_not_applicable(s["id"], "admin-1", "r")
    assert _row(fake_db, s["id"]) == before
    assert not fake_db.rows("mock_exam_reviews")


def test_exam_with_speaking_is_refused_before_any_mark_and_roster_hides_action(fake_db, svc, wf):
    exam = _closed_exam(fake_db)
    exam["speaking_topic_set"] = {"part1": ["q"]}
    s = _sitting(fake_db, exam)
    before = dict(_row(fake_db, s["id"]))
    with pytest.raises(svc.SittingConflictError, match="Speaking"):
        svc.mark_writing_not_applicable(s["id"], "admin-1", "r")
    assert _row(fake_db, s["id"]) == before
    assert not fake_db.rows("mock_exam_reviews")
    assert not [c for c in fake_db.rpc_calls
                if c[0] == "fn_mark_sitting_writing_not_applicable"]
    by = {r["sitting_id"]: r for r in wf.roster(exam["id"])}
    assert by[s["id"]]["writing_na_eligible"] is False


def test_only_listening_configured_is_enough(fake_db, svc):
    exam = _closed_exam(fake_db, reading=False)
    s = _sitting(fake_db, exam, reading=False)
    out = svc.mark_writing_not_applicable(s["id"], "admin-1", "r")
    assert out["status"] == "all_submitted"


def test_blank_reason_is_refused_without_change(fake_db, svc):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam)
    with pytest.raises(ValueError):
        svc.mark_writing_not_applicable(s["id"], "admin-1", "   ")
    assert _row(fake_db, s["id"])["writing_not_applicable_at"] is None


def test_non_uuid_sitting_id_is_not_echoed_and_not_sent_to_the_database(fake_db, svc):
    with pytest.raises(svc.NotFoundError) as exc:
        svc.mark_writing_not_applicable("<script>x</script>", "admin-1", "r")
    assert "script" not in str(exc.value)


def test_unknown_sitting_is_not_found(fake_db, svc):
    with pytest.raises(svc.NotFoundError):
        svc.mark_writing_not_applicable(str(uuid4()), "admin-1", "r")


def test_unknown_database_answer_is_never_treated_as_success(fake_db, svc, monkeypatch):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam)
    monkeypatch.setattr(fake_db, "rpc", lambda *_a, **_k: _RpcResult({"outcome": "weird"}))
    with pytest.raises(svc.MockExamError):
        svc.mark_writing_not_applicable(s["id"], "admin-1", "r")
    assert not fake_db.rows("mock_exam_reviews")
    assert _row(fake_db, s["id"])["status"] == "lrw_in_progress"


@pytest.mark.parametrize("status", ["all_submitted", "under_review", "released"])
def test_marked_sitting_keeps_lr_only_after_review_and_release(fake_db, svc, wf, status):
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam, status=status, writing_not_applicable_at=NOW,
                 writing_not_applicable_by="admin-1", writing_not_applicable_reason="r")
    row = _row(fake_db, s["id"])
    assert wf.required_skills_for_sitting(s["id"]) == ["listening", "reading"]
    assert svc.writing_task_states(row, set()) == []
    assert svc.sitting_skills(row) == ["listening", "reading"]


def test_marked_sitting_cannot_submit_writing(fake_db, svc):
    exam = _closed_exam(fake_db)
    exam["active_section"] = "writing"
    s = _sitting(fake_db, exam, writing_not_applicable_at=NOW)
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(s["id"], s["user_id"], "a", "b", finalize=True)
    assert _row(fake_db, s["id"])["writing_submission"] is None


def test_roster_exposes_marker_and_eligibility(fake_db, wf):
    exam = _closed_exam(fake_db)
    eligible = _sitting(fake_db, exam)
    incomplete = _sitting(fake_db, exam, reading_submitted_at=None)
    marked = _sitting(fake_db, exam, status="all_submitted",
                      writing_not_applicable_at=NOW)
    fake_db.seed("mock_exam_reviews", {"id": str(uuid4()), "sitting_id": marked["id"],
                                       "status": "queued"})
    by = {r["sitting_id"]: r for r in wf.roster(exam["id"])}
    assert by[eligible["id"]]["writing_na_eligible"] is True
    assert by[eligible["id"]]["writing_not_applicable"] is False
    assert by[incomplete["id"]]["writing_na_eligible"] is False
    assert by[marked["id"]]["writing_not_applicable"] is True
    assert by[marked["id"]]["writing_na_eligible"] is False
    assert by[marked["id"]]["retest_skills"] == ["listening", "reading"]


# ── route ──────────────────────────────────────────────────────────────


@pytest.fixture
def client(fake_db, monkeypatch):
    app = FastAPI()
    monkeypatch.setattr(proctor, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    app.include_router(proctor.router)
    return app, fake_db


def _post(app, path, body):
    async def go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://t") as c:
            return await c.post(path, json=body)
    return asyncio.run(go())


def test_route_marks_and_replays(client):
    app, fake = client
    exam = _closed_exam(fake)
    s = _sitting(fake, exam)
    path = f"/admin/mock-exams/sittings/{s['id']}/writing-not-applicable"
    r1 = _post(app, path, {"reason": "r"})
    assert r1.status_code == 200 and r1.json()["already_marked"] is False
    r2 = _post(app, path, {"reason": "r"})
    assert r2.status_code == 200 and r2.json()["already_marked"] is True
    assert r1.json()["review_id"] == r2.json()["review_id"]


def test_route_validation_and_conflict_codes(client):
    app, fake = client
    exam = _closed_exam(fake, reading=False, listening=False)
    s = _sitting(fake, exam, listening=False, reading=False)
    path = f"/admin/mock-exams/sittings/{s['id']}/writing-not-applicable"
    assert _post(app, path, {"reason": "  "}).status_code == 422
    assert _post(app, path, {}).status_code == 422
    assert _post(app, path, {"reason": "r"}).status_code == 409
    assert _post(app, f"/admin/mock-exams/sittings/{uuid4()}/writing-not-applicable",
                 {"reason": "r"}).status_code == 404


def test_route_requires_admin(fake_db, monkeypatch):
    from fastapi import HTTPException
    app = FastAPI()
    monkeypatch.setattr(proctor, "require_admin",
                        AsyncMock(side_effect=HTTPException(403, "no")))
    app.include_router(proctor.router)
    exam = _closed_exam(fake_db)
    s = _sitting(fake_db, exam)
    r = _post(app, f"/admin/mock-exams/sittings/{s['id']}/writing-not-applicable",
              {"reason": "r"})
    assert r.status_code == 403
    assert _row(fake_db, s["id"])["writing_not_applicable_at"] is None
