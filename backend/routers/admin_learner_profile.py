"""Learner profile cards (ADMINIA-0074 FR-024, FR-030, FR-031; plan 5.4;
G09-T04).

* ``GET /admin/learners/{ref}/overview`` — admin. The Tổng quan tab: alerts,
  goal, continuity, assigned work, scores over time and the right column.
  Each block is read on its own; a failed block is ``null`` and named in
  ``sources_failed`` while the others still answer (200). Read only.
* ``POST /admin/learners/{ref}/goal/resolve`` — admin (G09-T04b, FR-030).
  ``{use: 'admin'|'learner'}`` copies that goal onto both the profile and the
  account and logs it (``fn_learner_goal_resolve``, mig 452), then answers the
  goal block read back. 409 ``no_conflict`` when there is nothing to resolve;
  503 ``goal_write_failed`` when the write did not happen (also before 452 is
  applied).
* ``GET /admin/learners/{ref}/ai-cost?window=7|30|90`` — admin (G09-T04c,
  FR-026). The learner's AI spend in the window, by feature; 503
  ``ai_cost_unavailable`` when a source cannot be read (never a smaller sum).
* ``GET /admin/learners/{ref}/log?kind=&cursor=`` — admin (G09-T04c, FR-027).
  The merged system log, newest first, 50 a page; a source that cannot be read
  is named in ``sources_failed``. 422 ``bad_cursor``.
* ``GET /admin/learners/{ref}/attempts?skill=&state=&cursor=`` — admin
  (G09-T04c, FR-025). Every attempt across the skills, newest first, 30 a
  page, each with the admin view that opens it. 422 ``bad_cursor``.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any, Callable

from fastapi import APIRouter, Header, HTTPException, Query, Response

from database import supabase_admin
from models.admin_learner_profile import (AttemptSkill, AttemptState, GoalResolveIn, GoalResolveOut, LearnerAiCost,
                                          LearnerAttempts, LearnerLog, LearnerOverview, LogSource)
from routers.admin import require_admin
from routers.admin_learners import _person, _thresholds
from services import admin_learner_attempts, admin_learner_cost, admin_learner_log
from services import admin_learner_profile as profile
from services import learner_attention, learner_care_notes as care_notes, speaking_progress_4w, test_data_visibility
from services.errors import safe_error

logger = logging.getLogger(__name__)

router = APIRouter(tags=["admin-learners"])


async def _block(name: str, fn: Callable[[], Any], failed: list[str]) -> Any:
    try:
        return await asyncio.to_thread(fn)
    except Exception as exc:
        logger.warning("learner overview: block %s failed (%s)", name, type(exc).__name__)
        failed.append(name)
        return None


@router.get("/admin/learners/{ref}/overview", response_model=LearnerOverview)
async def get_learner_overview(ref: str, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    person = await _person(ref)
    thresholds = await _thresholds()
    hide = await asyncio.to_thread(test_data_visibility.hide_for, email=admin.get("email"), is_admin=True)
    now = datetime.now(timezone.utc)
    failed: list[str] = []
    alert_failed: list[str] = []

    async def _alerts_and_assigned() -> tuple[Any, Any]:
        # Mục 1202 / D-1564: read class_work once and share with both alerts and assigned.
        if person.student_id:
            try:
                shared_work: Any = await asyncio.to_thread(
                    lambda: learner_attention.class_work([person.student_id], now, parallel=True),
                )
                shared_history: Any = learner_attention.history_from_class_work(shared_work, now)
            except Exception as exc:
                logger.warning("learner overview: shared class_work failed (%s)", type(exc).__name__)
                shared_work = None
                shared_history = None
        else:
            shared_work = {}
            shared_history = {}
        return await asyncio.gather(
            _block("alerts", lambda: profile.alerts(
                person, thresholds, now=now, failed_sources=alert_failed, hide_test=hide, history=shared_history,
            ), failed),
            _block("assigned", lambda: profile.assigned(person, now=now, work=shared_work), failed),
        )

    (alerts, assigned), goal, continuity, scores, due_notes = await asyncio.gather(
        _alerts_and_assigned(),
        _block("goal", lambda: profile.goal(person), failed),
        _block("continuity", lambda: profile.continuity(person, now=now), failed),
        _block("scores", lambda: profile.scores(person), failed),
        _block("care_notes", lambda: care_notes.due(person), failed),
    )
    failed.extend(alert_failed)
    if (assigned and assigned["undecided"]) or (alerts and "late_streak" in alerts["undecided"]):
        failed.append("assignments")
    return {"alerts": alerts, "goal": goal, "continuity": continuity, "assigned": assigned,
            "scores": scores, "side": profile.side(due_notes), "sources_failed": sorted(set(failed))}


@router.post("/admin/learners/{ref}/goal/resolve", response_model=GoalResolveOut)
async def resolve_learner_goal(ref: str, body: GoalResolveIn, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    person = await _person(ref)
    try:
        await asyncio.to_thread(profile.resolve_goal, person, body.use,
                                body.seen.model_dump(mode="json"), str(admin.get("id") or "") or None)
    except profile.GoalChanged:
        raise HTTPException(409, {"code": "goal_changed",
                                  "message": "Mục tiêu vừa được sửa sau khi trang mở. Chưa ghi gì; tải lại trang rồi chọn lại."})
    except profile.GoalNotLinked:
        raise HTTPException(409, {"code": "learner_not_linked",
                                  "message": "Hồ sơ này không còn gắn với tài khoản đó. Chưa ghi gì; tải lại trang."})
    except profile.GoalNoConflict:
        raise HTTPException(409, {"code": "no_conflict",
                                  "message": "Hai nguồn mục tiêu đã khớp hoặc một nguồn còn trống. Tải lại trang."})
    except Exception as exc:
        logger.exception("learner goal: resolve failed")
        raise HTTPException(503, {"code": "goal_write_failed",
                                  "message": "Chưa lưu được mục tiêu. Không có thay đổi nào được ghi; thử lại."}) from exc
    # Canonical read-back: the goal as now stored, not the value sent. The
    # write is already committed, so any failure from here on says so.
    try:
        fresh = await _person(person.ref)
        goal = await asyncio.to_thread(profile.goal, fresh)
    except Exception as exc:
        logger.exception("learner goal: read-back failed")
        raise HTTPException(503, {"code": "goal_saved_unreadable",
                                  "message": "Đã lưu mục tiêu nhưng chưa đọc lại được. Tải lại trang."}) from exc
    return {"goal": goal}


@router.get("/admin/learners/{ref}/ai-cost", response_model=LearnerAiCost)
async def get_learner_ai_cost(ref: str, window: int = Query(30),
                              authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    if window not in admin_learner_cost.WINDOWS:
        raise HTTPException(422, {"code": "bad_window", "message": "Chọn 7, 30 hoặc 90 ngày."})
    person = await _person(ref)
    try:
        return await asyncio.to_thread(admin_learner_cost.cost, person, window)
    except Exception as exc:
        logger.warning("learner ai cost: read failed (%s)", type(exc).__name__)
        raise HTTPException(503, {"code": "ai_cost_unavailable",
                                  "message": "Chưa đọc được chi phí AI của học viên này. Thử tải lại."}) from exc


@router.get("/admin/learners/{ref}/log", response_model=LearnerLog)
async def get_learner_log(ref: str, kind: LogSource | None = None, cursor: str | None = Query(None, max_length=512),
                          authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    person = await _person(ref)
    try:
        return await asyncio.to_thread(admin_learner_log.log, person, kind=kind, cursor=cursor)
    except admin_learner_log.BadCursor:
        raise HTTPException(422, {"code": "bad_cursor", "message": "Trang nhật ký không hợp lệ. Tải lại từ đầu."})


@router.get("/admin/learners/{ref}/attempts", response_model=LearnerAttempts)
async def get_learner_attempts(ref: str, skill: AttemptSkill | None = None, state: AttemptState | None = None,
                               cursor: str | None = Query(None, max_length=512),
                               authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    person = await _person(ref)
    try:
        return await asyncio.to_thread(admin_learner_attempts.attempts, person, skill=skill, state=state,
                                       cursor=cursor)
    except admin_learner_attempts.BadCursor:
        raise HTTPException(422, {"code": "bad_cursor", "message": "Trang bài làm không hợp lệ. Tải lại từ đầu."})


@router.get("/admin/learners/{ref}/speaking-progress-4w", response_model=speaking_progress_4w.Progress4wResponse)
async def get_learner_speaking_progress_4w(
    ref: str,
    response: Response,
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    response.headers["Cache-Control"] = "private, no-store"
    person = await _person(ref)
    now = datetime.now(timezone.utc)
    if not person.user_id:
        return speaking_progress_4w.empty_response(now, no_account=True)
    try:
        return await asyncio.to_thread(speaking_progress_4w.compute, supabase_admin, person.user_id, now)
    except speaking_progress_4w.ProgressReadError as exc:
        raise safe_error(
            exc.cause,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được tiến bộ Speaking.",
            context="admin_learner_profile.speaking_progress_4w",
        ) from exc.cause
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được tiến bộ Speaking.",
            context="admin_learner_profile.speaking_progress_4w",
        ) from exc
