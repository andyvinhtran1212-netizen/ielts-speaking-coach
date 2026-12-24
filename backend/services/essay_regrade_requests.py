"""Shared helpers for promoting / reverting pending writing regrade requests on delivery.

Mục 885 (D-1123 · REGRADE-PENDING-STUCK-1):
  - Keeps migration 205's trigger (`fn_fulfil_writing_regrade_on_delivery`) intact
    by promoting an explicit `pending` request to `accepted` right before delivery
    so the trigger atomically marks it `fulfilled` on the same transaction.
  - Reverts to `pending` when the delivery call explicitly refuses (e.g. another
    tab delivered first). Network/unknown errors intentionally leave it `accepted`
    so the trigger or admin manual-close reconciles cleanly.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import HTTPException

from database import supabase_admin

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso(raw: Any) -> Optional[datetime]:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def fetch_pending_regrade_request(essay_id: str) -> tuple[Optional[dict[str, Any]], bool]:
    """Return ``(pending_row_or_none, read_failed)`` for one essay detail view."""
    try:
        res = (
            supabase_admin.table("essay_regrade_requests")
            .select("id, essay_id, reason, status, created_at")
            .eq("essay_id", str(essay_id))
            .eq("status", "pending")
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None)
        if not isinstance(rows, list):
            return None, True
        row = rows[0] if rows and isinstance(rows[0], dict) else None
        return row, False
    except Exception as exc:  # noqa: BLE001 — degrade gracefully on admin grade page
        logger.warning("[regrade-885] failed to read pending request essay=%s: %s", essay_id, exc)
        return None, True


def promote_pending_regrade_for_delivery(
    essay_id: str,
    regrade_request_id: str,
    actor_id: Optional[str] = None,
) -> bool:
    """Validate ownership and atomically promote ``pending → accepted`` before deliver.

    Returns True iff this call moved the row from ``pending`` to ``accepted``.
    Raises HTTPException(409) if ``regrade_request_id`` belongs to another essay.
    Returns False (no-op) if the row is missing or no longer ``pending``.
    Raises HTTPException(500) on DB errors so delivery halts safely.
    """
    try:
        lookup = (
            supabase_admin.table("essay_regrade_requests")
            .select("id, essay_id, status")
            .eq("id", str(regrade_request_id))
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[regrade-885] lookup failed request=%s essay=%s: %s", regrade_request_id, essay_id, exc)
        raise HTTPException(500, "Không kiểm tra được yêu cầu chấm lại trước khi trả bài.")

    rows = getattr(lookup, "data", None)
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return False
    req = rows[0]
    if str(req.get("essay_id") or "") != str(essay_id):
        raise HTTPException(
            409,
            "Mã yêu cầu chấm lại không thuộc bài viết này; chưa trả bài.",
        )
    if req.get("status") != "pending":
        return False

    try:
        upd = (
            supabase_admin.table("essay_regrade_requests")
            .update({
                "status": "accepted",
                "admin_id": actor_id,
                "actioned_at": _now_iso(),
            })
            .eq("id", str(regrade_request_id))
            .eq("essay_id", str(essay_id))
            .eq("status", "pending")
            .execute()
        )
    except Exception as exc:
        logger.error("[regrade-885] promote failed request=%s essay=%s: %s", regrade_request_id, essay_id, exc)
        raise HTTPException(500, "Không cập nhật được yêu cầu chấm lại trước khi trả bài.")

    updated_rows = getattr(upd, "data", None)
    return bool(isinstance(updated_rows, list) and updated_rows)


def revert_promoted_regrade_to_pending(regrade_request_id: str, essay_id: str) -> None:
    """Revert a just-promoted ``accepted`` request back to ``pending`` after delivery conflict."""
    try:
        (
            supabase_admin.table("essay_regrade_requests")
            .update({
                "status": "pending",
                "admin_id": None,
                "actioned_at": None,
            })
            .eq("id", str(regrade_request_id))
            .eq("essay_id", str(essay_id))
            .eq("status", "accepted")
            .execute()
        )
    except Exception as exc:  # noqa: BLE001 — never mask delivery conflict
        logger.warning("[regrade-885] revert to pending failed request=%s essay=%s: %s", regrade_request_id, essay_id, exc)


def is_delivered_after_request(essay_status: Any, delivered_at: Any, request_created_at: Any) -> bool:
    """True when essay is currently delivered AND ``delivered_at > request.created_at``."""
    if essay_status != "delivered":
        return False
    d_dt = _parse_iso(delivered_at)
    c_dt = _parse_iso(request_created_at)
    if d_dt is None or c_dt is None:
        return False
    return d_dt > c_dt
