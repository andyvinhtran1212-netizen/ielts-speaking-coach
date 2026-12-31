"""routers.admin.vocab — vocab monitor, enrichment backfill, flashcards, D1 curation and lemma overrides (BACKENDSPLIT-0076 T009).

Cut and pasted unchanged from the former single-file routers/admin.py. The
package re-exports every name; tests patch ``routers.admin``, never this module
(see __init__.py).
"""

import asyncio
import base64
import threading
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import secrets
import time
from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query, Response
from starlette.concurrency import run_in_threadpool
import uuid as _uuid
from typing import Any, Literal, Union
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import text
from config import settings
from database import supabase_admin
from services import class_archive_service, class_membership_service, test_data_visibility
from services.errors import clip_user_value, clip_user_values, new_ref, safe_error

from routers.admin import (  # noqa: E402 — defined above this block in the package
    _actor_id,
    _db_engine,
    logger,
    router,
    require_admin,
)


# ── VOCAB MONITOR ─────────────────────────────────────────────────────────────

@router.get("/vocab/stats")
async def admin_vocab_stats(authorization: str | None = Header(default=None)):
    """Return vocab bank aggregate stats for admin monitoring."""
    await require_admin(authorization)

    def _load():
        failures: list[str] = []

        try:
            fp_res = (
                supabase_admin.table("analytics_events")
                .select("id", count="exact")
                .eq("event_name", "vocab_fp_reported")
                .execute()
            )
            fp_total: int | None = int(fp_res.count or 0)
        except Exception as exc:
            logger.warning("[admin/vocab/stats] fp_reports_total lookup failed: %s", exc)
            fp_total = None
            failures.append("fp_reports_total")

        try:
            bank_res = (
                supabase_admin.table("user_vocabulary")
                .select("id", count="exact")
                .eq("is_archived", False)
                .execute()
            )
            bank_total: int | None = int(bank_res.count or 0)
        except Exception as exc:
            logger.warning("[admin/vocab/stats] vocab_bank_total lookup failed: %s", exc)
            bank_total = None
            failures.append("vocab_bank_total")

        if fp_total is not None and bank_total is not None:
            fp_rate: float | None = round(fp_total / bank_total * 100, 1) if bank_total > 0 else 0.0
        else:
            fp_rate = None

        try:
            flag_res = (
                supabase_admin.table("users")
                .select("id", count="exact")
                .contains("feature_flags", {"vocab_enabled": True})
                .limit(1)
                .execute()
            )
            enabled_count: int | None = int(flag_res.count or 0)
        except Exception as exc:
            logger.warning("[admin/vocab/stats] users_with_vocab_enabled lookup failed: %s", exc)
            enabled_count = None
            failures.append("users_with_vocab_enabled")

        return {
            "fp_reports_total": fp_total,
            "vocab_bank_total": bank_total,
            "fp_rate_percent": fp_rate,
            "users_with_vocab_enabled": enabled_count,
            "failures": failures,
        }

    return await asyncio.to_thread(_load)


class VocabFlagPayload(BaseModel):
    enabled: bool


_USER_FLAG_LOCKS_GUARD = threading.Lock()
_USER_FLAG_LOCKS: dict[str, tuple[threading.Lock, int]] = {}


def _acquire_user_flag_lock(user_id: str) -> threading.Lock:
    """In-process per-user lock for feature_flags read-modify-write (G-3).

    Guarantee holds within a single backend process only (same invariant as 827).
    """
    with _USER_FLAG_LOCKS_GUARD:
        lock, refs = _USER_FLAG_LOCKS.get(user_id, (threading.Lock(), 0))
        _USER_FLAG_LOCKS[user_id] = (lock, refs + 1)
        return lock


def _release_user_flag_lock(user_id: str) -> None:
    with _USER_FLAG_LOCKS_GUARD:
        entry = _USER_FLAG_LOCKS.get(user_id)
        if not entry:
            return
        lock, refs = entry
        if refs <= 1:
            _USER_FLAG_LOCKS.pop(user_id, None)
        else:
            _USER_FLAG_LOCKS[user_id] = (lock, refs - 1)


@router.post("/users/{user_id}/vocab-flag")
async def admin_set_vocab_flag(
    user_id: str,
    payload: VocabFlagPayload,
    authorization: str | None = Header(default=None),
):
    """Toggle vocab_enabled feature flag for a specific user."""
    await require_admin(authorization)
    enabled = payload.enabled

    def _update():
        lock = _acquire_user_flag_lock(user_id)
        try:
            with lock:
                try:
                    user_res = (
                        supabase_admin.table("users")
                        .select("id, feature_flags")
                        .eq("id", user_id)
                        .single()
                        .execute()
                    )
                except Exception as exc:
                    # PC-J225: the driver text is not a user-facing message.
                    logger.warning("[admin] feature-flag user lookup failed: %s", exc.__class__.__name__)
                    raise HTTPException(404, "User not found")

                user_row = user_res.data
                if not user_row:
                    raise HTTPException(404, "User not found")

                flags = dict(user_row.get("feature_flags") or {})
                flags["vocab_enabled"] = enabled

                supabase_admin.table("users").update({"feature_flags": flags}).eq("id", user_id).execute()
        finally:
            _release_user_flag_lock(user_id)

        action = "enabled" if enabled else "disabled"
        logger.info("[admin] vocab flag %s for user %s", action, user_id)
        return {"ok": True, "message": f"Vocab bank {action} for user {user_id}."}

    return await asyncio.to_thread(_update)


# ── VOCAB FLAG BULK (VOCAB-FLAG-BULK-COHORT-1 / #234 / D-257) ────────────────

_BULK_USER_CHUNK = 100
_BULK_COHORT_PAGE_SIZE = 500
_BULK_ALLOWED_ROLES = frozenset({"user", "student"})
_BULK_RECEIPT_TTL_SECONDS = 600
_DEV_BULK_RECEIPT_KEY = secrets.token_bytes(32)
_BULK_CONFLICT_DETAIL = (
    "Danh sách học viên sẽ thay đổi đã thay đổi hoặc bản xem trước đã hết hạn. "
    "Vui lòng xem trước lại."
)

# Single-transaction write-boundary validation + atomic jsonb_set UPDATE.
# Lock order is always cohorts -> student_cohort_memberships -> students -> users
# (each ordered by id in one pass) to prevent deadlocks across concurrent bulk
# runs while blocking concurrent cohort archive, first-membership insert (via
# 337's FOR SHARE guard), membership removal, student archive, role change, or
# flag edits until the batch either commits atomically or rolls back with 409.
_LOCK_ELIGIBLE_COHORTS_SQL = text(
    """
    SELECT c.id::text AS id
      FROM public.cohorts c
     WHERE c.is_active IS TRUE
       AND c.archived_at IS NULL
       AND (
             CAST(:all_cohorts AS boolean)
             OR c.id = ANY(CAST(:cohort_ids AS uuid[]))
           )
     ORDER BY c.id
       FOR NO KEY UPDATE
    """
)

_LOCK_ACTIVE_MEMBERSHIPS_SQL = text(
    """
    SELECT scm.cohort_id::text AS cohort_id, scm.student_id::text AS student_id
      FROM public.student_cohort_memberships scm
     WHERE scm.cohort_id = ANY(CAST(:cohort_ids AS uuid[]))
       AND scm.is_active IS TRUE
     ORDER BY scm.id
       FOR SHARE
    """
)

_LOCK_STUDENTS_SQL = text(
    """
    SELECT s.id::text AS id, s.user_id::text AS user_id
      FROM public.students s
     WHERE (
             s.id = ANY(CAST(:membership_student_ids AS uuid[]))
             OR s.cohort_id = ANY(CAST(:legacy_cohort_ids AS uuid[]))
           )
       AND s.user_id IS NOT NULL
       AND s.archived_at IS NULL
     ORDER BY s.id
       FOR SHARE
    """
)

_LOCK_USERS_SQL = text(
    """
    SELECT u.id::text AS id,
           u.role AS role,
           u.email AS email,
           CASE WHEN jsonb_typeof(u.feature_flags) = 'object'
                THEN COALESCE((u.feature_flags->'vocab_enabled') = 'true'::jsonb, false)
                ELSE false
           END AS vocab_enabled
      FROM public.users u
     WHERE u.id = ANY(CAST(:user_ids AS uuid[]))
     ORDER BY u.id
       FOR NO KEY UPDATE
    """
)

_BATCH_SET_VOCAB_ENABLED_SQL = text(
    """
    UPDATE public.users u
       SET feature_flags = jsonb_set(
             CASE WHEN jsonb_typeof(u.feature_flags) = 'object'
                  THEN u.feature_flags ELSE '{}'::jsonb END,
             '{vocab_enabled}',
             to_jsonb(CAST(:enabled AS boolean)),
             true
           )
     WHERE u.id = ANY(CAST(:user_ids AS uuid[]))
       AND (
             CASE WHEN jsonb_typeof(u.feature_flags) = 'object'
                  THEN COALESCE((u.feature_flags->'vocab_enabled') = 'true'::jsonb, false)
                  ELSE false
             END
           ) IS DISTINCT FROM CAST(:enabled AS boolean)
    RETURNING u.id::text AS id
    """
)


class VocabFlagBulkPayload(BaseModel):
    cohort_ids: list[_uuid.UUID] | Literal["all_cohorts"]
    enabled: bool
    dry_run: bool = True
    expected_count: int | None = Field(default=None, ge=0)
    preview_receipt: str | None = Field(default=None, min_length=1, max_length=1024)

    @model_validator(mode="after")
    def _validate_request(self) -> "VocabFlagBulkPayload":
        if isinstance(self.cohort_ids, list):
            cleaned = list(dict.fromkeys(self.cohort_ids))
            if not cleaned:
                raise ValueError("cohort_ids must not be empty")
            if len(cleaned) > 200:
                raise ValueError("cohort_ids exceeds maximum of 200")
            self.cohort_ids = cleaned
        if not self.dry_run:
            if self.expected_count is None:
                raise ValueError("expected_count is required when dry_run is false")
            if not self.preview_receipt or not self.preview_receipt.strip():
                raise ValueError("preview_receipt is required when dry_run is false")
            self.preview_receipt = self.preview_receipt.strip()
        return self


class VocabFlagBulkDryRunOut(BaseModel):
    targets: int
    already: int
    will_change: int
    no_account: int
    global_enabled: bool
    preview_receipt: str


class VocabFlagBulkWriteOut(BaseModel):
    changed: int
    failed: int


class _BulkPreviewConflict(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class _BulkReceiptKeyUnavailable(RuntimeError):
    """Raised only when the receipt signing key is unavailable in staging/prod."""


def _bulk_receipt_key() -> bytes:
    secret = (settings.SUPABASE_SERVICE_KEY or "").strip()
    if not secret:
        if (settings.ENVIRONMENT or "").lower() in ("production", "staging"):
            raise _BulkReceiptKeyUnavailable("SUPABASE_SERVICE_KEY is not configured")
        return _DEV_BULK_RECEIPT_KEY
    return hmac.new(
        secret.encode("utf-8"),
        b"vocab-flag-bulk-receipt-v1",
        hashlib.sha256,
    ).digest()


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    pad = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode((encoded + pad).encode("ascii"))


def _hash_bulk_cohorts(cohort_ids: list[str] | Literal["all_cohorts"]) -> str:
    canonical = "all_cohorts" if cohort_ids == "all_cohorts" else sorted(cohort_ids)
    encoded = json.dumps(canonical, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _hash_bulk_target_ids(user_ids: list[str]) -> str:
    canonical = "\n".join(sorted(user_ids)).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _mint_bulk_receipt(
    *,
    actor_id: str | None,
    cohort_ids: list[str] | Literal["all_cohorts"],
    enabled: bool,
    target_ids: list[str],
    now: float | None = None,
) -> str:
    issued_at = int(time.time() if now is None else now)
    body = {
        "v": 1,
        "actor": str(actor_id or ""),
        "cohorts_hash": _hash_bulk_cohorts(cohort_ids),
        "enabled": bool(enabled),
        "count": len(target_ids),
        "target_hash": _hash_bulk_target_ids(target_ids),
        "exp": issued_at + _BULK_RECEIPT_TTL_SECONDS,
    }
    payload_bytes = json.dumps(body, separators=(",", ":"), sort_keys=True).encode("utf-8")
    payload_b64 = _b64url_encode(payload_bytes)
    sig = hmac.new(_bulk_receipt_key(), f"v1.{payload_b64}".encode("ascii"), hashlib.sha256).digest()
    return f"v1.{payload_b64}.{_b64url_encode(sig)}"


def _verify_bulk_receipt_claims(
    receipt: str,
    *,
    actor_id: str | None,
    cohort_ids: list[str] | Literal["all_cohorts"],
    enabled: bool,
    expected_count: int,
    now: float | None = None,
) -> dict[str, Any]:
    cleaned = receipt.strip()
    if not cleaned.isascii():
        raise _BulkPreviewConflict("non_ascii_receipt")
    parts = cleaned.split(".")
    if len(parts) != 3 or parts[0] != "v1":
        raise _BulkPreviewConflict("malformed_receipt")
    _, payload_b64, sig_b64 = parts
    try:
        expected_sig = hmac.new(
            _bulk_receipt_key(), f"v1.{payload_b64}".encode("ascii"), hashlib.sha256,
        ).digest()
        sig_ok = hmac.compare_digest(sig_b64, _b64url_encode(expected_sig))
    except (UnicodeEncodeError, TypeError) as exc:
        raise _BulkPreviewConflict("malformed_signature") from exc
    if not sig_ok:
        raise _BulkPreviewConflict("invalid_signature")
    try:
        body = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    except Exception as exc:
        raise _BulkPreviewConflict("unreadable_payload") from exc
    if not isinstance(body, dict) or body.get("v") != 1:
        raise _BulkPreviewConflict("invalid_version")
    current_time = int(time.time() if now is None else now)
    exp = body.get("exp")
    if not isinstance(exp, int) or isinstance(exp, bool) or exp <= current_time:
        raise _BulkPreviewConflict("expired_receipt")
    if body.get("actor") != str(actor_id or ""):
        raise _BulkPreviewConflict("actor_mismatch")
    if not hmac.compare_digest(str(body.get("cohorts_hash") or ""), _hash_bulk_cohorts(cohort_ids)):
        raise _BulkPreviewConflict("cohorts_mismatch")
    if body.get("enabled") is not bool(enabled):
        raise _BulkPreviewConflict("operation_mismatch")
    if body.get("count") != expected_count or isinstance(body.get("count"), bool):
        raise _BulkPreviewConflict("count_mismatch")
    target_hash = body.get("target_hash")
    if not isinstance(target_hash, str) or len(target_hash) != 64:
        raise _BulkPreviewConflict("invalid_target_hash")
    return body


async def _apply_bulk_vocab_in_transaction(
    *,
    cohort_ids: list[str] | Literal["all_cohorts"],
    enabled: bool,
    expected_count: int,
    expected_target_hash: str,
    receipt_exp: int,
    engine: Any | None = None,
) -> int:
    """Re-verify cohort/membership/student/user eligibility and apply jsonb_set
    inside ONE PostgreSQL transaction.

    Raises ``_BulkPreviewConflict`` before committing on any stale/expired/
    out-of-scope change set so the transaction rolls back with zero writes.
    """
    db_engine = _db_engine if engine is None else engine
    if db_engine is None:
        raise RuntimeError("DATABASE_URL is not configured")

    all_cohorts = cohort_ids == "all_cohorts"
    cohort_uuid_params = [] if all_cohorts else [_uuid.UUID(cid) for cid in cohort_ids]

    async with db_engine.begin() as conn:
        cohort_rows = (
            await conn.execute(
                _LOCK_ELIGIBLE_COHORTS_SQL,
                {"all_cohorts": all_cohorts, "cohort_ids": cohort_uuid_params},
            )
        ).all()
        active_cohort_ids = list(dict.fromkeys(str(r[0]) for r in cohort_rows if r and r[0]))

        candidate_user_ids: dict[str, None] = {}
        if active_cohort_ids:
            active_cohort_uuids = [_uuid.UUID(cid) for cid in active_cohort_ids]
            membership_rows = (
                await conn.execute(
                    _LOCK_ACTIVE_MEMBERSHIPS_SQL,
                    {"cohort_ids": active_cohort_uuids},
                )
            ).all()
            cohorts_with_memberships = {
                str(r[0]) for r in membership_rows if r and r[0]
            }
            membership_student_ids = list(dict.fromkeys(
                str(r[1]) for r in membership_rows if r and r[1]
            ))

            legacy_cohort_ids = [
                cid for cid in active_cohort_ids if cid not in cohorts_with_memberships
            ]
            if membership_student_ids or legacy_cohort_ids:
                student_rows = (
                    await conn.execute(
                        _LOCK_STUDENTS_SQL,
                        {
                            "membership_student_ids": [_uuid.UUID(sid) for sid in membership_student_ids],
                            "legacy_cohort_ids": [_uuid.UUID(cid) for cid in legacy_cohort_ids],
                        },
                    )
                ).all()
                for r in student_rows:
                    if r and r[1]:
                        candidate_user_ids.setdefault(str(r[1]), None)

        to_change: list[str] = []
        if candidate_user_ids:
            user_rows = (
                await conn.execute(
                    _LOCK_USERS_SQL,
                    {"user_ids": [_uuid.UUID(uid) for uid in candidate_user_ids]},
                )
            ).all()
            found_users = {str(r[0]): r for r in user_rows if r and r[0]}
            for uid in candidate_user_ids:
                row = found_users.get(uid)
                if row is None:
                    continue
                role = str(row[1] or "").strip().lower()
                if role not in _BULK_ALLOWED_ROLES:
                    continue
                if test_data_visibility.is_test_email(row[2]):
                    continue
                current = row[3] is True
                if current != enabled:
                    to_change.append(uid)

        if int(time.time()) >= receipt_exp:
            raise _BulkPreviewConflict("expired_at_write_boundary")
        if len(to_change) != expected_count or not hmac.compare_digest(
            expected_target_hash,
            _hash_bulk_target_ids(to_change),
        ):
            raise _BulkPreviewConflict("stale_change_set")

        if not to_change:
            return 0

        updated_rows = (
            await conn.execute(
                _BATCH_SET_VOCAB_ENABLED_SQL,
                {
                    "user_ids": [_uuid.UUID(uid) for uid in to_change],
                    "enabled": enabled,
                },
            )
        ).all()
        updated_ids = {str(r[0]) for r in updated_rows if r and r[0]}
        if updated_ids != set(to_change):
            raise _BulkPreviewConflict("update_count_mismatch")
        return len(updated_ids)


def _fetch_bulk_cohorts(db, cohort_ids: list[str] | Literal["all_cohorts"]) -> list[str]:
    rows: list[dict] = []
    if cohort_ids == "all_cohorts":
        offset = 0
        while True:
            page = (
                db.table("cohorts")
                .select("id, is_active, archived_at")
                .eq("is_active", True)
                .order("id")
                .range(offset, offset + _BULK_COHORT_PAGE_SIZE - 1)
                .execute()
                .data
            ) or []
            rows.extend(page)
            if len(page) < _BULK_COHORT_PAGE_SIZE:
                break
            offset += _BULK_COHORT_PAGE_SIZE
    else:
        for offset in range(0, len(cohort_ids), _BULK_USER_CHUNK):
            chunk = cohort_ids[offset:offset + _BULK_USER_CHUNK]
            rows.extend(
                (
                    db.table("cohorts")
                    .select("id, is_active, archived_at")
                    .eq("is_active", True)
                    .in_("id", chunk)
                    .order("id")
                    .execute()
                    .data
                )
                or []
            )
    return list(dict.fromkeys(
        str(row["id"])
        for row in rows
        if (
            isinstance(row, dict)
            and row.get("id")
            and row.get("is_active") is not False
            and not class_archive_service.is_cohort_archived(row)
        )
    ))


def _resolve_bulk_vocab_targets(
    db, cohort_ids: list[str] | Literal["all_cohorts"], enabled: bool,
) -> tuple[dict[str, int], list[str]]:
    resolved_cohorts = _fetch_bulk_cohorts(db, cohort_ids)
    no_account_students: set[str] = set()
    candidate_user_ids: dict[str, None] = {}
    for cid in resolved_cohorts:
        students = class_membership_service.active_students_for_cohort(
            db, cid, columns="id, user_id, archived_at",
        )
        for student in students:
            if not isinstance(student, dict):
                continue
            if student.get("archived_at") is not None:
                continue
            uid = str(student.get("user_id") or "").strip()
            if not uid:
                sid = str(student.get("id") or "")
                if sid:
                    no_account_students.add(sid)
                continue
            candidate_user_ids.setdefault(uid, None)

    user_ids = list(candidate_user_ids.keys())
    found_users: dict[str, dict] = {}
    for offset in range(0, len(user_ids), _BULK_USER_CHUNK):
        chunk = user_ids[offset:offset + _BULK_USER_CHUNK]
        rows = (
            db.table("users")
            .select("id, role, email, feature_flags")
            .in_("id", chunk)
            .execute()
            .data
        ) or []
        for row in rows:
            if isinstance(row, dict) and row.get("id"):
                found_users[str(row["id"])] = row

    missing_account = 0
    already = 0
    to_change: list[str] = []
    for uid in user_ids:
        user_row = found_users.get(uid)
        if user_row is None:
            missing_account += 1
            continue
        role = str(user_row.get("role") or "").strip().lower()
        if role not in _BULK_ALLOWED_ROLES:
            continue
        if test_data_visibility.is_test_email(user_row.get("email")):
            continue
        flags = user_row.get("feature_flags")
        current = isinstance(flags, dict) and flags.get("vocab_enabled") is True
        if current == enabled:
            already += 1
        else:
            to_change.append(uid)

    counts = {
        "targets": already + len(to_change),
        "already": already,
        "will_change": len(to_change),
        "no_account": len(no_account_students) + missing_account,
    }
    return counts, to_change


def _bulk_vocab_flag_dry_run_sync(
    admin_id: str | None,
    cohort_ids: list[str] | Literal["all_cohorts"],
    enabled: bool,
) -> dict[str, Any]:
    counts, to_change = _resolve_bulk_vocab_targets(supabase_admin, cohort_ids, enabled)
    receipt = _mint_bulk_receipt(
        actor_id=admin_id,
        cohort_ids=cohort_ids,
        enabled=enabled,
        target_ids=to_change,
    )
    logger.info(
        "[admin] vocab flag bulk dry_run enabled=%s targets=%d already=%d will_change=%d no_account=%d",
        enabled, counts["targets"], counts["already"], counts["will_change"], counts["no_account"],
    )
    return {
        **counts,
        "global_enabled": bool(settings.VOCAB_BANK_FEATURE_FLAG_ENABLED),
        "preview_receipt": receipt,
    }


def _write_bulk_vocab_audit_sync(
    admin_id: str | None,
    cohort_ids: list[str] | Literal["all_cohorts"],
    enabled: bool,
    changed: int,
    failed: int,
) -> None:
    try:
        supabase_admin.table("governance_audit").insert({
            "action": "vocab_flag_bulk",
            "admin_id": admin_id,
            "detail": json.dumps(
                {
                    "enabled": enabled,
                    "cohort_ids": cohort_ids,
                    "changed": changed,
                    "failed": failed,
                },
                ensure_ascii=False,
                sort_keys=True,
            ),
        }).execute()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] vocab flag bulk audit write failed: %s", exc.__class__.__name__)


@router.post(
    "/vocab/flag-bulk",
    response_model=Union[VocabFlagBulkDryRunOut, VocabFlagBulkWriteOut],
)
async def admin_set_vocab_flag_bulk(
    payload: VocabFlagBulkPayload,
    authorization: str | None = Header(default=None),
):
    """Preview or bulk-toggle vocab_enabled for active learners across cohorts."""
    admin = await require_admin(authorization)
    admin_id = _actor_id(admin)
    cohort_arg: list[str] | Literal["all_cohorts"] = (
        payload.cohort_ids
        if payload.cohort_ids == "all_cohorts"
        else [str(cid) for cid in payload.cohort_ids]
    )
    if payload.dry_run:
        try:
            return await asyncio.to_thread(
                _bulk_vocab_flag_dry_run_sync, admin_id, cohort_arg, payload.enabled,
            )
        except _BulkReceiptKeyUnavailable as exc:
            logger.warning("[admin] vocab flag bulk preview unavailable: %s", exc.__class__.__name__)
            raise HTTPException(
                503,
                "Chưa cấu hình khóa xác nhận bản xem trước, thử lại sau.",
            ) from None

    expected_count = int(payload.expected_count)
    try:
        claims = _verify_bulk_receipt_claims(
            payload.preview_receipt or "",
            actor_id=admin_id,
            cohort_ids=cohort_arg,
            enabled=payload.enabled,
            expected_count=expected_count,
        )
    except _BulkPreviewConflict as conflict:
        logger.info("[admin] vocab flag bulk preview rejected: %s", conflict.reason)
        raise HTTPException(409, _BULK_CONFLICT_DETAIL) from None
    except _BulkReceiptKeyUnavailable as exc:
        logger.warning("[admin] vocab flag bulk receipt key unavailable: %s", exc.__class__.__name__)
        raise HTTPException(
            503,
            "Chưa cấu hình khóa xác nhận bản xem trước, thử lại sau.",
        ) from None

    if _db_engine is None:
        logger.warning("[admin] vocab flag bulk atomic db engine unavailable")
        raise HTTPException(
            503,
            "Chưa cấu hình kết nối cơ sở dữ liệu để cập nhật hàng loạt, thử lại sau.",
        )

    try:
        changed = await _apply_bulk_vocab_in_transaction(
            cohort_ids=cohort_arg,
            enabled=payload.enabled,
            expected_count=expected_count,
            expected_target_hash=str(claims["target_hash"]),
            receipt_exp=int(claims["exp"]),
        )
    except _BulkPreviewConflict as conflict:
        logger.info("[admin] vocab flag bulk rolled back: %s", conflict.reason)
        raise HTTPException(409, _BULK_CONFLICT_DETAIL) from None
    except Exception as exc:  # noqa: BLE001
        logger.warning("[admin] vocab flag bulk transaction failed: %s", exc.__class__.__name__)
        raise HTTPException(
            503,
            "Chưa cập nhật được hàng loạt, đã hoàn tác toàn bộ. Thử lại sau.",
        ) from None

    failed = 0
    await asyncio.to_thread(
        _write_bulk_vocab_audit_sync, admin_id, cohort_arg, payload.enabled, changed, failed,
    )
    logger.info(
        "[admin] vocab flag bulk applied enabled=%s changed=%d failed=%d",
        payload.enabled, changed, failed,
    )
    return {"changed": changed, "failed": failed}


# ── POST /admin/vocab/backfill-enrichment ─────────────────────────────────────
#
# Phase D Wave 2 rich-content backfill.  Fills user_vocabulary.ipa,
# example_sentence, definition_vi and definition_en for rows where any of
# them is empty.  Uses the same Gemini batch service that the inline Phase B
# extractor uses, so the prompt + validation stays in one place.
#
# Implementation notes:
# - BackgroundTasks because the job can take 10-30s for ~100 cards (one
#   Gemini call per chunk of 10) and we don't want to block the admin's
#   browser.
# - Dedup by lower(headword) before calling Gemini — multiple users share
#   the same word frequently and we don't want to pay per duplicate.
# - service-role admin client is required: we UPDATE across many user_ids
#   in one job, so an RLS-scoped client wouldn't work.  This is the same
#   posture as the existing admin endpoints.
# - Cost estimate is conservative — Gemini Flash list pricing puts a chunk
#   of 10 enrichments around $0.0005, so 100 cards (10 chunks) ≈ $0.005;
#   the prompt's $0.10-0.15 figure is for cards-with-duplicates pre-dedup.
# - INACTIVEWRITE-0035 follow-up (owner decision 2026-10-28): one owner can
#   contribute at most _BACKFILL_MAX_ROWS_PER_OWNER rows per run, and rows of
#   owners whose users.is_active is false, NULL or missing are skipped, so
#   neither a single account's headwords nor an inactive account's can fill
#   the paid Gemini batch. The candidate scan pages past skipped rows; it is
#   bounded by _BACKFILL_SCAN_MAX_PAGES.
# - Fill-empty-only (owner decision 2026-10-28 15:07): a column is written
#   only when it is NULL, empty or whitespace; an existing value is never
#   overwritten.  Each write is a separate UPDATE guarded by the same
#   emptiness filter, so a value the learner saves between the scan and the
#   write is not overwritten either.  `dry_run=true` lists, per row, the
#   columns that would be filled, without calling Gemini or writing.

_BACKFILL_MAX_ROWS_PER_OWNER = 50
_BACKFILL_SCAN_PAGE_SIZE = 500
_BACKFILL_SCAN_MAX_PAGES = 20
_BACKFILL_OWNER_LOOKUP_CHUNK = 100
# Every column the enricher fills; the enricher's keys use the same names.
_BACKFILL_FIELDS = ("ipa", "example_sentence", "definition_vi", "definition_en")


def _backfill_empty_filter(col: str) -> str:
    """PostgREST or-filter for "NULL, empty or whitespace-only"."""
    return f"{col}.is.null,{col}.match.^\\s*$"


def _backfill_is_empty(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _backfill_empty_fields(row: dict) -> list[str]:
    """The enriched columns this row may receive, in _BACKFILL_FIELDS order."""
    return [c for c in _BACKFILL_FIELDS if _backfill_is_empty(row.get(c))]


def _backfill_select_candidates(job_id: str, limit: int) -> list[dict]:
    """Pick up to `limit` enrichment candidates, at most
    _BACKFILL_MAX_ROWS_PER_OWNER per owner, active owners only.

    Raises on any query failure: the caller then aborts the run before any
    Gemini call (an unverified owner must not be enriched).
    """
    selected: list[dict] = []
    per_owner: dict[str, int] = {}
    owner_active: dict[str, bool] = {}
    skipped_inactive = 0
    skipped_over_cap = 0

    for page in range(_BACKFILL_SCAN_MAX_PAGES):
        start = page * _BACKFILL_SCAN_PAGE_SIZE
        # Day 1 dogfood: idioms + multi-word phrases were arriving with
        # NULL definition_vi from the extractor.  Widen the candidate query
        # so we re-enrich rows whose definitions are missing too — Gemini
        # now generates Vietnamese + English glosses alongside IPA/example.
        batch = (
            supabase_admin.table("user_vocabulary")
            .select("id, headword, user_id, " + ", ".join(_BACKFILL_FIELDS))
            .eq("is_archived", False)
            .or_(",".join(_backfill_empty_filter(c) for c in _BACKFILL_FIELDS))
            .order("id")
            .range(start, start + _BACKFILL_SCAN_PAGE_SIZE - 1)
            .execute()
        ).data or []

        unknown = sorted({
            str(r["user_id"]) for r in batch
            if r.get("user_id") and str(r["user_id"]) not in owner_active
        })
        for i in range(0, len(unknown), _BACKFILL_OWNER_LOOKUP_CHUNK):
            chunk = unknown[i:i + _BACKFILL_OWNER_LOOKUP_CHUNK]
            users = (
                supabase_admin.table("users")
                .select("id, is_active")
                .in_("id", chunk)
                .execute()
            ).data or []
            found = {str(u["id"]): u.get("is_active") is True for u in users}
            for uid in chunk:
                # Missing row or NULL is inactive (activation_gate.lookup_is_active).
                owner_active[uid] = found.get(uid, False)

        for r in batch:
            if not _backfill_empty_fields(r):
                continue  # Nothing to fill; never re-enrich a complete row.
            uid = str(r.get("user_id") or "")
            if not owner_active.get(uid, False):
                skipped_inactive += 1
                continue
            if per_owner.get(uid, 0) >= _BACKFILL_MAX_ROWS_PER_OWNER:
                skipped_over_cap += 1
                continue
            per_owner[uid] = per_owner.get(uid, 0) + 1
            selected.append(r)
            if len(selected) >= limit:
                break

        if len(selected) >= limit or len(batch) < _BACKFILL_SCAN_PAGE_SIZE:
            break

    logger.info(
        "[backfill %s] selected %d rows from %d owners "
        "(skipped %d inactive-owner rows, %d over the %d-per-owner cap)",
        job_id, len(selected), len(per_owner),
        skipped_inactive, skipped_over_cap, _BACKFILL_MAX_ROWS_PER_OWNER,
    )
    return selected


def _backfill_dry_run(job_id: str, limit: int) -> dict:
    """Report the rows a real run would pick and, per row, the columns it
    would fill.  No Gemini call and no write.  Raises when the candidate
    query fails, so the caller can fail visibly.

    A listed column is filled only if Gemini returns a valid value for it
    (definitions are best-effort), so a real run can fill fewer.
    """
    rows = _backfill_select_candidates(job_id, limit)
    out = []
    for r in rows:
        would_fill = _backfill_empty_fields(r)
        logger.info(
            "[backfill %s] dry-run row=%s headword=%r would fill: %s",
            job_id, r["id"], r.get("headword"), ", ".join(would_fill),
        )
        out.append({
            "id":         r["id"],
            "user_id":    r.get("user_id"),
            "headword":   r.get("headword"),
            "would_fill": would_fill,
        })
    column_counts = {
        c: sum(c in row["would_fill"] for row in out) for c in _BACKFILL_FIELDS
    }
    logger.info(
        "[backfill %s] dry-run: %d rows, columns that would be filled: %s",
        job_id, len(out), column_counts,
    )
    return {"rows": out, "column_counts": column_counts}


def _backfill_run(job_id: str, limit: int) -> None:
    """
    Background task: enrich up to `limit` user_vocabulary rows with an empty
    IPA, example_sentence, definition_vi or definition_en, filling only the
    empty columns.  Runs synchronously inside FastAPI's BG worker — no
    asyncio dependencies, all Supabase calls are blocking.
    """
    from services.rate_limit import PaidAIQuotaRefused
    from services.vocab_enrichment import enrich_vocabulary_batch, VocabEnrichmentError

    try:
        rows = _backfill_select_candidates(job_id, limit)
    except Exception as e:
        logger.error("[backfill %s] candidate query failed: %s", job_id, e)
        return

    if not rows:
        logger.info("[backfill %s] no rows to enrich", job_id)
        return

    # Group rows by lower(headword) so one Gemini call per unique word
    # back-fills every row that shares it (across users).
    by_word: dict[str, list[dict]] = {}
    for r in rows:
        key = (r.get("headword") or "").strip().lower()
        if not key:
            continue
        by_word.setdefault(key, []).append(r)

    unique_words = list(by_word.keys())
    logger.info(
        "[backfill %s] enriching %d unique headwords across %d rows",
        job_id, len(unique_words), len(rows),
    )

    try:
        enrichments = enrich_vocabulary_batch(unique_words)
    except VocabEnrichmentError as e:
        logger.error("[backfill %s] all chunks failed: %s", job_id, e)
        return
    except PaidAIQuotaRefused:
        logger.warning("[backfill %s] stopped: AI_KILL_SWITCH is on, no row changed", job_id)
        return

    enrich_map = {e["headword"].lower(): e for e in enrichments}

    updated = 0
    for low, group_rows in by_word.items():
        e = enrich_map.get(low)
        if not e:
            continue  # Word didn't make it through Gemini's validation.
        for row in group_rows:
            filled: list[str] = []
            kept: list[str] = []
            for col in _backfill_empty_fields(row):
                value = e.get(col)
                if _backfill_is_empty(value):
                    continue  # Gemini gave nothing usable; leave it empty.
                try:
                    res = (
                        supabase_admin.table("user_vocabulary")
                        .update({col: value})
                        .eq("id", row["id"])
                        .or_(_backfill_empty_filter(col))
                        .execute()
                    )
                except Exception as upd_err:
                    logger.warning(
                        "[backfill %s] update failed for row=%s column=%s: %s",
                        job_id, row["id"], col, upd_err,
                    )
                    continue
                # No row back = the column got a value after the scan; kept.
                (filled if res.data else kept).append(col)
            if kept:
                logger.info(
                    "[backfill %s] row=%s kept values written since the scan: %s",
                    job_id, row["id"], ", ".join(kept),
                )
            if filled:
                logger.info(
                    "[backfill %s] row=%s filled: %s",
                    job_id, row["id"], ", ".join(filled),
                )
                updated += 1

    logger.info(
        "[backfill %s] done: enriched %d unique words → updated %d/%d rows",
        job_id, len(enrich_map), updated, len(rows),
    )


@router.post("/vocab/backfill-enrichment")
async def backfill_vocab_enrichment(
    background_tasks: BackgroundTasks,
    limit: int = Query(default=100, ge=1, le=500),
    dry_run: bool = Query(default=False),
    authorization: str | None = Header(default=None),
):
    """
    Trigger a background job that enriches user_vocabulary rows with an
    empty `ipa`, `example_sentence`, `definition_vi` or `definition_en`
    (i.e. rows that pre-date migration 029 or whose Gemini call failed
    during Phase B extraction).  Only columns that are NULL, empty or
    whitespace are filled; existing values are never overwritten.

    `dry_run=true` runs the same row selection synchronously and returns,
    per row, the columns that would be filled.  It calls no model and
    writes nothing.

    Caps at 500/call so an admin can't accidentally fan out across the
    whole bank in one click.  Within a call, one owner contributes at most
    50 rows and inactive owners are skipped (INACTIVEWRITE-0035 follow-up).  Re-run the endpoint to process the next
    batch — the WHERE clause naturally moves forward as rows get filled.

    Cost estimate is best-effort: Gemini Flash batch is ~$0.0005 per
    chunk of 10 unique words.
    """
    await require_admin(authorization)
    job_id = _uuid.uuid4().hex[:12]
    if dry_run:
        try:
            plan = await run_in_threadpool(_backfill_dry_run, job_id, limit)
        except Exception as e:
            logger.error("[backfill %s] dry-run candidate query failed: %s", job_id, e)
            raise HTTPException(status_code=503, detail="Backfill dry-run could not read candidates.")
        return {
            "job_id":        job_id,
            "status":        "dry_run",
            "limit":         limit,
            "row_count":     len(plan["rows"]),
            "column_counts": plan["column_counts"],
            "rows":          plan["rows"],
            "note": "No model call and no write. A listed column is filled only if Gemini returns a valid value for it.",
        }
    background_tasks.add_task(_backfill_run, job_id, limit)
    estimated_cost_usd = round((max(1, limit) / 10) * 0.0005, 4)
    return {
        "job_id":             job_id,
        "status":             "queued",
        "limit":              limit,
        "estimated_cost_usd": estimated_cost_usd,
        "note": "Tail Railway logs for '[backfill <job_id>]' to track progress.",
    }


# ── GET /admin/flashcards/stats ────────────────────────────────────────────────
#
# Phase 2.5 dogfood support: aggregate flashcard usage metrics for SRS
# validation.  Read-only; uses service-role supabase_admin so no per-user
# RLS scoping (admin-only endpoint anyway).
#
# Schema notes (verified against migrations 025/026/027):
# - flashcard_review_log: per-review audit row, columns
#   (id, user_id, vocabulary_id, rating, reviewed_at).  NOT created_at — the
#   column name is reviewed_at; using the wrong name would 400 silently
#   under PostgREST.
# - flashcard_reviews: latest SRS state per (user_id, vocabulary_id) pair
#   — id, ease_factor REAL [1.3..3.0], interval_days INT, lapse_count INT.
# - Auto-stacks (All / Recent / Needs review) are virtual; total stack
#   count comes from flashcard_stacks (manual stacks only).

_FC_PAGE_SIZE = 1000


def _fc_safe_count(table: str, source: str, partial: list[str]) -> int | None:
    """Return an exact row count, or None while recording `source` in `partial`."""
    try:
        res = (
            supabase_admin.table(table)
            .select("id", count="exact")
            .limit(0)
            .execute()
        )
        return int(res.count or 0)
    except Exception as exc:
        logger.error("[admin/flashcards/stats] partial fetch failed: source=%s: %s", source, exc)
        partial.append(source)
        return None


def _fc_fetch_review_log_window(
    cutoff_iso: str,
    snapshot_to: str,
    partial: list[str],
) -> list[dict] | None:
    """Read `flashcard_review_log` over [cutoff_iso, snapshot_to] with keyset paging.

    Mirrors ``routers.admin_overview._safe_reading_attempt_window``: freezes the
    upper bound and advances by ``(reviewed_at, id)``.  Any page error or stalled
    cursor discards the partial slice and marks ``"review_log"`` in ``partial``.
    """
    rows: list[dict] = []
    cursor_reviewed_at: str | None = None
    cursor_id: str | None = None
    try:
        while True:
            query = (
                supabase_admin.table("flashcard_review_log")
                .select("id, user_id, vocabulary_id, rating, reviewed_at")
                .gte("reviewed_at", cutoff_iso)
                .lte("reviewed_at", snapshot_to)
            )
            if cursor_reviewed_at is not None and cursor_id is not None:
                query = query.or_(
                    f"reviewed_at.gt.{cursor_reviewed_at},"
                    f"and(reviewed_at.eq.{cursor_reviewed_at},id.gt.{cursor_id})"
                )
            batch = (
                query.order("reviewed_at")
                .order("id")
                .limit(_FC_PAGE_SIZE)
                .execute()
                .data
                or []
            )
            if not batch:
                return rows
            rows.extend(batch)
            if len(batch) < _FC_PAGE_SIZE:
                return rows
            next_reviewed_at = batch[-1].get("reviewed_at")
            next_id = batch[-1].get("id")
            if not next_reviewed_at or not next_id or (
                next_reviewed_at == cursor_reviewed_at and str(next_id) == cursor_id
            ):
                raise ValueError("flashcard_review_log pagination cursor did not advance")
            cursor_reviewed_at = next_reviewed_at
            cursor_id = str(next_id)
    except Exception as exc:
        logger.error("[admin/flashcards/stats] partial fetch failed: source=review_log: %s", exc)
        partial.append("review_log")
        return None


def _fc_fetch_reviews(partial: list[str]) -> list[dict] | None:
    """Read `flashcard_reviews` once with keyset paging on ``id``.

    Any page error or stalled cursor discards the partial slice and marks
    ``"reviews"`` in ``partial`` so truncated aggregates are never returned.
    """
    rows: list[dict] = []
    cursor_id: str | None = None
    try:
        while True:
            query = (
                supabase_admin.table("flashcard_reviews")
                .select("id, user_id, review_count, ease_factor, interval_days, lapse_count")
            )
            if cursor_id is not None:
                query = query.gt("id", cursor_id)
            batch = (
                query.order("id")
                .limit(_FC_PAGE_SIZE)
                .execute()
                .data
                or []
            )
            if not batch:
                return rows
            rows.extend(batch)
            if len(batch) < _FC_PAGE_SIZE:
                return rows
            next_id = batch[-1].get("id")
            if not next_id or str(next_id) == cursor_id:
                raise ValueError("flashcard_reviews pagination cursor did not advance")
            cursor_id = str(next_id)
    except Exception as exc:
        logger.error("[admin/flashcards/stats] partial fetch failed: source=reviews: %s", exc)
        partial.append("reviews")
        return None


def _fc_compute_all(cutoff_iso: str, days: int) -> dict:
    """Compute all flashcard admin stats with one keyset-paged read per table.

    Freezes ``snapshot_to = now()`` once for both the review-log query and the
    timeseries buckets.  Because PostgREST scans use keyset cursors without a
    repeatable-read snapshot, a concurrent INSERT whose ``id`` sorts before the
    current cursor may be missed — these admin metrics are approximate.

    Failures are tracked per source in ``partial`` (``"stacks_count"``,
    ``"cards_count"``, ``"reviews"``, ``"review_log"``).  Only fields derived
    from a failing source become ``None``; fields from healthy sources in the
    same JSON block keep their real values.
    """
    from collections import Counter as _Counter, defaultdict as _defaultdict

    now = datetime.now(timezone.utc)
    snapshot_to = now.isoformat()
    partial: list[str] = []

    total_manual_stacks = _fc_safe_count("flashcard_stacks", "stacks_count", partial)
    total_cards_in_manual_stacks = _fc_safe_count("flashcard_cards", "cards_count", partial)
    reviews_data = _fc_fetch_reviews(partial)
    log_data = _fc_fetch_review_log_window(cutoff_iso, snapshot_to, partial)

    if reviews_data is None:
        unique_users = None
        total_reviews = None
        avg_ease = None
        cards_mastered = None
        cards_lapsed = None
    else:
        unique_users = len({r["user_id"] for r in reviews_data if r.get("user_id")})
        total_reviews = sum(int(r.get("review_count") or 0) for r in reviews_data)
        if reviews_data:
            avg_ease = round(
                sum(float(r.get("ease_factor") or 0) for r in reviews_data) / len(reviews_data),
                2,
            )
            cards_mastered = sum(1 for r in reviews_data if (r.get("interval_days") or 0) > 30)
            cards_lapsed = sum(1 for r in reviews_data if (r.get("lapse_count") or 0) > 0)
        else:
            avg_ease = 0.0
            cards_mastered = 0
            cards_lapsed = 0

    headword_lookup_failed = False
    if log_data is None:
        rating_dist = None
        rating_total = None
        avg_reviews_per_user = None
        avg_dau = None
        top_words = None
        series = None
    else:
        ratings = [r["rating"] for r in log_data if r.get("rating")]
        rating_total = len(ratings)
        if rating_total == 0:
            rating_dist = {"again": 0.0, "hard": 0.0, "good": 0.0, "easy": 0.0}
        else:
            c = _Counter(ratings)
            # Round each separately, then absorb rounding drift in the largest
            # bucket so the four percentages always sum to exactly 100.0.
            raw = {k: (c.get(k, 0) / rating_total) * 100 for k in ("again", "hard", "good", "easy")}
            rating_dist = {k: round(v, 1) for k, v in raw.items()}
            drift = round(100.0 - sum(rating_dist.values()), 1)
            if drift:
                biggest = max(rating_dist, key=rating_dist.get)
                rating_dist[biggest] = round(rating_dist[biggest] + drift, 1)

        from services.study_day import VN_TZ, parse_utc, vn_now

        today = vn_now(now).date()
        week_ago_dt = now - timedelta(days=7)
        week_logs = [
            l for l in log_data
            if (parsed := parse_utc(l.get("reviewed_at"))) is not None and parsed >= week_ago_dt
        ]
        week_users = {l["user_id"] for l in week_logs if l.get("user_id")}
        avg_reviews_per_user = (
            round(len(week_logs) / len(week_users), 1) if week_users else 0.0
        )

        # Daily Active Users averaged across the period, grouped by Vietnam study day
        # (Asia/Ho_Chi_Minh, UTC+7) so 00:00–07:00 VN lands on today's column.
        dau_map: dict[str, set[str]] = _defaultdict(set)
        daily_counts: dict[str, int] = _defaultdict(int)
        for log in log_data:
            parsed = parse_utc(log.get("reviewed_at"))
            uid = log.get("user_id")
            if parsed is not None:
                day_key = parsed.astimezone(VN_TZ).date().isoformat()
                daily_counts[day_key] += 1
                if uid:
                    dau_map[day_key].add(uid)
        avg_dau = (
            round(sum(len(u) for u in dau_map.values()) / len(dau_map), 1) if dau_map else 0.0
        )

        # Top 10 most-reviewed vocab in the period.
        word_counts = _Counter(l["vocabulary_id"] for l in log_data if l.get("vocabulary_id"))
        top_pairs = word_counts.most_common(10)
        top_vocab_ids = [vid for vid, _ in top_pairs]

        if top_vocab_ids:
            try:
                vocab_res = (
                    supabase_admin.table("user_vocabulary")
                    .select("id, headword")
                    .in_("id", top_vocab_ids)
                    .execute()
                )
                vocab_map = {v["id"]: v.get("headword") for v in (vocab_res.data or [])}
            except Exception as exc:
                logger.warning("[admin/flashcards/stats] top-words headword lookup failed: %s", exc)
                vocab_map = {}
                headword_lookup_failed = True
            top_words = [
                {
                    "headword": (None if headword_lookup_failed and vid not in vocab_map else (vocab_map.get(vid) or "(unknown)")),
                    "headword_lookup_failed": headword_lookup_failed and vid not in vocab_map,
                    "review_count": cnt,
                }
                for vid, cnt in top_pairs
            ]
        else:
            top_words = []

        series = []
        for i in range(days, -1, -1):
            d = (today - timedelta(days=i)).isoformat()
            series.append({"date": d, "reviews": int(daily_counts.get(d, 0))})

    return {
        "stats": {
            "activity": {
                "total_manual_stacks":          total_manual_stacks,
                "total_cards_in_manual_stacks": total_cards_in_manual_stacks,
                "total_active_users":           unique_users,
                "total_reviews_all_time":       total_reviews,
            },
            "srs_health": {
                "rating_distribution_percent":  rating_dist,
                "rating_total_count":           rating_total,
                "avg_ease_factor":              avg_ease,
                "cards_mastered_30plus_days":   cards_mastered,
                "cards_with_lapses":            cards_lapsed,
            },
            "engagement": {
                "avg_reviews_per_user_last_7_days": avg_reviews_per_user,
                "avg_dau_last_30_days":             avg_dau,
                "top_reviewed_words":               top_words,
                "headword_lookup_failed":           headword_lookup_failed,
            },
            "timeseries": series,
        },
        "period_days": days,
        "computed_at": snapshot_to,
        "partial":     partial,
    }


@router.get("/flashcards/stats")
async def admin_flashcard_stats(
    days: int = Query(default=30, ge=1, le=90),
    authorization: str | None = Header(default=None),
):
    """Aggregate flashcard usage metrics for the admin dashboard."""
    await require_admin(authorization)

    from services.study_day import VN_TZ, vn_today
    from datetime import time as _time

    cutoff_day = vn_today() - timedelta(days=days)
    cutoff_iso = datetime.combine(cutoff_day, _time.min, tzinfo=VN_TZ).astimezone(timezone.utc).isoformat()
    return await asyncio.to_thread(_fc_compute_all, cutoff_iso, days)


# ── Sprint 12.6 — admin curation for user_d1_questions ─────────────────────────
#
# Sprint 10.5 introduced `user_d1_questions` (personalized D1 fill-blank
# pre-generated from each user's vocab bank via Claude Haiku). Until now
# there was no admin tool to inspect, edit, or soft-delete these — only
# the user's own RLS-scoped queries reached them. Sprint 12.6 ships read /
# patch / soft-delete using the service-role admin client.
#
# Generated_by enum (from migration 052):
#   'haiku' | 'gemini' | 'fallback_evidence'
# `fallback_evidence` rows are the highest-priority for review — they mean
# the AI call failed and the generator reused the user's original evidence
# substring with the target word masked.


@router.get("/vocab/d1-questions")
async def admin_list_d1_questions(
    source: str | None = Query(default=None, description="filter by generated_by (haiku|gemini|fallback_evidence)"),
    active: str | None = Query(default=None, description="filter by is_active ('true'|'false'); default = all"),
    user_id: str | None = Query(default=None, description="restrict to one user's bank"),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    authorization: str | None = Header(default=None),
):
    """List personalized D1 questions with filters + pagination.

    `total` is the server-side count for the active filter so the
    frontend can render "Tải thêm" when more pages remain. `items`
    carries the question payload joined against the source vocab row so
    admins can see which headword each question targets.
    """
    await require_admin(authorization)

    def _load():
        try:
            q = (
                supabase_admin.table("user_d1_questions")
                .select(
                    "id, user_id, vocabulary_id, context_sentence, "
                    "target_answer, acceptable_variants, hint, "
                    "source_evidence_substring, generated_by, generated_at, "
                    "is_active, attempt_count, last_used_at, created_at",
                    count="exact",
                )
            )
            if source:
                q = q.eq("generated_by", source)
            if active == "true":
                q = q.eq("is_active", True)
            elif active == "false":
                q = q.eq("is_active", False)
            if user_id:
                q = q.eq("user_id", user_id)
            q = q.order("created_at", desc=True).order("id", desc=True).range(offset, offset + limit - 1)
            res = q.execute()
        except Exception as exc:
            logger.error("[admin] d1 list failed: %s", exc)
            raise HTTPException(500, "Could not load D1 questions.")

        items = res.data or []

        # Hydrate with the vocab headword in one extra query — cheaper than
        # a polymorphic JOIN and the result set is bounded by `limit`.
        vocab_ids = list({i["vocabulary_id"] for i in items if i.get("vocabulary_id")})
        headword_map: dict[str, str] = {}
        headword_lookup_failed = False
        if vocab_ids:
            try:
                vres = (
                    supabase_admin.table("user_vocabulary")
                    .select("id, headword")
                    .in_("id", vocab_ids)
                    .execute()
                )
                for row in vres.data or []:
                    headword_map[row["id"]] = row.get("headword") or ""
            except Exception as exc:
                logger.warning("[admin] headword hydrate failed: %s", exc)
                headword_lookup_failed = True

        for i in items:
            vid = i.get("vocabulary_id")
            if headword_lookup_failed and vid and vid not in headword_map:
                i["headword"] = None
                i["headword_lookup_failed"] = True
            else:
                i["headword"] = headword_map.get(vid, "")
                i["headword_lookup_failed"] = False

        return {
            "items":  items,
            "total":  res.count or 0,
            "offset": offset,
            "limit":  limit,
            "headword_lookup_failed": headword_lookup_failed,
        }

    return await asyncio.to_thread(_load)


class D1QuestionPatchPayload(BaseModel):
    context_sentence: str | None = None
    target_answer:    str | None = None
    hint:             str | None = None
    is_active:        bool | None = None


@router.patch("/vocab/d1-questions/{question_id}")
async def admin_patch_d1_question(
    question_id: str,
    payload: D1QuestionPatchPayload,
    authorization: str | None = Header(default=None),
):
    """Edit question text / answer / hint or toggle is_active.

    All fields are optional — only sent keys are written so the admin
    can flip is_active without re-sending the whole row.
    """
    await require_admin(authorization)

    update: dict = {}
    if payload.context_sentence is not None:
        update["context_sentence"] = payload.context_sentence
    if payload.target_answer is not None:
        update["target_answer"] = payload.target_answer
    if payload.hint is not None:
        update["hint"] = payload.hint
    if payload.is_active is not None:
        update["is_active"] = payload.is_active

    if not update:
        raise HTTPException(400, "No fields to update.")

    def _patch():
        try:
            res = (
                supabase_admin.table("user_d1_questions")
                .update(update)
                .eq("id", question_id)
                .execute()
            )
        except Exception as exc:
            logger.error("[admin] D1 question update failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không cập nhật được câu hỏi D1. Vui lòng thử lại.") from None

        if not res.data:
            raise HTTPException(404, "D1 question not found.")
        return {"ok": True, "id": question_id, "updated_fields": list(update.keys())}

    return await asyncio.to_thread(_patch)


@router.delete("/vocab/d1-questions/{question_id}", status_code=204)
async def admin_delete_d1_question(
    question_id: str,
    authorization: str | None = Header(default=None),
):
    """Soft-delete: flip is_active=False (Sprint 10.6 archive pattern).

    Hard deletes are intentionally not supported — the row tracks
    attempt_count + last_used_at, which is useful audit data even after
    an admin retires the question.
    """
    await require_admin(authorization)

    def _delete():
        try:
            res = (
                supabase_admin.table("user_d1_questions")
                .update({"is_active": False})
                .eq("id", question_id)
                .execute()
            )
        except Exception as exc:
            logger.error("[admin] D1 question soft delete failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không xoá được câu hỏi D1. Vui lòng thử lại.") from None
        if not res.data:
            raise HTTPException(404, "D1 question not found.")
        return None

    return await asyncio.to_thread(_delete)


# ── Sprint 12.6 — lemma override CRUD ──────────────────────────────────────────
#
# Backed by migration 063 (lemma_overrides table) + the lemmatizer hook
# in services/lemmatizer.py. After every mutation we call
# reload_overrides() so the running worker picks up the change without
# a restart.


@router.get("/vocab/lemmas/overrides")
async def admin_list_lemma_overrides(
    search: str | None = Query(default=None, description="prefix-match on original_word"),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    authorization: str | None = Header(default=None),
):
    """List manual lemma overrides with optional search."""
    await require_admin(authorization)

    def _load():
        try:
            q = (
                supabase_admin.table("lemma_overrides")
                .select("id, original_word, lemma, pos_tag, notes, created_at",
                        count="exact")
            )
            if search:
                q = q.ilike("original_word", f"{search.strip().lower()}%")
            q = q.order("created_at", desc=True).order("id", desc=True).range(offset, offset + limit - 1)
            res = q.execute()
        except Exception as exc:
            logger.error("[admin] lemma overrides list failed: %s", exc)
            raise HTTPException(500, "Could not load overrides.")

        return {
            "items":  res.data or [],
            "total":  res.count or 0,
            "offset": offset,
            "limit":  limit,
        }

    return await asyncio.to_thread(_load)


class LemmaOverridePayload(BaseModel):
    original_word: str = Field(..., min_length=1, max_length=200)
    lemma:         str = Field(..., min_length=1, max_length=200)
    pos_tag:       str | None = None
    notes:         str | None = None


@router.post("/vocab/lemmas/overrides", status_code=201)
async def admin_create_lemma_override(
    payload: LemmaOverridePayload,
    authorization: str | None = Header(default=None),
):
    """Create a new lemma override. Lowercases the original_word so
    the lemmatize() lookup (which also lowercases) always hits."""
    user = await require_admin(authorization)

    insert = {
        "original_word": payload.original_word.strip().lower(),
        "lemma":         payload.lemma.strip(),
        "pos_tag":       (payload.pos_tag or "").strip() or None,
        "notes":         (payload.notes or "").strip() or None,
        "created_by":    user.get("id") if isinstance(user, dict) else None,
    }

    def _create():
        try:
            res = (
                supabase_admin.table("lemma_overrides")
                .insert(insert)
                .execute()
            )
        except Exception as exc:
            msg = str(exc)
            if "duplicate" in msg.lower() or "unique" in msg.lower():
                raise HTTPException(409, f"Override for '{clip_user_value(insert['original_word'])}' already exists.")
            logger.error("[admin] lemma override create failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không tạo được lemma override. Vui lòng thử lại.") from None

        try:
            from services.lemmatizer import reload_overrides
            reload_overrides()
        except Exception as exc:
            logger.warning("[admin] reload_overrides failed: %s", exc)

        row = (res.data or [None])[0]
        return {"ok": True, "item": row}

    return await asyncio.to_thread(_create)


@router.delete("/vocab/lemmas/overrides/{override_id}", status_code=204)
async def admin_delete_lemma_override(
    override_id: str,
    authorization: str | None = Header(default=None),
):
    """Hard-delete an override. The lemmatizer falls back to spaCy on
    the next capture for that word, which is the desired behaviour
    when an admin retracts a manual mapping."""
    await require_admin(authorization)

    def _delete():
        try:
            res = (
                supabase_admin.table("lemma_overrides")
                .delete()
                .eq("id", override_id)
                .execute()
            )
        except Exception as exc:
            logger.error("[admin] lemma override delete failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không xoá được lemma override. Vui lòng thử lại.") from None

        if not res.data:
            raise HTTPException(404, "Override not found.")

        try:
            from services.lemmatizer import reload_overrides
            reload_overrides()
        except Exception as exc:
            logger.warning("[admin] reload_overrides failed: %s", exc)
        return None

    return await asyncio.to_thread(_delete)
