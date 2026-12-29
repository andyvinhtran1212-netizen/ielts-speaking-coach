"""services/access_code_permissions.py — access-code permission helpers.

Sprint 5.2 introduces per-skill permission gating. Pre-5.2, the only
gates were the three Speaking modes (`practice_single` / `practice_part`
/ `practice_full`) plus the wildcard `all`. Writing endpoints had no
permission check, so a Speaking-only access code could still submit
essays through the admin or student paths.

This module owns:
  - the ALLOWED_PERMISSIONS allowlist (rejection list for typos at the
    admin-create boundary)
  - pure boolean helpers (`has_permission`, `has_writing_permission`,
    `has_speaking_permission`)
  - `get_user_permissions_summary()` — the shape /api/student/permissions
    returns to the frontend
  - `get_user_access_code_permissions()` — the live-query that powers
    request-time gating (queries `user_code_assignments` with the legacy
    `access_codes.used_by` fallback per CLAUDE.md's modern/legacy split)

Why query the live source on every gated request?
  Sprint 5.2 spec acceptance: "Admin: edit code cũ thêm Writing → user
  gain access immediately." The denormalised `users.permissions` column
  is set once at /activate and would never reflect post-activation
  permission edits. Anti-pattern #28 (TOCTOU) reinforces: read
  permissions at the moment of the gated action, not from a cache.
"""

from __future__ import annotations

import asyncio
import logging
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Optional
from uuid import UUID

import httpx
from postgrest.exceptions import APIError

from config import settings
from database import supabase_admin
from services.db_async import _RETRY_ERRORS as _ASYNC_DB_RETRY_ERRORS, aexecute
from services.errors import clip_user_values
from services.supabase_paging import fetch_in_chunks

logger = logging.getLogger(__name__)

# ── Per-request memo (PR1 single-source) ─────────────────────────────────────
# Speaking is a hot path; memoize the live permission lookup WITHIN a single
# request so multiple gates in one request hit the DB once. The memo lives only
# for the request (ContextVar set/reset by the middleware in main.py), so a
# revoke is reflected on the NEXT request — NEVER cached across requests (that
# would re-introduce the stale-revoke bug this PR fixes). Mirrors the proven
# server_timing ContextVar pattern.
_perm_memo: ContextVar[Optional[dict]] = ContextVar("access_perm_memo", default=None)


def begin_request_permission_memo() -> object:
    """Start a fresh per-request permission cache; returns a reset token."""
    return _perm_memo.set({})


def reset_request_permission_memo(token: object) -> None:
    _perm_memo.reset(token)


def get_user_access_code_permissions_cached(user_id: UUID | str) -> list[str]:
    """Per-request-memoized wrapper over get_user_access_code_permissions.

    Returns the same live list; only avoids a duplicate DB round-trip inside one
    request. Falls back to a direct (un-memoized) query when no request memo is
    active (e.g. background tasks, tests)."""
    memo = _perm_memo.get()
    if memo is None:
        return get_user_access_code_permissions(user_id)
    key = str(user_id)
    if key not in memo:
        memo[key] = get_user_access_code_permissions(user_id)
    return memo[key]


async def aget_user_access_code_permissions_cached(user_id: UUID | str) -> list[str]:
    """Async :func:`get_user_access_code_permissions_cached` (same request memo).

    PC-J05 D1a: with ``USE_ASYNC_DB`` off the sync function runs in a worker
    thread (ASYNCAUTH-0036 Revision 3; the thread shares this request's memo
    dict); with it on the live lookup awaits the async client."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(get_user_access_code_permissions_cached, user_id)
    memo = _perm_memo.get()
    if memo is None:
        return await aget_user_access_code_permissions(user_id)
    key = str(user_id)
    if key not in memo:
        memo[key] = await aget_user_access_code_permissions(user_id)
    return memo[key]


def _parse_expires_at(value) -> Optional[datetime]:
    """Coerce a Supabase timestamp value into a tz-aware UTC datetime.

    PostgREST returns timestamptz columns as ISO 8601 strings (with the
    `Z` or `+00:00` suffix). Supabase's Python client occasionally
    materialises them as `datetime` already — handle both. Naïve
    datetimes are assumed UTC, matching how the column is stored.

    Returns None for None / empty input so callers can do
    `if parsed and parsed <= now: skip` without a separate truthiness
    branch.
    """
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        # `Z` is valid ISO 8601 but Python's fromisoformat only learned
        # to parse it in 3.11+. Normalise so older runtimes stay safe.
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    raise TypeError(f"Unsupported expires_at type: {type(value).__name__}")


def _is_expired(value, now: datetime) -> bool:
    """A code with `expires_at <= now` is past its expiry.

    Sprint 5.2.1 hotfix: NULL `expires_at` means "never expires" —
    those codes always pass. Use `<=` rather than `<` so the exact-
    second boundary excludes the code (a code "expiring at NOW" is
    expired).
    """
    parsed = _parse_expires_at(value)
    if parsed is None:
        return False
    return parsed <= now


# ── Allowlist + canonical names ───────────────────────────────────────


ADMIN_OVERRIDE_PERMISSION = "all"
WRITING_PERMISSION = "writing"
ADMIN_PERMISSION = "admin"

SPEAKING_PERMISSIONS: frozenset[str] = frozenset({
    "practice_single",
    "practice_part",
    "practice_full",
})

# Anything outside this set is rejected at create/update time so a typo
# in the admin UI ("writting") doesn't silently grant nothing-and-no-one.
ALLOWED_PERMISSIONS: frozenset[str] = frozenset({
    ADMIN_OVERRIDE_PERMISSION,
    WRITING_PERMISSION,
    ADMIN_PERMISSION,
} | SPEAKING_PERMISSIONS)


# ── Pure helpers ──────────────────────────────────────────────────────


def has_permission(code_permissions: Optional[list[str]], required: str) -> bool:
    """Does this permission list grant `required`?

    `all` is the wildcard override — if present, every check returns True.
    `None` and `[]` are treated identically (no permissions). The required
    string is compared verbatim; callers pass canonical constants from
    this module rather than raw strings.
    """
    if not code_permissions:
        return False
    if ADMIN_OVERRIDE_PERMISSION in code_permissions:
        return True
    return required in code_permissions


def has_writing_permission(code_permissions: Optional[list[str]]) -> bool:
    return has_permission(code_permissions, WRITING_PERMISSION)


def has_speaking_permission(
    code_permissions: Optional[list[str]],
    mode: str,
) -> bool:
    """Speaking permissions are mode-scoped. `mode` must be one of the
    three known Speaking permission strings — anything else is a caller
    bug, not a runtime failure mode, so we raise."""
    if mode not in SPEAKING_PERMISSIONS:
        raise ValueError(
            f"Unknown speaking mode: {mode!r}. "
            f"Expected one of {sorted(SPEAKING_PERMISSIONS)}."
        )
    return has_permission(code_permissions, mode)


def get_user_permissions_summary(code_permissions: Optional[list[str]]) -> dict:
    """Frontend-facing flag map. Stable shape across calls — adding a new
    skill means adding a new key here and a renderSkillCard branch in
    home.js (no migration). Used by GET /api/student/permissions."""
    return {
        "writing": has_writing_permission(code_permissions),
        "speaking_practice_single": has_permission(code_permissions, "practice_single"),
        "speaking_practice_part":   has_permission(code_permissions, "practice_part"),
        "speaking_practice_full":   has_permission(code_permissions, "practice_full"),
        "is_admin_override":        ADMIN_OVERRIDE_PERMISSION in (code_permissions or []),
    }


def get_user_access_code_permissions_with_status_cached(user_id: UUID | str) -> tuple[list[str], bool]:
    """Per-request-memoized wrapper over :func:`get_user_access_code_permissions_with_status`.

    Only healthy lookups share the existing ``_perm_memo`` cache so a transient
    outage never poisons another request-local gate read, while the caller
    receives ``(permissions, unavailable)`` directly (859 Nhánh 2 B)."""
    memo = _perm_memo.get()
    key = str(user_id)
    if memo is not None and key in memo:
        return memo[key], False
    perms, failed = get_user_access_code_permissions_with_status(user_id)
    if memo is not None and not failed:
        memo[key] = perms
    return perms, failed


async def aget_user_access_code_permissions_with_status_cached(user_id: UUID | str) -> tuple[list[str], bool]:
    """Async :func:`get_user_access_code_permissions_with_status_cached`."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(get_user_access_code_permissions_with_status_cached, user_id)
    memo = _perm_memo.get()
    key = str(user_id)
    if memo is not None and key in memo:
        return memo[key], False
    perms, failed = await aget_user_access_code_permissions_with_status(user_id)
    if memo is not None and not failed:
        memo[key] = perms
    return perms, failed


def get_account_permissions_summary(
    user_id: UUID | str, display_name: Optional[str] = None,
) -> dict:
    """W-03 — the per-skill flag map for an ACCOUNT (GET /api/student/permissions).

    An account whose ``users.is_active`` is false gets every flag false —
    including ``is_admin_override`` — even while it holds an ``['all']`` code or
    a writing assignment: a grant on an account that never activated grants
    nothing. Otherwise: live code permissions plus the WF writing-assignment
    bridge (c), consistent with the backend request-time gates."""
    from services import activation_gate  # local — keeps this module import-light
    if not activation_gate.account_is_active(str(user_id)):
        return {**get_user_permissions_summary([]), "permissions_unavailable": False}
    perms, codes_failed = get_user_access_code_permissions_with_status(user_id)
    summary = get_user_permissions_summary(perms)
    unavailable = codes_failed
    if not summary["writing"]:
        student_id, student_failed = _student_id_for_user_with_status(user_id, display_name)
        has_assignment, bridge_failed = _student_has_writing_assignment_with_status(student_id)
        if has_assignment:
            summary["writing"] = True
        elif student_failed or bridge_failed:
            unavailable = True
    return {**summary, "permissions_unavailable": unavailable}


async def aget_account_permissions_summary(
    user_id: UUID | str, display_name: Optional[str] = None,
) -> dict:
    """Async :func:`get_account_permissions_summary` — same flags; with
    ``USE_ASYNC_DB`` off the sync function runs in a worker thread."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(get_account_permissions_summary, user_id, display_name)
    from services import activation_gate  # local — keeps this module import-light
    if not await activation_gate.aaccount_is_active(str(user_id)):
        return {**get_user_permissions_summary([]), "permissions_unavailable": False}
    perms, codes_failed = await aget_user_access_code_permissions_with_status(user_id)
    summary = get_user_permissions_summary(perms)
    unavailable = codes_failed
    if not summary["writing"]:
        student_id, student_failed = await _astudent_id_for_user_with_status(user_id, display_name)
        has_assignment, bridge_failed = await _astudent_has_writing_assignment_with_status(student_id)
        if has_assignment:
            summary["writing"] = True
        elif student_failed or bridge_failed:
            unavailable = True
    return {**summary, "permissions_unavailable": unavailable}


def validate_permissions_or_raise(permissions: list[str]) -> None:
    """Fail-loud guard for admin create/update. Raises ValueError listing
    every offending value so the admin UI's error toast can surface them
    all at once instead of one-at-a-time bisect."""
    if not isinstance(permissions, list):
        raise ValueError("permissions must be a list of strings")
    invalid = [p for p in permissions if p not in ALLOWED_PERMISSIONS]
    if invalid:
        raise ValueError(
            f"Unknown permission values: {clip_user_values(sorted(set(map(str, invalid))))}. "
            f"Allowed: {sorted(ALLOWED_PERMISSIONS)}."
        )


# ── Live permission lookup ────────────────────────────────────────────


def _code_is_live(row: dict, now: datetime) -> bool:
    """A code grants nothing once it is revoked, locked, or past expiry."""
    if row.get("is_revoked"):
        return False
    if row.get("is_active") is False:
        return False
    if _is_expired(row.get("expires_at"), now):
        return False
    return True


def _active_code_rows_with_status(user_id: UUID | str) -> tuple[list[dict], bool]:
    """Same sourcing as :func:`_active_code_rows`, also returning whether either
    lookup path raised so ``/auth/me`` and ``/api/student/permissions`` can set
    ``permissions_unavailable`` without changing any server gate's return value."""
    user_id_str = str(user_id)
    now = datetime.now(timezone.utc)
    revoked_code_ids: set = set()       # inactive-only code_ids (#442, #898)
    rows_by_id: dict[str, dict] = {}
    failed = False

    # ── Modern path: assignments → codes ─────────────────────────────
    try:
        assignments = _exec_read_sync(_assignments_query(user_id_str))
        code_ids = _split_assignments(assignments.data, set())
        revoked_code_ids = _revoked_assignment_ids(assignments.data)
        if code_ids:
            codes = _exec_read_sync(_codes_by_id_query(code_ids))
            _keep_live_codes(codes.data, now, rows_by_id)
    except Exception as e:
        failed = True
        _log_modern_failure(user_id_str, e)

    # ── Legacy fallback: access_codes.used_by ────────────────────────
    # Skip only codes that were deliberately removed (inactive row and no
    # active row). Active codes stay eligible for fallback if the modern
    # access_codes read failed (#898).
    try:
        legacy = _exec_read_sync(_legacy_codes_query(user_id_str))
        _add_legacy_codes(legacy.data, revoked_code_ids, now, rows_by_id)
    except Exception as e:
        failed = True
        _log_legacy_failure(user_id_str, e)

    return list(rows_by_id.values()), failed


def _active_code_rows(user_id: UUID | str) -> list[dict]:
    """The deduped set of LIVE access-code rows a user holds — the single
    sourcing used by every request-time gate (permissions AND session_limit).

    Sourcing (matches CLAUDE.md's modern/legacy split):
      - Modern: user_code_assignments (is_active) → access_codes.
      - Legacy: access_codes.used_by, but ONLY for codes the user has NO
        assignment row for (#442 — an inactive assignment row means a deliberate
        per-user revoke, so the immutable used_by must not re-grant).
    Codes that are revoked / locked / expired are filtered out. Rows are deduped
    by id so a code reachable via both routes is counted once (critical for
    summing session_limit). Each row carries: id, permissions, session_limit.
    A lookup failure logs and degrades to whatever the other path returned.
    """
    return _active_code_rows_with_status(user_id)[0]


async def _aactive_code_rows_with_status(user_id: UUID | str) -> tuple[list[dict], bool]:
    """:func:`_active_code_rows_with_status` on the async client."""
    user_id_str = str(user_id)
    now = datetime.now(timezone.utc)
    revoked_code_ids: set = set()
    rows_by_id: dict[str, dict] = {}
    failed = False

    try:
        assignments = await _aexec_read(_assignments_query(user_id_str))
        code_ids = _split_assignments(assignments.data, set())
        revoked_code_ids = _revoked_assignment_ids(assignments.data)
        if code_ids:
            codes = await _aexec_read(_codes_by_id_query(code_ids))
            _keep_live_codes(codes.data, now, rows_by_id)
    except Exception as e:
        failed = True
        _log_modern_failure(user_id_str, e)

    try:
        legacy = await _aexec_read(_legacy_codes_query(user_id_str))
        _add_legacy_codes(legacy.data, revoked_code_ids, now, rows_by_id)
    except Exception as e:
        failed = True
        _log_legacy_failure(user_id_str, e)

    return list(rows_by_id.values()), failed


async def _aactive_code_rows(user_id: UUID | str) -> list[dict]:
    """:func:`_active_code_rows` on the async client — identical sourcing,
    filtering, failure degradation and logging, step for step."""
    return (await _aactive_code_rows_with_status(user_id))[0]


# Query builders and merge steps shared by _active_code_rows/_aactive_code_rows.
_CODE_COLUMNS = "id, permissions, session_limit, is_revoked, is_active, expires_at"
_CONNECTION_ERRORS = (
    httpx.ConnectError,
    httpx.ReadError,
    httpx.WriteError,
    httpx.RemoteProtocolError,
    ConnectionError,
)


# PostgREST answers a lost database connection with 503 but puts its own code,
# not the HTTP status, in the body. PGRST003 (pool timeout) and 57014 (statement
# timeout) stay out: timeouts are never retried.
_UNAVAILABLE_DB_CODES = frozenset({"PGRST000", "PGRST001", "PGRST002", "57P01", "57P02", "57P03"})


def _is_5xx_error(exc: BaseException) -> bool:
    if isinstance(exc, httpx.HTTPStatusError):
        return 500 <= exc.response.status_code < 600
    if isinstance(exc, APIError):
        code = getattr(exc, "code", None)
        if isinstance(code, int):
            return 500 <= code < 600
        if isinstance(code, str) and len(code) == 3 and code.isdigit():
            return 500 <= int(code) < 600
        # SQLSTATE class 08 = connection exception.
        return isinstance(code, str) and (code in _UNAVAILABLE_DB_CODES or (len(code) == 5 and code.startswith("08")))
    return False


def _should_retry_read(exc: BaseException, *, async_db_retried_transport: bool = False) -> bool:
    """Retry a single idempotent read once on connection errors or 5xx only.

    Timeouts are never retried (sync timeout can reach 120s). When
    ``USE_ASYNC_DB`` is on, ``db_async.aexecute`` already retried its
    ``_RETRY_ERRORS`` once, so don't wrap those a second time (#898).
    """
    if isinstance(exc, (TimeoutError, httpx.TimeoutException)):
        return False
    if _is_5xx_error(exc):
        return True
    if async_db_retried_transport and isinstance(exc, _ASYNC_DB_RETRY_ERRORS):
        return False
    return isinstance(exc, _CONNECTION_ERRORS)


def _exec_read_sync(query_fn):
    try:
        return query_fn(supabase_admin).execute()
    except Exception as exc:
        if not _should_retry_read(exc, async_db_retried_transport=False):
            raise
        return query_fn(supabase_admin).execute()


async def _aexec_read(query_fn):
    try:
        return await aexecute(query_fn)
    except Exception as exc:
        if not _should_retry_read(exc, async_db_retried_transport=bool(settings.USE_ASYNC_DB)):
            raise
        return await aexecute(query_fn)


def _assignments_query(user_id_str: str):
    return lambda db: (
        db.table("user_code_assignments")
        .select("code_id, is_active")
        .eq("user_id", user_id_str)
    )


def _codes_by_id_query(code_ids: list):
    return lambda db: db.table("access_codes").select(_CODE_COLUMNS).in_("id", code_ids)


def _legacy_codes_query(user_id_str: str):
    return lambda db: db.table("access_codes").select(_CODE_COLUMNS).eq("used_by", user_id_str)


def _split_assignments(rows, assigned_code_ids: set) -> list:
    """Record every assigned code_id; return the active ones, in row order."""
    code_ids: list = []
    for row in (rows or []):
        cid = row.get("code_id")
        if not cid:
            continue
        assigned_code_ids.add(cid)
        if row.get("is_active"):
            code_ids.append(cid)
    return code_ids


def _revoked_assignment_ids(rows) -> set:
    """Code IDs that only have inactive assignment rows (no active row).

    Used by ``_active_code_rows`` / ``_aactive_code_rows`` so the legacy
    ``used_by`` fallback suppresses removed codes (#442) without dropping
    active codes if ``access_codes`` lookup fails (#898).
    """
    active: set = set()
    inactive: set = set()
    for row in (rows or []):
        cid = row.get("code_id")
        if not cid:
            continue
        if row.get("is_active"):
            active.add(cid)
        else:
            inactive.add(cid)
    return inactive - active


def _keep_live_codes(rows, now: datetime, rows_by_id: dict) -> None:
    for row in rows or []:
        if _code_is_live(row, now):
            rows_by_id[row["id"]] = row


def _add_legacy_codes(rows, assigned_code_ids: set, now: datetime, rows_by_id: dict) -> None:
    for row in rows or []:
        if row.get("id") in assigned_code_ids:
            continue
        if row.get("id") in rows_by_id:
            continue
        if _code_is_live(row, now):
            rows_by_id[row["id"]] = row


def _log_modern_failure(user_id_str: str, e: Exception) -> None:
    logger.warning(
        "user_code_assignments lookup failed for user %s: %s", user_id_str, e,
    )


def _log_legacy_failure(user_id_str: str, e: Exception) -> None:
    logger.warning(
        "legacy access_codes.used_by lookup failed for user %s: %s", user_id_str, e,
    )


def get_user_total_session_limit(user_id: UUID | str) -> Optional[int]:
    """Total lifetime session quota across the user's LIVE codes, or None for
    "no per-code cap" (treat as unlimited — the daily cap still applies).

    Sprint 5.2 wish #1 — session_limit becomes enforceable. Chốt C: a user with
    multiple active codes gets the SUM of their limits ("thêm lượt" = raise one
    code's limit and it adds up). Returns None when:
      - the user holds NO live code (no per-code quota to enforce), OR
      - ANY live code has a NULL limit (one unlimited code → unlimited overall).
    A non-integer limit is treated as unlimited (defensive: never wrongly block).
    """
    rows = _active_code_rows(user_id)
    if not rows:
        return None
    total = 0
    for row in rows:
        lim = row.get("session_limit")
        if lim is None:
            return None
        try:
            total += int(lim)
        except (TypeError, ValueError):
            return None
    return total


# ── Canonical session quota (used / limit / remaining) ────────────────────────
# ONE source of truth read by BOTH the admin display AND create_session
# enforcement, so they can never disagree (the bug: admin showed "60 left" while
# enforcement blocked the same student). Two things this fixes:
#   1. "used" counts ONLY completed sessions — an abandoned in_progress (or a
#      grading-failed analysis_failed) does NOT consume a paid lượt. Counting
#      them locked students out unfairly.
#   2. the count is accurate (count='exact' / a GROUP BY RPC) — never the old
#      batched `.in_()` query that PostgREST truncated at db-max-rows (1000).
SESSION_USED_STATUS = "completed"


def get_user_completed_session_count(user_id: UUID | str) -> int:
    """Accurate count of a user's COMPLETED sessions — the quota "used" unit.

    Uses count='exact' so PostgREST returns the true total via the Content-Range
    header WITHOUT fetching rows and WITHOUT the 1000-row cap. Raises on DB error
    so the caller decides (enforcement surfaces a 500 rather than silently
    allowing or blocking)."""
    res = (
        supabase_admin.table("sessions")
        .select("id", count="exact")
        .eq("user_id", str(user_id))
        .eq("status", SESSION_USED_STATUS)
        .execute()
    )
    return res.count if res.count is not None else len(res.data or [])


def get_user_session_quota(user_id: UUID | str) -> dict:
    """Canonical per-user session quota — the single source admin + enforcement
    both read.

      used      = completed-session count (accurate, completed-only)
      limit     = SUM of session_limit across the user's live codes (None=unlimited)
      remaining = None when unlimited, else max(0, limit - used)
      unlimited = limit is None
    """
    used = get_user_completed_session_count(user_id)
    limit = get_user_total_session_limit(user_id)
    if limit is None:
        return {"used": used, "limit": None, "remaining": None, "unlimited": True}
    return {"used": used, "limit": limit, "remaining": max(0, limit - used), "unlimited": False}


_COMPLETED_COUNTS_CHUNK_SIZE = 500


def get_completed_session_counts_with_status(user_ids: list) -> tuple[dict[str, int], set[str]]:
    """Like ``get_completed_session_counts`` but also returns the set of user IDs
    whose completed-session count could not be read (RPC failed AND per-user
    fallback failed). Callers distinguishing "read failed" from genuine 0 use
    this sibling (mục 859 Phần E); users absent from BOTH ``counts`` and
    ``failed_uids`` truly have 0 completed sessions."""
    uids = list(dict.fromkeys(str(u) for u in (user_ids or []) if u))
    if not uids:
        return {}, set()
    counts: dict[str, int] = {}
    failed_uids: set[str] = set()
    for start in range(0, len(uids), _COMPLETED_COUNTS_CHUNK_SIZE):
        chunk = uids[start : start + _COMPLETED_COUNTS_CHUNK_SIZE]
        try:
            res = supabase_admin.rpc("fn_completed_session_counts", {"p_uids": chunk}).execute()
            for row in (res.data or []):
                counts[row["user_id"]] = int(row["n"])
        except Exception as e:
            logger.warning(
                "fn_completed_session_counts RPC unavailable, falling back to per-user "
                "count='exact': %s", e,
            )
            for uid in chunk:
                try:
                    counts[uid] = get_user_completed_session_count(uid)
                except Exception as e2:
                    logger.warning("completed-count fallback failed for %s: %s", uid, e2)
                    failed_uids.add(uid)
    return counts, failed_uids


class _CompletedSessionCounts(dict):
    """Dict of ``{user_id: completed_count}`` carrying ``failed_uids`` for callers
    that need to distinguish a failed read from a genuine 0 (mục 859 Phần E)
    while staying drop-in compatible with existing dict callers and tests."""

    def __init__(self, counts: dict[str, int], failed_uids: set[str]):
        super().__init__(counts)
        self.failed_uids: frozenset[str] = frozenset(failed_uids)


def get_completed_session_counts(user_ids: list) -> dict:
    """Batched completed-session counts for many users via the
    fn_completed_session_counts GROUP BY RPC in chunks of 500 user IDs
    (staying below PostgREST's ~1000-row response cap without N+1). Used by the
    admin codes list so its "used" matches enforcement exactly.

    Falls back to per-user count='exact' for any chunk where the RPC fails or
    is absent (pre-migration 098; Lesson 11 — deploy & apply). Returns
    {user_id: completed_count}; users with zero completed sessions are simply
    absent (callers default to 0). Callers that need to separate read failures
    from genuine 0 can read ``result.failed_uids`` (mục 859 Phần E)."""
    counts, failed_uids = get_completed_session_counts_with_status(user_ids)
    return _CompletedSessionCounts(counts, failed_uids)


def get_users_code_summary(user_ids: list) -> dict:
    """BATCHED per-user LIVE access-code summary for the admin users table.

    Mirrors _active_code_rows' sourcing for MANY users in a FIXED number of
    queries (no N+1, regardless of user count):
      - Modern: user_code_assignments(is_active) → access_codes.
      - Legacy used_by fallback ONLY for codes the user has NO assignment row
        for (#442 — an inactive row is a deliberate per-user revoke and must
        never re-grant from the immutable used_by).
    Revoked / locked / expired codes are excluded (not "active"), via the same
    _code_is_live filter the request-time gates use.

    Returns {user_id: {
        "codes":           [{"id","code","code_type"} ...]  # live, newest-first
        "code_count":      int,
        "code_type":       <newest live code's type> | None,   # the column value
        "permissions":     [sorted union across live codes],
        "has_active_code": bool,                                # status: active/inactive
        "lookup_failed":   bool,                                # True if ANY read/chunk failed
    }}. Users with no live code are present with empty/zeroed fields.
    """
    uids = list(dict.fromkeys(str(u) for u in (user_ids or []) if u))
    def _empty_summary(*, lookup_failed: bool) -> dict:
        return {
            u: {
                "codes": [],
                "code_count": 0,
                "code_type": None,
                "permissions": [],
                "has_active_code": False,
                "lookup_failed": lookup_failed,
            }
            for u in uids
        }

    if not uids:
        return {}
    now = datetime.now(timezone.utc)

    active_by_user: dict = {}     # user → [active code_id]
    assigned_pairs: set = set()   # (user, code_id) with ANY row → #442 guard
    code_by_id: dict = {}
    legacy_by_user: dict = {}

    try:
        # 1) all assignment rows for these users (chunked by 100, keyset paged)
        asg = fetch_in_chunks(
            lambda chunk: (
                supabase_admin.table("user_code_assignments")
                .select("id, user_id, code_id, is_active")
                .in_("user_id", chunk)
            ),
            uids,
            chunk_size=100,
            cursor_col="id",
        )
        for r in asg:
            u, cid = r.get("user_id"), r.get("code_id")
            if not u or not cid:
                continue
            assigned_pairs.add((u, cid))
            if r.get("is_active"):
                active_by_user.setdefault(u, []).append(cid)

        # 2) fetch the referenced codes (chunked by 100, keyset paged)
        active_code_ids = sorted({cid for cids in active_by_user.values() for cid in cids})
        if active_code_ids:
            rows = fetch_in_chunks(
                lambda chunk: (
                    supabase_admin.table("access_codes")
                    .select("id, code, code_type, permissions, is_revoked, is_active, expires_at, created_at")
                    .in_("id", chunk)
                ),
                active_code_ids,
                chunk_size=100,
                cursor_col="id",
            )
            for row in rows:
                code_by_id[row["id"]] = row

        # 3) legacy used_by fallback (chunked by 100, keyset paged) — #442-honored
        legacy = fetch_in_chunks(
            lambda chunk: (
                supabase_admin.table("access_codes")
                .select("id, code, code_type, permissions, is_revoked, is_active, expires_at, created_at, used_by")
                .in_("used_by", chunk)
            ),
            uids,
            chunk_size=100,
            cursor_col="id",
        )
        for row in legacy:
            u = row.get("used_by")
            if not u:
                continue
            if (u, row["id"]) in assigned_pairs:   # #442: deliberate revoke → skip
                continue
            legacy_by_user.setdefault(u, []).append(row)
            code_by_id.setdefault(row["id"], row)
    except Exception as e:
        logger.warning("batched access-code summary lookup failed: %s", e)
        return _empty_summary(lookup_failed=True)

    # 4) assemble each user's LIVE, deduped code set
    summary = _empty_summary(lookup_failed=False)
    for u in uids:
        live: dict = {}
        for cid in active_by_user.get(u, []):
            row = code_by_id.get(cid)
            if row and _code_is_live(row, now):
                live[cid] = row
        for row in legacy_by_user.get(u, []):
            if row["id"] in live:
                continue
            if _code_is_live(row, now):
                live[row["id"]] = row
        rows = sorted(
            live.values(), key=lambda r: (r.get("created_at") or ""), reverse=True
        )
        perms: set = set()
        for r in rows:
            for p in (r.get("permissions") or []):
                if isinstance(p, str):
                    perms.add(p)
        summary[u] = {
            # `id` lets the merged users tab target the per-user "Gỡ khỏi mã"
            # action (DELETE /access-codes/{id}/users/{uid}); newest code first.
            "codes": [{"id": r.get("id"), "code": r.get("code"), "code_type": r.get("code_type")} for r in rows],
            "code_count": len(rows),
            "code_type": rows[0].get("code_type") if rows else None,
            "permissions": sorted(perms),
            "has_active_code": bool(rows),
            "lookup_failed": False,
        }
    return summary


def get_user_access_code_permissions(user_id: UUID | str) -> list[str]:
    """Return the union of permissions across every active access code
    the user is associated with.

    Sourcing rule (matches CLAUDE.md):
      Modern: rows in `user_code_assignments` with `is_active=true` →
              join `access_codes` for permissions, filter out revoked
              and inactive codes.
      Legacy: codes where `access_codes.used_by = user_id` AND no row
              exists in user_code_assignments — pre-Sprint W backfill
              left some legacy codes outside the assignment table.
              (Migration 009 backfilled most, but defensive fallback
              keeps the gate honest.)

    Why union instead of any-one-code semantics?
      A user with a Speaking-only code AND a Writing-only code should
      have both. Restricting to "first code" or "newest code" silently
      loses access. Union is the only behaviour that doesn't surprise.

    Returns:
      Sorted, de-duplicated permission list. Empty list if the user has
      no active codes (treat as no-permissions).
    """
    # Sourcing (modern assignments + legacy used_by fallback, with the #442
    # inactive-assignment suppression and live/revoked/expired filtering) lives
    # in _active_code_rows — shared with get_user_total_session_limit so both
    # gates read the exact same set of codes.
    return _permission_union(_active_code_rows(user_id))


async def aget_user_access_code_permissions(user_id: UUID | str) -> list[str]:
    """Async :func:`get_user_access_code_permissions`; with ``USE_ASYNC_DB``
    off the sync function runs in a worker thread."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(get_user_access_code_permissions, user_id)
    return _permission_union(await _aactive_code_rows(user_id))


def _permission_union(rows: list[dict]) -> list[str]:
    permissions: set[str] = set()
    for row in rows:
        for p in row.get("permissions") or []:
            if isinstance(p, str):
                permissions.add(p)
    return sorted(permissions)


def get_user_access_code_permissions_with_status(user_id: UUID | str) -> tuple[list[str], bool]:
    """Same union as :func:`get_user_access_code_permissions`, plus ``unavailable``."""
    rows, failed = _active_code_rows_with_status(user_id)
    return _permission_union(rows), failed


async def aget_user_access_code_permissions_with_status(user_id: UUID | str) -> tuple[list[str], bool]:
    """Async :func:`get_user_access_code_permissions_with_status`."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(get_user_access_code_permissions_with_status, user_id)
    rows, failed = await _aactive_code_rows_with_status(user_id)
    return _permission_union(rows), failed


def _student_has_writing_assignment_with_status(student_id: Optional[UUID | str]) -> tuple[bool, bool]:
    """Returns ``(has_assignment, lookup_failed)``. Gate callers MUST use
    :func:`student_has_writing_assignment` so their bool return stays unchanged."""
    if not student_id:
        return False, False
    try:
        r = (
            supabase_admin.table("writing_assignments")
            .select("id")
            .eq("student_id", str(student_id))
            .limit(1)
            .execute()
        )
        return bool(r.data), False
    except Exception as e:
        logger.warning(
            "writing_assignments existence check failed for student %s: %s",
            student_id, e,
        )
        return False, True


def student_has_writing_assignment(student_id: Optional[UUID | str]) -> bool:
    """WF entitlement bridge: True when the student has ≥1 writing assignment
    (ANY status — incl. graded/delivered, so a finished student keeps access to
    review feedback).

    Rationale: a student who was GIVEN writing must be able to DO it, even if
    the access code they logged in with doesn't carry the `writing` permission
    (e.g. a shared mass code). Additive, implicit grant — never touches
    `code.permissions` (code-wide) and adds no per-user permission row.

    Read LIVE on every gated request (no cache — same TOCTOU discipline as the
    permission lookup), so assigning/un-assigning takes effect on the next
    request. A query failure degrades to False, leaving the code-permission
    path authoritative (fail-closed for the bridge)."""
    return _student_has_writing_assignment_with_status(student_id)[0]


async def _astudent_has_writing_assignment_with_status(student_id: Optional[UUID | str]) -> tuple[bool, bool]:
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(_student_has_writing_assignment_with_status, student_id)
    if not student_id:
        return False, False
    try:
        r = await aexecute(
            lambda db: db.table("writing_assignments")
            .select("id")
            .eq("student_id", str(student_id))
            .limit(1)
        )
        return bool(r.data), False
    except Exception as e:
        logger.warning(
            "writing_assignments existence check failed for student %s: %s",
            student_id, e,
        )
        return False, True


async def astudent_has_writing_assignment(student_id: Optional[UUID | str]) -> bool:
    """Async :func:`student_has_writing_assignment` (same fail-closed False;
    with ``USE_ASYNC_DB`` off the sync function runs in a worker thread)."""
    return (await _astudent_has_writing_assignment_with_status(student_id))[0]


def _student_id_for_user_with_status(
    user_id: Optional[UUID | str],
    account_name: str = "",
) -> tuple[Optional[str], bool]:
    """``(student_id, lookup_failed)``. Gate callers use :func:`student_id_for_user`."""
    if not user_id:
        return None, False
    try:
        from services.student_service import fetch_linked_student
        row = fetch_linked_student(supabase_admin, user_id, account_name)
        return (row["id"] if row else None), False
    except Exception as e:
        logger.warning("student lookup by user_id failed for %s: %s", user_id, e)
        return None, True


def student_id_for_user(
    user_id: Optional[UUID | str],
    account_name: str = "",
) -> Optional[str]:
    """users.id → students.id (reverse of get_student_access_code_permissions'
    mapping). Returns None when no linked student row exists. Lets the writing
    gate resolve a student_id when only the auth user is known.

    ``account_name`` breaks a tie when more than one students row shares the
    user id — the same chooser the class page and the writing dashboard use.
    """
    return _student_id_for_user_with_status(user_id, account_name)[0]


async def _astudent_id_for_user_with_status(
    user_id: Optional[UUID | str],
    account_name: str = "",
) -> tuple[Optional[str], bool]:
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(_student_id_for_user_with_status, user_id, account_name)
    if not user_id:
        return None, False
    try:
        from services.student_service import afetch_linked_student
        row = await afetch_linked_student(user_id, account_name)
        return (row["id"] if row else None), False
    except Exception as e:
        logger.warning("student lookup by user_id failed for %s: %s", user_id, e)
        return None, True


async def astudent_id_for_user(
    user_id: Optional[UUID | str],
    account_name: str = "",
) -> Optional[str]:
    """Async :func:`student_id_for_user` (same None on miss or failure; with
    ``USE_ASYNC_DB`` off the sync function runs in a worker thread)."""
    if not settings.USE_ASYNC_DB:
        return await asyncio.to_thread(student_id_for_user, user_id, account_name)
    return (await _astudent_id_for_user_with_status(user_id, account_name))[0]


def get_student_access_code_permissions(student_id: UUID | str) -> list[str]:
    """Resolve permissions for a Writing-side `students.id`.

    Writing endpoints identify essay ownership via `students.id`, not
    `users.id`. The mapping is `students.user_id` → users.id, populated
    by /activate's Step 6 (see routers/auth.py). When the link is
    missing we return [] — gating treats that as "no permissions",
    which keeps newly-created students.id rows from leaking access
    until /activate completes.
    """
    try:
        result = (
            supabase_admin.table("students")
            .select("user_id")
            .eq("id", str(student_id))
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.warning("students lookup failed for %s: %s", student_id, e)
        return []

    rows = result.data or []
    if not rows:
        return []
    user_id = rows[0].get("user_id")
    if not user_id:
        return []
    return get_user_access_code_permissions(user_id)
