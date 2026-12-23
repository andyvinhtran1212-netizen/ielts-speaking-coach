"""Learner notification reads, writes, summary, and email settings (NOTIFY-0079 / G11-T09).

All functions are synchronous and invoked from FastAPI handlers via
``asyncio.to_thread`` so the event loop is never blocked by PostgREST calls.
When migration 470 has not been applied yet, reads degrade safely
(``enabled=False``, empty list, default email prefs) with zero 500s.
"""

from __future__ import annotations

import base64
import json
import logging
from datetime import datetime, timezone
from typing import Any, Optional
from uuid import UUID

from database import supabase_admin
from services import learner_overdue, notification_copy, runtime_flags

logger = logging.getLogger(__name__)

FLAG_KEY = "notifications_enabled"
DEFAULT_LIMIT = 20
MAX_LIMIT = 50
SUMMARY_LATEST_LIMIT = 6

VALID_KINDS: frozenset[str] = frozenset({
    "assignment_new",
    "reminder",
    "center_notice",
    "due_soon",
    "overdue",
    "result_ready",
    "course_test_released",
    "enrollment_order",
    "credits_granted",
    "course_expiring",
    "course_expired",
    "credits_low",
    "credits_out",
    "mock_assigned",
    "mock_closing",
    "mock_result",
    "feedback_reply",
    "maintenance",
    "survey_open",
    "survey_reminder",
})

_NOTIFICATION_COLUMNS = (
    "id, kind, severity, target, params, group_key, event_count, "
    "last_event_at, read_at, broadcast_id"
)
_PREF_FIELDS = ("result_ready", "course_expiring", "staff_notice")
_NOTIFY_TABLES = (
    "learner_notifications",
    "notification_broadcasts",
    "notification_email_prefs",
)


class NotificationValidationError(ValueError):
    """Client supplied an invalid filter or cursor (HTTP 422)."""


class NotificationNotFoundError(LookupError):
    """Notification does not exist or belongs to another learner (HTTP 404)."""


class NotificationsUnavailableError(RuntimeError):
    """Notification backing store or overdue lookup is temporarily unavailable (HTTP 503)."""


def is_notifications_enabled() -> bool:
    """Return True only when runtime flag ``notifications_enabled`` is explicitly on."""
    return runtime_flags.is_enabled(FLAG_KEY, default=False, on_error=False)


def _is_missing_table(exc: Exception) -> bool:
    lower = str(exc).lower()
    if "pgrst205" in lower or "42p01" in lower:
        return True
    if "could not find the table" in lower:
        return any(name in lower for name in _NOTIFY_TABLES)
    return False


def _encode_cursor(last_event_at: str, row_id: str) -> str:
    payload = json.dumps([str(last_event_at), str(row_id)], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_cursor(cursor: str) -> tuple[str, str]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        decoded = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if (
            isinstance(decoded, list)
            and len(decoded) == 2
            and isinstance(decoded[0], str)
            and isinstance(decoded[1], str)
            and decoded[0]
            and decoded[1]
        ):
            # Reject values containing PostgREST filter separators or invalid types.
            if any(ch in decoded[0] or ch in decoded[1] for ch in (",", "(", ")")):
                raise ValueError("unsafe cursor")
            datetime.fromisoformat(decoded[0].replace("Z", "+00:00"))
            UUID(decoded[1])
            return decoded[0], decoded[1]
    except Exception as exc:
        raise NotificationValidationError("invalid_cursor") from exc
    raise NotificationValidationError("invalid_cursor")


def _load_broadcasts(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    ids = sorted({str(r["broadcast_id"]) for r in rows if r.get("broadcast_id")})
    if not ids:
        return {}
    try:
        res = (
            supabase_admin.table("notification_broadcasts")
            .select("id, title, body")
            .in_("id", ids)
            .execute()
        )
        return {str(row["id"]): row for row in (res.data or []) if row.get("id")}
    except Exception as exc:
        if _is_missing_table(exc):
            return {}
        logger.warning("[notifications] broadcast lookup failed: %s", type(exc).__name__)
        return {}


def _serialize(row: dict[str, Any], broadcasts: dict[str, dict[str, Any]]) -> dict[str, Any]:
    bid = row.get("broadcast_id")
    broadcast = broadcasts.get(str(bid)) if bid else None
    kind = str(row.get("kind") or "")
    event_count = int(row.get("event_count") or 1)
    title, body, action_label = notification_copy.render(
        kind, row.get("params") or {}, event_count, broadcast=broadcast,
    )
    target = row.get("target") or {}
    return {
        "id": str(row["id"]),
        "kind": kind,
        "severity": "warning" if row.get("severity") == "warning" else "normal",
        "title": title,
        "body": body,
        "action_label": action_label,
        "target": {
            "type": str(target.get("type") or ""),
            "id": str(target.get("id") or ""),
        },
        "event_count": event_count,
        "last_event_at": str(row.get("last_event_at") or ""),
        "read_at": str(row["read_at"]) if row.get("read_at") else None,
    }


def list_notifications(
    user_id: str,
    *,
    kind: Optional[str] = None,
    cursor: Optional[str] = None,
    limit: int = DEFAULT_LIMIT,
) -> dict[str, Any]:
    """List the caller's notifications ordered by ``(last_event_at DESC, id DESC)``."""
    uid = str(user_id)
    if kind is not None and kind not in VALID_KINDS:
        raise NotificationValidationError("invalid_kind")
    safe_limit = max(1, min(int(limit), MAX_LIMIT))
    cursor_pair = _decode_cursor(cursor) if cursor else None

    try:
        query = (
            supabase_admin.table("learner_notifications")
            .select(_NOTIFICATION_COLUMNS)
            .eq("user_id", uid)
        )
        if kind is not None:
            query = query.eq("kind", kind)
        if cursor_pair is not None:
            ts, row_id = cursor_pair
            query = query.or_(
                f"last_event_at.lt.{ts},and(last_event_at.eq.{ts},id.lt.{row_id})"
            )
        res = (
            query
            .order("last_event_at", desc=True)
            .order("id", desc=True)
            .limit(safe_limit + 1)
            .execute()
        )
        rows = list(res.data or [])
    except Exception as exc:
        if _is_missing_table(exc):
            return {"items": [], "next_cursor": None}
        logger.warning("[notifications] list failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc

    has_more = len(rows) > safe_limit
    page = rows[:safe_limit]
    broadcasts = _load_broadcasts(page)
    next_cursor = None
    if has_more and page:
        last = page[-1]
        next_cursor = _encode_cursor(str(last["last_event_at"]), str(last["id"]))
    return {
        "items": [_serialize(row, broadcasts) for row in page],
        "next_cursor": next_cursor,
    }


def get_summary(user_id: str) -> dict[str, Any]:
    """Return bell summary (``enabled``, ``unread``, ``overdue``, ``latest``).

    ``overdue`` is independent of ``notifications_enabled`` (tasks.md G11-T09).
    If ``notifications_enabled`` is off OR migration 470 is not yet applied,
    returns ``enabled=False, unread=0, latest=[]`` with zero 500s.
    """
    uid = str(user_id)
    try:
        overdue = learner_overdue.count_overdue(uid)
    except Exception as exc:
        logger.warning("[notifications] overdue count failed: %s", type(exc).__name__)
        overdue = None

    if not is_notifications_enabled():
        return {"enabled": False, "unread": 0, "overdue": overdue, "latest": []}

    try:
        count_res = (
            supabase_admin.table("learner_notifications")
            .select("id", count="exact", head=True)
            .eq("user_id", uid)
            .is_("read_at", "null")
            .execute()
        )
        unread = int(getattr(count_res, "count", None) or 0)
        latest_res = (
            supabase_admin.table("learner_notifications")
            .select(_NOTIFICATION_COLUMNS)
            .eq("user_id", uid)
            .order("last_event_at", desc=True)
            .order("id", desc=True)
            .limit(SUMMARY_LATEST_LIMIT)
            .execute()
        )
        latest_rows = list(latest_res.data or [])
    except Exception as exc:
        if _is_missing_table(exc):
            return {"enabled": False, "unread": 0, "overdue": overdue, "latest": []}
        logger.warning("[notifications] summary failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc

    broadcasts = _load_broadcasts(latest_rows)
    return {
        "enabled": True,
        "unread": unread,
        "overdue": overdue,
        "latest": [_serialize(row, broadcasts) for row in latest_rows],
    }


def mark_read(user_id: str, notification_id: str) -> dict[str, Any]:
    """Mark one notification owned by ``user_id`` as read (idempotent)."""
    uid = str(user_id)
    nid = str(notification_id)
    try:
        existing_res = (
            supabase_admin.table("learner_notifications")
            .select("id, read_at")
            .eq("id", nid)
            .eq("user_id", uid)
            .limit(1)
            .execute()
        )
        rows = list(existing_res.data or [])
    except Exception as exc:
        if _is_missing_table(exc):
            raise NotificationsUnavailableError("notifications_unavailable") from exc
        logger.warning("[notifications] read lookup failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc

    if not rows:
        raise NotificationNotFoundError("notification_not_found")
    if rows[0].get("read_at"):
        return {"id": nid, "read_at": str(rows[0]["read_at"])}

    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        upd_res = (
            supabase_admin.table("learner_notifications")
            .update({"read_at": now_iso})
            .eq("id", nid)
            .eq("user_id", uid)
            .is_("read_at", "null")
            .execute()
        )
        updated = list(upd_res.data or [])
        if updated and updated[0].get("read_at"):
            return {"id": nid, "read_at": str(updated[0]["read_at"])}
        # Re-read if another tab marked it read concurrently.
        reread = (
            supabase_admin.table("learner_notifications")
            .select("id, read_at")
            .eq("id", nid)
            .eq("user_id", uid)
            .limit(1)
            .execute()
        )
        reread_rows = list(reread.data or [])
        if reread_rows and reread_rows[0].get("read_at"):
            return {"id": nid, "read_at": str(reread_rows[0]["read_at"])}
    except Exception as exc:
        if _is_missing_table(exc):
            raise NotificationsUnavailableError("notifications_unavailable") from exc
        logger.warning("[notifications] read update failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc
    return {"id": nid, "read_at": now_iso}


def mark_all_read(user_id: str) -> dict[str, Any]:
    """Mark every unread notification owned by ``user_id`` as read (idempotent)."""
    uid = str(user_id)
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        res = (
            supabase_admin.table("learner_notifications")
            .update({"read_at": now_iso})
            .eq("user_id", uid)
            .is_("read_at", "null")
            .execute()
        )
        return {"updated": len(res.data or [])}
    except Exception as exc:
        if _is_missing_table(exc):
            return {"updated": 0}
        logger.warning("[notifications] read-all failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc


def _read_email_enabled(user_id: str) -> bool:
    res = (
        supabase_admin.table("users")
        .select("notification_email")
        .eq("id", user_id)
        .limit(1)
        .execute()
    )
    rows = list(res.data or [])
    if not rows or rows[0].get("notification_email") is None:
        return True
    return bool(rows[0]["notification_email"])


def _read_prefs_row(user_id: str) -> dict[str, bool]:
    defaults = {k: True for k in _PREF_FIELDS}
    try:
        res = (
            supabase_admin.table("notification_email_prefs")
            .select("result_ready, course_expiring, staff_notice")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        rows = list(res.data or [])
        if not rows:
            return defaults
        row = rows[0]
        return {k: bool(row[k]) if row.get(k) is not None else True for k in _PREF_FIELDS}
    except Exception as exc:
        if _is_missing_table(exc):
            return defaults
        raise


def get_email_settings(user_id: str) -> dict[str, bool]:
    """Return master switch ``users.notification_email`` plus per-category prefs."""
    uid = str(user_id)
    try:
        email_enabled = _read_email_enabled(uid)
        prefs = _read_prefs_row(uid)
    except Exception as exc:
        logger.warning("[notifications] settings read failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc
    return {"email_enabled": email_enabled, **prefs}


def update_email_settings(
    user_id: str,
    *,
    result_ready: Optional[bool] = None,
    course_expiring: Optional[bool] = None,
    staff_notice: Optional[bool] = None,
) -> dict[str, bool]:
    """Upsert per-category optional email preferences (defaults true)."""
    uid = str(user_id)
    try:
        email_enabled = _read_email_enabled(uid)
        current = _read_prefs_row(uid)
        merged = {
            "result_ready": current["result_ready"] if result_ready is None else bool(result_ready),
            "course_expiring": current["course_expiring"] if course_expiring is None else bool(course_expiring),
            "staff_notice": current["staff_notice"] if staff_notice is None else bool(staff_notice),
        }
        supabase_admin.table("notification_email_prefs").upsert(
            {
                "user_id": uid,
                **merged,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            },
            on_conflict="user_id",
        ).execute()
    except Exception as exc:
        if _is_missing_table(exc):
            raise NotificationsUnavailableError("notifications_unavailable") from exc
        logger.warning("[notifications] settings update failed: %s", type(exc).__name__)
        raise NotificationsUnavailableError("notifications_unavailable") from exc
    return {"email_enabled": email_enabled, **merged}
