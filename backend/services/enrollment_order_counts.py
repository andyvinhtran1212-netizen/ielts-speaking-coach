"""Shared enrollment-order operational counts (D-280, D-489 / OWNER-ORDER-DIGEST-1).

Every helper takes an explicit Supabase-compatible ``db`` client so both
``routers.admin_commerce`` (which patches ``admin_commerce.supabase_admin`` in
tests) and ``services.owner_order_digest`` share one canonical definition
without hidden globals.

Definitions (also asserted in ``tests/test_owner_order_digest.py``):

- ``count_reported_overdue``:
  Orders with ``status = 'transfer_reported'`` AND
  ``transfer_reported_at < now - 6 hours`` (``REPORTED_OVERDUE_HOURS = 6``).
  Excludes ``needs_info`` by design.

- ``count_expired_late_reported``:
  Orders with ``status = 'expired'`` AND ``late_transfer_reported_at IS NOT NULL``.

- ``count_orders_overdue``:
  Orders with ``status = 'awaiting_transfer'`` AND
  ``pay_by < now - 15 minutes`` (``ORDERS_OVERDUE_MINUTES = 15``).

- ``count_emails_stuck``:
  Rows in ``learner_email_outbox`` with ``dedupe_key LIKE 'order:%'``:
  * When ``include_skipped=True`` (admin ``/counts`` route, unchanged):
    ``failed`` + ``(skipped except last_error_code = 'no_longer_applies')`` +
    ``pending`` with ``next_attempt_at < now - 30 minutes``.
  * When ``include_skipped=False`` (owner digest, D4):
    ONLY ``failed`` OR ``pending`` with ``next_attempt_at < now - 30 minutes``
    (never counts ``skipped`` or ``no_longer_applies``, which are normal).
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Iterable

from services.test_data_visibility import TEST_EMAIL_DOMAIN, is_test_email

REPORTED_OVERDUE_HOURS = 6
EMAILS_STUCK_MINUTES = 30
ORDERS_OVERDUE_MINUTES = 15
_PAGE = 1000
_ID_CHUNK = 100


def _paged_rows(build_query) -> list[dict]:
    out: list[dict] = []
    start = 0
    while True:
        rows = list((build_query().order("id").range(start, start + _PAGE - 1).execute().data) or [])
        out.extend(rows)
        if len(rows) < _PAGE:
            return out
        start += _PAGE


def _test_user_ids(db, user_ids: Iterable[object]) -> set[str]:
    unique = sorted({str(uid) for uid in user_ids if uid})
    if not unique:
        return set()
    test_ids: set[str] = set()
    for offset in range(0, len(unique), _ID_CHUNK):
        chunk = unique[offset:offset + _ID_CHUNK]
        rows = (
            db.table("users")
            .select("id, email")
            .in_("id", chunk)
            .execute()
            .data
        ) or []
        for row in rows:
            if isinstance(row, dict) and row.get("id") and is_test_email(row.get("email")):
                test_ids.add(str(row["id"]))
    return test_ids


def _count_non_test(db, rows: list[dict]) -> int:
    if not rows:
        return 0
    test_uids = _test_user_ids(db, (r.get("user_id") for r in rows if isinstance(r, dict)))
    if not test_uids:
        return len(rows)
    return sum(1 for r in rows if isinstance(r, dict) and str(r.get("user_id") or "") not in test_uids)


def count_reported_overdue(db, now: datetime, *, hide_test: bool = False) -> int:
    """Orders in ``transfer_reported`` with ``transfer_reported_at`` older than 6h."""
    cutoff = (now - timedelta(hours=REPORTED_OVERDUE_HOURS)).isoformat()
    if not hide_test:
        res = (
            db.table("enrollment_orders")
            .select("id", count="exact")
            .eq("status", "transfer_reported")
            .lt("transfer_reported_at", cutoff)
            .limit(1)
            .execute()
        )
        return int(res.count or 0)
    rows = _paged_rows(
        lambda: db.table("enrollment_orders")
        .select("id, user_id")
        .eq("status", "transfer_reported")
        .lt("transfer_reported_at", cutoff)
    )
    return _count_non_test(db, rows)


def count_expired_late_reported(db, *, hide_test: bool = False) -> int:
    """Expired orders where the buyer reported a late transfer."""
    if not hide_test:
        res = (
            db.table("enrollment_orders")
            .select("id", count="exact")
            .eq("status", "expired")
            .not_.is_("late_transfer_reported_at", "null")
            .limit(1)
            .execute()
        )
        return int(res.count or 0)
    rows = _paged_rows(
        lambda: db.table("enrollment_orders")
        .select("id, user_id")
        .eq("status", "expired")
        .not_.is_("late_transfer_reported_at", "null")
    )
    return _count_non_test(db, rows)


def count_orders_overdue(db, now: datetime) -> int:
    """Orders in ``awaiting_transfer`` whose ``pay_by`` passed > 15 minutes ago."""
    overdue_cutoff = (now - timedelta(minutes=ORDERS_OVERDUE_MINUTES)).isoformat()
    res = (
        db.table("enrollment_orders")
        .select("id", count="exact")
        .eq("status", "awaiting_transfer")
        .lt("pay_by", overdue_cutoff)
        .limit(1)
        .execute()
    )
    return int(res.count or 0)


def _outbox_order_count(db, build) -> int:
    query = db.table("learner_email_outbox").select("id", count="exact").like("dedupe_key", "order:%")
    return int(build(query).limit(1).execute().count or 0)


def _outbox_order_rows(db, build) -> list[dict]:
    return _paged_rows(
        lambda: build(
            db.table("learner_email_outbox")
            .select("id, user_id, to_email")
            .like("dedupe_key", "order:%")
        )
    )


def _count_non_test_outbox(db, rows: list[dict]) -> int:
    if not rows:
        return 0
    non_test_by_email = [
        r for r in rows
        if isinstance(r, dict) and not str(r.get("to_email") or "").strip().lower().endswith("@" + TEST_EMAIL_DOMAIN)
    ]
    return _count_non_test(db, non_test_by_email)


def count_emails_stuck(
    db,
    now: datetime,
    *,
    include_skipped: bool = True,
    hide_test: bool = False,
) -> int:
    """Buyer order emails stuck in ``learner_email_outbox``.

    When ``include_skipped=False`` (owner digest, D4), only ``failed`` rows and
    ``pending`` rows past the retry backoff cutoff (``EMAILS_STUCK_MINUTES``)
    are counted — ``skipped`` / ``no_longer_applies`` rows are excluded.
    """
    pending_cutoff = (now - timedelta(minutes=EMAILS_STUCK_MINUTES)).isoformat()
    if not hide_test:
        failed = _outbox_order_count(db, lambda q: q.eq("status", "failed"))
        pending_stuck = _outbox_order_count(
            db, lambda q: q.eq("status", "pending").lt("next_attempt_at", pending_cutoff),
        )
        if not include_skipped:
            return failed + pending_stuck
        skipped_total = _outbox_order_count(db, lambda q: q.eq("status", "skipped"))
        skipped_benign = _outbox_order_count(
            db, lambda q: q.eq("status", "skipped").eq("last_error_code", "no_longer_applies"),
        )
        return failed + max(0, skipped_total - skipped_benign) + pending_stuck

    failed_rows = _outbox_order_rows(db, lambda q: q.eq("status", "failed"))
    pending_rows = _outbox_order_rows(
        db, lambda q: q.eq("status", "pending").lt("next_attempt_at", pending_cutoff),
    )
    rows = failed_rows + pending_rows
    if include_skipped:
        skipped_rows = _outbox_order_rows(db, lambda q: q.eq("status", "skipped"))
        skipped_benign_ids = {
            str(r.get("id")) for r in _outbox_order_rows(
                db, lambda q: q.eq("status", "skipped").eq("last_error_code", "no_longer_applies"),
            )
            if isinstance(r, dict) and r.get("id")
        }
        rows.extend(r for r in skipped_rows if isinstance(r, dict) and str(r.get("id") or "") not in skipped_benign_ids)
    return _count_non_test_outbox(db, rows)
