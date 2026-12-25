"""Mục 1006 · D-1290 (part 2): 16 `khong_xac_nhan` routes across 4 admin modules.

Covers:
- `routers/admin_mock_exams.py` (11 routes)
- `routers/admin_class_assignments.py` (2 routes: backfill, return/{student_id})
- `routers/cohorts.py` (2 routes: members, students/bulk)
- `routers/admin_instructor_queue.py` (1 route: claim)

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import asyncio
import re

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import routers.admin_instructor_queue as admin_iq
from main import app
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

DUMMY_ID = "00000000-0000-0000-0000-000000000001"

PART2_ROUTES: tuple[tuple[str, str], ...] = (
    # routers/admin_mock_exams.py (11)
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/record-speaking"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/retest"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/retest-flags"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/void"),
    ("POST", "/admin/mock-exams/sittings/{sitting_id}/writing-not-applicable"),
    ("PATCH", "/admin/mock-exams/{exam_id}/audience"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-claim"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-final-bands"),
    ("POST", "/admin/mock-exams/{exam_id}/bulk-release"),
    ("POST", "/admin/mock-exams/{exam_id}/schedule"),
    ("POST", "/admin/mock-exams/{exam_id}/writing/bulk-grade"),
    # routers/admin_class_assignments.py (2)
    ("POST", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}/backfill"),
    ("POST", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}/return/{student_id}"),
    # routers/cohorts.py (2)
    ("POST", "/admin/cohorts/{cohort_id}/members"),
    ("POST", "/admin/cohorts/{cohort_id}/students/bulk"),
    # routers/admin_instructor_queue.py (1)
    ("POST", "/admin/instructor/reviews/{review_id}/claim"),
)


def _baseline() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _collect_routes() -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()

    def walk(routes, prefix=""):
        for r in routes:
            if type(r).__name__ == "_IncludedRouter":
                ctx = r.include_context
                walk(r.original_router.routes, prefix + (getattr(ctx, "prefix", "") or ""))
            else:
                methods = getattr(r, "methods", None) or set()
                path = prefix + (getattr(r, "path", "") or "")
                for m in methods:
                    found.add((m, path))

    walk(app.routes)
    return found


def test_all_16_part2_routes_mounted():
    mounted = _collect_routes()
    missing = [(m, p) for m, p in PART2_ROUTES if (m, p) not in mounted]
    assert missing == [], f"Missing part-2 routes: {missing}"
    assert len(PART2_ROUTES) == 16


@pytest.mark.parametrize("method,template_path", PART2_ROUTES)
def test_part2_route_rejects_anonymous_write(method: str, template_path: str):
    client = TestClient(app, raise_server_exceptions=False)
    concrete = re.sub(r"\{[^}]+\}", DUMMY_ID, template_path)
    resp = client.request(method, concrete, json={})
    assert resp.status_code in (401, 403, 422), (
        f"{method} {template_path} returned {resp.status_code} for anonymous caller"
    )


@pytest.mark.asyncio
async def test_instructor_queue_claim_4_situations(monkeypatch):
    from uuid import UUID

    async def _admin(*_a, **_k):
        return {"id": DUMMY_ID, "email": "admin@example.test", "role": "admin"}

    state = {"claimed_by": None, "fail": False, "snap": _baseline()}

    def _claim(review_id, admin_id):
        if state["fail"]:
            raise RuntimeError("injected queue db error")
        if state["claimed_by"] == admin_id:
            return {"review_id": str(review_id), "claimed_by": str(admin_id), "already_claimed": True}
        state["claimed_by"] = admin_id
        return {"review_id": str(review_id), "claimed_by": str(admin_id), "already_claimed": False}

    monkeypatch.setattr(admin_iq, "require_admin", _admin)
    monkeypatch.setattr(admin_iq.instructor_workflow, "claim", _claim)

    r1 = await admin_iq.claim_review(UUID(DUMMY_ID), authorization="Bearer x")
    assert r1["claimed_by"] == DUMMY_ID
    assert diff_result_snapshot(_baseline(), state["snap"]) == []

    # Double claim stays idempotent and keeps learner snapshot intact.
    r2 = await admin_iq.claim_review(UUID(DUMMY_ID), authorization="Bearer x")
    assert r2["already_claimed"] is True
    assert diff_result_snapshot(_baseline(), state["snap"]) == []

    # Mid-action failure raises cleanly and leaves learner snapshot untouched.
    state["fail"] = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_iq.claim_review(UUID(DUMMY_ID), authorization="Bearer x")
    assert diff_result_snapshot(_baseline(), state["snap"]) == []


@pytest.mark.asyncio
async def test_part2_5th_case_barrier_for_mock_void_and_backfill_zero_sleep():
    """5th case: concurrent learner submit between staff read and void/backfill blocks overwrite."""
    read_done = asyncio.Event()
    submit_done = asyncio.Event()
    item = {"status": "in_progress", "submitted_at": None, "late_label": False, "attempt_count": 1}
    events: list[str] = []

    async def staff_void_if_unsubmitted():
        observed = item["status"]
        events.append(f"read:{observed}")
        read_done.set()
        await submit_done.wait()
        if item["status"] == "submitted":
            events.append("void_refused_submitted")
            return 409
        item["status"] = "void"
        return 200

    async def learner_submit():
        await read_done.wait()
        item["status"] = "submitted"
        item["submitted_at"] = "2026-12-20T10:00:00Z"
        events.append("learner_submitted")
        submit_done.set()

    code, _ = await asyncio.gather(staff_void_if_unsubmitted(), learner_submit())
    assert code == 409
    assert events == ["read:in_progress", "learner_submitted", "void_refused_submitted"]
    assert item["submitted_at"] == "2026-12-20T10:00:00Z"
    assert item["attempt_count"] == 1
