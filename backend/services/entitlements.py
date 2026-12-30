"""COURSEACCESS-0055 plan 5.4 — who may use which course, and from what.

Three sources make up a learner's access:
  (a) ``entitlements`` rows (enrollment order, access code with a product,
      admin grant, class conversion);
  (b) derived from active ``student_cohort_memberships`` of a cohort that has a
      course and is not archived → ``source='class_membership'``, no expiry;
  (c) derived from live access codes WITHOUT a product → one
      ``source='legacy_access_code'`` item, no course, features from the
      code permissions.

Every read here raises on failure. Callers decide what an error means
(503 ``access_unavailable`` on ``/api/me/courses``, ``CreditUnavailable`` in
``services/credits.py``); nothing here quietly answers "no access".

The data access is a handful of module-level functions so tests replace them
without a fake PostgREST client.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional
from uuid import UUID

from database import supabase_admin
from services import access_code_permissions as acp
from services.study_day import VN_TZ, vn_day, vn_today

_PRODUCT_COLUMNS = (
    "id, course_id, slug, kind, title, short_title, features, review_mode, status, is_public, archived_at"
)
_ENTITLEMENT_COLUMNS = (
    "id, user_id, product_id, course_id, source, status, starts_at, expires_at, credits_expire_at, "
    "credits_closed_at, review_mode, revoked_at, created_at"
)
# Same filter as the request-time gates, plus product_id: a code that carries a
# product grants through its entitlements row, never as a legacy code.
_LEGACY_CODE_COLUMNS = "id, permissions, session_limit, is_revoked, is_active, expires_at, product_id"


@dataclass(frozen=True)
class AccessItem:
    course_id: Optional[str]
    product_id: Optional[str]
    kind: Optional[str]            # 'online' | 'class' | 'repractice' | None
    source: str
    starts_at: Optional[datetime]
    expires_at: Optional[datetime]
    status: str                    # 'active' | 'expired' | 'revoked'
    review_mode: Optional[str]
    features: tuple[str, ...] = ()
    credits_usable_until: Optional[datetime] = None
    entitlement_id: Optional[str] = None
    product: Optional[dict] = field(default=None, compare=False)
    revoked_at: Optional[datetime] = None   # retention (plan 5.14): a revoked row ends here

    @property
    def is_entitlement(self) -> bool:
        return self.entitlement_id is not None


def parse_ts(value) -> Optional[datetime]:
    return acp._parse_expires_at(value)


def entitlement_state(row: dict, now: datetime) -> str:
    """'revoked' | 'expired' | 'active'. Expiry is derived, never stored."""
    if row.get("status") == "revoked":
        return "revoked"
    expires = parse_ts(row.get("expires_at"))
    if expires is not None and expires <= now:
        return "expired"
    return "active"


def _credits_usable_until(row: dict) -> Optional[datetime]:
    dates = [d for d in (parse_ts(row.get("credits_expire_at")), parse_ts(row.get("expires_at"))) if d]
    return min(dates) if dates else None


# ── Data access (raise on failure) ─────────────────────────────────────────


def fetch_entitlement_rows(user_id: str) -> list[dict]:
    res = (
        supabase_admin.table("entitlements").select(_ENTITLEMENT_COLUMNS)
        .eq("user_id", user_id).order("created_at").execute()
    )
    return list(res.data or [])


def fetch_products(product_ids: Iterable[str]) -> dict[str, dict]:
    ids = sorted({str(i) for i in product_ids if i})
    if not ids:
        return {}
    res = supabase_admin.table("course_products").select(_PRODUCT_COLUMNS).in_("id", ids).execute()
    return {str(r["id"]): r for r in (res.data or [])}


def fetch_membership_course_ids(user_id: str) -> list[str]:
    """Courses of the active, unarchived cohorts the user is a member of."""
    students = supabase_admin.table("students").select("id").eq("user_id", user_id).execute()
    student_ids = [r["id"] for r in (students.data or []) if r.get("id")]
    if not student_ids:
        return []
    memberships = (
        supabase_admin.table("student_cohort_memberships").select("cohort_id")
        .in_("student_id", student_ids).eq("is_active", True).execute()
    )
    cohort_ids = sorted({r["cohort_id"] for r in (memberships.data or []) if r.get("cohort_id")})
    if not cohort_ids:
        return []
    cohorts = (
        supabase_admin.table("cohorts").select("id, course_id, archived_at")
        .in_("id", cohort_ids).is_("archived_at", "null").execute()
    )
    return sorted({str(r["course_id"]) for r in (cohorts.data or []) if r.get("course_id")})


def fetch_legacy_code_rows(user_id: str) -> list[dict]:
    """Live access codes without a product, sourced exactly like
    ``access_code_permissions._active_code_rows`` (modern assignments, then
    ``used_by`` for codes with no assignment row) — but a failed read raises
    instead of degrading to "no codes"."""
    now = datetime.now(timezone.utc)
    assigned: set = set()
    rows_by_id: dict[str, dict] = {}
    assignments = acp._assignments_query(user_id)(supabase_admin).execute()
    code_ids = acp._split_assignments(assignments.data, assigned)
    if code_ids:
        codes = supabase_admin.table("access_codes").select(_LEGACY_CODE_COLUMNS).in_("id", code_ids).execute()
        acp._keep_live_codes(codes.data, now, rows_by_id)
    legacy = supabase_admin.table("access_codes").select(_LEGACY_CODE_COLUMNS).eq("used_by", user_id).execute()
    acp._add_legacy_codes(legacy.data, assigned, now, rows_by_id)
    return [r for r in rows_by_id.values() if not r.get("product_id")]


# ── Pure assembly ─────────────────────────────────────────────────────────


def legacy_code_features(permissions: Iterable[str]) -> tuple[str, ...]:
    perms = list(permissions or [])
    features = []
    if acp.has_permission(perms, "practice_single") or acp.has_permission(perms, "practice_part") \
            or acp.has_permission(perms, "practice_full"):
        features.append("speaking")
    if acp.has_writing_permission(perms):
        features.append("writing")
    return tuple(features)


def _legacy_code_item(rows: list[dict]) -> Optional[AccessItem]:
    features = legacy_code_features(acp._permission_union(rows))
    if not features:
        return None
    expiries = [parse_ts(r.get("expires_at")) for r in rows]
    expires_at = None if any(e is None for e in expiries) else max(expiries)
    return AccessItem(course_id=None, product_id=None, kind=None, source="legacy_access_code",
                      starts_at=None, expires_at=expires_at, status="active", review_mode=None,
                      features=features)


def build_access(entitlement_rows: list[dict], products: dict[str, dict], membership_course_ids: list[str],
                 legacy_code_rows: list[dict], now: datetime) -> list[AccessItem]:
    items: list[AccessItem] = []
    entitled_courses = set()
    for row in entitlement_rows:
        product = products.get(str(row.get("product_id"))) or {}
        starts_at = parse_ts(row.get("starts_at"))
        status = entitlement_state(row, now)
        if status == "active" and (starts_at is None or starts_at <= now):
            entitled_courses.add(str(row.get("course_id")))
        items.append(AccessItem(
            course_id=str(row.get("course_id")), product_id=str(row.get("product_id")),
            kind=product.get("kind"), source=row.get("source"),
            starts_at=starts_at, expires_at=parse_ts(row.get("expires_at")),
            status=status,
            review_mode=row.get("review_mode") or product.get("review_mode"),
            features=tuple(product.get("features") or ()),
            credits_usable_until=_credits_usable_until(row),
            entitlement_id=str(row.get("id")), product=product or None,
            revoked_at=parse_ts(row.get("revoked_at")),
        ))
    # Plan 5.18 (D-235): only a currently live entitlement (active and started)
    # hides the derived class_membership row of the same course; an expired,
    # revoked or not-yet-started entitlement keeps the active class visible.
    for course_id in membership_course_ids:
        if course_id in entitled_courses:
            continue
        items.append(AccessItem(course_id=course_id, product_id=None, kind=None, source="class_membership",
                                starts_at=None, expires_at=None, status="active", review_mode=None))
    legacy = _legacy_code_item(legacy_code_rows)
    if legacy is not None:
        items.append(legacy)
    return items


# ── Public API (plan 5.4) ─────────────────────────────────────────────────


def list_access(user_id: UUID | str) -> list[AccessItem]:
    uid = str(user_id)
    rows = fetch_entitlement_rows(uid)
    products = fetch_products(r.get("product_id") for r in rows)
    return build_access(rows, products, fetch_membership_course_ids(uid), fetch_legacy_code_rows(uid),
                        datetime.now(timezone.utc))


def _started(item: AccessItem, now: datetime) -> bool:
    return item.starts_at is None or item.starts_at <= now


def has_course_access(user_id: UUID | str, course_id: UUID | str) -> bool:
    """Any current access to the course, derived class membership included.
    Used to open course content. Kept separate from ``build_access`` so access
    checks never depend on display-only deduplication (which hides derived class
    rows only while a live, started entitlement exists — Codex P2 #2571, D-235)."""
    uid, course, now = str(user_id), str(course_id), datetime.now(timezone.utc)
    rows = fetch_entitlement_rows(uid)
    entitled = build_access(rows, fetch_products(r.get("product_id") for r in rows), [], [], now)
    derived = build_access([], {}, fetch_membership_course_ids(uid), fetch_legacy_code_rows(uid), now)
    return any(item.course_id == course and item.status == "active" and _started(item, now)
               for item in entitled + derived)


def has_course_entitlement(user_id: UUID | str, course_id: UUID | str,
                           kinds: Optional[Iterable[str]] = None) -> bool:
    """Only ``entitlements`` rows that are active, started and not expired
    (FR-009, plan 5.18): a member of a legacy-code class has access but no
    entitlement, and a renewal that starts later is not an entitlement yet."""
    now = datetime.now(timezone.utc)

    def started(row: dict) -> bool:
        starts = parse_ts(row.get("starts_at"))
        return starts is None or starts <= now

    rows = [r for r in fetch_entitlement_rows(str(user_id))
            if str(r.get("course_id")) == str(course_id) and entitlement_state(r, now) == "active"
            and started(r)]
    if not rows:
        return False
    if kinds is None:
        return True
    wanted = set(kinds)
    products = fetch_products(r.get("product_id") for r in rows)
    return any((products.get(str(r.get("product_id"))) or {}).get("kind") in wanted for r in rows)


def describe_code_grant(access_code_row: dict, user_id: UUID | str, *,
                        now: datetime | None = None) -> dict:
    """COURSEACCESS-0055 FR-006/FR-009 (G04-T06): what redeeming this code would
    give ``user_id``, for the pre-check route of ENROLL-0060 (G05-T09). Writes
    nothing. A legacy code (no ``product_id``) → ``kind``/``days``/``ai_credits``
    all ``None``, while ``cohort_label`` is still populated when ``cohort_id``
    is set. ``days = coalesce(grant_days, product.access_days)`` (``None`` =
    no end date); ``ai_credits = grant_credits`` (never ``product.ai_credits``).
    Calendar dates use Vietnam time (``services.study_day``), matching
    migration 518's end-of-day rounding.
    Hardened for G05-T09 (SA L4): inputs are validated here (``ValueError``), but the
    route that calls it still owns authentication (``user_id`` from the token),
    rate-limiting and refusing an unusable code before it describes one."""
    if not isinstance(access_code_row, dict):
        raise ValueError("access_code_row must be a dict")
    if user_id is None or not str(user_id).strip():
        raise ValueError("user_id is required")
    user_id = str(user_id)
    for key, low, high in (("grant_days", 1, 3650), ("grant_credits", 0, 100000)):
        value = access_code_row.get(key)
        if value is not None and (isinstance(value, bool) or not isinstance(value, int)
                                  or not low <= value <= high):
            raise ValueError(f"{key} out of range")
    code_expires_day = vn_day(access_code_row.get("expires_at"))
    out = {"kind": None, "course_label": None, "cohort_label": None, "days": None,
           "expires_on": None, "ai_credits": None,
           "code_expires_on": code_expires_day.isoformat() if code_expires_day else None,
           "already_has_course": False}
    cohort_id = access_code_row.get("cohort_id")
    if cohort_id:
        cohort = (supabase_admin.table("cohorts").select("name").eq("id", str(cohort_id))
                  .limit(1).execute().data or [None])[0]
        out["cohort_label"] = (cohort or {}).get("name")
    product_id = access_code_row.get("product_id")
    if not product_id:
        return out
    product = (supabase_admin.table("course_products")
               .select("id, course_id, kind, title, short_title, access_days")
               .eq("id", str(product_id)).limit(1).execute().data or [None])[0]
    if not product:
        raise LookupError("code product missing")
    days = access_code_row.get("grant_days")
    if days is None:
        days = product.get("access_days")
    out.update(kind=product.get("kind"),
               course_label=product.get("short_title") or product.get("title"),
               days=days, ai_credits=access_code_row.get("grant_credits"),
               already_has_course=has_course_entitlement(user_id, product["course_id"]))
    if days is not None:
        out["expires_on"] = (vn_today(now or datetime.now(timezone.utc)) + timedelta(days=int(days))).isoformat()
    return out


def has_feature_entitlement(user_id: UUID | str, feature: str) -> bool:
    """G04-T07 (plan 5.6): an ``entitlements`` row that is active and started
    and whose product lists ``feature`` (``'speaking'`` / ``'writing'``) opens
    that skill's practice routes while ``credit_metering`` is on. Derived class
    membership and legacy codes are not entitlements here (they keep their
    own gates). A read error raises; the caller decides (fail-closed)."""
    now = datetime.now(timezone.utc)
    uid = str(user_id)
    rows = fetch_entitlement_rows(uid)
    products = fetch_products(r.get("product_id") for r in rows)
    return any(
        item.is_entitlement and item.status == "active" and _started(item, now) and feature in item.features
        for item in build_access(rows, products, [], [], now)
    )


def has_ever_had_online_course(user_id: UUID | str) -> bool:
    """FR-042: any entitlements row on an online product, whatever its status
    or expiry. A read error raises; the caller decides (fail-closed)."""
    rows = fetch_entitlement_rows(str(user_id))
    products = fetch_products(r.get("product_id") for r in rows)
    return any(p.get("kind") == "online" for p in products.values())


def _credit_usable(row: dict, now: datetime) -> bool:
    if entitlement_state(row, now) != "active" or row.get("credits_closed_at"):
        return False
    starts = parse_ts(row.get("starts_at"))
    if starts is not None and starts > now:
        return False
    credits_expire = parse_ts(row.get("credits_expire_at"))
    return credits_expire is None or credits_expire > now


def resolve_review_mode(user_id: UUID | str, *, context: Optional[dict] = None,
                        entitlement_id: Optional[str] = None) -> str:
    """Writing only. 'legacy' for class/assigned work (the existing review
    flow); otherwise the review mode of the entitlement that pays — the row's
    override, then its product's. ``entitlement_id`` is the reserved hold's
    entitlement when known; without it the usable Writing entitlement whose
    credits lapse first is used (the same order as ``fn_credit_reserve``).
    No usable Writing entitlement → 'legacy' (behaviour of today)."""
    ctx = context or {}
    if ctx.get("writing_assignment_id") or ctx.get("class_assignment_item_id"):
        return "legacy"
    now = datetime.now(timezone.utc)
    rows = fetch_entitlement_rows(str(user_id))
    products = fetch_products(r.get("product_id") for r in rows)
    if entitlement_id is not None:
        rows = [r for r in rows if str(r.get("id")) == str(entitlement_id)]
    else:
        rows = [r for r in rows if _credit_usable(r, now)
                and "writing" in ((products.get(str(r.get("product_id"))) or {}).get("features") or ())]
        far = datetime.max.replace(tzinfo=timezone.utc)
        rows.sort(key=lambda r: (_credits_usable_until(r) or far, parse_ts(r.get("starts_at")) or now))
    if not rows:
        return "legacy"
    row = rows[0]
    product = products.get(str(row.get("product_id"))) or {}
    return row.get("review_mode") or product.get("review_mode") or "ai_instant"


# ── Shared by /api/courses* and /api/me/courses ──────────────────────────

OPEN_ORDER_STATUSES = ("awaiting_transfer", "transfer_reported", "needs_info")


def fetch_open_order_rows(user_id: str) -> list[dict]:
    """Open enrollment order rows of the user (order_code, product_id, status,
    product_title, supplement_by), newest first."""
    res = (
        supabase_admin.table("enrollment_orders")
        .select("order_code, product_id, status, product_title, supplement_by")
        .eq("user_id", user_id).in_("status", list(OPEN_ORDER_STATUSES))
        .order("created_at", desc=True).execute()
    )
    out: list[dict] = []
    for r in res.data or []:
        if not r.get("product_id") or not r.get("order_code"):
            continue
        supp = parse_ts(r.get("supplement_by"))
        out.append({
            "order_code": r["order_code"],
            "product_id": str(r["product_id"]),
            "status": r.get("status"),
            "product_title": r.get("product_title"),
            "supplement_by": (
                supp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
                if supp is not None else None
            ),
        })
    return out


def fetch_open_orders(user_id: str) -> dict[str, str]:
    """product_id → order_code of the user's open enrollment order."""
    res = (
        supabase_admin.table("enrollment_orders").select("order_code, product_id, status")
        .eq("user_id", user_id).in_("status", list(OPEN_ORDER_STATUSES)).execute()
    )
    return {str(r["product_id"]): r["order_code"] for r in (res.data or []) if r.get("product_id")}


_VN_MIDNIGHT = datetime(2000, 1, 1, tzinfo=VN_TZ)


def days_left(expires_at: Optional[datetime], now: datetime) -> Optional[int]:
    """Days left by the Vietnam calendar; 0 once expired; None without an expiry.

    Access ends at 23:59:59 Vietnam time of its last day, so a 30-day course
    reads 30 on its first day. The last day itself reads 1, not 0: the course
    pages take 0 as expired, and the learner can still study that day.
    """
    if expires_at is None:
        return None
    if expires_at <= now:
        return 0
    # Counted from a fixed Vietnam midnight: moving an expiry of 9999-12-31 into
    # Vietnam time itself would overflow and fail the whole list.
    day = timedelta(days=1)
    return max(1, (expires_at - _VN_MIDNIGHT) // day - (now - _VN_MIDNIGHT) // day)


def has_later_entitlement(items: Iterable[AccessItem], target: AccessItem) -> bool:
    """True when the same course already has another unrevoked entitlement
    with no expiry or ending strictly later than ``target``."""
    if not target.course_id or target.status == "revoked" or target.expires_at is None:
        return False
    for other in items:
        if not other.is_entitlement or other.status == "revoked":
            continue
        if other.entitlement_id == target.entitlement_id:
            continue
        if other.course_id != target.course_id:
            continue
        if other.expires_at is None or other.expires_at > target.expires_at:
            return True
    return False


def can_renew(*, product: Optional[dict], state: str, expires_at: Optional[datetime], has_open_order: bool,
              window_days: int, now: datetime) -> bool:
    """Plan 5.9: an online course that has expired, or ends within the renew
    window; no open order for the product; the product is open."""
    if not product or product.get("kind") != "online" or product.get("status") != "open":
        return False
    if product.get("archived_at") or has_open_order:
        return False
    if state == "expired":
        return True
    if state != "active" or expires_at is None:
        return False
    return (expires_at - now).total_seconds() <= window_days * 86400
