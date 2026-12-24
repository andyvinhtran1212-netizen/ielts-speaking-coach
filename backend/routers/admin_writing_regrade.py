"""routers/admin_writing_regrade.py — Sprint 19.4 admin re-grade queue.

Admin side of the student-initiated re-grade flow. The student POSTs the
request via routers/writing_student.py; admins triage it here.

  GET   /admin/writing/regrade-requests          — list (filter status / cohort)
  GET   /admin/writing/regrade-requests/{id}      — single + essay/student context
  PATCH /admin/writing/regrade-requests/{id}      — accept | reject

ADMINIA-0074 FR-062 (G09-T39): "Giữ nguyên điểm" is a reject whose
explanation to the learner has at least ``KEEP_MIN_CHARS`` characters; the
list carries the ``regrade_hours`` threshold (ops thresholds) so the page can
mark overdue requests. No decision deducts the learner's AI grading credits.

Accept un-delivers the essay (delivered → reviewed) so the admin can edit /
AI-regrade in grade.html and re-deliver (reviewed → delivered re-runs the
existing mark-delivered path, which flips this request to 'fulfilled').
Reject is terminal and carries an admin_response shown to the student.

Context (student name, cohort, essay prompt, band) is assembled from
separate indexed queries + a Python join — no PostgREST embed-naming
dependency (same approach as admin_writing_cohorts.py).
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, Field

from database import supabase_admin
from routers.admin import require_admin
from services import instructor_workflow, ops_thresholds
from services.core_attempt_outcomes import observe_writing_batch
from services.core_writing_observation import note_writing_mutation, observe_writing_partial_failure
from services.errors import clip_user_value
from services.essay_regrade_requests import is_delivered_after_request

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/admin/writing/regrade-requests",
    tags=["admin-writing-regrade"],
)

_STATUS_PATTERN = r"^(pending|accepted|rejected|fulfilled)$"
_PROMPT_SNIPPET = 80
# FR-062: "Giữ nguyên điểm" needs a real explanation, not a one-word reply.
KEEP_MIN_CHARS = 40


class RegradeAction(BaseModel):
    action:   str           = Field(..., pattern=r"^(accept|reject)$")
    response: Optional[str]  = Field(None, max_length=1000)


def _decorate(
    requests: list[dict], *, preferred_cohort_id: str | None = None,
) -> list[dict]:
    """Attach student (name/code/cohort) + essay (prompt snippet/task/band)
    context to each request via batched lookups."""
    if not requests:
        return []

    student_ids = sorted({r["student_id"] for r in requests if r.get("student_id")})
    essay_ids   = sorted({r["essay_id"] for r in requests if r.get("essay_id")})

    students = {}
    cohorts = {}
    if student_ids:
        srows = (
            supabase_admin.table("students")
            .select("id, full_name, student_code, cohort_id")
            .in_("id", student_ids)
            .execute()
        ).data or []
        students = {s["id"]: s for s in srows}
        cohort_ids = {s["cohort_id"] for s in srows if s.get("cohort_id")}
        if preferred_cohort_id:
            cohort_ids.add(preferred_cohort_id)
        cohort_ids = sorted(cohort_ids)
        if cohort_ids:
            crows = (
                supabase_admin.table("cohorts")
                .select("id, name")
                .in_("id", cohort_ids)
                .execute()
            ).data or []
            cohorts = {c["id"]: c["name"] for c in crows}

    essays = {}
    bands = {}
    if essay_ids:
        from services.writing_self_practice import filter_committed_essays, run_committed_essay_query

        erows = filter_committed_essays(
            run_committed_essay_query(
                lambda extra: (
                    supabase_admin.table("writing_essays")
                    .select(f"id, prompt_text, task_type, status, delivered_at{extra}")
                    .in_("id", essay_ids)
                    .is_("deleted_at", "null")          # exclude soft-deleted from regrade-request list
                    .execute()
                )
            ).data or []
        )
        essays = {e["id"]: e for e in erows}
        frows = (
            supabase_admin.table("writing_feedback_current")   # GV-1a: current version per essay
            .select("essay_id, overall_band_score")
            .in_("essay_id", essay_ids)
            .execute()
        ).data or []
        bands = {f["essay_id"]: f.get("overall_band_score") for f in frows}

    out = []
    for r in requests:
        s = students.get(r.get("student_id")) or {}
        e = essays.get(r.get("essay_id")) or {}
        prompt = e.get("prompt_text") or ""
        # The canonical list RPC already matched preferred_cohort_id through
        # active membership. Preserve that filter context instead of relabeling
        # a secondary-class result with the legacy primary pointer.
        display_cohort_id = preferred_cohort_id or s.get("cohort_id")
        out.append({
            **r,
            "student_name":  s.get("full_name") or s.get("student_code") or "—",
            "student_code":  s.get("student_code"),
            "cohort_name":   cohorts.get(display_cohort_id),
            "essay_prompt":       (prompt[:_PROMPT_SNIPPET] + "…") if len(prompt) > _PROMPT_SNIPPET else prompt,
            "essay_task_type":    e.get("task_type"),
            "essay_status":       e.get("status"),
            "essay_delivered_at": e.get("delivered_at"),
            "essay_band":         bands.get(r.get("essay_id")),
        })
    return out


@router.get("")
async def list_regrade_requests(
    status: Optional[str]    = Query(default=None, pattern=_STATUS_PATTERN),
    cohort_id: Optional[UUID] = Query(default=None),
    authorization: str | None = Header(None),
):
    """List regrade requests (default: all), newest first. Optional status
    + cohort filters. `cohort_id` resolves to its students first (19.2 pattern)."""
    await require_admin(authorization)

    out = await asyncio.to_thread(_list_regrade_requests_sync, status, cohort_id)
    hours = await _regrade_hours()
    # null + thresholds_failed: the page shows "chưa đọc được ngưỡng" instead
    # of treating every request as on time.
    return {**out, "regrade_hours": hours, "thresholds_failed": hours is None}


async def _regrade_hours() -> Optional[int]:
    """``regrade_hours`` (Cài đặt › Ngưỡng vận hành); None when unreadable."""
    try:
        return (await ops_thresholds.get()).get("regrade_hours")
    except Exception:  # noqa: BLE001 — the threshold is advisory on this list
        logger.exception("[regrade] regrade_hours threshold unavailable")
        return None


def _list_regrade_requests_sync(status: Optional[str], cohort_id: Optional[UUID]):
    # Migration 205 ranks/caps each lane in one SQL statement. Four separate
    # HTTP reads can observe four different snapshots around a concurrent PATCH
    # and silently omit or duplicate a request across lanes.
    try:
        raw = supabase_admin.rpc("fn_list_writing_regrade_requests", {
            "p_status": status,
            "p_cohort_id": str(cohort_id) if cohort_id else None,
        }).execute().data
    except Exception as exc:
        logger.error("[regrade] canonical list failed status=%s cohort=%s: %s", status, cohort_id, exc)
        raise HTTPException(500, "Không thể đọc danh sách yêu cầu chấm lại.")

    result = raw[0] if isinstance(raw, list) and raw else raw
    if not isinstance(result, dict) or not isinstance(result.get("requests"), list) \
            or not isinstance(result.get("capped"), bool):
        raise HTTPException(500, "Máy chủ không trả về danh sách chấm lại hợp lệ.")
    decorated = (
        _decorate(result["requests"], preferred_cohort_id=str(cohort_id))
        if cohort_id else _decorate(result["requests"])
    )
    return {"requests": decorated, "capped": result["capped"]}


@router.get("/{request_id}")
async def get_regrade_request(request_id: UUID, authorization: str | None = Header(None)):
    await require_admin(authorization)

    return await asyncio.to_thread(_get_regrade_request_sync, request_id)


def _get_regrade_request_sync(request_id: UUID):
    r = (
        supabase_admin.table("essay_regrade_requests")
        .select("*").eq("id", str(request_id)).limit(1).execute()
    ).data
    if not r:
        raise HTTPException(404, "Không tìm thấy yêu cầu chấm lại.")
    return _decorate(r)[0]


@router.patch("/{request_id}")
@observe_writing_partial_failure
async def action_regrade_request(
    request_id: UUID,
    body: RegradeAction,
    authorization: str | None = Header(None),
):
    """Accept (→ un-deliver essay to 'reviewed' for re-handling) or reject
    (terminal, requires a response shown to the student)."""
    admin = await require_admin(authorization)

    decorated, accepted, request = await asyncio.to_thread(
        _action_regrade_request_sync, request_id, body, admin,
    )
    if accepted:
        await observe_writing_batch([str(request.get("essay_id"))])
    return decorated


def _action_regrade_request_sync(request_id: UUID, body: RegradeAction, admin: dict):
    if body.action == "reject":
        if not (body.response or "").strip():
            raise HTTPException(400, "Vui lòng nhập lý do từ chối.")
        if len(body.response.strip()) < KEEP_MIN_CHARS:
            raise HTTPException(
                400, f"Giải thích gửi học viên cần ít nhất {KEEP_MIN_CHARS} ký tự.",
            )

    # Migration 205 owns the cross-table state transition. Reading and then
    # updating the request/essay through separate PostgREST calls creates a saga:
    # a failure or concurrent action can leave the essay hidden while the request
    # remains pending/rejected. The RPC locks and changes both rows atomically.
    try:
        raw = supabase_admin.rpc("fn_action_writing_regrade_request", {
            "p_request_id": str(request_id),
            "p_admin_id": admin["id"],
            "p_action": body.action,
            "p_response": body.response.strip() if body.response else None,
        }).execute().data
    except Exception as exc:
        logger.error("[regrade] atomic action failed request=%s: %s", request_id, exc)
        raise HTTPException(500, "Không thể xử lý yêu cầu chấm lại.")

    result = raw[0] if isinstance(raw, list) and raw else raw
    if not isinstance(result, dict):
        raise HTTPException(500, "Máy chủ không trả về kết quả xử lý hợp lệ.")
    if not result.get("ok"):
        reason = result.get("reason")
        if reason in {"not_found", "essay_not_found"}:
            raise HTTPException(404, "Không tìm thấy yêu cầu hoặc bài viết liên quan.")
        if reason == "response_required":
            raise HTTPException(400, "Vui lòng nhập lý do từ chối.")
        if reason == "already_actioned":
            raise HTTPException(409, f"Yêu cầu đã được xử lý (trạng thái: {result.get('status')}).")
        if reason == "essay_not_delivered":
            if result.get("essay_status") == "reviewed":
                raise HTTPException(
                    409,
                    "Bài đang được sửa. Trả bài là yêu cầu này tự đóng.",
                )
            raise HTTPException(
                409,
                "Bài viết không còn ở trạng thái 'đã trả' — không thể chấp nhận yêu cầu chấm lại.",
            )
        raise HTTPException(400, "Hành động xử lý yêu cầu không hợp lệ.")

    request = result.get("request")
    if not isinstance(request, dict) or str(request.get("id")) != str(request_id):
        raise HTTPException(500, "Máy chủ không xác nhận đúng yêu cầu vừa xử lý.")
    # Only acceptance changes essay visibility. A rejected request is not a
    # failed grading attempt and does not require a new essay-outcome snapshot.
    accepted = request.get("status") == "accepted"
    if accepted:
        essay_id_raw = str(request.get("essay_id") or "")
        note_writing_mutation(essay_id_raw)
        if essay_id_raw:
            try:
                instructor_workflow.sync_revoke_review(UUID(essay_id_raw))
            except Exception as exc:  # noqa: BLE001 — RPC already committed
                logger.warning(
                    "[regrade] post-RPC revoke-sync failed essay=%s: %s",
                    essay_id_raw, exc,
                )
    decorated = _decorate([request])[0]
    return decorated, accepted, request


@router.post("/{request_id}/mark-fulfilled")
async def mark_regrade_request_fulfilled(
    request_id: UUID,
    authorization: str | None = Header(None),
):
    """Mục 885 (D-1123): manually close a pending regrade request when its essay
    is already `delivered` with `delivered_at > request.created_at`."""
    admin = await require_admin(authorization)
    return await asyncio.to_thread(_mark_fulfilled_sync, request_id, admin)


def _mark_fulfilled_sync(request_id: UUID, admin: dict):
    try:
        req_resp = (
            supabase_admin.table("essay_regrade_requests")
            .select("*")
            .eq("id", str(request_id))
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[regrade-885] mark-fulfilled lookup failed request=%s: %s", request_id, exc)
        raise HTTPException(500, "Không thể đọc yêu cầu chấm lại.")
    req_rows = getattr(req_resp, "data", None)
    if not isinstance(req_rows, list) or not req_rows or not isinstance(req_rows[0], dict):
        raise HTTPException(404, "Không tìm thấy yêu cầu chấm lại.")
    req = req_rows[0]
    if req.get("status") != "pending":
        raise HTTPException(
            409, f"Yêu cầu đã được xử lý (trạng thái: {clip_user_value(req.get('status'))}).",
        )

    essay_id = str(req.get("essay_id") or "")
    try:
        essay_resp = (
            supabase_admin.table("writing_essays")
            .select("id, status, delivered_at")
            .eq("id", essay_id)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[regrade-885] mark-fulfilled essay lookup failed essay=%s: %s", essay_id, exc)
        raise HTTPException(500, "Không thể đọc trạng thái bài viết.")
    essay_rows = getattr(essay_resp, "data", None)
    if not isinstance(essay_rows, list) or not essay_rows or not isinstance(essay_rows[0], dict):
        raise HTTPException(404, "Không tìm thấy bài viết liên quan.")
    essay = essay_rows[0]
    if not is_delivered_after_request(essay.get("status"), essay.get("delivered_at"), req.get("created_at")):
        raise HTTPException(
            409,
            "Chỉ đánh dấu đã chấm lại khi bài đã được trả lại sau thời điểm học viên gửi yêu cầu.",
        )

    now_iso = datetime.now(timezone.utc).isoformat()
    actor_id = str(admin["id"]) if isinstance(admin, dict) and admin.get("id") else None
    try:
        upd_resp = (
            supabase_admin.table("essay_regrade_requests")
            .update({
                "status": "fulfilled",
                "admin_id": actor_id,
                "actioned_at": now_iso,
                "fulfilled_at": now_iso,
            })
            .eq("id", str(request_id))
            .eq("status", "pending")
            .execute()
        )
    except Exception as exc:
        logger.error("[regrade-885] mark-fulfilled update failed request=%s: %s", request_id, exc)
        raise HTTPException(500, "Không thể cập nhật trạng thái yêu cầu chấm lại.")
    upd_rows = getattr(upd_resp, "data", None)
    if not isinstance(upd_rows, list) or not upd_rows or not isinstance(upd_rows[0], dict):
        raise HTTPException(409, "Yêu cầu vừa được cập nhật ở phiên khác; vui lòng tải lại.")
    return _decorate(upd_rows)[0]
