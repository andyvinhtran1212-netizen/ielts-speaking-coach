"""routers.admin.sessions — speaking sessions, alerts, regrade and summary rebuild (BACKENDSPLIT-0076 T009).

Cut and pasted unchanged from the former single-file routers/admin.py. The
package re-exports every name; tests patch ``routers.admin``, never this module
(see __init__.py).
"""

import asyncio
from contextlib import contextmanager
import json
import math
import threading
import time
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query, Response
from models.admin_speaking import (
    AdminResponseRegradeResponse,
    AdminSessionRegradeResponse,
    AdminSpeakingSessionDetail,
    AdminSpeakingSessionRow,
    AdminSummaryRebuildResponse,
)
from database import supabase_admin
from services.class_assignment_service import sync_class_item_score
from services.errors import clip_user_value, clip_user_values, new_ref, safe_error
from services.core_attempt_observation import bind_owned_attempt, note_operation_failure, observe_operation
from services import admin_dashboard, ai_usage_logger, class_archive_service, speaking_followup, test_data_visibility
from services.active_player_lifecycle import is_resume_active
from services.recording_audio import attach_playback_urls, recording_path
from services.claude_grader import grade_response as _claude_grade
from services.grading_telemetry import log_fallback_events
from services.model_retirement import ModelRetiredError
from services.study_day import vn_day_bounds
from services.whisper import transcribe_from_bytes

from routers.admin import (  # noqa: E402 — defined above this block in the package
    logger,
    router,
    require_admin,
)


def _load_admin_sessions_sync(
    *,
    user_id: str | None,
    user_email: str | None,
    mode: str | None,
    status: str | None,
    error_code: str | None,
    has_error: bool | None,
    gte_at: str | None,
    lt_at: str | None,
    lte_at: str | None,
    limit: int,
    offset: int,
) -> list[dict]:
    # Resolve an exact email on the server. Fetching the whole user directory in
    # the browser is incomplete once PostgREST applies its row cap. A lookup
    # outage must fail visibly instead of looking like zero matching sessions.
    if not user_id and user_email and user_email.strip():
        try:
            matches = (
                supabase_admin.table("users")
                .select("id")
                .eq("email", user_email.strip().lower())
                .limit(2)
                .execute()
            ).data or []
        except Exception as exc:
            logger.error("[admin] session email lookup failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi khi tra email học viên. Vui lòng thử lại.") from None
        if len(matches) > 1:
            raise HTTPException(409, "Có nhiều tài khoản dùng email này; hãy lọc bằng User ID.")
        if not matches:
            return []
        user_id = matches[0].get("id")
        if not user_id:
            raise HTTPException(500, "Kết quả tra email học viên không có User ID.")

    q = (
        supabase_admin.table("sessions")
        .select(
            "id, user_id, mode, part, topic, status, started_at, completed_at, "
            "resume_expires_at, content_purged_at, "
            "overall_band, band_fc, band_lr, band_gra, band_p, "
            "error_code, error_message, failed_step, last_error_at, pdf_status"
        )
        .order("started_at", desc=True)
        .order("id", desc=True)
        .range(offset, offset + limit - 1)
    )

    if user_id:    q = q.eq("user_id", user_id)
    if mode:       q = q.eq("mode", mode)
    if status:     q = q.eq("status", status)
    if error_code: q = q.eq("error_code", error_code)
    if has_error is True:
        q = q.filter("error_code", "not.is", "null")
    elif has_error is False:
        q = q.is_("error_code", "null")
    if gte_at:
        q = q.gte("started_at", gte_at)
    if lt_at:
        q = q.lt("started_at", lt_at)
    if lte_at:
        q = q.lte("started_at", lte_at)

    try:
        res = q.execute()
    except Exception as exc:
        logger.error("[admin] list sessions failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải sessions. Vui lòng thử lại.") from None

    sessions = res.data or []

    # Enrich with user email
    uids = list({s["user_id"] for s in sessions if s.get("user_id")})
    email_map: dict[str, str] = {}
    user_lookup_failed = False
    if uids:
        try:
            ur = (
                supabase_admin.table("users")
                .select("id, email, display_name")
                .in_("id", uids)
                .execute()
            )
            for u in (ur.data or []):
                email_map[u["id"]] = u.get("email") or ""
        except Exception:
            user_lookup_failed = True

    for s in sessions:
        s["user_email"] = email_map.get(s.get("user_id") or "", "")
        # An empty email and a failed enrichment query are different truths.
        # The admin UI must not present an outage as "this user has no email".
        s["user_lookup_failed"] = user_lookup_failed
        s["resume_active"] = is_resume_active(s)

    return sessions


def _load_admin_session_detail_sync(session_id: str) -> tuple[dict, list[dict], list[dict]]:
    # Session row
    try:
        s_res = (
            supabase_admin.table("sessions")
            .select("*")
            .eq("id", session_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error("[admin] get session failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải session. Vui lòng thử lại.") from None

    if not s_res.data:
        raise HTTPException(404, "Session không tồn tại")

    session = s_res.data[0]
    session["resume_active"] = is_resume_active(session)

    # A full-test session is only one part of the canonical attempt. Resolve the
    # other parts server-side instead of relying on non-existent p2/p3 columns
    # on the selected row. Keep the lookup scoped to the same user as a second
    # guard against ever exposing another learner's session ID.
    session["p1_session_id"] = None
    session["p2_session_id"] = None
    session["p3_session_id"] = None
    session["full_test_siblings_lookup_failed"] = False
    if session.get("mode") == "test_full" and session.get("full_test_attempt_id"):
        try:
            siblings_query = (
                supabase_admin.table("sessions")
                .select("id, user_id, mode, part, full_test_attempt_id")
                .eq("full_test_attempt_id", session["full_test_attempt_id"])
                .eq("mode", "test_full")
            )
            if not session.get("user_id"):
                raise ValueError("full-test session has no user_id")
            siblings_query = siblings_query.eq("user_id", session["user_id"])
            sibling_rows = siblings_query.execute().data or []
            ids_by_part: dict[int, str] = {}
            duplicate_part = False
            for sibling in sibling_rows:
                part = sibling.get("part")
                sibling_id = sibling.get("id")
                if part not in (1, 2, 3) or not sibling_id:
                    continue
                if part in ids_by_part and ids_by_part[part] != sibling_id:
                    duplicate_part = True
                    continue
                ids_by_part[part] = sibling_id
            if duplicate_part:
                session["full_test_siblings_lookup_failed"] = True
            else:
                session["p1_session_id"] = ids_by_part.get(1)
                session["p2_session_id"] = ids_by_part.get(2)
                session["p3_session_id"] = ids_by_part.get(3)
        except Exception:
            session["full_test_siblings_lookup_failed"] = True

    # Enrich with user email
    uid = session.get("user_id")
    session["user_email"] = ""
    session["user_lookup_failed"] = False
    if uid:
        try:
            ur = (
                supabase_admin.table("users")
                .select("email, display_name")
                .eq("id", uid)
                .limit(1)
                .execute()
            )
            if ur.data:
                session["user_email"]        = ur.data[0].get("email") or ""
                session["user_display_name"] = ur.data[0].get("display_name") or ""
        except Exception:
            session["user_lookup_failed"] = True

    # Questions
    try:
        q_res = (
            supabase_admin.table("questions")
            .select("*")
            .eq("session_id", session_id)
            .order("order_num")
            .execute()
        )
        questions = q_res.data or []
    except Exception:
        questions = []
        session["questions_lookup_failed"] = True
    else:
        session["questions_lookup_failed"] = False

    # Responses (includes transcript, feedback, band scores, status fields)
    try:
        r_res = (
            supabase_admin.table("responses")
            .select(
                "id, question_id, transcript, overall_band, feedback, "
                "audio_url, audio_storage_path, grading_status, stt_status"
            )
            .eq("session_id", session_id)
            .execute()
        )
        responses = r_res.data or []
    except Exception:
        responses = []
        session["responses_lookup_failed"] = True
    else:
        session["responses_lookup_failed"] = False

    return session, questions, responses


def _load_admin_alerts_sync(limit: int) -> dict:
    # Session-level errors (last `limit` sessions with error_code set)
    try:
        se_res = (
            supabase_admin.table("sessions")
            .select(
                "id, user_id, mode, part, topic, error_code, error_message, "
                "failed_step, last_error_at, started_at, status"
            )
            .or_("error_code.not.is.null,status.eq.grading_failed")
            .order("last_error_at", desc=True)
            .order("started_at", desc=True)
            .order("id", desc=True)
            .limit(limit)
            .execute()
        )
        session_errors = se_res.data or []
    except Exception as exc:
        logger.error("[admin] alerts session errors load failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải session errors. Vui lòng thử lại.") from None

    for session_error in session_errors:
        if not session_error.get("error_code") and session_error.get("status") == "grading_failed":
            session_error["error_code"] = "grading_failed"
            session_error["error_message"] = session_error.get("error_message") or "Session ở trạng thái degraded sau admin regrade."
            session_error["failed_step"] = session_error.get("failed_step") or "admin_regrade_session"

    # Response-level grading failures (last `limit` rows)
    try:
        re_res = (
            supabase_admin.table("responses")
            .select("id, session_id, question_id, grading_status, stt_status")
            .eq("grading_status", "failed")
            .limit(limit)
            .execute()
        )
        grading_failures = re_res.data or []
    except Exception as exc:
        logger.error("[admin] alerts grading failures load failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải grading failures. Vui lòng thử lại.") from None

    # Enrich both lists with user email (collect all user_ids at once)
    session_error_ids = {s.get("user_id") for s in session_errors if s.get("user_id")}
    grading_session_ids = {r.get("session_id") for r in grading_failures if r.get("session_id")}

    # For grading failures we need to look up session → user_id
    user_id_for_session: dict[str, str] = {}
    user_lookup_failed = False
    if grading_session_ids:
        try:
            gs_res = (
                supabase_admin.table("sessions")
                .select("id, user_id")
                .in_("id", list(grading_session_ids))
                .execute()
            )
            for row in (gs_res.data or []):
                user_id_for_session[row["id"]] = row.get("user_id") or ""
        except Exception as exc:
            user_lookup_failed = True
            logger.warning("[admin/alerts] grading session lookup failed: %s", exc)

    all_user_ids = session_error_ids | set(user_id_for_session.values())
    email_map: dict[str, str] = {}
    if all_user_ids:
        try:
            ur = (
                supabase_admin.table("users")
                .select("id, email")
                .in_("id", list(all_user_ids))
                .execute()
            )
            for u in (ur.data or []):
                email_map[u["id"]] = u.get("email") or ""
        except Exception as exc:
            user_lookup_failed = True
            logger.warning("[admin/alerts] user email lookup failed: %s", exc)

    for s in session_errors:
        s["user_email"] = email_map.get(s.get("user_id") or "", "")
        s["user_lookup_failed"] = user_lookup_failed

    for r in grading_failures:
        uid = user_id_for_session.get(r.get("session_id") or "", "")
        r["user_email"] = email_map.get(uid, "")
        r["user_lookup_failed"] = user_lookup_failed

    # Exclude sessions that are already in session_errors to avoid duplication
    session_error_ids_set = {s["id"] for s in session_errors}
    grading_failures = [r for r in grading_failures if r.get("session_id") not in session_error_ids_set]

    return {
        "session_errors":   session_errors,
        "grading_failures": grading_failures,
    }


# ── GET /admin/sessions ────────────────────────────────────────────────────────

@router.get("/sessions", response_model=list[AdminSpeakingSessionRow])
async def admin_list_sessions(
    authorization: str | None = Header(default=None),
    user_id:    str | None = None,
    user_email: str | None = None,
    mode:       str | None = None,
    status:     str | None = None,
    error_code: str | None = None,
    has_error:  bool | None = None,
    date_from:  str | None = None,  # ISO date string, e.g. "2024-01-01"
    date_to:    str | None = None,
    limit:      int = 50,
    offset:     int = 0,
):
    """
    List all sessions across users (admin only).
    Supports filtering by user_id or exact user_email, mode, status,
    error_code, has_error, date range.
    Returns sessions enriched with user email.
    """
    await require_admin(authorization)
    gte_at, lt_at, lte_at = vn_day_bounds(date_from, date_to)
    return await asyncio.to_thread(
        _load_admin_sessions_sync,
        user_id=user_id,
        user_email=user_email,
        mode=mode,
        status=status,
        error_code=error_code,
        has_error=has_error,
        gte_at=gte_at,
        lt_at=lt_at,
        lte_at=lte_at,
        limit=limit,
        offset=offset,
    )


# ── GET /admin/sessions/{session_id} ──────────────────────────────────────────

@router.get("/sessions/{session_id}", response_model=AdminSpeakingSessionDetail)
async def admin_get_session(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Full session detail for admin: session row + questions + responses.
    Does NOT enforce user_id ownership — admin can see any session.
    """
    await require_admin(authorization)
    session, questions, responses = await asyncio.to_thread(
        _load_admin_session_detail_sync, session_id
    )
    await attach_playback_urls(supabase_admin, responses)

    return {
        **session,
        "session_id": session["id"],
        "questions":  questions,
        "responses":  responses,
    }


# ── GET /admin/alerts ──────────────────────────────────────────────────────────

@router.get("/alerts")
async def admin_get_alerts(
    authorization: str | None = Header(default=None),
    limit: int = 30,
):
    """
    Return recently failed sessions and responses for the admin alert panel.
    Groups into session-level errors (stt_failed, etc.) and response-level
    grading failures.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_load_admin_alerts_sync, limit)


# ═══════════════════════════════════════════════════════════════════════════════
# REGRADE FLOW
# ═══════════════════════════════════════════════════════════════════════════════

_REGRADE_AUDIO_BUCKET = "audio-responses"

# Mục 688 Phần A (D-810): keys preserved from prior feedback on admin regrade.
# Mục 753 (D-929 / D-918): `off_topic_verdict` is handled separately below
# (validated via `_parse_off_topic_verdict`, kept only when not re-transcribed,
# and capped via `routers.grading._apply_off_topic_penalty`).
_REGRADE_KEEP_SIGNAL_KEYS = (
    "length_warning",
    "audio_duration_seconds",
    "length_soft_threshold",
    "grammar_check",
    "pronunciation",
    "vocab_recommendations",
)
_REGRADE_KEEP_SIGNAL_KEYS_RETRANSCRIBED = (
    "length_warning",
    "audio_duration_seconds",
    "length_soft_threshold",
    "pronunciation",
)


def _parse_old_feedback(raw_fb: object) -> dict:
    if not raw_fb:
        return {}
    try:
        parsed = json.loads(raw_fb) if isinstance(raw_fb, str) else raw_fb
    except (json.JSONDecodeError, TypeError):
        return {}
    if not isinstance(parsed, dict) or parsed.get("_failed"):
        return {}
    return parsed


def _parse_off_topic_verdict(raw: object):
    """Convert stored ``off_topic_verdict`` dict to an object for ``_apply_off_topic_penalty``.

    Returns ``None`` unless ``raw`` is a dict whose ``is_on_topic`` is strictly a
    ``bool`` (missing or non-bool means no verdict: neither keep nor penalize).
    """
    if not isinstance(raw, dict):
        return None
    is_on_topic = raw.get("is_on_topic")
    if not isinstance(is_on_topic, bool):
        return None
    from types import SimpleNamespace
    return SimpleNamespace(is_on_topic=is_on_topic, reasoning=raw.get("reasoning"))


def _oldest_iso_timestamp(values: list[str]) -> str | None:
    parsed: list[tuple[datetime, str]] = []
    for raw in values:
        if not raw:
            continue
        try:
            dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            parsed.append((dt, str(raw)))
        except ValueError:
            continue
    if parsed:
        return min(parsed, key=lambda item: item[0])[1]
    return min(values) if values else None

# In-process per-session lock table (single-process deployment only; does NOT
# coordinate across multiple worker processes or replicas).
#
# G-1 — Known uncovered races (learner grading path is intentionally off-limits):
#   * `update_session_bands` in `routers/sessions.py` (runs after pronunciation
#     scoring) writes `sessions.overall_band` without taking this lock.
#   * Learner session completion (`complete_session`) writes session bands and
#     status without taking this lock.
# To narrow that gap without touching learner code, all three admin finalize
# paths re-read responses and recompute bands once inside this lock AFTER
# writing `sessions`, rewriting `sessions` if bands changed, BEFORE calling
# `sync_class_item_score`.
_SESSION_LOCK_GUARD = threading.Lock()
_SESSION_LOCKS: dict[str, tuple[threading.Lock, int]] = {}


@contextmanager
def _session_finalize_lock(session_id: str):
    """Acquire a per-session ``threading.Lock`` on a worker thread.

    Auto-prunes the lock table entry once the last holder/waiter exits so memory
    does not grow unboundedly with historical session IDs.
    """
    with _SESSION_LOCK_GUARD:
        entry = _SESSION_LOCKS.get(session_id)
        if entry is None:
            lock = threading.Lock()
            refs = 1
        else:
            lock, refs = entry[0], entry[1] + 1
        _SESSION_LOCKS[session_id] = (lock, refs)
    try:
        lock.acquire()
        try:
            yield
        finally:
            lock.release()
    finally:
        with _SESSION_LOCK_GUARD:
            cur = _SESSION_LOCKS.get(session_id)
            if cur is not None:
                cur_lock, cur_refs = cur
                if cur_refs <= 1:
                    _SESSION_LOCKS.pop(session_id, None)
                else:
                    _SESSION_LOCKS[session_id] = (cur_lock, cur_refs - 1)


def _write_session_with_regrade_meta_fallback(
    session_id: str,
    base_update: dict,
    *,
    admin_email: str,
    now: str,
    bump_regrade_count: bool = False,
) -> None:
    """Best-effort write of regrade metadata columns with fallback to ``base_update``
    when ``last_regraded_*`` (or ``regrade_count``) columns do not exist yet."""
    try:
        full_update = {
            **base_update,
            "last_regraded_at": now,
            "last_regraded_by": admin_email,
        }
        if bump_regrade_count:
            current_count = (
                (
                    supabase_admin.table("sessions")
                    .select("regrade_count")
                    .eq("id", session_id)
                    .limit(1)
                    .execute()
                    .data
                    or [{}]
                )[0].get("regrade_count")
                or 0
            )
            full_update["regrade_count"] = current_count + 1
    except Exception:
        full_update = base_update
    _update_session_if_unpurged(session_id, full_update, base_update)


def _regrade_round_band(v: float) -> float:
    rounded = math.floor(v * 2 + 0.5) / 2
    return max(1.0, min(9.0, rounded))


def _reattach_pronunciation_for_regrade(
    grading: dict,
    response_id: str,
    mode: str,
    *,
    prefetched_row: dict | None = None,
) -> None:
    """Audit 2026-07-02 (P1) — re-attach the audio-measured pronunciation band to
    a regraded response, in place. The grader no longer scores pronunciation
    (Azure does, during the original grade); a regrade only re-scores FC/LR/GRA,
    but the audio is unchanged so the persisted Azure score is still valid. Best-
    effort; test mode only (practice has no P criterion). No-op when the response
    was never assessed (old rows) → band_p stays absent → honest "chưa đánh giá"."""
    if mode == "practice":
        return
    try:
        from routers.grading import _pron_band_from_scores
        if prefetched_row is not None:
            r = prefetched_row
        else:
            row = (
                supabase_admin.table("responses")
                .select("pronunciation_score, pronunciation_fluency, feedback")
                .eq("id", response_id)
                .limit(1)
                .execute()
            )
            r = (row.data or [{}])[0]
        band_p = _pron_band_from_scores(r.get("pronunciation_score"), r.get("pronunciation_fluency"))
        if band_p is None:
            return
        grading["band_p"] = band_p
        grading["pronunciation_source"] = "azure"
        # Carry over the original Azure pronunciation feedback text if stored.
        old_fb = r.get("feedback")
        if old_fb:
            try:
                fb = json.loads(old_fb) if isinstance(old_fb, str) else old_fb
                if isinstance(fb, dict) and fb.get("p_feedback"):
                    grading["p_feedback"] = fb["p_feedback"]
            except (json.JSONDecodeError, TypeError):
                pass
    except Exception as ex:  # noqa: BLE001 — never block a regrade
        logger.warning("[regrade] pronunciation reattach failed (non-fatal): %s", ex)


def _regrade_apply_heuristic_caps(grading: dict, word_count: int, part: int) -> dict:
    """Mirror of grading.py _apply_heuristic_caps — keeps regrade calibration consistent."""
    grading = dict(grading)
    thresholds      = {1: (3, 5, 40), 2: (3, 5, 100), 3: (4, 5, 50)}
    very_short_lims = {1: 15, 2: 40, 3: 20}
    short_lims      = {1: 40, 2: 100, 3: 50}
    very_short_cap, short_cap, _ = thresholds.get(part, (3, 5, 40))
    vt = very_short_lims.get(part, 15)
    st = short_lims.get(part, 40)
    fc = grading.get("band_fc")
    if fc is not None:
        if word_count < vt and fc > very_short_cap:
            grading["band_fc"] = float(very_short_cap)
            for k in ("band_lr", "band_gra"):
                if grading.get(k) is not None and grading[k] > 5:
                    grading[k] = 5.0
        elif word_count < st and fc > short_cap:
            grading["band_fc"] = float(short_cap)
    crit = [float(grading[k]) for k in ("band_fc", "band_lr", "band_gra", "band_p") if grading.get(k) is not None]
    if crit:
        grading["overall_band"] = _regrade_round_band(sum(crit) / len(crit))
    return grading


def _regrade_compute_session_bands(session_id: str) -> dict:
    """
    Read all response feedback for a session, compute aggregate band scores.
    Returns dict with overall_band, band_fc/lr/gra/p (or None if missing data).

    Canonical P precedence: use final_band_p (pronunciation-adjusted) when set,
    fall back to feedback.band_p. After a regrade, final_band_p is cleared on the
    regraded response so the fresh AI grade is used directly.
    """
    r_res = (
        supabase_admin.table("responses")
        .select("question_id, overall_band, final_band_p, feedback")
        .eq("session_id", session_id)
        .execute()
    )
    responses = speaking_followup.filter_followup_responses(
        supabase_admin, r_res.data or []
    )
    fc_v, lr_v, gra_v, p_v, r_bands = [], [], [], [], []
    for r in responses:
        ob = r.get("overall_band")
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
        for lst, key in ((fc_v, "band_fc"), (lr_v, "band_lr"), (gra_v, "band_gra")):
            v = fb.get(key)
            if v is not None:
                try:
                    lst.append(float(v))
                except (TypeError, ValueError):
                    pass
        # P criterion: pronunciation-adjusted when available, else raw AI grade
        final_p = r.get("final_band_p")
        if final_p is not None:
            p_v.append(float(final_p))
        else:
            v = fb.get("band_p")
            if v is not None:
                try:
                    p_v.append(float(v))
                except (TypeError, ValueError):
                    pass
    band_fc  = _regrade_round_band(sum(fc_v)  / len(fc_v))  if fc_v  else None
    band_lr  = _regrade_round_band(sum(lr_v)  / len(lr_v))  if lr_v  else None
    band_gra = _regrade_round_band(sum(gra_v) / len(gra_v)) if gra_v else None
    band_p   = _regrade_round_band(sum(p_v)   / len(p_v))   if p_v   else None
    crit = [b for b in [band_fc, band_lr, band_gra, band_p] if b is not None]
    overall = (
        _regrade_round_band(sum(crit) / len(crit)) if crit
        else (_regrade_round_band(sum(r_bands) / len(r_bands)) if r_bands else None)
    )
    return {"overall_band": overall, "band_fc": band_fc, "band_lr": band_lr, "band_gra": band_gra, "band_p": band_p}


def _is_session_ever_completed(session: dict) -> bool:
    """Return True when a session has already been finished by the learner (Mục 1009)."""
    status = session.get("status")
    return status == "completed" or (
        status == "grading_failed" and bool(session.get("completed_at"))
    )


def _regrade_incomplete_response_ids(
    session_id: str,
    *,
    ignore_unanswered: bool = False,
) -> list[str]:
    """Return persisted (or missing, when ``ignore_unanswered=False``) responses blocking completion."""
    question_result = (
        supabase_admin.table("questions")
        .select("id, question_type")
        .eq("session_id", session_id)
        .execute()
    )
    response_result = (
        supabase_admin.table("responses")
        .select("id, question_id, grading_status, overall_band")
        .eq("session_id", session_id)
        .execute()
    )
    all_questions = question_result.data or []
    followup_ids = {
        row.get("id")
        for row in all_questions
        if row.get("id") and row.get("question_type") == speaking_followup.FOLLOWUP_QUESTION_TYPE
    }
    regular_questions = [
        row for row in all_questions
        if row.get("question_type") != speaking_followup.FOLLOWUP_QUESTION_TYPE
    ]
    responses = [
        row for row in (response_result.data or [])
        if row.get("question_id") not in followup_ids
    ]
    question_ids = {row.get("id") for row in regular_questions if row.get("id")}
    incomplete = [
        row.get("id") or "unknown"
        for row in responses
        if row.get("grading_status") == "failed" or row.get("overall_band") is None
    ]
    if not ignore_unanswered:
        answered_question_ids = {row.get("question_id") for row in responses if row.get("question_id")}
        incomplete.extend(
            f"question:{question_id}:missing_response"
            for question_id in (row.get("id") for row in regular_questions)
            if question_id and question_id not in answered_question_ids
        )
    incomplete.extend(
        f"response:{row.get('id') or 'unknown'}:unknown_question"
        for row in responses
        if not row.get("question_id") or row.get("question_id") not in question_ids
    )
    return list(dict.fromkeys(incomplete))


def _load_regrade_prior_row_sync(response_id: str) -> dict:
    try:
        prev_res = (
            supabase_admin.table("responses")
            .select("feedback, recorded_at, persisted_at, pronunciation_score, pronunciation_fluency")
            .eq("id", response_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[regrade] prior response read failed response=%s: %s",
            response_id, type(exc).__name__,
        )
        raise HTTPException(
            503,
            f"Response {response_id}: chưa đọc được dữ liệu bài cũ. Vui lòng thử lại.",
        ) from None
    return (prev_res.data or [{}])[0] if prev_res.data else {}


def _persist_regraded_response_sync(
    grading: dict,
    response_id: str,
    mode: str,
    word_count: int,
    part: int,
    resp: dict,
    admin_email: str,
    transcript: str,
    re_transcribed: bool,
    session_id: str | None = None,
    *,
    prev_row: dict | None = None,
    user_id: str | None = None,
) -> dict:
    # Audit 2026-07-02 (P1) — re-attach previously audio-measured P band.
    _reattach_pronunciation_for_regrade(grading, response_id, mode, prefetched_row=prev_row)
    grading = _regrade_apply_heuristic_caps(grading, word_count, part)  # recomputes overall incl. P
    # Mục 753 (D-929 / D-918): apply the live off-topic cap AFTER pronunciation
    # merge and heuristic caps, BEFORE persisting or recomputing session bands.
    if not re_transcribed:
        prior_verdict = _parse_off_topic_verdict(grading.get("off_topic_verdict"))
        if prior_verdict is not None:
            from routers.grading import _apply_off_topic_penalty
            _apply_off_topic_penalty(grading, prior_verdict, is_practice=(mode == "practice"))

    now = datetime.now(timezone.utc).isoformat()
    old_count = resp.get("regrade_count") or 0

    # Recheck session content retention right before overwriting response feedback
    # or inserting replacement grammar recommendations.
    if session_id:
        _assert_session_unpurged_in_db(session_id)

    # Mục 688 Phần A (D-810): practice mode only — remember old rec ids, insert
    # new rows anchored to the original timestamp, write responses, then delete
    # the remembered old ids. On responses write failure, roll back the new rows.
    old_rec_ids: list[str] = []
    inserted_rec_ids: list[str] = []
    can_replace_old_recs = False
    if mode == "practice" and session_id and user_id:
        from routers.grading import _insert_grammar_recommendations, _premint_grammar_rec_ids

        old_rec_rows: list[dict] = []
        try:
            old_rec_rows = (
                supabase_admin.table("grammar_recommendations")
                .select("id, created_at")
                .eq("response_id", response_id)
                .execute()
            ).data or []
            old_rec_ids = [str(r["id"]) for r in old_rec_rows if r.get("id")]
            can_replace_old_recs = True
        except Exception as exc:
            logger.warning(
                "[regrade] grammar_recommendations read failed response=%s: %s",
                response_id, type(exc).__name__,
            )

        new_recs = grading.get("grammar_recommendations") or []
        # Without the old ids the old rows cannot be removed, so adding new ones
        # would leave two sets for one response. Keep the old set, as when the
        # insert itself fails.
        if new_recs and can_replace_old_recs:
            _premint_grammar_rec_ids(grading)
            prior = prev_row or {}
            rec_created_at = (
                _oldest_iso_timestamp([str(r["created_at"]) for r in old_rec_rows if r.get("created_at")])
                or prior.get("recorded_at")
                or prior.get("persisted_at")
            )
            try:
                _insert_grammar_recommendations(
                    new_recs,
                    user_id=user_id,
                    session_id=session_id,
                    response_id=response_id,
                    created_at=rec_created_at,
                )
                inserted_rec_ids = [str(r["rec_id"]) for r in new_recs if r.get("rec_id")]
            except Exception as exc:
                logger.warning(
                    "[regrade] grammar_recommendations insert failed response=%s: %s",
                    response_id, type(exc).__name__,
                )
                can_replace_old_recs = False

    # Persist the preserved P as the canonical final_band_p so the session
    # aggregator (final_band_p precedence) keeps pronunciation. None (test mode
    # with no stored Azure score, or practice mode) → cleared, honest "chưa đánh giá".
    _preserved_p = grading.get("band_p") if mode != "practice" else None
    update: dict = {
        "feedback":           json.dumps(grading, ensure_ascii=False),
        "overall_band":       grading["overall_band"],
        "grading_status":     "completed",
        "final_band_p":       _preserved_p,
        "final_overall_band": grading["overall_band"] if _preserved_p is not None else None,
    }
    if re_transcribed:
        update["transcript"] = transcript

    # Best-effort: save regrade metadata (columns may not exist on old deployments)
    try:
        try:
            full_update = {
                **update,
                "last_regraded_at": now,
                "last_regraded_by": admin_email,
                "regrade_count":    old_count + 1,
            }
            supabase_admin.table("responses").update(full_update).eq("id", response_id).execute()
        except Exception:
            supabase_admin.table("responses").update(update).eq("id", response_id).execute()
    except Exception:
        if inserted_rec_ids:
            try:
                (
                    supabase_admin.table("grammar_recommendations")
                    .delete()
                    .in_("id", inserted_rec_ids)
                    .execute()
                )
            except Exception as del_exc:
                logger.warning(
                    "[regrade] could not roll back new grammar_recommendations response=%s: %s",
                    response_id, type(del_exc).__name__,
                )
        raise

    if mode == "practice" and can_replace_old_recs and old_rec_ids:
        try:
            (
                supabase_admin.table("grammar_recommendations")
                .delete()
                .in_("id", old_rec_ids)
                .execute()
            )
        except Exception as exc:
            logger.warning(
                "[regrade] old grammar_recommendations cleanup failed response=%s: %s",
                response_id, type(exc).__name__,
            )

    return {"overall_band": grading["overall_band"], "re_transcribed": re_transcribed}


def _load_regrade_response_context_sync(response_id: str) -> tuple[dict, dict, str]:
    # Load response
    r_res = (
        supabase_admin.table("responses")
        .select("id, session_id, question_id, transcript, audio_storage_path, audio_url, grading_status, regrade_count")
        .eq("id", response_id)
        .limit(1)
        .execute()
    )
    if not r_res.data:
        raise HTTPException(404, "Response không tồn tại")
    resp = r_res.data[0]

    # Load session
    s_res = (
        supabase_admin.table("sessions")
        .select("id, part, mode, user_id, status, full_test_attempt_id, renderer_affinity, completed_at, class_assignment_item_id, started_at, resume_expires_at, content_purged_at")
        .eq("id", resp["session_id"])
        .limit(1)
        .execute()
    )
    if not s_res.data:
        raise HTTPException(404, "Session không tồn tại")
    session = s_res.data[0]

    # Load question
    q_res = (
        supabase_admin.table("questions")
        .select("question_text")
        .eq("id", resp["question_id"])
        .limit(1)
        .execute()
    )
    if not q_res.data:
        raise HTTPException(404, "Câu hỏi không tồn tại")
    question_text = q_res.data[0]["question_text"]
    return resp, session, question_text


def _finalize_regrade_response_sync(session_id: str, admin_email: str, session: dict | None = None) -> tuple[dict, list[str], bool]:
    # G-2: single worker-thread function under per-session lock covering read ->
    # incomplete check -> band compute -> session write -> G-1 re-read -> class sync.
    # Mục 1009: preserve status="completed" and old bands for ever-completed sessions.
    session = session or {"id": session_id}
    with _session_finalize_lock(session_id):
        bands = _regrade_compute_session_bands(session_id)
        session_updated = False
        ever_completed_init = _is_session_ever_completed(session)
        incomplete_ids = _regrade_incomplete_response_ids(
            session_id, ignore_unanswered=ever_completed_init
        )
        all_band_vals = [bands.get("overall_band")] + [
            bands.get(k) for k in ("band_fc", "band_lr", "band_gra", "band_p")
        ]
        if not all(v is None for v in all_band_vals) or ever_completed_init:
            now = datetime.now(timezone.utc).isoformat()
            wrote, _ever_c, incomplete_ids, repaired_completed_at, effective_session = _commit_repaired_session_sync(
                session_id,
                session,
                bands,
                failed_step="admin_regrade_response",
                now=now,
                extra_meta={"last_regraded_at": now, "last_regraded_by": admin_email},
                error_message_builder=lambda n: f"Admin regrade còn {n} response lỗi hoặc thiếu band.",
            )
            if not wrote:
                return bands, incomplete_ids, False

            # G-1: re-read responses once inside the lock; if a concurrent learner
            # write shifted bands, rewrite sessions before syncing class ledger score.
            reread_bands = _regrade_compute_session_bands(session_id)
            if reread_bands != bands:
                bands = reread_bands
                reread_ever_completed = _is_session_ever_completed(effective_session)
                reread_vals = [bands.get("overall_band")] + [
                    bands.get(k) for k in ("band_fc", "band_lr", "band_gra", "band_p")
                ]
                if not all(v is None for v in reread_vals) or reread_ever_completed:
                    reread_now = datetime.now(timezone.utc).isoformat()
                    wrote, _ever_c, incomplete_ids, repaired_completed_at, effective_session = _commit_repaired_session_sync(
                        session_id,
                        effective_session,
                        bands,
                        failed_step="admin_regrade_response",
                        now=reread_now,
                        extra_meta={"last_regraded_at": reread_now, "last_regraded_by": admin_email},
                        error_message_builder=lambda n: f"Admin regrade còn {n} response lỗi hoặc thiếu band.",
                    )
                    if not wrote:
                        return bands, incomplete_ids, False
                else:
                    incomplete_ids = _regrade_incomplete_response_ids(
                        session_id, ignore_unanswered=reread_ever_completed
                    )
                    return bands, incomplete_ids, False

            session_updated = not incomplete_ids
            logger.info("[admin/regrade-response] session bands updated session=%s overall_band=%s", session_id, bands["overall_band"])
            # Only a canonical-complete result may replace the class ledger score.
            if session_updated:
                _record_repaired_class_handin(effective_session, bands.get("overall_band"), repaired_completed_at)
                sync_class_item_score(supabase_admin, session_id)
        return bands, incomplete_ids, session_updated


def _load_regrade_session_context_sync(session_id: str) -> tuple[dict, dict, list[dict]]:
    # Load session
    s_res = (
        supabase_admin.table("sessions")
        .select("id, part, mode, user_id, status, full_test_attempt_id, renderer_affinity, completed_at, class_assignment_item_id, started_at, resume_expires_at, content_purged_at")
        .eq("id", session_id)
        .limit(1)
        .execute()
    )
    if not s_res.data:
        raise HTTPException(404, "Session không tồn tại")
    session = s_res.data[0]

    # Load questions
    q_res = (
        supabase_admin.table("questions")
        .select("id, question_text")
        .eq("session_id", session_id)
        .execute()
    )
    question_map = {q["id"]: q["question_text"] for q in (q_res.data or [])}

    # Load all responses for this session
    r_res = (
        supabase_admin.table("responses")
        .select("id, session_id, question_id, transcript, audio_storage_path, audio_url, grading_status, overall_band, regrade_count")
        .eq("session_id", session_id)
        .execute()
    )
    return session, question_map, (r_res.data or [])


def _finalize_regrade_session_sync(
    session_id: str,
    admin_email: str,
    regraded: int,
    failed_ids: list[str],
    session: dict | None = None,
) -> tuple[list[str], bool, dict]:
    # G-2: single worker-thread function under per-session lock covering
    # incomplete check -> band compute -> session write -> G-1 re-read -> class sync.
    # Mục 1009: preserve status="completed" and old bands for ever-completed sessions.
    session = session or {"id": session_id}
    with _session_finalize_lock(session_id):
        remaining_ids = _regrade_incomplete_response_ids(
            session_id, ignore_unanswered=_is_session_ever_completed(session)
        )
        merged_failed_ids = list(dict.fromkeys([*failed_ids, *remaining_ids]))
        partial_failure = len(merged_failed_ids) > 0

        bands = _regrade_compute_session_bands(session_id)
        now = datetime.now(timezone.utc).isoformat()
        try:
            current_regrade_count = ((supabase_admin.table("sessions").select("regrade_count").eq("id", session_id).limit(1).execute().data or [{}])[0].get("regrade_count") or 0) + 1
            extra_meta: dict = {
                "last_regraded_at": now,
                "last_regraded_by": admin_email,
                "regrade_count": current_regrade_count,
            }
        except Exception:
            extra_meta = {}

        wrote, ever_completed, incomplete_after, repaired_completed_at, effective_session = _commit_repaired_session_sync(
            session_id,
            session,
            bands,
            failed_step="admin_regrade_session",
            now=now,
            extra_meta=extra_meta,
            extra_failed_count=len(failed_ids),
            error_message_builder=lambda n: (
                f"Admin regrade chỉ hoàn tất một phần: {regraded} response thành công, "
                f"{n} response lỗi."
            ),
        )

        # G-1: re-read responses once inside the lock; rewrite if bands changed
        # due to a concurrent learner write before syncing class ledger score.
        if wrote:
            reread_bands = _regrade_compute_session_bands(session_id)
            if reread_bands != bands:
                bands = reread_bands
                reread_now = datetime.now(timezone.utc).isoformat()
                wrote, ever_completed, incomplete_after, repaired_completed_at, effective_session = _commit_repaired_session_sync(
                    session_id,
                    effective_session,
                    bands,
                    failed_step="admin_regrade_session",
                    now=reread_now,
                    extra_meta={"last_regraded_at": reread_now, "last_regraded_by": admin_email},
                    extra_failed_count=len(failed_ids),
                    error_message_builder=lambda n: (
                        f"Admin regrade chỉ hoàn tất một phần: {regraded} response thành công, "
                        f"{n} response lỗi."
                    ),
                )

        if ever_completed:
            # An unanswered question never blocks a session the learner finished.
            merged_failed_ids = [item for item in merged_failed_ids if not item.endswith(":missing_response")]
            partial_failure = len(merged_failed_ids) > 0
        else:
            merged_failed_ids = list(dict.fromkeys([*failed_ids, *incomplete_after]))
            partial_failure = len(merged_failed_ids) > 0

        # Only a canonical-complete result may replace the class ledger score.
        # A finished session whose rows all still hold a band is complete even when one
        # regrade call failed: the band just written comes from those rows.
        if wrote and not incomplete_after and (ever_completed or not partial_failure):
            _record_repaired_class_handin(effective_session, bands.get("overall_band"), repaired_completed_at)
            sync_class_item_score(supabase_admin, session_id)

        return merged_failed_ids, (partial_failure or bool(incomplete_after)), bands


def _load_rebuild_sessions_sync(all_ids: list[str]) -> list[dict]:
    s_res = (
        supabase_admin.table("sessions")
        .select("id, user_id, mode, part, status, full_test_attempt_id, renderer_affinity, completed_at, class_assignment_item_id, started_at, resume_expires_at, content_purged_at")
        .in_("id", all_ids)
        .execute()
    )
    return s_res.data or []


def _rebuild_single_session_sync(
    sid: str,
    admin_email: str,
    now: str,
    session_row: dict | None = None,
    precomputed_bands: dict | None = None,
) -> dict:
    # G-2: lock strictly one session at a time (never hold 3 locks simultaneously).
    # Mục 1009: preserve status="completed" and old bands for ever-completed sessions.
    session_row = session_row or {"id": sid}
    with _session_finalize_lock(sid):
        bands = precomputed_bands if precomputed_bands is not None else _regrade_compute_session_bands(sid)
        ever_completed_init = _is_session_ever_completed(session_row)
        if bands["overall_band"] is None and not ever_completed_init:
            return {"session_id": sid, "ok": False, "error": "Không có đủ dữ liệu response để tính band"}

        wrote, _ever_c, incomplete_ids, repaired_completed_at, effective_session = _commit_repaired_session_sync(
            sid,
            session_row,
            bands,
            failed_step="admin_rebuild_summary",
            now=now,
            extra_meta={"last_regraded_at": now, "last_regraded_by": admin_email},
            error_message_builder=lambda n: f"Tổng hợp còn {n} response lỗi hoặc thiếu band.",
        )
        if incomplete_ids:
            return {
                "session_id": sid,
                "ok": False,
                "error": f"Còn {len(incomplete_ids)} response lỗi hoặc thiếu band",
                **bands,
            }

        # G-1: re-read responses once inside the lock; rewrite if a concurrent
        # learner write changed bands before syncing class ledger score.
        if wrote:
            reread_bands = _regrade_compute_session_bands(sid)
            if reread_bands != bands:
                bands = reread_bands
                reread_ever = _is_session_ever_completed(effective_session)
                if bands["overall_band"] is None and not reread_ever:
                    return {"session_id": sid, "ok": False, "error": "Không có đủ dữ liệu response để tính band"}
                reread_now = datetime.now(timezone.utc).isoformat()
                wrote, _ever_c, incomplete_ids, repaired_completed_at, effective_session = _commit_repaired_session_sync(
                    sid,
                    effective_session,
                    bands,
                    failed_step="admin_rebuild_summary",
                    now=reread_now,
                    extra_meta={"last_regraded_at": reread_now, "last_regraded_by": admin_email},
                    error_message_builder=lambda n: f"Tổng hợp còn {n} response lỗi hoặc thiếu band.",
                )
                if incomplete_ids:
                    return {
                        "session_id": sid,
                        "ok": False,
                        "error": f"Còn {len(incomplete_ids)} response lỗi hoặc thiếu band",
                        **bands,
                    }

        # Rebuild is another canonical score write-path. Keep a linked class
        # assignment in step just like response/session regrade does.
        if wrote:
            _record_repaired_class_handin(effective_session, bands.get("overall_band"), repaired_completed_at)
            sync_class_item_score(supabase_admin, sid)
        return {"session_id": sid, "ok": True, **bands}


def _rebuild_all_sessions_sync(
    all_ids: list[str],
    admin_email: str,
    now: str,
    rows_by_id: dict[str, dict] | None = None,
    *,
    is_full_test_3part: bool = False,
) -> list[dict]:
    lookup = dict(rows_by_id or {})
    precomputed_bands: dict[str, dict] = {}
    # Mục 1300: for a 3-part canonical Full Test rebuild, run step 1 for every
    # eligible expired in_progress part BEFORE finalizing any part, so all 3
    # parts are ready statuses when _resolve_repair_completed_at runs.
    if is_full_test_3part:
        for sid in all_ids:
            session_row = lookup.get(sid) or {"id": sid}
            if (
                session_row.get("status") != "in_progress"
                or _is_session_ever_completed(session_row)
                or is_resume_active(session_row)
            ):
                continue
            with _session_finalize_lock(sid):
                bands = _regrade_compute_session_bands(sid)
                precomputed_bands[sid] = bands
                if (
                    bands["overall_band"] is not None
                    and not _regrade_incomplete_response_ids(sid, ignore_unanswered=False)
                ):
                    _did_step1, step1_row = _transition_abandoned_to_grading_failed(
                        sid,
                        session_row,
                        failed_step="admin_rebuild_summary",
                        now=now,
                    )
                    lookup[sid] = {**session_row, **step1_row}
    # A part that is still in_progress here has an unanswered question. Write it
    # first: _resolve_repair_completed_at gives the other parts no completed_at
    # until every part has left in_progress.
    write_order = sorted(all_ids, key=lambda sid: (lookup.get(sid) or {}).get("status") != "in_progress")
    results = {
        sid: _rebuild_single_session_sync(
            sid, admin_email, now, lookup.get(sid), precomputed_bands=precomputed_bands.get(sid)
        )
        for sid in write_order
    }
    return [results[sid] for sid in all_ids]


async def _run_regrade_response(
    resp: dict,
    session: dict,
    question_text: str,
    admin_email: str,
) -> dict:
    """
    Core regrade logic for one response dict already loaded from DB.
    Returns {overall_band, re_transcribed, error}.
    Raises HTTPException on non-recoverable errors.
    """
    part     = session["part"]
    mode     = session.get("mode", "practice") or "practice"
    user_id  = session["user_id"]
    response_id = resp["id"]

    # Mục 688 (D-810): read the prior row ONCE before any AI call. Fail closed
    # with 503 so we never spend AI budget and overwrite signals we could not read.
    prev_row = await asyncio.to_thread(_load_regrade_prior_row_sync, response_id)
    old_fb = _parse_old_feedback(prev_row.get("feedback"))

    transcript = (resp.get("transcript") or "").strip()
    word_count = len(transcript.split()) if transcript else 0
    re_transcribed = False

    if word_count < 3:
        # Try re-transcribing from stored audio
        audio_path = recording_path(resp)
        if not audio_path:
            raise HTTPException(422, f"Response {response_id}: không có transcript và không có audio path")
        try:
            audio_bytes = await asyncio.to_thread(
                supabase_admin.storage.from_(_REGRADE_AUDIO_BUCKET).download,
                audio_path,
            )
        except Exception as e:
            logger.error("[admin] regrade audio download failed response=%s: %s",
                         response_id, e, exc_info=True)
            raise HTTPException(502, f"Response {response_id}: không thể tải audio. Vui lòng thử lại.") from None

        ext = ("." + audio_path.rsplit(".", 1)[-1]) if "." in audio_path else ".webm"
        try:
            stt = await transcribe_from_bytes(audio_bytes, filename=f"audio{ext}")
        except ModelRetiredError as e:
            logger.error("[admin] regrade STT model retired response=%s: %s", response_id, e)
            raise HTTPException(502, f"Response {response_id}: dịch vụ nhận dạng giọng nói tạm ngừng.") from None
        except HTTPException:
            # e.g. the AI kill switch's 503 with its own error_code.
            raise
        except Exception as e:
            logger.error("[admin] regrade STT failed response=%s: %s", response_id, e)
            failed_attempts = getattr(e, "stt_attempts", None)
            if failed_attempts:
                from services.whisper import record_stt_usage_attempts
                record_stt_usage_attempts(
                    ai_usage_logger,
                    attempts=failed_attempts,
                    user_id=user_id,
                    session_id=resp["session_id"],
                    operation="admin_retranscribe_response",
                    resource_type="response",
                    resource_id=response_id,
                )
            raise HTTPException(502, f"Response {response_id}: dịch vụ nhận dạng giọng nói tạm ngừng. Vui lòng thử lại.") from None
        transcript = stt.get("transcript", "").strip()
        transcript_model = stt.get("transcript_model") or ""
        if not transcript_model:
            logger.error("[stt] missing transcript_model in admin regrade response=%s", response_id)
        from services.whisper import record_stt_usage_attempts
        record_stt_usage_attempts(
            ai_usage_logger,
            attempts=stt.get("attempts") or [],
            user_id=user_id,
            session_id=resp["session_id"],
            operation="admin_retranscribe_response",
            resource_type="response",
            resource_id=response_id,
            fallback_model=transcript_model,
            fallback_audio_seconds=stt.get("duration_seconds", 0.0),
        )
        if not transcript:
            raise HTTPException(422, f"Response {response_id}: Whisper không nhận dạng được giọng nói")
        word_count = len(transcript.split())
        re_transcribed = True

    reliability = {"reliability_label": "high", "reliability_score": 0.9}
    # S3 — the same audit trail as live grading (routers/grading.py): every
    # provider attempt, success or failure, lands in grading_events with its
    # latency. Best-effort; log_fallback_events never raises.
    fallback_events: list = []
    started = time.monotonic()
    outcome = "error"
    try:
        grading = await _claude_grade(
            question=question_text,
            transcript=transcript,
            part=part,
            mode=mode,
            user_id=user_id,
            session_id=resp["session_id"],
            reliability=reliability,
            word_count=word_count,
            fallback_events=fallback_events,
        )
        outcome = "success"
    finally:
        await asyncio.to_thread(
            log_fallback_events,
            session_id=resp["session_id"],
            question_id=resp.get("question_id"),
            response_id=response_id,
            events=fallback_events,
        )
        logger.info(
            "[admin/regrade-response] graded response=%s outcome=%s latency_ms=%d attempts=%d",
            response_id, outcome, int((time.monotonic() - started) * 1000), len(fallback_events),
        )
    # Strip internal evidence payload just like live grading (grading.py:1213).
    grading.pop("vocabulary_evidence", None)

    # Carry over prior signals that the regrade path does not recompute; never
    # keep model_used, prompt_version, or off_topic_penalty_applied. Fresh
    # grading keys always win. For unchanged transcripts, keep a valid prior
    # `off_topic_verdict` so `_persist_regrade_response_sync` can re-apply
    # `routers.grading._apply_off_topic_penalty` after pronunciation merge.
    keep_keys = (
        _REGRADE_KEEP_SIGNAL_KEYS_RETRANSCRIBED
        if re_transcribed
        else _REGRADE_KEEP_SIGNAL_KEYS
    )
    for key in keep_keys:
        if key in old_fb and key not in grading:
            grading[key] = old_fb[key]
    grading.pop("off_topic_penalty_applied", None)
    if re_transcribed:
        grading.pop("off_topic_verdict", None)
    elif "off_topic_verdict" not in grading:
        raw_verdict = old_fb.get("off_topic_verdict")
        if _parse_off_topic_verdict(raw_verdict) is not None:
            grading["off_topic_verdict"] = raw_verdict

    return await asyncio.to_thread(
        _persist_regraded_response_sync,
        grading,
        response_id,
        mode,
        word_count,
        part,
        resp,
        admin_email,
        transcript,
        re_transcribed,
        session["id"],
        prev_row=prev_row,
        user_id=user_id,
    )


_REPAIR_FULL_TEST_READY_STATUSES = frozenset({
    "submitted",
    "completed",
    "analysis_failed",
    "grading_failed",
})
_REPAIR_MAX_PERSIST_DELAY = timedelta(hours=25)


_FULL_TEST_ACTIVE_DETAIL = (
    "Học viên đang làm bài Full Test này. Hãy chấm lại sau khi học viên nộp bài."
)
_FULL_TEST_STATUS_LOOKUP_DETAIL = (
    "Chưa kiểm tra được trạng thái các Part của bài Full Test. Vui lòng thử lại."
)


_CONTENT_PURGED_DETAIL = (
    "Nội dung bài này đã hết hạn lưu nên không chấm lại được. Điểm cũ được giữ nguyên."
)
_CLASS_RETAKE_ACTIVE_DETAIL = (
    "Học viên đang làm lại bài này. Hãy cứu buổi cũ sau khi học viên nộp hoặc buổi mới hết hạn."
)
_CLASS_RETAKE_LOOKUP_DETAIL = (
    "Chưa kiểm tra được buổi làm lại của học viên. Vui lòng thử lại."
)
_ABANDONED_RESCUE_MESSAGE = (
    "Đang cứu bài bỏ dở, hãy bấm lại nếu thấy dòng này"
)


def _assert_content_available(session: dict) -> None:
    """Block admin repair once a session's content has been purged by retention."""
    if session.get("content_purged_at"):
        raise HTTPException(409, _CONTENT_PURGED_DETAIL)


def _assert_session_unpurged_in_db(session_id: str) -> None:
    """Re-read ``sessions.content_purged_at`` right before mutating responses."""
    res = (
        supabase_admin.table("sessions")
        .select("content_purged_at")
        .eq("id", session_id)
        .limit(1)
        .execute()
    )
    rows = res.data or []
    if isinstance(rows, list) and rows and isinstance(rows[0], dict) and rows[0].get("content_purged_at"):
        raise HTTPException(409, _CONTENT_PURGED_DETAIL)


_STATUS_CHANGED_CONFLICT_DETAIL = (
    "Trạng thái phiên vừa thay đổi trong lúc chấm lại. Vui lòng thử lại."
)
_BAND_KEYS = ("overall_band", "band_fc", "band_lr", "band_gra", "band_p")


def _reread_session_for_write(session_id: str) -> dict:
    res = (
        supabase_admin.table("sessions")
        .select("id, status, completed_at, overall_band, resume_expires_at, content_purged_at")
        .eq("id", session_id)
        .limit(1)
        .execute()
    )
    rows = res.data or []
    if not rows or not isinstance(rows[0], dict):
        return {}
    return rows[0]


def _assert_class_retake_not_active(session: dict) -> None:
    """Block rescuing an abandoned class session while an active retake has answers (Mục 1300).

    ``grading_failed`` without ``completed_at`` is also abandoned: only an admin
    repair leaves that state (step 2 failed, or a question is missing).
    """
    item_id = session.get("class_assignment_item_id")
    if (
        not item_id
        or session.get("status") not in ("in_progress", "grading_failed")
        or _is_session_ever_completed(session)
        or is_resume_active(session)
    ):
        return
    session_id = session.get("id")
    user_id = session.get("user_id")
    try:
        sib_query = (
            supabase_admin.table("sessions")
            .select("id, status, resume_expires_at")
            .eq("class_assignment_item_id", item_id)
        )
        if user_id:
            sib_query = sib_query.eq("user_id", user_id)
        sib_rows = sib_query.execute().data or []
        active_other_ids = [
            row["id"]
            for row in sib_rows
            if row.get("id") and row.get("id") != session_id and is_resume_active(row)
        ]
        if not active_other_ids:
            return
        resp_rows = (
            supabase_admin.table("responses")
            .select("session_id")
            .in_("session_id", active_other_ids)
            .limit(1)
            .execute()
            .data
        ) or []
    except Exception as exc:
        logger.warning(
            "[admin/repair] class retake check failed item=%s session=%s: %s",
            item_id, session_id, exc,
        )
        raise HTTPException(503, _CLASS_RETAKE_LOOKUP_DETAIL) from exc

    if resp_rows:
        raise HTTPException(409, _CLASS_RETAKE_ACTIVE_DETAIL)


def _transition_abandoned_to_grading_failed(
    session_id: str,
    effective: dict,
    *,
    failed_step: str,
    now: str,
) -> tuple[bool, dict]:
    """Step 1 of two-step rescue for expired ``in_progress`` sessions (Mục 1300).

    Marks ``grading_failed`` WITHOUT touching ``completed_at`` so
    ``fn_guard_active_player_terminal_mutation`` allows step 2 to finalize.
    Requires ``status = in_progress``, ``resume_expires_at <= now``, and
    ``content_purged_at IS NULL``. Returns ``(True, updated_row)`` when this
    call transitioned the row, or ``(False, reread_row)`` when status moved
    concurrently to another non-``in_progress`` state (caller re-evaluates
    under 1009 rules). Raises 409 if still ``in_progress`` or purged.
    """
    _assert_class_retake_not_active(effective)
    now_check = datetime.now(timezone.utc).isoformat()
    payload = {
        "status": "grading_failed",
        "error_code": "grading_failed",
        "error_message": _ABANDONED_RESCUE_MESSAGE,
        "failed_step": failed_step,
        "last_error_at": now,
    }
    res = (
        supabase_admin.table("sessions")
        .update(payload)
        .eq("id", session_id)
        .eq("status", "in_progress")
        .lte("resume_expires_at", now_check)
        .is_("content_purged_at", "null")
        .execute()
    )
    if res and res.data:
        return True, {**effective, "status": "grading_failed"}
    reread = _reread_session_for_write(session_id)
    if reread and reread.get("content_purged_at"):
        raise HTTPException(409, _CONTENT_PURGED_DETAIL)
    if not reread or reread.get("status") == "in_progress":
        raise HTTPException(409, _STATUS_CHANGED_CONFLICT_DETAIL)
    return False, reread


def _update_session_if_unpurged(
    session_id: str,
    full_update: dict,
    fallback_update: dict | None = None,
    *,
    expected_status: str | None = None,
    retry_on_status_change: bool = False,
) -> bool:
    """Update a session only while ``content_purged_at IS NULL`` (and ``status == expected_status``).

    Raises HTTP 409 strictly outside the fallback ``try/except`` so a purge
    racing with grading is never swallowed or overwritten by the short retry.
    Returns True when a row was updated, or False when ``retry_on_status_change``
    is True and the row missed solely because ``status`` changed concurrently.
    """
    def _build_query(payload: dict):
        q = (
            supabase_admin.table("sessions")
            .update(payload)
            .eq("id", session_id)
            .is_("content_purged_at", "null")
        )
        if expected_status is not None:
            q = q.eq("status", expected_status)
        return q

    try:
        res = _build_query(full_update).execute()
    except Exception:
        if fallback_update is None:
            raise
        res = _build_query(fallback_update).execute()
    if res and res.data:
        return True
    if expected_status is not None:
        fresh = _reread_session_for_write(session_id)
        if fresh and not fresh.get("content_purged_at"):
            if retry_on_status_change:
                return False
            raise HTTPException(409, _STATUS_CHANGED_CONFLICT_DETAIL)
    raise HTTPException(409, _CONTENT_PURGED_DETAIL)


def _strip_empty_bands_if_completed(update: dict, bands: dict, *, ever_completed: bool) -> dict:
    if ever_completed and all(bands.get(k) is None for k in _BAND_KEYS):
        return {k: v for k, v in update.items() if k not in _BAND_KEYS}
    return update


def _commit_repaired_session_sync(
    session_id: str,
    base_session: dict,
    bands: dict,
    *,
    failed_step: str,
    now: str,
    extra_meta: dict | None = None,
    extra_failed_count: int = 0,
    error_message_builder=None,
) -> tuple[bool, bool, list[str], str | None, dict]:
    """Re-read once right before write, apply 1009 rules, conditional write with 1 retry.

    Returns ``(wrote, ever_completed, incomplete_ids, effective_completed_at, effective_session)``.
    """
    for attempt in range(2):
        fresh = _reread_session_for_write(session_id)
        if fresh:
            _assert_content_available(fresh)
        effective = {**base_session, **fresh}
        ever_completed = _is_session_ever_completed(effective)
        incomplete_ids = _regrade_incomplete_response_ids(
            session_id, ignore_unanswered=ever_completed
        )
        effective_failed_count = len(incomplete_ids) or extra_failed_count
        has_incomplete = bool(incomplete_ids) or (extra_failed_count > 0 and not ever_completed)
        # Preserve submitted-response failure marker on ever-completed sessions too.
        if ever_completed and incomplete_ids:
            has_incomplete = True

        # Active non-test_full session not yet completed keeps in_progress (743 Bản 1.3).
        if not ever_completed and has_incomplete and effective.get("mode") != "test_full" and is_resume_active(effective):
            return False, False, incomplete_ids, effective.get("completed_at"), effective

        repaired_completed_at: str | None = effective.get("completed_at")
        if not has_incomplete:
            # Mục 1300: expired in_progress sessions cannot jump directly to
            # completed (fn_guard_active_player_terminal_mutation). Step 1 marks
            # grading_failed without completed_at, then updates expected_status.
            if (
                not ever_completed
                and effective.get("status") == "in_progress"
                and not is_resume_active(effective)
            ):
                did_step1, step1_row = _transition_abandoned_to_grading_failed(
                    session_id,
                    effective,
                    failed_step=failed_step,
                    now=now,
                )
                if not did_step1:
                    # Concurrent transition to another non-in_progress status:
                    # re-evaluate once under 1009 rules with the fresh state.
                    if attempt == 0:
                        continue
                    raise HTTPException(409, _STATUS_CHANGED_CONFLICT_DETAIL)
                fresh = {**fresh, "status": "grading_failed"}
                effective = {**effective, "status": "grading_failed"}
            else:
                # Step 1 ran earlier; a retake may have started since then.
                _assert_class_retake_not_active(effective)
            if not repaired_completed_at:
                repaired_completed_at = _resolve_repair_completed_at(effective)
            sess_update: dict = {
                **bands,
                "status": "completed",
                "error_code": None,
                "error_message": None,
                "failed_step": None,
                "last_error_at": None,
            }
            if not effective.get("completed_at") and repaired_completed_at:
                sess_update["completed_at"] = repaired_completed_at
        else:
            target_status = "completed" if ever_completed else "grading_failed"
            msg = (
                error_message_builder(effective_failed_count)
                if error_message_builder is not None
                else f"Còn {effective_failed_count} response lỗi hoặc thiếu band."
            )
            sess_update = {
                **bands,
                "status": target_status,
                "error_code": "grading_failed",
                "error_message": msg,
                "failed_step": failed_step,
                "last_error_at": now,
            }
        sess_update = _strip_empty_bands_if_completed(sess_update, bands, ever_completed=ever_completed)
        full_update = {**sess_update, **(extra_meta or {})}
        expected_status = fresh.get("status") if fresh else None
        wrote = _update_session_if_unpurged(
            session_id,
            full_update,
            sess_update,
            expected_status=expected_status,
            retry_on_status_change=(attempt == 0),
        )
        if wrote:
            return True, ever_completed, incomplete_ids, repaired_completed_at, effective
    raise HTTPException(409, _STATUS_CHANGED_CONFLICT_DETAIL)


def _assert_full_test_not_active(session: dict) -> None:
    """Block admin repair while any Part of the same Full Test is still active."""
    if session.get("mode") != "test_full":
        return
    attempt_id = session.get("full_test_attempt_id")
    if not attempt_id:
        return
    try:
        sib_query = (
            supabase_admin.table("sessions")
            .select("id, status, resume_expires_at")
            .eq("full_test_attempt_id", attempt_id)
            .eq("mode", "test_full")
        )
        user_id = session.get("user_id")
        if user_id:
            sib_query = sib_query.eq("user_id", user_id)
        sib_rows = sib_query.execute().data or []
    except Exception as exc:
        logger.warning(
            "[admin/repair] full-test active check failed attempt=%s session=%s: %s",
            attempt_id, session.get("id"), exc,
        )
        raise HTTPException(503, _FULL_TEST_STATUS_LOOKUP_DETAIL) from exc

    if any(is_resume_active(row) for row in sib_rows):
        raise HTTPException(409, _FULL_TEST_ACTIVE_DETAIL)


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _resolve_repair_completed_at(session: dict) -> str | None:
    """Resolve canonical submission timestamp for a repaired speaking session.

    Preserves an existing ``completed_at``. Otherwise derives the latest
    ``responses.persisted_at`` across the session (or all 3 canonical Full Test
    parts when every part is finished/failed). Returns ``None`` on lookup error,
    missing timestamp, incomplete Full Test, or implausible (>25h after
    ``started_at``) backfill timestamps so callers never stamp ``now``.
    """
    existing = session.get("completed_at")
    if existing:
        return existing

    session_id = session.get("id")
    if not session_id:
        return None

    try:
        target_sids = [session_id]
        started_candidates = [session.get("started_at")]

        if session.get("mode") == "test_full" and session.get("full_test_attempt_id"):
            attempt_id = session.get("full_test_attempt_id")
            user_id = session.get("user_id")
            sib_query = (
                supabase_admin.table("sessions")
                .select("id, part, status, started_at")
                .eq("full_test_attempt_id", attempt_id)
                .eq("mode", "test_full")
            )
            if user_id:
                sib_query = sib_query.eq("user_id", user_id)
            sib_rows = sib_query.execute().data or []
            parts_seen = set()
            for row in sib_rows:
                part = row.get("part")
                status = row.get("status")
                if part in (1, 2, 3) and status in _REPAIR_FULL_TEST_READY_STATUSES:
                    parts_seen.add(part)
                elif status not in _REPAIR_FULL_TEST_READY_STATUSES:
                    logger.warning(
                        "[admin/repair] full-test attempt=%s session=%s part=%s status=%s not ready; skipping completed_at",
                        attempt_id, session_id, part, status,
                    )
                    return None
            if parts_seen != {1, 2, 3}:
                logger.warning(
                    "[admin/repair] full-test attempt=%s session=%s missing parts (seen=%s); skipping completed_at",
                    attempt_id, session_id, sorted(parts_seen),
                )
                return None
            target_sids = [row["id"] for row in sib_rows if row.get("id")]
            started_candidates = [row.get("started_at") for row in sib_rows] or started_candidates

        resp_rows = (
            supabase_admin.table("responses")
            .select("persisted_at")
            .in_("session_id", target_sids)
            .execute().data
        ) or []
        latest_dt: datetime | None = None
        latest_raw: str | None = None
        for row in resp_rows:
            raw = row.get("persisted_at")
            dt = _parse_iso_utc(raw)
            if dt is not None and (latest_dt is None or dt > latest_dt):
                latest_dt = dt
                latest_raw = raw

        if latest_dt is None or latest_raw is None:
            logger.warning(
                "[admin/repair] no valid responses.persisted_at session=%s targets=%s",
                session_id, target_sids,
            )
            return None

        started_dts = [dt for raw in started_candidates if (dt := _parse_iso_utc(raw)) is not None]
        if started_dts:
            earliest_started = min(started_dts)
            if latest_dt - earliest_started > _REPAIR_MAX_PERSIST_DELAY:
                logger.warning(
                    "[admin/repair] persisted_at=%s exceeds 25h after started_at=%s session=%s; skipping completed_at",
                    latest_raw, earliest_started.isoformat(), session_id,
                )
                return None

        return latest_raw
    except Exception as exc:
        logger.warning(
            "[admin/repair] failed to resolve completed_at session=%s: %s",
            session_id, exc,
        )
        return None


def _record_repaired_class_handin(
    session: dict,
    overall_band: float | None,
    completed_at: str | None,
) -> bool:
    """Best-effort class hand-in recording after a session repair completes.

    Never calls ``_record_class_submission`` when ``completed_at`` is missing,
    because that helper would otherwise substitute the current wall clock.
    """
    if not completed_at or not session.get("class_assignment_item_id"):
        return False
    try:
        from routers.sessions import _record_class_submission

        return _record_class_submission(
            {
                **session,
                "completed_at": completed_at,
                "overall_band": overall_band,
            },
            archive_gated=False,
        )
    except Exception as exc:
        logger.warning(
            "[admin/repair] class hand-in recording failed session=%s: %s",
            session.get("id"), exc,
        )
        return False


# ── POST /admin/responses/{response_id}/regrade ───────────────────────────────

@router.post("/responses/{response_id}/regrade", response_model=AdminResponseRegradeResponse)
@observe_operation("speaking", "grade")
async def admin_regrade_response(
    response_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Chấm lại một response cụ thể.
    Dùng transcript hiện có (nếu đủ dài), hoặc re-transcribe từ audio nếu cần.
    """
    admin = await require_admin(authorization)
    admin_email = admin.get("email", "admin")

    resp, session, question_text = await asyncio.to_thread(
        _load_regrade_response_context_sync, response_id
    )
    bind_owned_attempt(session)
    _assert_content_available(session)
    await asyncio.to_thread(_assert_full_test_not_active, session)
    await asyncio.to_thread(_assert_class_retake_not_active, session)

    session_id = resp["session_id"]
    logger.info("[admin/regrade-response] response=%s session=%s by=%s", response_id, session_id, admin_email)

    # AI grading runs outside _session_finalize_lock so concurrent calls never
    # hold the lock while waiting on STT/LLM.
    result = await _run_regrade_response(resp, session, question_text, admin_email)

    # Recompute and persist session-level bands so Session History reflects the update.
    # Use the same canonical gate as complete_session(): only block if ALL band values are None.
    bands, incomplete_ids, session_updated = await asyncio.to_thread(
        _finalize_regrade_response_sync, session_id, admin_email, session
    )

    return {
        "ok":              True,
        "response_id":     response_id,
        "session_id":      session_id,
        "overall_band":    result["overall_band"],
        "re_transcribed":  result["re_transcribed"],
        "session_updated": session_updated,
        "remaining_failed": len(incomplete_ids),
        "session_band":    bands["overall_band"],
    }


# ── POST /admin/sessions/{session_id}/regrade ─────────────────────────────────

@router.post("/sessions/{session_id}/regrade", response_model=AdminSessionRegradeResponse)
@observe_operation("speaking", "grade")
async def admin_regrade_session(
    session_id: str,
    force: bool = Query(default=False, description="force=true: regrade ALL responses; force=false (default): repair only failed/missing responses"),
    authorization: str | None = Header(default=None),
):
    """
    Repair or fully regrade a session.

    force=False (default): partial repair — only regrade responses where
      grading_status == 'failed' OR overall_band is None.
      Use this to recover from grading failures without re-running good responses.

    force=True: full regrade — regrade ALL responses regardless of current status.
      Use this when you want to apply updated grading logic to an entire session.

    In both cases, session-level bands are recomputed from all responses afterward.
    """
    admin = await require_admin(authorization)
    admin_email = admin.get("email", "admin")

    session, question_map, all_responses = await asyncio.to_thread(
        _load_regrade_session_context_sync, session_id
    )
    bind_owned_attempt(session)
    _assert_content_available(session)
    await asyncio.to_thread(_assert_full_test_not_active, session)
    await asyncio.to_thread(_assert_class_retake_not_active, session)

    # Determine which responses need regrading
    # Keep synced with speakingResponseNeedsRepair in frontend/lib/admin-speaking-sessions-model.mjs
    def _needs_regrade(r: dict) -> bool:
        if force:
            return True  # full regrade — include all responses
        if r.get("grading_status") == "failed":
            return True
        if r.get("overall_band") is None:
            return True
        return False

    to_regrade = [r for r in all_responses if _needs_regrade(r)]
    skip_count = len(all_responses) - len(to_regrade)

    logger.info("[admin/regrade-session] session=%s total=%d to_regrade=%d skip=%d by=%s",
                session_id, len(all_responses), len(to_regrade), skip_count, admin_email)

    regraded, failed_ids, failed_errors = 0, [], []
    if not all_responses:
        failed_ids.append("session:no_responses")
        failed_errors.append("Session không có response để chấm hoặc tổng hợp")
    # AI grading runs outside _session_finalize_lock so concurrent calls never
    # hold the lock while waiting on STT/LLM.
    for resp in to_regrade:
        qid = resp.get("question_id")
        question_text = question_map.get(qid)
        if not question_text:
            failed_ids.append(resp["id"])
            failed_errors.append(f"{resp['id']}: question_text not found")
            continue
        try:
            await _run_regrade_response(resp, session, question_text, admin_email)
            regraded += 1
        except HTTPException as exc:
            if exc.status_code == 409 and exc.detail == _CONTENT_PURGED_DETAIL:
                raise
            failed_ids.append(resp["id"])
            failed_errors.append(f"{resp['id']}: {exc.detail}")
        except Exception:
            ref = new_ref()
            logger.error("[admin/regrade-session] response=%s failed ref=%s",
                         resp["id"], ref, exc_info=True)
            failed_ids.append(resp["id"])
            failed_errors.append(f"{resp['id']}: Chấm lại thất bại, vui lòng thử lại. (ref={ref})")

    failed_ids, partial_failure, bands = await asyncio.to_thread(
        _finalize_regrade_session_sync, session_id, admin_email, regraded, failed_ids, session
    )

    if partial_failure:
        note_operation_failure()

    return {
        "ok":               not partial_failure,
        "partial_failure":  partial_failure,
        "session_id":       session_id,
        "regraded":         regraded,
        "skipped":          skip_count,
        "failed":           len(failed_ids),
        "failed_details":   failed_errors[:5],   # cap for response size
        "overall_band":     bands["overall_band"],
        "band_fc":          bands["band_fc"],
        "band_lr":          bands["band_lr"],
        "band_gra":         bands["band_gra"],
        "band_p":           bands["band_p"],
    }


# ── POST /admin/sessions/{session_id}/rebuild-summary ─────────────────────────

@router.post("/sessions/{session_id}/rebuild-summary", response_model=AdminSummaryRebuildResponse)
@observe_operation("speaking", "finalize")
async def admin_rebuild_summary(
    session_id: str,
    p2_id: str | None = Query(default=None, description="Part 2 session ID (for test_full)"),
    p3_id: str | None = Query(default=None, description="Part 3 session ID (for test_full)"),
    authorization: str | None = Header(default=None),
):
    """
    Tổng hợp lại kết quả từ response data hiện có mà không rerun grading.
    Dùng cho full test hoặc session bị fail ở bước aggregate.
    Cập nhật overall_band / band_fc/lr/gra/p cho tất cả sessions liên quan.
    """
    admin = await require_admin(authorization)
    admin_email = admin.get("email", "admin")

    all_ids = [sid for sid in [session_id, p2_id, p3_id] if sid]

    # Verify sessions exist
    found_rows = await asyncio.to_thread(_load_rebuild_sessions_sync, all_ids)
    rows_by_id = {row.get("id"): row for row in found_rows}
    found_ids = {s["id"] for s in found_rows}
    missing = [sid for sid in all_ids if sid not in found_ids]
    if missing:
        raise HTTPException(404, f"Session không tồn tại: {clip_user_values(missing)}")

    # A multi-part rebuild is allowed only for one canonical Full Test. Never
    # let caller-supplied IDs aggregate unrelated learners or attempts.
    if p2_id or p3_id:
        if not p2_id or not p3_id or len(set(all_ids)) != 3:
            raise HTTPException(400, "Full Test rebuild cần ba session P1/P2/P3 khác nhau")
        rows_by_id = {row.get("id"): row for row in found_rows}
        expected = ((session_id, 1), (p2_id, 2), (p3_id, 3))
        primary = rows_by_id.get(session_id) or {}
        attempt_id = primary.get("full_test_attempt_id")
        user_id = primary.get("user_id")
        valid = bool(attempt_id and user_id)
        for sid, part in expected:
            row = rows_by_id.get(sid) or {}
            valid = valid and (
                row.get("mode") == "test_full"
                and row.get("part") == part
                and row.get("full_test_attempt_id") == attempt_id
                and row.get("user_id") == user_id
            )
        if not valid:
            raise HTTPException(409, "Ba session không thuộc cùng một Full Test canonical")

    logger.info("[admin/rebuild-summary] sessions=%s by=%s", all_ids, admin_email)
    for row in found_rows:
        _assert_content_available(row)
    primary_row = next(row for row in found_rows if row["id"] == session_id)
    bind_owned_attempt(primary_row)
    await asyncio.to_thread(_assert_full_test_not_active, primary_row)
    for row in found_rows:
        await asyncio.to_thread(_assert_class_retake_not_active, row)

    now = datetime.now(timezone.utc).isoformat()
    results = await asyncio.to_thread(
        _rebuild_all_sessions_sync,
        all_ids,
        admin_email,
        now,
        rows_by_id,
        is_full_test_3part=bool(p2_id and p3_id),
    )

    if any(not row["ok"] for row in results):
        note_operation_failure()
    return {"ok": True, "sessions": results}
