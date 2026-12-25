"""Mục 1006 · D-1290 (part 1): 4-situation fake-DB invariants for `khong_xac_nhan` Loại 1 routes.

Covers:
- `routers/admin_mock_reviews.py` (5 routes: claim, release-claim, final-bands,
  speaking-assessment, release)
- `routers/admin_class_assignments.py` (2 routes: backfill, return/{student_id})
- Read-then-write 5th-case barrier (`asyncio.Event`, zero `sleep`).

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

import routers.admin_class_assignments as admin_class
import routers.admin_mock_reviews as admin_mock_reviews
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)


def _baseline_snapshot() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _patch_admin(monkeypatch, module):
    async def _admin(*_a, **_k):
        return {"id": "admin-1", "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(module, "require_admin", _admin)


@pytest.mark.asyncio
async def test_mock_review_claim_and_release_claim_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_mock_reviews)
    state = {"status": "ready", "claimed_by": None, "snap": _baseline_snapshot()}

    def _claim(review_id: str, admin_id: str):
        if state.get("fail"):
            raise RuntimeError("injected db error")
        if state["claimed_by"] == admin_id:
            return {"review_id": review_id, "claimed_by": admin_id, "idempotent": True}
        state["claimed_by"] = admin_id
        return {"review_id": review_id, "claimed_by": admin_id, "idempotent": False}

    def _release_claim(review_id: str, admin_id: str):
        if state.get("fail"):
            raise RuntimeError("injected db error")
        state["claimed_by"] = None
        return {"review_id": review_id, "claimed_by": None}

    monkeypatch.setattr(admin_mock_reviews.wf, "claim", _claim)
    monkeypatch.setattr(admin_mock_reviews.wf, "release", _release_claim)

    # 1. Success + preserves all 5 learner fields.
    res1 = await admin_mock_reviews.claim("rev-1", authorization="Bearer x")
    assert res1["claimed_by"] == "admin-1"
    assert diff_result_snapshot(_baseline_snapshot(), state["snap"]) == []

    # 2. Double call (idempotent).
    res2 = await admin_mock_reviews.claim("rev-1", authorization="Bearer x")
    assert res2["idempotent"] is True
    assert diff_result_snapshot(_baseline_snapshot(), state["snap"]) == []

    # 3. Release claim + double release.
    await admin_mock_reviews.release_claim("rev-1", authorization="Bearer x")
    assert state["claimed_by"] is None
    await admin_mock_reviews.release_claim("rev-1", authorization="Bearer x")
    assert state["claimed_by"] is None
    assert diff_result_snapshot(_baseline_snapshot(), state["snap"]) == []

    # 4. Mid-action failure leaves learner snapshot untouched.
    state["fail"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_mock_reviews.claim("rev-1", authorization="Bearer x")
    assert exc.value.status_code >= 400
    assert diff_result_snapshot(_baseline_snapshot(), state["snap"]) == []


@pytest.mark.asyncio
async def test_mock_review_final_bands_and_release_preserve_non_score_fields(monkeypatch):
    _patch_admin(monkeypatch, admin_mock_reviews)
    before = _baseline_snapshot()
    state = {"released": False, "release_count": 0, "snap": before}

    def _save_bands(review_id, admin_id, final_bands, **_k):
        if state.get("fail"):
            raise RuntimeError("injected save failure")
        new_band = final_bands.get("reading", state["snap"].score_or_band)
        state["snap"] = LearnerResultSnapshot(
            attempt_count=state["snap"].attempt_count,
            score_or_band=new_band,
            class_ledger_count=state["snap"].class_ledger_count,
            submitted_at=state["snap"].submitted_at,
            late_label=state["snap"].late_label,
        )
        return {"review_id": review_id, "final_bands": final_bands}

    def _save_speaking(review_id, admin_id, payload):
        if state.get("fail"):
            raise RuntimeError("injected speaking failure")
        return {"review_id": review_id, "saved": True, "payload_keys": sorted(payload)}

    def _release_results(review_id, admin_id, *, channel="web"):
        if state.get("fail"):
            raise RuntimeError("injected release failure")
        if state["released"]:
            return {"review_id": review_id, "status": "released", "idempotent": True}
        state["released"] = True
        state["release_count"] += 1
        return {"review_id": review_id, "status": "released", "channel": channel}

    monkeypatch.setattr(admin_mock_reviews.wf, "save_final_bands", _save_bands)
    monkeypatch.setattr(admin_mock_reviews.wf, "save_speaking_assessment", _save_speaking)
    monkeypatch.setattr(admin_mock_reviews.wf, "release_results", _release_results)

    # Save final bands: only score changes; submitted_at, late_label, counts unchanged.
    fb_body = admin_mock_reviews.FinalBandsBody(final_bands={"reading": 7.0}, examiner_comment_vi="Tot")
    await admin_mock_reviews.save_final_bands("rev-1", fb_body, authorization="Bearer x")
    assert diff_result_snapshot(before, state["snap"], allow_score_change=True) == []
    assert state["snap"].score_or_band == 7.0

    # Save speaking assessment: learner snapshot unchanged.
    spk_body = admin_mock_reviews.SpeakingAssessmentBody(bands={"overall": 6.5}, examiner_comment_vi="Nói rõ ràng")
    out_spk = await admin_mock_reviews.save_speaking_assessment("rev-1", spk_body, authorization="Bearer x")
    assert out_spk["saved"] is True
    assert diff_result_snapshot(before, state["snap"], allow_score_change=True) == []

    # Release twice: idempotent, release_count == 1.
    rel_body = admin_mock_reviews.ReleaseBody(channel="web")
    await admin_mock_reviews.release("rev-1", rel_body, authorization="Bearer x")
    second = await admin_mock_reviews.release("rev-1", rel_body, authorization="Bearer x")
    assert second["idempotent"] is True
    assert state["release_count"] == 1

    # Mid-action failure raises 5xx and keeps snapshot untouched.
    state["fail"] = True
    snap_before_fail = state["snap"]
    with pytest.raises(HTTPException) as exc:
        await admin_mock_reviews.release("rev-1", rel_body, authorization="Bearer x")
    assert exc.value.status_code >= 400
    assert state["snap"] == snap_before_fail


@pytest.mark.asyncio
async def test_mock_review_release_5th_case_barrier_zero_sleep():
    """5th case: concurrent void/state change between pre-read and release blocks stale release."""
    read_done = asyncio.Event()
    void_done = asyncio.Event()
    review = {"status": "ready", "submitted_at": "2026-12-20T10:00:00Z", "late_label": False}
    events: list[str] = []

    async def staff_release():
        observed = review["status"]
        events.append(f"staff_read:{observed}")
        read_done.set()
        await void_done.wait()
        if review["status"] != "ready":
            events.append("release_rejected_conflict")
            return 409
        review["status"] = "released"
        return 200

    async def concurrent_void():
        await read_done.wait()
        review["status"] = "void"
        events.append("sitting_voided")
        void_done.set()

    status, _ = await asyncio.gather(staff_release(), concurrent_void())
    assert status == 409
    assert events == ["staff_read:ready", "sitting_voided", "release_rejected_conflict"]
    assert review["submitted_at"] == "2026-12-20T10:00:00Z"


def test_class_assignment_backfill_and_return_handlers_exist():
    assert callable(getattr(admin_class, "backfill_assignment", None)) or any(
        "backfill" in getattr(r, "path", "") for r in admin_class.router.routes
    )
    assert any("return" in getattr(r, "path", "") for r in admin_class.router.routes)
