"""routers/notifications.py — Learner notifications & email settings API (NOTIFY-0079 / G11-T09).

All 5 endpoints (6 method+path entries) are exempt from the learner activation
gate (FR-010) because they read/update only the caller's own notifications and
email preferences. Every blocking DB call runs via ``asyncio.to_thread``.
"""

from __future__ import annotations

import asyncio
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query, Response

from models.notifications import (
    NotificationListOut,
    NotificationReadAllOut,
    NotificationReadOut,
    NotificationSettingsOut,
    NotificationSettingsPatchIn,
    NotificationSummaryOut,
)
from routers.auth import get_supabase_user
from services import notifications

router = APIRouter(prefix="/api", tags=["notifications"])

_NO_STORE = {"Cache-Control": "private, no-store"}


@router.get("/notifications", response_model=NotificationListOut)
async def list_notifications(
    response: Response,
    kind: Optional[str] = Query(default=None),
    cursor: Optional[str] = Query(default=None),
    limit: int = Query(default=20, ge=1, le=50),
    authorization: str | None = Header(default=None),
):
    """List the caller's notifications with opaque cursor pagination."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(
            notifications.list_notifications,
            auth_user["id"],
            kind=kind,
            cursor=cursor,
            limit=limit,
        )
    except notifications.NotificationValidationError as exc:
        code = "invalid_cursor" if exc.args == ("invalid_cursor",) else "invalid_kind"
        raise HTTPException(422, detail=code, headers=_NO_STORE) from None
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None


@router.get("/notifications/summary", response_model=NotificationSummaryOut)
async def notifications_summary(
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Return ``enabled``, ``unread``, ``overdue``, and up to 6 latest items."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(notifications.get_summary, auth_user["id"])
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None


@router.post("/notifications/read-all", response_model=NotificationReadAllOut)
async def mark_all_notifications_read(
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Mark every unread notification belonging to the caller as read (idempotent)."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(notifications.mark_all_read, auth_user["id"])
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None


@router.post("/notifications/{notification_id}/read", response_model=NotificationReadOut)
async def mark_notification_read(
    notification_id: UUID,
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Mark one notification belonging to the caller as read (idempotent; 404 otherwise)."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(
            notifications.mark_read, auth_user["id"], str(notification_id),
        )
    except notifications.NotificationNotFoundError:
        raise HTTPException(404, detail="notification_not_found", headers=_NO_STORE) from None
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None


@router.get("/me/notification-settings", response_model=NotificationSettingsOut)
async def get_notification_settings(
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Read the caller's master email switch and per-category optional email prefs."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(notifications.get_email_settings, auth_user["id"])
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None


@router.patch("/me/notification-settings", response_model=NotificationSettingsOut)
async def patch_notification_settings(
    body: NotificationSettingsPatchIn,
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Update the caller's per-category optional email preferences."""
    auth_user = await get_supabase_user(authorization)
    response.headers.update(_NO_STORE)
    try:
        return await asyncio.to_thread(
            notifications.update_email_settings,
            auth_user["id"],
            result_ready=body.result_ready,
            course_expiring=body.course_expiring,
            staff_notice=body.staff_notice,
        )
    except notifications.NotificationsUnavailableError:
        raise HTTPException(503, detail="notifications_unavailable", headers=_NO_STORE) from None
