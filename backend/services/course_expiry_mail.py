"""COURSE-EXPIRING-EMAIL-1 (D-356) — "your course expires soon" letters.

The enrollment sweep calls :func:`enqueue` once per run, before it sends the
outbox. Two letters per online-course entitlement, keyed so each goes once:

* ``7d`` while 1 day < time left ≤ 7 days, and only when the entitlement
  started at least 24 hours ago (a fresh grant is not told it is ending);
* ``1d`` while 0 < time left ≤ 1 day. A row first seen inside the last day
  gets only ``1d``: the ``7d`` letter is never sent late.

``dedupe_key = course_expiring:{entitlement_id}:{expires_at as Vietnam time,
to the second}:{7d|1d}``: the outbox's UNIQUE key drops a repeat, and any
change of ``expires_at`` (even a few hours on the same day) earns new letters.

Skipped at enqueue and again at send time (:func:`still_wanted`): revoked or
already expired entitlements, a changed ``expires_at``, a learner who already
holds a later active entitlement for the same product (re-enrolled; the old
one runs out on its own), and a learner with an open account deletion request
(until migration 500 exists that table is missing and nobody counts as
pending). At send time the mark is checked again too, so a ``7d`` letter that
waited into the last day is dropped and only the ``1d`` letter goes.

The marks are fixed here, not read from ``ops_thresholds.course_expiring_days``:
that threshold is the owner's admin attention list and can change any day,
while the mark is part of the letter's dedupe key and wording. No SQL
function, no migration: rows are inserted with the service client (migration
383 grants INSERT on ``learner_email_outbox``). The payload carries no e-mail
address (383: the address is read at send time).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional

from database import supabase_admin
from services.account_deletion_gate import OPEN_STATUSES
from services import entitlements as ent
from services.owner_alerts import VIETNAM_TIME

logger = logging.getLogger(__name__)

TEMPLATE = "course_expiring"
SEVEN_DAYS = timedelta(days=7)
ONE_DAY = timedelta(days=1)
MIN_AGE_FOR_7D = timedelta(hours=24)
_IN_CHUNK = 200
PAGE = 500          # rows per read of the 7-day window
MAX_SCAN = 20_000   # rows read per run at most


@dataclass
class EnqueueSummary:
    candidates: int = 0
    queued: int = 0
    duplicate: int = 0
    skipped: int = 0


def mark_for(starts_at: Optional[datetime], expires_at: Optional[datetime], now: datetime) -> Optional[str]:
    """``'7d'``, ``'1d'`` or None for one entitlement at ``now``."""
    if expires_at is None:
        return None
    left = expires_at - now
    if left <= timedelta(0):
        return None
    if left <= ONE_DAY:
        return "1d"
    if left <= SEVEN_DAYS:
        if starts_at is None or now - starts_at < MIN_AGE_FOR_7D:
            return None
        return "7d"
    return None


def dedupe_key(entitlement_id: str, expires_at: datetime, mark: str) -> str:
    """The end is the exact Vietnam time to the second, so moving the end by
    a few hours on the same day earns new letters (the old one is dropped at
    send time because its ``expires_at`` no longer matches)."""
    end = expires_at.astimezone(VIETNAM_TIME).strftime("%Y-%m-%dT%H:%M:%S")
    return f"{TEMPLATE}:{entitlement_id}:{end}:{mark}"


def _chunks(values: list[str]) -> Iterable[list[str]]:
    for i in range(0, len(values), _IN_CHUNK):
        yield values[i:i + _IN_CHUNK]


def _is_missing_table(exc: BaseException) -> bool:
    code = str(getattr(exc, "code", "") or "")
    text = str(exc)
    return code in {"42P01", "PGRST205"} or "PGRST205" in text or "42P01" in text


def _is_duplicate(exc: BaseException) -> bool:
    return str(getattr(exc, "code", "") or "") == "23505" or "23505" in str(exc)


def _online_products(product_ids: list[str]) -> dict[str, dict]:
    found: dict[str, dict] = {}
    for chunk in _chunks(product_ids):
        rows = (supabase_admin.table("course_products").select("id, slug, title, kind")
                .in_("id", chunk).execute().data or [])
        for row in rows:
            if row.get("kind") == "online":
                found[str(row["id"])] = row
    return found


def _active_by_user(user_ids: list[str]) -> list[dict]:
    rows: list[dict] = []
    for chunk in _chunks(user_ids):
        rows.extend(supabase_admin.table("entitlements")
                    .select("id, user_id, product_id, status, expires_at")
                    .in_("user_id", chunk).eq("status", "active").execute().data or [])
    return rows


def _has_later(row: dict, others: Iterable[dict]) -> bool:
    """True when the same user holds another active entitlement for the same
    product that ends later (or never)."""
    mine = ent.parse_ts(row.get("expires_at"))
    for other in others:
        if str(other.get("id")) == str(row.get("id")) or other.get("status") != "active":
            continue
        if str(other.get("user_id")) != str(row.get("user_id")):
            continue
        if str(other.get("product_id")) != str(row.get("product_id")):
            continue
        theirs = ent.parse_ts(other.get("expires_at"))
        if theirs is None or (mine is not None and theirs > mine):
            return True
    return False


def _deletion_pending(user_ids: list[str]) -> set[str]:
    pending: set[str] = set()
    try:
        for chunk in _chunks(user_ids):
            rows = (supabase_admin.table("account_deletion_requests").select("user_id")
                    .in_("user_id", chunk).in_("status", list(OPEN_STATUSES)).execute().data or [])
            pending.update(str(r["user_id"]) for r in rows if r.get("user_id"))
    except Exception as exc:
        if _is_missing_table(exc):
            logger.info("[enroll] course_expiring deletion_check skipped=no_table")
            return set()
        raise
    return pending


def payload_for(row: dict, product: dict, mark: str) -> dict:
    return {
        "entitlement_id": str(row["id"]),
        "product_slug": product.get("slug") or "",
        "product_title": product.get("title") or "",
        "expires_at": row.get("expires_at"),
        "credits_expire_at": row.get("credits_expire_at"),
        "mark": mark,
    }


def _window_page(now: datetime, offset: int) -> list[dict]:
    return (supabase_admin.table("entitlements")
            .select("id, user_id, product_id, status, starts_at, expires_at, credits_expire_at")
            .eq("status", "active").gt("expires_at", now.isoformat())
            .lte("expires_at", (now + SEVEN_DAYS).isoformat())
            .order("expires_at").order("id").range(offset, offset + PAGE - 1).execute().data or [])


def _existing_keys(keys: list[str]) -> set[str]:
    found: set[str] = set()
    for chunk in _chunks(keys):
        rows = (supabase_admin.table("learner_email_outbox").select("dedupe_key")
                .in_("dedupe_key", chunk).execute().data or [])
        found.update(str(r["dedupe_key"]) for r in rows if r.get("dedupe_key"))
    return found


def enqueue(limit: int, now: Optional[datetime] = None) -> EnqueueSummary:
    """Queue due ``course_expiring`` letters, at most ``limit`` new letters per
    run (soonest end first). The 7-day window is read in pages of ``PAGE``
    (at most ``MAX_SCAN`` rows), and letters already in the outbox, offline
    courses and skipped rows do not use up the limit, so a later candidate is
    reached in the same run or the next one instead of waiting behind rows
    that were handled before."""
    now = now or datetime.now(timezone.utc)
    summary = EnqueueSummary()
    offset = 0
    while summary.queued < limit and offset < MAX_SCAN:
        page = _window_page(now, offset)
        offset += len(page)
        summary.candidates += len(page)
        if page:
            _queue_page(page, now, limit, summary)
        if len(page) < PAGE:
            break
    return summary


def _queue_page(rows: list[dict], now: datetime, limit: int, summary: EnqueueSummary) -> None:
    products = _online_products(sorted({str(r["product_id"]) for r in rows}))
    online = [r for r in rows if str(r["product_id"]) in products]
    summary.skipped += len(rows) - len(online)
    if not online:
        return
    user_ids = sorted({str(r["user_id"]) for r in online})
    active = _active_by_user(user_ids)
    pending = _deletion_pending(user_ids)
    due: list[tuple[dict, str, str]] = []
    for row in online:
        mark = mark_for(ent.parse_ts(row.get("starts_at")), ent.parse_ts(row.get("expires_at")), now)
        if mark is None or str(row["user_id"]) in pending or _has_later(row, active):
            summary.skipped += 1
            continue
        due.append((row, mark, dedupe_key(str(row["id"]), ent.parse_ts(row["expires_at"]), mark)))
    existing = _existing_keys([key for _, _, key in due])
    for row, mark, key in due:
        if key in existing:
            summary.duplicate += 1
            continue
        if summary.queued >= limit:
            return
        outbox_row = {
            "user_id": str(row["user_id"]),
            "template": TEMPLATE,
            "dedupe_key": key,
            "payload": payload_for(row, products[str(row["product_id"])], mark),
        }
        try:
            supabase_admin.table("learner_email_outbox").insert(outbox_row).execute()
        except Exception as exc:
            if _is_duplicate(exc):   # another run queued it between the read and the insert
                summary.duplicate += 1
                continue
            raise
        summary.queued += 1


def still_wanted(payload: dict, now: datetime) -> bool:
    """Send-time check for a queued ``course_expiring`` row. Sent only when
    the entitlement is still active and still ends at the ``expires_at`` the
    letter names, the letter's mark is still the right one now (a delayed
    ``7d`` letter is dropped once inside the last day), no later active
    entitlement for the same product exists, and the learner has no open
    account deletion request."""
    entitlement_id = str(payload.get("entitlement_id") or "")
    named = ent.parse_ts(payload.get("expires_at"))
    if not entitlement_id or named is None:
        return False
    rows = (supabase_admin.table("entitlements")
            .select("id, user_id, product_id, status, starts_at, expires_at")
            .eq("id", entitlement_id).limit(1).execute().data or [])
    if not rows:
        return False
    row = rows[0]
    current = ent.parse_ts(row.get("expires_at"))
    if row.get("status") != "active" or current is None or current != named:
        return False
    if mark_for(ent.parse_ts(row.get("starts_at")), current, now) != payload.get("mark"):
        return False
    others = (supabase_admin.table("entitlements")
              .select("id, user_id, product_id, status, expires_at")
              .eq("user_id", str(row["user_id"])).eq("product_id", str(row["product_id"]))
              .eq("status", "active").execute().data or [])
    if _has_later(row, others):
        return False
    return str(row["user_id"]) not in _deletion_pending([str(row["user_id"])])
