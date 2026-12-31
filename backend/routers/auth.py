import asyncio
import logging
import re
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from time import perf_counter

from fastapi import APIRouter, Depends, HTTPException, Header, Request, Response

logger = logging.getLogger(__name__)
from pydantic import BaseModel
import httpx

from config import settings
from database import supabase_admin, thread_supabase_admin
from models.auth import (
    AuthActivatePreviewResponse,
    AuthActivateResponse,
    AuthActiveStatusResponse,
    AuthMeResponse,
    AuthProfileResponse,
    AuthProfileUpdateResponse,
)
from services import activation_gate, session_gate, staff_security
from services.db_async import aexecute
from services.errors import new_ref, safe_error
from services.request_context import current_request_id
from services.server_timing import record_stage
from services.supabase_paging import fetch_all
from services.feature_flags import (
    ais_flashcard_enabled,
    ais_learner_v2_enabled,
    is_flashcard_enabled,
    is_learner_v2_enabled,
)
from services import runtime_flags
from services.runtime_flags import require_flag
from services.class_membership_service import remove_student, student_is_active_in_cohort
from services.access_code_gen import access_code_candidates, normalize_access_code

router = APIRouter(prefix="/auth", tags=["auth"])


# ── Perf (B) — shared keep-alive httpx client for token verification ──────────
# get_supabase_user() runs on EVERY authenticated request. It used to open a
# fresh `httpx.AsyncClient` per call, so every verify paid a full TLS handshake
# to Supabase Auth. Backend (Railway, Singapore) ↔ Supabase (prod ap-southeast-1,
# Singapore; staging ap-northeast-1, Tokyo), so a fresh handshake costs ~2-3 RTT
# on top of the request — on the hottest path in the app, and several times
# dearer on staging's cross-region hop. A module-level client reuses ONE
# keep-alive connection pool, collapsing that to ~1 RTT after the first call.
# Built lazily (must live on the running loop) and closed on app shutdown.
_auth_http_client: httpx.AsyncClient | None = None


def _get_auth_http_client() -> httpx.AsyncClient:
    global _auth_http_client
    if _auth_http_client is None or _auth_http_client.is_closed:
        _auth_http_client = httpx.AsyncClient(
            timeout=20.0,
            limits=httpx.Limits(max_keepalive_connections=20, keepalive_expiry=60.0),
        )
    return _auth_http_client


async def close_auth_http_client() -> None:
    """Close the shared client on app shutdown (idempotent)."""
    global _auth_http_client
    if _auth_http_client is not None and not _auth_http_client.is_closed:
        await _auth_http_client.aclose()
    _auth_http_client = None


class ActivateRequest(BaseModel):
    access_code: str


class ProfileUpdate(BaseModel):
    target_band: float | None = None
    exam_date: str | None = None          # ISO date string "YYYY-MM-DD"
    self_level: str | None = None
    preferred_topics: list[str] | None = None
    onboarding_completed: bool | None = None
    display_name: str | None = None
    timezone: str | None = None
    weekly_goal: int | None = None        # 1–14 sessions/week
    notification_email: bool | None = None


# LEARNERCORE-0063 FR-094: what an inactive learner_v2 account may write.
INACTIVE_PROFILE_FIELDS = frozenset({"onboarding_completed", "target_band", "exam_date"})


# ── W-2 instructor-promote helpers (Option B, email-bound) ────────────────────

def _norm_email(value: str | None) -> str | None:
    """Normalise an email for comparison: trim + Unicode casefold. None/empty → None."""
    return ((value or "").strip().casefold()) or None


def _exc_tag(exc: BaseException) -> str:
    """Log-safe exception label for /activate: class + SQLSTATE, never DB text
    (a PostgREST message/detail can echo column values such as the code). An
    app-raised HTTPException keeps its machine code (e.g. student_archived)."""
    if isinstance(exc, HTTPException):
        detail = exc.detail
        if isinstance(detail, dict):
            detail = detail.get("code") or detail.get("error_code")
        detail = detail if isinstance(detail, str) else None
        code = detail if detail and re.fullmatch(r"[a-z][a-z0-9_]{0,63}", detail) else None
        return f"HTTPException {exc.status_code}" + (f" {code}" if code else "")
    code = getattr(exc, "code", None)
    return f"{type(exc).__name__} code={code}" if isinstance(code, str) and code else type(exc).__name__


def _activation_error(exc: BaseException, *, context: str, ref: str,
                      status_code: int = 500, message: str | None = None,
                      error_code: str = "internal_error") -> HTTPException:
    """safe_error() for /activate without logging the raw DB exception (SA-3)."""
    logger.error("[auth] activation failed ref=%s %s: %s", ref, context, _exc_tag(exc))
    return safe_error(status_code=status_code, message=message, context=context, ref=ref,
                      error_code=error_code)


def _audit_promote_attempt(
    user_id: str, code_id: str | None, *,
    ok: bool, before_role: str | None = None, intended_email: str | None = None,
    after_role: str = "instructor", noop: bool = False,
    preview: bool = False,
) -> None:
    """Append one row to access_code_audit for a role-promote attempt. BEST-EFFORT:
    never raises (a logging failure must not break/block activation). Records
    both successful promotes (action='promote_role') and rejected ones
    (action='promote_role_rejected') so an email-mismatch attempt is visible."""
    try:
        if ok:
            after_payload = {"role": after_role, **({"noop": True} if noop else {})}
        else:
            after_payload = {"reason": "email_mismatch", "intended_email": intended_email}
            if preview:
                after_payload["preview"] = True
        supabase_admin.table("access_code_audit").insert({
            "actor_user_id":  user_id,          # self-service via code (verified token)
            "action":         "promote_role" if ok else "promote_role_rejected",
            "code_id":        code_id,
            "target_user_id": user_id,
            "before":         {"role": before_role} if ok else None,
            "after":          after_payload,
        }).execute()
    except Exception as e:
        logger.warning("[warn] promote_role audit failed: %s", _exc_tag(e))


def _audit_enroll_reject(user_id: str, code_id: str | None, *,
                         current_owner, attempted_owner) -> None:
    """W-5 — best-effort audit of a BLOCKED enroll-reassign (a different
    instructor's enroll-code tried to take an already-owned student). Never raises."""
    try:
        supabase_admin.table("access_code_audit").insert({
            "actor_user_id":  user_id,
            "action":         "enroll_reassign_rejected",
            "code_id":        code_id,
            "target_user_id": user_id,
            "before":         {"instructor_id": str(current_owner) if current_owner else None},
            "after":          {"attempted_owner": str(attempted_owner) if attempted_owner else None},
        }).execute()
    except Exception as e:
        logger.warning("[warn] enroll_reassign audit failed: %s", _exc_tag(e))


# ── Shared helper ─────────────────────────────────────────────────────────────

async def get_supabase_user(authorization: str | None):
    """Verify Bearer token with Supabase and return the user dict."""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=401,
            detail="Missing or invalid Authorization header",
        )

    token = authorization.replace("Bearer ", "").strip()

    # A valid Supabase JWT is always ASCII. Reject a non-ASCII token (a garbled
    # / placeholder header, e.g. a Vietnamese "DÁN_TOKEN_VÀO_ĐÂY" pasted into the
    # curl) with a clean 401 — otherwise httpx ascii-encodes the downstream
    # `Authorization` header below and raises UnicodeEncodeError → an opaque 500.
    if not token or not token.isascii():
        raise HTTPException(
            status_code=401,
            detail="Invalid Authorization header",
        )

    # W-03 — the router-level activation gate verifies the same bearer first;
    # reuse that verification instead of a second Supabase Auth round-trip.
    # The memo lives for one request only (see services.activation_gate).
    remembered = activation_gate.remembered_user(token)
    if remembered is not None:
        return remembered

    auth_start = perf_counter()
    try:
        client = _get_auth_http_client()
        # B2 (audit) — the client is shared across all users' requests for
        # keep-alive. Token verification is a stateless Bearer call (Supabase
        # sets no cookie), but clear the jar before each request so a stray
        # Set-Cookie could never be replayed onto another user's request. The
        # clear is synchronous and runs before the send, so it's race-safe.
        client.cookies.clear()
        response = await client.get(
            f"{settings.SUPABASE_URL}/auth/v1/user",
            headers={
                "Authorization": f"Bearer {token}",
                "apikey": settings.SUPABASE_ANON_KEY,
            },
        )
    except httpx.RequestError as e:
        # Reachable before authentication: the transport error (upstream host,
        # resolver/TLS detail) is logged, never returned to the caller.
        logger.warning("[auth] Supabase token verification transport error: %r", e)
        raise HTTPException(
            status_code=502,
            detail="Không thể kết nối dịch vụ xác thực. Vui lòng thử lại.",
        )
    finally:
        record_stage("auth", (perf_counter() - auth_start) * 1000)

    if response.status_code != 200:
        # COURSEACCESS-0055 T009: a session displaced by a claim on another
        # device gets its own code (screen 8c); anything else stays generic.
        from services import session_gate  # local — session_gate imports routers.admin lazily
        displaced = await session_gate.displaced_detail(authorization)
        if displaced is not None:
            raise HTTPException(status_code=401, detail=displaced)
        raise HTTPException(status_code=401, detail="Token không hợp lệ hoặc đã hết hạn")

    user = response.json()
    activation_gate.remember_user(token, user)
    return user


# ── GET /auth/me ──────────────────────────────────────────────────────────────

# BL-12 — /auth/me runs on every page load, so writing last_seen_at on each call
# was one users UPDATE per navigation. Activity only needs minute granularity:
# skip the write while the stored value is younger than this interval.
LAST_SEEN_WRITE_INTERVAL = timedelta(minutes=5)


def _last_seen_is_stale(value, now: datetime) -> bool:
    """True when last_seen_at should be rewritten: missing, unparseable, or at
    least LAST_SEEN_WRITE_INTERVAL old. A future timestamp (clock skew) counts as
    fresh only within the interval, so a bad value cannot freeze the column."""
    if not value:
        return True
    try:
        seen = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return True
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    return abs(now - seen) >= LAST_SEEN_WRITE_INTERVAL


async def _me_db(build):
    """Only /auth/me: preserve the async path; offload the sync fallback."""
    if settings.USE_ASYNC_DB:
        return await aexecute(build, sync_client=supabase_admin)
    return await asyncio.to_thread(lambda: build(supabase_admin).execute())


def _me_sync_flags(user_id: str, curated_opt_in: bool) -> tuple[bool, bool]:
    flashcard_enabled = is_flashcard_enabled(user_id, settings.FLASHCARD_ENABLED)
    vocab_curated_enabled = curated_opt_in and runtime_flags.is_enabled(
        "vocab_units_read", default=False,
    )
    return flashcard_enabled, vocab_curated_enabled


def _me_sync_learner_v2(user_id: str, opted_in: bool) -> bool:
    return is_learner_v2_enabled(user_id, per_user=opted_in)


@router.get("/me", response_model=AuthMeResponse, response_model_exclude_unset=True)
async def get_me(response: Response, authorization: str | None = Header(default=None)):
    # FE migration pilot 3 (authenticated read) entry checklist: effective
    # private responses must be uncacheable by ANY cache layer between the
    # Next/legacy frontend and this API (plan Phase 2 per-pilot checklist).
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)

    user_id = auth_user["id"]
    email = auth_user.get("email")
    metadata = auth_user.get("user_metadata", {}) or {}

    # Preserve the flag-on async facade and the flag-off query/client/order,
    # while running flag-off blocking I/O in workers (PC-J428).
    def _select_user(db):
        return db.table("users").select("*").eq("id", user_id).limit(1)

    try:
        existing = await _me_db(_select_user)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Lỗi khi truy vấn người dùng: {e}")

    if not existing.data:
        try:
            # First visit. Two concurrent /auth/me calls (or another worker, or
            # /auth/activate) can both see no row; ON CONFLICT (id) DO NOTHING
            # lets the loser fall through to the re-SELECT instead of a 500,
            # and never overwrites the winner's role / is_active.
            await _me_db(
                lambda db: db.table("users").upsert({
                    "id": user_id,
                    "email": email,
                    "display_name": metadata.get("full_name") or metadata.get("name"),
                    "avatar_url": metadata.get("avatar_url"),
                    "role": "user",
                    "is_active": False,
                }, on_conflict="id", ignore_duplicates=True),
            )

            existing = await _me_db(_select_user)
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Lỗi khi tạo người dùng: {e}")

    user = existing.data[0]

    now = datetime.now(timezone.utc)
    if _last_seen_is_stale(user.get("last_seen_at"), now):
        try:
            await _me_db(
                lambda db: db.table("users").update(
                    {"last_seen_at": now.isoformat()}
                ).eq("id", user_id),
            )
        except Exception:
            pass  # non-fatal

    flags = user.get("feature_flags") or {}
    # PR1 single-source: /auth/me returns the LIVE access-code permissions (same
    # source as /api/student/permissions), NOT the users.permissions snapshot —
    # so the two agree and a revoke is reflected immediately. No snapshot
    # fallback: an empty live list means no access (don't re-grant a default).
    from services.access_code_permissions import (  # local — avoid import cycle
        aget_user_access_code_permissions_with_status_cached,
        get_user_access_code_permissions_with_status_cached,
        has_permission,
    )
    if settings.USE_ASYNC_DB:
        live_permissions, permissions_unavailable = await aget_user_access_code_permissions_with_status_cached(user_id)
    else:
        live_permissions, permissions_unavailable = await asyncio.to_thread(
            get_user_access_code_permissions_with_status_cached, user_id,
        )
    # COURSEACCESS-0055 FR-019 (G04-T07b): while ``credit_metering`` is on, a
    # course entitlement with ``speaking`` admits every Speaking mode
    # (sessions._require_permission). Expose it so the Speaking page opens the
    # tabs the backend already admits. ``permissions`` stays the live
    # access-code list (single source with /api/student/permissions); this is
    # a separate field. Read only for an active account still missing a
    # Speaking scope, so a code holder's /auth/me does no extra read.
    # Fail-closed: a flag or entitlement read error gives False.
    from routers.sessions import (  # local — avoid import cycle
        _MODE_SCOPE,
        _course_speaking_entitlement,
    )
    speaking_course_access = False
    if user.get("is_active") and not user.get("suspended_at") and not all(
        has_permission(live_permissions, scope) for scope in _MODE_SCOPE.values()
    ):
        speaking_course_access = await asyncio.to_thread(
            _course_speaking_entitlement, user_id,
        )
    # LEARNER-CODE-EXPIRED-NOTICE-1 (D-1931): only read expired legacy codes
    # when the learner has NO live Speaking scope left.
    expired_scopes: dict[str, str] = {}
    if (
        user.get("is_active")
        and not user.get("suspended_at")
        and not permissions_unavailable
        and not speaking_course_access
        and not any(has_permission(live_permissions, scope) for scope in _MODE_SCOPE.values())
    ):
        from services.expired_code_notice import expired_speaking_scopes_safe
        expired_scopes = await asyncio.to_thread(
            expired_speaking_scopes_safe, user_id, live_permissions,
        )
    # Phase D Wave 2 — strict default-deny via the canonical helper so
    # frontends can rely on `=== true` without re-implementing the rule.
    # Two-key curated rollout: learner cohort opt-in AND the hot runtime read
    # switch. Both default deny so the legacy hub remains the automatic fallback.
    # With USE_ASYNC_DB on, keep both async reads. Off, preserve their order
    # and the curated flag's short circuit inside one worker.
    curated_opt_in = flags.get("vocab_curated_enabled") is True
    if settings.USE_ASYNC_DB:
        flashcard_enabled = await ais_flashcard_enabled(
            user_id, settings.FLASHCARD_ENABLED, run=aexecute)
        vocab_curated_enabled = curated_opt_in and await runtime_flags.ais_enabled(
            "vocab_units_read", default=False, run=aexecute)
    else:
        flashcard_enabled, vocab_curated_enabled = await asyncio.to_thread(
            _me_sync_flags, user_id, curated_opt_in,
        )
    # LEARNERCORE-0063 FR-072/FR-073: the opt-in comes from the users row read
    # above; only the two runtime keys are looked up (cached, default deny).
    learner_v2_opt_in = flags.get("learner_v2") is True
    if settings.USE_ASYNC_DB:
        learner_v2_enabled = await ais_learner_v2_enabled(
            user_id, run=aexecute, per_user=learner_v2_opt_in)
    else:
        learner_v2_enabled = await asyncio.to_thread(
            _me_sync_learner_v2, user_id, learner_v2_opt_in)
    payload = {
        "id": user["id"],
        "email": user["email"],
        "display_name": user.get("display_name"),
        "avatar_url": user.get("avatar_url"),
        "role": user.get("role", "user"),
        "is_active": user.get("is_active", False),
        "suspended": bool(user.get("suspended_at")),
        "permissions": live_permissions,
        "permissions_unavailable": permissions_unavailable,
        "onboarding_completed": user.get("onboarding_completed", False),
        "target_band": user.get("target_band"),
        "exam_date": str(user["exam_date"]) if user.get("exam_date") else None,
        "self_level": user.get("self_level"),
        "preferred_topics": user.get("preferred_topics") or [],
        "vocab_bank_enabled": flags.get("vocab_enabled") is True,
        "d1_enabled": settings.D1_ENABLED and flags.get("d1_enabled") is True,
        "d3_enabled": settings.D3_ENABLED and flags.get("d3_enabled") is True,
        "flashcard_enabled": flashcard_enabled,
        "vocab_curated_enabled": vocab_curated_enabled,
        "learner_v2_enabled": learner_v2_enabled,
        "speaking_course_access": speaking_course_access,
    }
    if expired_scopes:
        payload["expired_scopes"] = expired_scopes
    return payload


# ── GET /auth/check-active ────────────────────────────────────────────────────

@router.get("/check-active", response_model=AuthActiveStatusResponse)
async def check_active(authorization: str | None = Header(default=None)):
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        result = await aexecute(
            # "*" so this hot learner read keeps working before migration 332
            # adds suspended_at (absent column = not suspended).
            lambda db: db.table("users").select("*").eq("id", user_id).limit(1),
            sync_client=supabase_admin,
        )
    except Exception as e:
        # ASYNCAUTH-0036 Revision 2: a DB failure is 503, like the activation
        # gate and the staff guards. main.py still replaces this 5xx detail
        # with the sanitized {error_code, message, ref} envelope; the detail
        # itself carries no DB text either (PC-J157), the error is logged.
        logger.warning("[auth] check-active lookup failed user=%s: %r", user_id, e)
        raise HTTPException(
            status_code=503,
            detail="Lỗi khi kiểm tra trạng thái tài khoản. Vui lòng thử lại.",
        ) from None

    if not result.data:
        return {"is_active": False, "suspended": False, "learner_v2_enabled": False}

    row = result.data[0]
    suspended = bool(row.get("suspended_at"))
    # LEARNERCORE-0063 FR-094: the client gate opens /home, /start, /account,
    # /profile and /help to an inactive account only when this is true. Same
    # formula as /auth/me (FR-072); a failed flag read is false; a suspended
    # account is always false, so it keeps the /login suspended path.
    flags = row.get("feature_flags") if isinstance(row.get("feature_flags"), dict) else {}
    learner_v2 = (not suspended) and await activation_gate.alearner_v2_on(
        user_id, flags.get("learner_v2") is True)
    return {
        "is_active": bool(row.get("is_active", False)),
        # ADMINAAL2-0032 FR-018: /login shows the suspended message instead
        # of the activation dialog.
        "suspended": suspended,
        "learner_v2_enabled": learner_v2,
    }


# ── GET /auth/profile ─────────────────────────────────────────────────────────

@router.get("/profile", response_model=AuthProfileResponse)
async def get_profile(response: Response, authorization: str | None = Header(default=None)):
    """Return the full user profile including extended fields from migration 013."""
    # Pilot-3 checklist: private response — never shared-cacheable (see /me).
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        result = (
            await asyncio.to_thread(lambda: supabase_admin.table("users")
            .select("*")
            .eq("id", user_id)
            .limit(1)
            .execute())
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Lỗi khi tải profile: {e}")

    if not result.data:
        raise HTTPException(status_code=404, detail="Người dùng không tồn tại")

    user = result.data[0]

    # Aggregate session stats for the profile page (two independent blocks so
    # one read failure never blanks the other).
    stats = {"total_sessions": 0, "avg_band": None, "joined_at": None, "stats_unavailable": False}
    try:
        from services.speaking_session_links import learner_speaking_summary  # local — avoid cycle

        speaking_summary = await asyncio.to_thread(
            learner_speaking_summary, supabase_admin, user_id,
        )
        stats["total_sessions"] = int(speaking_summary["attempts_count"])
    except Exception as exc:
        # Null, never 0: the page shows "—" when stats_unavailable is set (mục 859).
        stats["total_sessions"] = None
        stats["stats_unavailable"] = True
        logger.warning("[auth] profile attempt count failed user=%s err=%s", user_id, type(exc).__name__)

    # Full Test là 1 lượt nhưng vẫn góp ba điểm Part vào trung bình; có chủ ý, giữ cách tính cũ.
    try:
        def _build_profile_sessions_query():
            return (
                supabase_admin.table("sessions")
                .select("id, overall_band, started_at, sitting_id")
                .eq("user_id", user_id)
                .eq("status", "completed")
                .order("started_at")
                .order("id")
            )

        sessions = await asyncio.to_thread(fetch_all, _build_profile_sessions_query, label="auth_profile_sessions")
        sitting_ids = [s.get("sitting_id") for s in sessions if s.get("sitting_id")]
        # Mục 921 · D-1193: trung bình ở trang hồ sơ dùng chung cách tính với trang Speaking.
        if sitting_ids:
            from services import mock_exam_service  # local — avoid cycle
            excluded_ids = await asyncio.to_thread(
                mock_exam_service.sealed_sitting_ids,
                sitting_ids,
                db=supabase_admin,
            )
        else:
            excluded_ids = set()
        bands = [
            s["overall_band"]
            for s in sessions
            if s.get("overall_band") is not None
            and (not s.get("sitting_id") or str(s["sitting_id"]) not in excluded_ids)
        ]
        if bands:
            # C2 (audit 2026-07-03): half-up via the canonical ielts_round, not
            # banker's round(x*2)/2, so the profile average matches the web.
            from services.band_rounding import ielts_round  # local — avoid cycle
            stats["avg_band"] = ielts_round(sum(bands) / len(bands))
    except Exception as exc:
        stats["avg_band"] = None
        stats["stats_unavailable"] = True
        logger.warning("[auth] profile avg_band failed user=%s err=%s", user_id, type(exc).__name__)

    joined = user.get("joined_at") or user.get("created_at")

    return {
        "id": user["id"],
        "email": user.get("email"),
        "display_name": user.get("display_name"),
        "avatar_url": user.get("avatar_url"),
        "role": user.get("role", "user"),
        "is_active": user.get("is_active", False),
        "onboarding_completed": user.get("onboarding_completed", False),
        "target_band": user.get("target_band"),
        "exam_date": str(user["exam_date"]) if user.get("exam_date") else None,
        "self_level": user.get("self_level"),
        "preferred_topics": user.get("preferred_topics") or [],
        "timezone": user.get("timezone") or "Asia/Ho_Chi_Minh",
        "weekly_goal": user.get("weekly_goal") or 5,
        "notification_email": user.get("notification_email", True),
        "joined_at": str(joined) if joined else None,
        "stats": stats,
    }


# ── POST /auth/activate ───────────────────────────────────────────────────────

# F09 (ACTIVATELIMIT-0034) — per-user rate limit on activation, shared by every
# worker and replica: migration 334's fn_activate_attempt_check counts ALLOWED
# attempts in Postgres (10 per rolling 10 minutes) and records this one
# atomically. It runs before the code is looked up or claimed, so a refusal
# never consumes a code. Fail closed: if the counter cannot answer, refuse with
# 503 instead of allowing unlimited attempts (the code stays unused).
_ACTIVATE_RATE_LIMITED_MESSAGE = "Quá nhiều lần thử kích hoạt. Vui lòng đợi vài phút rồi thử lại."
_ACTIVATE_UNAVAILABLE_MESSAGE = (
    "Chưa kiểm tra được lượt kích hoạt. Mã CHƯA được sử dụng — vui lòng thử lại sau ít phút."
)


def _rate_limit_activate(user_id: str) -> None:
    """Record one attempt; raise 429 over the limit, 503 when the check fails."""
    try:
        verdict = supabase_admin.rpc(
            "fn_activate_attempt_check", {"p_user_id": user_id}).execute().data
        allowed = verdict["allowed"]
        retry_after_s = verdict["retry_after_s"]
        if not isinstance(allowed, bool) or type(retry_after_s) is not int or retry_after_s < 0:
            raise ValueError(f"malformed fn_activate_attempt_check result: {verdict!r}")
    except Exception as e:
        raise safe_error(e, status_code=503, error_code="activation_unavailable",
                         message=_ACTIVATE_UNAVAILABLE_MESSAGE,
                         context=f"activate rate limit user={user_id}")
    if not allowed:
        retry_after_s = max(1, retry_after_s)
        raise HTTPException(
            status_code=429,
            detail={"error_code": "activate_rate_limited", "retry_after_s": retry_after_s,
                    "message": _ACTIVATE_RATE_LIMITED_MESSAGE},
            headers={"Retry-After": str(retry_after_s)},
        )


_ARCHIVED_PROFILE_DETAIL = (
    "Hồ sơ học viên đã được lưu trữ — liên hệ admin. Mã CHƯA được sử dụng."
)


def _audit_class_activation_rejected(
    user_id: str, code_id: str | None, cohort_id: str, *,
    request_id: str, race: bool = False, compensation_failed: bool = False,
    unrestored_fields: list[str] | None = None,
    preview: bool = False,
) -> None:
    # Migration 099 has before/after JSON, not a top-level detail column.
    # Keep the rejection detail inside after so this works before 337 too.
    detail = {"request_id": request_id, "race": race, "compensation_failed": compensation_failed}
    if preview:
        detail["preview"] = True
    if compensation_failed:
        # The real final state: these users fields may still hold this request's
        # Step 3 values (runbook: docs/runbooks/activation-compensation-failed.md).
        detail["unrestored_fields"] = sorted(unrestored_fields or [])
    try:
        supabase_admin.table("access_code_audit").insert({
            "actor_user_id": user_id,
            "target_user_id": user_id,
            "code_id": code_id,
            "action": "enroll_rejected_cohort_archived",
            "after": {"cohort_id": str(cohort_id), "detail": detail},
        }).execute()
    except Exception as e:
        logger.error("[auth] class activation rejection audit failed request_id=%s user=%s: %s",
                     request_id, user_id, _exc_tag(e))


def _confirmed_activation(user_id: str, code_id: str, code: str, email: str | None) -> dict | None:
    """Read-only reconciliation after a lost atomic RPC response; never retry it.

    The immutable claim proves the transaction committed. Check the current
    account too, so an admin deactivation is never undone. A newer activation
    (another code) may have replaced access_code_used since: this code's
    promote and Steps 5–6 still finish, and none of them rewrites that newer
    activation (Codex r4429669479).
    """
    codes = (supabase_admin.table("access_codes").select("*")
             .eq("id", code_id).limit(1).execute().data or [])
    if not codes or not codes[0].get("is_used") or str(codes[0].get("used_by")) != str(user_id):
        return None
    users = (supabase_admin.table("users").select("*")
             .eq("id", user_id).limit(1).execute().data or [])
    if not users or not users[0].get("is_active"):
        return None
    if users[0].get("suspended_at"):
        return None
    superseded = users[0].get("access_code_used") != code
    current_code = codes[0]
    promote = (current_code.get("grants_role") or "").strip().lower() == "instructor"
    if promote and (not _norm_email(current_code.get("intended_email"))
                    or _norm_email(current_code.get("intended_email")) != _norm_email(email)):
        return None
    students = (supabase_admin.table("students").select("id, archived_at, cohort_id")
                .eq("user_id", user_id).limit(20).execute().data or [])
    student = next((row for row in students if not row.get("archived_at")), {})
    cohort_id = current_code.get("cohort_id")
    # A newer code moving students.cohort_id is additive (227); only a left
    # membership means this class's gives are no longer theirs (Codex r4429865937).
    if superseded and cohort_id and not (student.get("id") and student_is_active_in_cohort(
            supabase_admin, str(student["id"]), str(cohort_id), student.get("cohort_id"))):
        cohort_id = None
    return {"status": "ok", "role": users[0].get("role"), "student_id": student.get("id"),
            "promote_role": "instructor" if promote else None, "cohort_id": cohort_id}


def _promote_after_claim(user_id: str, before_role: str | None,
                         request_id: str) -> tuple[str | None, str | None, bool]:
    """W-2 promote, run only after this request owns the code (SA-REVIEW-152).

    Upgrade-only compare-and-swap on the Step 2 role, one retry. Returns
    (final_role, failure_reason, noop); failure_reason is None when the account
    ends at instructor or above, noop is True when that role was written by
    someone else (this request's CAS matched no row).
    """
    final_role: str | None = None
    for attempt in range(2):
        try:
            query = supabase_admin.table("users").update({"role": "instructor"}).eq("id", user_id)
            if before_role is None:
                query = query.is_("role", "null")
            else:
                query = query.eq("role", before_role)
            if query.execute().data:
                return "instructor", None, False
            # 0 rows: the role changed since Step 2 (never overwrite it), or the
            # client returned no representation — read back to tell them apart.
            rows = (supabase_admin.table("users").select("role")
                    .eq("id", user_id).limit(1).execute().data or [])
            final_role = rows[0].get("role") if rows else None
            if final_role in ("instructor", "admin"):
                return final_role, None, True
            return final_role, "write_failed" if final_role == before_role else "role_changed", False
        except Exception as e:
            # 332 (account_suspended) or, on this role-only write, 336
            # (account_suspended_role_change): the trigger rolled it back.
            if staff_security.raised_code(e) in ("account_suspended", "account_suspended_role_change"):
                return before_role, "account_suspended", False
            logger.warning("[auth] instructor promote attempt=%s request_id=%s user=%s: %s",
                           attempt + 1, request_id, user_id, _exc_tag(e))
    try:  # record the real final role in the audit; None = unknown
        rows = (supabase_admin.table("users").select("role")
                .eq("id", user_id).limit(1).execute().data or [])
        final_role = rows[0].get("role") if rows else None
    except Exception as e:
        logger.warning("[auth] promote read-back failed request_id=%s user=%s: %s",
                       request_id, user_id, _exc_tag(e))
    if final_role in ("instructor", "admin"):
        return final_role, None, False
    return final_role, "write_failed", False


# Steps 5–6 run one at a time per user (CR R11, G4). Migration 359 answers a
# same-user double submit with the first one's ok receipt, so both requests
# reach Step 6; its read-skip-insert backfill (no UNIQUE on writing_assignments)
# must not overlap with itself. Taken and released inside the worker thread,
# which a cancelled request cannot interrupt and its shielded unit waits for.
_claim_followup_locks: dict[str, list] = {}
_claim_followup_locks_guard = threading.Lock()


@contextmanager
def _claim_followup_lock(user_id: str):
    with _claim_followup_locks_guard:
        entry = _claim_followup_locks.setdefault(user_id, [threading.Lock(), 0])
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _claim_followup_locks_guard:
            entry[1] -= 1
            if not entry[1]:
                del _claim_followup_locks[user_id]


def _record_claim_followups(user_id: str, code_id: str, student_id: str | None,
                            cohort_id: str | None) -> None:
    """Steps 5–6 for a claim this request committed (Codex r4427781861).

    Runs inside the shielded activation worker, so a cancelled request still
    lands them: the code is claimed and a retry stops at Step 1. Both steps are
    idempotent and best-effort, and serialized per user (_claim_followup_lock).
    Uses this thread's own client, not the shared one.
    """
    with _claim_followup_lock(str(user_id)):
        _record_claim_followups_locked(user_id, code_id, student_id, cohort_id)


def _record_claim_followups_locked(user_id: str, code_id: str, student_id: str | None,
                                   cohort_id: str | None) -> None:
    try:
        db = thread_supabase_admin()
    except Exception as e:
        logger.warning("[auth] post-claim steps skipped user=%s code_id=%s: %s",
                       user_id, code_id, _exc_tag(e))
        return

    # ── Step 5: upsert assignment row so admin panel can show the redeemer ───
    try:
        db.table("user_code_assignments").upsert({
            "user_id":     user_id,
            "code_id":     code_id,
            "assigned_at": datetime.now(timezone.utc).isoformat(),
            "is_active":   True,
        }, on_conflict="user_id,code_id").execute()
    except Exception as e:
        logger.warning("[warn] Could not create user_code_assignment: %s", _exc_tag(e))

    # ── Step 6 (E1): backfill the cohort's open gives for a late joiner ──────
    # Runs AFTER the claim so a lost-race user gets nothing (and needs no undo).
    # `fan_out_assignment` snapshots the roster at give-time, so a student who
    # joins the class later has no writing_assignments row for gives already made
    # to the cohort. Reconcile that here (idempotent, skip-existing). Best-effort:
    # a failure must NOT fail an otherwise-complete activation — the one-off
    # backfill script (scripts/backfill_class_enrollment_roster.py) is the safety
    # net for any row missed here.
    if student_id and cohort_id:
        try:
            from services.class_assignment_service import backfill_late_joiner

            reasons: list[str] = []
            outcome = backfill_late_joiner(
                db,
                str(cohort_id),
                [str(student_id)],
                failure_reasons=reasons,
            )
            if outcome.get("backfill_failed"):
                logger.warning(
                    "[auth] cohort give backfill failed student=%s cohort=%s: %s",
                    student_id, cohort_id, ",".join(reasons) or "unknown",
                )
        except Exception as e:
            logger.warning(
                "[auth] cohort give backfill failed student=%s cohort=%s: %s",
                student_id, cohort_id, _exc_tag(e),
            )


def _audit_promote_failed(user_id: str, code_id: str | None, *, before_role: str | None,
                          final_role: str | None, reason: str, request_id: str) -> None:
    """Best-effort audit of a claimed instructor code whose promote did not land."""
    try:
        supabase_admin.table("access_code_audit").insert({
            "actor_user_id": user_id,
            "target_user_id": user_id,
            "code_id": code_id,
            "action": "promote_role_failed",
            "before": {"role": before_role},
            "after": {"role": final_role, "reason": reason, "code_claimed": True,
                      "request_id": request_id},
        }).execute()
    except Exception as e:
        logger.error("[auth] promote_role_failed audit failed request_id=%s user=%s: %s",
                     request_id, user_id, _exc_tag(e))


_CODE_RE = re.compile(r"^[A-Z0-9-]{1,32}$")
_ACTIVATE_GENERIC_MESSAGE = (
    "Access code không hợp lệ hoặc không thể sử dụng. Kiểm tra lại mã hoặc liên hệ admin."
)
_ACTIVATE_ALREADY_USED_BY_YOU_MESSAGE = "Bạn đã kích hoạt mã này rồi."
_ACTIVATE_ALREADY_HAS_COURSE_MESSAGE = "Bạn đã có khoá này. Mã chưa được sử dụng."


def _code_unusable_exc(*, preview: bool) -> HTTPException:
    if preview:
        return HTTPException(
            status_code=400,
            detail={"error_code": "code_unusable", "message": _ACTIVATE_GENERIC_MESSAGE},
        )
    return HTTPException(status_code=400, detail=_ACTIVATE_GENERIC_MESSAGE)


async def _precheck_activation(
    payload: ActivateRequest,
    auth_user: dict,
    *,
    request_id: str,
    preview: bool = False,
) -> dict:
    """Shared read-only pre-checks for POST /auth/activate and /auth/activate/preview.

    Preserves the exact rejection order of ``activate_account`` and runs every DB
    read off the event loop. Preview writes rejection audits only at the two
    places ``activate_account`` already audits (instructor email mismatch and
    archived cohort), tagged with ``preview: true``. Server logs never contain
    the access code.
    """
    user_id = auth_user["id"]
    email = auth_user.get("email")

    # Audit 2026-07-03 S5 — anti-enumeration. Distinct messages for
    # not-found / used / revoked / expired let a caller distinguish a code that
    # EXISTS-but-is-unusable from one that never existed (36^8 keyspace probe).
    # Collapse all of those to ONE generic message so existence isn't revealed.
    # The one exception is the caller's OWN already-activated code: telling them
    # "you already activated this" leaks nothing (they clearly possess the code)
    # and is the common, legitimate confusion — so keep that message specific.
    code = normalize_access_code(payload.access_code)
    candidates = access_code_candidates(payload.access_code)
    unused_message = "Mã CHƯA được sử dụng — vui lòng thử lại"

    def read_error(exc: Exception, **kw) -> HTTPException:
        if preview:
            kw.update(status_code=503, message=unused_message, error_code="activation_unavailable")
        return _activation_error(exc, **kw)

    if not candidates or not all(_CODE_RE.fullmatch(c) for c in candidates):
        raise _code_unusable_exc(preview=preview)

    # ── Step 1: look up the access code ──────────────────────────────────────
    try:
        code_result = (
            await asyncio.to_thread(lambda: supabase_admin.table("access_codes")
            .select("*")
            .in_("code", candidates)
            .limit(2)
            .execute())
        )
    except Exception as e:
        raise read_error(e, context="activation code lookup", ref=request_id) from None

    matched_rows = [row for row in (code_result.data or []) if row.get("code") in candidates]
    if not matched_rows:
        raise _code_unusable_exc(preview=preview)

    access_code_row = next(
        (row for row in matched_rows if row.get("code") == code),
        matched_rows[0],
    )
    # Rebind to the canonical stored code so Step 1c (students.student_code)
    # matches hyphenated rows even when pasted without hyphens.
    code = str(access_code_row["code"])

    if access_code_row.get("is_used") and access_code_row.get("used_by") == user_id:
        if preview:
            raise HTTPException(
                status_code=400,
                detail={
                    "error_code": "already_used_by_you",
                    "message": _ACTIVATE_ALREADY_USED_BY_YOU_MESSAGE,
                },
            )
        raise HTTPException(status_code=400, detail=_ACTIVATE_ALREADY_USED_BY_YOU_MESSAGE)

    if access_code_row.get("is_used"):
        raise _code_unusable_exc(preview=preview)

    if access_code_row.get("is_revoked"):
        raise _code_unusable_exc(preview=preview)

    # Sprint 5.2.1 RED hotfix — refuse activation of a code past its
    # expiry. Activating an expired code would create a "ghost" link in
    # user_code_assignments that the live permission lookup correctly
    # ignores (post-Sprint 5.2.1) but that admins can't easily explain.
    # (Message collapsed into the generic anti-enumeration string above.)
    from services.access_code_permissions import _is_expired  # local — avoid cycle
    if _is_expired(access_code_row.get("expires_at"), datetime.now(timezone.utc)):
        raise _code_unusable_exc(preview=preview)

    # ── Step 1a (COURSEACCESS-0055 FR-009, G04-T06): a product code for a course
    # the user already holds ──────────────────────────────────────────────────
    # Only a live ``entitlements`` row counts (has_course_entitlement), never the
    # access derived from a legacy-code class: a member of such a class must be
    # able to redeem the new code that carries credits for the very same course.
    # Refuses BEFORE fn_activation_serialize, so the code stays unused. A failed
    # read fails closed (503) with the code unspent. Legacy codes (no product_id)
    # skip this whole block (FR-008).
    if access_code_row.get("product_id"):
        from services import entitlements as _entitlements  # local — avoid cycle
        try:
            product = (await asyncio.to_thread(
                _entitlements.fetch_products, [access_code_row["product_id"]]
            )).get(str(access_code_row["product_id"]))
            if product is None:
                raise LookupError("code product missing")
            already_has_course = await asyncio.to_thread(
                _entitlements.has_course_entitlement, user_id, product["course_id"]
            )
        except Exception as e:
            raise safe_error(e, status_code=503, error_code="activation_unavailable",
                             message=unused_message, context="activation product pre-check",
                             ref=request_id) from None
        if already_has_course:
            raise HTTPException(status_code=409, detail={
                "error_code": "already_has_course",
                "message": _ACTIVATE_ALREADY_HAS_COURSE_MESSAGE,
                "ref": request_id,
            })

    # ── Step 1b (W-2): instructor-promote gate (Option B, email-bound) ───────
    # Evaluate BEFORE activating/consuming so a mismatch fails CLOSED (HARD-403)
    # WITHOUT marking the code used — the code stays valid for the intended GV.
    # Email check applies ONLY to grants_role='instructor' codes; ordinary codes
    # (grants_role NULL) are untouched (students activate normally). The email is
    # the VERIFIED token email (auth_user), never request body.
    promote_role: str | None = None
    if (access_code_row.get("grants_role") or "").strip().lower() == "instructor":
        intended = _norm_email(access_code_row.get("intended_email"))
        if not intended or intended != _norm_email(email):
            await asyncio.to_thread(lambda: _audit_promote_attempt(
                user_id, access_code_row.get("id"),
                ok=False, intended_email=access_code_row.get("intended_email"),
                preview=preview,
            ))
            raise HTTPException(
                status_code=403,
                detail="Email không khớp với instructor-code này. Mã CHƯA được sử "
                       "dụng — đăng nhập bằng đúng email được cấp, hoặc liên hệ admin.",
            )
        promote_role = "instructor"

    # ── Step 1c (STUDENTARCHIVE-0029): archived roster profile ───────────────
    # An archived learner must not re-activate through a new code. Refuse BEFORE
    # Step 3 touches users.is_active and before the code is claimed, so the
    # account state is unchanged and the code stays unused. The profile is the
    # one Step 3b would fold into: the user's linked rows (archived only when
    # every linked row is), else the unlinked/self-linked row of this code.
    try:
        linked_profiles = ((await asyncio.to_thread(lambda: supabase_admin.table("students").select("id, user_id, archived_at")
                           .eq("user_id", user_id).limit(20).execute())).data or [])
        code_profiles = ((await asyncio.to_thread(lambda: supabase_admin.table("students").select("id, user_id, archived_at")
                         .eq("student_code", code).limit(1).execute())).data or [])
    except Exception as e:
        raise read_error(e, context="activation profile pre-check", ref=request_id) from None
    if linked_profiles:
        profile_archived = all(row.get("archived_at") for row in linked_profiles)
    else:
        code_owner = code_profiles[0].get("user_id") if code_profiles else None
        profile_archived = bool(
            code_profiles and code_profiles[0].get("archived_at")
            and (not code_owner or str(code_owner) == str(user_id))
        )
    if profile_archived:
        raise HTTPException(status_code=403, detail=_ARCHIVED_PROFILE_DETAIL)

    # W1 / CLASSARCHIVE-0030: refuse before Step 2/3 write any account state.
    # Select * so deploying before 337 (no archived_at column) stays usable.
    code_cohort_id = access_code_row.get("cohort_id")
    code_cohort = None
    if code_cohort_id:
        try:
            cohorts = (await asyncio.to_thread(
                lambda: supabase_admin.table("cohorts").select("*")
                .eq("id", str(code_cohort_id)).limit(1).execute()
            )).data or []
            code_cohort = cohorts[0] if cohorts else None
        except Exception as e:
            raise read_error(e, status_code=503, message=unused_message,
                                    context="activation class pre-check", ref=request_id) from None
        if code_cohort and code_cohort.get("is_active") is False and code_cohort.get("archived_at"):
            logger.info(
                "[auth] activation rejected: cohort_archived%s request_id=%s user=%s cohort=%s",
                " (preview)" if preview else "", request_id, user_id, code_cohort_id,
            )
            await asyncio.to_thread(
                _audit_class_activation_rejected,
                user_id, access_code_row.get("id"), code_cohort_id,
                request_id=request_id, preview=preview,
            )
            raise _code_unusable_exc(preview=preview)

    # ── Step 1d (ADMINAAL2-0032 FR-018): suspended staff account ─────────────
    # A suspension is lifted only by an admin (PATCH /admin/users/{id}/active),
    # never by a code. Refuse before Step 3 and before the code is claimed, so
    # the code stays unused. Migration 332's trigger also refuses Step 3 if a
    # suspension commits between this read and that write.
    # select("*"), not the column: before migration 332 there is no marker and
    # nothing can be suspended, so learner activation must not 500 on it.
    try:
        suspension = ((await asyncio.to_thread(lambda: supabase_admin.table("users").select("*")
                      .eq("id", user_id).limit(1).execute())).data or [])
    except Exception as e:
        raise read_error(e, context="activation suspension pre-check", ref=request_id) from None
    if suspension and suspension[0].get("suspended_at"):
        raise staff_security.account_suspended_exception(403)

    # Read-only enrollment/ownership checks before Step 3 (Codex r4424260839).
    # Migration 359 repeats these decisions under its transaction locks.
    #
    # Owner = the CODE'S issuer IF that issuer is an instructor; admin/mass codes
    # (or no issuer) → NULL (never stamp an admin → keeps roster/metrics clean).
    # owner is read server-side from access_codes.issued_by, NEVER the request body.
    issued_by = access_code_row.get("issued_by")
    owner: str | None = None
    if issued_by:
        try:
            ir = ((await asyncio.to_thread(lambda: supabase_admin.table("users").select("role")
                  .eq("id", issued_by).limit(1).execute())).data or [None])[0]
        except Exception as e:
            raise read_error(e, message=unused_message, context="activation issuer lookup",
                                    ref=request_id) from None
        if ir and ir.get("role") == "instructor":
            owner = str(issued_by)

    try:
        linked_rows = ((await asyncio.to_thread(lambda: supabase_admin.table("students")
                       .select("id, user_id, instructor_id, cohort_id, archived_at")
                       .eq("user_id", user_id).limit(20).execute())).data or [])
        # Fold into an active profile only; an archived one stays archived.
        by_user = [row for row in linked_rows if not row.get("archived_at")][:1]
        by_code = ((await asyncio.to_thread(lambda: supabase_admin.table("students")
                   .select("id, user_id, instructor_id, cohort_id, archived_at")
                   .eq("student_code", code).limit(1).execute())).data or [])
    except Exception as e:
        raise read_error(e, message=unused_message, context="activation enrollment lookup",
                         ref=request_id) from None

    target = None
    if by_user:
        target = by_user[0]                              # this user already has a profile
    elif by_code and not by_code[0].get("user_id"):
        target = by_code[0]                              # admin-precreated unlinked bridge
    elif by_code and str(by_code[0].get("user_id")) == str(user_id):
        target = by_code[0]                              # already linked to me (idempotent)

    # Archived between Step 1c and here (a concurrent fn_archive_student): every
    # linked profile is now archived, or the code's own profile is. Refuse before
    # any activation, enrollment or claim write.
    if (linked_rows and not by_user) or (target and target.get("archived_at")):
        raise HTTPException(status_code=403, detail=_ARCHIVED_PROFILE_DETAIL)

    # 2nd-code cross-instructor block: an already-owned student can NOT be moved to
    # a different instructor by another GV's enroll-code → REJECT 403, leave is_used
    # FALSE (don't burn the code), audit. Same owner = idempotent; owner NULL on the
    # new code (admin/mass) = no ownership change → proceed.
    if target:
        cur_owner = target.get("instructor_id")
        if cur_owner and owner and str(cur_owner) != owner:
            if not preview:
                await asyncio.to_thread(lambda: _audit_enroll_reject(
                    user_id, access_code_row.get("id"),
                    current_owner=cur_owner, attempted_owner=owner,
                ))
            raise HTTPException(
                status_code=403,
                detail="Học viên này đã thuộc một giáo viên khác. Mã CHƯA được sử "
                       "dụng — liên hệ admin để chuyển giáo viên/lớp.",
            )

    if not target and by_code:
        logger.warning(
            "[auth] student code of code_id=%s linked to user=%s; refusing relink to %s",
            access_code_row.get("id"), by_code[0].get("user_id"), user_id,
        )

    return {
        "code": code,
        "access_code_row": access_code_row,
        "code_cohort_id": code_cohort_id,
        "promote_role": promote_role,
        "unused_message": unused_message,
    }


@router.post("/activate", response_model=AuthActivateResponse)
async def activate_account(
    payload: ActivateRequest,
    authorization: str | None = Header(default=None),
):
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    await asyncio.to_thread(lambda: _rate_limit_activate(user_id))
    email = auth_user.get("email")
    metadata = auth_user.get("user_metadata", {}) or {}
    request_id = current_request_id() or new_ref()
    checked = await _precheck_activation(
        payload, auth_user, request_id=request_id, preview=False,
    )
    code = checked["code"]
    access_code_row = checked["access_code_row"]
    code_cohort_id = checked["code_cohort_id"]
    unused_message = checked["unused_message"]

    # ── Steps 2–4: one per-user DB transaction (migration 359) ──────────────
    # The transaction cannot be split, and a lost response never triggers a
    # separate undo or retry. The W-2 promote must follow a committed claim even
    # when this request is cancelled meanwhile (Codex r4427266421): the RPC,
    # its confirmation, the promote and Steps 5–6 run as one shielded unit, and
    # a cancelled handler waits for that unit before re-raising.
    async def _activation_then_promote():
        try:
            activation = (await asyncio.to_thread(
                lambda: supabase_admin.rpc("fn_activation_serialize", {
                    "p_user_id": user_id, "p_code_id": access_code_row["id"],
                    "p_code": code, "p_email": email, "p_metadata": metadata,
                }).execute()
            )).data
            if not isinstance(activation, dict) or activation.get("status") not in {
                "ok", "cohort_archived", "student_archived", "account_suspended",
                "enroll_reassign_rejected", "invalid_code", "lost_claim",
                "activation_conflict", "activation_error", "promote_email_mismatch",
            }:
                raise RuntimeError("invalid activation transaction receipt")
        except Exception as e:
            try:
                activation = await asyncio.to_thread(
                    _confirmed_activation, user_id, access_code_row["id"], code, email,
                )
            except Exception:
                activation = None
            if activation is None:
                return None, e, None
        if activation["status"] != "ok":
            return activation, None, None
        user_before = {"role": activation.get("role")}
        current_role = user_before["role"] or "user"
        will_promote = (activation.get("promote_role") == "instructor"
                        and current_role not in ("admin", "instructor"))

        # W-2 promote, now that this request owns the code. The claim is immutable,
        # so a promote that does not land is audited with the real final role and
        # reported after Steps 5–6 (the code stays this user's), never silently.
        promote_failure: str | None = None
        if will_promote:
            final_role, promote_failure, promote_noop = await asyncio.to_thread(
                _promote_after_claim, user_id, user_before.get("role"), request_id,
            )
            if promote_failure is None:
                await asyncio.to_thread(
                    _audit_promote_attempt, user_id, access_code_row.get("id"), ok=True,
                    before_role=current_role, after_role=final_role, noop=promote_noop,
                )
            else:
                logger.critical("[auth] instructor promote FAILED after claim request_id=%s user=%s "
                                "code_id=%s reason=%s", request_id, user_id,
                                access_code_row.get("id"), promote_failure)
                await asyncio.to_thread(
                    _audit_promote_failed, user_id, access_code_row.get("id"),
                    before_role=user_before.get("role"), final_role=final_role,
                    reason=promote_failure, request_id=request_id,
                )
        # Steps 5–6 belong to the claim too: inside this unit, a cancelled
        # request cannot skip them (Codex r4427781861).
        await asyncio.to_thread(
            _record_claim_followups, user_id, access_code_row["id"],
            activation.get("student_id"), activation.get("cohort_id", code_cohort_id),
        )
        return activation, None, promote_failure

    work = asyncio.ensure_future(_activation_then_promote())
    try:
        activation, rpc_error, promote_failure = await asyncio.shield(work)
    except asyncio.CancelledError:
        # A thread cannot be interrupted: however often this request is
        # cancelled, let the claim's promote finish. asyncio.wait never cancels it.
        while not work.done():
            try:
                await asyncio.wait({work})
            except asyncio.CancelledError:
                pass
        if not work.cancelled():
            work.exception()  # retrieve it: no "exception never retrieved"
        raise
    if activation is None:
        logger.critical("[auth] activation transaction unconfirmed request_id=%s user=%s "
                        "(activation_incomplete): %s", request_id, user_id, _exc_tag(rpc_error))
        if code_cohort_id:
            await asyncio.to_thread(
                _audit_class_activation_rejected,
                user_id, access_code_row.get("id"), code_cohort_id, request_id=request_id,
                race=True, compensation_failed=True,
                unrestored_fields=["is_active", "access_code_used", "permissions"],
            )
        raise safe_error(
            status_code=503, error_code="activation_incomplete", ref=request_id,
            message="Chưa xác nhận được kết quả kích hoạt. Nếu Mã CHƯA được sử dụng, vui lòng thử lại sau ít phút hoặc liên hệ admin.",
        ) from None
    status = activation["status"]
    if status == "cohort_archived":
        await asyncio.to_thread(
            _audit_class_activation_rejected,
            user_id, access_code_row.get("id"), code_cohort_id, request_id=request_id, race=True,
        )
        raise HTTPException(400, _ACTIVATE_GENERIC_MESSAGE)
    if status == "student_archived":
        raise HTTPException(403, _ARCHIVED_PROFILE_DETAIL)
    if status == "account_suspended":
        raise staff_security.account_suspended_exception(403)
    if status == "enroll_reassign_rejected":
        await asyncio.to_thread(
            _audit_enroll_reject, user_id, access_code_row.get("id"),
            current_owner=activation.get("current_owner"), attempted_owner=activation.get("attempted_owner"),
        )
        raise HTTPException(
            403, "Học viên này đã thuộc một giáo viên khác. Mã CHƯA được sử "
                 "dụng — liên hệ admin để chuyển giáo viên/lớp.",
        )
    if status == "promote_email_mismatch":
        await asyncio.to_thread(
            _audit_promote_attempt, user_id, access_code_row.get("id"), ok=False,
            intended_email=activation.get("intended_email"),
        )
        raise HTTPException(403, "Email không khớp với instructor-code này. Mã CHƯA được sử "
                            "dụng — đăng nhập bằng đúng email được cấp, hoặc liên hệ admin.")
    if status == "invalid_code":
        raise HTTPException(400, _ACTIVATE_GENERIC_MESSAGE)
    if status == "lost_claim":
        raise HTTPException(400, "Access code này đã được sử dụng rồi")
    if status == "activation_conflict":
        raise safe_error(status_code=503, error_code="activation_conflict", ref=request_id,
                         message=unused_message, context="activation transaction contention")
    if status == "activation_error" and access_code_row.get("product_id"):
        # Migration 511 (FR-009): a concurrent grant of the same course made the claim
        # transaction roll back with ``already_has_course``; the code is unused. Report
        # it as that, not as a generic failure. Any other cause keeps the generic error.
        try:
            from services import entitlements as _entitlements  # local — avoid cycle
            product = (await asyncio.to_thread(
                _entitlements.fetch_products, [access_code_row["product_id"]]
            )).get(str(access_code_row["product_id"]))
            held_now = bool(product) and await asyncio.to_thread(
                _entitlements.has_course_entitlement, user_id, product["course_id"])
        except Exception:
            held_now = False
        if held_now:
            raise HTTPException(status_code=409, detail={
                "error_code": "already_has_course",
                "message": "Bạn đã có khoá này. Mã chưa được sử dụng.",
                "ref": request_id,
            })
    if status != "ok":
        raise _activation_error(RuntimeError("activation transaction rolled back"), message=unused_message,
                                context="activation transaction rolled back", ref=request_id)
    # (Phase-2.1 student-link + WF-1 cohort enroll moved to Step 3b above and
    # folded into the atomic, pre-consume enroll write — see W-5.)

    if promote_failure == "account_suspended":
        raise staff_security.account_suspended_exception(403)
    if promote_failure:
        raise safe_error(
            status_code=503, error_code="promote_incomplete", ref=request_id,
            message="Mã đã được kích hoạt cho tài khoản này nhưng chưa cấp được quyền "
                    "giảng viên — vui lòng liên hệ admin kèm mã tham chiếu.",
        )

    return {
        "success": True,
        "message": "Tài khoản đã được kích hoạt!",
    }


# ── PATCH /auth/profile ───────────────────────────────────────────────────────

# FE migration pilot 4 — FIRST require_flag adoption (ADR-010): flag
# `profile_update`, default enabled (missing row = on, legacy unaffected);
# admin flip via PATCH /admin/runtime-flags/profile_update is live within one
# 15 s cache window on every instance, killing the mutation for BOTH stacks
# at the backend seam. Disabled → 503 {"code": "feature_disabled", ...}.
@router.patch(
    "/profile",
    response_model=AuthProfileUpdateResponse,
    dependencies=[Depends(require_flag("profile_update"))],
)
async def update_profile(
    request: Request,
    payload: ProfileUpdate,
    response: Response,
    authorization: str | None = Header(default=None),
):
    # Pilot-3/4 checklist: private response — never shared-cacheable.
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    # LEARNERCORE-0063 FR-094: this route is exempt from the router gate, so it
    # re-checks the caller itself: 503 on a failed read, 403 when suspended,
    # the gate's 403 for an inactive account without learner_v2. An inactive
    # learner_v2 account ("Lần đầu vào") may set only these three fields.
    status = await activation_gate.aopen_learner_status(user_id)
    await session_gate.ensure_current(user_id, authorization, request.headers.get("user-agent"))
    if status == activation_gate.OPEN_INACTIVE:
        extra = payload.model_fields_set - INACTIVE_PROFILE_FIELDS
        if extra:
            raise HTTPException(status_code=403, detail=activation_gate.INACTIVE_DETAIL)

    updates: dict = {}
    if payload.target_band is not None:
        updates["target_band"] = payload.target_band
    if "exam_date" in payload.model_fields_set:
        exam_date = payload.exam_date.strip() if isinstance(payload.exam_date, str) else None
        updates["exam_date"] = exam_date or None
    if payload.self_level is not None:
        valid_levels = {"beginner", "intermediate", "upper_intermediate", "advanced"}
        if payload.self_level not in valid_levels:
            raise HTTPException(
                status_code=400,
                detail=f"self_level không hợp lệ. Phải là: {', '.join(valid_levels)}",
            )
        updates["self_level"] = payload.self_level
    if payload.preferred_topics is not None:
        updates["preferred_topics"] = payload.preferred_topics
    if payload.onboarding_completed is not None:
        updates["onboarding_completed"] = payload.onboarding_completed
    if payload.display_name is not None:
        updates["display_name"] = payload.display_name.strip()[:100]
    if payload.timezone is not None:
        updates["timezone"] = payload.timezone
    if payload.weekly_goal is not None:
        updates["weekly_goal"] = max(1, min(14, payload.weekly_goal))
    if payload.notification_email is not None:
        updates["notification_email"] = payload.notification_email

    if not updates:
        raise HTTPException(status_code=400, detail="Không có trường nào để cập nhật.")

    try:
        result = (
            await asyncio.to_thread(lambda: supabase_admin.table("users")
            .update(updates)
            .eq("id", user_id)
            .execute())
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Lỗi khi cập nhật profile: {e}")

    if not result.data:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")

    user = result.data[0]
    if status == activation_gate.OPEN_INACTIVE:
        activation_gate.log_inactive_open_request("PATCH", "/auth/profile", user_id)
    return {
        "id": user["id"],
        "email": user.get("email"),
        "display_name": user.get("display_name"),
        "avatar_url": user.get("avatar_url"),
        "role": user.get("role", "user"),
        "is_active": user.get("is_active", False),
        "onboarding_completed": user.get("onboarding_completed", False),
        "target_band": user.get("target_band"),
        "exam_date": str(user["exam_date"]) if user.get("exam_date") else None,
        "self_level": user.get("self_level"),
        "preferred_topics": user.get("preferred_topics") or [],
        "timezone": user.get("timezone") or "Asia/Ho_Chi_Minh",
        "weekly_goal": user.get("weekly_goal") or 5,
        "notification_email": user.get("notification_email", True),
    }


@router.post("/activate/preview", response_model=AuthActivatePreviewResponse)
async def preview_activate_account(
    payload: ActivateRequest,
    authorization: str | None = Header(default=None),
):
    """ENROLL-0060 T09 (1419): preview what an access code grants before redeeming it.

    Shares the rate-limit budget and read-only pre-check order with
    ``POST /auth/activate``. Never marks the code used; confirming still re-runs
    every check inside ``POST /auth/activate``.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    await asyncio.to_thread(lambda: _rate_limit_activate(user_id))
    request_id = current_request_id() or new_ref()
    checked = await _precheck_activation(
        payload, auth_user, request_id=request_id, preview=True,
    )
    from services import entitlements as _entitlements  # local — avoid cycle
    try:
        described = await asyncio.to_thread(
            _entitlements.describe_code_grant, checked["access_code_row"], user_id,
        )
    except Exception as e:
        raise safe_error(
            e, status_code=503, error_code="activation_unavailable",
            message=checked["unused_message"], context="activation preview describe",
            ref=request_id,
        ) from None
    if described.get("already_has_course"):
        raise HTTPException(status_code=409, detail={
            "error_code": "already_has_course",
            "message": _ACTIVATE_ALREADY_HAS_COURSE_MESSAGE,
            "ref": request_id,
        })
    return {
        "ok": True,
        "grants": {
            "kind": described.get("kind"),
            "course_label": described.get("course_label"),
            "cohort_label": described.get("cohort_label"),
            "days": described.get("days"),
            "expires_on": described.get("expires_on"),
            "ai_credits": described.get("ai_credits"),
            "code_expires_on": described.get("code_expires_on"),
        },
    }
