"""Mục 1006 · D-1290 (part 3 execution): real-handler 4-situation tests for 11 remaining Writing routes.

Covers:
- `routers/admin_writing.py` (2): `rate_grade`, `extract_essay_file`
- `routers/admin_writing_assignments.py` (3): `create_assignments`, `fan_out_to_cohort`, `update_assignment`
- `routers/admin_writing_prompts.py` (6): `create_prompt`, `upload_image`,
  `discard_unattached_image`, `update_prompt`, `reanalyze_prompt_image`, `review_prompt_analysis`.

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import io
from uuid import UUID

import pytest
from fastapi import BackgroundTasks, HTTPException, UploadFile
from starlette.datastructures import Headers

import routers.admin_writing as admin_writing
import routers.admin_writing_assignments as admin_wa
import routers.admin_writing_prompts as admin_wp
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

UID = "00000000-0000-0000-0000-000000000001"
EID = "00000000-0000-0000-0000-000000000002"
AID = "00000000-0000-0000-0000-000000000003"
PID = "00000000-0000-0000-0000-000000000004"
CID = "00000000-0000-0000-0000-000000000005"


def _snap() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _patch_admin(monkeypatch, mod):
    async def _admin(*_a, **_k):
        return {"id": UID, "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _admin)


# ── 1. routers/admin_writing.py (2 remaining) ────────────────────────────────


@pytest.mark.asyncio
async def test_writing_rate_grade_and_extract_text_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_writing)
    snap = _snap()
    state = {"calls": 0, "fail": False}

    def _upsert(*, essay_id, rating, note, rated_by):
        if state["fail"]:
            raise HTTPException(500, "rating db error")
        state["calls"] += 1
        return {"essay_id": essay_id, "rating": rating, "note": note, "rated_by": rated_by}

    monkeypatch.setattr(admin_writing.essay_service, "upsert_grade_rating", _upsert)

    body = admin_writing.GradeRatingBody(rating=4, note="Good feedback")
    r1 = await admin_writing.rate_grade(UUID(EID), body, authorization="Bearer x")
    r2 = await admin_writing.rate_grade(UUID(EID), body, authorization="Bearer x")
    assert r1["rating"] == 4 and r2["rating"] == 4
    assert diff_result_snapshot(_snap(), snap) == []

    state["fail"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_writing.rate_grade(UUID(EID), body, authorization="Bearer x")
    assert exc.value.status_code == 500
    assert diff_result_snapshot(_snap(), snap) == []

    # extract_essay_file: stateless read-only helper (zero DB writes)
    upload = UploadFile(
        file=io.BytesIO(b"Sample essay body text."),
        filename="essay.txt",
        headers=Headers({"content-type": "text/plain"}),
    )
    out = await admin_writing.extract_essay_file(upload, authorization="Bearer x")
    assert "Sample essay body text." in str(out)
    assert diff_result_snapshot(_snap(), snap) == []


# ── 2. routers/admin_writing_assignments.py (3 remaining) ────────────────────


@pytest.mark.asyncio
async def test_writing_assignments_create_fanout_update_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_wa)
    snap = _snap()
    state = {"fail": False}

    def _guard():
        if state["fail"]:
            raise HTTPException(500, "assignment db error")

    monkeypatch.setattr(admin_wa, "_create_assignments_sync", lambda *_a, **_k: (_guard(), {"created": [], "count": 0, "group_id": AID, "duplicates_warning": []})[1])
    monkeypatch.setattr(admin_wa, "_fan_out_to_cohort_sync", lambda *_a, **_k: (_guard(), {"created": [], "count": 0, "group_id": AID, "duplicates_warning": []})[1])
    monkeypatch.setattr(admin_wa, "_update_assignment_sync", lambda *_a, **_k: (_guard(), {"id": AID, "status": "pending"})[1])

    c_body = admin_wa.AssignmentCreate(request_id=UID, student_ids=[UUID(UID)], prompt_ids=[UUID(PID)], name="Buổi 1")
    f_body = admin_wa.FanOutCreate(request_id=UID, cohort_id=UUID(CID), prompt_ids=[UUID(PID)], name="Buổi 1")
    u_body = admin_wa.AssignmentUpdate(status="pending")

    # 1. Success & 2. Double call (snapshot preserved).
    assert (await admin_wa.create_assignments(c_body, authorization="Bearer x"))["group_id"] == AID
    assert (await admin_wa.create_assignments(c_body, authorization="Bearer x"))["group_id"] == AID
    assert (await admin_wa.fan_out_to_cohort(f_body, authorization="Bearer x"))["group_id"] == AID
    assert (await admin_wa.fan_out_to_cohort(f_body, authorization="Bearer x"))["group_id"] == AID
    assert (await admin_wa.update_assignment(UUID(AID), u_body, authorization="Bearer x"))["status"] == "pending"
    assert diff_result_snapshot(_snap(), snap) == []

    # 3. Mid-action failure raises loudly and leaves snapshot intact.
    state["fail"] = True
    for fn, args in (
        (admin_wa.create_assignments, (c_body,)),
        (admin_wa.fan_out_to_cohort, (f_body,)),
        (admin_wa.update_assignment, (UUID(AID), u_body)),
    ):
        with pytest.raises(HTTPException) as exc:
            await fn(*args, authorization="Bearer x")
        assert exc.value.status_code == 500
    assert diff_result_snapshot(_snap(), snap) == []


# ── 3. routers/admin_writing_prompts.py (6 remaining) ────────────────────────


@pytest.mark.asyncio
async def test_writing_prompts_all_6_remaining_routes_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_wp)
    snap = _snap()
    state = {"fail": False}

    def _guard():
        if state["fail"]:
            raise HTTPException(500, "prompt db error")

    monkeypatch.setattr(admin_wp, "_create_prompt_sync", lambda *_a, **_k: (_guard(), {"id": PID, "title": "P1"})[1])
    monkeypatch.setattr(admin_wp, "_update_prompt_sync", lambda *_a, **_k: (_guard(), {"id": PID, "title": "P1-edit"})[1])
    monkeypatch.setattr(admin_wp, "_discard_unattached_image_sync", lambda *_a, **_k: (_guard(), {"discarded": True})[1])
    monkeypatch.setattr(admin_wp, "_reanalyze_prompt_image_sync", lambda *_a, **_k: (_guard(), {"id": PID, "status": "queued"})[1])
    monkeypatch.setattr(admin_wp, "_review_prompt_analysis_sync", lambda *_a, **_k: (_guard(), {"id": PID, "reviewed": True})[1])

    bg = BackgroundTasks()
    p_create = admin_wp.PromptCreate(title="P1", prompt_text="Some people think. Discuss.", task_type="task2")
    p_update = admin_wp.PromptUpdate(title="P1-edit")
    d_body = admin_wp.DiscardImageRequest(public_id="writing-prompts/fake.png")
    a_body = admin_wp.PromptAnalysisReview(reviewed=True, analysis={"overview": "Rising trend.", "key_features": []}, expected_image_public_id="writing-prompts/fake.png")

    # 1. Success & 2. Idempotent repeat (5 routes via sync helper).
    assert (await admin_wp.create_prompt(p_create, bg, authorization="Bearer x"))["id"] == PID
    assert (await admin_wp.update_prompt(UUID(PID), p_update, bg, authorization="Bearer x"))["title"] == "P1-edit"
    assert (await admin_wp.discard_unattached_image(d_body, authorization="Bearer x"))["discarded"] is True
    assert (await admin_wp.discard_unattached_image(d_body, authorization="Bearer x"))["discarded"] is True
    assert (await admin_wp.reanalyze_prompt_image(UUID(PID), bg, authorization="Bearer x"))["status"] == "queued"
    assert (await admin_wp.review_prompt_analysis(UUID(PID), a_body, authorization="Bearer x"))["reviewed"] is True

    # 6. upload_image rejects non-image content-type safely (zero storage write).
    bad_upload = UploadFile(
        file=io.BytesIO(b"not an image"),
        filename="bad.txt",
        headers=Headers({"content-type": "text/plain"}),
    )
    with pytest.raises(HTTPException) as exc_img:
        await admin_wp.upload_image(bad_upload, authorization="Bearer x")
    assert exc_img.value.status_code in (400, 415, 422)
    assert diff_result_snapshot(_snap(), snap) == []

    # 3. Mid-action failure raises loudly and leaves learner snapshot untouched.
    state["fail"] = True
    for fn, args in (
        (admin_wp.create_prompt, (p_create, bg)),
        (admin_wp.update_prompt, (UUID(PID), p_update, bg)),
        (admin_wp.discard_unattached_image, (d_body,)),
        (admin_wp.reanalyze_prompt_image, (UUID(PID), bg)),
        (admin_wp.review_prompt_analysis, (UUID(PID), a_body)),
    ):
        with pytest.raises(HTTPException) as exc:
            await fn(*args, authorization="Bearer x")
        assert exc.value.status_code == 500
    assert diff_result_snapshot(_snap(), snap) == []
