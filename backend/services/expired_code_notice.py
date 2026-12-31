"""LEARNER-CODE-EXPIRED-NOTICE-1 (mục 1444 · D-1931).

Read-only helper that reports expired legacy access codes (codes without a
``product_id``) so learner screens and 403 messages say the code expired on its
Vietnam calendar date instead of claiming the plan never included the skill.

Invariants:
- Never modifies ``access_code_permissions.py`` or ``entitlements.build_access``.
- Reuses ``access_code_permissions._assignments_query``, ``_revoked_assignment_ids``
  and ``_parse_expires_at`` verbatim (no second revocation rule).
- Excludes codes carrying ``product_id``, revoked/inactive codes, and codes
  removed from the learner.
- Callers only invoke this when the learner is missing the relevant live scope;
  any read error logs a warning and degrades to ``{}`` / fallback message / ``None``
  (never raises 500 or leaks internal errors).
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Iterable, Optional

from database import supabase_admin
from services import access_code_permissions as acp
from services import entitlements as ent
from services.study_day import vn_day
from services.supabase_paging import fetch_in_chunks

logger = logging.getLogger(__name__)

SPEAKING_SCOPES: tuple[str, ...] = ("practice_single", "practice_part", "practice_full")
WRITING_SCOPE = "writing"
ALL_SCOPES: tuple[str, ...] = (*SPEAKING_SCOPES, WRITING_SCOPE)
_CODE_COLUMNS = "id, permissions, is_revoked, is_active, expires_at, product_id"


def expand_permissions(permissions: Iterable[str] | None) -> set[str]:
    """Expand ``all`` to all three Speaking modes plus Writing."""
    raw = [str(p) for p in (permissions or ())]
    if acp.ADMIN_OVERRIDE_PERMISSION in raw:
        return set(ALL_SCOPES)
    return {p for p in raw if p in ALL_SCOPES}


def format_vn_day(day_iso: str) -> str:
    """Format ``YYYY-MM-DD`` as ``DD/MM/YYYY``."""
    parts = str(day_iso).split("-")
    if len(parts) == 3 and all(p.isdigit() for p in parts):
        return f"{parts[2]}/{parts[1]}/{parts[0]}"
    return str(day_iso)


def expired_code_message(day_iso: str) -> str:
    return (
        f"Mã kích hoạt của bạn đã hết hạn ngày {format_vn_day(day_iso)}. "
        "Liên hệ giáo viên để nhận mã mới."
    )


def _fetch_legacy_code_candidates(user_id: str) -> list[dict]:
    """Return unrevoked access code candidate rows for ``user_id`` (active
    assignment rows plus ``used_by`` rows with no assignment record)."""
    uid = str(user_id)
    assignments = acp._assignments_query(uid)(supabase_admin).execute()
    assignment_rows = list(assignments.data or [])

    assigned_all: set = set()
    active_assigned_ids: list = []
    for row in assignment_rows:
        cid = row.get("code_id")
        if not cid:
            continue
        assigned_all.add(cid)
        if row.get("is_active"):
            active_assigned_ids.append(cid)

    revoked_ids = acp._revoked_assignment_ids(assignment_rows)
    candidates: dict[str, dict] = {}

    if active_assigned_ids:
        unique_ids = sorted({str(cid) for cid in active_assigned_ids if cid not in revoked_ids})
        if unique_ids:
            assigned_codes = fetch_in_chunks(
                lambda chunk: (
                    supabase_admin.table("access_codes")
                    .select(_CODE_COLUMNS)
                    .in_("id", chunk)
                ),
                unique_ids,
            )
            for row in assigned_codes:
                cid = row.get("id")
                if cid and cid not in revoked_ids:
                    candidates[str(cid)] = row

    legacy_res = (
        supabase_admin.table("access_codes")
        .select(_CODE_COLUMNS)
        .eq("used_by", uid)
        .execute()
    )
    for row in legacy_res.data or []:
        cid = row.get("id")
        if not cid or cid in assigned_all or cid in revoked_ids or str(cid) in candidates:
            continue
        candidates[str(cid)] = row

    return list(candidates.values())


def fetch_expired_legacy_code_rows(
    user_id: str,
    now: Optional[datetime] = None,
) -> list[dict]:
    """Return expired, unrevoked, non-product access code rows for ``user_id``.

    Raises on DB errors; callers wrap with ``safe`` helpers below.
    """
    ts = now or datetime.now(timezone.utc)
    return _keep_expired_legacy_rows(_fetch_legacy_code_candidates(user_id), ts)


def _keep_expired_legacy_rows(rows: Iterable[dict], now: datetime) -> list[dict]:
    out: list[dict] = []
    for row in rows:
        if row.get("product_id"):
            continue
        if row.get("is_revoked"):
            continue
        if row.get("is_active") is False:
            continue
        expires_at = acp._parse_expires_at(row.get("expires_at"))
        if expires_at is None or expires_at > now:
            continue
        out.append(row)
    return out


def compute_expired_scopes(
    expired_rows: Iterable[dict],
    live_permissions: Iterable[str] | None,
    *,
    scopes: Iterable[str] = ALL_SCOPES,
    now: Optional[datetime] = None,
) -> dict[str, str]:
    """Map missing scopes to the latest expired Vietnam calendar date (``YYYY-MM-DD``)."""
    ts = now or datetime.now(timezone.utc)
    live = expand_permissions(live_permissions)
    wanted = {s for s in scopes if s in ALL_SCOPES and s not in live}
    if not wanted:
        return {}

    latest: dict[str, str] = {}
    for row in _keep_expired_legacy_rows(expired_rows, ts):
        exp = acp._parse_expires_at(row.get("expires_at"))
        day = vn_day(exp)
        if day is None:
            continue
        day_iso = day.isoformat()
        for scope in expand_permissions(row.get("permissions")):
            if scope not in wanted:
                continue
            prev = latest.get(scope)
            if prev is None or day_iso > prev:
                latest[scope] = day_iso
    return latest


def expired_speaking_scopes_safe(
    user_id: str,
    live_permissions: Iterable[str] | None,
    *,
    now: Optional[datetime] = None,
) -> dict[str, str]:
    """For ``/auth/me``: only read DB when the user holds NO live Speaking scope."""
    live = expand_permissions(live_permissions)
    if any(s in live for s in SPEAKING_SCOPES):
        return {}
    try:
        rows = fetch_expired_legacy_code_rows(user_id, now=now)
        return compute_expired_scopes(rows, live, scopes=SPEAKING_SCOPES, now=now)
    except Exception as exc:
        logger.warning("[expired_code_notice] speaking lookup failed user=%s: %s", user_id, exc)
        return {}


def expired_writing_scopes_safe(
    user_id: str,
    live_permissions: Iterable[str] | None,
    *,
    now: Optional[datetime] = None,
) -> dict[str, str]:
    """For ``/api/student/permissions``: only read DB when ``writing`` is missing."""
    live = expand_permissions(live_permissions)
    if WRITING_SCOPE in live:
        return {}
    try:
        rows = fetch_expired_legacy_code_rows(user_id, now=now)
        return compute_expired_scopes(rows, live, scopes=(WRITING_SCOPE,), now=now)
    except Exception as exc:
        logger.warning("[expired_code_notice] writing lookup failed user=%s: %s", user_id, exc)
        return {}


def expired_scope_403_detail(
    user_id: str,
    required_scopes: Iterable[str],
    fallback: str,
    *,
    live_permissions: Iterable[str] | None = None,
    now: Optional[datetime] = None,
) -> str:
    """Return the expired-code 403 sentence when a required scope had an expired code."""
    wanted = [s for s in required_scopes if s in ALL_SCOPES]
    if not wanted:
        return fallback
    live = expand_permissions(live_permissions)
    if any(s in live for s in wanted):
        return fallback
    try:
        ts = now or datetime.now(timezone.utc)
        candidates = _fetch_legacy_code_candidates(user_id)
        # Guard against a transient failure in the caller's first live-perm read:
        # if any unrevoked live code in DB grants a wanted scope, return fallback.
        for row in candidates:
            if row.get("product_id"):
                continue
            if acp._code_is_live(row, ts):
                row_scopes = expand_permissions(row.get("permissions"))
                if any(s in row_scopes for s in wanted):
                    return fallback
        rows = _keep_expired_legacy_rows(candidates, ts)
        expired = compute_expired_scopes(rows, live, scopes=wanted, now=ts)
        if not expired:
            return fallback
        return expired_code_message(max(expired.values()))
    except Exception as exc:
        logger.warning("[expired_code_notice] 403 lookup failed user=%s: %s", user_id, exc)
        return fallback


def expired_legacy_code_access_item(
    user_id: str,
    current_items: list[ent.AccessItem],
    now: datetime,
) -> Optional[ent.AccessItem]:
    """Single ``legacy_access_code`` expired row for ``/api/me/courses`` when eligible.

    Hidden if the learner still has a live ``legacy_access_code`` or any active,
    started ``entitlements`` row. A ``class_membership`` row does NOT hide it.
    Never raises: a read failure returns ``None`` so ``/api/me/courses`` stays up.
    """
    for item in current_items:
        if item.source == "legacy_access_code" and item.status == "active":
            return None
        if item.is_entitlement and item.status == "active" and (
            item.starts_at is None or item.starts_at <= now
        ):
            return None
    try:
        rows = fetch_expired_legacy_code_rows(user_id, now=now)
    except Exception as exc:
        logger.warning("[expired_code_notice] me/courses lookup failed user=%s: %s", user_id, exc)
        return None
    if not rows:
        return None
    skill_rows = [r for r in rows if expand_permissions(r.get("permissions"))]
    if not skill_rows:
        return None
    features = ent.legacy_code_features(acp._permission_union(skill_rows))
    if not features:
        return None
    expiries = [acp._parse_expires_at(r.get("expires_at")) for r in skill_rows]
    parsed = [d for d in expiries if d is not None]
    if not parsed:
        return None
    return ent.AccessItem(
        course_id=None,
        product_id=None,
        kind=None,
        source="legacy_access_code",
        starts_at=None,
        expires_at=max(parsed),
        status="expired",
        review_mode=None,
        features=features,
    )
