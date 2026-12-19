"""SEPAY-UNMATCHED-ADMIN-1 (D-342, mục 319): read-only admin view of bank
transfers the SePay webhook could not confirm by itself.

Reads ``public.bank_webhook_events`` (migration of mục 320, schema contract
``schema-bank-webhook-events.md`` v1.3) with the service role, admin only,
the last 30 days by ``received_at``, every outcome except ``confirmed``,
plus ``order_status`` of the linked ``enrollment_orders`` row (null without
``order_id``). ``content`` is stored only for rows that hold an order code, so
a ``no_code`` row never carries it.

The whole 30-day window is read (keyset pages on (received_at, id) until an
empty one, up to ``SCAN_MAX`` rows) BEFORE
the 100-row cut (Andy's HOLD on #3400): the header counts come from the whole
window, and rows still waiting (an open order, or no order) come before rows
whose order is already confirmed or cancelled, newest first inside each group.
So a waiting transfer older than 100 settled ones is still listed and counted.
``truncated`` says the list holds fewer rows than the window;
``scan_complete`` is false only past ``SCAN_MAX`` rows (counts are then a
lower bound).

Errors are never an empty list. ONLY a missing table (mig 320 not applied:
Postgres 42P01, or PostgREST PGRST205 "table not in the schema cache")
answers 503 ``bank_log_unavailable`` (the admin block hides itself); any other
read failure answers 500 ``bank_log_read_failed`` (the block shows an error
with "Thử lại"). No write, no migration, no env.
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
PAGE = 1000
SCAN_MAX = 5000
ORDER_ID_CHUNK = 200
SETTLED_ORDER_STATUSES = frozenset({"confirmed", "cancelled"})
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
    # enrollment_orders.status of order_id; None when the row has no order.
    order_status: Optional[str] = None
    # 'processing' older than STALE_PROCESSING_MINUTES: the webhook stopped
    # half way (row inserted, result never written).
    stuck: bool = False


class AdminBankEventCounts(BaseModel):
    # Rows linked to an order that is not confirmed/cancelled yet.
    need_action: int
    # Rows with no order_id, whatever the outcome.
    no_order: int


class AdminBankEventsResponse(BaseModel):
    items: list[AdminBankEvent]
    window_days: int = WINDOW_DAYS
    limit: int = LIMIT
    # Over the whole 30-day window, not only the listed rows.
    counts: AdminBankEventCounts
    total: int
    truncated: bool
    scan_complete: bool


_MISSING_TABLE_CODES = frozenset({"42P01", "PGRST205"})


class _TableMissing(Exception):
    pass


def _missing_table() -> HTTPException:
    return HTTPException(503, detail={"error_code": "bank_log_unavailable",
                                      "message": "Chưa có nhật ký tiền vào trên môi trường này."})


def _read_failed() -> HTTPException:
    return HTTPException(500, detail={"error_code": "bank_log_read_failed",
                                      "message": "Chưa đọc được nhật ký tiền vào."})


def _order_statuses(order_ids: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for start in range(0, len(order_ids), ORDER_ID_CHUNK):
        res = (
            supabase_admin.table("enrollment_orders").select("id, status")
            .in_("id", order_ids[start:start + ORDER_ID_CHUNK])
            .execute()
        )
        out.update({str(row.get("id")): row.get("status") for row in res.data or []})
    return out


def _page(since: str, *, before: Optional[str] = None, same_at: Optional[str] = None,
          before_id: Optional[str] = None) -> list[dict]:
    """One keyset page in (received_at desc, id desc) order, never an OFFSET:
    - first page: no cursor;
    - ``same_at`` + ``before_id``: rows at exactly that received_at with a
      smaller id (the tail of a timestamp the last page split);
    - ``before``: rows strictly older than that received_at."""
    try:
        q = (
            supabase_admin.table("bank_webhook_events").select(_COLUMNS)
            .gte("received_at", since)
            .neq("outcome", "confirmed")
        )
        if same_at is not None:
            q = q.eq("received_at", same_at).lt("id", before_id)
        elif before is not None:
            q = q.lt("received_at", before)
        res = q.order("received_at", desc=True).order("id", desc=True).limit(PAGE).execute()
    except Exception as exc:
        if getattr(exc, "code", None) in _MISSING_TABLE_CODES:
            raise _TableMissing() from None
        raise
    return list(res.data or [])


def _scan_window(since: str) -> tuple[list[dict], bool]:
    """Every non-confirmed row of the window, newest first; stops at SCAN_MAX
    rows. Returns (rows, complete).

    Keyset paging on (received_at, id), not OFFSET (Andy's HOLD on #3400): a
    row that leaves the set between two pages (the webhook marks it
    confirmed) cannot shift the next page past a waiting row, and a short
    page (PostgREST max-rows) is never taken as the end. Each step first
    finishes the last page's timestamp (same received_at, smaller id), then
    goes strictly older; only an empty "older" page ends the scan. Ids are
    deduplicated as a last guard."""
    rows: list[dict] = []
    seen: set[str] = set()
    page = _page(since)
    while page:
        for row in page:
            key = str(row.get("id"))
            if key not in seen:
                seen.add(key)
                rows.append(row)
        if len(rows) >= SCAN_MAX:
            del rows[SCAN_MAX:]
            last = rows[-1]
            more = (_page(since, same_at=last.get("received_at"), before_id=str(last.get("id")))
                    or _page(since, before=last.get("received_at")))
            return rows, not more
        last = page[-1]
        at, last_id = last.get("received_at"), str(last.get("id"))
        if at is None:
            return rows, False
        page = _page(since, same_at=at, before_id=last_id) or _page(since, before=at)
    return rows, True


def _parse(value) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def read_unmatched(now: datetime) -> dict:
    since = (now - timedelta(days=WINDOW_DAYS)).isoformat()
    rows, complete = _scan_window(since)
    stale_before = now - timedelta(minutes=STALE_PROCESSING_MINUTES)
    items = []
    for row in rows:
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
    statuses = _order_statuses(sorted({i["order_id"] for i in items if i["order_id"]}))
    need_action = no_order = 0
    for item in items:
        item["order_status"] = statuses.get(item["order_id"]) if item["order_id"] else None
        if not item["order_id"]:
            no_order += 1
        elif item["order_status"] not in SETTLED_ORDER_STATUSES:
            need_action += 1
    # Stable sort: the scan is already newest first, so waiting rows keep that
    # order and settled ones follow.
    items.sort(key=lambda i: bool(i["order_id"]) and i["order_status"] in SETTLED_ORDER_STATUSES)
    return {
        "items": items[:LIMIT],
        "window_days": WINDOW_DAYS,
        "limit": LIMIT,
        "counts": {"need_action": need_action, "no_order": no_order},
        "total": len(items),
        "truncated": len(items) > LIMIT,
        "scan_complete": complete,
    }


@router.get("/bank-webhook-events", response_model=AdminBankEventsResponse)
async def list_bank_webhook_events(outcome: Literal["unmatched"] = Query("unmatched"),
                                   authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    try:
        result = await asyncio.to_thread(read_unmatched, datetime.now(timezone.utc))
    except _TableMissing:
        logger.info("[bank-webhook] bank_webhook_events not there (mig 320 not applied)")
        raise _missing_table() from None
    except Exception as exc:  # noqa: BLE001 — any other read failure: 500, never an empty list
        logger.warning("[bank-webhook] unmatched read failed: %s code=%s", type(exc).__name__,
                       getattr(exc, "code", None))
        raise _read_failed() from None
    return result
