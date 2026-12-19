"""SEPAY-UNMATCHED-ADMIN-1 (D-342, mục 319): read-only admin view of bank
transfers the SePay webhook could not confirm by itself.

Reads ``public.bank_webhook_events`` (migration of mục 320, schema contract
``schema-bank-webhook-events.md`` v1.1) with the service role, admin only,
the last 30 days by ``received_at``, every outcome except ``confirmed``,
newest first, at most 100 rows. ``content`` is stored only for rows that hold
an order code, so a ``no_code`` row never carries it. A missing table or any
read failure answers 503 ``bank_events_unavailable``; never an empty list.
No write, no migration, no env.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel

from database import supabase_admin
from routers.admin import require_admin

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin", "enrollment"])

WINDOW_DAYS = 30
LIMIT = 100
STALE_PROCESSING_MINUTES = 5
_COLUMNS = "id, received_at, transaction_at, amount_vnd, order_code, order_id, outcome, rpc_error, content"

Outcome = Literal["processing", "amount_mismatch", "no_code", "multi_code", "order_not_waiting",
                  "order_needs_info", "rpc_refused", "account_mismatch"]


class AdminBankEvent(BaseModel):
    id: str
    received_at: Optional[str] = None
    transaction_at: Optional[str] = None
    amount_vnd: Optional[int] = None
    order_code: Optional[str] = None
    order_id: Optional[str] = None
    outcome: Outcome
    rpc_error: Optional[str] = None
    content: Optional[str] = None
    # 'processing' older than STALE_PROCESSING_MINUTES: the webhook stopped
    # half way (row inserted, result never written).
    stuck: bool = False


class AdminBankEventsResponse(BaseModel):
    items: list[AdminBankEvent]
    window_days: int = WINDOW_DAYS
    limit: int = LIMIT


def _unavailable() -> HTTPException:
    return HTTPException(503, detail={"error_code": "bank_events_unavailable",
                                      "message": "Chưa đọc được nhật ký tiền vào."})


def _parse(value) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def read_unmatched(now: datetime) -> list[dict]:
    since = (now - timedelta(days=WINDOW_DAYS)).isoformat()
    res = (
        supabase_admin.table("bank_webhook_events").select(_COLUMNS)
        .gte("received_at", since)
        .neq("outcome", "confirmed")
        .order("received_at", desc=True)
        .limit(LIMIT)
        .execute()
    )
    stale_before = now - timedelta(minutes=STALE_PROCESSING_MINUTES)
    items = []
    for row in res.data or []:
        outcome = row.get("outcome")
        if outcome == "confirmed":
            continue
        received = _parse(row.get("received_at"))
        items.append({
            "id": str(row.get("id")),
            "received_at": row.get("received_at"),
            "transaction_at": row.get("transaction_at"),
            "amount_vnd": row.get("amount_vnd"),
            "order_code": row.get("order_code"),
            "order_id": str(row["order_id"]) if row.get("order_id") else None,
            "outcome": outcome,
            "rpc_error": row.get("rpc_error"),
            # Stored only with an order code (table CHECK); never pass it
            # through for a row without one.
            "content": row.get("content") if row.get("order_code") else None,
            "stuck": outcome == "processing" and received is not None and received < stale_before,
        })
    return items


@router.get("/bank-webhook-events", response_model=AdminBankEventsResponse)
async def list_bank_webhook_events(outcome: Literal["unmatched"] = Query("unmatched"),
                                   authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    try:
        items = await asyncio.to_thread(read_unmatched, datetime.now(timezone.utc))
    except Exception as exc:  # noqa: BLE001 — missing table (mig 320 not applied) or read failure
        logger.warning("[bank-webhook] unmatched read failed: %s code=%s", type(exc).__name__,
                       getattr(exc, "code", None))
        raise _unavailable() from None
    return {"items": items, "window_days": WINDOW_DAYS, "limit": LIMIT}
