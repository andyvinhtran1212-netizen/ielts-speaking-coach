"""Admin read-only endpoint: GET /admin/dashboard/exam-rooms (Mục 1267 · D-1662)."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, Header, Query
from fastapi.responses import JSONResponse

from models.admin_exam_rooms import ExamRoomsDailyOut
from routers.admin import require_admin
from services import admin_exam_rooms_daily as svc

router = APIRouter(prefix="/admin/dashboard", tags=["admin-dashboard"])


@router.get("/exam-rooms", response_model=ExamRoomsDailyOut)
async def dashboard_exam_rooms(
    days: int = Query(default=28, ge=1, le=90),
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    data = await asyncio.to_thread(svc.compute_exam_rooms_daily, days=days)
    body = ExamRoomsDailyOut.model_validate(data)
    # The service keeps the five-minute copy; a browser copy would hide a retry after a failed read.
    return JSONResponse(content=body.model_dump(mode="json"), headers={"Cache-Control": "no-store"})
