"""
routers/export.py — Session export endpoints

GET /sessions/{session_id}/export/pdf
  → Auth required (Bearer token)
  → Ownership enforced (session must belong to the requesting user)
  → Returns PDF as attachment
"""

import asyncio
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import StreamingResponse

from database import supabase_admin
from routers.auth import get_supabase_user
from services.pdf_generator import generate_session_pdf

logger = logging.getLogger(__name__)

router = APIRouter(tags=["export"])


def _lookup_owned_session_sync(session_id: str, user_id: str):
    return (
        supabase_admin.table("sessions")
        .select("id, started_at, sitting_id")
        .eq("id", session_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )


@router.get("/sessions/{session_id}/export/pdf")
async def export_session_pdf(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Generate and stream a PDF performance report for a session.

    The session must belong to the authenticated user.
    Returns: application/pdf with Content-Disposition: attachment.
    """
    # ── Auth ───────────────────────────────────────────────────────────────────
    auth_user = await get_supabase_user(authorization)
    user_id   = auth_user["id"]

    # ── Ownership check (off event loop) ──────────────────────────────────────
    try:
        s_res = await asyncio.to_thread(_lookup_owned_session_sync, session_id, user_id)
    except Exception as exc:
        logger.error("[export] session lookup failed session=%s: %s", session_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi kiểm tra session. Vui lòng thử lại.") from None

    if not s_res.data:
        raise HTTPException(404, "Session không tồn tại hoặc không có quyền truy cập")

    sitting_id = s_res.data[0].get("sitting_id")
    if sitting_id:
        from services import mock_exam_service
        if await asyncio.to_thread(mock_exam_service.is_sealed, sitting_id):
            raise HTTPException(409, "Kết quả thi thử chưa công bố.")

    # ── Generate PDF ───────────────────────────────────────────────────────────
    logger.info("[export] generating PDF for session=%s user=%s", session_id, user_id)
    try:
        pdf_bytes = await generate_session_pdf(session_id)
    except ValueError as exc:
        raise HTTPException(404, str(exc))
    except RuntimeError as exc:
        logger.error("[export] PDF render failed for session=%s: %s", session_id, exc, exc_info=True)
        raise HTTPException(500, "Không thể tạo PDF. Vui lòng thử lại.") from None

    # ── Filename ───────────────────────────────────────────────────────────────
    date_tag = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    filename = f"IELTS_Report_{date_tag}.pdf"

    return StreamingResponse(
        iter([pdf_bytes]),
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Content-Length": str(len(pdf_bytes)),
        },
    )
