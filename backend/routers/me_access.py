"""COURSEACCESS-0055 plan 5.9 — the caller's courses and credit history.

``GET /api/me/courses`` lists every access the caller has (entitlements rows,
derived class memberships, the legacy access code) with credit balances from
``fn_credit_balance``. ``GET /api/me/credits`` is the ledger, newest first,
with the balance after each row and a Vietnamese label.

Both are exempt from the activation gate: a learner who enrolled online is
not active until an admin confirms the order, and still needs to see it.
"""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel

from config import settings
from database import supabase_admin
from routers.auth import get_supabase_user
from services import entitlements as ent
from services import retention_policy

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/me", tags=["me"])

_LEDGER_COLUMNS = "id, entitlement_id, delta, reason, feature, note, created_at"
_PAGE = 1000


def _error(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, detail={"error_code": code, "message": message})


def _iso(value) -> Optional[str]:
    parsed = ent.parse_ts(value) if not isinstance(value, datetime) else value
    if parsed is None:
        return None
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _unwrap(raw) -> dict:
    result = raw[0] if isinstance(raw, list) and len(raw) == 1 else raw
    if not isinstance(result, dict) or not isinstance(result.get("items"), list):
        raise ValueError("unexpected fn_credit_balance shape")
    return result


# ── Reads ─────────────────────────────────────────────────────────────────


def fetch_credit_balance(user_id: str) -> dict:
    return _unwrap(supabase_admin.rpc("fn_credit_balance", {"p_user_id": user_id}).execute().data)


def fetch_courses(course_ids) -> dict[str, dict]:
    ids = sorted({str(i) for i in course_ids if i})
    if not ids:
        return {}
    res = supabase_admin.table("courses").select("id, code, name").in_("id", ids).execute()
    return {str(r["id"]): r for r in (res.data or [])}


def fetch_ledger(user_id: str) -> list[dict]:
    """Every ledger row of the user, oldest first (``balance_after`` needs the
    running sum from the first row)."""
    rows: list[dict] = []
    start = 0
    while True:
        res = (
            supabase_admin.table("credit_ledger").select(_LEDGER_COLUMNS).eq("user_id", user_id)
            .order("id").range(start, start + _PAGE - 1).execute()
        )
        batch = list(res.data or [])
        rows.extend(batch)
        if len(batch) < _PAGE:
            return rows
        start += _PAGE


def fetch_entitlement_sources(entitlement_ids) -> dict[str, dict]:
    ids = sorted({str(i) for i in entitlement_ids if i})
    if not ids:
        return {}
    res = supabase_admin.table("entitlements").select("id, source, course_id").in_("id", ids).execute()
    return {str(r["id"]): r for r in (res.data or [])}


# ── /api/me/courses ───────────────────────────────────────────────────────


def _credits_block(balance_item: Optional[dict]) -> Optional[dict]:
    if balance_item is None:
        return None
    return {
        "balance": int(balance_item.get("balance") or 0),
        "usable_from": _iso(balance_item.get("usable_from")),
        "usable_until": _iso(balance_item.get("usable_until")),
        "carry_balance": int(balance_item.get("carry_balance") or 0),
        "carry_expires_at": _iso(balance_item.get("carry_expires_at")),
    }


def resolve_product_features(
    balance: dict,
    items: list[ent.AccessItem],
) -> dict[str, list[str]]:
    """Build ``product_id -> features`` from access items and fetch any missing IDs.

    Both ``AccessItem.features`` and ``fetch_product_features`` read the canonical
    ``course_products.features`` column. Errors propagate so callers never emit
    a false ``0`` per-skill balance (D-311 / CREDIT-BALANCE-BY-SKILL-1).
    """
    from services import credits as credits_svc

    resolved = {
        str(i.product_id): list(i.features)
        for i in items
        if i.is_entitlement and i.product_id
    }
    bal_items = balance.get("items") or []
    missing = sorted({
        str(b.get("product_id"))
        for b in bal_items
        if isinstance(b, dict) and b.get("product_id") and str(b.get("product_id")) not in resolved
    })
    if missing:
        resolved.update(credits_svc.fetch_product_features(missing))
    return resolved


def build_my_courses(items: list[ent.AccessItem], balance: dict, courses: dict[str, dict],
                     open_orders: dict[str, str], now: datetime,
                     content_window: tuple = (None, None),
                     features_by_product: Optional[dict[str, list[str]]] = None) -> dict:
    from services import credits as credits_svc

    by_entitlement = {str(b.get("entitlement_id")): b for b in balance.get("items") or []}
    out = []
    for item in items:
        product = item.product or {}
        course = courses.get(item.course_id or "") or {}
        order_code = open_orders.get(item.product_id or "")
        out.append({
            "course_code": course.get("code"),
            "product_slug": product.get("slug"),
            "title": product.get("title") or course.get("name"),
            "short_title": product.get("short_title"),
            "kind": item.kind,
            "source": item.source,
            "state": item.status,
            "starts_at": _iso(item.starts_at),
            "expires_at": _iso(item.expires_at),
            "days_left": ent.days_left(item.expires_at, now),
            "review_mode": item.review_mode,
            # ACCOUNT-LEGACY-CODE-LABEL-1: the skills the row opens, so /account can
            # name them on a legacy activation code. A new key only: the others stay.
            "features": list(item.features),
            "can_renew": (
                False
                if ent.has_later_entitlement(items, item)
                else ent.can_renew(product=product, state=item.status, expires_at=item.expires_at,
                                   has_open_order=bool(order_code),
                                   window_days=settings.ENROLL_RENEW_WINDOW_DAYS, now=now)
            )
            if item.is_entitlement else False,
            "renew_order_code": order_code if item.is_entitlement else None,
            "credits": _credits_block(by_entitlement.get(item.entitlement_id or "")),
        })
    visible_until, days_after = content_window
    by_kind = {"online": 0, "class": 0}
    bal_items = balance.get("items") or []
    for b in bal_items:
        usable_from = ent.parse_ts(b.get("usable_from"))
        if usable_from is not None and usable_from > now:
            continue
        key = "online" if b.get("product_kind") == "online" else "class"
        by_kind[key] += int(b.get("balance") or 0)
    credits_out: dict = {"total": int(balance.get("total") or 0), "by_kind": by_kind}
    if features_by_product is not None:
        credits_out["by_skill"] = credits_svc.skill_balances(bal_items, features_by_product, now)
    else:
        base_features = {
            str(i.product_id): list(i.features)
            for i in items
            if i.is_entitlement and i.product_id
        }
        needed_pids = {
            str(b.get("product_id"))
            for b in bal_items
            if isinstance(b, dict) and b.get("product_id")
        }
        # Never fabricate 0 for a product_id whose features were not supplied.
        if needed_pids <= base_features.keys():
            credits_out["by_skill"] = credits_svc.skill_balances(bal_items, base_features, now)
    return {
        "items": out,
        "credits": credits_out,
        # Plan 5.14 / FR-048, behind the retention_by_entitlement flag.
        "content_visible_until": visible_until,
        "content_days_after_expiry": days_after,
    }


def _my_courses_reads(user_id: str):
    items = ent.list_access(user_id)
    return (items, fetch_credit_balance(user_id), fetch_courses(i.course_id for i in items),
            ent.fetch_open_orders(user_id), retention_policy.window_view(items, datetime.now(timezone.utc), user_id))


def _my_courses_bundle(user_id: str):
    items, balance, courses, orders, window = _my_courses_reads(user_id)
    from services.expired_code_notice import expired_legacy_code_access_item
    expired_item = expired_legacy_code_access_item(user_id, items, datetime.now(timezone.utc))
    if expired_item is not None:
        items = [*items, expired_item]
    features = resolve_product_features(balance, items)
    return items, balance, courses, orders, window, features


@router.get("/courses")
async def my_courses(authorization: Optional[str] = Header(None)):
    user = await get_supabase_user(authorization)
    try:
        items, balance, courses, orders, window, features = await asyncio.to_thread(
            _my_courses_bundle, str(user["id"]),
        )
    except Exception as exc:
        logger.warning("[me] courses read failed user=%s: %s", user.get("id"), exc)
        raise _error(503, "access_unavailable", "Chưa tải được khoá học của bạn. Bạn thử lại sau ít phút nhé.")
    return build_my_courses(
        items, balance, courses, orders, datetime.now(timezone.utc), window,
        features_by_product=features,
    )


# ── /api/me/credits ───────────────────────────────────────────────────────

_GRANT_LABELS = {
    "enrollment_order": "Cộng khi mở khoá",
    "admin_grant": "Cộng khi mở khoá",
    "access_code": "Cộng kèm mã lớp",
    "class_conversion": "Cộng khi lớp chuyển sang tính lượt",
}
_LABELS = {
    "grant_extra": "Cấp thêm bởi admin",
    "carry_over": "Chuyển lượt chưa dùng từ kỳ trước khi đăng ký lại",
    "carry_expire": "Lượt chuyển hết hạn bảo lưu",
    "reserve": "Chấm bài",
    "release": "Hoàn lượt",
    "admin_adjust": "Điều chỉnh bởi admin",
    "expire": "Hết hạn cùng khoá",
}
_FEATURE_LABELS = {
    "reserve": {
        "speaking_grading": "Chấm bài Speaking",
        "writing_grading": "Chấm bài Writing",
        "short_writing_feedback": "Nhận xét đoạn viết",
    },
    "release": {
        "speaking_grading": "Hoàn lượt chấm bài Speaking",
        "writing_grading": "Hoàn lượt chấm bài Writing",
        "short_writing_feedback": "Hoàn lượt nhận xét đoạn viết",
    },
}
_PERCENT_RE = re.compile(r"(?<!\d)(\d{1,3})\s*%")
# Notes an admin wrote for the learner; other rows' notes are internal.
_LEARNER_NOTES = ("admin_adjust", "grant_extra")


def label_vi(row: dict, source: Optional[str]) -> str:
    reason = row.get("reason")
    if reason == "grant":
        return _GRANT_LABELS.get(source or "", "Cộng khi mở khoá")
    if reason in _FEATURE_LABELS:
        feature_label = _FEATURE_LABELS[reason].get(row.get("feature") or "")
        if feature_label:
            return feature_label
    label = _LABELS.get(reason, reason or "")
    if reason == "carry_over":
        match = _PERCENT_RE.search(row.get("note") or "")
        if match and int(match.group(1)) < 100:
            label += f" ({int(match.group(1))}%)"
    # admin_adjust / grant_extra carry the admin's words in `note`, not here
    # (CR nit on 37de4c62: the note was shown twice).
    return label


def build_credit_history(ledger: list[dict], sources: dict[str, dict], courses: dict[str, dict],
                         balance_total: int, limit: int, cursor: Optional[int]) -> dict:
    """``balance`` is the usable balance (``fn_credit_balance.total``); each
    ``balance_after`` is the raw running sum of the ledger. They differ while a
    lapsed entitlement or carry has no expire row yet, or a grant is not usable
    yet (a renewal that starts later): show ``balance`` as "còn dùng được"."""
    running = 0
    enriched = []
    for row in ledger:
        running += int(row.get("delta") or 0)
        enriched.append((row, running))
    enriched.reverse()  # newest first
    if cursor is not None:
        enriched = [(r, b) for r, b in enriched if int(r["id"]) < cursor]
    page = enriched[:limit]
    items = []
    for row, after in page:
        ent_row = sources.get(str(row.get("entitlement_id"))) or {}
        items.append({
            "at": _iso(row.get("created_at")),
            "delta": int(row.get("delta") or 0),
            "reason": row.get("reason"),
            "balance_after": after,
            "course_code": (courses.get(str(ent_row.get("course_id"))) or {}).get("code"),
            "feature": row.get("feature"),
            "label_vi": label_vi(row, ent_row.get("source")),
            "note": row.get("note") if row.get("reason") in _LEARNER_NOTES else None,
        })
    next_cursor = str(page[-1][0]["id"]) if len(enriched) > limit and page else None
    return {"balance": balance_total, "items": items, "next_cursor": next_cursor}


def _credit_reads(user_id: str):
    ledger = fetch_ledger(user_id)
    sources = fetch_entitlement_sources(r.get("entitlement_id") for r in ledger)
    courses = fetch_courses(s.get("course_id") for s in sources.values())
    return ledger, sources, courses, int(fetch_credit_balance(user_id).get("total") or 0)


@router.get("/credits")
async def my_credits(
    authorization: Optional[str] = Header(None),
    limit: int = Query(20, ge=1, le=100),
    cursor: Optional[str] = Query(None, max_length=20),
):
    user = await get_supabase_user(authorization)
    cursor_id = None
    if cursor is not None:
        if not cursor.isdigit():
            raise _error(422, "invalid_cursor", "Trang không hợp lệ.")
        cursor_id = int(cursor)
    try:
        ledger, sources, courses, total = await asyncio.to_thread(_credit_reads, str(user["id"]))
    except Exception as exc:
        logger.warning("[me] credits read failed user=%s: %s", user.get("id"), exc)
        raise _error(503, "access_unavailable", "Chưa tải được lịch sử lượt chấm. Bạn thử lại sau ít phút nhé.")
    return build_credit_history(ledger, sources, courses, total, limit, cursor_id)


# ── /api/me/credits/summary (TOPBAR-CREDITS-1 · mục 690 · D-812) ─────────

CreditsSummaryStatus = Literal["metered", "not_metered", "unknown", "none"]
_CLASS_KINDS = ("class", "repractice")


class CreditsSummaryOut(BaseModel):
    status: CreditsSummaryStatus
    remaining: Optional[int] = None


def build_credits_summary(
    bal_items,
    features_by_product: dict,
    *,
    speaking_metered: bool,
    writing_metered: bool,
    now: datetime,
) -> dict:
    """Compute the top-bar AI credits summary per mục 690 · D-812 Bản 1.1.

    A currently usable entitlement counts once when it opens speaking or writing
    AND either (that skill is metered for self-practice OR its product_kind is
    ``class`` / ``repractice``). When nothing qualifies, return ``none`` if at
    least one skill is still metered, otherwise ``not_metered``.
    """
    from services import credits as credits_svc

    eligible: list[dict] = []
    for item in bal_items or ():
        if not isinstance(item, dict):
            continue
        usable_from = ent.parse_ts(item.get("usable_from"))
        if usable_from is not None and usable_from > now:
            continue
        pid = str(item.get("product_id") or "")
        features = (features_by_product or {}).get(pid) or ()
        opens_speaking = "speaking" in features
        opens_writing = "writing" in features
        if not (opens_speaking or opens_writing):
            continue
        is_class_pkg = item.get("product_kind") in _CLASS_KINDS
        if is_class_pkg or (speaking_metered and opens_speaking) or (writing_metered and opens_writing):
            eligible.append(item)

    if not eligible:
        status: CreditsSummaryStatus = "none" if (speaking_metered or writing_metered) else "not_metered"
        return {"status": status, "remaining": None}

    # Reuse credits.skill_balance without double-counting dual-skill packages.
    speaking_sum = credits_svc.skill_balance(eligible, features_by_product, "speaking", now)
    writing_only = [
        item for item in eligible
        if "speaking" not in ((features_by_product or {}).get(str(item.get("product_id") or "")) or ())
    ]
    writing_sum = credits_svc.skill_balance(writing_only, features_by_product, "writing", now)
    return {"status": "metered", "remaining": speaking_sum + writing_sum}


def _credits_summary_sync(user_id: str) -> dict:
    from services import credits as credits_svc

    speaking_plan = credits_svc.charge_plan(user_id, "speaking_grading")
    if speaking_plan.reason == "flag_off":
        return {"status": "not_metered", "remaining": None}
    writing_plan = credits_svc.charge_plan(user_id, "writing_grading")
    if writing_plan.reason == "flag_off":
        return {"status": "not_metered", "remaining": None}

    balance = fetch_credit_balance(user_id)
    bal_items = balance.get("items") or []
    product_ids = [
        item.get("product_id")
        for item in bal_items
        if isinstance(item, dict) and item.get("product_id")
    ]
    features_by_product = credits_svc.fetch_product_features(product_ids)
    return build_credits_summary(
        bal_items,
        features_by_product,
        speaking_metered=speaking_plan.metered,
        writing_metered=writing_plan.metered,
        now=datetime.now(timezone.utc),
    )


@router.get("/credits/summary", response_model=CreditsSummaryOut)
async def my_credits_summary(authorization: Optional[str] = Header(None)):
    user = await get_supabase_user(authorization)
    try:
        return await asyncio.to_thread(_credits_summary_sync, str(user["id"]))
    except Exception as exc:
        logger.warning("[me] credits summary failed user=%s: %s", user.get("id"), type(exc).__name__)
        return {"status": "unknown", "remaining": None}
