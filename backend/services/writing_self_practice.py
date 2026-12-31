"""services/writing_self_practice.py — WRITINGSELF-0106 (D-020 K-D20c) Option (b).

Dedicated Writing self-practice service. Never creates `writing_assignments`
or `writing_drafts` rows so class access bridges, credit classification, and
teacher/admin review queues stay strictly isolated.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from datetime import datetime, time, timedelta, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

from fastapi import BackgroundTasks, HTTPException
from fastapi.responses import JSONResponse

from config import settings
from database import supabase_admin
from services import activation_gate, credits, essay_service, test_data_visibility
from services.access_code_permissions import (
    get_user_access_code_permissions,
    get_user_access_code_permissions_with_status,
    has_writing_permission,
)
from services.spam_detector import detect_flags, format_flag_explanation_vi
from services.student_service import account_display_name, fetch_linked_student
from services.writing_image_access import attach_signed_image_urls

logger = logging.getLogger(__name__)

_SAIGON_TZ = ZoneInfo("Asia/Saigon")
_ALLOWED_TASK_TYPES = frozenset({"task1_academic", "task1_general", "task2"})
_PROMPT_SELECT = (
    "id, task_type, title, prompt_text, prompt_image_url, "
    "prompt_image_analysis, prompt_image_analysis_reviewed, is_active, exam_only"
)
_SESSION_SELECT = (
    "id, student_id, user_id, prompt_id, status, draft_text, word_count, "
    "paste_events, elapsed_seconds, started_at, submitted_at, essay_id, "
    "submit_request_id, submit_lease_expires_at, submit_lease_generation, "
    "submit_text_sha256, created_at, updated_at"
)

_CREDIT_ERRORS = (credits.CreditUnavailable, credits.CreditRefused, credits.CreditReplay)
_WRITING_CREDIT_MESSAGES = {
    "credits_unavailable": "Chưa kiểm tra được lượt chấm. Bài viết của bạn vẫn được giữ, vui lòng thử nộp lại sau ít phút.",
    "insufficient_credits": "Bạn đã dùng hết lượt chấm AI. Bài viết của bạn vẫn được giữ.",
    "no_entitlement": "Tài khoản chưa có khoá học dùng được cho phần Writing.",
    "request_key_conflict": "Bài nộp này trùng với một lần nộp khác. Vui lòng tải lại trang.",
    "not_owner": "Không tìm thấy bài nộp.",
    "grading_in_progress": "Bài này đang được chấm. Vui lòng đợi kết quả.",
    "already_graded": "Bài này đã được chấm.",
}


def is_enabled() -> bool:
    return bool(settings.WRITING_SELF_PRACTICE_ENABLED) and bool(settings.WRITING_PROMPT_BANK_ENABLED)


def daily_limit() -> int:
    return max(int(getattr(settings, "WRITING_SELF_PRACTICE_DAILY_LIMIT", 3) or 3), 1)


COMMITTED_ESSAY_OR_FILTER = "is_self_practice.is.false,self_practice_committed.is.true"


def is_missing_column_error(exc: Exception, column: str = "is_self_practice") -> bool:
    """True only when PostgREST/PG rejects a column absent before migration 515."""
    msg = str(exc).lower()
    return column.lower() in msg and ("does not exist" in msg or "42703" in msg or "pgrst204" in msg)


def is_missing_committed_filter_error(exc: Exception) -> bool:
    """True only when PostgREST/PG rejects self-practice columns absent pre-515."""
    return (
        is_missing_column_error(exc, "self_practice_committed")
        or is_missing_column_error(exc, "is_self_practice")
    )


def is_missing_rpc_error(exc: Exception, rpc_name: str = "fn_admin_writing_queue_page_v2") -> bool:
    """True only when PostgREST/PG rejects an RPC absent before migration 515."""
    msg = str(exc).lower()
    return rpc_name.lower() in msg and (
        "does not exist" in msg
        or "could not find the function" in msg
        or "42883" in msg
        or "pgrst202" in msg
    )


def filter_committed_essays(rows: list[dict]) -> list[dict]:
    """Exclude uncommitted provisional self-practice rows and strip helper column."""
    return [
        {k: v for k, v in r.items() if k != "self_practice_committed"}
        for r in rows
        if r.get("self_practice_committed") is not False
    ]


def apply_committed_essay_filter(query: Any, or_filter: str | None = COMMITTED_ESSAY_OR_FILTER):
    """Apply PostgREST DB-side committed-essay filter BEFORE .limit()/count='exact'."""
    if or_filter and hasattr(query, "or_"):
        return query.or_(or_filter)
    return query


def run_committed_essay_query(build_fn: Any):
    """Execute ``build_fn(extra_col)`` selecting ``self_practice_committed``,
    degrading cleanly to pre-515 schemas when the column does not exist yet."""
    try:
        return build_fn(", self_practice_committed")
    except Exception as exc:
        if is_missing_committed_filter_error(exc):
            return build_fn("")
        raise


def run_committed_essay_filtered(build_fn: Any):
    """Execute ``build_fn(extra_col, or_filter)`` filtering committed rows IN DB
    BEFORE ``.limit()`` / ``count='exact'``; falls back on pre-515 GET 42703."""
    try:
        return build_fn(", self_practice_committed", COMMITTED_ESSAY_OR_FILTER)
    except Exception as exc:
        if is_missing_committed_filter_error(exc):
            return build_fn("", None)
        raise


def has_committed_essay_columns(sb: Any) -> bool:
    """Non-HEAD 1-row GET probe to detect whether migration 515 columns exist
    (avoids PostgREST empty-body HTTP 400 on HEAD queries pre-515)."""
    try:
        sb.table("writing_essays").select("id, is_self_practice, self_practice_committed").limit(1).execute()
        return True
    except Exception as exc:
        if is_missing_committed_filter_error(exc):
            return False
        raise


def count_uncommitted_essays(
    sb: Any, *, student_id: str | None = None, undelivered_only: bool = False,
) -> int:
    """Count uncommitted provisional self-practice rows via bounded GET
    (never HEAD, so pre-515 PostgREST returns JSON 42703 instead of empty 400)."""
    try:
        q = (
            sb.table("writing_essays")
            .select("id", count="exact")
            .is_("deleted_at", "null")
            .eq("self_practice_committed", False)
        )
        if student_id:
            q = q.eq("student_id", student_id)
        if undelivered_only:
            q = q.is_("delivered_at", "null")
        res = q.limit(1).execute()
        return int(res.count or 0)
    except Exception as exc:
        if is_missing_committed_filter_error(exc):
            return 0
        raise


def _paste_char_count(evt: Any) -> int:
    if not isinstance(evt, dict):
        return 0
    try:
        return int(evt.get("char_count") or 0)
    except (TypeError, ValueError):
        return 0


def _saigon_window(now: datetime | None = None) -> tuple[str, str]:
    now_local = (now or datetime.now(timezone.utc)).astimezone(_SAIGON_TZ)
    quota_date = now_local.date()
    reset_dt = datetime.combine(quota_date + timedelta(days=1), time.min, tzinfo=_SAIGON_TZ)
    return quota_date.isoformat(), reset_dt.isoformat()


def _text_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _unwrap_rpc(raw: Any) -> dict:
    data = raw[0] if isinstance(raw, list) and len(raw) == 1 else raw
    if isinstance(data, dict) and len(data) == 1:
        only_val = next(iter(data.values()))
        if isinstance(only_val, dict):
            data = only_val
    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected self-practice RPC payload: {type(data).__name__}")
    return data


def _credit_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, credits.CreditRefused):
        detail = {
            "error_code": exc.code,
            "credit_source": exc.credit_source,
            "message": _WRITING_CREDIT_MESSAGES.get(exc.code, exc.code),
        }
        if exc.code == "insufficient_credits":
            detail["balance"] = exc.balance
        return HTTPException(exc.status_code, detail=detail)
    if isinstance(exc, credits.CreditReplay):
        return HTTPException(409, detail={
            "error_code": exc.code,
            "message": _WRITING_CREDIT_MESSAGES.get(exc.code, exc.code),
        })
    return HTTPException(503, detail={
        "error_code": "credits_unavailable",
        "message": _WRITING_CREDIT_MESSAGES["credits_unavailable"],
    })


def _prompt_public_view(prompt: dict) -> dict:
    item = {
        "id": str(prompt["id"]),
        "task_type": prompt.get("task_type"),
        "title": prompt.get("title"),
        "prompt_text": prompt.get("prompt_text"),
        "prompt_image_url": prompt.get("prompt_image_url"),
    }
    attach_signed_image_urls([item])
    return item


def _prompt_is_visible(prompt: dict, viewer_email: Optional[str]) -> bool:
    if not prompt:
        return False
    if test_data_visibility.hide_for(email=viewer_email) and test_data_visibility.is_test_label(prompt.get("title")):
        return False
    return True


_EXAM_ONLY_SUBMIT_MESSAGE = (
    "Đề này đã được giữ lại cho kỳ thi nên chưa chấm được. Bài bạn viết vẫn còn nguyên."
)
_PROMPT_WITHDRAWN_MSG = "Đề này hiện không còn mở để tự luyện."
_PROMPT_WITHDRAWN_DRAFT_NOTE = "Chữ bạn đã viết còn ở trang Bài viết của tôi, bạn sao chép ra được."


def _has_unfinished_draft_sync(client: Any, student_id: Optional[str], prompt_id: str) -> bool:
    if not student_id:
        return False
    try:
        rows = (
            client.table("writing_self_practice_sessions")
            .select("id, status, draft_text, submit_lease_expires_at")
            .eq("student_id", str(student_id))
            .eq("prompt_id", str(prompt_id))
            .in_("status", ["in_progress", "submitting"])
            .limit(5)
            .execute()
        ).data or []
    except Exception:  # noqa: BLE001 — never hide the 409 behind a draft lookup error
        return False
    now = datetime.now(timezone.utc)
    for row in rows:
        if not str(row.get("draft_text") or "").strip():
            continue
        if row.get("status") == "submitting" and _lease_still_active(row.get("submit_lease_expires_at"), now):
            continue
        return True
    return False


def _parse_utc_ts(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _lease_still_active(value: Any, now: datetime) -> bool:
    lease = _parse_utc_ts(value)
    return lease is not None and lease > now


def _check_prompt_status_flags(
    prompt: dict,
    *,
    db: Any = None,
    student_id: Optional[str] = None,
    allow_inactive: bool = False,
    allow_exam_only: bool = False,
) -> None:
    if not allow_inactive and not prompt.get("is_active"):
        code = "prompt_inactive"
    elif not allow_exam_only and prompt.get("exam_only"):
        code = "prompt_exam_only"
    else:
        return
    message = _PROMPT_WITHDRAWN_MSG
    if _has_unfinished_draft_sync(db or supabase_admin, student_id, str(prompt["id"])):
        message = f"{_PROMPT_WITHDRAWN_MSG} {_PROMPT_WITHDRAWN_DRAFT_NOTE}"
    raise HTTPException(409, {"error_code": code, "message": message})


def _validate_prompt_for_self_practice(
    prompt_id: str,
    viewer_email: Optional[str],
    *,
    db: Any = None,
    allow_inactive: bool = False,
    allow_exam_only: bool = False,
    student_id: Optional[str] = None,
) -> dict:
    client = db or supabase_admin
    rows = (
        client.table("writing_prompts")
        .select(_PROMPT_SELECT)
        .eq("id", str(prompt_id))
        .limit(1)
        .execute()
    ).data or []
    if not rows:
        raise HTTPException(404, {"error_code": "prompt_not_found", "message": "Không tìm thấy đề Writing."})
    prompt = rows[0]
    if not _prompt_is_visible(prompt, viewer_email):
        raise HTTPException(404, {"error_code": "prompt_not_found", "message": "Không tìm thấy đề Writing."})
    _check_prompt_status_flags(
        prompt,
        db=client,
        student_id=student_id,
        allow_inactive=allow_inactive,
        allow_exam_only=allow_exam_only,
    )
    if prompt.get("task_type") not in _ALLOWED_TASK_TYPES or not (prompt.get("prompt_text") or "").strip():
        raise HTTPException(409, {"error_code": "prompt_invalid", "message": "Nội dung đề chưa sẵn sàng để tự luyện."})
    return prompt


def _resolve_actor_sync(auth_user: dict) -> tuple[Optional[dict], Optional[str], Optional[str]]:
    """Return (student_dict, ineligible_reason, ineligible_message) under strict FR-001."""
    user_id = str(auth_user["id"])
    activation_gate.ensure_account_active(user_id)
    account_name = account_display_name(auth_user)
    student = fetch_linked_student(supabase_admin, user_id, account_name)
    if not student:
        archived_rows = (
            supabase_admin.table("students")
            .select("archived_at")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        ).data or []
        if any(r.get("archived_at") for r in archived_rows):
            return None, "student_archived", "Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên."
        return None, "no_student_profile", "Bạn chưa có hồ sơ học viên để sử dụng Writing tự luyện."
    if account_name:
        student = {**student, "account_name": account_name}

    # STRICT FR-001: never use student_has_writing_assignment (assignment bridge).
    perms = get_user_access_code_permissions(user_id)
    if not has_writing_permission(perms):
        from services.expired_code_notice import expired_scope_403_detail
        return (
            student,
            "writing_permission_required",
            expired_scope_403_detail(
                user_id,
                ("writing",),
                "Quyền Writing chưa được kích hoạt cho tài khoản này. Liên hệ admin để được hỗ trợ.",
                live_permissions=perms,
            ),
        )
    return student, None, None


def _require_enabled_and_eligible_sync(auth_user: dict) -> dict:
    if not is_enabled():
        raise HTTPException(
            403,
            {"error_code": "self_practice_disabled", "message": "Tính năng tự luyện Writing chưa được bật."},
        )
    student, reason, message = _resolve_actor_sync(auth_user)
    if reason is not None or student is None:
        raise HTTPException(403, {"error_code": reason or "writing_permission_required", "message": message})
    return student


def _quota_summary_sync(user_id: str) -> dict:
    limit = daily_limit()
    quota_date, reset_at = _saigon_window()
    rows = (
        supabase_admin.table("writing_self_practice_daily_quota")
        .select("used_count")
        .eq("user_id", user_id)
        .eq("quota_date", quota_date)
        .limit(1)
        .execute()
    ).data or []
    used = int(rows[0].get("used_count") or 0) if rows else 0
    return {
        "limit": limit,
        "used": used,
        "remaining": max(0, limit - used),
        "quota_date": quota_date,
        "timezone": "Asia/Saigon",
        "reset_at": reset_at,
    }


def _get_eligibility_sync(auth_user: dict) -> dict:
    user_id = str(auth_user["id"])
    limit = daily_limit()
    quota_date, reset_at = _saigon_window()
    if not is_enabled():
        return {
            "enabled": False,
            "eligible": False,
            "reason": "self_practice_disabled",
            "limit": limit,
            "used": 0,
            "remaining": 0,
            "quota_date": quota_date,
            "timezone": "Asia/Saigon",
            "reset_at": reset_at,
            "active_sessions": [],
        }

    student, reason, _message = _resolve_actor_sync(auth_user)
    if reason is not None or student is None:
        return {
            "enabled": True,
            "eligible": False,
            "reason": reason,
            "limit": limit,
            "used": 0,
            "remaining": 0,
            "quota_date": quota_date,
            "timezone": "Asia/Saigon",
            "reset_at": reset_at,
            "active_sessions": [],
        }

    quota = _quota_summary_sync(user_id)
    active_rows = (
        supabase_admin.table("writing_self_practice_sessions")
        .select("id, prompt_id, status, word_count, updated_at")
        .eq("student_id", str(student["id"]))
        .in_("status", ["in_progress", "submitting"])
        .order("updated_at", desc=True)
        .limit(20)
        .execute()
    ).data or []
    return {
        "enabled": True,
        "eligible": True,
        "reason": None,
        **quota,
        "active_sessions": [
            {
                "session_id": str(r["id"]),
                "prompt_id": str(r["prompt_id"]),
                "status": r.get("status"),
                "word_count": int(r.get("word_count") or 0),
                "updated_at": r.get("updated_at"),
            }
            for r in active_rows
        ],
    }


def resolve_student_for_unfinished_drafts_sync(auth_user: dict) -> dict:
    """Resolve active account and non-archived student profile (mục 1294, D-1701)."""
    user_id = str(auth_user["id"])
    activation_gate.ensure_account_active(user_id)
    account_name = account_display_name(auth_user)
    student = fetch_linked_student(supabase_admin, user_id, account_name)
    if not student:
        archived_rows = (
            supabase_admin.table("students")
            .select("archived_at")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        ).data or []
        if any(r.get("archived_at") for r in archived_rows):
            raise HTTPException(
                403,
                {"error_code": "student_archived", "message": "Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên."},
            )
        raise HTTPException(
            403,
            {"error_code": "no_student_profile", "message": "Bạn chưa có hồ sơ học viên để sử dụng Writing tự luyện."},
        )
    if account_name:
        student = {**student, "account_name": account_name}
    return student


def _list_unfinished_drafts_for_student_sync(student: dict, auth_user: dict) -> dict:
    """Read-only list of non-empty unfinished drafts that cannot be resumed (mục 1294, D-1701).

    Filters by prompt state BEFORE slicing the 20 newest rows (sorted by
    ``updated_at DESC, id DESC``), fails closed with 503 when permission or
    prompt lookups fail, and never leaks prompt text or non-public titles.
    """
    user_id = str(auth_user["id"])
    student_id = str(student["id"])
    viewer_email = auth_user.get("email")

    perms, perm_failed = get_user_access_code_permissions_with_status(user_id)
    if perm_failed:
        raise HTTPException(
            503,
            {"error_code": "permissions_unavailable", "message": "Chưa kiểm tra được quyền Writing. Vui lòng thử lại sau ít phút."},
        )
    has_access = has_writing_permission(perms)

    page_size = 500
    sessions: list[dict] = []
    offset = 0
    while True:
        batch = (
            supabase_admin.table("writing_self_practice_sessions")
            .select("id, prompt_id, status, draft_text, word_count, updated_at, submit_lease_expires_at")
            .eq("student_id", student_id)
            .in_("status", ["in_progress", "submitting"])
            .order("updated_at", desc=True)
            .order("id", desc=True)
            .range(offset, offset + page_size - 1)
            .execute()
        ).data or []
        sessions.extend(batch)
        if len(batch) < page_size:
            break
        offset += page_size

    now = datetime.now(timezone.utc)
    candidates: list[dict] = []
    for sess in sessions:
        draft_text = str(sess.get("draft_text") or "")
        if not draft_text.strip():
            continue
        if sess.get("status") == "submitting" and _lease_still_active(sess.get("submit_lease_expires_at"), now):
            continue
        candidates.append(sess)

    if not candidates:
        return {"drafts": []}

    prompt_ids = sorted({str(s["prompt_id"]) for s in candidates if s.get("prompt_id")})
    prompts_by_id: dict[str, dict] = {}
    try:
        for start in range(0, len(prompt_ids), 200):
            chunk = prompt_ids[start:start + 200]
            rows = (
                supabase_admin.table("writing_prompts")
                .select("id, title, task_type, prompt_text, is_active, exam_only")
                .in_("id", chunk)
                .execute()
            ).data or []
            for row in rows:
                prompts_by_id[str(row["id"])] = row
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] unfinished-drafts prompt lookup failed student=%s: %s", student_id, exc)
        raise HTTPException(
            503,
            {"error_code": "prompts_unavailable", "message": "Chưa kiểm tra được trạng thái đề Writing. Vui lòng thử lại sau ít phút."},
        ) from None

    drafts: list[dict] = []
    for sess in candidates:
        prompt = prompts_by_id.get(str(sess.get("prompt_id") or ""))
        prompt_open = bool(
            prompt
            and _prompt_is_visible(prompt, viewer_email)
            and prompt.get("is_active")
            and not prompt.get("exam_only")
            and prompt.get("task_type") in _ALLOWED_TASK_TYPES
            and (prompt.get("prompt_text") or "").strip()
        )
        if has_access and prompt_open:
            continue
        reason = "access_ended" if not has_access else "prompt_withdrawn"
        title = (prompt.get("title") if (prompt_open and prompt) else None) or None
        drafts.append({
            "session_id": str(sess["id"]),
            "draft_text": str(sess.get("draft_text") or ""),
            "word_count": int(sess.get("word_count") or 0),
            "updated_at": sess.get("updated_at"),
            "reason": reason,
            "prompt_title": title,
        })

    _epoch = datetime.min.replace(tzinfo=timezone.utc)
    drafts.sort(
        key=lambda d: (_parse_utc_ts(d["updated_at"]) or _epoch, d["session_id"]),
        reverse=True,
    )
    return {"drafts": drafts[:20]}


async def list_unfinished_drafts(auth_user: dict, *, content_window_closed) -> dict:
    if not is_enabled():
        return {"drafts": []}
    student = await asyncio.to_thread(resolve_student_for_unfinished_drafts_sync, auth_user)
    if await content_window_closed(student):
        return {"drafts": []}
    return await asyncio.to_thread(_list_unfinished_drafts_for_student_sync, student, auth_user)


async def get_eligibility(auth_user: dict) -> dict:
    return await asyncio.to_thread(_get_eligibility_sync, auth_user)


def _format_session_out(session: dict, prompt: Optional[dict], quota: dict) -> dict:
    return {
        "session_id": str(session["id"]),
        "prompt_id": str(session["prompt_id"]),
        "status": session.get("status"),
        "draft_text": session.get("draft_text") or "",
        "word_count": int(session.get("word_count") or 0),
        "elapsed_seconds": int(session.get("elapsed_seconds") or 0),
        "paste_events": session.get("paste_events") or [],
        "essay_id": str(session["essay_id"]) if session.get("essay_id") else None,
        "started_at": session.get("started_at"),
        "submitted_at": session.get("submitted_at"),
        "updated_at": session.get("updated_at"),
        "prompt": _prompt_public_view(prompt) if prompt else None,
        "quota": quota,
    }


def has_active_session_for_prompt_sync(auth_user: dict, prompt_id: str) -> bool:
    """Read-only check for maintenance guard: True when this learner has an
    ``in_progress`` or ``submitting`` session on ``prompt_id`` (even if empty).
    """
    user_id = str(auth_user["id"])
    student = fetch_linked_student(supabase_admin, user_id, account_display_name(auth_user))
    if not student:
        return False
    rows = (
        supabase_admin.table("writing_self_practice_sessions")
        .select("id")
        .eq("student_id", str(student["id"]))
        .eq("prompt_id", str(prompt_id))
        .in_("status", ["in_progress", "submitting"])
        .limit(1)
        .execute()
    ).data or []
    return bool(rows)


def _create_or_resume_session_sync(auth_user: dict, prompt_id: str) -> dict:
    student = _require_enabled_and_eligible_sync(auth_user)
    user_id = str(auth_user["id"])
    student_id = str(student["id"])
    viewer_email = auth_user.get("email")
    prompt = _validate_prompt_for_self_practice(
        prompt_id,
        viewer_email,
        allow_inactive=True,
        allow_exam_only=True,
    )

    def _find_active() -> Optional[dict]:
        rows = (
            supabase_admin.table("writing_self_practice_sessions")
            .select(_SESSION_SELECT)
            .eq("student_id", student_id)
            .eq("prompt_id", str(prompt_id))
            .in_("status", ["in_progress", "submitting"])
            .limit(1)
            .execute()
        ).data or []
        return rows[0] if rows else None

    existing = _find_active()
    has_started_work = bool(
        existing
        and (
            existing.get("status") == "submitting"
            or (existing.get("status") == "in_progress" and (existing.get("draft_text") or "").strip())
        )
    )
    if not has_started_work:
        _check_prompt_status_flags(prompt, student_id=student_id)

    quota = _quota_summary_sync(user_id)
    if existing:
        return {"reused": True, **_format_session_out(existing, prompt, quota)}

    try:
        inserted = (
            supabase_admin.table("writing_self_practice_sessions")
            .insert({
                "student_id": student_id,
                "user_id": user_id,
                "prompt_id": str(prompt_id),
                "status": "in_progress",
                "draft_text": "",
                "paste_events": [],
                "elapsed_seconds": 0,
            })
            .execute()
        ).data or []
    except Exception as exc:
        msg = str(exc).lower()
        if "23505" in msg or "duplicate key" in msg or "uq_writing_self_practice_in_progress" in msg:
            existing = _find_active()
            if existing:
                return {"reused": True, **_format_session_out(existing, prompt, quota)}
        raise

    if not inserted:
        existing = _find_active()
        if existing:
            return {"reused": True, **_format_session_out(existing, prompt, quota)}
        raise HTTPException(500, "Không thể tạo phiên tự luyện. Vui lòng thử lại.")

    return {"reused": False, **_format_session_out(inserted[0], prompt, quota)}


async def create_or_resume_session(auth_user: dict, prompt_id: str) -> dict:
    return await asyncio.to_thread(_create_or_resume_session_sync, auth_user, prompt_id)


def _load_owned_session(session_id: str, student_id: str) -> dict:
    rows = (
        supabase_admin.table("writing_self_practice_sessions")
        .select(_SESSION_SELECT)
        .eq("id", str(session_id))
        .eq("student_id", str(student_id))
        .limit(1)
        .execute()
    ).data or []
    if not rows:
        raise HTTPException(404, {"error_code": "session_not_found", "message": "Không tìm thấy phiên tự luyện."})
    return rows[0]


def _get_session_sync(auth_user: dict, session_id: str) -> dict:
    student = _require_enabled_and_eligible_sync(auth_user)
    user_id = str(auth_user["id"])
    sess = _load_owned_session(session_id, str(student["id"]))
    prompt_rows = (
        supabase_admin.table("writing_prompts")
        .select(_PROMPT_SELECT)
        .eq("id", str(sess["prompt_id"]))
        .limit(1)
        .execute()
    ).data or []
    prompt = prompt_rows[0] if prompt_rows else None
    if sess.get("status") != "submitted" and prompt and not _prompt_is_visible(prompt, auth_user.get("email")):
        raise HTTPException(404, {"error_code": "prompt_not_found", "message": "Không tìm thấy đề Writing."})
    quota = _quota_summary_sync(user_id)
    return _format_session_out(sess, prompt, quota)


async def get_session(auth_user: dict, session_id: str) -> dict:
    return await asyncio.to_thread(_get_session_sync, auth_user, session_id)


def _save_draft_sync(
    auth_user: dict,
    session_id: str,
    *,
    draft_text: str,
    elapsed_seconds: Optional[int],
    paste_events: Optional[list[dict]],
) -> dict:
    student = _require_enabled_and_eligible_sync(auth_user)
    student_id = str(student["id"])
    sess = _load_owned_session(session_id, student_id)
    if sess.get("status") != "in_progress":
        raise HTTPException(409, {"error_code": "session_not_editable", "message": "Bài viết đã nộp hoặc đang được gửi."})

    payload: dict[str, Any] = {"draft_text": draft_text}
    if elapsed_seconds is not None:
        payload["elapsed_seconds"] = max(int(elapsed_seconds), int(sess.get("elapsed_seconds") or 0))
    if paste_events is not None:
        payload["paste_events"] = paste_events

    updated = (
        supabase_admin.table("writing_self_practice_sessions")
        .update(payload)
        .eq("id", str(session_id))
        .eq("student_id", student_id)
        .eq("status", "in_progress")
        .execute()
    ).data or []
    if not updated:
        raise HTTPException(409, {"error_code": "session_not_editable", "message": "Bài viết đã nộp hoặc đang được gửi."})
    row = updated[0]
    return {
        "session_id": str(row["id"]),
        "word_count": int(row.get("word_count") or 0),
        "elapsed_seconds": int(row.get("elapsed_seconds") or 0),
        "updated_at": row.get("updated_at"),
    }


async def save_draft(
    auth_user: dict,
    session_id: str,
    *,
    draft_text: str,
    elapsed_seconds: Optional[int],
    paste_events: Optional[list[dict]],
) -> dict:
    return await asyncio.to_thread(
        _save_draft_sync,
        auth_user,
        session_id,
        draft_text=draft_text,
        elapsed_seconds=elapsed_seconds,
        paste_events=paste_events,
    )


def _build_receipt(
    *,
    session_id: str,
    user_id: str,
    essay_id: str,
    job_id: Optional[str],
    status: str = "submitted",
    is_flagged: bool = False,
    flag_reasons: Optional[list[str]] = None,
    message: Optional[str] = None,
    replayed: bool = False,
    eta_seconds: Optional[int] = None,
) -> dict:
    quota = _quota_summary_sync(user_id)
    out = {
        "session_id": str(session_id),
        "essay_id": str(essay_id),
        "job_id": str(job_id) if job_id else None,
        "status": status,
        "is_flagged": is_flagged,
        "flag_reasons": flag_reasons or [],
        "eta_seconds": eta_seconds if eta_seconds is not None else essay_service.estimate_eta_seconds(
            analysis_level=3,
            selected_model=essay_service.default_grading_model(3),
            grading_tier="standard",
        ),
        "message": message or "Bài viết đã được nộp. Kết quả AI sẽ sẵn sàng sau ít phút.",
        "replayed": replayed,
        "quota": quota,
    }
    return out


def ensure_self_practice_job_dispatched(
    essay_id: str,
    background_tasks: BackgroundTasks | None = None,
) -> Optional[str]:
    """Ensure a self-practice essay's analyze job has at most one live BG dispatch.

    Safe across duplicate replays and `/submission` polling: returns the job_id,
    scheduling `_bg_grade_essay(..., cas_queued=True)` only when the job is still
    `queued` and `background_tasks` is provided.
    """
    rows = (
        supabase_admin.table("writing_jobs")
        .select("id, status")
        .eq("essay_id", str(essay_id))
        .eq("job_type", "analyze")
        .limit(1)
        .execute()
    ).data or []
    if not rows:
        return None
    job = rows[0]
    job_id = str(job["id"])
    if job.get("status") == "queued" and background_tasks is not None:
        background_tasks.add_task(
            essay_service._bg_grade_essay,
            str(essay_id),
            job_id,
            cas_queued=True,
        )
    return job_id


def _release_quota_lease(
    *,
    request_id: str,
    lease_generation: Optional[int],
    essay_id: Optional[str] = None,
) -> Optional[str]:
    try:
        res = supabase_admin.rpc("fn_writing_self_practice_release", {
            "p_request_id": request_id,
            "p_lease_generation": lease_generation,
            "p_essay_id": essay_id,
        }).execute()
        return _unwrap_rpc(res.data).get("status")
    except Exception as exc:  # noqa: BLE001 — best-effort cleanup
        logger.warning("[self-practice] quota release failed req=%s gen=%s: %s", request_id, lease_generation, exc)
        return None


def _tombstone_uncommitted_essay(essay_id: str) -> None:
    try:
        (
            supabase_admin.table("writing_essays")
            .update({"deleted_at": datetime.now(timezone.utc).isoformat()})
            .eq("id", str(essay_id))
            .eq("is_self_practice", True)
            .eq("self_practice_committed", False)
            .execute()
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] tombstone failed essay=%s: %s", essay_id, exc)


def _rollback_orphan_essay(essay_id: str, *, only_uncommitted: bool = True) -> None:
    """Release any credit hold and delete the uncommitted orphan essay, or leave a
    ``deleted_at`` tombstone so the orphan reaper retries if credit release fails."""
    if not essay_id:
        return
    try:
        rel_status = credits.release_for_resource_verified(
            essay_service.WRITING_CREDIT_RESOURCE, str(essay_id), "request_failed",
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] orphan credit check failed essay=%s: %s", essay_id, exc)
        rel_status = "failed"
    if rel_status == "failed":
        _tombstone_uncommitted_essay(str(essay_id))
        return
    try:
        q = supabase_admin.table("writing_essays").delete().eq("id", str(essay_id))
        if only_uncommitted:
            q = q.eq("is_self_practice", True).eq("self_practice_committed", False)
        q.execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("[self-practice] orphan essay rollback failed essay=%s: %s", essay_id, exc)
        _tombstone_uncommitted_essay(str(essay_id))


def _release_credit_hold_for_essay(essay_id: Optional[str]) -> None:
    if essay_id:
        _rollback_orphan_essay(str(essay_id), only_uncommitted=True)


def _replay_from_session(
    sess: dict,
    *,
    user_id: str,
    request_id: str,
    explicit_essay_text: Optional[str],
    background_tasks: BackgroundTasks | None,
) -> dict:
    if sess.get("submit_request_id") != str(request_id) or not sess.get("essay_id"):
        raise HTTPException(
            409,
            {"error_code": "session_already_submitted", "message": "Phiên tự luyện này đã được nộp trước đó."},
        )
    if explicit_essay_text is not None and sess.get("submit_text_sha256"):
        if _text_sha256(explicit_essay_text.strip()) != sess.get("submit_text_sha256"):
            raise HTTPException(
                409,
                {"error_code": "request_key_conflict", "message": "Mã yêu cầu nộp bài đã được dùng với nội dung khác."},
            )
    essay_id = str(sess["essay_id"])
    essay_rows = (
        supabase_admin.table("writing_essays")
        .select("id, status, is_flagged, flag_reasons")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    erow = essay_rows[0] if essay_rows else {}
    job_id = ensure_self_practice_job_dispatched(essay_id, background_tasks)
    flagged = bool(erow.get("is_flagged"))
    return _build_receipt(
        session_id=str(sess["id"]),
        user_id=user_id,
        essay_id=essay_id,
        job_id=job_id,
        status="delivered" if flagged else "submitted",
        is_flagged=flagged,
        flag_reasons=erow.get("flag_reasons") or [],
        message="Bài đã nộp nhưng không được chấm do vi phạm kiểm tra nội dung." if flagged else None,
        replayed=True,
    )


def _release_flagged_lease_fenced(session_id: str, request_id: str, lease_generation: int) -> None:
    try:
        supabase_admin.table("writing_self_practice_sessions").update({
            "status": "in_progress",
            "submit_request_id": None,
            "submit_lease_expires_at": None,
        }).eq("id", str(session_id)).eq("status", "submitting").eq("submit_request_id", str(request_id)).eq("submit_lease_generation", int(lease_generation)).execute()
    except Exception as exc:  # noqa: BLE001 — best-effort fenced cleanup
        logger.warning("[self-practice] flagged lease release failed session=%s gen=%s: %s", session_id, lease_generation, exc)


def _classify_flagged_commit_probe(
    sess_row: Optional[dict],
    *,
    request_id: str,
    essay_id: str,
    lease_generation: int,
) -> tuple[str, Optional[str]]:
    if not sess_row:
        return "unknown", None
    if sess_row.get("status") == "submitted" and sess_row.get("essay_id"):
        winning_id = str(sess_row["essay_id"])
        if winning_id == str(essay_id):
            return "committed", winning_id
        return "superseded_committed", winning_id
    if (
        sess_row.get("status") != "submitting"
        or str(sess_row.get("submit_request_id") or "") != str(request_id)
        or sess_row.get("submit_lease_generation") != lease_generation
    ):
        return "confirmed_uncommitted", None
    return "lease_still_active", None


def _probe_flagged_commit_outcome_after_transport_error(
    session_id: str,
    request_id: str,
    essay_id: str,
    lease_generation: int,
) -> tuple[str, Optional[str]]:
    def _read_sess() -> Optional[dict]:
        rows = (
            supabase_admin.table("writing_self_practice_sessions")
            .select("status, essay_id, submit_request_id, submit_lease_generation")
            .eq("id", str(session_id))
            .limit(1)
            .execute()
        ).data or []
        return rows[0] if rows else None

    try:
        sess_row = _read_sess()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] flagged commit readback failed req=%s: %s", request_id, exc)
        return "unknown", None

    verdict, resolved_essay_id = _classify_flagged_commit_probe(
        sess_row, request_id=request_id, essay_id=essay_id, lease_generation=lease_generation
    )
    if verdict != "lease_still_active":
        return verdict, resolved_essay_id

    try:
        rel_rows = (
            supabase_admin.table("writing_self_practice_sessions")
            .update({
                "status": "in_progress",
                "submit_request_id": None,
                "submit_lease_expires_at": None,
            })
            .eq("id", str(session_id))
            .eq("status", "submitting")
            .eq("submit_request_id", str(request_id))
            .eq("submit_lease_generation", int(lease_generation))
            .execute()
        ).data or []
        if rel_rows:
            return "confirmed_uncommitted", None
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] flagged fenced release failed req=%s: %s", request_id, exc)
        return "unknown", None

    try:
        sess_row2 = _read_sess()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] flagged post-release readback failed req=%s: %s", request_id, exc)
        return "unknown", None
    verdict2, resolved2 = _classify_flagged_commit_probe(
        sess_row2, request_id=request_id, essay_id=essay_id, lease_generation=lease_generation
    )
    if verdict2 in ("committed", "superseded_committed", "confirmed_uncommitted"):
        return verdict2, resolved2
    return "unknown", None


def _persist_flagged_self_practice(
    *,
    sess: dict,
    prompt: dict,
    student_id: str,
    user_id: str,
    essay_text: str,
    flags: list[str],
    paste_events: list,
    suspicious_paste: bool,
    request_id: str,
    text_sha256: str,
) -> dict | JSONResponse:
    now_iso = datetime.now(timezone.utc).isoformat()
    claim_raw = supabase_admin.rpc("fn_writing_self_practice_claim_flagged", {
        "p_user_id": str(user_id),
        "p_session_id": str(sess["id"]),
        "p_request_id": str(request_id),
        "p_lease_seconds": 30,
    }).execute().data
    claim = _unwrap_rpc(claim_raw)
    _release_credit_hold_for_essay(claim.get("reclaimed_essay_id"))
    c_status = claim.get("status")

    if c_status == "submission_in_progress":
        return JSONResponse(
            status_code=202,
            content={
                "status": "submitting",
                "session_id": str(sess["id"]),
                "request_id": str(request_id),
                "message": "Bài viết đang được gửi. Vui lòng đợi vài giây.",
            },
        )
    if c_status == "already_committed":
        fresh = _load_owned_session(str(sess["id"]), student_id)
        return _replay_from_session(
            fresh,
            user_id=user_id,
            request_id=request_id,
            explicit_essay_text=essay_text,
            background_tasks=None,
        )
    if c_status == "not_owner":
        raise HTTPException(404, {"error_code": "session_not_found", "message": "Không tìm thấy phiên tự luyện."})
    if c_status in ("session_already_submitted", "session_submitting_conflict"):
        raise HTTPException(409, {"error_code": c_status, "message": "Trạng thái phiên đã thay đổi. Vui lòng tải lại trang."})
    if c_status != "claimed" or not claim.get("lease_owner"):
        raise HTTPException(409, {"error_code": c_status or "claim_rejected", "message": "Không thể xử lý yêu cầu nộp bài."})

    lease_generation = int(claim["lease_generation"])

    prompt_image_analysis = (
        prompt.get("prompt_image_analysis")
        if prompt.get("prompt_image_analysis_reviewed")
        else None
    )
    try:
        row_info = essay_service.create_essay_row_only(
            data={
                "student_id": student_id,
                "task_type": prompt["task_type"],
                "prompt_text": prompt["prompt_text"],
                "prompt_image_url": prompt.get("prompt_image_url"),
                "prompt_image_analysis": prompt_image_analysis,
                "essay_text": essay_text,
                "analysis_level": 3,
                "grading_tier": "standard",
                "instructor_ai_tier": "standard",
                "form_of_address": "em",
                "selected_model": essay_service.default_grading_model(3),
                "status": "delivered",
                "delivered_at": now_iso,
                "is_flagged": True,
                "flag_reasons": flags,
                "flagged_at": now_iso,
                "paste_events": paste_events,
                "suspicious_paste": suspicious_paste,
                "is_self_practice": True,
                "self_practice_prompt_id": str(prompt["id"]),
                "self_practice_committed": False,
            },
            admin_id=user_id,
            review_mode="ai_instant",
        )
    except Exception:
        _release_flagged_lease_fenced(str(sess["id"]), str(request_id), lease_generation)
        raise

    essay_id = str(row_info["essay_id"])
    try:
        stage_raw = supabase_admin.rpc("fn_writing_self_practice_stage_flagged", {
            "p_session_id": str(sess["id"]),
            "p_request_id": str(request_id),
            "p_lease_generation": lease_generation,
            "p_essay_id": essay_id,
        }).execute().data
        stage_res = _unwrap_rpc(stage_raw)
    except Exception:
        _rollback_orphan_essay(essay_id, only_uncommitted=True)
        _release_flagged_lease_fenced(str(sess["id"]), str(request_id), lease_generation)
        raise

    if stage_res.get("status") != "staged":
        _rollback_orphan_essay(essay_id, only_uncommitted=True)
        _release_flagged_lease_fenced(str(sess["id"]), str(request_id), lease_generation)
        raise HTTPException(
            409,
            {"error_code": stage_res.get("status") or "stale_lease", "message": "Phiên nộp bài đã hết hạn hoặc được xử lý ở yêu cầu khác."},
        )

    commit_recovered = False
    recovered_essay_id: Optional[str] = None
    commit: dict = {}
    try:
        commit_raw = supabase_admin.rpc("fn_writing_self_practice_commit_flagged", {
            "p_session_id": str(sess["id"]),
            "p_request_id": str(request_id),
            "p_lease_generation": lease_generation,
            "p_essay_id": essay_id,
            "p_text_sha256": text_sha256,
        }).execute().data
        commit = _unwrap_rpc(commit_raw)
    except Exception as exc:
        logger.error("[self-practice] flagged commit RPC error session=%s essay=%s: %s", sess["id"], essay_id, exc)
        outcome, recovered_essay_id = _probe_flagged_commit_outcome_after_transport_error(
            str(sess["id"]),
            str(request_id),
            essay_id,
            lease_generation,
        )
        if outcome == "committed":
            commit_recovered = True
        elif outcome == "superseded_committed":
            _rollback_orphan_essay(essay_id, only_uncommitted=True)
            fresh = _load_owned_session(str(sess["id"]), student_id)
            if fresh.get("status") == "submitted" and fresh.get("submit_request_id") == str(request_id):
                return _replay_from_session(
                    fresh,
                    user_id=user_id,
                    request_id=request_id,
                    explicit_essay_text=essay_text,
                    background_tasks=None,
                )
            raise HTTPException(409, {"error_code": "session_already_submitted", "message": "Phiên tự luyện này đã được nộp trước đó."})
        elif outcome == "confirmed_uncommitted":
            _rollback_orphan_essay(essay_id, only_uncommitted=True)
            raise HTTPException(500, "Không nộp được bài. Vui lòng thử lại.")
        else:
            return JSONResponse(
                status_code=202,
                content={
                    "status": "submitting",
                    "session_id": str(sess["id"]),
                    "request_id": str(request_id),
                    "message": "Chưa xác nhận được kết quả nộp bài. Đang đối soát lại theo mã yêu cầu.",
                },
            )

    if not commit_recovered and commit.get("status") != "committed":
        _rollback_orphan_essay(essay_id, only_uncommitted=True)
        _release_flagged_lease_fenced(str(sess["id"]), str(request_id), lease_generation)
        if commit.get("session_status") == "submitted" and commit.get("same_request") and commit.get("winning_essay_id"):
            fresh = _load_owned_session(str(sess["id"]), student_id)
            return _replay_from_session(
                fresh,
                user_id=user_id,
                request_id=request_id,
                explicit_essay_text=essay_text,
                background_tasks=None,
            )
        raise HTTPException(
            409,
            {"error_code": commit.get("status") or "stale_lease", "message": "Phiên nộp bài đã hết hạn hoặc được xử lý ở yêu cầu khác."},
        )

    final_essay_id = str(recovered_essay_id or commit.get("essay_id") or essay_id)
    explanation_vi = format_flag_explanation_vi(flags)
    return _build_receipt(
        session_id=str(sess["id"]),
        user_id=user_id,
        essay_id=final_essay_id,
        job_id=None,
        status="delivered",
        is_flagged=True,
        flag_reasons=flags,
        message=f"Bài đã nộp nhưng không được chấm do {explanation_vi}. Bạn vui lòng kiểm tra lại bài viết.",
        replayed=False,
    )


def _read_commit_probe_rows(session_id: str, request_id: str) -> tuple[Optional[dict], Optional[dict]]:
    evts = (
        supabase_admin.table("writing_self_practice_quota_events")
        .select("state, essay_id, lease_generation")
        .eq("request_id", str(request_id))
        .limit(1)
        .execute()
    ).data or []
    srows = (
        supabase_admin.table("writing_self_practice_sessions")
        .select("status, essay_id, submit_request_id, submit_lease_generation")
        .eq("id", str(session_id))
        .limit(1)
        .execute()
    ).data or []
    return (evts[0] if evts else None), (srows[0] if srows else None)


def _classify_commit_probe(
    evt: Optional[dict],
    sess_row: Optional[dict],
    *,
    request_id: str,
    essay_id: str,
    lease_generation: int,
) -> tuple[str, Optional[str]]:
    # Exact attempt match first: only treat this request's essay_id as our commit.
    if evt and evt.get("state") == "committed" and str(evt.get("essay_id") or "") == str(essay_id):
        return "committed", str(essay_id)
    if (
        sess_row
        and sess_row.get("status") == "submitted"
        and str(sess_row.get("essay_id") or "") == str(essay_id)
    ):
        return "committed", str(essay_id)

    # Another generation won (same or different request_id) with a different essay_id:
    # caller must release its own provisional essay + credit hold.
    if evt and evt.get("state") == "committed" and evt.get("essay_id"):
        return "superseded_committed", str(evt["essay_id"])
    if sess_row and sess_row.get("status") == "submitted" and sess_row.get("essay_id"):
        return "superseded_committed", str(sess_row["essay_id"])

    if not sess_row:
        return "unknown", None

    # Lease was already revoked, refunded, or superseded by another generation:
    # fn_writing_self_practice_commit refuses stale_lease, so DB cannot commit it.
    evt_gen = evt.get("lease_generation") if evt else None
    sess_gen = sess_row.get("submit_lease_generation")
    if (
        evt is None
        or evt.get("state") == "refunded"
        or evt_gen != lease_generation
        or sess_row.get("status") != "submitting"
        or str(sess_row.get("submit_request_id") or "") != str(request_id)
        or sess_gen != lease_generation
    ):
        return "confirmed_uncommitted", None
    return "lease_still_active", None


def _probe_commit_outcome_after_transport_error(
    session_id: str,
    request_id: str,
    essay_id: str,
    lease_generation: int,
) -> tuple[str, Optional[str]]:
    """Classify ambiguous commit RPC error as committed / confirmed_uncommitted / unknown.

    Only returns 'confirmed_uncommitted' when the lease is already revoked/superseded
    OR an atomic fn_writing_self_practice_release(..., p_lease_generation) succeeds
    under PG row locks, proving commit did not and cannot win for this generation.
    """
    try:
        evt, sess_row = _read_commit_probe_rows(session_id, request_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] canonical readback failed req=%s: %s", request_id, exc)
        return "unknown", None

    verdict, resolved_essay_id = _classify_commit_probe(
        evt, sess_row, request_id=request_id, essay_id=essay_id, lease_generation=lease_generation
    )
    if verdict in ("committed", "superseded_committed", "confirmed_uncommitted"):
        return verdict, resolved_essay_id
    if verdict == "unknown":
        return "unknown", None

    # Lease still appears held in reserved/submitting; serialize with any in-flight
    # commit via PG FOR UPDATE inside fn_writing_self_practice_release before cleanup.
    try:
        release_res = supabase_admin.rpc("fn_writing_self_practice_release", {
            "p_request_id": str(request_id),
            "p_lease_generation": int(lease_generation),
            "p_essay_id": None,
        }).execute()
        rel_status = _unwrap_rpc(release_res.data).get("status")
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] guarded release probe failed req=%s: %s", request_id, exc)
        return "unknown", None

    if rel_status in ("refunded", "already_refunded"):
        return "confirmed_uncommitted", None

    try:
        evt2, sess_row2 = _read_commit_probe_rows(session_id, request_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[self-practice] post-stale-release readback failed req=%s: %s", request_id, exc)
        return "unknown", None

    verdict2, resolved2 = _classify_commit_probe(
        evt2, sess_row2, request_id=request_id, essay_id=essay_id, lease_generation=lease_generation
    )
    if verdict2 in ("committed", "superseded_committed", "confirmed_uncommitted"):
        return verdict2, resolved2
    return "unknown", None


async def submit_session(
    auth_user: dict,
    session_id: str,
    *,
    essay_text_in: Optional[str],
    request_id: str,
    background_tasks: BackgroundTasks | None = None,
) -> dict | JSONResponse:
    student = await asyncio.to_thread(_require_enabled_and_eligible_sync, auth_user)
    user_id = str(auth_user["id"])
    student_id = str(student["id"])
    viewer_email = auth_user.get("email")

    sess = await asyncio.to_thread(_load_owned_session, session_id, student_id)
    if sess.get("status") == "submitted":
        return await asyncio.to_thread(
            _replay_from_session,
            sess,
            user_id=user_id,
            request_id=request_id,
            explicit_essay_text=essay_text_in,
            background_tasks=background_tasks,
        )

    try:
        prompt = await asyncio.to_thread(
            _validate_prompt_for_self_practice,
            str(sess["prompt_id"]),
            viewer_email,
            allow_inactive=True,
        )
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else None
        if exc.status_code == 409 and detail and detail.get("error_code") == "prompt_exam_only":
            raise HTTPException(
                409,
                {
                    "error_code": "prompt_exam_only",
                    "message": _EXAM_ONLY_SUBMIT_MESSAGE,
                },
            ) from exc
        raise
    saved_draft_text = (sess.get("draft_text") or "").strip()
    explicit_essay_text = (essay_text_in or "").strip()
    essay_text = explicit_essay_text or saved_draft_text
    if not essay_text or len(essay_text) > 10000:
        raise HTTPException(
            422,
            {
                "error_code": "essay_text_length_invalid",
                "message": "Nội dung bài viết không được trống và tối đa 10.000 ký tự.",
            },
        )
    paste_events = sess.get("paste_events") or []
    suspicious_paste = isinstance(paste_events, list) and any(
        _paste_char_count(e) >= 50 for e in paste_events
    )
    text_sha256 = _text_sha256(essay_text)
    draft_persisted = (
        (explicit_essay_text == saved_draft_text)
        if explicit_essay_text
        else bool(saved_draft_text)
    )

    flags = detect_flags(essay_text)
    if flags:
        return await asyncio.to_thread(
            _persist_flagged_self_practice,
            sess=sess,
            prompt=prompt,
            student_id=student_id,
            user_id=user_id,
            essay_text=essay_text,
            flags=flags,
            paste_events=paste_events,
            suspicious_paste=suspicious_paste,
            request_id=request_id,
            text_sha256=text_sha256,
        )

    # Atomic reserve RPC first: checks daily quota, acquires single-executor lease token.
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("writing_grading", work_saved=draft_persisted)
    limit = daily_limit()
    reserve_raw = await asyncio.to_thread(
        lambda: supabase_admin.rpc("fn_writing_self_practice_reserve", {
            "p_user_id": user_id,
            "p_session_id": str(session_id),
            "p_request_id": str(request_id),
            "p_daily_limit": limit,
            "p_lease_seconds": 30,
        }).execute().data
    )
    reserve = _unwrap_rpc(reserve_raw)
    if reserve.get("reclaimed_essay_id"):
        await asyncio.to_thread(_release_credit_hold_for_essay, str(reserve["reclaimed_essay_id"]))
    r_status = reserve.get("status")

    if r_status == "submission_in_progress":
        return JSONResponse(
            status_code=202,
            content={
                "status": "submitting",
                "session_id": str(session_id),
                "request_id": str(request_id),
                "message": "Bài viết đang được gửi. Vui lòng đợi vài giây.",
            },
        )
    if r_status in ("already_committed", "replay"):
        fresh = await asyncio.to_thread(_load_owned_session, session_id, student_id)
        return await asyncio.to_thread(
            _replay_from_session,
            fresh,
            user_id=user_id,
            request_id=request_id,
            explicit_essay_text=essay_text_in,
            background_tasks=background_tasks,
        )
    if r_status == "limit_reached":
        _, reset_at = _saigon_window()
        used_val = int(reserve.get("used_count") or limit)
        raise HTTPException(429, detail={
            "error_code": "daily_limit_reached",
            "limit": limit,
            "used": used_val,
            "remaining": 0,
            "quota_date": reserve.get("quota_date"),
            "timezone": "Asia/Saigon",
            "reset_at": reset_at,
            "message": f"Hôm nay bạn đã viết đủ {limit} bài tự luyện · Mai bạn viết tiếp được (làm mới lúc 00:00). Bài giao của lớp vẫn nộp bình thường.",
        })
    if r_status == "session_not_found":
        raise HTTPException(404, {"error_code": "session_not_found", "message": "Không tìm thấy phiên tự luyện."})
    if r_status in ("session_already_submitted", "session_submitting_conflict", "request_key_conflict"):
        raise HTTPException(409, {"error_code": r_status, "message": "Trạng thái phiên đã thay đổi. Vui lòng tải lại trang."})
    if r_status != "reserved" or not reserve.get("lease_owner"):
        raise HTTPException(409, {"error_code": r_status or "reserve_rejected", "message": "Không thể xử lý yêu cầu nộp bài."})

    lease_generation = int(reserve["lease_generation"])

    # Credit plan + essay creation + credit hold strictly fenced by lease_generation.
    try:
        credit_plan = await credits.acharge_plan(user_id, "writing_grading")
    except _CREDIT_ERRORS as exc:
        await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
        raise _credit_http_error(exc) from None

    prompt_image_analysis = (
        prompt.get("prompt_image_analysis")
        if prompt.get("prompt_image_analysis_reviewed")
        else None
    )
    level = 3
    try:
        row_info = await asyncio.to_thread(
            lambda: essay_service.create_essay_row_only(
                data={
                    "student_id": student_id,
                    "task_type": prompt["task_type"],
                    "prompt_text": prompt["prompt_text"],
                    "prompt_image_url": prompt.get("prompt_image_url"),
                    "prompt_image_analysis": prompt_image_analysis,
                    "essay_text": essay_text,
                    "analysis_level": level,
                    "grading_tier": "standard",
                    "instructor_ai_tier": "standard",
                    "form_of_address": "em",
                    "selected_model": essay_service.default_grading_model(level),
                    "status": "pending",
                    "paste_events": paste_events,
                    "suspicious_paste": suspicious_paste,
                    "is_self_practice": True,
                    "self_practice_prompt_id": str(prompt["id"]),
                    "self_practice_committed": False,
                },
                admin_id=user_id,
                review_mode="ai_instant",
            )
        )
    except Exception:
        await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
        raise

    essay_id = row_info["essay_id"]
    try:
        stage_raw = await asyncio.to_thread(
            lambda: supabase_admin.rpc("fn_writing_self_practice_stage_essay", {
                "p_request_id": str(request_id),
                "p_lease_generation": lease_generation,
                "p_essay_id": str(essay_id),
            }).execute().data
        )
        stage_res = _unwrap_rpc(stage_raw)
    except Exception:
        await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
        await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
        raise

    if stage_res.get("status") != "staged":
        await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
        await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
        raise HTTPException(
            409,
            {"error_code": stage_res.get("status") or "stale_lease", "message": "Phiên nộp bài đã hết hạn hoặc được xử lý ở yêu cầu khác."},
        )

    credit_hold = None
    if credit_plan.metered:
        try:
            credit_hold = await essay_service.reserve_writing_credit(
                user_id,
                essay_id,
                f"writing_essay:{essay_id}",
                course_ids=credit_plan.course_ids,
                kinds=credit_plan.kinds,
                credit_source=credit_plan.credit_source,
            )
        except _CREDIT_ERRORS as exc:
            await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
            await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
            raise _credit_http_error(exc) from None

    commit_recovered = False
    recovered_essay_id: Optional[str] = None
    commit: dict = {}
    try:
        commit_raw = await asyncio.to_thread(
            lambda: supabase_admin.rpc("fn_writing_self_practice_commit", {
                "p_session_id": str(session_id),
                "p_request_id": str(request_id),
                "p_lease_generation": lease_generation,
                "p_essay_id": str(essay_id),
                "p_text_sha256": text_sha256,
                "p_max_attempts": int(settings.WRITING_GRADING_MAX_ATTEMPTS),
            }).execute().data
        )
        commit = _unwrap_rpc(commit_raw)
    except Exception as exc:
        logger.error("[self-practice] commit RPC error session=%s essay=%s: %s", session_id, essay_id, exc)
        outcome, recovered_essay_id = await asyncio.to_thread(
            _probe_commit_outcome_after_transport_error,
            str(session_id),
            str(request_id),
            essay_id,
            lease_generation,
        )
        if outcome == "committed":
            commit_recovered = True
        elif outcome == "superseded_committed":
            await credits.release_if_open(credit_hold, "request_failed")
            await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
            fresh = await asyncio.to_thread(_load_owned_session, session_id, student_id)
            if fresh.get("status") == "submitted" and fresh.get("submit_request_id") == str(request_id):
                return await asyncio.to_thread(
                    _replay_from_session,
                    fresh,
                    user_id=user_id,
                    request_id=request_id,
                    explicit_essay_text=essay_text_in,
                    background_tasks=background_tasks,
                )
            raise HTTPException(
                409,
                {"error_code": "session_already_submitted", "message": "Phiên tự luyện này đã được nộp trước đó."},
            )
        elif outcome == "confirmed_uncommitted":
            await credits.release_if_open(credit_hold, "request_failed")
            await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
            await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
            raise HTTPException(500, "Không nộp được bài. Vui lòng thử lại.")
        else:
            return JSONResponse(
                status_code=202,
                content={
                    "status": "submitting",
                    "session_id": str(session_id),
                    "request_id": str(request_id),
                    "message": "Chưa xác nhận được kết quả nộp bài. Đang đối soát lại theo mã yêu cầu.",
                },
            )

    if not commit_recovered and commit.get("status") != "committed":
        await credits.release_if_open(credit_hold, "request_failed")
        await asyncio.to_thread(_rollback_orphan_essay, essay_id, only_uncommitted=True)
        await asyncio.to_thread(_release_quota_lease, request_id=str(request_id), lease_generation=lease_generation)
        raise HTTPException(
            409,
            {"error_code": commit.get("status") or "stale_lease", "message": "Phiên nộp bài đã hết hạn hoặc được xử lý ở yêu cầu khác."},
        )

    final_essay_id = str(recovered_essay_id or commit.get("essay_id") or essay_id)
    job_id = str(commit["job_id"]) if commit.get("job_id") else None
    try:
        dispatched_job = await asyncio.to_thread(
            ensure_self_practice_job_dispatched, final_essay_id, background_tasks
        )
        if dispatched_job:
            job_id = dispatched_job
    except Exception as exc:  # noqa: BLE001 — submission already canonically committed
        logger.warning("[self-practice] BG dispatch failed essay=%s: %s", final_essay_id, exc)

    return await asyncio.to_thread(
        lambda: _build_receipt(
            session_id=str(session_id),
            user_id=user_id,
            essay_id=final_essay_id,
            job_id=job_id,
            status="submitted",
            replayed=False,
        )
    )


async def get_submission_reconciliation(
    auth_user: dict,
    session_id: str,
    request_id: str,
    background_tasks: BackgroundTasks | None = None,
) -> dict | JSONResponse:
    student = await asyncio.to_thread(_require_enabled_and_eligible_sync, auth_user)
    user_id = str(auth_user["id"])
    sess = await asyncio.to_thread(_load_owned_session, session_id, str(student["id"]))
    if sess.get("status") == "submitted" and sess.get("submit_request_id") == str(request_id) and sess.get("essay_id"):
        return await asyncio.to_thread(
            _replay_from_session,
            sess,
            user_id=user_id,
            request_id=request_id,
            explicit_essay_text=None,
            background_tasks=background_tasks,
        )
    evts = await asyncio.to_thread(
        lambda: supabase_admin.table("writing_self_practice_quota_events")
        .select("state, essay_id, session_id")
        .eq("request_id", str(request_id))
        .limit(1)
        .execute()
        .data or []
    )
    if evts and str(evts[0].get("session_id") or "") == str(session_id) and evts[0].get("state") == "committed" and evts[0].get("essay_id"):
        patched_sess = {**sess, "status": "submitted", "submit_request_id": str(request_id), "essay_id": evts[0]["essay_id"]}
        return await asyncio.to_thread(
            _replay_from_session,
            patched_sess,
            user_id=user_id,
            request_id=request_id,
            explicit_essay_text=None,
            background_tasks=background_tasks,
        )
    if sess.get("status") == "submitting" and sess.get("submit_request_id") == str(request_id):
        return JSONResponse(
            status_code=202,
            content={
                "status": "submitting",
                "session_id": str(session_id),
                "request_id": str(request_id),
                "message": "Bài viết đang được gửi. Vui lòng đợi vài giây.",
            },
        )
    raise HTTPException(404, "Chưa ghi nhận bài nộp cho yêu cầu này.")


def fetch_self_practice_flags_by_essay_ids(essay_ids: list[str], *, db: Any = None) -> dict[str, bool]:
    """Best-effort map {essay_id -> is_self_practice}; returns {} before migration 515."""
    if not essay_ids:
        return {}
    client = db or supabase_admin
    try:
        rows = (
            client.table("writing_essays")
            .select("id, is_self_practice")
            .in_("id", essay_ids)
            .execute()
        ).data or []
        return {str(r["id"]): bool(r.get("is_self_practice")) for r in rows if r.get("id")}
    except Exception as exc:  # noqa: BLE001
        if is_missing_column_error(exc, "is_self_practice"):
            return {}
        logger.warning("[self-practice] batch flag lookup failed: %s", exc)
        return {}


def fetch_self_practice_prompt_ids_by_essay_ids(essay_ids: list[str], *, db: Any = None) -> Optional[dict[str, str]]:
    """{essay_id -> prompt_id} of self-practice essays; None when it could not be read.

    None is not "{}": the prompt bank must hide its "Đã làm" column rather than
    call every prompt unwritten.
    """
    if not essay_ids:
        return {}
    client = db or supabase_admin
    try:
        rows = (
            client.table("writing_essays")
            .select("id, is_self_practice, self_practice_prompt_id")
            .in_("id", essay_ids)
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        if not is_missing_column_error(exc, "is_self_practice") and not is_missing_column_error(exc, "self_practice_prompt_id"):
            logger.warning("[self-practice] batch prompt lookup failed: %s", exc)
        return None
    return {
        str(r["id"]): str(r["self_practice_prompt_id"])
        for r in rows
        if r.get("id") and r.get("is_self_practice") and r.get("self_practice_prompt_id")
    }


def resolve_essay_retry_metadata_sync(
    essay_id: str,
    *,
    user_id: str,
    viewer_email: Optional[str],
    db: Any = None,
) -> dict:
    """Resolve `is_self_practice`, `self_practice_prompt_id`, `retry_prompt_id`, `retry_eligible`."""
    client = db or supabase_admin
    is_sp = False
    sp_prompt_id: Optional[str] = None
    try:
        erows = (
            client.table("writing_essays")
            .select("is_self_practice, self_practice_prompt_id")
            .eq("id", str(essay_id))
            .limit(1)
            .execute()
        ).data or []
        if erows:
            is_sp = bool(erows[0].get("is_self_practice"))
            sp_prompt_id = str(erows[0]["self_practice_prompt_id"]) if erows[0].get("self_practice_prompt_id") else None
    except Exception as exc:  # noqa: BLE001
        if not is_missing_column_error(exc, "is_self_practice") and not is_missing_column_error(exc, "self_practice_prompt_id"):
            logger.warning("[self-practice] essay meta lookup failed essay=%s: %s", essay_id, exc)

    candidate_prompt_id = sp_prompt_id
    if not candidate_prompt_id:
        try:
            arows = (
                client.table("writing_assignments")
                .select("prompt_id")
                .eq("essay_id", str(essay_id))
                .limit(1)
                .execute()
            ).data or []
            if arows and arows[0].get("prompt_id"):
                candidate_prompt_id = str(arows[0]["prompt_id"])
        except Exception as exc:  # noqa: BLE001
            logger.warning("[self-practice] assignment fallback prompt lookup failed essay=%s: %s", essay_id, exc)

    retry_eligible = False
    retry_prompt_id: Optional[str] = None
    if candidate_prompt_id and is_enabled():
        try:
            # Strict FR-001 + FR-003 without touching or mutating the original essay/assignment.
            if has_writing_permission(get_user_access_code_permissions(str(user_id))):
                _validate_prompt_for_self_practice(candidate_prompt_id, viewer_email, db=client)
                retry_eligible = True
                retry_prompt_id = candidate_prompt_id
        except HTTPException:
            retry_eligible = False
            retry_prompt_id = None
        except Exception as exc:  # noqa: BLE001
            logger.warning("[self-practice] retry eligibility check failed essay=%s: %s", essay_id, exc)

    return {
        "is_self_practice": is_sp,
        "self_practice_prompt_id": sp_prompt_id,
        "retry_prompt_id": retry_prompt_id,
        "retry_eligible": retry_eligible,
    }
