"""COURSEACCESS-0055 plan 5.9 — admin side of enrollment orders (G04-T04).

``/admin/enrollment-orders``: list with search, counts per status, one order
with its events, and the three admin actions (confirm, request-info,
cancel). Each action is one 384 RPC, which writes the event row and the
learner letter in the same transaction. ``POST /admin/credits/grant-extra``
(G04-T12, plan 5.15) grants extra credits through 385's RPC. Products,
entitlements, a learner's access and credits, and credit adjustments
(G04-T05) are further down.

Every handler awaits ``require_admin`` as its first statement
(``tests/test_staff_guard_inventory.py``). The actions are not step-up
routes yet (Q13), but declare ``STEP_UP_RESPONSES`` so turning it on later
does not change the contract. grant-extra is a conditional step-up route
(Q13): a class grant, or more than 50 credits in one request.
"""

from __future__ import annotations

import asyncio
import logging
import re
import statistics
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Path, Query
from pydantic import BaseModel, Field, field_validator, model_validator

from database import supabase_admin
from models.admin_credits import AdminCreditAdjustResponse, AdminUserAccessResponse, AdminUserCreditsResponse
from routers.admin import require_admin
from services import credits
from services import enrollment_order_counts as eoc
from services import enrollment_orders as eo
from services import entitlements as ent
from services import learner_attention
from services import learner_email
from services.learner_email import OPEN_ALERT_SKIPS
from services import staff_guard
from services import test_data_visibility
from services.study_day import VN_TZ

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin", "enrollment"])

_UUID = r"^[0-9a-fA-F-]{36}$"
_UNAVAILABLE = "Chưa xử lý được đơn đăng ký. Vui lòng thử lại."
_SAFE_MAIL_ERROR_RE = re.compile(r"^[a-z0-9_]+$")
_EMAILS_STUCK_MINUTES = 30
_ORDERS_OVERDUE_MINUTES = 15
_MAX_CONFIRMED_RANGE_DAYS = 92
_PAGE = 1000


def _error(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, detail={"error_code": code, "message": message})


def _unavailable() -> HTTPException:
    return _error(503, "orders_unavailable", _UNAVAILABLE)


def _not_found() -> HTTPException:
    return _error(404, "order_not_found", "Không tìm thấy đơn đăng ký.")


class ConfirmOrder(BaseModel):
    note: Optional[str] = Field(default=None, max_length=500)
    allow_expired: bool = False
    received_vnd: Optional[int] = Field(default=None, ge=0, le=2_000_000_000)


class RequestInfo(BaseModel):
    info_kind: Literal["underpaid", "not_found", "other"]
    received_vnd: Optional[int] = Field(default=None, ge=0, le=2_000_000_000)
    message: str = Field(min_length=3, max_length=1000)
    supplement_by: Optional[datetime] = None


class AdminCancel(BaseModel):
    message: str = Field(min_length=3, max_length=500)
    confirm_order_code: str = Field(min_length=6, max_length=20)


class AdminOrderProduct(BaseModel):
    slug: Optional[str] = None
    title: Optional[str] = None
    short_title: Optional[str] = None


class AdminOrderTransfer(BaseModel):
    bank_bin: Optional[str] = None
    bank_name: Optional[str] = None
    account_no: str
    account_name: Optional[str] = None
    amount_vnd: int
    memo: Optional[str] = None
    vietqr_payload: Optional[str] = None
    qr_image_url: Optional[str] = None


class AdminOrderUser(BaseModel):
    id: str
    email: Optional[str] = None
    display_name: Optional[str] = None


class AdminOrderEvent(BaseModel):
    at: Optional[str] = None
    action: Optional[str] = None
    from_status: Optional[str] = None
    to_status: Optional[str] = None
    actor_kind: Optional[str] = None
    actor_id: Optional[str] = None
    note: Optional[str] = None


class AdminOrderEmail(BaseModel):
    template: str
    status: str
    attempts: int
    last_error_code: Optional[str] = None
    created_at: Optional[str] = None
    sent_at: Optional[str] = None
    next_attempt_at: Optional[str] = None


class AdminOrderRefundEntitlement(BaseModel):
    id: str
    status: Optional[str] = None
    starts_at: Optional[str] = None
    expires_at: Optional[str] = None
    renews_entitlement_id: Optional[str] = None
    revoked_at: Optional[str] = None
    revoke_reason: Optional[str] = None


class AdminOrderRefundSourceStatus(BaseModel):
    status: Literal["ok", "error"]
    count: Optional[int] = None
    first_at: Optional[str] = None
    error: Optional[str] = None


class AdminOrderRefundCheck(BaseModel):
    anchor_at: Optional[str] = None
    anchor_source: Literal["confirmed_at", "entitlement_starts_at"] = "confirmed_at"
    anchor_vn_date: Optional[str] = None
    renewal_starts_later: bool = False
    deadline_at: Optional[str] = None
    deadline_vn_date: Optional[str] = None
    past_deadline: bool = False
    received_vnd: Optional[int] = None
    received_vnd_missing: bool = False
    entitlement: Optional[AdminOrderRefundEntitlement] = None
    entitlement_lookup_failed: bool = False
    first_submission_status: Literal["found", "none", "needs_manual_review", "unavailable"]
    first_submission_at: Optional[str] = None
    first_submission_source: Optional[Literal["writing", "speaking"]] = None
    writing: AdminOrderRefundSourceStatus
    speaking: AdminOrderRefundSourceStatus
    ai_usage_logs: AdminOrderRefundSourceStatus
    course_writing: AdminOrderRefundSourceStatus
    course_pronunciation: AdminOrderRefundSourceStatus
    course_activity_note: str = "người bán tự quyết"


class AdminEnrollmentOrderDetailResponse(BaseModel):
    id: str
    order_code: Optional[str] = None
    status: Optional[str] = None
    product: AdminOrderProduct
    tuition_vnd: int
    access_days: Optional[int] = None
    ai_credits: Optional[int] = None
    credit_valid_days: Optional[int] = None
    pay_by: Optional[str] = None
    created_at: Optional[str] = None
    transfer_reported_at: Optional[str] = None
    late_transfer_reported_at: Optional[str] = None
    confirmed_at: Optional[str] = None
    reopened_at: Optional[str] = None
    info_kind: Optional[str] = None
    received_vnd: Optional[int] = None
    overpaid_vnd: Optional[int] = None
    admin_message: Optional[str] = None
    supplement_by: Optional[str] = None
    cancel_reason: Optional[str] = None
    cancel_note: Optional[str] = None
    cancelled_at: Optional[str] = None
    entitlement_starts_at: Optional[str] = None
    entitlement_expires_at: Optional[str] = None
    entitlement_revoked_at: Optional[str] = None
    entitlement_revoke_reason: Optional[str] = None
    credits_granted: Optional[int] = None
    transfer: Optional[AdminOrderTransfer] = None
    learner_note: Optional[str] = None
    user: AdminOrderUser
    events: list[AdminOrderEvent]
    other_open_order_code: Optional[str] = None
    emails: Optional[list[AdminOrderEmail]] = None
    emails_lookup_failed: bool = False
    refund_check: Optional[AdminOrderRefundCheck] = None
    refund_check_lookup_failed: bool = False


class AdminEnrollmentOrdersTodaySummary(BaseModel):
    confirmed: int
    tuition_vnd_sum: int
    received_vnd_sum: int
    received_missing: int
    open: int


class AdminWindowCourseCount(BaseModel):
    product_id: Optional[str] = None
    product_title: str
    count: int


class AdminWindowFunnel(BaseModel):
    created: int
    reported: int
    late_reported: int
    confirmed: int
    confirmed_after_expire: int
    expired: int
    cancelled: int
    tuition_vnd_sum: int
    received_vnd_sum: int
    received_missing: int
    confirmed_from_prior: Optional[int] = None
    confirmed_from_prior_error: bool = False


class AdminWindowWaitTime(BaseModel):
    count: int
    open_count: int
    median_hours: Optional[float] = None
    max_hours: Optional[float] = None
    over_12h: int = 0


class AdminWindowLearningStart(BaseModel):
    buyers: int
    started: int
    without_lessons: int


class AdminEnrollmentOrdersWindowSummary(BaseModel):
    days: int
    start_day: str
    end_day: str
    by_course: Optional[list[AdminWindowCourseCount]] = None
    by_course_error: bool = False
    funnel: Optional[AdminWindowFunnel] = None
    funnel_error: bool = False
    wait_time: Optional[AdminWindowWaitTime] = None
    wait_time_error: bool = False
    learning_start: Optional[AdminWindowLearningStart] = None
    learning_start_error: bool = False
    channels: None = None
    # Channel counts are not computed yet (channels stays None): say so plainly,
    # never "no data in the window" (that would read as a counted zero).
    channels_note: str = "thẻ này chưa tính nguồn khách."


class AdminOpenAlertWaiting(BaseModel):
    product_title: str
    waiting: int


class AdminOpenAlertUnsent(BaseModel):
    """An open course whose alert mail has not been handed to the mail
    provider, split by where it stands: not queued by the sweep, queued in the
    outbox and still pending, or ended failed/skipped. ``unsent`` is their sum."""
    product_title: str
    unsent: int
    not_queued: int
    pending: int
    failed: int


class AdminEnrollmentOrderCountsResponse(BaseModel):
    awaiting_transfer: int
    transfer_reported: int
    needs_info: int
    confirmed: int
    expired: int
    cancelled: int
    expired_late_reported: int
    emails_stuck: Optional[int] = None
    emails_stuck_lookup_failed: bool = False
    orders_overdue: Optional[int] = None
    orders_overdue_lookup_failed: bool = False
    today: Optional[AdminEnrollmentOrdersTodaySummary] = None
    today_lookup_failed: bool = False
    # OPEN-ALERT-WAITING-COUNT-1 (D-332): pending "Báo cho tôi khi mở" alerts
    # per course. None + lookup_failed=False also means migration 394's table
    # is not there yet (the line stays hidden, no standing warning).
    open_alerts_waiting: Optional[list[AdminOpenAlertWaiting]] = None
    open_alerts_unsent_after_open: Optional[list[AdminOpenAlertUnsent]] = None
    open_alerts_lookup_failed: bool = False
    # ADMIN-ORDERS-7DAY-CARD-1 (D-337): read-only 7-day VN window summary.
    window_summary: Optional[AdminEnrollmentOrdersWindowSummary] = None


# ── Reads (raise on failure) ─────────────────────────────────────────────────


def _vn_midnight_utc(day: date) -> datetime:
    return datetime.combine(day, time.min, VN_TZ).astimezone(timezone.utc)


def _paged_rows(build) -> list[dict]:
    out: list[dict] = []
    start = 0
    while True:
        page = build().range(start, start + _PAGE - 1).execute().data or []
        out.extend(page)
        if len(page) < _PAGE:
            return out
        start += _PAGE


_paged = _paged_rows


def _users(user_ids) -> dict[str, dict]:
    ids = sorted({str(i) for i in user_ids if i})
    if not ids:
        return {}
    res = supabase_admin.table("users").select("id, email, display_name").in_("id", ids).execute()
    return {str(r["id"]): {"id": str(r["id"]), "email": r.get("email"), "display_name": r.get("display_name")}
            for r in (res.data or [])}


def _like_literal(text: str) -> str:
    """An ILIKE pattern that matches ``text`` exactly (case-insensitive):
    ``\\``, ``%`` and ``_`` are escaped, so "a_b@x" never matches "axb@x"
    and "%@gmail.com" is not a wildcard listing."""
    return eo.like_literal(text)


def _user_ids_by_email(q: str) -> list[str]:
    return eo.user_ids_by_email(q, db=supabase_admin)


def search_orders(
    status: Optional[str],
    q: Optional[str],
    late: bool,
    limit: int,
    cursor: Optional[str],
    confirmed_from: Optional[date] = None,
    confirmed_to: Optional[date] = None,
) -> list[dict]:
    return eo.search_orders(
        status,
        q,
        late,
        limit,
        cursor,
        confirmed_from=confirmed_from,
        confirmed_to=confirmed_to,
        db=supabase_admin,
    )


def _count(**filters) -> int:
    query = supabase_admin.table("enrollment_orders").select("id", count="exact")
    for column, value in filters.items():
        query = query.eq(column, value)
    return int(query.limit(1).execute().count or 0)


def _sanitize_mail_error_code(raw: object) -> Optional[str]:
    if raw is None:
        return None
    if isinstance(raw, str) and _SAFE_MAIL_ERROR_RE.fullmatch(raw):
        return raw
    return "other"


def _outbox_order_count(build) -> int:
    return eoc._outbox_order_count(supabase_admin, build)


def _count_emails_stuck(now: datetime) -> int:
    # Admin /counts route keeps its existing skipped-excluding-no_longer_applies semantics.
    return eoc.count_emails_stuck(supabase_admin, now, include_skipped=True, hide_test=False)


_MISSING_TABLE_CODES = frozenset({"42P01", "PGRST205"})


def _is_missing_table(exc: BaseException) -> bool:
    return str(getattr(exc, "code", "") or "").upper() in _MISSING_TABLE_CODES


def _alert_product(row: dict) -> Optional[dict]:
    product = row.get("course_products")
    if isinstance(product, list):
        product = product[0] if product else None
    return product if isinstance(product, dict) else None


_ALERT_ID_CHUNK = 100


def _live_open_product(product: Optional[dict]) -> bool:
    return bool(product) and product.get("status") == "open" and product.get("is_public") is True \
        and product.get("archived_at") is None


def _count_open_alerts() -> tuple[list[dict], list[dict]]:
    """Alerts per public, unarchived course, counted in Python (no RPC/view,
    0 migrations).

    * waiting: not notified, not unsubscribed, course not open yet.
    * unsent after open, only for a course that is open, public and not
      archived NOW: the sweep sets ``notified_at`` when it QUEUES the mail
      (394_course_open_alerts.sql:301-316, ``notify_result='queued'``), so a
      null ``notified_at`` only means "not queued yet". Mail still on its way
      or that ended badly is read from ``learner_email_outbox`` (template
      ``course_open_alert``): ``pending`` is not handed to the mail provider
      yet, ``failed``/``skipped`` never were. ``sent`` only means the provider
      accepted it (not proof of inbox delivery) and is not counted here.
      Outbox rows are tied to their course through ``payload.alert_id`` →
      ``course_open_alerts.product_id`` (stable), never through the title or
      slug copied into the payload, so a course closed, hidden or archived
      since is dropped instead of being shown as "đã mở"."""
    rows = _paged_rows(
        lambda: supabase_admin.table("course_open_alerts")
        .select("id, product_id, course_products(title, status, is_public, archived_at)")
        .is_("notified_at", "null")
        .is_("unsubscribed_at", "null")
        .order("id")
    )
    waiting: dict[str, dict] = {}
    unsent: dict[str, dict] = {}

    def unsent_entry(key: str, title: str) -> dict:
        return unsent.setdefault(key, {"product_title": title, "unsent": 0,
                                       "not_queued": 0, "pending": 0, "failed": 0})

    for row in rows:
        product = _alert_product(row)
        if not product or product.get("is_public") is not True or product.get("archived_at") is not None:
            continue
        key = str(row.get("product_id") or "")
        title = str(product.get("title") or "")
        if product.get("status") == "open":
            unsent_entry(key, title)["not_queued"] += 1
            continue
        entry = waiting.setdefault(key, {"product_title": title, "waiting": 0})
        entry["waiting"] += 1

    mails = _paged_rows(
        lambda: supabase_admin.table("learner_email_outbox")
        # Only the alert id out of the payload: it also carries the reader's
        # unsubscribe token, which this count has no use for.
        .select("id, status, last_error_code, alert_id:payload->>alert_id")
        .eq("template", "course_open_alert")
        .in_("status", ["pending", "failed", "skipped"])
        .order("id")
    )
    mail_alert: list[tuple[str, str]] = []
    for mail in mails:
        # A deliberate skip (reader unsubscribed, changed e-mail, bought the
        # course, course closed or gone: learner_email.OPEN_ALERT_SKIPS) is not
        # unsent mail; other skips (send_check_missing, no_recipient…) are.
        if mail.get("status") == "skipped" and mail.get("last_error_code") in OPEN_ALERT_SKIPS:
            continue
        alert_id = str(mail.get("alert_id") or "")
        if alert_id:
            mail_alert.append((alert_id, "pending" if mail.get("status") == "pending" else "failed"))
    alert_ids = sorted({a for a, _ in mail_alert})
    alert_product: dict[str, tuple[str, dict]] = {}
    for offset in range(0, len(alert_ids), _ALERT_ID_CHUNK):
        chunk = alert_ids[offset:offset + _ALERT_ID_CHUNK]
        for row in _paged_rows(
            lambda c=chunk: supabase_admin.table("course_open_alerts")
            .select("id, product_id, course_products(title, status, is_public, archived_at)")
            .in_("id", c)
            .order("id")
        ):
            product = _alert_product(row)
            if _live_open_product(product):
                alert_product[str(row.get("id"))] = (str(row.get("product_id") or ""), product)
    for alert_id, bucket in mail_alert:
        found = alert_product.get(alert_id)
        if found is None:
            continue
        key, product = found
        unsent_entry(key, str(product.get("title") or ""))[bucket] += 1

    for entry in unsent.values():
        entry["unsent"] = entry["not_queued"] + entry["pending"] + entry["failed"]

    return (
        sorted(waiting.values(), key=lambda g: (-g["waiting"], g["product_title"])),
        sorted(unsent.values(), key=lambda g: (-g["unsent"], g["product_title"])),
    )


def _count_orders_overdue(now: datetime) -> int:
    return eoc.count_orders_overdue(supabase_admin, now)


def _today_summary(now: datetime, open_count: int) -> dict:
    vn_day = now.astimezone(VN_TZ).date()
    start_utc = _vn_midnight_utc(vn_day).isoformat()
    end_utc = _vn_midnight_utc(vn_day + timedelta(days=1)).isoformat()
    rows = _paged_rows(
        lambda: (
            supabase_admin.table("enrollment_orders")
            .select("id, tuition_vnd, received_vnd")
            .eq("status", "confirmed")
            .gte("confirmed_at", start_utc)
            .lt("confirmed_at", end_utc)
            .order("id")
        )
    )
    tuition_vnd_sum = 0
    received_vnd_sum = 0
    received_missing = 0
    for row in rows:
        tuition_vnd_sum += int(row.get("tuition_vnd") or 0)
        received = row.get("received_vnd")
        if received is None:
            received_missing += 1
        else:
            received_vnd_sum += int(received)
    return {
        "confirmed": len(rows),
        "tuition_vnd_sum": tuition_vnd_sum,
        "received_vnd_sum": received_vnd_sum,
        "received_missing": received_missing,
        "open": open_count,
    }


def _test_user_ids(user_ids) -> set[str]:
    """Return user IDs whose email belongs to the staging test domain."""
    ids = sorted({str(i) for i in user_ids if i})
    test_ids: set[str] = set()
    for offset in range(0, len(ids), _ALERT_ID_CHUNK):
        chunk = ids[offset:offset + _ALERT_ID_CHUNK]
        for row in _paged_rows(
            lambda c=chunk: supabase_admin.table("users")
            .select("id, email")
            .in_("id", c)
            .order("id")
        ):
            if test_data_visibility.is_test_email(row.get("email")):
                test_ids.add(str(row["id"]))
    return test_ids


def _filter_test_orders(rows: list[dict], *, hide_test: bool) -> list[dict]:
    if not hide_test or not rows:
        return rows
    test_uids = _test_user_ids(r.get("user_id") for r in rows)
    if not test_uids:
        return rows
    return [r for r in rows if str(r.get("user_id") or "") not in test_uids]


def _window_by_course(cohort: list[dict]) -> list[dict]:
    groups: dict[tuple[str, str], dict] = {}
    for row in cohort:
        raw_pid = row.get("product_id")
        pid = str(raw_pid).strip() if raw_pid else ""
        raw_cid = row.get("course_id")
        cid = str(raw_cid).strip() if raw_cid else ""
        raw_title = row.get("product_title")
        title = str(raw_title).strip() if raw_title and str(raw_title).strip() else ""
        if pid:
            key = ("product", pid)
        elif cid:
            key = ("course", cid)
        else:
            key = ("title", title or "—")
        ts = eo.ent.parse_ts(row.get("created_at"))
        sort_ts = (ts.timestamp() if ts is not None else float("-inf"), str(row.get("id") or ""))
        entry = groups.get(key)
        if entry is None:
            groups[key] = {
                "product_id": pid or None,
                "product_title": title or "—",
                "count": 1,
                "_title_ts": sort_ts if title else (float("-inf"), ""),
            }
        else:
            entry["count"] += 1
            if title and sort_ts >= entry["_title_ts"]:
                entry["product_title"] = title
                entry["_title_ts"] = sort_ts
    return [
        {
            "product_id": g["product_id"],
            "product_title": g["product_title"],
            "count": g["count"],
        }
        for g in sorted(
            groups.values(),
            key=lambda g: (-g["count"], g["product_title"], g["product_id"] or ""),
        )
    ]


def _window_funnel(
    cohort: list[dict],
    start_iso: str,
    end_iso: str,
    *,
    hide_test: bool,
) -> dict:
    reported = 0
    late_reported = 0
    confirmed = 0
    confirmed_after_expire = 0
    expired = 0
    cancelled = 0
    tuition_vnd_sum = 0
    received_vnd_sum = 0
    received_missing = 0
    for row in cohort:
        if row.get("transfer_reported_at") is not None or row.get("late_transfer_reported_at") is not None:
            reported += 1
        if row.get("late_transfer_reported_at") is not None:
            late_reported += 1
        status = row.get("status")
        if status == "confirmed":
            confirmed += 1
            if row.get("reopened_at") is not None:
                confirmed_after_expire += 1
            tuition_vnd_sum += int(row.get("tuition_vnd") or 0)
            received = row.get("received_vnd")
            if received is None:
                received_missing += 1
            else:
                received_vnd_sum += int(received)
        elif status == "expired":
            expired += 1
        elif status == "cancelled":
            cancelled += 1

    confirmed_from_prior: Optional[int] = None
    confirmed_from_prior_error = False
    try:
        prior_rows = _paged_rows(
            lambda: (
                supabase_admin.table("enrollment_orders")
                .select("id, user_id")
                .eq("status", "confirmed")
                .gte("confirmed_at", start_iso)
                .lt("confirmed_at", end_iso)
                .lt("created_at", start_iso)
                .order("id")
            )
        )
        prior_rows = _filter_test_orders(prior_rows, hide_test=hide_test)
        confirmed_from_prior = len(prior_rows)
    except Exception as exc:  # noqa: BLE001 — keep cohort funnel intact if prior count fails
        logger.warning("[admin-enroll] window prior-confirmed failed: %s", type(exc).__name__)
        confirmed_from_prior_error = True

    return {
        "created": len(cohort),
        "reported": reported,
        "late_reported": late_reported,
        "confirmed": confirmed,
        "confirmed_after_expire": confirmed_after_expire,
        "expired": expired,
        "cancelled": cancelled,
        "tuition_vnd_sum": tuition_vnd_sum,
        "received_vnd_sum": received_vnd_sum,
        "received_missing": received_missing,
        "confirmed_from_prior": confirmed_from_prior,
        "confirmed_from_prior_error": confirmed_from_prior_error,
    }


def _window_wait_time(
    now: datetime,
    start_iso: str,
    end_iso: str,
    *,
    hide_test: bool,
) -> dict:
    events = _paged_rows(
        lambda: (
            supabase_admin.table("enrollment_order_events")
            .select("id, order_id, created_at")
            .eq("action", "report_transfer")
            .gte("created_at", start_iso)
            .lt("created_at", end_iso)
            .order("created_at")
            .order("id")
        )
    )
    first_in_window: dict[str, datetime] = {}
    for ev in events:
        oid = str(ev.get("order_id") or "")
        ts = eo.ent.parse_ts(ev.get("created_at"))
        if not oid or ts is None:
            continue
        prev = first_in_window.get(oid)
        if prev is None or ts < prev:
            first_in_window[oid] = ts
    candidate_ids = sorted(first_in_window.keys())
    if not candidate_ids:
        return {"count": 0, "open_count": 0, "median_hours": None, "max_hours": None, "over_12h": 0}

    prior_reported: set[str] = set()
    for offset in range(0, len(candidate_ids), _ALERT_ID_CHUNK):
        chunk = candidate_ids[offset:offset + _ALERT_ID_CHUNK]
        for ev in _paged_rows(
            lambda c=chunk: (
                supabase_admin.table("enrollment_order_events")
                .select("id, order_id")
                .eq("action", "report_transfer")
                .in_("order_id", c)
                .lt("created_at", start_iso)
                .order("id")
            )
        ):
            oid = str(ev.get("order_id") or "")
            if oid:
                prior_reported.add(oid)

    eligible_ids = [oid for oid in candidate_ids if oid not in prior_reported]
    if not eligible_ids:
        return {"count": 0, "open_count": 0, "median_hours": None, "max_hours": None, "over_12h": 0}

    orders: list[dict] = []
    for offset in range(0, len(eligible_ids), _ALERT_ID_CHUNK):
        chunk = eligible_ids[offset:offset + _ALERT_ID_CHUNK]
        orders.extend(
            _paged_rows(
                lambda c=chunk: (
                    supabase_admin.table("enrollment_orders")
                    .select("id, user_id, status, confirmed_at, late_transfer_reported_at")
                    .in_("id", c)
                    .order("id")
                )
            )
        )
    orders = _filter_test_orders(orders, hide_test=hide_test)

    waits: list[float] = []
    open_count = 0
    for order in orders:
        oid = str(order.get("id") or "")
        start_ts = first_in_window.get(oid)
        if start_ts is None:
            continue
        status = order.get("status")
        if status == "confirmed":
            end_ts = eo.ent.parse_ts(order.get("confirmed_at"))
            if end_ts is None:
                continue
        elif status in eo.OPEN_STATUSES or (
            status == "expired" and order.get("late_transfer_reported_at") is not None
        ):
            end_ts = now
            open_count += 1
        else:
            continue
        waits.append(max(0.0, (end_ts - start_ts).total_seconds() / 3600.0))

    if not waits:
        return {"count": 0, "open_count": 0, "median_hours": None, "max_hours": None, "over_12h": 0}
    return {
        "count": len(waits),
        "open_count": open_count,
        "median_hours": round(statistics.median(waits), 1),
        "max_hours": round(max(waits), 1),
        "over_12h": sum(1 for h in waits if h > 12.0),
    }


def _window_learning_start(cohort: list[dict]) -> dict:
    confirmed_ids = sorted({
        str(row["id"])
        for row in cohort
        if row.get("id")
        and row.get("status") == "confirmed"
        and not learner_attention._received_zero(row.get("received_vnd"))
    })
    if not confirmed_ids:
        return {"buyers": 0, "started": 0, "without_lessons": 0}
    ent_rows: list[dict] = []
    for offset in range(0, len(confirmed_ids), _ALERT_ID_CHUNK):
        chunk = confirmed_ids[offset:offset + _ALERT_ID_CHUNK]
        ent_rows.extend(
            _paged_rows(
                lambda c=chunk: (
                    supabase_admin.table("entitlements")
                    .select("id, user_id, course_id, source, source_ref")
                    .eq("source", "enrollment_order")
                    .in_("source_ref", c)
                    .order("id")
                )
            )
        )
    pairs = {
        (str(row.get("user_id") or ""), str(row.get("course_id") or ""))
        for row in ent_rows
        if row.get("source") == "enrollment_order" and row.get("user_id") and row.get("course_id")
    }
    if not pairs:
        return {"buyers": 0, "started": 0, "without_lessons": 0}
    with_lessons, started_pairs = learner_attention.started_course_pairs(pairs)
    buyers = len({uid for uid, cid in pairs if cid in with_lessons})
    started = len({uid for uid, cid in started_pairs if (uid, cid) in pairs and cid in with_lessons})
    without_lessons = len({uid for uid, cid in pairs if cid not in with_lessons})
    return {"buyers": buyers, "started": started, "without_lessons": without_lessons}


def _window_summary(now: datetime, *, days: int = 7, hide_test: bool = False) -> dict:
    vn_today = now.astimezone(VN_TZ).date()
    vn_start_day = vn_today - timedelta(days=days - 1)
    start_iso = _vn_midnight_utc(vn_start_day).isoformat()
    end_iso = _vn_midnight_utc(vn_today + timedelta(days=1)).isoformat()

    out: dict[str, object] = {
        "days": days,
        "start_day": vn_start_day.isoformat(),
        "end_day": vn_today.isoformat(),
        "by_course": None,
        "by_course_error": False,
        "funnel": None,
        "funnel_error": False,
        "wait_time": None,
        "wait_time_error": False,
        "learning_start": None,
        "learning_start_error": False,
        "channels": None,
        "channels_note": "thẻ này chưa tính nguồn khách.",
    }

    cohort: Optional[list[dict]] = None
    try:
        raw_cohort = _paged_rows(
            lambda: (
                supabase_admin.table("enrollment_orders")
                .select(
                    "id, user_id, product_id, product_title, status, tuition_vnd, received_vnd, "
                    "created_at, transfer_reported_at, late_transfer_reported_at, "
                    "confirmed_at, reopened_at, expired_at, cancelled_at"
                )
                .gte("created_at", start_iso)
                .lt("created_at", end_iso)
                .order("id")
            )
        )
        cohort = _filter_test_orders(raw_cohort, hide_test=hide_test)
    except Exception as exc:  # noqa: BLE001 — isolated cohort failure leaves wait_time working
        logger.warning("[admin-enroll] window cohort read failed: %s", type(exc).__name__)
        out["by_course_error"] = True
        out["funnel_error"] = True
        out["learning_start_error"] = True

    if cohort is not None:
        try:
            out["by_course"] = _window_by_course(cohort)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[admin-enroll] window by_course failed: %s", type(exc).__name__)
            out["by_course_error"] = True
        try:
            out["funnel"] = _window_funnel(cohort, start_iso, end_iso, hide_test=hide_test)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[admin-enroll] window funnel failed: %s", type(exc).__name__)
            out["funnel_error"] = True
        try:
            out["learning_start"] = _window_learning_start(cohort)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[admin-enroll] window learning_start failed: %s", type(exc).__name__)
            out["learning_start_error"] = True

    try:
        out["wait_time"] = _window_wait_time(now, start_iso, end_iso, hide_test=hide_test)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin-enroll] window wait_time failed: %s", type(exc).__name__)
        out["wait_time_error"] = True

    return out


def order_counts(*, days: int = 7, hide_test: bool = False) -> dict:
    now = datetime.now(timezone.utc)
    counts: dict[str, object] = {status: _count(status=status) for status in eo.STATUSES}
    counts["expired_late_reported"] = eoc.count_expired_late_reported(supabase_admin, hide_test=False)
    try:
        counts["emails_stuck"] = _count_emails_stuck(now)
        counts["emails_stuck_lookup_failed"] = False
    except Exception as exc:  # noqa: BLE001 — isolated count lookup failure (D-280)
        logger.warning("[admin-enroll] emails_stuck count failed: %s", type(exc).__name__)
        counts["emails_stuck"] = None
        counts["emails_stuck_lookup_failed"] = True
    try:
        counts["orders_overdue"] = _count_orders_overdue(now)
        counts["orders_overdue_lookup_failed"] = False
    except Exception as exc:  # noqa: BLE001 — isolated count lookup failure (D-280)
        logger.warning("[admin-enroll] orders_overdue count failed: %s", type(exc).__name__)
        counts["orders_overdue"] = None
        counts["orders_overdue_lookup_failed"] = True
    try:
        counts["open_alerts_waiting"], counts["open_alerts_unsent_after_open"] = _count_open_alerts()
        counts["open_alerts_lookup_failed"] = False
    except Exception as exc:  # noqa: BLE001 — isolated count lookup failure (D-332)
        counts["open_alerts_waiting"] = None
        counts["open_alerts_unsent_after_open"] = None
        missing = _is_missing_table(exc)
        counts["open_alerts_lookup_failed"] = not missing
        if not missing:
            logger.warning("[admin-enroll] open alerts count failed: %s", type(exc).__name__)
    open_count = sum(int(counts[s]) for s in eo.OPEN_STATUSES)
    try:
        counts["today"] = _today_summary(now, open_count)
        counts["today_lookup_failed"] = False
    except Exception as exc:  # noqa: BLE001 — isolated today summary failure (D-281)
        logger.warning("[admin-enroll] today summary failed: %s", type(exc).__name__)
        counts["today"] = None
        counts["today_lookup_failed"] = True
    counts["window_summary"] = _window_summary(now, days=days, hide_test=hide_test)
    return counts


def fetch_order(order_id: str) -> Optional[dict]:
    res = supabase_admin.table("enrollment_orders").select(eo.ORDER_COLUMNS).eq("id", order_id).limit(1).execute()
    rows = list(res.data or [])
    return rows[0] if rows else None


def fetch_events(order_id: str) -> list[dict]:
    res = (
        supabase_admin.table("enrollment_order_events")
        .select("from_status, to_status, action, actor_id, actor_kind, note, created_at")
        .eq("order_id", order_id).order("created_at").order("id").execute()
    )
    return list(res.data or [])


def fetch_other_open_order(order: dict) -> Optional[str]:
    res = (
        supabase_admin.table("enrollment_orders").select("order_code")
        .eq("user_id", order["user_id"]).eq("product_id", order["product_id"]).neq("id", order["id"])
        .in_("status", list(eo.OPEN_STATUSES)).limit(1).execute()
    )
    rows = list(res.data or [])
    return rows[0]["order_code"] if rows else None


def _entitlement_revocations(entitlement_ids) -> dict[str, tuple[Optional[str], Optional[str]]]:
    """Batched read of revocation timestamp & reason for confirmed orders (1266)."""
    ids = sorted({str(i) for i in entitlement_ids if i})
    if not ids:
        return {}
    out: dict[str, tuple[Optional[str], Optional[str]]] = {}
    for offset in range(0, len(ids), _ALERT_ID_CHUNK):
        chunk = ids[offset:offset + _ALERT_ID_CHUNK]
        for row in _paged_rows(
            lambda c=chunk: supabase_admin.table("entitlements")
            .select("id, revoked_at, revoke_reason")
            .in_("id", c)
            .order("id")
        ):
            out[str(row["id"])] = (eo.iso(row.get("revoked_at")), row.get("revoke_reason"))
    return out


def _admin_views(orders: list[dict]) -> list[dict]:
    views = eo.order_views(orders)
    users = _users(o.get("user_id") for o in orders)
    revocations = _entitlement_revocations(
        o.get("entitlement_id") for o in orders if o.get("status") == "confirmed"
    )
    for order, view in zip(orders, views):
        view["id"] = str(order["id"])
        view["learner_note"] = order.get("learner_note")
        view["user"] = users.get(str(order.get("user_id"))) or {"id": str(order.get("user_id")),
                                                                  "email": None, "display_name": None}
        revoked_at, revoke_reason = (
            revocations.get(str(order.get("entitlement_id")), (None, None))
            if order.get("status") == "confirmed"
            else (None, None)
        )
        view["entitlement_revoked_at"] = revoked_at
        view["entitlement_revoke_reason"] = revoke_reason
    return views


def fetch_order_emails(order_id: str) -> list[dict]:
    prefix = f"order:{_like_literal(str(order_id))}:%"
    res = (
        supabase_admin.table("learner_email_outbox")
        .select("template, status, attempts, last_error_code, created_at, sent_at, next_attempt_at")
        .like("dedupe_key", prefix)
        .order("created_at")
        .order("id")
        .execute()
    )
    return [
        {
            "template": str(r.get("template") or ""),
            "status": str(r.get("status") or ""),
            "attempts": int(r.get("attempts") or 0),
            "last_error_code": _sanitize_mail_error_code(r.get("last_error_code")),
            "created_at": eo.iso(r.get("created_at")),
            "sent_at": eo.iso(r.get("sent_at")),
            "next_attempt_at": eo.iso(r.get("next_attempt_at")),
        }
        for r in (res.data or [])
    ]


_REFUND_AI_FEATURES = ("speaking_grading", "writing_grading")
_SOURCE_UNREADABLE = "chưa đọc được"


def _source_ok(rows: list[dict], ts_col: str, after_dt: datetime) -> dict:
    earliest: Optional[datetime] = None
    count = 0
    for row in rows:
        ts = eo.ent.parse_ts(row.get(ts_col))
        if ts is None or ts < after_dt:
            continue
        count += 1
        if earliest is None or ts < earliest:
            earliest = ts
    return {"status": "ok", "count": count, "first_at": eo.iso(earliest), "error": None}


def _source_error(message: str = _SOURCE_UNREADABLE) -> dict:
    return {"status": "error", "count": None, "first_at": None, "error": message}


def _fetch_order_entitlement(entitlement_id: str) -> Optional[dict]:
    res = (
        supabase_admin.table("entitlements")
        .select("id, status, starts_at, expires_at, renews_entitlement_id, revoked_at, revoke_reason")
        .eq("id", entitlement_id)
        .limit(1)
        .execute()
    )
    rows = list(res.data or [])
    if not rows:
        return None
    r = rows[0]
    return {
        "id": str(r["id"]),
        "status": r.get("status"),
        "starts_at": eo.iso(r.get("starts_at")),
        "expires_at": eo.iso(r.get("expires_at")),
        "renews_entitlement_id": str(r["renews_entitlement_id"]) if r.get("renews_entitlement_id") else None,
        "revoked_at": eo.iso(r.get("revoked_at")),
        "revoke_reason": r.get("revoke_reason"),
    }


def _read_refund_writing(user_id: str, anchor_iso: str, anchor_dt: datetime) -> dict:
    from services.writing_self_practice import filter_committed_essays, is_missing_column_error

    try:
        rows = _paged_rows(
            lambda: supabase_admin.table("writing_essays")
            # Learner route stamps submitted_by_admin = user_id (do not filter NULL);
            # include soft-deleted rows (no deleted_at filter).
            .select("id, created_at, self_practice_committed")
            .eq("submitted_by_admin", user_id)
            .gte("created_at", anchor_iso)
            .order("id")
        )
    except Exception as exc:
        if not is_missing_column_error(exc, "self_practice_committed"):
            raise
        rows = _paged_rows(
            lambda: supabase_admin.table("writing_essays")
            .select("id, created_at")
            .eq("submitted_by_admin", user_id)
            .gte("created_at", anchor_iso)
            .order("id")
        )
    return _source_ok(filter_committed_essays(rows), "created_at", anchor_dt)


def _read_refund_speaking(user_id: str, anchor_iso: str, anchor_dt: datetime) -> dict:
    sessions = _paged_rows(
        lambda: supabase_admin.table("sessions")
        .select("id")
        .eq("user_id", user_id)
        .order("id")
    )
    session_ids = sorted({str(r["id"]) for r in sessions if r.get("id")})
    if not session_ids:
        return {"status": "ok", "count": 0, "first_at": None, "error": None}
    responses: list[dict] = []
    for offset in range(0, len(session_ids), _ALERT_ID_CHUNK):
        chunk = session_ids[offset:offset + _ALERT_ID_CHUNK]
        responses.extend(
            _paged_rows(
                lambda c=chunk: supabase_admin.table("responses")
                .select("id, persisted_at")
                .in_("session_id", c)
                .gte("persisted_at", anchor_iso)
                .order("id")
            )
        )
    return _source_ok(responses, "persisted_at", anchor_dt)


def _read_refund_ai_usage(user_id: str, anchor_iso: str, anchor_dt: datetime) -> dict:
    rows = _paged_rows(
        lambda: supabase_admin.table("ai_usage_logs")
        .select("id, feature, created_at")
        .eq("user_id", user_id)
        .in_("feature", list(_REFUND_AI_FEATURES))
        .gte("created_at", anchor_iso)
        .order("id")
    )
    return _source_ok(rows, "created_at", anchor_dt)


def _read_refund_course_table(table: str, user_id: str, anchor_iso: str, anchor_dt: datetime) -> dict:
    rows = _paged_rows(
        lambda: supabase_admin.table(table)
        .select("id, created_at")
        .eq("user_id", user_id)
        .gte("created_at", anchor_iso)
        .order("id")
    )
    return _source_ok(rows, "created_at", anchor_dt)


def fetch_refund_check(order: dict, *, now: Optional[datetime] = None) -> dict:
    """Read-only Điều 4.1 refund-check evidence for a confirmed order (D-1661).

    Never decides eligibility from page-open time, never triggers refunds or
    revocation, and never turns a read failure into "no submission".
    """
    current = now if now is not None else datetime.now(timezone.utc)
    user_id = str(order.get("user_id") or "")
    received_vnd = order.get("received_vnd")
    received_val = received_vnd if isinstance(received_vnd, int) and not isinstance(received_vnd, bool) else None
    confirmed_dt = eo.ent.parse_ts(order.get("confirmed_at"))

    entitlement: Optional[dict] = None
    entitlement_lookup_failed = False
    ent_id = order.get("entitlement_id")
    if ent_id:
        try:
            entitlement = _fetch_order_entitlement(str(ent_id))
        except Exception as exc:  # noqa: BLE001 — keep detail 200 and mark anchor/check unavailable
            logger.warning("[admin-enroll] refund entitlement read failed: %s", type(exc).__name__)
            entitlement_lookup_failed = True

    anchor_dt = confirmed_dt
    anchor_source: Literal["confirmed_at", "entitlement_starts_at"] = "confirmed_at"
    renewal_starts_later = False
    if (
        entitlement is not None
        and entitlement.get("renews_entitlement_id")
        and confirmed_dt is not None
    ):
        starts_dt = eo.ent.parse_ts(entitlement.get("starts_at"))
        if starts_dt is not None and starts_dt > confirmed_dt:
            anchor_dt = starts_dt
            anchor_source = "entitlement_starts_at"
            renewal_starts_later = True

    # A renewal starts where the previous term ends, 23:59:59.999999 VN since
    # migration 518, so its first day is the next one. Same one-second shift as
    # the confirmation letter (learner_email._format_renewal_start).
    day_shift = timedelta(seconds=1) if renewal_starts_later else timedelta(0)
    anchor_vn_day = (anchor_dt + day_shift).astimezone(VN_TZ).date() if anchor_dt is not None else None
    deadline_vn_day = (anchor_vn_day + timedelta(days=7)) if anchor_vn_day is not None else None
    deadline_dt = (
        datetime.combine(deadline_vn_day, time(23, 59, 59, 999999), VN_TZ).astimezone(timezone.utc)
        if deadline_vn_day is not None
        else None
    )
    past_deadline = bool(deadline_dt is not None and current > deadline_dt)

    if anchor_dt is None or not user_id or entitlement_lookup_failed:
        err = _source_error()
        return {
            "anchor_at": eo.iso(anchor_dt) if not entitlement_lookup_failed else None,
            "anchor_source": anchor_source,
            "anchor_vn_date": anchor_vn_day.isoformat() if (anchor_vn_day and not entitlement_lookup_failed) else None,
            "renewal_starts_later": renewal_starts_later,
            "deadline_at": eo.iso(deadline_dt) if (deadline_dt and not entitlement_lookup_failed) else None,
            "deadline_vn_date": deadline_vn_day.isoformat() if (deadline_vn_day and not entitlement_lookup_failed) else None,
            "past_deadline": past_deadline if not entitlement_lookup_failed else False,
            "received_vnd": received_val,
            "received_vnd_missing": received_val is None,
            "entitlement": entitlement,
            "entitlement_lookup_failed": entitlement_lookup_failed,
            "first_submission_status": "unavailable",
            "first_submission_at": None,
            "first_submission_source": None,
            "writing": err,
            "speaking": err,
            "ai_usage_logs": err,
            "course_writing": err,
            "course_pronunciation": err,
            "course_activity_note": "người bán tự quyết",
        }

    anchor_iso = eo.iso(anchor_dt) or anchor_dt.astimezone(timezone.utc).isoformat()

    def _safe(label: str, fn) -> dict:
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001 — isolate source failure
            logger.warning("[admin-enroll] refund source %s failed: %s", label, type(exc).__name__)
            return _source_error()

    writing = _safe("writing", lambda: _read_refund_writing(user_id, anchor_iso, anchor_dt))
    speaking = _safe("speaking", lambda: _read_refund_speaking(user_id, anchor_iso, anchor_dt))
    ai_usage = _safe("ai_usage_logs", lambda: _read_refund_ai_usage(user_id, anchor_iso, anchor_dt))
    course_writing = _safe(
        "course_writing",
        lambda: _read_refund_course_table("course_writing_submissions", user_id, anchor_iso, anchor_dt),
    )
    course_pron = _safe(
        "course_pronunciation",
        lambda: _read_refund_course_table("course_pronunciation_submissions", user_id, anchor_iso, anchor_dt),
    )

    candidates: list[tuple[datetime, str]] = []
    for source_name, payload in (("writing", writing), ("speaking", speaking)):
        if payload["status"] == "ok" and payload["first_at"]:
            parsed = eo.ent.parse_ts(payload["first_at"])
            if parsed is not None:
                candidates.append((parsed, source_name))

    first_submission_at: Optional[str] = None
    first_submission_source: Optional[str] = None
    if candidates:
        candidates.sort(key=lambda item: (item[0], item[1]))
        first_submission_at = eo.iso(candidates[0][0])
        first_submission_source = candidates[0][1]
        first_submission_status = "found"
    elif writing["status"] == "error" or speaking["status"] == "error" or ai_usage["status"] == "error":
        first_submission_status = "unavailable"
    elif (ai_usage["count"] or 0) > 0:
        first_submission_status = "needs_manual_review"
    else:
        first_submission_status = "none"

    return {
        "anchor_at": eo.iso(anchor_dt),
        "anchor_source": anchor_source,
        "anchor_vn_date": anchor_vn_day.isoformat() if anchor_vn_day else None,
        "renewal_starts_later": renewal_starts_later,
        "deadline_at": eo.iso(deadline_dt),
        "deadline_vn_date": deadline_vn_day.isoformat() if deadline_vn_day else None,
        "past_deadline": past_deadline,
        "received_vnd": received_val,
        "received_vnd_missing": received_val is None,
        "entitlement": entitlement,
        "entitlement_lookup_failed": False,
        "first_submission_status": first_submission_status,
        "first_submission_at": first_submission_at,
        "first_submission_source": first_submission_source,
        "writing": writing,
        "speaking": speaking,
        "ai_usage_logs": ai_usage,
        "course_writing": course_writing,
        "course_pronunciation": course_pron,
        "course_activity_note": "người bán tự quyết",
    }


def _detail(order: dict) -> dict:
    view = _admin_views([order])[0]
    view["events"] = [{
        "at": eo.iso(e.get("created_at")), "action": e.get("action"), "from_status": e.get("from_status"),
        "to_status": e.get("to_status"), "actor_kind": e.get("actor_kind"),
        "actor_id": str(e["actor_id"]) if e.get("actor_id") else None, "note": e.get("note"),
    } for e in fetch_events(str(order["id"]))]
    view["other_open_order_code"] = fetch_other_open_order(order)
    try:
        view["emails"] = fetch_order_emails(str(order["id"]))
        view["emails_lookup_failed"] = False
    except Exception as exc:  # noqa: BLE001 — detail stays 200 when outbox read fails (D-280)
        logger.warning("[admin-enroll] order emails lookup failed: %s", type(exc).__name__)
        view["emails"] = None
        view["emails_lookup_failed"] = True
    if order.get("status") == "confirmed":
        try:
            view["refund_check"] = fetch_refund_check(order)
            view["refund_check_lookup_failed"] = False
        except Exception as exc:  # noqa: BLE001 — detail stays 200 when refund check fails (D-1661)
            logger.warning("[admin-enroll] order refund check failed: %s", type(exc).__name__)
            view["refund_check"] = None
            view["refund_check_lookup_failed"] = True
    return view


def order_config_status() -> dict:
    """Names only — never a setting value."""
    try:
        enabled: Optional[bool] = eo.orders_enabled()
    except eo.OrdersUnavailable:
        enabled = None
    return {
        "orders_enabled": enabled,
        "orders_missing": list(eo.enrollment_config().missing),
        "email_missing": list(learner_email.transport().missing),
        "site_url_problem": learner_email.site_url_problem(),
    }


# ── Routes ───────────────────────────────────────────────────────────────────


@router.get("/enrollment-orders")
async def list_orders(
    authorization: Optional[str] = Header(None),
    status: Optional[Literal["awaiting_transfer", "transfer_reported", "needs_info", "confirmed",
                             "expired", "cancelled"]] = Query(None),
    q: Optional[str] = Query(None, max_length=254),
    late: bool = Query(False),
    confirmed_from: Optional[date] = Query(None),
    confirmed_to: Optional[date] = Query(None),
    limit: int = Query(50, ge=1, le=100),
    cursor: Optional[str] = Query(None, max_length=40),
):
    await require_admin(authorization)
    if cursor is not None and eo.ent.parse_ts(cursor) is None:
        raise _error(422, "invalid_cursor", "Trang không hợp lệ.")
    if (confirmed_from is None) != (confirmed_to is None):
        raise _error(422, "invalid_date_range", "Cần chọn đủ từ ngày và đến ngày xác nhận.")
    if confirmed_from is not None and confirmed_to is not None:
        if confirmed_from > confirmed_to:
            raise _error(422, "invalid_date_range", "Ngày bắt đầu không được sau ngày kết thúc.")
        if (confirmed_to - confirmed_from).days > _MAX_CONFIRMED_RANGE_DAYS:
            raise _error(422, "invalid_date_range", "Khoảng ngày đối soát tối đa 92 ngày.")
        if late or (status is not None and status != "confirmed"):
            raise _error(422, "conflicting_filters",
                         "Lọc theo ngày xác nhận chỉ áp dụng cho đơn đã xác nhận.")

    def read():
        rows = search_orders(
            status,
            q,
            late,
            limit,
            cursor,
            confirmed_from=confirmed_from,
            confirmed_to=confirmed_to,
        )
        shown, next_cursor = eo.page(rows, limit)
        return {"items": _admin_views(shown), "next_cursor": next_cursor,
                "config_status": order_config_status()}

    try:
        return await asyncio.to_thread(read)
    except Exception as exc:
        logger.warning("[admin-enroll] list failed: %s", type(exc).__name__)
        raise _unavailable() from None


@router.get("/enrollment-orders/counts", response_model=AdminEnrollmentOrderCountsResponse)
async def counts(
    authorization: Optional[str] = Header(None),
    days: int = Query(7, ge=1, le=_MAX_CONFIRMED_RANGE_DAYS),
):
    admin_user = await require_admin(authorization)

    def read():
        hide_test = test_data_visibility.hide_for(
            email=admin_user.get("email") if isinstance(admin_user, dict) else None,
            user_id=admin_user.get("id") if isinstance(admin_user, dict) else None,
            is_admin=True,
        )
        return order_counts(days=days, hide_test=hide_test)

    try:
        return await asyncio.to_thread(read)
    except Exception as exc:
        logger.warning("[admin-enroll] counts failed: %s", type(exc).__name__)
        raise _unavailable() from None


@router.get("/enrollment-orders/{order_id}", response_model=AdminEnrollmentOrderDetailResponse)
async def get_order(order_id: str = Path(pattern=_UUID), authorization: Optional[str] = Header(None)):
    await require_admin(authorization)

    def read():
        order = fetch_order(order_id)
        return None if order is None else _detail(order)

    try:
        detail = await asyncio.to_thread(read)
    except Exception as exc:
        logger.warning("[admin-enroll] read failed: %s", type(exc).__name__)
        raise _unavailable() from None
    if detail is None:
        raise _not_found()
    return detail


async def _reload(order_id: str) -> dict:
    try:
        order = await asyncio.to_thread(fetch_order, order_id)
        if order is None:
            raise _not_found()
        return (await asyncio.to_thread(_admin_views, [order]))[0]
    except HTTPException:
        raise
    except Exception:
        raise _unavailable() from None


@router.post("/enrollment-orders/{order_id}/confirm", responses=staff_guard.STEP_UP_RESPONSES)
async def confirm(body: ConfirmOrder, order_id: str = Path(pattern=_UUID),
                  authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    note = (body.note or "").strip() or None
    try:
        result = await eo.confirm_order(order_id, admin_id=str(admin["id"]), note=note,
                                        allow_expired=body.allow_expired, received_vnd=body.received_vnd)
    except eo.InvalidArgument as exc:
        if "overpaid" in exc.message:
            raise _error(422, "note_required", "Số tiền nhận lớn hơn học phí: cần ghi chú cách xử lý phần thừa.") \
                from None
        raise _error(422, "invalid_argument", "Thông tin xác nhận chưa hợp lệ.") from None
    except eo.OrdersUnavailable:
        raise _unavailable() from None
    except eo.ConfirmRefused as exc:
        if exc.status == "not_found":
            raise _not_found() from None
        messages = {
            "invalid_transition": "Đơn ở trạng thái này không xác nhận được.",
            "has_open_order": "Học viên đang có một đơn khác còn mở cho khoá này.",
            "account_suspended": "Tài khoản học viên đang tạm khoá.",
        }
        raise _error(409, exc.status, messages[exc.status]) from None
    status = result.get("status")
    try:
        order = await _reload(order_id)
    except HTTPException as exc:
        # The confirm has committed: a failed re-read must not look like a refusal.
        logger.warning("[enroll] %s, order reload failed: http %s", status, exc.status_code)
        order = None
    if status == "confirmed":
        logger.info("[enroll] confirmed credits=%s reopened=%s", result.get("credits_granted"),
                    bool(result.get("reopened")))
    return {
        "status": status,
        "order": order,
        "entitlement": {
            "id": result.get("entitlement_id"),
            "starts_at": eo.iso(result.get("starts_at")),
            "expires_at": eo.iso(result.get("expires_at")),
            "credits_expire_at": eo.iso(result.get("credits_expire_at")),
            "renews_entitlement_id": result.get("renews_entitlement_id"),
        },
        "credits_granted": int(result.get("credits_granted") or 0),
        "reopened": bool(result.get("reopened")),
    }


@router.post("/enrollment-orders/{order_id}/request-info", responses=staff_guard.STEP_UP_RESPONSES)
async def request_info(body: RequestInfo, order_id: str = Path(pattern=_UUID),
                       authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    now = datetime.now(timezone.utc)
    supplement_by = body.supplement_by or now + timedelta(hours=eo.enrollment_config().supplement_hours)
    if supplement_by.tzinfo is None:
        raise _error(422, "invalid_supplement_by", "Hạn bổ sung cần có múi giờ.")
    if supplement_by <= now:
        raise _error(422, "invalid_supplement_by", "Hạn bổ sung phải ở sau thời điểm hiện tại.")
    if body.info_kind == "underpaid" and body.received_vnd is None:
        raise _error(422, "received_required", "Cần nhập số tiền đã nhận khi đánh dấu thiếu tiền.")
    try:
        result = await eo.arpc("fn_enrollment_order_admin_action", {
            "p_admin_id": str(admin["id"]), "p_order_id": order_id, "p_action": "request_info",
            "p_reason": body.info_kind, "p_message": body.message.strip(),
            "p_supplement_by": supplement_by.isoformat(), "p_received_vnd": body.received_vnd,
        })
    except eo.InvalidArgument:
        raise _error(422, "invalid_argument",
                     "Thông tin chưa hợp lệ (số tiền đã nhận phải nhỏ hơn học phí khi thiếu tiền).") from None
    except eo.OrdersUnavailable:
        raise _unavailable() from None
    status = result.get("status")
    if status == "not_found":
        raise _not_found()
    if status == "invalid_transition":
        raise _error(409, "invalid_transition", "Đơn ở trạng thái này không đánh dấu cần bổ sung được.")
    if status != "ok":
        raise _unavailable()
    logger.info("[enroll] needs_info kind=%s", body.info_kind)
    return {"order": await _reload(order_id)}


@router.post("/enrollment-orders/{order_id}/cancel", responses=staff_guard.STEP_UP_RESPONSES)
async def cancel(body: AdminCancel, order_id: str = Path(pattern=_UUID),
                 authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    try:
        order = await asyncio.to_thread(fetch_order, order_id)
    except Exception:
        raise _unavailable() from None
    if order is None:
        raise _not_found()
    if eo.normalize_order_code(body.confirm_order_code) != order.get("order_code"):
        raise _error(422, "order_code_mismatch", "Mã đơn gõ lại không khớp.")
    try:
        result = await eo.arpc("fn_enrollment_order_admin_action", {
            "p_admin_id": str(admin["id"]), "p_order_id": order_id, "p_action": "cancel",
            "p_reason": None, "p_message": body.message.strip(),
        })
    except eo.InvalidArgument:
        raise _error(422, "invalid_argument", "Lý do huỷ cần từ 3 đến 500 ký tự.") from None
    except eo.OrdersUnavailable:
        raise _unavailable() from None
    status = result.get("status")
    if status == "not_found":
        raise _not_found()
    if status == "invalid_transition":
        raise _error(409, "invalid_transition", "Đơn ở trạng thái này không huỷ được.")
    if status != "ok":
        raise _unavailable()
    logger.info("[enroll] cancelled by=admin")
    return {"order": await _reload(order_id)}


# ═════════════════════════════════════════════════════════════════════════════
# G04-T05 (plan 5.9): products, a learner's access and credits, entitlements,
# credit adjustments. Every write is one 384 RPC (or one row write for the
# product) and each handler awaits ``require_admin`` first. Four routes with
# a credit amount take a conditional step-up (Q13, plan 5.3): the condition
# comes from the normalized body only, before any database call.
# ═════════════════════════════════════════════════════════════════════════════

CREDIT_STEP_UP_THRESHOLD = credits.CREDIT_STEP_UP_THRESHOLD  # Q13: one constant (services.credits)

_ADMIN_UNAVAILABLE = "Chưa xử lý được yêu cầu. Vui lòng thử lại."
_PRODUCT_COLUMNS = (
    "id, course_id, slug, kind, title, short_title, summary, status, is_public, tuition_vnd, access_days, "
    "ai_credits, credit_valid_days, features, review_mode, display_order, expected_open_on, presentation, "
    "archived_at, archived_by, created_by, created_at, updated_at"
)
_ENTITLEMENT_VIEW_COLUMNS = (
    "id, user_id, product_id, course_id, source, status, starts_at, expires_at, credits_expire_at, "
    "credits_closed_at, review_mode, granted_by, reason, revoked_at, revoked_by, revoke_reason, created_at"
)
_OPEN_ORDER_STATUSES = ("awaiting_transfer", "transfer_reported", "needs_info")

# CHECK constraint → message (plan 5.9: Vietnamese, never a column name or SQL).
_CHECK_MESSAGES = {
    "course_products_slug_check": "Đường dẫn chỉ gồm chữ thường không dấu, số và dấu gạch ngang, tối đa 80 ký tự.",
    "course_products_public_online": "Chỉ khoá học online mới được hiển thị công khai.",
    "course_products_open_online_tuition": "Khoá học online đang mở đăng ký phải có học phí.",
    "course_products_open_online_access_days": "Khoá học online đang mở đăng ký phải có thời hạn học.",
    "course_products_archived_hidden": "Sản phẩm đã lưu trữ chỉ ở trạng thái nháp hoặc đã đóng, và không công khai.",
}
_CHECK_FALLBACK = "Thông tin sản phẩm chưa hợp lệ. Vui lòng kiểm tra lại."
_CONSTRAINT_RE = re.compile(r'constraint "([a-z0-9_]+)"')

# C2-SA-2335: free-text reasons land in append-only rows, so no contact data.
_EMAIL_RE = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
_PHONE_RE = re.compile(r"(?<!\d)(?:\+?84|0)(?:[\s.\-]?\d){8,10}(?!\d)")


def _admin_unavailable() -> HTTPException:
    return _error(503, "admin_unavailable", _ADMIN_UNAVAILABLE)


def _refuse_contact(text: Optional[str]) -> None:
    if text and (_EMAIL_RE.search(text) or _PHONE_RE.search(text)):
        raise _error(422, "note_contains_contact",
                     "Lý do không được chứa email hay số điện thoại. Chỉ ghi lý do nghiệp vụ.")


class _DbRefused(Exception):
    """A write broke a database rule; ``http`` is the answer for the admin."""

    def __init__(self, http: HTTPException):
        super().__init__(http.detail)
        self.http = http


def _db_refusal(exc: BaseException) -> Optional[HTTPException]:
    code = str(getattr(exc, "code", "") or "")
    text = " ".join(str(getattr(exc, attr, "") or "") for attr in ("message", "details", "hint"))
    if code == "23514":
        match = _CONSTRAINT_RE.search(text)
        return _error(422, "check_violation", _CHECK_MESSAGES.get(match.group(1) if match else "", _CHECK_FALLBACK))
    if code == "23505" and "slug" in text:
        return _error(409, "slug_taken", "Đường dẫn này đã có sản phẩm khác dùng.")
    if code == "23503":
        return _error(404, "course_not_found", "Không tìm thấy khoá học hoặc học viên.")
    if code == "P0001" and "course_product_kind_locked" in text:
        return _error(409, "product_locked",
                      "Sản phẩm đã có mã, quyền học hoặc đơn: không đổi được loại hay khoá học.")
    if code == "22023":
        return _error(422, "invalid_argument", "Thông tin chưa hợp lệ.")
    return None


def _execute(query):
    try:
        return query.execute()
    except Exception as exc:  # noqa: BLE001
        refusal = _db_refusal(exc)
        if refusal is not None:
            raise _DbRefused(refusal) from exc
        raise


def _admin_rpc(name: str, params: dict) -> dict:
    data = _execute(supabase_admin.rpc(name, params)).data
    result = data[0] if isinstance(data, list) and len(data) == 1 else data
    if not isinstance(result, dict):
        raise RuntimeError(f"unexpected {name} shape")
    return result


async def _run(fn, *args):
    """``fn`` in a thread: a database rule → its 4xx, anything else → 503."""
    try:
        return await asyncio.to_thread(fn, *args)
    except _DbRefused as refused:
        raise refused.http from None
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin-commerce] %s failed: %s", getattr(fn, "__name__", "call"), type(exc).__name__)
        raise _admin_unavailable() from None


# ── Products ────────────────────────────────────────────────────────────────

_SLUG = r"^[a-z0-9]+(-[a-z0-9]+)*$"
ProductKind = Literal["online", "class", "repractice"]
ProductStatus = Literal["draft", "coming_soon", "open", "closed"]
Feature = Literal["speaking", "writing", "reading", "listening", "grammar", "vocabulary"]
ReviewMode = Literal["ai_instant", "teacher_review"]


class _Author(BaseModel):
    model_config = {"extra": "forbid"}
    name: str = Field(min_length=1, max_length=120)
    bio_line: Optional[str] = Field(default=None, max_length=300)
    photo_url: Optional[str] = Field(default=None, max_length=500)


class _Faq(BaseModel):
    model_config = {"extra": "forbid"}
    q: str = Field(min_length=1, max_length=300)
    a: str = Field(min_length=1, max_length=2000)


class Presentation(BaseModel):
    """``course_products.presentation`` (plan 5.2): only these keys."""
    model_config = {"extra": "forbid"}
    level_from: Optional[str] = Field(default=None, max_length=40)
    level_to: Optional[str] = Field(default=None, max_length=40)
    author: Optional[_Author] = None
    faq: Optional[list[_Faq]] = Field(default=None, max_length=30)


class ProductCreate(BaseModel):
    model_config = {"extra": "forbid"}
    course_id: str = Field(pattern=_UUID)
    slug: str = Field(min_length=1, max_length=80, pattern=_SLUG)
    kind: ProductKind
    title: str = Field(min_length=1, max_length=120)
    short_title: Optional[str] = Field(default=None, min_length=1, max_length=60)
    summary: Optional[str] = Field(default=None, max_length=1000)
    status: ProductStatus = "draft"
    is_public: bool = False
    tuition_vnd: Optional[int] = Field(default=None, gt=0, le=2_000_000_000)
    access_days: Optional[int] = Field(default=None, ge=1, le=3650)
    ai_credits: int = Field(default=0, ge=0, le=100_000)
    credit_valid_days: Optional[int] = Field(default=None, ge=1, le=3650)
    features: list[Feature] = Field(default_factory=list, max_length=6)
    review_mode: ReviewMode = "ai_instant"
    display_order: int = Field(default=0, ge=-100_000, le=100_000)
    expected_open_on: Optional[date] = None
    presentation: Presentation = Field(default_factory=Presentation)


class ProductPatch(BaseModel):
    """Every column of 5.2 except id, times and archive (archive has its own
    route). Only the fields sent are written."""
    model_config = {"extra": "forbid"}
    course_id: Optional[str] = Field(default=None, pattern=_UUID)
    slug: Optional[str] = Field(default=None, min_length=1, max_length=80, pattern=_SLUG)
    kind: Optional[ProductKind] = None
    title: Optional[str] = Field(default=None, min_length=1, max_length=120)
    short_title: Optional[str] = Field(default=None, min_length=1, max_length=60)
    summary: Optional[str] = Field(default=None, max_length=1000)
    status: Optional[ProductStatus] = None
    is_public: Optional[bool] = None
    tuition_vnd: Optional[int] = Field(default=None, gt=0, le=2_000_000_000)
    access_days: Optional[int] = Field(default=None, ge=1, le=3650)
    ai_credits: Optional[int] = Field(default=None, ge=0, le=100_000)
    credit_valid_days: Optional[int] = Field(default=None, ge=1, le=3650)
    features: Optional[list[Feature]] = Field(default=None, max_length=6)
    review_mode: Optional[ReviewMode] = None
    display_order: Optional[int] = Field(default=None, ge=-100_000, le=100_000)
    expected_open_on: Optional[date] = None
    presentation: Optional[Presentation] = None


# Columns that are NOT NULL in 5.2: an explicit null is refused, not written.
_NOT_NULL = frozenset({"course_id", "slug", "kind", "title", "status", "is_public", "ai_credits", "features",
                       "review_mode", "display_order", "presentation"})


class ArchiveProduct(BaseModel):
    confirm_title: str = Field(min_length=1, max_length=120)


def _product_row(values: dict) -> dict:
    row = {}
    for key, value in values.items():
        if key == "presentation" and value is not None:
            value = {k: v for k, v in value.items() if v is not None}
        elif key == "features" and value is not None:
            value = sorted(set(value))
        elif key == "expected_open_on" and value is not None:
            value = value.isoformat()
        elif isinstance(value, str) and key not in ("slug", "course_id"):
            value = value.strip()
        row[key] = value
    return row


def _product_counts(product_ids: list[str]) -> dict[str, tuple[int, int]]:
    """``(open_orders, active_learners)`` per product. An active learner holds
    an active entitlement that has not ended (same rule as the archive RPC)."""
    if not product_ids:
        return {}
    now = datetime.now(timezone.utc)
    orders = _paged(lambda: supabase_admin.table("enrollment_orders").select("id, product_id")
                    .in_("product_id", product_ids).in_("status", list(_OPEN_ORDER_STATUSES)).order("id"))
    rows = _paged(lambda: supabase_admin.table("entitlements").select("id, product_id, user_id, expires_at")
                  .in_("product_id", product_ids).eq("status", "active").order("id"))
    open_orders: dict[str, int] = {}
    for o in orders:
        open_orders[str(o["product_id"])] = open_orders.get(str(o["product_id"]), 0) + 1
    learners: dict[str, set] = {}
    for r in rows:
        expires = ent.parse_ts(r.get("expires_at"))
        if r.get("expires_at") and (expires is None or expires <= now):
            continue
        learners.setdefault(str(r["product_id"]), set()).add(str(r.get("user_id")))
    return {pid: (open_orders.get(pid, 0), len(learners.get(pid, ()))) for pid in product_ids}


def _product_views(rows: list[dict]) -> list[dict]:
    counts = _product_counts([str(r["id"]) for r in rows])
    out = []
    for r in rows:
        open_orders, active = counts.get(str(r["id"]), (0, 0))
        out.append({**r, "open_orders": open_orders, "active_learners": active})
    return out


def list_products(include_archived: bool) -> list[dict]:
    def build():
        query = supabase_admin.table("course_products").select(_PRODUCT_COLUMNS)
        if not include_archived:
            query = query.is_("archived_at", "null")
        return query.order("display_order").order("id")
    return _product_views(_paged(build))


def fetch_product(product_id: str) -> Optional[dict]:
    rows = supabase_admin.table("course_products").select(_PRODUCT_COLUMNS).eq("id", product_id).execute().data
    return rows[0] if rows else None


def _product_or_404(product_id: str) -> dict:
    product = fetch_product(product_id)
    if product is None:
        raise _error(404, "product_not_found", "Không tìm thấy sản phẩm.")
    return product


_COURSE_HAS_NO_LESSONS_MSG = (
    "Khoá chưa có bài nào được xuất bản nên chưa mở đăng ký được. "
    "Xuất bản ít nhất một bài ở mục Chương trình rồi mở lại."
)


def _guard_published_lessons_for_open(course_id: str) -> None:
    """Mục 1448 (FR-048 / D-1936): require at least one published lesson before
    an online product becomes ``open`` (or switches ``course_id`` while open).

    Check-then-write, NOT atomic: if another admin unpublishes the last lesson
    concurrently, the write may slip through; ``GET /admin/courses/{id}/sell-check``
    reports it afterwards. Read errors raise 503 with zero writes.
    """
    try:
        rows = (
            supabase_admin.table("course_lessons")
            .select("id")
            .eq("course_id", course_id)
            .eq("is_published", True)
            .limit(1)
            .execute().data
        ) or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin-commerce] published lesson check failed: %s", exc.__class__.__name__)
        raise _admin_unavailable() from exc
    if rows:
        return
    try:
        course = (
            supabase_admin.table("courses")
            .select("id")
            .eq("id", course_id)
            .limit(1)
            .execute().data
        ) or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin-commerce] course existence check failed: %s", exc.__class__.__name__)
        raise _admin_unavailable() from exc
    if not course:
        raise _error(404, "course_not_found", "Không tìm thấy khoá học.")
    raise _error(409, "course_has_no_lessons", _COURSE_HAS_NO_LESSONS_MSG)


def create_product(row: dict) -> dict:
    if row.get("kind") == "online" and row.get("status") == "open":
        _guard_published_lessons_for_open(str(row["course_id"]))
    data = _execute(supabase_admin.table("course_products").insert(row)).data or []
    if not data:
        raise RuntimeError("insert returned nothing")
    return _product_views([_product_or_404(str(data[0]["id"]))])[0]


def _product_archived() -> HTTPException:
    return _error(409, "product_archived", "Sản phẩm đã lưu trữ, không sửa được.")


def _feature_in_use(learners: int, open_orders: int, unused_codes: int = 0) -> HTTPException:
    if unused_codes > 0:
        return _error(
            409, "feature_in_use",
            f"Khoá đang có {learners} học viên, {open_orders} đơn đang mở và {unused_codes} mã kích hoạt chưa dùng: "
            "chưa bỏ được kỹ năng, vì người đã mua, đã đặt hoặc đang cầm mã sẽ mất kỹ năng đó. Thêm kỹ năng thì được.",
        )
    return _error(409, "feature_in_use",
                  f"Khoá đang có {learners} học viên và {open_orders} đơn đang mở: chưa bỏ được kỹ năng, "
                  "vì người đã mua hoặc đã đặt sẽ mất kỹ năng đó. Thêm kỹ năng thì được.")


def _count_unused_access_codes(db_id: str) -> int:
    """Count issued ``access_codes`` for ``db_id`` that are still unused, not
    revoked/inactive, and not expired (1283). Errors raise 503."""
    try:
        rows = _paged(
            lambda: supabase_admin.table("access_codes")
            .select("id, is_used, is_revoked, is_active, expires_at")
            .eq("product_id", db_id).order("id")
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin-commerce] unused code check failed: %s", exc.__class__.__name__)
        raise _admin_unavailable() from exc
    now = datetime.now(timezone.utc)
    count = 0
    for code_row in rows:
        if code_row.get("is_used"):
            continue
        if code_row.get("is_revoked"):
            continue
        if code_row.get("is_active") is False:
            continue
        raw_exp = code_row.get("expires_at")
        if raw_exp is not None:
            exp = ent.parse_ts(raw_exp)
            if exp is not None and exp <= now:
                continue
        count += 1
    return count


def _guard_feature_removal(product_id: str, row: dict) -> None:
    """Item 355 (D-375) + 1283 (D-1680): a learner's access reads ``features``
    of the product live (``entitlements.has_feature_entitlement``, the credit
    RPC's ``v_skill = ANY (p.features)``) and a pending order or unused
    activation code gets them when confirmed/redeemed, so a skill cannot be
    taken off while the product has an active learner (started or not), an open
    order, or an unused, unrevoked, unexpired access code. Check-then-write,
    not atomic."""
    if "features" not in row:
        return
    current = _product_or_404(product_id)
    if current.get("archived_at"):
        raise _product_archived()
    removed = set(current.get("features") or ()) - set(row["features"] or ())
    if not removed:
        return
    # Count by the id the database returned, as the list does
    # (``_product_views``): the path's id may be spelled differently (case)
    # from the keys ``_product_counts`` builds from rows, and a missed key
    # would read as zero and let a sold skill go.
    db_id = str(current["id"])
    view = _product_views([current])[0]
    unused_codes = _count_unused_access_codes(db_id)
    if view["open_orders"] or view["active_learners"] or unused_codes:
        raise _feature_in_use(view["active_learners"], view["open_orders"], unused_codes)


_SLUG_LOCKED_MSG = (
    "Khoá đã có đơn, mã, người học hoặc thư đã gửi nên không đổi được đường dẫn. "
    "Link trong thư đã gửi sẽ hỏng."
)


def _guard_slug_change(product_id: str, row: dict) -> None:
    """Mục 1276 PR 1 (D-1672): refuse changing ``slug`` once any order (even
    cancelled/expired), entitlement, issued access code, or sent open-alert
    email exists for the product — existing emails carry links keyed by slug."""
    if "slug" not in row:
        return
    current = _product_or_404(product_id)
    if current.get("archived_at"):
        raise _product_archived()
    if row["slug"] == current.get("slug"):
        return
    # Query by the id returned by the database (never the raw path string) so
    # an uppercase UUID in the URL cannot miss rows.
    db_id = str(current["id"])
    checks = (
        ("enrollment_orders", lambda: supabase_admin.table("enrollment_orders")
            .select("id").eq("product_id", db_id).limit(1).execute()),
        ("entitlements", lambda: supabase_admin.table("entitlements")
            .select("id").eq("product_id", db_id).limit(1).execute()),
        ("access_codes", lambda: supabase_admin.table("access_codes")
            .select("id").eq("product_id", db_id).limit(1).execute()),
        ("course_open_alerts", lambda: supabase_admin.table("course_open_alerts")
            .select("id").eq("product_id", db_id).not_.is_("notified_at", "null").limit(1).execute()),
    )
    for table, read in checks:
        try:
            res = read()
        except Exception as exc:  # noqa: BLE001
            # Migration 394 is a separate, optional group: no table, no alert ever sent.
            if table == "course_open_alerts" and _is_missing_table(exc):
                continue
            logger.warning("[admin-commerce] slug lock check failed: %s", exc.__class__.__name__)
            raise _admin_unavailable() from exc
        if res.data:
            raise _error(409, "product_locked", _SLUG_LOCKED_MSG)


def _guard_open_online_lessons(product_id: str, row: dict) -> None:
    """Mục 1448 (FR-048 / D-1936): block transitioning to ``online`` + ``open``
    (or changing ``course_id`` while ``online`` + ``open``) when the target
    course has zero published lessons. ``class`` and ``repractice`` are not
    blocked. Check-then-write, NOT atomic (see ``_guard_published_lessons_for_open``).
    """
    if not any(k in row for k in ("kind", "status", "course_id")):
        return
    current = _product_or_404(product_id)
    if current.get("archived_at"):
        raise _product_archived()
    after_kind = row.get("kind", current.get("kind"))
    after_status = row.get("status", current.get("status"))
    was_open_online = current.get("kind") == "online" and current.get("status") == "open"
    current_course_id = str(current.get("course_id") or "")
    target_course_id = str(row["course_id"]) if "course_id" in row else current_course_id
    course_changed = "course_id" in row and target_course_id.lower() != current_course_id.lower()
    if after_kind == "online" and after_status == "open" and (not was_open_online or course_changed):
        _guard_published_lessons_for_open(target_course_id)


def update_product(product_id: str, row: dict) -> dict:
    _guard_slug_change(product_id, row)
    _guard_feature_removal(product_id, row)
    _guard_open_online_lessons(product_id, row)
    if not row:
        if _product_or_404(product_id).get("archived_at"):
            raise _product_archived()
    else:
        # "Not archived" is part of the write itself, so an archive that
        # commits after any earlier read can never be followed by an edit.
        written = _execute(supabase_admin.table("course_products").update(row)
                           .eq("id", product_id).is_("archived_at", "null")).data or []
        if not written:
            if _product_or_404(product_id).get("archived_at"):
                raise _product_archived()
            raise RuntimeError("product update wrote no row")
    # Orders keep their own snapshot (tuition, days, credits, title): editing
    # the product never touches an order already created.
    return _product_views([_product_or_404(product_id)])[0]


def archive_product(admin_id: str, product_id: str, confirm_title: str) -> dict:
    product = _product_or_404(product_id)
    if confirm_title.strip() != (product.get("title") or "").strip():
        raise _error(422, "title_mismatch", "Tên sản phẩm gõ lại không khớp.")
    result = _admin_rpc("fn_course_product_archive", {"p_admin_id": admin_id, "p_product_id": product_id})
    status = result.get("status")
    if status == "not_found":
        raise _error(404, "product_not_found", "Không tìm thấy sản phẩm.")
    if status == "has_active_learners":
        raise _error(409, "has_active_learners",
                     f"Còn {int(result.get('n') or 0)} học viên đang học khoá này: chưa lưu trữ được.")
    if status == "has_open_orders":
        raise _error(409, "has_open_orders",
                     f"Còn {int(result.get('n') or 0)} đơn đăng ký đang mở: xử lý xong rồi mới lưu trữ.")
    if status not in ("archived", "already_archived"):
        raise RuntimeError(f"archive answered {status}")
    return _product_views([_product_or_404(product_id)])[0]


@router.get("/course-products")
async def get_products(include_archived: bool = Query(False), authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    return {"items": await _run(list_products, include_archived)}


@router.post("/course-products", status_code=201)
async def post_product(body: ProductCreate, authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    row = {**_product_row(body.model_dump()), "created_by": str(admin["id"])}
    return {"product": await _run(create_product, row)}


@router.patch("/course-products/{product_id}")
async def patch_product(body: ProductPatch, product_id: str = Path(pattern=_UUID),
                        authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    values = body.model_dump(exclude_unset=True)
    nulls = sorted(k for k, v in values.items() if v is None and k in _NOT_NULL)
    if nulls:
        raise _error(422, "value_required", "Có trường bắt buộc đang để trống.")
    return {"product": await _run(update_product, product_id, _product_row(values))}


@router.post("/course-products/{product_id}/archive")
async def post_archive_product(body: ArchiveProduct, product_id: str = Path(pattern=_UUID),
                               authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    product = await _run(archive_product, str(admin["id"]), product_id, body.confirm_title)
    logger.info("[admin-commerce] product archived")
    return {"product": product}


# ── A learner's access and credits ─────────────────────────────────────────


def _user_or_404(user_id: str) -> None:
    rows = supabase_admin.table("users").select("id").eq("id", user_id).limit(1).execute().data
    if not rows:
        raise _error(404, "user_not_found", "Không tìm thấy học viên.")


def _entitlement_events(entitlement_ids: list[str]) -> list[dict]:
    if not entitlement_ids:
        return []
    rows = _paged(lambda: supabase_admin.table("entitlement_events")
                  .select("id, entitlement_id, action, actor_id, actor_kind, before, after, reason, created_at")
                  .in_("entitlement_id", entitlement_ids).order("id"))
    rows.sort(key=lambda r: int(r.get("id") or 0), reverse=True)
    return [{
        "entitlement_id": str(r.get("entitlement_id")), "action": r.get("action"),
        "actor_id": r.get("actor_id"), "actor_kind": r.get("actor_kind"), "before": r.get("before"),
        "after": r.get("after"), "reason": r.get("reason"), "at": eo.iso(r.get("created_at")),
    } for r in rows]


def user_access(user_id: str) -> dict:
    from routers import me_access  # the learner's own view, reused as-is
    _user_or_404(user_id)
    items, balance, courses, orders, window = me_access._my_courses_reads(user_id)
    view = me_access.build_my_courses(items, balance, courses, orders, datetime.now(timezone.utc), window)
    for out, item in zip(view["items"], items):
        out["entitlement_id"] = item.entitlement_id
    view["events"] = _entitlement_events(sorted({i.entitlement_id for i in items if i.entitlement_id}))
    return view


def user_credits(user_id: str, limit: int, cursor: Optional[int]) -> dict:
    from routers import me_access
    _user_or_404(user_id)
    ledger = _paged(lambda: supabase_admin.table("credit_ledger")
                    .select("id, entitlement_id, delta, reason, feature, note, actor_id, created_at")
                    .eq("user_id", user_id).order("id"))
    sources = me_access.fetch_entitlement_sources(r.get("entitlement_id") for r in ledger)
    courses = me_access.fetch_courses(s.get("course_id") for s in sources.values())
    total = int(me_access.fetch_credit_balance(user_id).get("total") or 0)
    history = me_access.build_credit_history(ledger, sources, courses, total, limit, cursor)
    # build_credit_history pages newest first; walk the same order to attach
    # the admin-only fields (the entitlement, the actor, the full note).
    newest = list(reversed(ledger))
    if cursor is not None:
        newest = [r for r in newest if int(r["id"]) < cursor]
    actors = _users(r.get("actor_id") for r in newest[:limit])
    for item, row in zip(history["items"], newest[:limit]):
        item["entitlement_id"] = row.get("entitlement_id")
        actor = actors.get(str(row.get("actor_id"))) if row.get("actor_id") else None
        item["actor"] = actor
        item["note"] = row.get("note")
    return history


@router.get("/users/{user_id}/access", response_model=AdminUserAccessResponse)
async def get_user_access(user_id: str = Path(pattern=_UUID), authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    return await _run(user_access, user_id)


@router.get("/users/{user_id}/credits", response_model=AdminUserCreditsResponse)
async def get_user_credits(user_id: str = Path(pattern=_UUID), limit: int = Query(20, ge=1, le=100),
                           cursor: Optional[str] = Query(None, max_length=20),
                           authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    if cursor is not None and not cursor.isdigit():
        raise _error(422, "invalid_cursor", "Trang không hợp lệ.")
    return await _run(user_credits, user_id, limit, int(cursor) if cursor is not None else None)


# ── Entitlements ────────────────────────────────────────────────────────────


class GrantEntitlement(BaseModel):
    model_config = {"extra": "forbid"}
    user_id: str = Field(pattern=_UUID)
    product_id: str = Field(pattern=_UUID)
    days: Optional[int] = Field(default=None, ge=1, le=3650)
    credits: Optional[int] = Field(default=None, ge=0, le=100_000)
    review_mode: Optional[ReviewMode] = None
    reason: str = Field(min_length=3, max_length=500)
    request_key: UUID


class RevokeEntitlement(BaseModel):
    model_config = {"extra": "forbid"}
    reason: str = Field(min_length=3, max_length=500)


class ExtendEntitlement(BaseModel):
    model_config = {"extra": "forbid"}
    days: int = Field(ge=1, le=3650)
    reason: str = Field(min_length=3, max_length=500)


class AdjustCredits(BaseModel):
    model_config = {"extra": "forbid"}
    entitlement_id: str = Field(pattern=_UUID)
    delta: int = Field(ge=-100_000, le=100_000)
    reason: str = Field(min_length=10, max_length=500)
    request_key: UUID

    @field_validator("delta")
    @classmethod
    def _not_zero(cls, value: int) -> int:
        if value == 0:
            raise ValueError("delta must not be 0")
        return value


def fetch_entitlement(entitlement_id: str) -> Optional[dict]:
    rows = (supabase_admin.table("entitlements").select(_ENTITLEMENT_VIEW_COLUMNS)
            .eq("id", entitlement_id).execute().data)
    return rows[0] if rows else None


def _entitlement_or_404(entitlement_id: str) -> dict:
    row = fetch_entitlement(entitlement_id)
    if row is None:
        raise _error(404, "entitlement_not_found", "Không tìm thấy quyền học.")
    return row


def _request_key_conflict() -> HTTPException:
    return _error(409, "request_key_conflict",
                  "Mã yêu cầu này đã dùng cho một thao tác khác. Tải lại trang rồi làm lại.")


def grant_entitlement(admin_id: str, body: GrantEntitlement) -> dict:
    # An unknown user fails the entitlements FK (23503) → 404.
    result = _admin_rpc("fn_entitlement_admin_grant", {
        "p_admin_id": admin_id, "p_user_id": body.user_id, "p_product_id": body.product_id,
        "p_days": body.days, "p_credits": body.credits, "p_review_mode": body.review_mode,
        "p_reason": body.reason.strip(), "p_request_key": str(body.request_key),
    })
    status = result.get("status")
    if status == "product_invalid":
        raise _error(404, "product_not_found", "Không tìm thấy sản phẩm, hoặc sản phẩm đã lưu trữ.")
    if status not in ("granted", "replay"):
        raise RuntimeError(f"grant answered {status}")
    entitlement = _entitlement_or_404(str(result["entitlement_id"]))
    if status == "replay" and not _same_grant(entitlement, admin_id, body):
        # The RPC replays on (request_key, user) alone: a key reused for
        # another product, admin, length, credit amount or review mode must not
        # look like this grant.
        raise _request_key_conflict()
    return {"status": status, "entitlement": entitlement}


def _same_grant(entitlement: dict, admin_id: str, body: GrantEntitlement) -> bool:
    if (str(entitlement.get("product_id")).lower() != body.product_id.lower()
            or str(entitlement.get("granted_by")) != admin_id
            or entitlement.get("review_mode") != body.review_mode):
        return False
    # The grant event holds what the RPC resolved (a field left empty takes
    # the product's default), so compare against the same resolution.
    events = _execute(supabase_admin.table("entitlement_events").select("after")
                      .eq("entitlement_id", str(entitlement["id"])).eq("action", "grant")
                      .order("id").limit(1)).data or []
    if not events:
        return False
    after = events[0].get("after") or {}
    product = fetch_product(str(entitlement["product_id"])) or {}
    days = body.days if body.days is not None else product.get("access_days")
    credits = body.credits if body.credits is not None else product.get("ai_credits")
    return after.get("access_days") == days and after.get("credits") == credits


def revoke_entitlement(admin_id: str, entitlement_id: str, reason: str) -> dict:
    result = _admin_rpc("fn_entitlement_admin_revoke", {
        "p_admin_id": admin_id, "p_entitlement_id": entitlement_id, "p_reason": reason.strip()})
    status = result.get("status")
    if status == "not_found":
        raise _error(404, "entitlement_not_found", "Không tìm thấy quyền học.")
    if status not in ("revoked", "already_revoked"):
        raise RuntimeError(f"revoke answered {status}")
    return {"status": status, "entitlement": _entitlement_or_404(entitlement_id)}


_EXTEND_REFUSALS = {
    "revoked": "Quyền học đã bị thu hồi, không gia hạn được.",
    "no_expiry": "Quyền học này không có hạn, không cần gia hạn.",
    "credits_closed": "Lượt của quyền học này đã đóng sổ: hãy cấp một quyền học mới.",
}


def extend_entitlement(admin_id: str, entitlement_id: str, days: int, reason: str) -> dict:
    result = _admin_rpc("fn_entitlement_admin_extend", {
        "p_admin_id": admin_id, "p_entitlement_id": entitlement_id, "p_days": days, "p_reason": reason.strip()})
    status = result.get("status")
    if status == "not_found":
        raise _error(404, "entitlement_not_found", "Không tìm thấy quyền học.")
    if status in _EXTEND_REFUSALS:
        raise _error(409, f"entitlement_{status}", _EXTEND_REFUSALS[status])
    if status != "extended":
        raise RuntimeError(f"extend answered {status}")
    return {"status": status, "entitlement": _entitlement_or_404(entitlement_id)}


def _entitlement_balance(entitlement: dict) -> Optional[int]:
    from routers import me_access
    for item in me_access.fetch_credit_balance(str(entitlement["user_id"])).get("items") or []:
        if str(item.get("entitlement_id")) == str(entitlement["id"]):
            return int(item.get("balance") or 0)
    return None


def adjust_credits(admin_id: str, body: AdjustCredits) -> dict:
    result = _admin_rpc("fn_credit_admin_adjust", {
        "p_admin_id": admin_id, "p_entitlement_id": body.entitlement_id, "p_delta": body.delta,
        "p_reason": body.reason.strip(), "p_request_key": str(body.request_key),
    })
    status = result.get("status")
    if status == "not_found":
        raise _error(404, "entitlement_not_found", "Không tìm thấy quyền học.")
    if status == "would_go_negative":
        raise HTTPException(409, detail={
            "error_code": "would_go_negative", "balance": int(result.get("balance") or 0),
            "message": "Không trừ được: số lượt còn lại ít hơn số muốn trừ."})
    if status == "not_usable":
        raise _error(409, "not_usable", "Quyền học đã hết hạn, bị thu hồi hoặc đã đóng sổ lượt.")
    if status == "adjusted":
        return {"status": status, "balance": int(result.get("balance_after") or 0)}
    if status == "replay":
        # The RPC replays on the key alone (any entitlement, any delta): only a
        # true repeat of this adjustment may answer "replay".
        prior = _execute(supabase_admin.table("credit_ledger").select("id, entitlement_id, delta, actor_id")
                         .eq("id", result.get("ledger_id"))).data or []
        if not prior or str(prior[0].get("entitlement_id")).lower() != body.entitlement_id.lower() \
                or int(prior[0].get("delta") or 0) != body.delta \
                or str(prior[0].get("actor_id")) != admin_id:
            raise _request_key_conflict()
        entitlement = _entitlement_or_404(body.entitlement_id)
        return {"status": status, "balance": _entitlement_balance(entitlement)}
    raise RuntimeError(f"adjust answered {status}")


@router.post("/entitlements", responses=staff_guard.STEP_UP_RESPONSES)
async def post_entitlement(body: GrantEntitlement, authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    step_up_credits = CREDIT_STEP_UP_THRESHOLD + 1 if body.credits is None else body.credits
    if step_up_credits > CREDIT_STEP_UP_THRESHOLD:
        staff_guard.require_recent_mfa(admin, authorization)
    _refuse_contact(body.reason)
    result = await _run(grant_entitlement, str(admin["id"]), body)
    logger.info("[admin-commerce] entitlement %s", result["status"])
    return result


@router.post("/entitlements/{entitlement_id}/revoke")
async def post_revoke(body: RevokeEntitlement, entitlement_id: str = Path(pattern=_UUID),
                      authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    _refuse_contact(body.reason)
    return await _run(revoke_entitlement, str(admin["id"]), entitlement_id, body.reason)


@router.post("/entitlements/{entitlement_id}/extend")
async def post_extend(body: ExtendEntitlement, entitlement_id: str = Path(pattern=_UUID),
                      authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    _refuse_contact(body.reason)
    return await _run(extend_entitlement, str(admin["id"]), entitlement_id, body.days, body.reason)


@router.post("/credits/adjust", response_model=AdminCreditAdjustResponse, responses=staff_guard.STEP_UP_RESPONSES)
async def post_adjust(body: AdjustCredits, authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    step_up_credits = abs(body.delta)
    if step_up_credits > CREDIT_STEP_UP_THRESHOLD:
        staff_guard.require_recent_mfa(admin, authorization)
    _refuse_contact(body.reason)
    result = await _run(adjust_credits, str(admin["id"]), body)
    logger.info("[admin-commerce] credits %s", result["status"])
    return result


# ── Extra credits (plan 5.15, G04-T12) ───────────────────────────────────────


class GrantExtra(BaseModel):
    """With ``cohort_id``: the whole class, or the listed members of it. Without:
    exactly one learner and the ``entitlement_id`` to credit (profile page)."""

    cohort_id: Optional[str] = Field(default=None, pattern=_UUID)
    user_ids: Optional[list[str]] = Field(default=None, max_length=500)
    entitlement_id: Optional[str] = Field(default=None, pattern=_UUID)
    credits: int = Field(ge=1, le=100_000)
    reason: str = Field(min_length=3, max_length=500)
    request_key: UUID

    @field_validator("user_ids")
    @classmethod
    def _user_ids_are_uuids(cls, value):
        if value is not None:
            # An empty selection is not "the whole class": only leaving the
            # field out grants every learner of the cohort.
            if not value:
                raise ValueError("user_ids must not be empty; leave it out to grant the whole class")
            for item in value:
                if not re.fullmatch(_UUID, item or ""):
                    raise ValueError("user_ids must be UUIDs")
        return value

    @field_validator("reason")
    @classmethod
    def _reason_trimmed(cls, value: str) -> str:
        value = value.strip()
        if len(value) < 3:
            raise ValueError("reason needs 3..500 characters")
        return value

    @model_validator(mode="after")
    def _target(self):
        if self.cohort_id is None and (not self.user_ids or len(self.user_ids) != 1 or not self.entitlement_id):
            raise ValueError("without cohort_id, send exactly one user_id and its entitlement_id")
        if self.cohort_id is not None and self.entitlement_id is not None:
            raise ValueError("entitlement_id is only for one learner without cohort_id")
        return self

    @property
    def needs_step_up(self) -> bool:
        # Q13: a class grant always (its size is unknown before a DB read);
        # otherwise when the credits granted by this request exceed 50.
        return self.cohort_id is not None or \
            self.credits * len(self.user_ids or [1]) > credits.CREDIT_STEP_UP_THRESHOLD


@router.post("/credits/grant-extra", responses=staff_guard.STEP_UP_RESPONSES)
async def grant_extra(body: GrantExtra, authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    needs_step_up = body.needs_step_up
    if needs_step_up:
        staff_guard.require_recent_mfa(admin, authorization)
    try:
        result = await asyncio.to_thread(
            credits.grant_extra_for, admin_id=str(admin["id"]), credits=body.credits, reason=body.reason,
            request_key=str(body.request_key), cohort_id=body.cohort_id, user_ids=body.user_ids,
            entitlement_id=body.entitlement_id)
    except credits.GrantExtraRefused as exc:
        messages = {
            "cohort_not_found": "Không tìm thấy lớp.",
            "entitlement_not_found": "Không tìm thấy quyền học này của học viên.",
            "not_in_cohort": "Có học viên không thuộc lớp này.",
            "empty_selection": "Chưa chọn học viên nào. Chọn ít nhất một học viên, hoặc cấp cho cả lớp.",
            "request_key_conflict": "Mã yêu cầu này đã dùng với số lượt hoặc lý do khác. Tải lại trang rồi cấp lại.",
        }
        raise _error(exc.status_code, exc.error_code, messages[exc.error_code]) from None
    except Exception as exc:
        logger.warning("[credits] grant_extra failed: %s", type(exc).__name__)
        raise _error(503, "credits_unavailable", "Chưa cấp được lượt. Vui lòng thử lại.") from None
    return {"granted": result.granted, "skipped": result.skipped}


# ── Convert a legacy-code class to credit metering (plan 5.18, G04-T15) ──────

_CONVERT_MESSAGES = {
    "cohort_not_found": "Không tìm thấy lớp.",
    "cohort_archived": "Lớp đã lưu trữ, không chuyển được.",
    "cohort_has_no_course": "Lớp chưa gắn khoá học, chưa chuyển sang tính lượt được.",
    "no_class_product": "Khoá của lớp chưa có sản phẩm loại lớp. Tạo sản phẩm ở trang Khoá học trước.",
    "product_ambiguous": "Khoá của lớp có nhiều sản phẩm loại lớp: chọn một sản phẩm.",
    "product_invalid": "Sản phẩm này không phải sản phẩm lớp của khoá, hoặc đã lưu trữ.",
    "request_key_conflict": "Mã yêu cầu này đã dùng cho một lần chuyển lớp khác. Tải lại trang rồi làm lại.",
}


class ConvertClass(BaseModel):
    model_config = {"extra": "forbid"}
    cohort_id: str = Field(pattern=_UUID)
    credits_per_member: int = Field(ge=0, le=100_000)
    request_key: UUID
    product_id: Optional[str] = Field(default=None, pattern=_UUID)


async def _convert_call(fn, *args, **kwargs):
    try:
        return await asyncio.to_thread(fn, *args, **kwargs)
    except credits.ConvertClassRefused as exc:
        raise _error(exc.status_code, exc.error_code, _CONVERT_MESSAGES[exc.error_code]) from None
    except Exception as exc:  # noqa: BLE001
        logger.warning("[credits] convert_class %s failed: %s", getattr(fn, "__name__", "call"), type(exc).__name__)
        raise _error(503, "credits_unavailable", "Chưa xử lý được việc chuyển lớp. Vui lòng thử lại.") from None


@router.get("/credits/convert-class/pending")
async def convert_class_pending(authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    return {"items": await _convert_call(credits.list_classes_pending_conversion)}


@router.get("/credits/convert-class/preview")
async def convert_class_preview(cohort_id: str = Query(pattern=_UUID), authorization: Optional[str] = Header(None)):
    await require_admin(authorization)
    return await _convert_call(credits.convert_class_preview, cohort_id)


@router.post("/credits/convert-class", responses=staff_guard.STEP_UP_RESPONSES)
async def convert_class(body: ConvertClass, authorization: Optional[str] = Header(None)):
    admin = await require_admin(authorization)
    # Q13 amendment (Andy, 23/11 11:39Z): every conversion is a bulk grant, so
    # every call needs step-up, zero credits included.
    staff_guard.require_recent_mfa(admin, authorization)
    return await _convert_call(
        credits.convert_class, admin_id=str(admin["id"]), cohort_id=body.cohort_id,
        credits_per_member=body.credits_per_member, request_key=str(body.request_key), product_id=body.product_id)
