"""Mục 689 PR 1 (D-811): GET /admin/contact-messages — admin-only inbox reader.

Reads rows stored by ``POST /api/contact`` (migration 390) with zero PII in
logs and without exposing ``ip_hash`` or ``user_id``. Rows scrubbed by account
erasure (migrations 513/514) are flagged with ``anonymized: true`` so the UI
never guesses from display text.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from database import supabase_admin
from routers.admin import require_admin

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/contact-messages", tags=["admin-contact-messages"])

PAGE_SIZE = 50
ContactTopic = Literal["enrollment", "account", "content", "other"]
_UNAVAILABLE_DETAIL = {
    "code": "contact_messages_unavailable",
    "message": "Chưa đọc được tin nhắn.",
}


class AdminContactMessageOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str
    name: str
    email: str
    topic: ContactTopic
    body: str
    created_at: str
    has_account: bool
    anonymized: bool


class AdminContactMessagesOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[AdminContactMessageOut]
    total: int = Field(ge=0)
    page: int = Field(ge=1)
    page_size: int = Field(ge=1)


def _is_anonymized(row: dict) -> bool:
    row_id = str(row.get("id") or "")
    email = str(row.get("email") or "").strip().lower()
    name = str(row.get("name") or "")
    return (
        bool(row_id)
        and name == "Đã ẩn danh"
        and email == f"erased-{row_id.lower()}@erased.invalid"
    )


def _serialize_row(row: dict) -> dict:
    return {
        "id": str(row.get("id") or ""),
        "name": str(row.get("name") or ""),
        "email": str(row.get("email") or ""),
        "topic": row.get("topic"),
        "body": str(row.get("body") or ""),
        "created_at": str(row.get("created_at") or ""),
        "has_account": bool(row.get("user_id")),
        "anonymized": _is_anonymized(row),
    }


def _list_contact_messages_sync(
    *,
    topic: Optional[ContactTopic],
    days: int,
    page: int,
) -> dict:
    start = (page - 1) * PAGE_SIZE
    end = start + PAGE_SIZE - 1
    try:
        query = (
            supabase_admin.table("contact_messages")
            .select("id, name, email, topic, body, created_at, user_id", count="exact")
        )
        if topic is not None:
            query = query.eq("topic", topic)
        if days > 0:
            since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
            query = query.gte("created_at", since)
        res = (
            query
            .order("created_at", desc=True)
            .order("id", desc=True)
            .range(start, end)
            .execute()
        )
    except Exception as exc:
        # Log ONLY the exception class name (never message/detail/PII).
        logger.warning("admin contact messages read failed: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail=_UNAVAILABLE_DETAIL) from None

    rows = res.data
    total = res.count
    if rows is None or not isinstance(total, int):
        logger.warning("admin contact messages read returned malformed result")
        raise HTTPException(status_code=503, detail=_UNAVAILABLE_DETAIL)

    return {
        "items": [_serialize_row(row) for row in rows],
        "total": total,
        "page": page,
        "page_size": PAGE_SIZE,
    }


@router.get("", response_model=AdminContactMessagesOut)
async def list_contact_messages(
    response: Response,
    authorization: Optional[str] = Header(default=None),
    topic: Optional[ContactTopic] = None,
    days: int = Query(default=30),
    page: int = Query(default=1, ge=1, le=10_000),
):
    await require_admin(authorization)
    if days not in (0, 7, 30):
        raise HTTPException(
            status_code=422,
            detail="days chỉ nhận 0, 7 hoặc 30.",
        )
    response.headers["Cache-Control"] = "private, no-store"
    return await asyncio.to_thread(
        _list_contact_messages_sync,
        topic=topic,
        days=days,
        page=page,
    )
