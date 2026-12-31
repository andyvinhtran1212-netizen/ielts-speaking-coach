import asyncio
import json
import logging
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from typing import Literal, Optional
from uuid import UUID, uuid4

from fastapi import APIRouter, BackgroundTasks, HTTPException, Header, Query
from pydantic import BaseModel, field_validator
from starlette.concurrency import run_in_threadpool

from models.session_contracts import (
    SessionAudioUrl,
    SessionDetailResponse,
    SessionListResponse,
    SessionStatsResponse,
)

from config import settings
from database import supabase_admin
from services.maintenance_guard import ablock_new_work_unless_resuming
from services.maintenance_guard import MAINTENANCE_RESPONSES
from services.core_attempt_observation import (
    admit_start, bind_owned_attempt, observe_operation,
)
from services.core_attempt_outcomes import observe_speaking_background
from services import activation_gate
from services import speaking_followup
from services import speaking_progress
from services import staff_guard
from services.recording_audio import attach_playback_urls, PLAYBACK_TTL
from services.errors import clip_user_values
from services.speaking_band_math import canonical_average, round_speaking_band as _round_band
from services.speaking_submission import submission_id, submission_revision
from services.question_visibility import redact_questions, should_reveal
from routers.auth import get_supabase_user
from services.class_assignment_service import (
    DeadlinePassedError,
    ItemNotFoundError,
    TaskMismatchError,
    attach_session_to_class_item,
    is_accepting_submissions,
    mark_item_submitted,
    sync_class_item_score,
    validate_class_item_for_session,
)
from services.class_archive_service import (
    cohort_archive_row,
    cohort_archived_by,
    require_class_item_accepts_work,
)
from services.access_code_permissions import (
    SPEAKING_PERMISSIONS,
    get_user_access_code_permissions_cached,
    get_user_session_quota,
    has_permission,
)
from services.retention import DEFAULT_WINDOW, RetentionPolicy, compute_expiry, content_purge_cutoff, should_touch
from services import retention_policy
from services.active_player_lifecycle import (
    is_active_player_expired_error,
    is_resume_active,
    require_resume_active,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/sessions", tags=["sessions"])


def _touch_last_accessed(session_id: str, last_accessed) -> None:
    """Throttled, fire-and-forget refresh of sessions.last_accessed_at (the second
    retention timer). Runs as a BackgroundTask so it never blocks the read, and
    swallows errors so a touch failure can't break GET /sessions/{id} (Pattern #29)."""
    try:
        if not should_touch(last_accessed):
            return
        supabase_admin.table("sessions").update(
            {"last_accessed_at": datetime.now(timezone.utc).isoformat()}
        ).eq("id", session_id).execute()
    except Exception as exc:  # noqa: BLE001 — touch is best-effort
        logger.warning("[retention] last_accessed_at touch failed for %s: %s", session_id, exc)

_VALID_MODES   = {"practice", "test_part", "test_full"}


def _compute_session_bands(session_id: str) -> dict:
    """
    Canonical aggregate: fetch all responses for session and compute band scores.

    Canonical field precedence (P criterion):
      - Use ``responses.final_band_p`` (pronunciation-adjusted) when set.
      - Fall back to ``responses.feedback.band_p`` (raw AI grade) otherwise.

    Canonical overall per response:
      - ``responses.final_overall_band``: pronunciation-adjusted overall for this response.
        Set by the pronunciation service ONLY — admin regrade clears it.
        Meaning:
          • Practice mode: pronunciation-tweaked overall (P-weighted delta applied to overall_band).
          • Test mode: avg(FC, LR, GRA, final_band_p) recomputed after pronunciation.
        This value is an intermediate artifact; it feeds _compute_session_bands but is
        never exposed as the session-level truth.  ``sessions.overall_band`` is the truth
        after finalization.
      - Falls back to ``responses.overall_band`` (raw AI overall) when not set.

    Session-level truth (written by update_session_bands / complete_session):
      - ``sessions.overall_band``  — canonical session overall (the authoritative value).
      - ``sessions.band_fc/lr/gra/p`` — canonical per-criterion averages.

    FC / LR / GRA always come from ``feedback.*`` (pronunciation does not adjust them).
    """
    r_res = (
        supabase_admin.table("responses")
        .select("question_id, overall_band, final_band_p, final_overall_band, feedback")
        .eq("session_id", session_id)
        .execute()
    )
    responses = speaking_followup.filter_followup_responses(
        supabase_admin, r_res.data or []
    )

    fc_vals, lr_vals, gra_vals, p_vals, r_bands = [], [], [], [], []
    for r in responses:
        # Overall-band fallback (practice mode — no criterion bands in feedback)
        final_ob = r.get("final_overall_band")
        ob = final_ob if final_ob is not None else r.get("overall_band")
        if ob is not None:
            r_bands.append(float(ob))

        raw = r.get("feedback")
        if not raw:
            continue
        try:
            fb = json.loads(raw) if isinstance(raw, str) else raw
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(fb, dict):
            continue

        for vals, key in ((fc_vals, "band_fc"), (lr_vals, "band_lr"), (gra_vals, "band_gra")):
            v = fb.get(key)
            if v is not None:
                try:
                    vals.append(float(v))
                except (TypeError, ValueError):
                    pass

        # P criterion: pronunciation-adjusted when available, else raw AI grade
        final_p = r.get("final_band_p")
        if final_p is not None:
            p_vals.append(float(final_p))
        else:
            v = fb.get("band_p")
            if v is not None:
                try:
                    p_vals.append(float(v))
                except (TypeError, ValueError):
                    pass

    criteria_bands: dict = {
        "band_fc":  _round_band(sum(fc_vals)  / len(fc_vals))  if fc_vals  else None,
        "band_lr":  _round_band(sum(lr_vals)  / len(lr_vals))  if lr_vals  else None,
        "band_gra": _round_band(sum(gra_vals) / len(gra_vals)) if gra_vals else None,
        "band_p":   _round_band(sum(p_vals)   / len(p_vals))   if p_vals   else None,
    }
    scored = [v for v in criteria_bands.values() if v is not None]
    overall_band = (
        _round_band(sum(scored) / len(scored)) if scored
        else (_round_band(sum(r_bands) / len(r_bands)) if r_bands else None)
    )
    return {"overall_band": overall_band, **criteria_bands}


def update_session_bands(session_id: str) -> None:
    """
    Re-aggregate band scores for a session and persist them (no status change).
    Called by the pronunciation endpoint after writing final_band_p so that the
    session aggregate immediately reflects pronunciation-adjusted scores.
    Safe to call on completed or in-progress sessions.
    """
    try:
        bands = _compute_session_bands(session_id)
    except Exception as e:
        # Mục 14 (B5): make the silent failure observable. This runs as a
        # background task after pronunciation; if it dies quietly the session
        # keeps stale (pre-pronunciation) bands and nobody notices.
        logger.error(
            "[update_session_bands][metric] band_recompute_failed=1 session=%s: %s "
            "— pronunciation-adjusted bands NOT persisted", session_id, e,
        )
        return

    payload = {k: v for k, v in bands.items() if v is not None}
    if not payload:
        return
    try:
        supabase_admin.table("sessions").update(payload).eq("id", session_id).execute()
        logger.info("[update_session_bands] session=%s bands=%s", session_id, payload)
        # GĐ 2 — the band just changed, so a class assignment pointing at this
        # session is now showing a stale score. Score only; the hand-in time and
        # its late/on-time verdict are untouched.
        sync_class_item_score(supabase_admin, session_id)
    except Exception as e:
        logger.error(
            "[update_session_bands][metric] band_persist_failed=1 session=%s: %s "
            "— user will see stale bands", session_id, e,
        )


# Maps session mode → required permission scope
_MODE_SCOPE: dict[str, str] = {
    "practice":  "practice_single",
    "test_part": "practice_part",
    "test_full": "practice_full",
}


# ── Request models ─────────────────────────────────────────────────────────────

class CreateSessionBody(BaseModel):
    mode: str
    part: int
    topic: str
    # When set, this session is part of a sealed 4-skill mock sitting. It is
    # linked at creation (before any response is graded) so per-response speaking
    # grading is sealed from the first answer.
    sitting_id: str | None = None
    # For Full Test Part 2/3 the client identifies only the immediately prior
    # session. The server resolves the canonical attempt id from that owned row;
    # callers never get to choose an attempt id themselves.
    previous_session_id: str | None = None
    # GĐ 2 — when set, this session answers a class assignment. Linked at
    # creation, exactly like sitting_id, so PATCH /complete can record the
    # hand-in without having to guess from the topic string.
    class_assignment_item_id: str | None = None
    # Optional idempotency identity for a retryable plain session create. The
    # UUID becomes sessions.id through the v2 atomic-create RPC, so a
    # network-after-commit retry returns the same row rather than burning a
    # second daily slot. Linked class/mock creates keep their established path
    # until their post-create hooks can report replay state explicitly.
    client_session_id: UUID | None = None
    # Capability marker added with migration 216. Browsers that do not send it
    # are N-1 and must be pinned Legacy at INSERT time; current players send
    # claim-v1 and receive an unclaimed row which their stable player claims
    # before any canonical read/write.
    renderer_affinity_protocol: Literal["claim-v1"] | None = None

    @field_validator("mode")
    @classmethod
    def validate_mode(cls, v):
        if v not in _VALID_MODES:
            raise ValueError(f"mode phải là một trong: {sorted(_VALID_MODES)}")
        return v

    @field_validator("part")
    @classmethod
    def validate_part(cls, v):
        if v not in (1, 2, 3):
            raise ValueError("part phải là 1, 2, hoặc 3")
        return v

    @field_validator("topic")
    @classmethod
    def validate_topic(cls, v):
        if not v.strip():
            raise ValueError("topic không được để trống")
        return v.strip()

    @field_validator("previous_session_id")
    @classmethod
    def validate_previous_session_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        session_id = value.strip()
        if not session_id:
            raise ValueError("previous_session_id không được để trống")
        return session_id


class ClaimRendererAffinityBody(BaseModel):
    renderer_affinity: Literal["legacy", "next"]


class FinalizeFullTestBody(BaseModel):
    p1_id: str
    p2_id: str
    p3_id: str

    @field_validator("p1_id", "p2_id", "p3_id")
    @classmethod
    def validate_session_id(cls, value: str) -> str:
        session_id = value.strip()
        if not session_id:
            raise ValueError("session ID không được để trống")
        return session_id


# ── Shared guards ─────────────────────────────────────────────────────────────

def _owned_session_exists(user_id: str, session_id) -> bool:
    """True when ``session_id`` is a session this user already created (FR-016 idempotent replay)."""
    res = (supabase_admin.table("sessions").select("id")
           .eq("id", str(session_id)).eq("user_id", user_id).limit(1).execute())
    return bool(res.data)


def _require_permission(user_id: str, mode: str) -> None:
    """Assert user holds the scope required for the requested session mode.

    PR1 single-source: read the LIVE access-code permissions instead of the
    users.permissions snapshot, so a revoke / access-change is instant. The
    live query honors access_codes.is_revoked/is_active/expires_at AND
    user_code_assignments.is_active (per-user revoke). has_permission honors the
    "all" wildcard (ADMIN_OVERRIDE_PERMISSION="all"), so a live ["all"] code
    keeps all modes.
    """
    required = _MODE_SCOPE.get(mode)
    if not required:
        return  # unknown mode — field_validator above will reject it first

    # W-03 — permission means "active account AND holds the scope": a code or
    # assignment on an account that never activated grants nothing.
    activation_gate.ensure_account_active(user_id)

    try:
        perms = get_user_access_code_permissions_cached(user_id)
    except Exception as e:
        logger.error("[sessions] permission lookup failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra quyền. Vui lòng thử lại.") from None

    if has_permission(perms, required):
        return
    if _course_speaking_entitlement(user_id):
        return

    from services.expired_code_notice import expired_scope_403_detail
    raise HTTPException(
        status_code=403,
        detail=expired_scope_403_detail(
            user_id,
            (required,),
            f"Tài khoản không có quyền sử dụng chế độ này (cần: {required})",
            live_permissions=perms,
        ),
    )


def _course_speaking_entitlement(user_id: str) -> bool:
    """COURSEACCESS-0055 G04-T07 (plan 5.6): while ``credit_metering`` is on,
    a course entitlement whose product has ``speaking`` admits every Speaking
    mode; its gradings are then metered (credits.charge_plan → 'entitlement').
    Checked only after the access-code scope failed, so a code holder's path
    and query count are unchanged. Fail-closed: a flag or entitlement read
    error never admits (the caller's 403 stands) and is logged."""
    from services import credits, entitlements
    try:
        if not credits._metering_on():
            return False
        return entitlements.has_feature_entitlement(user_id, "speaking")
    except Exception as e:  # CreditUnavailable included
        logger.warning("[sessions] course speaking entitlement lookup failed user=%s: %s", user_id, e)
        return False


def _require_active(user_id: str) -> None:
    # W-03 — the router gate already confirmed this account in this request;
    # don't re-query (the memo never outlives the request).
    if activation_gate.confirmed_active(user_id):
        return
    try:
        r = (
            supabase_admin.table("users")
            .select("is_active")
            .eq("id", user_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[sessions] account lookup failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra tài khoản. Vui lòng thử lại.") from None

    if not r.data or not r.data[0].get("is_active"):
        raise HTTPException(status_code=403, detail="Tài khoản chưa được kích hoạt")


def _prepare_mock_speaking_create_sync(
    user_id: str,
    sitting_id: str,
    part: int,
    requested_topic: str | None = None,
) -> dict:
    """Validate mock sitting admission, resolve topic, and decide Part 1 action off-loop."""
    from services import mock_exam_service

    mock_sitting = mock_exam_service.validate_sitting_for_speaking(sitting_id, user_id)
    mock_exam = mock_exam_service.get_published_exam_by_id(mock_sitting["mock_exam_id"])
    server_topic = mock_exam_service.resolve_mock_speaking_topic(mock_exam, part)
    if part == 2 and not server_topic and (requested_topic or "").strip().lower() in ("", "general"):
        # An older exam without a Part 2 topic. The learner has already recorded
        # Part 1 and the admin can no longer edit a sat exam, so never stop here:
        # use the first Part 1 topic, as before 847.
        part1_topic = mock_exam_service.resolve_mock_speaking_topic(mock_exam, 1)
        if not part1_topic:
            raise mock_exam_service.SittingConflictError(
                "Đề thi thử chưa có chủ đề Speaking Part 2."
            )
        server_topic = part1_topic.split("|||")[0]
        logger.warning(
            "[mock-exam] exam has no Speaking Part 2 topic; using its first Part 1 topic exam_id=%s sitting=%s",
            (mock_exam or {}).get("id"), sitting_id,
        )
    decision = mock_exam_service.resolve_mock_speaking_action(sitting_id, user_id)
    if decision["action"] == "already_submitted":
        try:
            mock_exam_service.record_speaking(
                sitting_id, user_id, list(decision["submitted_session_ids"]),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[sessions] failed reconciling submitted speaking sitting=%s: %s",
                sitting_id, exc,
            )
        raise mock_exam_service.SittingConflictError(
            "Phần thi Speaking đã được nộp. Không thể tạo lượt mới."
        )
    active_p1 = None
    mock_session_id = None
    if part == 1:
        if decision["action"] == "resume":
            active_p1 = decision["active_part1"]
        else:
            mock_session_id = mock_exam_service.deterministic_mock_speaking_session_id(
                sitting_id, user_id, decision["expired_count"]
            )
    return {
        "server_topic": server_topic,
        "active_part1": active_p1,
        "mock_session_id": mock_session_id,
    }


def _check_mock_preseed_safe_sync(session_id: str) -> bool:
    """Return True iff the orphan session has persisted responses (must reject)."""
    existing_resp = (
        supabase_admin.table("responses")
        .select("id")
        .eq("session_id", session_id)
        .limit(1)
        .execute()
    )
    return bool(existing_resp.data)


def _mock_sitting_entitles_speaking(
    user_id: str,
    sitting_id: str | None,
    mode: str | None,
) -> bool:
    """True only when a verified mock sitting exempts test_full permission/quota."""
    if not sitting_id or mode != "test_full":
        return False
    from services import mock_exam_service

    try:
        mock_exam_service.validate_sitting_for_speaking(str(sitting_id), str(user_id))
        return True
    except (
        mock_exam_service.NotFoundError,
        PermissionError,
        mock_exam_service.SittingConflictError,
    ):
        return False


def require_speaking_entitlement(user_id: str, session: dict | None) -> None:
    """Re-check create_session's admission on every paid Speaking step.

    Question generation, grading and pronunciation spend AI budget, so they
    must not trust that the session row was created through POST /sessions
    (audit F04: a client could INSERT one directly before migration 320) or
    that the account is still entitled. The account must be active and hold
    the session mode's scope, unless the session answers a class assignment —
    the same assignment entitlement create_session grants. Without a session
    (the cue-card generator) any Speaking scope is required.
    """
    _require_active(user_id)
    if session is None:
        try:
            perms = get_user_access_code_permissions_cached(user_id)
        except Exception as e:
            logger.error("[sessions] speaking entitlement lookup failed: %s", e, exc_info=True)
            raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra quyền. Vui lòng thử lại.") from None
        if not any(has_permission(perms, scope) for scope in sorted(SPEAKING_PERMISSIONS)) \
                and not _course_speaking_entitlement(user_id):
            from services.expired_code_notice import expired_scope_403_detail
            raise HTTPException(
                status_code=403,
                detail=expired_scope_403_detail(
                    user_id,
                    sorted(SPEAKING_PERMISSIONS),
                    "Tài khoản không có quyền sử dụng Speaking",
                    live_permissions=perms,
                ),
            )
        return
    if session.get("class_assignment_item_id"):
        return
    if _mock_sitting_entitles_speaking(
        user_id, session.get("sitting_id"), session.get("mode")
    ):
        return
    _require_permission(user_id, session.get("mode") or "practice")


async def refuse_if_class_session_archived(session: dict) -> None:
    """CLASSARCHIVE-0030 FR-004 (Variant A) for a Speaking session in progress.

    An archived class takes no new answer or hand-in for its items, also on a
    session started before the archive (research.md §5 has no Speaking
    exception). Learner 409 ``cohort_archived``; a legacy inactive class and a
    session without a class item pass. A failed read refuses with a generic
    500: a gate must not open on a failed read.
    """
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        return
    try:
        await asyncio.to_thread(
            require_class_item_accepts_work, supabase_admin, item_id, learner=True)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[sessions] class archive check failed session=%s: %s",
                     session.get("id"), exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra trạng thái lớp. Vui lòng thử lại.") from None


def _resolve_full_test_attempt_id(user_id: str, body: CreateSessionBody) -> str | None:
    """Resolve Part 2/3 membership from the immediately preceding owned row.

    Part 1 receives a fresh id from migration 200's insert trigger. Non-Full-Test
    modes may not smuggle a predecessor. This keeps chain identity canonical on
    the server and makes a manipulated client payload harmless.
    """
    previous_id = body.previous_session_id
    if body.mode != "test_full":
        if previous_id:
            raise HTTPException(400, "previous_session_id chỉ dùng cho Full Test")
        return None
    if body.part == 1:
        if previous_id:
            raise HTTPException(400, "Full Test Part 1 không được có session trước đó")
        return None
    if not previous_id:
        raise HTTPException(
            400,
            f"Full Test Part {body.part} cần session Part {body.part - 1} liền trước",
        )
    try:
        result = (
            supabase_admin.table("sessions")
            .select(
                "id, mode, part, status, full_test_attempt_id, "
                "resume_expires_at"
            )
            .eq("id", previous_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[sessions] full test chain lookup failed: %s", e, exc_info=True)
        raise HTTPException(500, "Lỗi khi kiểm tra chuỗi Full Test. Vui lòng thử lại.") from None

    row = (result.data or [None])[0]
    if (
        not row
        or row.get("mode") != "test_full"
        or row.get("part") != body.part - 1
        or row.get("status") != "in_progress"
    ):
        raise HTTPException(
            400,
            f"Session trước đó không phải Full Test Part {body.part - 1} đang làm",
        )
    require_resume_active(row)
    attempt_id = str(row.get("full_test_attempt_id") or "").strip()
    if not attempt_id:
        raise HTTPException(
            409,
            "Session Full Test cũ chưa có mã chuỗi an toàn. Hãy bắt đầu lại Full Test.",
        )
    return attempt_id


def _rollback_unstarted_session(session_id: str) -> None:
    """Best-effort rollback for a session that has not been returned yet."""
    try:
        supabase_admin.table("sessions").delete().eq("id", session_id).execute()
    except Exception as e:
        logger.critical(
            "[create_session] failed to roll back unstarted session=%s: %s",
            session_id,
            e,
        )


def _session_create_payload(session: dict) -> dict:
    return {
        "session_id": session["id"],
        "mode": session["mode"],
        "part": session["part"],
        "topic": session["topic"],
        "started_at": session["started_at"],
        "status": session["status"],
        "resume_expires_at": session.get("resume_expires_at"),
        "full_test_attempt_id": session.get("full_test_attempt_id"),
    }


def _find_replayable_full_test_part(
    user_id: str,
    attempt_id: str | None,
    body: CreateSessionBody,
) -> dict | None:
    """Return the already-created next Part after a lost POST response.

    The client supplies only the immediately preceding session. The canonical
    attempt id has already been resolved from that owned row, so this lookup
    cannot be redirected to another attempt by manipulating the request.
    """
    if body.mode != "test_full" or body.part == 1 or not attempt_id:
        return None
    try:
        result = (
            supabase_admin.table("sessions")
            .select(
                "id, mode, part, topic, started_at, status, sitting_id, "
                "class_assignment_item_id, full_test_attempt_id, resume_expires_at"
            )
            .eq("user_id", user_id)
            .eq("full_test_attempt_id", attempt_id)
            .eq("part", body.part)
            .limit(2)
            .execute()
        )
    except Exception as exc:
        logger.error("[sessions] full test part replay lookup failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi kiểm tra Part Full Test đã tạo. Vui lòng thử lại.") from None

    rows = result.data or []
    if not rows:
        return None
    if len(rows) != 1:
        raise HTTPException(409, "Full Test có nhiều session cho cùng một Part")
    session = rows[0]
    require_resume_active(session)
    sitting_matches = session.get("sitting_id") in {None, body.sitting_id}
    payload_matches = (
        session.get("mode") == "test_full"
        and session.get("part") == body.part
        and session.get("status") == "in_progress"
        and sitting_matches
        and session.get("class_assignment_item_id") == body.class_assignment_item_id
    )
    if not payload_matches:
        raise HTTPException(409, "Part Full Test đã tồn tại với dữ liệu khác")
    return session


def _bind_session_to_mock_if_requested(
    session_id: str,
    user_id: str,
    sitting_id: str | None,
) -> None:
    if not sitting_id:
        return
    from services import mock_exam_service
    try:
        mock_exam_service.bind_session_to_sitting(session_id, user_id, sitting_id)
    except (
        mock_exam_service.NotFoundError,
        PermissionError,
        mock_exam_service.SittingConflictError,
    ) as exc:
        raise HTTPException(status_code=400, detail=f"Không gắn được session vào kỳ thi: {exc}")


def _create_session_preflight_sync(
    user_id: str,
    body: CreateSessionBody,
) -> tuple[str | None, dict | None, bool, str | None, str]:
    """Block 1 of create_session: active/class/permission checks and replay lookup."""
    _require_active(user_id)

    # GĐ 2 — validate the class assignment FIRST, for two reasons.
    #
    # It must happen before the session is created, or a rejection (stale
    # params, an assignment archived between /start and here) still burns one of
    # the student's daily slots on a session they cannot hand in.
    #
    # And a valid assignment ENTITLES its own mode. Access codes are scoped per
    # mode (practice_single / practice_part / …), so a student holding only
    # practice_single who is given a test_part task was counted as assigned,
    # could see it in /api/class/my-assignments, and got a 403 every time they
    # opened it — homework they can see and can never do. The teacher assigning
    # it is the authorisation. This mirrors the existing Writing bridge, where
    # holding a writing assignment unlocks the Writing card
    # (services/access_code_permissions.student_has_writing_assignment).
    entitled_by_assignment = False
    if body.class_assignment_item_id:
        try:
            validate_class_item_for_session(
                supabase_admin, user_id, body.class_assignment_item_id,
                session_mode=body.mode, session_part=body.part, session_topic=body.topic,
            )
            entitled_by_assignment = True
        except DeadlinePassedError as e:
            raise HTTPException(409, str(e))
        except (ItemNotFoundError, TaskMismatchError) as e:
            raise HTTPException(status_code=400, detail=str(e))

    entitled_by_mock = False
    mock_session_id: str | None = None
    effective_topic = body.topic
    if body.sitting_id and body.mode == "test_full":
        from services import mock_exam_service

        try:
            mock_prep = _prepare_mock_speaking_create_sync(
                user_id,
                body.sitting_id,
                body.part,
                body.topic,
            )
        except mock_exam_service.NotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except mock_exam_service.SittingConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        except RuntimeError as exc:
            if "mock_speaking_session_secret_missing" in str(exc):
                raise HTTPException(
                    status_code=503,
                    detail="Hệ thống tạm thời chưa sẵn sàng để tạo phiên thi Speaking.",
                ) from None
            raise
        entitled_by_mock = True
        if mock_prep["server_topic"]:
            effective_topic = mock_prep["server_topic"]
        if mock_prep["active_part1"]:
            return None, mock_prep["active_part1"], entitled_by_mock, None, effective_topic
        mock_session_id = mock_prep["mock_session_id"]

    if not entitled_by_assignment and not entitled_by_mock:
        _require_permission(user_id, body.mode)

    # Resolve this before consuming a daily slot. Part 2/3 membership comes
    # only from the immediately preceding owned session; the caller cannot
    # choose or replay a raw attempt identifier.
    full_test_attempt_id = _resolve_full_test_attempt_id(user_id, body)
    replay_session = _find_replayable_full_test_part(user_id, full_test_attempt_id, body)
    if replay_session:
        _bind_session_to_mock_if_requested(
            replay_session["id"], user_id, body.sitting_id,
        )
        return full_test_attempt_id, replay_session, entitled_by_mock, mock_session_id, effective_topic
    return full_test_attempt_id, None, entitled_by_mock, mock_session_id, effective_topic


def _create_session_quota_sync(
    auth_user: dict,
    authorization: str | None,
    user_id: str,
    entitled_by_mock: bool = False,
) -> bool:
    """Block 2 of create_session: soft admin check and per-code lifetime quota."""
    # Admin bypass — admins không bị giới hạn quota. Soft check through the
    # staff guard (ADMINAAL2-0032 Q7): an admin without a satisfied second
    # factor under ADMIN_AAL2_ENFORCE, or a failed lookup, gets the learner quota.
    is_admin = staff_guard.holds_admin_privilege(auth_user, authorization, db=supabase_admin)

    # Per-code lifetime quota (Sprint 5.2 wish #1), via the canonical quota so
    # admin display and enforcement agree. session_limit = total lượt a code
    # grants (NULL = unlimited); multi-code = SUM of live codes' limits.
    # "used" counts ONLY COMPLETED sessions — abandoned in_progress sessions
    # do NOT consume a lượt (counting them locked students out unfairly).
    # SEPARATE from the daily cap below — both must pass. Kept in Python because
    # it counts completed sessions, so it is NOT raceable at creation time.
    if not is_admin and not entitled_by_mock:
        try:
            quota = get_user_session_quota(user_id)
        except Exception as e:
            logger.error("[sessions] quota lookup failed: %s", e, exc_info=True)
            raise HTTPException(status_code=500, detail="Lỗi khi kiểm tra quota. Vui lòng thử lại.") from None

        if not quota["unlimited"] and quota["used"] >= quota["limit"]:
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Bạn đã dùng hết {quota['limit']} lượt của mã kích hoạt. "
                    f"Liên hệ quản trị viên để được cấp thêm lượt."
                ),
            )
    return is_admin


def _create_session_write_sync(
    user_id: str,
    body: CreateSessionBody,
    full_test_attempt_id: str | None,
    rpc_name: str,
    rpc_params: dict,
    legacy_rpc_name: str,
    legacy_rpc_params: dict,
    creation_receipt_enabled: bool,
    mock_session_id: UUID | None = None,
) -> tuple[dict, bool, bool]:
    """Block 3 of create_session: atomic RPC through class/mock binding in one worker."""
    try:
        try:
            result = supabase_admin.rpc(rpc_name, rpc_params).execute()
        except Exception as rpc_error:
            # Only a structured PostgREST schema-cache miss proves v4 never
            # ran. NEVER fall back on timeout, auth/permission or SQL errors:
            # the original write may already have committed or been rejected.
            if (not creation_receipt_enabled or getattr(rpc_error, "code", None) != "PGRST202"
                    or "fn_create_session_daily_capped_v4" not in str(getattr(rpc_error, "message", ""))):
                raise
            logger.error("[create_session] creation_receipt_rpc_missing; legacy path used; evidence incomplete")
            creation_receipt_enabled = False
            result = supabase_admin.rpc(legacy_rpc_name, legacy_rpc_params).execute()
    except Exception as e:
        if "daily_quota_exceeded" in str(e):
            raise HTTPException(
                status_code=429,
                detail=(
                    f"Bạn đã đạt giới hạn {settings.MAX_SESSIONS_PER_USER_PER_DAY} "
                    f"sessions hôm nay. Hãy thử lại vào ngày mai."
                ),
            )
        if "session_id_conflict" in str(e):
            raise HTTPException(status_code=409, detail="Mã tạo phiên đã được dùng cho yêu cầu khác")
        logger.error("[sessions] create failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể tạo session. Vui lòng thử lại.") from None

    rows = result.data or []
    if not rows:
        raise HTTPException(status_code=500, detail="Không thể tạo session")
    s = rows[0]
    created = body.client_session_id is None
    if creation_receipt_enabled:
        if (len(rows) != 1 or not isinstance(s, dict)
                or not isinstance(s.get("session_data"), dict) or type(s.get("created")) is not bool):
            logger.error("[create_session] invalid atomic creation receipt")
            raise HTTPException(status_code=503, detail="Không thể xác nhận lượt làm bài. Vui lòng thử lại.")
        created, s = s["created"], s["session_data"]

    # Mục 847 (anti-preseed & orphan self-heal): if a deterministic mock Part 1
    # session ID matched an existing row that was NOT bound to this sitting,
    # reject it when it already holds responses (pre-seeded practice exploit).
    # If it has 0 responses, it is an orphan from a failed bind_session_to_sitting
    # and we safely proceed to re-bind it below.
    if mock_session_id and body.sitting_id:
        existing_sitting = s.get("sitting_id")
        if existing_sitting and str(existing_sitting) != str(body.sitting_id):
            raise HTTPException(status_code=409, detail="Phiên đã thuộc về một kỳ thi khác.")
        if not existing_sitting:
            try:
                has_responses = _check_mock_preseed_safe_sync(s["id"])
            except Exception as exc:
                logger.error("[create_session] mock preseed check failed session=%s: %s", s["id"], exc)
                raise HTTPException(status_code=500, detail="Không thể kiểm tra phiên thi. Vui lòng thử lại.") from None
            if has_responses:
                raise HTTPException(
                    status_code=409,
                    detail="Phiên Speaking đã có câu trả lời và không thể gắn vào kỳ thi.",
                )

    # Migration 200's trigger creates Part 1's canonical id atomically with the
    # row. Later parts inherit the id resolved above. The partial unique index on
    # (attempt, part) closes double-click/replay races at the database boundary.
    if body.mode == "test_full":
        if body.part == 1:
            if not s.get("full_test_attempt_id"):
                _rollback_unstarted_session(s["id"])
                raise HTTPException(
                    status_code=503,
                    detail="Full Test đang được cập nhật. Vui lòng thử lại sau.",
                )
        else:
            try:
                supabase_admin.table("sessions").update({
                    "full_test_attempt_id": full_test_attempt_id,
                }).eq("id", s["id"]).eq("user_id", user_id).execute()
            except Exception as e:
                _rollback_unstarted_session(s["id"])
                conflict = (
                    "uq_sessions_full_test_attempt_part" in str(e)
                    or "duplicate key" in str(e).lower()
                )
                if conflict:
                    replay_session = _find_replayable_full_test_part(
                        user_id, full_test_attempt_id, body,
                    )
                    if replay_session:
                        _bind_session_to_mock_if_requested(
                            replay_session["id"], user_id, body.sitting_id,
                        )
                        return replay_session, False, True
                raise HTTPException(
                    status_code=409 if conflict else 500,
                    detail=(
                        "Part này của Full Test đã được tạo. Hãy mở lại bài đang làm."
                        if conflict else "Không nối được phần tiếp theo của Full Test. Hãy thử lại."
                    ),
                )
            s["full_test_attempt_id"] = full_test_attempt_id

    # GĐ 2 — class assignment: write the link so PATCH /complete can record the
    # hand-in. Validation already happened BEFORE the session was created (see
    # above), so the only thing that can fail here is the UPDATE itself.
    #
    # If it does, the session is deleted rather than returned. A session returned
    # without the link is worse than no session: the student records their answer,
    # completes it, and the teacher still sees "chưa nộp" with nothing to point at
    # — and it would also have consumed one of their daily slots. Nothing has been
    # recorded against it yet, so removing it loses no work.
    if body.class_assignment_item_id:
        linked = False
        try:
            linked = attach_session_to_class_item(
                supabase_admin, s["id"], user_id, body.class_assignment_item_id
            )
        except Exception as e:
            logger.warning(
                "[create_session] class item link failed session=%s item=%s: %s",
                s["id"], body.class_assignment_item_id, e,
            )
        if not linked:
            try:
                supabase_admin.table("sessions").delete().eq("id", s["id"]).execute()
            except Exception as e:
                logger.warning("[create_session] could not roll back session=%s: %s", s["id"], e)
            raise HTTPException(
                status_code=500,
                detail="Không gắn được phiên vào bài tập của lớp. Hãy thử lại.",
            )

    # Mock sitting: link the session AT CREATION (before any response can be
    # graded) so per-response speaking grading is sealed. Validated inside.
    # Mục 656 (D-790): clean up ONLY a session newly created by this request
    # (and only when sitting_id is still NULL, so a committed-but-lost-response
    # bind keeps the session intact), then re-raise the exact original error.
    try:
        _bind_session_to_mock_if_requested(s["id"], user_id, body.sitting_id)
    except Exception:
        if created:
            try:
                (
                    supabase_admin.table("sessions")
                    .delete()
                    .eq("id", s["id"])
                    .eq("user_id", user_id)
                    .is_("sitting_id", "null")
                    .execute()
                )
            except Exception as del_exc:
                logger.warning(
                    "[create_session] could not roll back unlinked mock session=%s: %s",
                    s["id"],
                    del_exc,
                )
        raise
    return s, created, False


# ── POST /sessions ─────────────────────────────────────────────────────────────

@router.post("", responses=MAINTENANCE_RESPONSES)
@observe_operation("speaking", "start", correlate_by=("body",))
async def create_session(
    body: CreateSessionBody,
    authorization: str | None = Header(default=None),
):
    """
    Tạo session mới. Yêu cầu tài khoản đã được kích hoạt (is_active=true).
    Không giới hạn số session mỗi ngày, trừ khi MAX_SESSIONS_PER_USER_PER_DAY > 0.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    if body.client_session_id and (body.sitting_id or body.class_assignment_item_id):
        raise HTTPException(
            status_code=400,
            detail="client_session_id chỉ dùng cho phiên luyện không gắn bài lớp/kỳ thi",
        )

    full_test_attempt_id, replay_session, entitled_by_mock, mock_session_id, effective_topic = await run_in_threadpool(
        _create_session_preflight_sync, user_id, body,
    )
    if replay_session:
        bind_owned_attempt(replay_session)
        return _session_create_payload(replay_session)

    # FR-016 maintenance: a session that belongs to something already running is
    # never refused: a mock sitting (sitting_id), or Part 2/3 of a Full Test whose
    # previous Part is still in progress (full_test_attempt_id). A standalone or
    # Full Test Part 1 session is new work. The replay branch above returned.
    # A retry that carries the client_session_id of a session this user already created is an
    # idempotent replay (the RPC returns that row, inserts nothing): the response was lost, the
    # session exists and its clock runs, so it is not new work.
    if not body.sitting_id and full_test_attempt_id is None:
        await ablock_new_work_unless_resuming(
            lambda: bool(body.client_session_id) and _owned_session_exists(user_id, body.client_session_id)
        )

    is_admin = await run_in_threadpool(
        _create_session_quota_sync, auth_user, authorization, user_id, entitled_by_mock,
    )

    # Vietnam study-day start (00:00 Asia/Ho_Chi_Minh in UTC). Computed here
    # (not in SQL) so the day-boundary logic stays in one place and resets
    # daily session caps at 00:00 Vietnam time without changing the SQL RPC.
    from services.study_day import vn_day_start_utc

    today_start = vn_day_start_utc().isoformat()

    # Check Full Test Speaking credits before consuming daily quota or calling RPC.
    # C6: check existing client_session_id BEFORE checking credit balance; fail-open on read error.
    if body.mode == "test_full" and body.part == 1 and not body.sitting_id:
        skip_credit_preflight = False
        if body.client_session_id:
            try:
                skip_credit_preflight = await run_in_threadpool(
                    _owned_session_exists, user_id, body.client_session_id,
                )
            except Exception as exc:
                logger.warning(
                    "[sessions] client_session_id lookup failed before credit preflight user=%s: %s",
                    user_id, type(exc).__name__,
                )
                skip_credit_preflight = True
        if not skip_credit_preflight:
            from services import credits
            try:
                preflight = await run_in_threadpool(
                    credits.check_full_test_credits,
                    user_id,
                    class_assignment_item_id=body.class_assignment_item_id,
                    sitting_id=body.sitting_id,
                )
            except Exception as exc:
                logger.warning(
                    "[sessions] full test credit preflight failed user=%s: %s",
                    user_id, type(exc).__name__,
                )
                preflight = {"metered": False}
            if preflight.get("metered") and int(preflight["balance"]) < int(preflight["required"]):
                balance = int(preflight["balance"])
                required = int(preflight["required"])
                credit_source = preflight["credit_source"]
                msg = (
                    f"Full Test cần {required} lượt chấm AI, bạn còn {balance} lượt Speaking. "
                    + (
                        "Liên hệ giáo viên để được cấp thêm."
                        if credit_source == "class"
                        else "Xem khoá học và lượt AI để bổ sung lượt."
                    )
                )
                if balance >= 1:
                    msg += " Bạn vẫn luyện từng Part được."
                raise HTTPException(
                    status_code=402,
                    detail={
                        "error_code": "insufficient_credits",
                        "credit_source": credit_source,
                        "balance": balance,
                        "required": required,
                        "message": msg,
                    },
                )

    # Create session — L7: the daily-cap count-then-insert is done atomically in
    # fn_create_session_daily_capped (migration 126) under a per-user advisory
    # lock, so concurrent POST /sessions can't both slip under the daily cap.
    # The RPC needs a ceiling, so "no cap" (setting <= 0, the default) and the
    # admin bypass both pass an effectively-unlimited one.
    daily_cap = settings.MAX_SESSIONS_PER_USER_PER_DAY
    max_daily = 2_000_000_000 if is_admin or daily_cap <= 0 else daily_cap
    affinity_aware = body.renderer_affinity_protocol == "claim-v1"
    new_session_affinity = None if affinity_aware else "legacy"
    # Mục 847: mock Full Test parts MUST always use v3 or v4 (never v1) so
    # p_session_id deduplicates concurrent clicks and heals failed sitting_id binds.
    force_v3_for_mock = bool(mock_session_id or (body.sitting_id and body.mode == "test_full"))
    rpc_name = (
        "fn_create_session_daily_capped_v3"
        if (affinity_aware or force_v3_for_mock)
        else (
            "fn_create_session_daily_capped_v2"
            if body.client_session_id
            else "fn_create_session_daily_capped"
        )
    )
    rpc_params = {
        "p_user_id":   user_id,
        "p_mode":      body.mode,
        "p_part":      body.part,
        "p_topic":     effective_topic,
        "p_day_start": today_start,
        "p_max_daily": max_daily,
    }
    if affinity_aware or force_v3_for_mock:
        # v3 explicitly inserts NULL (or "legacy" for non-claim-v1 mock starts).
        rpc_params["p_session_id"] = str(mock_session_id or body.client_session_id or uuid4())
        rpc_params["p_renderer_affinity"] = new_session_affinity
    elif body.client_session_id:
        rpc_params["p_session_id"] = str(body.client_session_id)

    legacy_rpc_name, legacy_rpc_params = rpc_name, dict(rpc_params)
    creation_receipt_enabled = (settings.CORE_ATTEMPT_EVIDENCE_ENABLED
                                and settings.SPEAKING_CREATION_RECEIPT_ENABLED)
    if creation_receipt_enabled:
        # v4 preserves v3 rules under the same quota/idempotency locks, adding an
        # atomic created-vs-replay fact. Legacy and first-claim affinities keep
        # exactly the same values as the flag-off v1/v2/v3 paths above.
        rpc_name = "fn_create_session_daily_capped_v4"
        rpc_params.setdefault("p_session_id", str(mock_session_id or body.client_session_id or uuid4()))
        rpc_params.setdefault("p_renderer_affinity", new_session_affinity)

    admit_start(attempt_kind="speaking_full_test" if body.mode == "test_full" else "speaking_session")
    s, created, is_replay = await run_in_threadpool(
        _create_session_write_sync,
        user_id,
        body,
        full_test_attempt_id,
        rpc_name,
        rpc_params,
        legacy_rpc_name,
        legacy_rpc_params,
        creation_receipt_enabled,
        mock_session_id,
    )
    if is_replay:
        bind_owned_attempt(s)
        return _session_create_payload(s)
    # Full-test parts share one canonical ID; only a newly created Part 1
    # starts an attempt. A client-UUID replay is never another learner start.
    bind_owned_attempt(s, started=created)
    return _session_create_payload(s)


# ── GET /sessions ──────────────────────────────────────────────────────────────
#
# Backwards-compat contract:
#   - When NONE of the new params are passed (search / sort / date_from /
#     date_to / page), the response stays a bare list ordered by
#     started_at DESC — exactly what dashboard.html's existing
#     `/sessions?limit=200` call expects.
#   - When ANY new param is passed, the response switches to a paginated
#     dict {sessions, total, page, page_size, total_pages}.
#
# This dual-shape contract avoids breaking the dashboard while letting the
# new search UI consume the richer payload.  Callers opt into the new shape
# simply by passing `page=1` (or any other new param).
#
# Schema notes (verified):
#   - sessions.started_at is the canonical chronological column.
#   - sessions.overall_band is the canonical session-level band score
#     (sessions.py:51 docstring) — this is what `score_desc` / `score_asc`
#     order against, NOT a non-existent `band_score` column.

_SORT_FIELD = {
    "newest":     ("started_at",  True),    # (column, desc)
    "oldest":     ("started_at",  False),
    "score_desc": ("overall_band", True),
    "score_asc":  ("overall_band", False),
}


def _apply_session_list_filters(
    q,
    *,
    user_id: str,
    status: Optional[str],
    part: Optional[int],
    search: Optional[str],
    gte_at: Optional[str],
    lt_at: Optional[str],
    lte_at: Optional[str],
    include_hidden: bool,
    window,
    now: datetime,
):
    """Apply the shared ``GET /sessions`` filter predicate to any partition."""
    q = q.eq("user_id", user_id)
    if status is not None:
        q = q.eq("status", status)
    else:
        # A1 (audit) — exclude bare in_progress from the DEFAULT history list
        # so the `total` count and the rendered rows agree. The frontend
        # already drops in_progress client-side; counting them server-side
        # made the paginated header over-report (e.g. "25 sessions" with only
        # 20 completed rows shown). An explicit ?status=in_progress still
        # returns them.
        q = q.neq("status", "in_progress")
    if part is not None:
        q = q.eq("part", part)
    if search and search.strip():
        q = q.ilike("topic", f"%{search.strip()}%")
    if gte_at:
        q = q.gte("started_at", gte_at)
    if lt_at:
        q = q.lt("started_at", lt_at)
    if lte_at:
        q = q.lte("started_at", lte_at)
    if not include_hidden:
        q = _apply_history_visibility_filter(q, window, now=now)
    return q


def _unsealed_sitting_or_filter(sealed_sorted: list[str]) -> str:
    """PostgREST OR filter keeping practice rows (``sitting_id IS NULL``) and
    unsealed sittings in the normal score-sorted partition.

    In SQL/PostgREST, ``NULL NOT IN (...)`` evaluates to UNKNOWN (dropped), so
    ``sitting_id.is.null`` is required explicitly.
    """
    ids_csv = ",".join(
        f'"{sid}"' if any(ch in sid for ch in ',()"\\ ') else sid
        for sid in sealed_sorted
    )
    return f"sitting_id.is.null,sitting_id.not.in.({ids_csv})"


def _load_score_sorted_sessions_sync(
    *,
    filter_kwargs: dict,
    sort_col: str,
    sort_desc: bool,
    offset: int,
    page_size: int,
) -> tuple[list[dict], int, set[str] | None, set[str]]:
    """Run in a worker thread when ``sort`` is ``score_desc`` / ``score_asc``.

    Prevents leaking the real ``overall_band`` of sealed 4-skill mock sittings
    via their position among unsealed scores:
      1. Page through all matching non-null ``sitting_id``s under the exact same
         filters as the list query.
      2. Check ``mock_exam_service.sealed_sitting_ids`` ONCE (fail-closed: any
         lookup error treats all linked sittings as sealed).
      3. If none are sealed, return ``(rows, total, set())`` so the caller keeps
         its normal path; caller passes ``sealed_sittings`` back into redaction
         without re-querying.
      4. If any are sealed, partition into:
           - normal (``sitting_id IS NULL`` OR not sealed): sorted by
             ``(sort_col, id)`` with ``nullsfirst=False``.
           - sealed (``sitting_id IN sealed``): always placed LAST in BOTH sort
             directions, sorted by ``(started_at DESC, id ASC)``.
         Count each partition with ``head=True`` before slicing with ``range()``
         so a sealed-only final page or beyond-end page never triggers PostgREST
         416 -> HTTP 500.
    """
    from services import mock_exam_service

    def _base_q(cols: str = "*", *, count: str | None = None, head: bool = False):
        sel_kw: dict = {}
        if count is not None:
            sel_kw["count"] = count
        if head:
            sel_kw["head"] = True
        q = supabase_admin.table("sessions").select(cols, **sel_kw)
        return _apply_session_list_filters(q, **filter_kwargs)

    # 1. Collect ALL matching non-null sitting_ids (paged at 1,000 rows).
    seen_sittings: set[str] = set()
    scan_start = 0
    page_chunk = 1000
    while True:
        scan_q = _base_q("sitting_id")
        if hasattr(scan_q, "not_"):
            scan_q = scan_q.not_.is_("sitting_id", "null")
        scan_res = scan_q.order("id", desc=False).range(scan_start, scan_start + page_chunk - 1).execute()
        batch = scan_res.data or []
        for row in batch:
            sid = row.get("sitting_id") if isinstance(row, dict) else None
            if sid:
                seen_sittings.add(str(sid))
        if len(batch) < page_chunk:
            break
        scan_start += page_chunk

    sitting_ids = sorted(seen_sittings)
    sealed_sittings: set[str] = set()
    if sitting_ids:
        try:
            sealed_sittings = set(
                mock_exam_service.resolve_sealed_sitting_ids_fail_closed(sitting_ids, db=supabase_admin)
            )
        except Exception as exc:
            logger.warning("[sessions] sealed_sitting_ids failed closed in score sort: %s", exc)
            sealed_sittings = set(sitting_ids)

    # No sealed sittings -> single query, legacy score ordering plus ``id`` so ties never
    # repeat or drop a session between pages.
    if not sealed_sittings:
        res = (
            _base_q("*", count="exact")
            .order(sort_col, desc=sort_desc, nullsfirst=False)
            .order("id", desc=False)
            .range(offset, offset + page_size - 1)
            .execute()
        )
        return (res.data or []), int(res.count or 0), set(), seen_sittings

    sealed_sorted = sorted(sealed_sittings)
    unsealed_or = _unsealed_sitting_or_filter(sealed_sorted)

    # 2. Count normal partition first; slice only if the page overlaps it.
    normal_total = int(
        (_base_q("id", count="exact", head=True).or_(unsealed_or).execute()).count or 0
    )
    normal_rows: list[dict] = []
    if offset < normal_total:
        n_end = min(offset + page_size, normal_total) - 1
        n_res = (
            _base_q("*")
            .or_(unsealed_or)
            .order(sort_col, desc=sort_desc, nullsfirst=False)
            .order("id", desc=False)
            .range(offset, n_end)
            .execute()
        )
        normal_rows = n_res.data or []

    # 3. Count sealed partition with head=True before slicing (avoids 416 -> 500).
    sealed_total = int(
        (_base_q("id", count="exact", head=True).in_("sitting_id", sealed_sorted).execute()).count or 0
    )
    sealed_rows: list[dict] = []
    need = page_size - len(normal_rows)
    if need > 0 and sealed_total > 0:
        s_offset = max(0, offset - normal_total)
        if s_offset < sealed_total:
            s_end = min(s_offset + need, sealed_total) - 1
            s_res = (
                _base_q("*")
                .in_("sitting_id", sealed_sorted)
                .order("started_at", desc=True)
                .order("id", desc=False)
                .range(s_offset, s_end)
                .execute()
            )
            sealed_rows = s_res.data or []

    return normal_rows + sealed_rows, normal_total + sealed_total, sealed_sittings, seen_sittings


@router.get("", response_model=SessionListResponse)
async def list_sessions(
    authorization: str | None = Header(default=None),
    status: Optional[str] = Query(default=None, description="Lọc theo status: in_progress | completed"),
    part: Optional[int] = Query(default=None, description="Lọc theo part: 1 | 2 | 3"),
    limit: int = Query(default=20, ge=1, le=200, description="(Legacy) số lượng sessions tối đa trả về khi không dùng pagination"),
    # Phase 2.5 — search / filter / sort / pagination.  All optional; the
    # endpoint stays backwards-compatible when the caller passes none of them.
    search: Optional[str] = Query(default=None, max_length=200, description="Substring match on sessions.topic (ILIKE)."),
    sort: str = Query(default="newest", pattern="^(newest|oldest|score_desc|score_asc)$"),
    date_from: Optional[str] = Query(default=None, description="ISO date (YYYY-MM-DD, Vietnam 00:00:00+07:00) or ISO-8601 datetime; sessions.started_at >= bound"),
    date_to: Optional[str] = Query(default=None,   description="ISO date (YYYY-MM-DD, exclusive < next Vietnam midnight) or ISO-8601 datetime (inclusive <=)"),
    page: Optional[int] = Query(default=None, ge=1, description="1-based page index (omit to disable pagination)"),
    page_size: int = Query(default=20, ge=5, le=100),
    include_hidden: bool = Query(default=False, description="Sprint 16.2.1 — include content-purged (>60d inactive) sessions. Default false hides them from the history list; true powers a future 'Show hidden' view."),
):
    """List the caller's sessions, with optional search / sort / pagination.

    Default behaviour (no new params) returns a list of up to `limit` rows
    ordered by `started_at` DESC — same as before Phase 2.5.

    When any of {search, date_from, date_to, page} is set, OR sort is non-
    default, response switches to a paginated dict so the UI can render
    page controls.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    from services.study_day import vn_day_bounds

    gte_at, lt_at, lte_at = vn_day_bounds(date_from, date_to)
    # COURSEACCESS-0055 plan 5.14: the caller's content window (one lookup per
    # request; flag off or lookup error → today's 60-day rule).
    window = await asyncio.to_thread(retention_policy.content_window, user_id)
    policy = RetentionPolicy(window=window)
    now = datetime.now(timezone.utc)

    paginated = (
        page is not None
        or search is not None
        or date_from is not None
        or date_to is not None
        or sort != "newest"
    )
    filter_kwargs = {
        "user_id": user_id,
        "status": status,
        "part": part,
        "search": search,
        "gte_at": gte_at,
        "lt_at": lt_at,
        "lte_at": lte_at,
        "include_hidden": include_hidden,
        "window": window,
        "now": now,
    }
    sort_col, sort_desc = _SORT_FIELD[sort]
    precomputed_sealed: set[str] | None = None
    seen_sittings: set[str] = set()

    try:
        if sort in ("score_desc", "score_asc"):
            effective_page = page or 1
            offset = (effective_page - 1) * page_size
            rows, total, precomputed_sealed, seen_sittings = await asyncio.to_thread(
                _load_score_sorted_sessions_sync,
                filter_kwargs=filter_kwargs,
                sort_col=sort_col,
                sort_desc=sort_desc,
                offset=offset,
                page_size=page_size,
            )
        else:
            # `count="exact"` only when the caller wants pagination — it's a
            # noticeable extra cost on large tables.  For the legacy list mode
            # we skip it so behaviour is identical to before.
            select_kwargs = {"count": "exact"} if paginated else {}
            q = _apply_session_list_filters(
                supabase_admin.table("sessions").select("*", **select_kwargs),
                **filter_kwargs,
            )
            # nullsfirst=False keeps NULL bands (in-progress sessions) at the
            # bottom regardless of sort direction — otherwise score_desc would
            # surface unfinished sessions at the top. Tie-break on id (1160).
            q = q.order(sort_col, desc=sort_desc, nullsfirst=False).order("id", desc=sort_desc)

            if paginated:
                effective_page = page or 1
                offset = (effective_page - 1) * page_size
                q = q.range(offset, offset + page_size - 1)
            else:
                q = q.limit(limit)

            result = await asyncio.to_thread(q.execute)
            rows = result.data or []
            total = int(result.count or 0)
    except Exception as e:
        logger.error("[sessions] list failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể tải sessions. Vui lòng thử lại.") from None
    # Sprint 16.2.1 (model v2) — augment each row with read-time retention info
    # (days_until_audio_purge/content_purge, is_audio_purged/is_content_purged,
    # is_hidden) so the warning UI can render countdowns without recomputing
    # policy client-side.
    for row in rows:
        row["retention"] = compute_expiry(row, now, policy)

    # K-D52-S016: resolve Part 1 session id ONLY when backend confirms all 3
    # parts (1, 2, 3) exist under the same full_test_attempt_id. Legacy rows
    # without full_test_attempt_id or partial/backfilled attempts omit
    # full_test_p1_id (and full_test_complete=False) so UI keeps /result?id=.
    complete_p1_by_attempt: dict[str, str] = {}
    if any(row.get("mode") == "test_full" and row.get("full_test_attempt_id") for row in rows):
        from services.speaking_session_links import resolve_complete_full_test_p1_map

        try:
            complete_p1_by_attempt = await asyncio.to_thread(
                resolve_complete_full_test_p1_map, supabase_admin, user_id, rows,
            )
        except Exception as e:
            logger.warning("[sessions] full_test_p1_id lookup failed: %s", e)

    # Respect sealed 4-skill mock sitting gates in history using one batched
    # fail-closed lookup instead of N sequential is_sealed() reads. When
    # score-sorting already resolved the seal set, reuse it without re-querying.
    sitting_ids = sorted({str(row["sitting_id"]) for row in rows if row.get("sitting_id")})
    if sitting_ids:
        from services import mock_exam_service

        if precomputed_sealed is not None:
            sealed_sittings = set(precomputed_sealed)
            unseen_sittings = [sid for sid in sitting_ids if sid not in seen_sittings]
            if unseen_sittings:
                extra_sealed = await asyncio.to_thread(
                    mock_exam_service.resolve_sealed_sitting_ids_fail_closed,
                    unseen_sittings,
                    db=supabase_admin,
                )
                sealed_sittings.update(extra_sealed)
        else:
            sealed_sittings = await asyncio.to_thread(mock_exam_service.sealed_sitting_ids, sitting_ids)
        mock_exam_service.redact_sealed_session_rows(rows, sealed_sittings)

    for row in rows:
        if row.get("mode") == "test_full":
            att = row.get("full_test_attempt_id")
            p1_id = complete_p1_by_attempt.get(str(att)) if att else None
            row["full_test_complete"] = bool(p1_id)
            if p1_id:
                row["full_test_p1_id"] = p1_id

    if not paginated:
        return rows

    effective_page = page or 1
    total_pages = (total + page_size - 1) // page_size if total else 0
    return {
        "sessions":     rows,
        "total":        total,
        "page":         effective_page,
        "page_size":    page_size,
        "total_pages":  total_pages,
    }


# ── GET /sessions/stats ────────────────────────────────────────────────────────

@router.get("/stats", response_model=SessionStatsResponse)
async def get_session_stats(
    limit: int = Query(default=10, ge=1, le=100),
    authorization: str | None = Header(default=None),
):
    """
    Trả thống kê tổng hợp và danh sách sessions gần nhất (completed).
    Dùng cho dashboard: stat cards + chart data.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Recent completed sessions for chart / last_topic
    try:
        s_res = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("id, started_at, mode, part, topic, sitting_id, band_fc, band_lr, band_gra, band_p, overall_band, status")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .order("started_at", desc=True)
            .limit(limit)
            .execute
        )
        sessions = s_res.data or []
    except Exception as e:
        logger.error("[sessions] stats lookup failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải sessions. Vui lòng thử lại.") from None

    # total_sessions (all statuses)
    try:
        total_res = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("id", count="exact")
            .eq("user_id", user_id)
            .execute
        )
        total_sessions = total_res.count if total_res.count is not None else len(total_res.data or [])
    except Exception:
        total_sessions = 0

    # avg_band_30d — average overall_band for completed sessions in last 30 days
    band_rows: list[dict] = []
    avg_band_30d = None
    band_lookup_ok = False
    try:
        thirty_ago = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
        band_res = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("overall_band, sitting_id")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .gte("started_at", thirty_ago)
            .execute
        )
        band_rows = band_res.data or []
        band_lookup_ok = True
    except Exception:
        pass

    sitting_ids = sorted({
        str(row["sitting_id"])
        for row in [*sessions, *band_rows]
        if row.get("sitting_id")
    })
    sealed_sittings: set[str] = set()
    if sitting_ids:
        from services import mock_exam_service

        sealed_sittings = await asyncio.to_thread(mock_exam_service.sealed_sitting_ids, sitting_ids)
        mock_exam_service.redact_sealed_session_rows(sessions, sealed_sittings)

    if band_lookup_ok:
        bands = [
            r["overall_band"]
            for r in band_rows
            if r.get("overall_band") is not None
            and not (r.get("sitting_id") and str(r["sitting_id"]) in sealed_sittings)
        ]
        avg_band_30d = round(sum(bands) / len(bands), 1) if bands else None

    # current_streak — canonical cross-skill Vietnam-day streak (with yesterday grace)
    from services import study_day

    current_streak = await asyncio.to_thread(
        study_day.current_streak_for_user,
        supabase_admin,
        user_id,
        include_student_assignments=True,
    )

    # Canonical Speaking attempt count + latest band (SPK-FULLTEST-ONE-NUMBER-1 / D-518).
    from services.speaking_session_links import learner_speaking_summary

    try:
        speaking_summary = await asyncio.to_thread(
            learner_speaking_summary, supabase_admin, user_id,
        )
        attempts_count = speaking_summary["attempts_count"]
        latest_band = speaking_summary["latest_band"]
    except Exception as exc:  # noqa: BLE001 — C3: keep route healthy with nulls
        logger.warning("[sessions] speaking summary failed: %s", type(exc).__name__)
        attempts_count = None
        latest_band = None

    last_session = sessions[0] if sessions else None

    return {
        "sessions": sessions,
        "summary": {
            "total_sessions": total_sessions,
            "avg_band_30d":   avg_band_30d,
            "current_streak": current_streak,
            "last_topic":     last_session.get("topic") if last_session else None,
            "last_part":      last_session.get("part") if last_session else None,
            "last_mode":      last_session.get("mode") if last_session else None,
            "last_session_at": last_session.get("started_at") if last_session else None,
            "attempts_count": attempts_count,
            "latest_band":    latest_band,
        },
    }


# ── GET /sessions/{session_id} ─────────────────────────────────────────────────

@router.post("/{session_id}/renderer-affinity")
async def claim_renderer_affinity(
    session_id: UUID,
    body: ClaimRendererAffinityBody,
    authorization: str | None = Header(default=None),
):
    """Claim the stable renderer on first player boot; never move it later."""
    auth_user = await get_supabase_user(authorization)
    try:
        result = await asyncio.to_thread(supabase_admin.rpc(
            "fn_claim_session_renderer_affinity",
            {
                "p_session_id": str(session_id),
                "p_user_id": auth_user["id"],
                "p_renderer_affinity": body.renderer_affinity,
            },
        ).execute)
    except Exception as exc:
        logger.error(
            "[renderer-affinity] claim failed session=%s renderer=%s: %s",
            session_id,
            body.renderer_affinity,
            exc,
        )
        if is_active_player_expired_error(exc):
            raise HTTPException(
                410,
                "Phiên làm bài đã hết thời gian tiếp tục. Dữ liệu cũ vẫn được lưu; "
                "hãy bắt đầu một phiên mới.",
            ) from exc
        raise HTTPException(500, "Không thể xác nhận phiên bản player. Hãy tải lại trang.")

    rows = result.data or []
    if len(rows) != 1:
        raise HTTPException(404, "Session không tồn tại")
    affinity = rows[0].get("renderer_affinity")
    if affinity not in {"legacy", "next"}:
        raise HTTPException(500, "Session chưa có renderer hợp lệ")
    return {"session_id": str(session_id), "renderer_affinity": affinity}

class FullTestCreditsResponse(BaseModel):
    metered: bool
    required: int | None = None
    balance: int | None = None
    credit_source: Literal["online", "class"] | None = None


@router.get("/full-test-credits", response_model=FullTestCreditsResponse)
async def get_full_test_credits(authorization: str | None = Header(default=None)):
    """Preflight Speaking Full Test credit balance for the logged-in learner."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    from services import credits
    try:
        return await run_in_threadpool(credits.check_full_test_credits, user_id)
    except Exception as exc:
        logger.warning(
            "[sessions] GET /full-test-credits failed user=%s: %s",
            user_id, type(exc).__name__,
        )
        return {"metered": False}


def _load_full_test_parts_sync(owner_id: str, attempt_id: str) -> tuple[list[dict], bool]:
    """Return every Full Test Part row for (owner_id, attempt_id) without status/expiry filters.

    Only returns id, part, status, and resume_expires_at (no score, topic, or
    content) so sealed mock sittings can safely expose the chain for resume.
    """
    try:
        result = (
            supabase_admin.table("sessions")
            .select("id, part, status, resume_expires_at")
            .eq("user_id", owner_id)
            .eq("full_test_attempt_id", attempt_id)
            .eq("mode", "test_full")
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[get_session] full_test_parts query FAILED for attempt=%s: %s",
            attempt_id,
            exc,
        )
        return [], True

    rows = [
        {
            "id": str(row["id"]),
            "part": row.get("part"),
            "status": row.get("status"),
            "resume_expires_at": row.get("resume_expires_at"),
        }
        for row in (result.data or [])
        if row.get("id")
    ]
    rows.sort(key=lambda r: (r["part"] if r["part"] is not None else 999, r["id"]))
    return rows, False


# A session in one of these states never takes another answer.
_CLOSED_SESSION_STATUSES = frozenset({"completed", "submitted", "analysis_failed"})


def _full_test_p1_id_sync(owner_id: str, session: dict) -> str | None:
    """Part 1 of a finished three-Part attempt, by the same rule as the list."""
    from services.speaking_session_links import resolve_complete_full_test_p1_map

    try:
        p1_by_attempt = resolve_complete_full_test_p1_map(supabase_admin, owner_id, [session])
    except Exception as exc:
        logger.warning("[get_session] full_test_p1_id lookup failed: %s", exc)
        return None
    return p1_by_attempt.get(str(session["full_test_attempt_id"]))


@router.get("/{session_id}", response_model=SessionDetailResponse)
async def get_session(
    session_id: str,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """Trả chi tiết session kèm danh sách questions và responses."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Fetch session (ownership enforced by eq user_id)
    try:
        s_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("*")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] get failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    session = s_result.data[0]

    # Sprint 16.2 — refresh the retention "last accessed" timer (throttled,
    # non-blocking). Opening a session keeps it in the 7-day visible window.
    background_tasks.add_task(_touch_last_accessed, session_id, session.get("last_accessed_at"))

    # Questions for this session. Keep lookup failure distinct from a genuine
    # empty session so result clients never present missing data as canonical.
    question_lookup_failed = False
    try:
        q_result = await asyncio.to_thread(
            supabase_admin.table("questions")
            .select("*")
            .eq("session_id", session_id)
            .order("order_num")
            .execute
        )
        # Đây là đường trang gọi ĐẦU TIÊN. Không lọc ở đây thì chữ đã nằm
        # trong phản hồi mạng trước khi bất kỳ bộ lọc nào khác kịp chạy — và
        # "phải nghe mới biết đề hỏi gì" chỉ còn là một câu chữ trên giao diện.
        questions = redact_questions(q_result.data, reveal=should_reveal(session))
    except Exception as exc:
        logger.error("[get_session] questions query FAILED for session=%s: %s", session_id, exc)
        questions = []
        question_lookup_failed = True

    # Responses for this session
    response_lookup_failed = False
    try:
        r_result = await asyncio.to_thread(
            supabase_admin.table("responses")
            .select("*")
            .eq("session_id", session_id)
            .execute
        )
        responses = r_result.data or []
        logger.info("[get_session] %s responses loaded for session=%s", len(responses), session_id)
    except Exception as exc:
        logger.error("[get_session] responses query FAILED for session=%s: %s", session_id, exc)
        responses = []
        response_lookup_failed = True

    # Receipt-only ledger: enough for upload reconciliation and reload/resume,
    # but never enough to reveal a sealed mock's transcript, grading or score.
    # The response row id is required to distinguish a real persisted row from
    # an optimistic/pending client state. persisted_at is server-authored and
    # lets release evidence prove that exact row existed inside its journey
    # window. Retakes keep the row id; their recording UUID distinguishes the
    # exact upload without exposing sealed transcripts, grades or audio paths.
    response_receipts = [
        {
            "id": row.get("id"),
            "question_id": row.get("question_id"),
            "persisted_at": row.get("persisted_at"),
            "submission_id": submission_id(row),
            "submission_revision": submission_revision(row),
        }
        for row in responses
        if row.get("id") and row.get("question_id")
    ]

    for row in responses:
        row["submission_id"] = submission_id(row)
        row["submission_revision"] = submission_revision(row)
        row["words_per_minute"] = speaking_progress.words_per_minute(
            row.get("transcript"),
            row.get("duration_seconds"),
        )

    # Sealed 4-skill mock: withhold the graded responses (bands + feedback) until
    # the sitting is released. Questions still return so recording works. Return
    # the seal decision explicitly as well: clients must not infer "sealed" from
    # an empty response array because a real unanswered session has that same
    # shape. This is canonical backend truth, not a UI heuristic.
    results_sealed = False
    if session.get("sitting_id"):
        from services import mock_exam_service
        results_sealed = await asyncio.to_thread(mock_exam_service.is_sealed, session["sitting_id"])
        if results_sealed:
            responses = []
            mock_exam_service.redact_sealed_session_rows(
                [session], {str(session["sitting_id"])}
            )

    await attach_playback_urls(supabase_admin, responses)

    owner_id = session.get("user_id") or user_id
    window = await asyncio.to_thread(retention_policy.content_window, owner_id)

    full_test_parts = None
    full_test_parts_lookup_failed = False
    if session.get("mode") == "test_full" and session.get("full_test_attempt_id"):
        parts, full_test_parts_lookup_failed = await asyncio.to_thread(
            _load_full_test_parts_sync,
            owner_id,
            str(session["full_test_attempt_id"]),
        )
        if not full_test_parts_lookup_failed:
            full_test_parts = parts

    full_test_p1_id = None
    if (
        session.get("mode") == "test_full"
        and session.get("full_test_attempt_id")
        and session.get("status") in _CLOSED_SESSION_STATUSES
    ):
        full_test_p1_id = await asyncio.to_thread(_full_test_p1_id_sync, owner_id, session)

    out = {
        **session,
        "session_id": session["id"],   # alias so frontend can use either field
        "retention":  compute_expiry(session, policy=RetentionPolicy(window=window)),
        "questions":  questions,
        "responses":  responses,
        "response_receipts": response_receipts,
        "submission_retry_safe": True,
        "question_lookup_failed": question_lookup_failed,
        "response_lookup_failed": response_lookup_failed,
        "results_sealed": results_sealed,
        "followup_enabled": (
            bool(settings.SPEAKING_FOLLOWUP_ENABLED)
            and speaking_followup.is_followup_eligible_session(session)
        ),
        "full_test_parts": full_test_parts,
        "full_test_parts_lookup_failed": full_test_parts_lookup_failed,
        "full_test_p1_id": full_test_p1_id,
        "previous_same_topic": (
            await run_in_threadpool(_previous_same_topic, session, owner_id, window)
            if _eligible_for_previous_same_topic(session)
            else None
        ),
    }
    task = await asyncio.to_thread(_class_task_state, session)
    if task:
        out["class_task"] = task
    return out


def _eligible_for_previous_same_topic(session: dict) -> bool:
    """Only self-practice / non-full-test completed sessions compare against history."""
    return bool(
        session.get("status") == "completed"
        and session.get("sitting_id") is None
        and session.get("full_test_attempt_id") is None
        and session.get("mode") != "test_full"
        and session.get("part") is not None
        and session.get("mode")
        and session.get("topic")
        and session.get("started_at")
    )


def _apply_history_visibility_filter(q, window, now: Optional[datetime] = None):
    """Apply the Speaking history visibility predicate (content_purged_at,
    default-window age cut-off, and closed-entitlement guard) before sort/limit.

    Audio purge (15d) does NOT hide a session; only content visibility governs
    eligibility. Used identically by `list_sessions` and `_previous_same_topic`.
    """
    effective_window = window or DEFAULT_WINDOW
    now = now or datetime.now(timezone.utc)
    q = q.is_("content_purged_at", "null")
    if effective_window.mode in ("default", "unknown"):
        cutoff = content_purge_cutoff(now=now)
        q = q.or_(f"started_at.gte.{cutoff},last_accessed_at.gte.{cutoff}")
    elif retention_policy.window_closed(effective_window, now=now):
        # Past the window after the last course: nothing is listed (FR-048).
        q = q.is_("id", "null")
    # open, or until and still inside the window: no age cut-off.
    return q


def _previous_same_topic(session: dict, user_id: str, window=None) -> dict | None:
    """Fetch the most recent earlier completed non-mock/non-full-test visible
    session on the exact topic, applying the history visibility predicate before order/limit."""
    effective_window = window if window is not None else retention_policy.content_window(user_id)
    try:
        q = (
            supabase_admin.table("sessions")
            .select("id, started_at, completed_at, overall_band, band_fc, band_lr, band_gra, band_p")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .not_.is_("overall_band", "null")
            .eq("part", session["part"])
            .eq("mode", session["mode"])
            .eq("topic", session["topic"])
            .is_("sitting_id", "null")
            .is_("full_test_attempt_id", "null")
            .neq("mode", "test_full")
            .lt("started_at", session["started_at"])
            .neq("id", session["id"])
        )
        q = _apply_history_visibility_filter(q, effective_window)
        res = q.order("started_at", desc=True).limit(1).execute()
    except Exception as exc:
        logger.warning("[get_session] previous_same_topic lookup failed for session=%s: %s", session.get("id"), exc)
        return None
    rows = res.data or []
    if not rows or not rows[0].get("id"):
        return None
    prev = rows[0]
    return {
        "session_id": prev["id"],
        "completed_at": prev.get("completed_at"),
        "started_at": prev.get("started_at"),
        "overall_band": prev.get("overall_band"),
        "band_fc": prev.get("band_fc"),
        "band_lr": prev.get("band_lr"),
        "band_gra": prev.get("band_gra"),
        "band_p": prev.get("band_p"),
    }


def _expired_class_work(session: dict, item_id: str) -> dict | None:
    """Latest expired in-progress session for the same learner and class item
    that still holds at least one saved answer (Mục 1290 · D-1693).

    Runs inside its own ``try`` so a read error never hides ``class_task``
    (which carries the submission lock / deadline truth).
    """
    user_id = session.get("user_id")
    session_id = session.get("id")
    if not user_id or not session_id:
        return None
    try:
        now = datetime.now(timezone.utc)
        rows = (
            supabase_admin.table("sessions")
            .select("id, started_at, content_purged_at, resume_expires_at")
            .eq("user_id", user_id)
            .eq("class_assignment_item_id", item_id)
            .eq("status", "in_progress")
            .neq("id", session_id)
            .lt("resume_expires_at", now.isoformat())
            .order("started_at", desc=True)
            .limit(20)
            .execute().data
        ) or []
        candidate_ids = [r["id"] for r in rows if r.get("id")]
        if not candidate_ids:
            return None
        resp_rows = (
            supabase_admin.table("responses")
            .select("session_id, question_id")
            .in_("session_id", candidate_ids)
            .execute().data
        ) or []
        saved_by_session: dict[str, set[str]] = {}
        for resp in resp_rows:
            sid = resp.get("session_id")
            qid = resp.get("question_id")
            if sid and qid:
                saved_by_session.setdefault(sid, set()).add(str(qid))
        for row in rows:
            sid = row.get("id")
            saved = len(saved_by_session.get(sid, ()))
            if saved > 0:
                return {
                    "session_id": sid,
                    "started_at": row.get("started_at"),
                    "saved": saved,
                    "reviewable": row.get("content_purged_at") is None,
                }
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning("[sessions] expired class work lookup failed session=%s: %s",
                       session_id, exc)
        return None


def _class_task_state(session: dict) -> dict | None:
    """Bài giao lớp còn nhận bài nữa không — cho phiếu làm bài biết mà nói thật.

    Phiếu phải TỰ KHOÁ khi hết hạn, thay vì để học viên ghi âm cả mười câu rồi
    mới ăn 409 ở lệnh nộp. Nhưng quyết định ấy phải là CÙNG MỘT câu trả lời với
    cổng thật ở `_record_class_hand_in` — nên gọi lại đúng
    `is_accepting_submissions`, không chép luật ra đây. Chép luật là tạo hai
    nguồn sự thật để trôi khỏi nhau, và bên trôi sẽ là bên học viên nhìn thấy.

    Đọc hỏng thì trả None: trang chạy như trước (khoá thật vẫn nằm ở lệnh nộp),
    chứ không khoá oan một bài còn hạn.
    """
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        return None
    try:
        items = (
            supabase_admin.table("class_assignment_items")
            .select("id, assignment_id, submitted_at")
            .eq("id", item_id).limit(1).execute().data
        ) or []
        if not items:
            return None
        item = items[0]
        rows = (
            supabase_admin.table("class_assignments")
            .select("id, title, due_at, status")
            .eq("id", item["assignment_id"]).limit(1).execute().data
        ) or []
        if not rows:
            return None
        a = rows[0]
        expired_work = None
        if not item.get("submitted_at") and is_resume_active(session):
            expired_work = _expired_class_work(session, item["id"])
        return {
            "item_id":      item["id"],
            "title":        a.get("title"),
            "due_at":       a.get("due_at"),
            "submitted_at": item.get("submitted_at"),
            "accepting":    bool(is_accepting_submissions(a)),
            "expired_work": expired_work,
        }
    except Exception as exc:  # noqa: BLE001
        logger.warning("[sessions] class task state failed session=%s: %s",
                       session.get("id"), exc)
        return None


# ── GET /sessions/{session_id}/audio-urls ─────────────────────────────────────

@router.get("/{session_id}/audio-urls", response_model=list[SessionAudioUrl])
async def get_session_audio_urls(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Trả signed URL (1 giờ) cho tất cả audio recordings trong session.
    Chỉ user sở hữu session mới truy cập được; admin dùng endpoint riêng.
    Hỗ trợ kho riêng tư và đường dẫn cũ thuộc đúng kho của hệ thống.
    Không trả URL public khi ký URL thất bại.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Ownership check
    try:
        s_res = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("id")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] audio-urls session lookup failed: %s", e, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_res.data:
        raise HTTPException(404, "Session không tồn tại hoặc không có quyền truy cập")

    # Fetch responses — select only what we need (no full feedback blob)
    try:
        r_res = await asyncio.to_thread(
            supabase_admin.table("responses")
            .select("id, question_id, audio_storage_path, audio_url")
            .eq("session_id", session_id)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] audio-urls responses lookup failed: %s", e, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải bản ghi âm. Vui lòng thử lại.") from None

    responses = r_res.data or []
    complete = await attach_playback_urls(supabase_admin, responses)
    if not complete and not any(r["audio_available"] for r in responses):
        raise HTTPException(503, "Tạm thời không thể tạo liên kết ghi âm. Vui lòng thử lại.")
    return [
        {"response_id": r["id"], "question_id": r["question_id"],
         "url": r["audio_url"], "expires_in": PLAYBACK_TTL}
        for r in responses if r["audio_available"]
    ]


# ── GET /sessions/{session_id}/full-test-summary ───────────────────────────────

_FULL_TEST_SESSION_COLUMNS = (
    "id, mode, part, topic, started_at, status, sitting_id, full_test_attempt_id, "
    "band_fc, band_lr, band_gra, band_p, overall_band"
)


def _feedback_strings(value) -> list[str]:
    if not isinstance(value, list):
        return []
    return [item.strip() for item in value if isinstance(item, str) and item.strip()]


def _grammar_issue_strings(value) -> list[str]:
    if not isinstance(value, list):
        return []
    output: list[str] = []
    for item in value:
        if isinstance(item, str) and item.strip():
            output.append(item.strip())
            continue
        if not isinstance(item, dict):
            continue
        original = item.get("original") or item.get("error") or item.get("issue")
        correction = item.get("correction") or item.get("corrected")
        if isinstance(original, str) and original.strip():
            text = original.strip()
            if isinstance(correction, str) and correction.strip():
                text += " → " + correction.strip()
            output.append(text)
    return output


def _pronunciation_prosody(payload) -> float | None:
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except (json.JSONDecodeError, TypeError):
            return None
    if not isinstance(payload, dict):
        return None
    direct = payload.get("prosody_score")
    if direct is None:
        direct = payload.get("ProsodyScore")
    if direct is None:
        nbest = payload.get("NBest")
        assessment = nbest[0].get("PronunciationAssessment", {}) if isinstance(nbest, list) and nbest else {}
        direct = assessment.get("ProsodyScore") if isinstance(assessment, dict) else None
    try:
        return float(direct) if direct is not None else None
    except (TypeError, ValueError):
        return None


def _persisted_pronunciation_summary(responses: list[dict]) -> dict | None:
    completed = [row for row in responses if row.get("pronunciation_status") == "completed"]

    def average(column: str, *, payload: bool = False) -> float | None:
        values: list[float] = []
        for row in completed:
            raw = _pronunciation_prosody(row.get("pronunciation_payload")) if payload else row.get(column)
            try:
                if raw is not None:
                    values.append(float(raw))
            except (TypeError, ValueError):
                continue
        return round(sum(values) / len(values), 1) if values else None

    result = {
        "response_count": len(completed),
        "overall": average("pronunciation_score"),
        "accuracy": average("pronunciation_accuracy"),
        "fluency": average("pronunciation_fluency"),
        "completeness": average("pronunciation_completeness"),
        "prosody": average("pronunciation_payload", payload=True),
    }
    return result if any(value is not None for key, value in result.items() if key != "response_count") else None


@router.get("/{session_id}/full-test-summary")
async def get_full_test_summary(
    session_id: str,
    p2_id: Optional[str] = Query(default=None, description="Legacy Part 2 session ID"),
    p3_id: Optional[str] = Query(default=None, description="Legacy Part 3 session ID"),
    authorization: str | None = Header(default=None),
):
    """Return one canonical, ownership-checked three-Part Full Test result.

    New sessions are resolved by server-owned ``full_test_attempt_id`` from Part 1, so callers
    only need the Part 1 ID. Explicit p2/p3 remain for pre-migration rows, but
    are validated as distinct owned ``test_full`` Part 2/3 sessions. Scores are
    returned only when all three canonical session aggregates are complete and
    the containing mock sitting is not sealed.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_full_test_summary_sync,
        session_id,
        auth_user["id"],
        p2_id,
        p3_id,
    )


def _get_full_test_summary_sync(
    session_id: str,
    user_id: str,
    p2_id: Optional[str],
    p3_id: Optional[str],
) -> dict:
    try:
        p1_res = (
            supabase_admin.table("sessions")
            .select(_FULL_TEST_SESSION_COLUMNS)
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[full_test_summary] Part 1 lookup failed session=%s: %s", session_id, exc)
        raise HTTPException(500, "Không tải được Full Test. Hãy thử lại.")
    if not p1_res.data:
        raise HTTPException(404, "Full Test không tồn tại hoặc không có quyền truy cập")

    p1 = p1_res.data[0]
    if p1.get("mode") != "test_full" or p1.get("part") != 1:
        raise HTTPException(400, "Session mở kết quả phải là Speaking Full Test Part 1")

    attempt_id = p1.get("full_test_attempt_id")
    session_rows: list[dict]
    all_ids: list[str]
    attempt_verified_by_id = False
    if attempt_id:
        try:
            attempt_res = (
                supabase_admin.table("sessions")
                .select(_FULL_TEST_SESSION_COLUMNS)
                .eq("user_id", user_id)
                .eq("full_test_attempt_id", attempt_id)
                .execute()
            )
        except Exception as exc:
            logger.error("[full_test_summary] attempt lookup failed attempt=%s: %s", attempt_id, exc)
            raise HTTPException(500, "Không tải được chuỗi Full Test. Hãy thử lại.")
        session_rows = attempt_res.data or []
        rows_by_part = {row.get("part"): row for row in session_rows}
        if len(session_rows) == 3 and set(rows_by_part) == {1, 2, 3}:
            all_ids = [rows_by_part[part]["id"] for part in (1, 2, 3)]
            if (p2_id and p2_id != all_ids[1]) or (p3_id and p3_id != all_ids[2]):
                raise HTTPException(400, "Các session trong URL không khớp chuỗi Full Test đã lưu")
            attempt_verified_by_id = True
        elif len(session_rows) < 3 and p2_id and p3_id:
            # Migration 200 backfilled historical rows independently because it
            # could not reconstruct affinity safely. Explicit terminal Part ids
            # remain readable after the same ownership/mode/part/sitting checks,
            # but the response stays unverified instead of inventing affinity.
            all_ids = [session_id, p2_id, p3_id]
            _validate_full_test_chain(all_ids, [])
            try:
                fallback_res = (
                    supabase_admin.table("sessions")
                    .select(_FULL_TEST_SESSION_COLUMNS)
                    .in_("id", all_ids)
                    .eq("user_id", user_id)
                    .execute()
                )
            except Exception as exc:
                logger.error("[full_test_summary] rollout fallback failed p1=%s: %s", session_id, exc)
                raise HTTPException(500, "Không tải được các Part Full Test. Hãy thử lại.")
            session_rows = fallback_res.data or []
            if {row.get("id") for row in session_rows} != set(all_ids):
                raise HTTPException(404, "Một hoặc nhiều Part không tồn tại hoặc không có quyền truy cập")
            if any(row.get("status") not in {"completed", "analysis_failed"} for row in session_rows):
                raise HTTPException(409, "Full Test đang làm phải dùng cùng mã lần thi đã lưu")
        else:
            raise HTTPException(409, "Full Test chưa có đủ ba Part để tổng kết")
    else:
        if not p2_id or not p3_id:
            raise HTTPException(400, "Dữ liệu Full Test cũ cần đủ p1, p2 và p3")
        all_ids = [session_id, p2_id, p3_id]
        _validate_full_test_chain(all_ids, [])
        try:
            sessions_res = (
                supabase_admin.table("sessions")
                .select(_FULL_TEST_SESSION_COLUMNS)
                .in_("id", all_ids)
                .eq("user_id", user_id)
                .execute()
            )
        except Exception as exc:
            logger.error("[full_test_summary] legacy Part lookup failed p1=%s: %s", session_id, exc)
            raise HTTPException(500, "Không tải được các Part Full Test. Hãy thử lại.")
        session_rows = sessions_res.data or []
        if {row.get("id") for row in session_rows} != set(all_ids):
            raise HTTPException(404, "Một hoặc nhiều Part không tồn tại hoặc không có quyền truy cập")
        if any(row.get("status") not in {"completed", "analysis_failed"} for row in session_rows):
            raise HTTPException(409, "Full Test đang làm phải dùng cùng mã lần thi đã lưu")

    _validate_full_test_chain(
        all_ids,
        session_rows,
        allow_legacy_attempt_mismatch=not attempt_verified_by_id,
    )
    sessions_by_id = {row["id"]: row for row in session_rows}
    ordered_sessions = [sessions_by_id[sid] for sid in all_ids]

    try:
        question_res = (
            supabase_admin.table("questions")
            .select("id, session_id")
            .in_("session_id", all_ids)
            .execute()
        )
    except Exception as exc:
        logger.error("[full_test_summary] question lookup failed p1=%s: %s", session_id, exc)
        raise HTTPException(500, "Không kiểm tra được câu hỏi Full Test. Hãy thử lại.")
    question_rows = question_res.data or []
    _validate_full_test_question_counts(all_ids, question_rows)
    question_counts = Counter(row["session_id"] for row in question_rows)

    sitting_id = ordered_sessions[0].get("sitting_id")
    results_sealed = False
    if sitting_id:
        from services import mock_exam_service
        results_sealed = mock_exam_service.is_sealed(sitting_id)

    analysis_failed = any(row.get("status") == "analysis_failed" for row in ordered_sessions)
    results_ready = (
        not results_sealed
        and not analysis_failed
        and all(
            row.get("status") == "completed" and row.get("overall_band") is not None
            for row in ordered_sessions
        )
    )
    result_status = (
        "sealed" if results_sealed else
        "failed" if analysis_failed else
        "ready" if results_ready else
        "pending"
    )
    chain_verified = bool(attempt_verified_by_id)

    response_rows: list[dict] = []
    if results_ready:
        try:
            response_res = (
                supabase_admin.table("responses")
                .select(
                    "id, session_id, question_id, feedback, grading_status, "
                    "pronunciation_status, pronunciation_score, pronunciation_accuracy, "
                    "pronunciation_fluency, pronunciation_completeness, pronunciation_payload"
                )
                .in_("session_id", all_ids)
                .execute()
            )
            response_rows = response_res.data or []
        except Exception as exc:
            logger.error("[full_test_summary] response lookup failed p1=%s: %s", session_id, exc)
            raise HTTPException(500, "Không tải được nhận xét Full Test. Hãy thử lại.")

    all_strengths: list[str] = []
    all_improvements: list[str] = []
    all_grammar: list[str] = []
    per_session_first_feedback: dict[str, dict] = {}
    for response in response_rows:
        if response.get("grading_status") != "completed":
            continue
        raw_feedback = response.get("feedback")
        try:
            feedback = json.loads(raw_feedback) if isinstance(raw_feedback, str) else raw_feedback
        except (json.JSONDecodeError, TypeError):
            feedback = None
        if not isinstance(feedback, dict):
            continue
        strengths = _feedback_strings(feedback.get("strengths"))
        improvements = _feedback_strings(feedback.get("improvements"))
        all_strengths.extend(strengths)
        all_improvements.extend(improvements)
        all_grammar.extend(_grammar_issue_strings(feedback.get("grammar_issues")))
        sid = response.get("session_id")
        if sid and sid not in per_session_first_feedback and (strengths or improvements):
            per_session_first_feedback[sid] = {
                "strength": strengths[0] if strengths else None,
                "improvement": improvements[0] if improvements else None,
            }

    parts = [
        {
            "part": part,
            "session_id": sid,
            "topic": sessions_by_id[sid].get("topic"),
            "status": sessions_by_id[sid].get("status"),
            "questions_count": question_counts.get(sid, 0),
            "band_avg": float(sessions_by_id[sid]["overall_band"])
            if results_ready and sessions_by_id[sid].get("overall_band") is not None else None,
            "key_feedback": per_session_first_feedback.get(sid) if results_ready else None,
        }
        for part, sid in enumerate(all_ids, start=1)
    ]

    return {
        "result_status": result_status,
        "results_ready": results_ready,
        "results_sealed": results_sealed,
        "chain_verified": chain_verified,
        "is_mock_sitting": bool(sitting_id),
        "full_test_attempt_id": str(attempt_id) if attempt_id else None,
        "overall_band": canonical_average(ordered_sessions, "overall_band") if results_ready else None,
        "band_fc": canonical_average(ordered_sessions, "band_fc") if results_ready else None,
        "band_lr": canonical_average(ordered_sessions, "band_lr") if results_ready else None,
        "band_gra": canonical_average(ordered_sessions, "band_gra") if results_ready else None,
        "band_p": canonical_average(ordered_sessions, "band_p") if results_ready else None,
        "parts": parts,
        "top_strengths": [item for item, _ in Counter(all_strengths).most_common(3)],
        "top_improvements": [item for item, _ in Counter(all_improvements).most_common(3)],
        "top_grammar_issues": [item for item, _ in Counter(all_grammar).most_common(5)],
        "pronunciation": _persisted_pronunciation_summary(response_rows) if results_ready else None,
        "started_at": p1.get("started_at"),
    }


# ── Internal helpers for backend-driven finalization ──────────────────────────

def _complete_session_internal(session_id: str, *, completed_at: str | None = None) -> None:
    """
    Compute and persist band scores for one session without requiring an HTTP auth context.
    Used by the background task that finalizes a full test after all grading is done.
    Mirrors the logic in complete_session() but is synchronous and auth-free.
    """
    s_res = (
        supabase_admin.table("sessions")
        .select("*")
        .eq("id", session_id)
        .limit(1)
        .execute()
    )
    if not s_res.data:
        raise ValueError(f"Session {session_id} not found")
    session = s_res.data[0]

    if session.get("status") == "completed" and session.get("overall_band") is not None:
        return  # already fully computed — nothing to do

    try:
        bands = _compute_session_bands(session_id)
    except Exception as e:
        raise ValueError(f"Could not compute bands for session {session_id}: {e}")

    overall_band = bands["overall_band"]
    criteria_bands = {k: v for k, v in bands.items() if k != "overall_band"}

    update_payload: dict = {
        "status": "completed",
        "overall_band": overall_band,
        **{k: v for k, v in criteria_bands.items() if v is not None},
    }
    if not session.get("completed_at"):
        update_payload["completed_at"] = completed_at or datetime.now(timezone.utc).isoformat()

    supabase_admin.table("sessions").update(update_payload).eq("id", session_id).execute()
    logger.info("[finalize_ft] session=%s completed — overall_band=%s", session_id, overall_band)

    # GĐ 2 — a full test can itself be the assigned task (the give modal offers
    # test_full), and this path completes sessions without going through
    # PATCH /complete. Without this the hand-in would never be recorded and the
    # teacher would see the homework as missing however well the student did.
    # finalize_full_test already refused the hand-in of an archived class, and
    # completed_at here is the later aggregation time, not the hand-in time.
    _record_class_submission({**session, **update_payload, "id": session_id},
                             archive_gated=True)


def _all_responses_graded(session_id: str) -> bool:
    """True when every question of the session has a graded response. Raises on read errors.

    Graded means grading_status='completed' AND overall_band IS NOT NULL: a
    completed row with a null band is a failed DB write, a band without
    'completed' is an unfinished grading run.
    """
    q_res = supabase_admin.table("questions").select("id").eq("session_id", session_id).execute()
    r_res = (
        supabase_admin.table("responses")
        .select("id, question_id, grading_status, overall_band")
        .eq("session_id", session_id)
        .execute()
    )
    question_ids = {str(row.get("id")) for row in (q_res.data or []) if row.get("id")}
    if not question_ids:
        logger.warning("[finalize_ft] session=%s has no questions", session_id)
        return False
    graded = {
        str(r.get("question_id")) for r in (r_res.data or [])
        if r.get("grading_status") == "completed" and r.get("overall_band") is not None
        and r.get("question_id")
    }
    missing = question_ids - graded
    if missing:
        logger.info(
            "[finalize_ft] session=%s: %d/%d questions graded; missing=%d",
            session_id, len(question_ids & graded), len(question_ids), len(missing),
        )
    return not missing


def _check_all_responses_graded(session_ids: list) -> bool:
    """Poll form of ``_all_responses_graded``: a read error counts as not ready yet."""
    for sid in session_ids:
        try:
            if not _all_responses_graded(sid):
                return False
        except Exception as e:
            logger.warning("[finalize_ft] poll error for session=%s: %s", sid, e)
            return False
    return True


def _validate_full_test_chain(
    session_ids: list[str],
    session_rows: list[dict],
    *,
    allow_legacy_attempt_mismatch: bool = False,
) -> None:
    """Require one owned test_full session for each canonical Speaking part."""
    if len(session_ids) != 3 or len(set(session_ids)) != 3:
        raise HTTPException(400, "Full Test phải có 3 session khác nhau cho Part 1, 2 và 3")
    sessions_by_id = {row["id"]: row for row in session_rows}
    for expected_part, sid in enumerate(session_ids, start=1):
        row = sessions_by_id.get(sid)
        if not row:
            continue  # ownership/missing-id check reports this as 404 at the route boundary
        if row.get("mode") != "test_full" or row.get("part") != expected_part:
            raise HTTPException(
                400,
                f"Session {sid} không phải Full Test Part {expected_part}",
            )
    rows = [sessions_by_id.get(sid) for sid in session_ids]
    if all(rows):
        if not allow_legacy_attempt_mismatch:
            attempt_ids = {
                str(row.get("full_test_attempt_id") or "").strip() for row in rows
            }
            if "" in attempt_ids or len(attempt_ids) != 1:
                raise HTTPException(400, "Ba phần Full Test không thuộc cùng một lần làm bài")
        sitting_ids = {row.get("sitting_id") for row in rows}
        if len(sitting_ids) > 1:
            raise HTTPException(400, "Ba phần Full Test không thuộc cùng một bài thi")


def _validate_full_test_question_counts(
    session_ids: list[str],
    question_rows: list[dict],
) -> None:
    """Fail before finalization when any persisted part is not 9/1/5."""
    expected_by_session = dict(zip(session_ids, (9, 1, 5)))
    actual = Counter(
        row.get("session_id") for row in question_rows if row.get("session_id")
    )
    invalid = [
        f"Part {part}: {actual.get(sid, 0)}/{expected_by_session[sid]}"
        for part, sid in enumerate(session_ids, start=1)
        if actual.get(sid, 0) != expected_by_session[sid]
    ]
    if invalid:
        raise HTTPException(
            409,
            "Bộ câu hỏi Full Test chưa đầy đủ (" + ", ".join(invalid) + ")",
        )


async def _bg_finalize_full_test(session_ids: list) -> None:
    """
    Background task: poll DB every 8 s until all responses are saved (max 90 s),
    then aggregate band scores and mark each session 'completed'.

    If the first 90 s poll window times out, a one-shot 120 s grace period is attempted
    before giving up. This handles slow Whisper/Claude pipelines that finish slightly
    after the primary wait window without needing manual admin recovery.

    Runs entirely on the server — browser tab can close safely after calling the endpoint.
    """
    max_wait  = 90
    poll_sec  = 8
    elapsed   = 0

    logger.info("[finalize_ft] background task started for sessions=%s", session_ids)

    while elapsed < max_wait:
        await asyncio.sleep(poll_sec)
        elapsed += poll_sec
        all_ready = await asyncio.to_thread(_check_all_responses_graded, session_ids)
        if all_ready:
            logger.info("[finalize_ft] all responses saved after %ds — completing sessions", elapsed)
            break
    else:
        logger.warning(
            "[finalize_ft] primary timeout after %ds — entering 120s grace period", max_wait
        )
        await asyncio.sleep(120)
        all_ready = await asyncio.to_thread(_check_all_responses_graded, session_ids)
        if all_ready:
            logger.info("[finalize_ft] all responses saved during grace period — completing sessions")
        else:
            logger.warning(
                "[finalize_ft] grace period exhausted — completing with whatever responses exist"
            )

    for sid in session_ids:
        # P0 (B1/Mục 1): only complete a session — which AGGREGATES band scores —
        # when every response is actually graded. If the grace window expired with
        # grading still pending, completing would compute a band from incomplete
        # data and show the user a silently-wrong score. Mark analysis_failed
        # instead so the user/admin can recover. `all_ready` (group poll) short-
        # circuits the per-session re-check; otherwise re-check THIS session so a
        # fully-graded session isn't failed just because a sibling lagged.
        try:
            session_ready = all_ready or await asyncio.to_thread(
                _check_all_responses_graded, [sid]
            )
            if session_ready:
                await asyncio.to_thread(_complete_session_internal, sid)
            else:
                failed_at = datetime.now(timezone.utc).isoformat()
                await asyncio.to_thread(
                    lambda s=sid, ts=failed_at: supabase_admin.table("sessions")
                    .update({"status": "analysis_failed", "last_error_at": ts})
                    .eq("id", s)
                    .execute()
                )
                logger.error(
                    "[finalize_ft] session=%s incomplete after grace window — marked "
                    "analysis_failed (band NOT aggregated from partial data)", sid,
                )
        except Exception as e:
            logger.error("[finalize_ft] complete failed for session=%s: %s", sid, e)
            try:
                failed_at = datetime.now(timezone.utc).isoformat()
                await asyncio.to_thread(
                    lambda s=sid, ts=failed_at: supabase_admin.table("sessions")
                    .update({"status": "analysis_failed", "last_error_at": ts})
                    .eq("id", s)
                    .execute()
                )
            except Exception as e2:
                # B2/Mục 3 (absorbed — same block): never swallow the recovery
                # write. A silently-failed recovery leaves the session stuck in
                # 'submitted' forever.
                logger.error(
                    "[finalize_ft] recovery update to analysis_failed FAILED for "
                    "session=%s (critical): %s", sid, e2,
                )


    await observe_speaking_background(session_ids)


# Sessions seen as 'submitted' by the previous sweep. The live finalizer finishes
# within ~220 s, so one still 'submitted' a full interval later has lost its task.
_submitted_last_sweep: set[str] = set()
_complete_fail_counts: dict[str, int] = {}
_MAX_COMPLETE_RETRIES = 3
_STUCK_FT_LOOKBACK_DAYS = 7
_FT_FINALIZED_STATUSES = frozenset({"completed", "analysis_failed"})


def _last_answer_at(session_id: str) -> str | None:
    rows = (
        supabase_admin.table("responses").select("persisted_at")
        .eq("session_id", session_id)
        .order("persisted_at", desc=True).limit(1).execute()
    ).data or []
    return rows[0].get("persisted_at") if rows else None


def reap_stuck_full_tests(*, now: datetime | None = None) -> dict:
    """Finish Full Test parts whose in-process finalizer died with the server.

    Same outcome as ``_bg_finalize_full_test``: aggregate a fully graded part,
    mark the rest 'analysis_failed'. Never grades and never calls an AI provider.
    """
    global _submitted_last_sweep, _complete_fail_counts
    now = now or datetime.now(timezone.utc)
    summary: dict = {"candidates": 0, "completed": 0, "failed": 0, "skipped": 0, "observe_groups": []}
    try:
        rows = (
            supabase_admin.table("sessions")
            .select("id, full_test_attempt_id")
            .eq("mode", "test_full").eq("status", "submitted")
            .gte("started_at", (now - timedelta(days=_STUCK_FT_LOOKBACK_DAYS)).isoformat())
            .order("started_at").limit(60).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[ft-reaper] candidate query failed: %s", exc)
        return {**summary, "read_failed": True}

    seen = {str(r["id"]) for r in rows}
    attempt_by_id = {str(r["id"]): r.get("full_test_attempt_id") for r in rows}
    stuck = [str(r["id"]) for r in rows if str(r["id"]) in _submitted_last_sweep]
    _submitted_last_sweep = seen
    _complete_fail_counts = {sid: n for sid, n in _complete_fail_counts.items() if sid in seen}
    summary["candidates"] = len(stuck)
    touched_attempts: set[str] = set()
    for sid in stuck:
        attempt_id = str(attempt_by_id[sid]) if attempt_by_id.get(sid) else None
        try:
            ready = _all_responses_graded(sid)
        except Exception as exc:  # noqa: BLE001 — read error never fails a part
            logger.error("[ft-reaper] session=%s readiness check: %s", sid, exc)
            summary["skipped"] += 1
            continue
        if ready:
            try:
                # Revisit completed_at = last response persisted_at if Full Test can ever be assigned to a class.
                completed_at = _last_answer_at(sid)
            except Exception as exc:  # noqa: BLE001 — read error never fails a part
                logger.error("[ft-reaper] session=%s last answer lookup: %s", sid, exc)
                summary["skipped"] += 1
                continue
            try:
                _complete_session_internal(sid, completed_at=completed_at)
                _complete_fail_counts.pop(sid, None)
                summary["completed"] += 1
                if attempt_id:
                    touched_attempts.add(attempt_id)
            except Exception as exc:  # noqa: BLE001
                attempts = _complete_fail_counts.get(sid, 0) + 1
                _complete_fail_counts[sid] = attempts
                if attempts >= _MAX_COMPLETE_RETRIES:
                    logger.error(
                        "[ft-reaper] session=%s complete failed %d/%d times — marking analysis_failed: %s",
                        sid, attempts, _MAX_COMPLETE_RETRIES, exc,
                    )
                    try:
                        supabase_admin.table("sessions").update(
                            {"status": "analysis_failed", "last_error_at": now.isoformat()}
                        ).eq("id", sid).eq("status", "submitted").execute()
                        _complete_fail_counts.pop(sid, None)
                        summary["failed"] += 1
                        if attempt_id:
                            touched_attempts.add(attempt_id)
                    except Exception as write_exc:  # noqa: BLE001
                        logger.error("[ft-reaper] session=%s analysis_failed write: %s", sid, write_exc)
                        summary["skipped"] += 1
                else:
                    logger.error(
                        "[ft-reaper] session=%s complete failed %d/%d times (will retry): %s",
                        sid, attempts, _MAX_COMPLETE_RETRIES, exc,
                    )
                    summary["skipped"] += 1
        else:
            try:
                supabase_admin.table("sessions").update(
                    {"status": "analysis_failed", "last_error_at": now.isoformat()}
                ).eq("id", sid).eq("status", "submitted").execute()
                _complete_fail_counts.pop(sid, None)
                summary["failed"] += 1
                if attempt_id:
                    touched_attempts.add(attempt_id)
            except Exception as exc:  # noqa: BLE001 — still 'submitted', next sweep retries
                logger.error("[ft-reaper] session=%s: %s", sid, exc)
                summary["skipped"] += 1

    for attempt_id in sorted(touched_attempts):
        try:
            sibs = (
                supabase_admin.table("sessions")
                .select("id, status")
                .eq("mode", "test_full")
                .eq("full_test_attempt_id", attempt_id)
                .limit(4)
                .execute()
            ).data or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[ft-reaper] sibling query failed attempt=%s: %s", attempt_id, exc)
            continue
        if len(sibs) == 3 and all(s.get("status") in _FT_FINALIZED_STATUSES for s in sibs):
            group = sorted(str(s["id"]) for s in sibs if s.get("id"))
            if len(group) == 3:
                summary["observe_groups"].append(group)
    return summary


# ── POST /sessions/finalize-full-test ─────────────────────────────────────────
# NOTE: This route MUST be declared before /{session_id} routes so FastAPI does
# not treat the literal "finalize-full-test" as a session_id path parameter.

@router.post("/finalize-full-test")
@observe_operation("speaking", "submit", correlate_by=("body",))
async def finalize_full_test(
    body: FinalizeFullTestBody,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """
    Trigger backend-driven finalization of a Full Test.

    1. Verifies the caller owns all provided session IDs.
    2. Marks every session as 'submitted' immediately (visible in history as "Đang phân tích").
    3. Returns {accepted: true} right away — the browser is done.
    4. A background task polls until all eager-upload grading requests complete in the DB,
       then calls the complete logic for each session (aggregates band scores, sets 'completed').

    The browser tab can close at any point after calling this endpoint — the server
    handles everything from here.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    all_ids = [body.p1_id, body.p2_id, body.p3_id]
    _validate_full_test_chain(all_ids, [])

    # Ownership check — all sessions must belong to this user
    try:
        s_res = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select(
                "id, mode, part, status, sitting_id, full_test_attempt_id, "
                "resume_expires_at, class_assignment_item_id"
            )
            .in_("id", all_ids)
            .eq("user_id", user_id)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] finalize-full-test sessions lookup failed: %s", e, exc_info=True)
        raise HTTPException(500, "Lỗi khi kiểm tra sessions. Vui lòng thử lại.") from None

    found_ids = {s["id"] for s in (s_res.data or [])}
    missing = [sid for sid in all_ids if sid not in found_ids]
    if missing:
        raise HTTPException(404, f"Session(s) không tồn tại hoặc không có quyền: {clip_user_values(missing)}")

    _validate_full_test_chain(all_ids, s_res.data or [])
    bind_owned_attempt((s_res.data or [])[0])

    # An earlier hand-in landed but its reply was lost, and grading may already have
    # finished some or all parts. Nothing is left to submit, so confirm it again.
    statuses = {s.get("status") for s in s_res.data or []}
    if statuses & {"completed", "analysis_failed"} and statuses <= {
        "submitted",
        "completed",
        "analysis_failed",
    }:
        return {"accepted": True, "session_ids": all_ids}

    # The request can spend time validating the 9/1/5 question set before the
    # terminal write below.  Reject an already-expired open part now for a
    # useful 410; migration 224's parent trigger repeats this check inside the
    # final UPDATE so an N-1 instance or a request crossing the exact deadline
    # still cannot submit after the hard TTL.
    for session in s_res.data or []:
        status = session.get("status")
        if status == "in_progress":
            require_resume_active(session)
            # A Full Test given as class work is handed in here.
            await refuse_if_class_session_archived(session)
        elif status != "submitted":
            raise HTTPException(
                409,
                f"Full Test part đã đổi trạng thái thành '{status}'. Hãy tải lại.",
            )

    # Question rows are immutable once answers start. Reject an old/corrupted
    # short set immediately instead of accepting it, waiting 210 seconds and
    # silently aggregating a non-canonical 9/1/5 exam.
    try:
        q_res = await asyncio.to_thread(
            supabase_admin.table("questions")
            .select("id, session_id")
            .in_("session_id", all_ids)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] finalize-full-test questions lookup failed: %s", e, exc_info=True)
        raise HTTPException(500, "Lỗi khi kiểm tra bộ câu hỏi Full Test. Vui lòng thử lại.") from None
    _validate_full_test_question_counts(all_ids, q_res.data or [])

    # Mark all sessions 'submitted' immediately — history shows "Đang phân tích".
    # This must be fatal on failure: returning accepted=true after no terminal
    # write would schedule a background finalizer for an unsubmitted/expired
    # player and make the client believe the hand-in was durable.
    try:
        submitted = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .update({"status": "submitted"})
            .in_("id", all_ids)
            .execute
        )
    except Exception as e:
        if is_active_player_expired_error(e):
            raise HTTPException(410, "Full Test đã hết thời gian tiếp tục.") from e
        if "active_player_state_conflict" in str(e):
            raise HTTPException(409, "Full Test đã đổi trạng thái; hãy tải lại.") from e
        logger.error("[finalize_ft] failed to mark submitted: %s", e)
        raise HTTPException(500, "Không thể ghi nhận nộp Full Test.") from e

    if len(submitted.data or []) != len(all_ids):
        logger.error(
            "[finalize_ft] submitted row-count mismatch expected=%s actual=%s ids=%s",
            len(all_ids), len(submitted.data or []), all_ids,
        )
        raise HTTPException(409, "Full Test đã đổi trạng thái; hãy tải lại.")

    # Schedule the background aggregation — browser can safely close after this returns
    background_tasks.add_task(_bg_finalize_full_test, all_ids)

    logger.info("[finalize_ft] accepted for sessions=%s user=%s", all_ids, user_id)
    return {"accepted": True, "session_ids": all_ids}


# ── PATCH /sessions/{session_id}/complete ──────────────────────────────────────

def _record_class_submission(session: dict, *, archive_gated: bool = False) -> bool:
    """GĐ 2 — record a completed speaking session against its class assignment.

    Best-effort on purpose: a graded session must still complete when the ledger
    write fails. But the failure is logged, not swallowed — an unrecorded hand-in
    shows up to the teacher as the student simply not having done the work.

    Safe to call more than once. mark_item_submitted only writes while
    submitted_at IS NULL, so a retry cannot push the submission time later and
    turn an on-time hand-in into a late one; it also means calling this from the
    already-completed path repairs a previously failed write instead of
    duplicating a good one.

    ``archive_gated``: the hand-in already passed the archive gate when it was
    accepted (the Full Test finaliser), so the archive is not compared again.
    """
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        return False

    # Giờ phiên HOÀN THÀNH — phải có TRƯỚC phép kiểm hạn bên dưới, vì đó là mốc
    # phép kiểm ấy so với. Trên đường thử lại, "bây giờ" là giờ chạy lệnh sửa
    # chứ không phải giờ em ấy làm xong.
    completed_at = None
    raw = session.get("completed_at")
    if raw:
        try:
            completed_at = datetime.fromisoformat(raw)
        except ValueError:
            pass

    # HẠN NỘP TUYỆT ĐỐI. The start gate cannot cover this on its own: nobody
    # knows in advance how long an answer will take, so a session begun at 18:58
    # can finish at 19:02. Recording it would mean the summary table keeps
    # changing after the deadline it is supposed to close.
    #
    # The session itself still completes and is still graded — the student keeps
    # their practice and their feedback. What is refused is CREDITING it as the
    # class hand-in.
    try:
        a_rows = (
            supabase_admin.table("class_assignments")
            .select("*, class_assignment_items!inner(id)")
            .eq("class_assignment_items.id", item_id)
            .limit(1).execute().data
        ) or []
        # So với GIỜ PHIÊN HOÀN THÀNH, không phải giờ đang chạy lệnh này.
        #
        # Hàm này còn là đường THỬ LẠI: lệnh ghi sổ lần đầu hỏng thì lần hoàn
        # thành sau sẽ gọi lại. So với "bây giờ" nghĩa là một phiên xong lúc
        # 18:00 mà thử lại lúc 20:00 sẽ bị từ chối — chốt hạn quay sang chặn
        # đúng thứ nó sinh ra để bảo vệ. Phiên thật sự xong sau hạn vẫn bị từ
        # chối, vì mốc so là giờ của chính phiên đó.
        if a_rows and not is_accepting_submissions(a_rows[0], now=completed_at):
            logger.info("[class] hand-in refused, deadline passed item=%s", item_id)
            return False
        # CLASSARCHIVE-0030 FR-004: an archived class takes no hand-in. Same
        # clock as the deadline: a session completed before the archive is
        # still credited on the retry path. complete_session refuses an
        # in-progress session up front; this covers the replay and an archive
        # racing the completion.
        if a_rows and not archive_gated and cohort_archived_by(
            cohort_archive_row(supabase_admin, a_rows[0].get("cohort_id")),
            completed_at,
        ):
            logger.info("[class] hand-in refused, class archived item=%s", item_id)
            return False
    except Exception as exc:
        # Fail OPEN on a lookup error: refusing every hand-in because one query
        # hiccuped would lose real work, and a hand-in wrongly accepted shows up
        # as late in the summary rather than vanishing.
        logger.warning("[class] deadline check failed item=%s: %s", item_id, exc)
    # The session's own completion time, not "now": on the retry path this runs
    # long after the fact, and stamping the repair time would report work
    # finished before the deadline as late.
    try:
        return mark_item_submitted(
            supabase_admin,
            item_id=item_id,
            artifact_kind="session",
            artifact_id=session["id"],
            score=session.get("overall_band"),
            now=completed_at,
        )
    except Exception as e:
        logger.warning(
            "[complete_session] class item not recorded session=%s item=%s: %s",
            session.get("id"), item_id, e,
        )
        return False


async def _finalize_complete_session_response(row: dict) -> dict:
    """Build complete_session payload while fail-closed redacting sealed mock sittings."""
    out = {**row, "session_id": row["id"]}
    sitting_id = out.get("sitting_id")
    if sitting_id:
        from services import mock_exam_service

        sid = str(sitting_id)
        try:
            sealed = sid in await asyncio.to_thread(
                mock_exam_service.sealed_sitting_ids, {sid}
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[complete_session] seal lookup failed; failing closed session=%s sitting=%s: %s",
                out.get("id"), sitting_id, exc,
            )
            sealed = True
        if sealed:
            mock_exam_service.redact_sealed_session_rows([out], {sid})
            for diag_key in ("error_message", "error_code", "failed_step"):
                out.pop(diag_key, None)
    return out


@router.patch("/{session_id}/complete")
@observe_operation("speaking", "finalize", correlate_by=("session_id",))
async def complete_session(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Đánh dấu session hoàn thành.
    Tự động tính overall_band = trung bình của các band score != null
    (band_fc, band_lr, band_gra, band_p đã được cập nhật bởi scoring endpoint trước đó).
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        s_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("*")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
    except Exception as e:
        logger.error("[sessions] complete lookup failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")

    session = s_result.data[0]
    bind_owned_attempt(session)

    # A completed row stays idempotently readable/completable.  Only a still-
    # open player mutation is bounded by the hard resume TTL.
    if session.get("status") == "in_progress":
        require_resume_active(session)
    if session.get("status") != "completed":
        # Finishing the work is a hand-in; a completed row stays replayable.
        await refuse_if_class_session_archived(session)

    if session["status"] == "completed" and session.get("overall_band") is not None:
        # Idempotent: already done with a valid band — return current state.
        # The ledger write is retried here on purpose: if it failed the first
        # time, this early return is the ONLY path a retry can take, and without
        # it a transient failure would leave the teacher seeing the homework as
        # never handed in, permanently. _record_class_submission is a no-op once
        # the item already carries a submitted_at.
        await asyncio.to_thread(lambda: _record_class_submission(session))
        return await _finalize_complete_session_response(session)
    if session["status"] == "completed":
        # Already completed but band is null (e.g. prior DB save failure) — fall through to recompute.
        logger.info("[complete_session] re-computing band for already-completed session=%s (overall_band was null)", session_id)

    # Compute canonical bands from responses (prefers final_band_p when available)
    try:
        bands = await asyncio.to_thread(_compute_session_bands, session_id)
    except Exception as e:
        logger.warning("[complete_session] band compute failed session=%s: %s", session_id, e)
        raise HTTPException(
            status_code=422,
            # PC-J225: the cause is logged above; its text is not for the client.
            detail="Cannot complete session — band computation failed.",
        )

    overall_band   = bands["overall_band"]
    criteria_bands = {k: v for k, v in bands.items() if k != "overall_band"}

    # Gate: do not mark completed if no usable canonical bands exist.
    #
    # NHƯNG chốt này từng gộp HAI chuyện khác hẳn nhau, và chuyện thứ hai là một
    # cái bẫy: (a) chưa ghi âm gì — từ chối là đúng; (b) đã ghi đủ và bài đã lên
    # máy chủ, nhưng BỘ CHẤM hỏng hết. Ở (b), học viên đã làm xong phần việc của
    # mình mà lệnh nộp vẫn 422 mãi — em ấy bị nhốt trong một bài không có lối
    # ra, vì lỗi nằm ở phía hệ thống (codex #942; 3,8% lượt chấm hỏng trên
    # prod, nên "hỏng cả lượt" không phải giả định xa vời).
    #
    # Có bài mà chưa chấm được thì CHO nộp, với band để trống. Band trống là
    # một sự thật đọc được; một lệnh nộp không bao giờ thành công thì không.
    all_band_vals = [overall_band] + list(criteria_bands.values())
    if all(v is None for v in all_band_vals):
        followup_ids: set[str] = set()
        # ĐỦ CÂU mới cho qua. Chỉ hỏi "có bài nào không" thì một client cũ hoặc
        # một lần thử lại tay gọi /complete sớm sẽ chốt cả bài 12 câu bằng đúng
        # MỘT dòng hỏng — và sổ của giáo viên ghi "đã nộp" cho một bài làm dở
        # (codex #942). Câu hỏi nối tiếp (SPK-FOLLOWUP-1) không bắt buộc nên
        # bị loại khỏi cả asked lẫn saved để bỏ qua hoặc chấm lỗi không chặn hoàn tất.
        try:
            q_rows = (await asyncio.to_thread(
                supabase_admin.table("questions").select("id, question_type")
                .eq("session_id", session_id).execute
            )).data or []
            followup_ids = {
                str(q["id"]) for q in q_rows
                if q.get("id") and q.get("question_type") == speaking_followup.FOLLOWUP_QUESTION_TYPE
            }
            asked = sum(
                1 for q in q_rows
                if q.get("question_type") != speaking_followup.FOLLOWUP_QUESTION_TYPE
            )
            r_rows = (await asyncio.to_thread(
                supabase_admin.table("responses").select("id, question_id", count="exact")
                .eq("session_id", session_id).execute
            )).data or []
            saved = sum(
                1 for r in r_rows
                if str(r.get("question_id") or "") not in followup_ids
            )
        except Exception as exc:  # noqa: BLE001
            # Đọc hỏng thì giữ nguyên hành vi cũ — chặt hơn là an toàn hơn.
            logger.warning("[complete_session] đếm questions/responses hỏng session=%s: %s",
                           session_id, exc)
            asked = 0
            saved = 0
        if not saved or (asked and saved < asked):
            raise HTTPException(
                status_code=422,
                detail="Cannot complete session — no usable band scores found in responses. "
                       "Ensure all responses have been graded before calling this endpoint.",
            )
        logger.warning(
            "[complete_session] hoàn thành KHÔNG có band — %s bài đã lưu nhưng "
            "chấm hỏng hết session=%s", saved, session_id)

    update_payload: dict = {
        "status":       "completed",
        "overall_band": overall_band,
        **{k: v for k, v in criteria_bands.items() if v is not None},
    }
    # Only set completed_at if not already set (avoid overwriting original completion time)
    if not session.get("completed_at"):
        update_payload["completed_at"] = datetime.now(timezone.utc).isoformat()

    try:
        update_query = (
            supabase_admin.table("sessions")
            .update(update_payload)
            .eq("id", session_id)
        )
        if session.get("status") == "in_progress":
            # Band aggregation can cross the hard resume deadline. Bind the
            # deadline and status to the same statement that finalizes the row.
            update_query = (
                update_query
                .eq("status", "in_progress")
                .gt("resume_expires_at", datetime.now(timezone.utc).isoformat())
            )
        result = await asyncio.to_thread(update_query.execute)
    except Exception as e:
        logger.error("[sessions] complete update failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Không thể hoàn thành session. Vui lòng thử lại.") from None

    if not result.data:
        fresh_result = await asyncio.to_thread(
            supabase_admin.table("sessions")
            .select("*")
            .eq("id", session_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute
        )
        if not fresh_result.data:
            raise HTTPException(status_code=404, detail="Session không tồn tại")
        fresh = fresh_result.data[0]
        if fresh.get("status") == "completed":
            await asyncio.to_thread(lambda: _record_class_submission(fresh))
            return await _finalize_complete_session_response(fresh)
        if fresh.get("status") == "in_progress":
            require_resume_active(fresh)
        raise HTTPException(409, "Session đã thay đổi; hãy tải lại trạng thái.")

    completed = result.data[0]
    await asyncio.to_thread(lambda: _record_class_submission(completed))
    return await _finalize_complete_session_response(completed)
