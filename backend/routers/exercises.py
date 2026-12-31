"""
routers/exercises.py — Phase D Wave 1: D1 fill-blank user + admin endpoints.

User endpoints (prefix /api/exercises) are auth-required AND feature-flag-gated.
Admin endpoints (prefix /admin/exercises) require role='admin' and never
auto-publish — every exercise must be reviewed manually before going public.

D3 endpoints land in Wave 2 — this file deliberately scopes itself to D1.
"""

import asyncio
import logging
import random
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from supabase import create_client

from config import settings
from database import supabase_admin, user_client_options
from routers.admin import require_admin
from routers.auth import get_supabase_user
from services.analytics import fire_event
from services.maintenance_guard import MAINTENANCE_RESPONSES, block_new_work
from services.d1_content_gen import GeminiBatchError, generate_d1_exercises
from services.feature_flags import is_d1_enabled
from services.flashcard_due import _DUE_REVIEW_PAGE, _VOCAB_ID_CHUNK
from services.learner_write_lock import _learner_write_locks, learner_write_lock
from services import rate_limit
from services.srs import update_srs

logger = logging.getLogger(__name__)


user_router = APIRouter(prefix="/api/exercises", tags=["exercises"])
admin_router = APIRouter(prefix="/admin/exercises", tags=["exercises-admin"])


# ── Helpers ───────────────────────────────────────────────────────────────────


def _require_d1_enabled(user_id: str) -> None:
    if not is_d1_enabled(user_id, settings.D1_ENABLED):
        raise HTTPException(403, "Tài khoản của bạn chưa mở phần bài điền từ.")


def _bearer_token(authorization: str | None) -> str:
    """Strip 'Bearer ' from the Authorization header, raising 401 on a bad header."""
    if not authorization:
        raise HTTPException(401, "Missing Authorization header")
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(401, "Invalid Authorization header")
    return parts[1]


def _user_sb(token: str):
    """
    Return a Supabase client bound to the caller's JWT so RLS is enforced.
    Same pattern as routers/vocabulary_bank._user_sb — service-role MUST NOT
    be used on user-facing exercise routes.
    """
    client = create_client(settings.SUPABASE_URL, settings.SUPABASE_ANON_KEY, options=user_client_options())
    client.postgrest.auth(token)
    return client


def _service_sb():
    """
    Service-role client for the server-computed D1 results only: attempt rows
    (is_correct, score, feedback), their finalization, and d1_sessions
    (snapshot, counts, status). Migration 320 revokes client writes on those
    tables, so a learner cannot forge them through PostgREST. Every write
    through this client carries the user_id from the verified JWT; ownership
    reads stay on `_user_sb` under RLS.
    """
    return supabase_admin


def _safe_event(event_name: str, payload: dict, user_id: str) -> None:
    try:
        fire_event(event_name, payload, user_id)
    except Exception as e:
        logger.debug("[exercises] analytics fire failed (non-fatal): %s", e)


def _grade_d1(user_answer: str, correct_answer: str) -> bool:
    return (user_answer or "").strip().lower() == (correct_answer or "").strip().lower()


# Mục 768 (D-953) — D1 → SRS buffer threshold. Words already scheduled at
# interval >= 7 days keep the 1-week buffer (Andy Q3 lock, 2026-05-15) so a
# fill-blank miss doesn't drop a mature card below 7 days. New/learning words
# (interval < 7 days or no prior schedule) use floor=0 so misses resurface
# the same day and correct answers follow normal SM-2.
_D1_SRS_FLOOR_DAYS = 7


def _public_view(row: dict) -> dict:
    """
    User-facing view of an exercise.  Removes the `answer`/`word` fields and
    instead returns a deterministically shuffled `options` array containing the
    answer mixed in with the distractors — so the UI has 4 choices to render
    without ever knowing which one is correct.
    """
    payload = dict(row.get("content_payload") or {})
    answer = payload.pop("answer", None)
    payload.pop("word", None)
    distractors = list(payload.pop("distractors", []) or [])

    options = list(distractors)
    if answer:
        options.append(answer)
    # Per-row deterministic shuffle keyed on the row id keeps the option order
    # stable across the GET-list and the GET-by-id calls (same id → same order).
    rng = random.Random(str(row.get("id")))
    rng.shuffle(options)
    payload["options"] = options

    return {
        "id": row["id"],
        "exercise_type": row["exercise_type"],
        "content": payload,
    }


# ── Pydantic schemas ──────────────────────────────────────────────────────────


class D1AttemptRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    user_answer: str = Field(min_length=1, max_length=80)
    # Optional — links this attempt to the session the user was inside when
    # they submitted, for the per-session summary in /sessions/{id}/complete.
    # Legacy clients omit it and the column stays NULL (see migration 024).
    session_id: str | None = None
    # Stable for one answer submission. A retry with the same UUID replays the
    # persisted result instead of consuming quota or inserting another row.
    client_attempt_id: uuid.UUID | None = None


class StartSessionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    size: int = Field(default=10, ge=1, le=20)


class AdminGenerateBatchRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    words: list[str] = Field(default_factory=list, max_length=100)
    count: int = Field(default=10, ge=1, le=100)


class AdminPatchExerciseRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    content_payload: dict[str, Any] | None = None


def _attempt_result(row: dict, *, replayed: bool) -> dict:
    """Return the public ACK from one canonically persisted attempt row."""
    feedback = row.get("feedback") if isinstance(row.get("feedback"), dict) else {}
    rating = feedback.get("srs_rating")
    if rating not in ("good", "again"):
        rating = None
    return {
        "attempt_id": str(row.get("id") or ""),
        "persisted": True,
        "replayed": replayed,
        "is_correct": bool(row.get("is_correct")),
        "correct_answer": str(feedback.get("correct_answer") or ""),
        "score": float(row.get("score") or 0.0),
        "srs_updated": bool(feedback.get("srs_updated")),
        "srs_rating": rating,
    }


def _prepare_d1_srs_state(
    sb,
    user_id: str,
    vocab_id: str,
    rating: str,
) -> dict | None:
    """Compute the derived SRS fields without writing them.

    The actual flashcard mutation is committed by fn_finalize_d1_attempt in
    the same transaction as the attempt receipt. That transaction boundary is
    what makes a lost-ACK retry safe and exactly-once.
    """
    try:
        existing = (
            sb.table("flashcard_reviews")
            .select("ease_factor, interval_days, review_count, lapse_count, last_reviewed_at, next_review_at")
            .eq("user_id", user_id)
            .eq("vocabulary_id", vocab_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[exercises] flashcard review read failed vocab=%s: %s", vocab_id, exc,
        )
        return None

    current = (existing.data or [None])[0]
    if isinstance(current, dict):
        previous = SimpleNamespace(**current)
    else:
        previous = SimpleNamespace(
            ease_factor=2.5, interval_days=1, review_count=0, lapse_count=0,
        )

    floor = (
        _D1_SRS_FLOOR_DAYS
        if int(previous.interval_days) >= _D1_SRS_FLOOR_DAYS
        else 0
    )
    try:
        new_state = update_srs(
            previous,
            rating,
            floor=floor,
            last_reviewed_at=current.get("last_reviewed_at") if isinstance(current, dict) else None,
            next_review_at=current.get("next_review_at") if isinstance(current, dict) else None,
        )
    except Exception as exc:
        logger.warning(
            "[exercises] D1 SRS calculation failed vocab=%s rating=%s: %s",
            vocab_id, rating, exc,
        )
        return None

    return {
        "p_vocab_id": vocab_id,
        "p_interval": new_state["interval_days"],
        "p_ease": new_state["ease_factor"],
        "p_lapse_delta": max(
            0, int(new_state["lapse_count"]) - int(previous.lapse_count),
        ),
        "p_last_reviewed_at": new_state["last_reviewed_at"],
        "p_next_review_at": new_state["next_review_at"],
    }


def _finalize_d1_attempt(
    user_id: str,
    attempt_id: str,
    feedback: dict,
    srs_state: dict | None,
) -> tuple[dict, bool]:
    """Atomically seal one attempt and report whether this caller claimed it."""
    params = {
        "p_user_id": user_id,
        "p_attempt_id": attempt_id,
        "p_vocab_id": None,
        "p_interval": None,
        "p_ease": None,
        "p_lapse_delta": 0,
        "p_last_reviewed_at": None,
        "p_next_review_at": None,
        "p_feedback": feedback,
    }
    if srs_state:
        params.update(srs_state)
    try:
        result = _service_sb().rpc("fn_finalize_d1_attempt_for_user", params).execute()
    except Exception as exc:
        logger.error(
            "[exercises] D1 attempt finalization failed attempt=%s: %s",
            attempt_id, exc,
        )
        raise HTTPException(500, "Could not finish saving attempt.")
    receipt = (result.data or [None])[0] if isinstance(result.data, list) else result.data
    row = receipt.get("attempt") if isinstance(receipt, dict) else None
    finalized = receipt.get("finalized") if isinstance(receipt, dict) else None
    if not isinstance(row, dict) or not row.get("id"):
        logger.error(
            "[exercises] D1 finalization returned no row attempt=%s", attempt_id,
        )
        raise HTTPException(500, "Could not finish saving attempt.")
    if not isinstance(finalized, bool):
        logger.error(
            "[exercises] D1 finalization returned no claim flag attempt=%s", attempt_id,
        )
        raise HTTPException(500, "Could not finish saving attempt.")
    return row, finalized


def _load_attempt_by_client_id(sb, user_id: str, client_attempt_id: str) -> dict | None:
    """Fail closed: an unavailable idempotency lookup makes a retry unsafe."""
    try:
        result = (
            sb.table("vocabulary_exercise_attempts")
            .select("id, user_id, exercise_id, exercise_source, session_id, client_attempt_id, "
                    "user_answer, is_correct, score, feedback, post_processed_at")
            .eq("user_id", user_id)
            .eq("client_attempt_id", client_attempt_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[exercises] idempotency lookup failed user=%s key=%s: %s",
            user_id, client_attempt_id, exc,
        )
        raise HTTPException(500, "Could not verify attempt idempotency.")
    return (result.data or [None])[0]


def _replay_attempt_or_conflict(
    row: dict,
    *,
    exercise_id: str,
    body: D1AttemptRequest,
) -> dict:
    same_answer = str(row.get("user_answer") or "").strip() == body.user_answer.strip()
    same_session = (row.get("session_id") or None) == (body.session_id or None)
    if row.get("exercise_id") != exercise_id or not same_answer or not same_session:
        raise HTTPException(409, "Câu này đã được lưu với đáp án khác. Tải lại trang để làm tiếp.")
    return _attempt_result(row, replayed=True)


# ── User: D1 list ─────────────────────────────────────────────────────────────


def _list_d1_exercises_sync(
    user_id: str,
    authorization: str | None,
    limit: int,
):
    _require_d1_enabled(user_id)
    sb = _user_sb(_bearer_token(authorization))

    limit = max(1, min(int(limit or 5), 20))

    # Step 1: gather every D1 exercise this user has already attempted.
    # RLS on vocabulary_exercise_attempts (SELECT USING auth.uid()=user_id)
    # means we never leak another user's attempts here.
    # Paginate past PostgREST's 1,000-row cap and fail loudly on DB errors
    # instead of treating the learner as having zero attempts (mục 836 đợt 2).
    try:
        attempted_set: set[str] = set()
        offset = 0
        while True:
            page = (
                sb.table("vocabulary_exercise_attempts")
                .select("exercise_id")
                .eq("exercise_type", "D1")
                .order("id", desc=False)
                .range(offset, offset + _DUE_REVIEW_PAGE - 1)
                .execute()
            ).data or []
            for row in page:
                if row.get("exercise_id"):
                    attempted_set.add(row["exercise_id"])
            if len(page) < _DUE_REVIEW_PAGE:
                break
            offset += len(page)
    except Exception as e:
        logger.error("[exercises] list_d1 attempts lookup failed: %s", e)
        raise HTTPException(500, "Could not load exercises.")

    # Step 2: published D1 exercises NOT in the attempted set.  Pull more than
    # `limit` and shuffle in memory so the user gets a fresh random ordering
    # each call — Supabase REST doesn't expose ORDER BY random().
    try:
        take = limit * 4
        use_sql_exclude = bool(attempted_set) and len(attempted_set) <= _VOCAB_ID_CHUNK
        rows: list[dict] = []
        offset = 0
        while len(rows) < take:
            builder = (
                sb.table("vocabulary_exercises")
                .select("id, exercise_type, content_payload, created_at")
                .eq("exercise_type", "D1")
                .eq("status", "published")
            )
            if use_sql_exclude:
                builder = builder.not_.in_("id", list(attempted_set))
            builder = builder.order("created_at", desc=True)
            if use_sql_exclude or not attempted_set:
                builder = builder.limit(take)
            else:
                # Too many attempted IDs for PostgREST not.in.() URL limit — page and filter in memory.
                builder = builder.order("id", desc=False).range(offset, offset + _DUE_REVIEW_PAGE - 1)
            page = builder.execute().data or []
            for row in page:
                if use_sql_exclude or not attempted_set or row.get("id") not in attempted_set:
                    rows.append(row)
                    if len(rows) >= take:
                        break
            if use_sql_exclude or not attempted_set or len(page) < _DUE_REVIEW_PAGE:
                break
            offset += len(page)
    except Exception as e:
        logger.error("[exercises] list_d1 failed: %s", e)
        raise HTTPException(500, "Could not load exercises.")

    random.shuffle(rows)
    return [_public_view(r) for r in rows[:limit]]


@user_router.get("/d1")
async def list_d1_exercises(
    limit: int = 5,
    authorization: str | None = Header(default=None),
):
    """
    Return up to `limit` published D1 exercises the user has NOT attempted yet.

    Production smoke surfaced an infinite-loop bug: the queue handed back the
    same exercises a user had already submitted, so 'Next exercise' never ran
    out.  Fix is server-side (audit's anti-pattern: never put gating logic
    only in the frontend) — pull the user's attempted exercise_ids first,
    then exclude them from the published-D1 list.

    When the user has finished every published exercise the response is an
    empty array; the frontend translates that into the 'all done' empty
    state instead of looping.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _list_d1_exercises_sync, auth_user["id"], authorization, limit,
    )


# ── User: D1 fetch one ────────────────────────────────────────────────────────


def _get_d1_exercise_sync(
    user_id: str,
    authorization: str | None,
    exercise_id: str,
):
    _require_d1_enabled(user_id)
    sb = _user_sb(_bearer_token(authorization))

    try:
        # RLS only returns the row when it is published OR the caller is admin
        # (per migration 021 vocab_exercises_select).  Non-admins requesting a
        # draft therefore get an empty result, which we surface as 404 below.
        res = (
            sb.table("vocabulary_exercises")
            .select("id, exercise_type, content_payload, status")
            .eq("id", exercise_id)
            .eq("exercise_type", "D1")
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[exercises] get_d1 failed: %s", e)
        raise HTTPException(500, "Could not load exercise.")

    if not res.data or res.data[0].get("status") != "published":
        raise HTTPException(404, "Exercise not found.")
    return _public_view(res.data[0])


@user_router.get("/d1/{exercise_id}")
async def get_d1_exercise(
    exercise_id: str,
    authorization: str | None = Header(default=None),
):
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_d1_exercise_sync, auth_user["id"], authorization, exercise_id,
    )


# ── User: D1 attempt ──────────────────────────────────────────────────────────

# Re-export the shared per-learner lock registry from services/learner_write_lock.py
# so D1 attempts and flashcard reviews serialize on the same user_id key (Mục 1144 · D-1480).
_d1_attempt_locks = _learner_write_locks
_d1_attempt_lock = learner_write_lock


def _submit_d1_attempt_sync(
    user_id: str,
    authorization: str | None,
    exercise_id: str,
    body: D1AttemptRequest,
):
    _require_d1_enabled(user_id)
    sb = _user_sb(_bearer_token(authorization))
    with _d1_attempt_lock(str(user_id)):
        response, event_payload = _submit_d1_attempt_locked(
            sb, user_id, exercise_id, body,
        )
    if event_payload is not None:
        _safe_event("exercise_completed", event_payload, user_id)
    return response


def _submit_d1_attempt_locked(
    sb,
    user_id: str,
    exercise_id: str,
    body: D1AttemptRequest,
) -> tuple[dict, dict | None]:
    client_attempt_id = str(body.client_attempt_id) if body.client_attempt_id else None
    recovered_attempt: dict | None = None
    if client_attempt_id:
        existing_attempt = _load_attempt_by_client_id(sb, user_id, client_attempt_id)
        if existing_attempt:
            replay_result = _replay_attempt_or_conflict(
                existing_attempt, exercise_id=exercise_id, body=body,
            )
            if existing_attempt.get("post_processed_at"):
                return replay_result, None
            recovered_attempt = existing_attempt

    if recovered_attempt is None:
        rate_limit.enforce_exercise_rate_limit(
            user_id=user_id,
            exercise_type="D1",
            daily_limit=50,
        )

    # Validate the session before resolving mutable source rows. New sessions
    # grade from their immutable snapshot, so an admin edit/unpublish after the
    # learner starts cannot change the answer contract mid-session.
    linked_session_id: str | None = None
    session_snapshot_item: dict | None = None
    if body.session_id:
        try:
            sess = (
                sb.table("d1_sessions")
                .select("id, exercise_ids, exercise_snapshot, status")
                .eq("id", body.session_id)
                .limit(1)
                .execute()
            )
            if not sess.data:
                raise HTTPException(404, "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới.")
            session_row = sess.data[0]
            row_ids = session_row.get("exercise_ids") or []
            if (
                session_row.get("status") != "active"
                and not (
                    recovered_attempt is not None
                    and session_row.get("status") == "completed"
                )
            ):
                raise HTTPException(409, "Lượt làm này đã kết thúc. Tải lại trang để tiếp tục.")
            if exercise_id not in row_ids:
                raise HTTPException(409, "Exercise does not belong to this session.")
            snapshot = session_row.get("exercise_snapshot")
            if snapshot is not None:
                if not isinstance(snapshot, list):
                    raise HTTPException(500, "Session snapshot is invalid.")
                matches = [
                    item for item in snapshot
                    if isinstance(item, dict) and item.get("id") == exercise_id
                ]
                if len(matches) != 1 or not str(matches[0].get("answer") or "").strip():
                    raise HTTPException(500, "Session snapshot is invalid.")
                session_snapshot_item = matches[0]
            linked_session_id = body.session_id
        except HTTPException:
            raise
        except Exception as e:
            logger.error("[exercises] attempt session lookup failed: %s", e)
            raise HTTPException(500, "Could not verify session.")

    # ── Resolve exercise_id polymorphically ─────────────────────────────────
    #
    # Try the personalized table first. RLS scopes the SELECT to the
    # caller's own rows automatically. If not found, fall back to the
    # admin pool — RLS / status filter there handles published vs draft.
    exercise_source: str = "personalized"
    correct_answer: str = ""
    target_vocab_id: str | None = None
    recovered_feedback = (
        recovered_attempt.get("feedback")
        if recovered_attempt and isinstance(recovered_attempt.get("feedback"), dict)
        else {}
    )

    if session_snapshot_item is not None:
        row = {"id": exercise_id}
        correct_answer = str(session_snapshot_item.get("answer") or "")
        target_vocab_id = session_snapshot_item.get("target_vocabulary_id")
        exercise_source = (
            "personalized"
            if session_snapshot_item.get("source") == "personalized"
            else "admin"
        )
    elif recovered_attempt is not None and recovered_feedback.get("correct_answer"):
        row = {"id": exercise_id}
        correct_answer = str(recovered_feedback["correct_answer"])
        target_vocab_id = recovered_feedback.get("target_vocabulary_id")
        exercise_source = str(recovered_attempt.get("exercise_source") or "admin")
    else:
        try:
            pers_res = (
                sb.table("user_d1_questions")
                .select("id, vocabulary_id, target_answer, options, is_active")
                .eq("id", exercise_id)
                .eq("is_active", True)
                .limit(1)
                .execute()
            )
        except Exception as e:
            logger.warning(
                "[exercises] personalized lookup failed for exercise_id=%s: %s",
                exercise_id, e,
            )
            raise HTTPException(
                status_code=503,
                detail="Chưa kiểm tra được câu hỏi cá nhân lúc này. Vui lòng thử lại.",
            ) from None

        if pers_res and pers_res.data:
            prow = pers_res.data[0]
            exercise_source = "personalized"
            correct_answer = prow.get("target_answer") or ""
            target_vocab_id = prow.get("vocabulary_id")
            row = {"id": prow["id"]}
        else:
            try:
                res = (
                    sb.table("vocabulary_exercises")
                    .select("id, exercise_type, content_payload, status, target_vocab_id")
                    .eq("id", exercise_id)
                    .eq("exercise_type", "D1")
                    .limit(1)
                    .execute()
                )
            except Exception as e:
                logger.error("[exercises] attempt fetch failed: %s", e)
                raise HTTPException(500, "Could not load exercise.")

            if not res.data or res.data[0].get("status") != "published":
                raise HTTPException(404, "Câu này không còn trong kho bài.")

            row = res.data[0]
            payload = row.get("content_payload") or {}
            exercise_source = "admin"
            correct_answer = payload.get("answer") or ""
            target_vocab_id = row.get("target_vocab_id")

    is_correct = _grade_d1(body.user_answer, correct_answer)
    score = 1.0 if is_correct else 0.0

    # Sprint 10.3 — first-attempt detection. The COUNT must run BEFORE
    # the attempt insert below; otherwise the just-inserted row gets
    # counted and the first attempt always looks like a retry. We use
    # the user-scoped client so RLS gates the query — a caller can
    # only see their own attempts. If the count query itself fails,
    # log a warning and treat the attempt as a retry (conservative
    # default — better to skip the SRS update than to write the wrong
    # state).
    if recovered_attempt is not None:
        is_first_attempt = bool(recovered_feedback.get("srs_first_attempt"))
    else:
        is_first_attempt = False
        try:
            prior_attempts = (
                sb.table("vocabulary_exercise_attempts")
                .select("id")
                .eq("user_id", user_id)
                .eq("exercise_id", row["id"])
                .limit(1)
                .execute()
            )
            is_first_attempt = not (prior_attempts.data or [])
        except Exception as e:
            logger.warning(
                "[exercises] first-attempt count failed for exercise_id=%s "
                "(treating as retry → SRS skip): %s",
                row["id"], e,
            )

    feedback = {
        "is_correct": is_correct,
        "correct_answer": correct_answer,
        "your_answer": body.user_answer.strip(),
        "target_vocabulary_id": target_vocab_id,
        "srs_first_attempt": is_first_attempt,
    }

    attempt_row = {
        "user_id":           user_id,
        "exercise_id":       row["id"],
        "exercise_type":     "D1",
        "exercise_source":   exercise_source,
        "user_answer":       body.user_answer.strip(),
        "is_correct":        is_correct,
        "score":             score,
        "feedback":          feedback,
        "session_id":        linked_session_id,
        "client_attempt_id": client_attempt_id,
    }
    persisted_attempt = recovered_attempt
    replayed = recovered_attempt is not None
    if persisted_attempt is None:
        try:
            inserted = (
                _service_sb().table("vocabulary_exercise_attempts")
                .insert(attempt_row).execute()
            )
        except Exception as e:
            # A connection may fail after PostgreSQL committed the row. Resume
            # post-processing from that row instead of acknowledging it early.
            if client_attempt_id:
                existing_attempt = _load_attempt_by_client_id(sb, user_id, client_attempt_id)
                if existing_attempt:
                    replay_result = _replay_attempt_or_conflict(
                        existing_attempt, exercise_id=exercise_id, body=body,
                    )
                    if existing_attempt.get("post_processed_at"):
                        return replay_result, None
                    existing_feedback = (
                        existing_attempt.get("feedback")
                        if isinstance(existing_attempt.get("feedback"), dict)
                        else {}
                    )
                    is_first_attempt = bool(existing_feedback.get("srs_first_attempt"))
                    feedback["srs_first_attempt"] = is_first_attempt
                    persisted_attempt = existing_attempt
                    replayed = True
            if persisted_attempt is None:
                logger.error("[exercises] attempt insert failed: %s", e)
                raise HTTPException(500, "Could not save attempt.")

        if persisted_attempt is None:
            if (
                not inserted.data
                or not isinstance(inserted.data[0], dict)
                or not inserted.data[0].get("id")
            ):
                logger.error("[exercises] attempt insert returned no canonical row")
                raise HTTPException(500, "Could not save attempt.")
            persisted_attempt = inserted.data[0]

    # ── Sprint 10.3 — D1 → SRS feedback loop ────────────────────────────
    #
    # Wire the attempt outcome into flashcard_reviews so productive
    # recall (writing the word in context) actually feeds the SRS
    # schedule. Two safeguards (Andy Q2 + Q3):
    #
    #   1. First-attempt-only — retries log but don't fire SRS. Prevents
    #      "spam retry to recover rating" gaming. is_first_attempt was
    #      computed via the COUNT-before-insert pattern above.
    #
    #   2. Gated demotion floor (Mục 768 / D-953, narrowing Sprint 10.3 Q3) —
    #      wrong answers map to rating='again' (SM-2 resets interval to 0 and
    #      bumps lapse_count). Only cards whose previous interval_days >= 7
    #      keep floor=7 so mature cards don't drop below the 1-week buffer.
    #      New/learning cards (interval_days < 7 or no prior row) pass
    #      floor=0 so wrong answers resurface the same day and correct
    #      answers follow normal SM-2 (2 days on a new word at ease=2.5).
    #      Sprint 10.3.1-hotfix correction: rating='again' (not 'hard',
    #      which grows interval ×1.2) is what lets lapse_count++ flip
    #      mastery to 'learning' (Sprint 10.2 derivation).
    #
    # Skip the wire-up entirely when:
    #   - target_vocab_id is null (exercise not bound to a user vocab row)
    #   - this is not the first attempt
    #   - the user_vocabulary row is archived (don't update state for
    #     items the user has chosen to hide)
    srs_updated = False
    srs_rating: str | None = None
    srs_state: dict | None = None
    if is_first_attempt and target_vocab_id:
        srs_rating = "good" if is_correct else "again"
        try:
            vocab_row = (
                sb.table("user_vocabulary")
                .select("id, is_archived, is_pending")
                .eq("id", target_vocab_id)
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
            # Sprint 10.4: pending vocab is not yet in the bank — D1
            # outcomes for pending items must not feed SRS until the
            # user confirms via the result.html pending panel.
            vocab_alive = (
                bool(vocab_row.data)
                and not vocab_row.data[0].get("is_archived")
                and not vocab_row.data[0].get("is_pending")
            )
        except Exception as e:
            logger.warning(
                "[exercises] vocab lookup failed for target_vocab_id=%s "
                "(skipping SRS wire-up): %s",
                target_vocab_id, e,
            )
            vocab_alive = False

        if vocab_alive:
            srs_state = _prepare_d1_srs_state(
                sb, user_id, target_vocab_id, srs_rating,
            )
            srs_updated = srs_state is not None
        if not srs_updated:
            # The handler skipped or fail-softed; clear the rating so
            # the response shape stays honest. Frontend keys off
            # srs_updated; srs_rating=null avoids implying a write
            # that didn't happen.
            srs_rating = None

    feedback["srs_updated"] = srs_updated
    feedback["srs_rating"] = srs_rating
    persisted_attempt, finalized_here = _finalize_d1_attempt(
        user_id, str(persisted_attempt["id"]), feedback, srs_state,
    )
    canonical_feedback = (
        persisted_attempt.get("feedback")
        if isinstance(persisted_attempt.get("feedback"), dict)
        else {}
    )
    srs_updated = bool(canonical_feedback.get("srs_updated"))
    srs_rating = canonical_feedback.get("srs_rating") if srs_updated else None

    event_payload = None
    if finalized_here:
        event_payload = {
            "type": "D1",
            "exercise_id": row["id"],
            "is_correct": is_correct,
            "score": score,
            "srs_updated": srs_updated,
            "srs_rating": srs_rating,
        }

    return _attempt_result(persisted_attempt, replayed=replayed), event_payload


@user_router.post("/d1/{exercise_id}/attempt")
async def submit_d1_attempt(
    exercise_id: str,
    body: D1AttemptRequest,
    authorization: str | None = Header(default=None),
):
    """
    D1 free tier: 50 attempts/day to prevent abuse.

    Idempotency replay is checked before the daily limit. This matters for a
    lost ACK on the 50th persisted attempt: retrying that same client key must
    return the existing row, not become an artificial 429.

    Sprint 10.5 Phase 2 — exercise_id may reference either a personalized
    question (user_d1_questions) or an admin-pool exercise
    (vocabulary_exercises). The handler tries personalized first; on miss,
    falls back to admin pool. exercise_source on the attempt row records
    which table the id came from (migration 054).
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _submit_d1_attempt_sync, auth_user["id"], authorization, exercise_id, body,
    )


# ── User: D1 session lifecycle ────────────────────────────────────────────────
#
# Sessions exist so the UI can show progress, an end-of-session summary, and a
# 'review my wrong answers' loop without losing context.  The list/detail
# endpoints above are kept for backwards compatibility but the new flow goes
# through these three routes.


def _session_exercise_view(row: dict) -> dict:
    """
    Session-context view of an ADMIN-pool exercise. Unlike _public_view,
    this INCLUDES the answer so the frontend can grade locally for
    instant feedback — PHASE_D §5 (D1 redesign): 'D1 không phải exam —
    local grade an toàn'. The backend POST /attempt still re-grades
    server-side for analytics.

    Sprint 10.5 Phase 2 — gained a `source: 'admin_fallback'` tag so
    the frontend can label admin-pool questions distinctly from
    personalized ones.
    """
    payload = dict(row.get("content_payload") or {})
    answer = payload.get("answer")
    payload.pop("word", None)
    distractors = list(payload.pop("distractors", []) or [])

    options = list(distractors)
    if answer and answer not in options:
        options.append(answer)
    rng = random.Random(str(row.get("id")))
    rng.shuffle(options)

    return {
        "id":       row["id"],
        "sentence": payload.get("sentence", ""),
        "options":  options,
        "answer":   answer,
        "source":   "admin_fallback",
        "target_vocabulary_id": row.get("target_vocab_id"),
    }


def _personalized_session_view(row: dict) -> dict:
    """Sprint 10.5 Phase 2 — session view for a user_d1_questions row.

    Builds the same shape as _session_exercise_view so the frontend
    can render both sources with one rendering path. The
    context_sentence has the target word replaced with `___` (the
    blank marker the existing UI expects); options come pre-shuffled
    from the generator's deterministic Random(headword) seed.

    The `answer` field is included for the same local-grade pattern
    the admin pool uses (PHASE_D §5). Spec falsification (41): the
    Phase 2 spec asked for `target_answer` to be omitted for cheating
    prevention. Phase 2 keeps the local-grade pattern for consistency
    with admin pool — switching both to server-grade is a deferred
    polish item (10.5.x) once admin pool sunset begins.
    """
    sentence = (row.get("context_sentence") or "")
    start = row.get("blank_position_start")
    end = row.get("blank_position_end")
    target_answer = row.get("target_answer") or ""
    options = list(row.get("options") or [])

    # Render the blank marker. Defensive: if blank positions are
    # malformed, fall back to substring replace on the target word.
    if (
        isinstance(start, int) and isinstance(end, int)
        and 0 <= start < end <= len(sentence)
    ):
        rendered = sentence[:start] + "___" + sentence[end:]
    else:
        rendered = sentence.replace(target_answer, "___", 1) if target_answer else sentence

    return {
        "id":       row["id"],
        "sentence": rendered,
        "options":  options,
        "answer":   target_answer,
        "source":   "personalized",
        "target_vocabulary_id": row.get("vocabulary_id"),
        "hint":     row.get("hint"),
    }


def _start_d1_session_sync(
    user_id: str,
    authorization: str | None,
    body: StartSessionRequest,
):
    _require_d1_enabled(user_id)
    block_new_work()  # FR-016: a self-practice D1 session is always new work
    sb = _user_sb(_bearer_token(authorization))
    size = max(1, min(body.size, 20))

    # Step 1: collect attempted IDs once. The same column carries both
    # vocabulary_exercises.id and user_d1_questions.id (migration 054
    # dropped the FK on exercise_id), so the dedup-against-attempted
    # check is source-agnostic. Fail loudly on DB errors (mục 836 đợt 2).
    try:
        attempted_set: set[str] = set()
        offset = 0
        while True:
            page = (
                sb.table("vocabulary_exercise_attempts")
                .select("exercise_id")
                .eq("exercise_type", "D1")
                .order("id", desc=False)
                .range(offset, offset + _DUE_REVIEW_PAGE - 1)
                .execute()
            ).data or []
            for r in page:
                if r.get("exercise_id"):
                    attempted_set.add(r["exercise_id"])
            if len(page) < _DUE_REVIEW_PAGE:
                break
            offset += len(page)
    except Exception as e:
        logger.error("[exercises] start_session attempts lookup failed: %s", e)
        raise HTTPException(500, "Could not load exercises.")

    # ── Step 2: personalized pool first ─────────────────────────────────────
    #
    # MCQ-ready rows only — len(options) must be 4. Rows with options=[]
    # are awaiting the Phase 2 backfill script (or evidence-fallback
    # leftovers from Phase 1); session endpoint skips them so the UI
    # always renders a full 4-option card. Done in-memory because
    # PostgREST doesn't expose jsonb_array_length over the REST API
    # cleanly.
    personalized: list[dict] = []
    try:
        pers_res = (
            sb.table("user_d1_questions")
            .select("id, vocabulary_id, context_sentence, blank_position_start, "
                    "blank_position_end, target_answer, options, hint, is_active")
            .eq("is_active", True)
            .execute()
        )
        pers_rows = [
            r for r in (pers_res.data or [])
            if r.get("options") and len(r["options"]) == 4
        ]
        # Sprint 10.7 — defense in depth. The archive handler in
        # vocabulary_bank.py cascades to user_d1_questions.is_active=
        # false on every archive/restore, so this filter SHOULD always
        # be a no-op against current data. But if the cascade ever
        # misses (race, manual SQL, future bug), we still must not
        # serve a question whose source vocab is archived or pending.
        # One extra round-trip; cheap compared to a broken session.
        if pers_rows:
            vocab_ids = sorted({r["vocabulary_id"] for r in pers_rows if r.get("vocabulary_id")})
            blocked: set[str] = set()
            if vocab_ids:
                try:
                    for start in range(0, len(vocab_ids), _VOCAB_ID_CHUNK):
                        chunk = vocab_ids[start : start + _VOCAB_ID_CHUNK]
                        vocab_status = (
                            sb.table("user_vocabulary")
                            .select("id, is_archived, is_pending")
                            .in_("id", chunk)
                            .execute()
                        )
                        for v in (vocab_status.data or []):
                            if v.get("is_archived") or v.get("is_pending"):
                                blocked.add(v["id"])
                except Exception as e:
                    logger.warning(
                        "[exercises] start_session vocab-status defense check failed (proceeding without it): %s", e,
                    )
            if blocked:
                pers_rows = [r for r in pers_rows if r.get("vocabulary_id") not in blocked]
        # Prefer unattempted personalized first, then attempted as
        # review fill.
        unattempted = [r for r in pers_rows if r["id"] not in attempted_set]
        attempted_pool = [r for r in pers_rows if r["id"] in attempted_set]
        random.shuffle(unattempted)
        random.shuffle(attempted_pool)
        personalized = (unattempted + attempted_pool)[:size]
    except Exception as e:
        logger.warning(
            "[exercises] start_session personalized lookup failed (falling back to admin pool only): %s", e,
        )
        personalized = []

    # ── Step 3: admin pool fallback when personalized is short ──────────────

    def _pull_admin(exclude_attempted: bool, take: int) -> list[dict]:
        """Pull up to `take * 4` admin-pool candidate rows then
        in-memory shuffle. Supabase REST has no ORDER BY random()."""
        want = take * 4
        use_sql_exclude = exclude_attempted and bool(attempted_set) and len(attempted_set) <= _VOCAB_ID_CHUNK
        rows: list[dict] = []
        offset = 0
        while len(rows) < want:
            builder = (
                sb.table("vocabulary_exercises")
                .select("id, exercise_type, content_payload, status, target_vocab_id")
                .eq("exercise_type", "D1")
                .eq("status", "published")
            )
            if use_sql_exclude:
                builder = builder.not_.in_("id", list(attempted_set))
            if use_sql_exclude or not exclude_attempted or not attempted_set:
                builder = builder.limit(want)
            else:
                builder = builder.order("id", desc=False).range(offset, offset + _DUE_REVIEW_PAGE - 1)
            page = builder.execute().data or []
            for r in page:
                if use_sql_exclude or not exclude_attempted or not attempted_set or r.get("id") not in attempted_set:
                    rows.append(r)
                    if len(rows) >= want:
                        break
            if use_sql_exclude or not exclude_attempted or not attempted_set or len(page) < _DUE_REVIEW_PAGE:
                break
            offset += len(page)
        random.shuffle(rows)
        return rows[:take]

    admin_rows: list[dict] = []
    deficit = size - len(personalized)
    if deficit > 0:
        admin_rows = _pull_admin(exclude_attempted=True, take=deficit)
        if len(admin_rows) < deficit:
            chosen_ids = {r["id"] for r in admin_rows}
            extra = [
                r for r in _pull_admin(exclude_attempted=False, take=deficit + len(chosen_ids))
                if r["id"] not in chosen_ids
            ]
            admin_rows = admin_rows + extra[: deficit - len(admin_rows)]

    if not personalized and not admin_rows:
        raise HTTPException(
            status_code=503,
            detail={"error": "no_exercises", "message": "No D1 exercises available."},
        )

    # ── Step 4: build the unified session payload ───────────────────────────
    exercises: list[dict] = [_personalized_session_view(r) for r in personalized]
    exercises.extend(_session_exercise_view(r) for r in admin_rows)
    exercise_ids = [e["id"] for e in exercises]

    # Check the capacity against the queue we will actually persist. A thin
    # pool may legitimately return fewer items than the requested size.
    # Attempt-level enforcement still protects against races from other tabs.
    rate_limit.enforce_exercise_session_capacity(
        user_id=user_id,
        exercise_type="D1",
        daily_limit=50,
        requested=len(exercise_ids),
    )

    # Step 5: persist the session row with the service role; user_id comes
    # from the verified JWT, and the snapshot/total are server-built, so the
    # learner cannot plant their own answer key (migration 320).
    try:
        sess = _service_sb().table("d1_sessions").insert({
            "user_id":          user_id,
            "exercise_ids":     exercise_ids,
            "exercise_snapshot": exercises,
            "total_count":      len(exercise_ids),
        }).execute()
    except Exception as e:
        logger.error("[exercises] start_session insert failed: %s", e)
        raise HTTPException(500, "Could not start session.")

    if not sess.data:
        raise HTTPException(500, "Could not start session.")

    _safe_event("d1_session_started", {
        "session_id":           sess.data[0]["id"],
        "size":                 len(exercise_ids),
        "personalized_count":   len(personalized),
        "admin_fallback_count": len(admin_rows),
    }, user_id)

    return {
        "session_id": sess.data[0]["id"],
        "exercises":  exercises,
        "total":      len(exercise_ids),
    }


@user_router.post("/d1/sessions", status_code=201, responses=MAINTENANCE_RESPONSES)
async def start_d1_session(
    body: StartSessionRequest,
    authorization: str | None = Header(default=None),
):
    """
    Pick `size` D1 exercises (default 10), preferring personalized questions
    from the user's own vocab bank (Sprint 10.5 Phase 2 — user_d1_questions);
    fall back to the admin pool (vocabulary_exercises) when personalized
    stock runs short. Within each source, prefer items the user has not yet
    attempted so they get fresh practice; repeat older items when the
    unattempted pool is too thin (intended behaviour for review).

    Response includes the answer for each exercise so the frontend can grade
    locally; the backend still authoritatively grades on /attempt. Each
    exercise carries a `source` tag (`personalized` | `admin_fallback`) so
    the UI can label them distinctly.

    Sprint 10.5 Phase 2 deferred items (10.5.x):
      - 70/30 due/new split per SRS state (would need a JOIN with
        flashcard_reviews; Phase 2 just prefers all personalized items
        regardless of SRS due date)
      - Server-grade only (target_answer omitted from response) once the
        admin pool sunset begins (PHASE_D §5 local-grade pattern still in
        effect for compatibility).
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _start_d1_session_sync, auth_user["id"], authorization, body,
    )


def _get_d1_session_sync(
    user_id: str,
    authorization: str | None,
    session_id: str,
):
    _require_d1_enabled(user_id)
    sb = _user_sb(_bearer_token(authorization))

    try:
        sess = (
            sb.table("d1_sessions")
            .select("*")
            .eq("id", session_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[exercises] get_session failed: %s", e)
        raise HTTPException(500, "Could not load session.")

    if not sess.data:
        # RLS hides other users' sessions; treat as not-found from the caller's view.
        raise HTTPException(404, "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới.")

    try:
        attempts = (
            sb.table("vocabulary_exercise_attempts")
            .select("exercise_id, user_answer, is_correct, attempted_at")
            .eq("session_id", session_id)
            .order("attempted_at", desc=False)
            .execute()
        )
    except Exception as e:
        logger.error("[exercises] get_session attempts lookup failed: %s", e)
        raise HTTPException(500, "Could not load session attempts.")

    return {
        "session": sess.data[0],
        "attempts": list(attempts.data or []),
    }


@user_router.get("/d1/sessions/{session_id}")
async def get_d1_session(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Fetch a session for resume/review.  Returns the session row (RLS already
    scopes to the caller) plus any attempts already linked to it so the UI
    can pick up where it left off.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_d1_session_sync, auth_user["id"], authorization, session_id,
    )


def _complete_d1_session_sync(
    user_id: str,
    authorization: str | None,
    session_id: str,
):
    _require_d1_enabled(user_id)
    sb = _user_sb(_bearer_token(authorization))

    try:
        sess_res = (
            sb.table("d1_sessions")
            .select("id, exercise_ids, exercise_snapshot, total_count, status")
            .eq("id", session_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[exercises] complete_session fetch failed: %s", e)
        raise HTTPException(500, "Could not load session.")

    if not sess_res.data:
        raise HTTPException(404, "Không tìm thấy lượt làm này. Tải lại trang để bắt đầu lượt mới.")

    session_row = sess_res.data[0]
    exercise_ids: list[str] = list(session_row.get("exercise_ids") or [])
    total_count = session_row.get("total_count")
    if (
        not exercise_ids
        or total_count != len(exercise_ids)
        or len(set(exercise_ids)) != len(exercise_ids)
    ):
        logger.error("[exercises] corrupt session snapshot session=%s", session_id)
        raise HTTPException(500, "Session snapshot is invalid.")

    # Pull all attempts linked to this session so we can build the summary.
    try:
        att_res = (
            sb.table("vocabulary_exercise_attempts")
            .select("id, exercise_id, user_answer, is_correct, attempted_at")
            .eq("session_id", session_id)
            .order("attempted_at", desc=False)
            .execute()
        )
    except Exception as e:
        logger.error("[exercises] complete_session attempts fetch failed: %s", e)
        raise HTTPException(500, "Could not load attempts.")

    attempts_by_id: dict[str, dict] = {}
    for a in (att_res.data or []):
        # Historical clients could duplicate an attempt after a lost ACK.
        # Ordered iteration makes the latest persisted row authoritative.
        attempts_by_id[a["exercise_id"]] = a

    missing_attempt_ids = [ex_id for ex_id in exercise_ids if ex_id not in attempts_by_id]
    if missing_attempt_ids:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "session_incomplete",
                "message": "Còn câu chưa được lưu. Tải lại trang để làm nốt.",
                "missing_exercise_ids": missing_attempt_ids,
            },
        )

    # New sessions own an immutable learner-facing payload. For sessions made
    # before migration 211, reconstruct from both canonical source tables.
    snapshot = session_row.get("exercise_snapshot")
    snapshot_by_id: dict[str, dict] = {}
    if isinstance(snapshot, list):
        for item in snapshot:
            if isinstance(item, dict) and item.get("id") in exercise_ids:
                snapshot_by_id[item["id"]] = item

    unresolved = [ex_id for ex_id in exercise_ids if ex_id not in snapshot_by_id]
    if unresolved:
        try:
            ex_res = (
                sb.table("vocabulary_exercises")
                .select("id, content_payload, target_vocab_id")
                .in_("id", unresolved)
                .execute()
            )
            for r in (ex_res.data or []):
                snapshot_by_id[r["id"]] = _session_exercise_view(r)
        except Exception as e:
            logger.warning("[exercises] complete_session ex fetch failed: %s", e)

    unresolved = [ex_id for ex_id in exercise_ids if ex_id not in snapshot_by_id]
    if unresolved:
        try:
            personalized_res = (
                sb.table("user_d1_questions")
                .select("id, vocabulary_id, context_sentence, blank_position_start, "
                        "blank_position_end, target_answer, options, hint")
                .in_("id", unresolved)
                .execute()
            )
            for r in (personalized_res.data or []):
                snapshot_by_id[r["id"]] = _personalized_session_view(r)
        except Exception as e:
            logger.warning("[exercises] complete_session personalized fetch failed: %s", e)

    unresolved = [ex_id for ex_id in exercise_ids if ex_id not in snapshot_by_id]
    if unresolved:
        logger.error(
            "[exercises] session content unavailable session=%s ids=%s",
            session_id, unresolved,
        )
        raise HTTPException(500, "Could not reconstruct session content.")

    correct_items: list[dict] = []
    wrong_items: list[dict] = []

    for ex_id in exercise_ids:
        exercise = snapshot_by_id[ex_id]
        sentence = exercise.get("sentence", "")
        correct_answer = exercise.get("answer", "")
        att = attempts_by_id[ex_id]
        if att.get("is_correct"):
            correct_items.append({
                "exercise_id": ex_id,
                "sentence":    sentence,
                "answer":      correct_answer,
            })
        else:
            wrong_items.append({
                "exercise_id":    ex_id,
                "sentence":       sentence,
                "user_answer":    att.get("user_answer", ""),
                "correct_answer": correct_answer,
            })

    correct_count = len(correct_items)

    # A completion replay (for example after a committed write whose HTTP ACK
    # was lost) must be side-effect-free: preserve the original timestamp and
    # do not double-count analytics. Active sessions perform the transition
    # once; any unknown state fails closed.
    if session_row.get("status") == "active":
        try:
            updated = _service_sb().table("d1_sessions").update({
                "completed_at":  datetime.now(timezone.utc).isoformat(),
                "correct_count": correct_count,
                "status":        "completed",
            }).eq("id", session_id).eq("user_id", user_id).eq("status", "active").execute()
        except Exception as e:
            logger.error("[exercises] complete_session update failed: %s", e)
            raise HTTPException(500, "Could not persist session completion.")
        if updated.data:
            _safe_event(
                "d1_session_completed",
                {"session_id": session_id, "correct": correct_count, "total": total_count},
                user_id,
            )
        else:
            # A concurrent completion may have won after our initial SELECT.
            try:
                current = (
                    sb.table("d1_sessions")
                    .select("status")
                    .eq("id", session_id)
                    .limit(1)
                    .execute()
                )
            except Exception as e:
                logger.error("[exercises] completion race readback failed: %s", e)
                raise HTTPException(500, "Could not verify session completion.")
            if not current.data or current.data[0].get("status") != "completed":
                logger.error("[exercises] complete_session update returned no row session=%s", session_id)
                raise HTTPException(500, "Could not persist session completion.")
    elif session_row.get("status") != "completed":
        raise HTTPException(409, "Lượt làm này đã kết thúc. Tải lại trang để tiếp tục.")

    return {
        "session_id":    session_id,
        "correct_count": correct_count,
        "total_count":   total_count,
        "correct":       correct_items,
        "wrong":         wrong_items,
    }


@user_router.post("/d1/sessions/{session_id}/complete")
async def complete_d1_session(
    session_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Mark a session completed and return a per-item correct/wrong summary so
    the UI can render the results screen without making a separate request.

    Idempotent in result: calling this twice re-derives the same summary and
    persists the same canonical status/count.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _complete_d1_session_sync, auth_user["id"], authorization, session_id,
    )


# ── Admin: list ───────────────────────────────────────────────────────────────


@admin_router.get("")
async def admin_list_exercises(
    status: str = "draft",
    exercise_type: str = "D1",
    limit: int = 50,
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)

    if status not in ("draft", "published", "rejected"):
        raise HTTPException(400, "Invalid status filter.")
    if exercise_type not in ("D1", "D3"):
        raise HTTPException(400, "Invalid exercise_type.")
    limit = max(1, min(int(limit or 50), 200))

    try:
        res = await asyncio.to_thread(
            lambda: (
                supabase_admin.table("vocabulary_exercises")
                .select("id, exercise_type, content_payload, status, created_at, reviewed_at")
                .eq("status", status)
                .eq("exercise_type", exercise_type)
                .order("created_at", desc=True)
                .limit(limit)
                .execute()
            )
        )
    except Exception as e:
        logger.error("[admin/exercises] list failed: %s", e)
        raise HTTPException(500, "Could not load exercises.")

    return res.data or []


# ── Admin: status transitions ─────────────────────────────────────────────────


def _admin_set_status(exercise_id: str, new_status: str, reviewer_id: str) -> dict:
    update = {
        "status":       new_status,
        "reviewed_at":  datetime.now(timezone.utc).isoformat(),
        "reviewed_by":  reviewer_id,
    }
    try:
        res = (
            supabase_admin.table("vocabulary_exercises")
            .update(update)
            .eq("id", exercise_id)
            .execute()
        )
    except Exception as e:
        logger.error("[admin/exercises] status update failed: %s", e)
        raise HTTPException(500, "Status update failed.")

    if not res.data:
        raise HTTPException(404, "Exercise not found.")
    return res.data[0]


def _admin_set_status_and_event(
    exercise_id: str, new_status: str, action: str, reviewer_id: str,
) -> dict:
    row = _admin_set_status(exercise_id, new_status, reviewer_id)
    _safe_event("admin_exercise_reviewed", {"action": action, "exercise_id": exercise_id}, reviewer_id)
    return row


@admin_router.patch("/{exercise_id}/publish")
async def admin_publish_exercise(
    exercise_id: str,
    authorization: str | None = Header(default=None),
):
    auth_user = await require_admin(authorization)
    return await asyncio.to_thread(
        _admin_set_status_and_event, exercise_id, "published", "publish", auth_user["id"],
    )


@admin_router.patch("/{exercise_id}/reject")
async def admin_reject_exercise(
    exercise_id: str,
    authorization: str | None = Header(default=None),
):
    auth_user = await require_admin(authorization)
    return await asyncio.to_thread(
        _admin_set_status_and_event, exercise_id, "rejected", "reject", auth_user["id"],
    )


@admin_router.patch("/{exercise_id}/unpublish")
async def admin_unpublish_exercise(
    exercise_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Pull a published exercise back into draft for re-review.  Used when an
    admin spots a problem after publishing — without this, the only recovery
    path was to reject (terminal) and re-generate from scratch.
    """
    auth_user = await require_admin(authorization)
    return await asyncio.to_thread(
        _admin_set_status_and_event, exercise_id, "draft", "unpublish", auth_user["id"],
    )


def _exercise_status_row(exercise_id: str) -> list:
    return (
        supabase_admin.table("vocabulary_exercises")
        .select("id, status")
        .eq("id", exercise_id)
        .limit(1)
        .execute()
    ).data or []


@admin_router.patch("/{exercise_id}")
async def admin_edit_exercise(
    exercise_id: str,
    body: AdminPatchExerciseRequest,
    authorization: str | None = Header(default=None),
):
    """Edit content_payload while still in 'draft' / 'rejected' state."""
    await require_admin(authorization)
    if body.content_payload is None:
        raise HTTPException(400, "content_payload is required.")
    try:
        res = await asyncio.to_thread(
            lambda: (
                supabase_admin.table("vocabulary_exercises")
                .update({"content_payload": body.content_payload})
                .eq("id", exercise_id)
                # Báo cáo săn lỗi B2-03: docstring hứa chỉ sửa khi draft/rejected,
                # nhưng không có chốt ⇒ bài ĐÃ XUẤT BẢN (kể cả đáp án) bị sửa ngay
                # trên học viên. Muốn sửa thì gỡ xuất bản trước.
                .in_("status", ["draft", "rejected"])
                .execute()
            )
        )
    except Exception as e:
        logger.error("[admin/exercises] edit failed: %s", e)
        raise HTTPException(500, "Edit failed.")
    if not res.data:
        try:
            existing = await asyncio.to_thread(_exercise_status_row, exercise_id)
        except Exception as e:
            logger.error("[admin/exercises] edit status lookup failed: %s", e)
            raise HTTPException(500, "Edit failed.")
        if not existing:
            raise HTTPException(404, "Exercise not found.")
        raise HTTPException(
            409, "Bài tập đã xuất bản — gỡ xuất bản (unpublish) trước khi sửa nội dung.",
        )
    return res.data[0]


# ── Admin: bulk transitions ───────────────────────────────────────────────────


class AdminBulkActionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    ids: list[str] = Field(min_length=1, max_length=200)
    action: str  # 'publish' | 'reject'


def _admin_bulk_action_sync(ids: list[str], action: str, update: dict, admin_id: str) -> dict:
    try:
        res = (
            supabase_admin.table("vocabulary_exercises")
            .update(update)
            .in_("id", ids)
            .execute()
        )
    except Exception as e:
        logger.error("[admin/exercises] bulk action failed: %s", e)
        raise HTTPException(500, "Bulk action failed.")

    affected = len(res.data or [])
    _safe_event(
        "admin_exercise_reviewed",
        {"action": action, "bulk": True, "count": affected},
        admin_id,
    )
    return {"action": action, "affected": affected, "ids": [r["id"] for r in (res.data or [])]}


@admin_router.post("/bulk")
async def admin_bulk_action(
    body: AdminBulkActionRequest,
    authorization: str | None = Header(default=None),
):
    auth_user = await require_admin(authorization)
    if body.action not in ("publish", "reject"):
        raise HTTPException(400, "Invalid bulk action.")

    new_status = "published" if body.action == "publish" else "rejected"
    update = {
        "status":      new_status,
        "reviewed_at": datetime.now(timezone.utc).isoformat(),
        "reviewed_by": auth_user["id"],
    }

    return await asyncio.to_thread(
        _admin_bulk_action_sync, body.ids, body.action, update, auth_user["id"],
    )


# ── Admin: generate batch via Gemini ──────────────────────────────────────────


import math


def _insert_chunk_as_drafts(items: list[dict], admin_id: str) -> int:
    """Insert one chunk's worth of validated items as drafts.  Returns the
    number of rows actually written.  A DB error is logged and re-raised so
    the surrounding generate_d1_exercises loop can move on to the next chunk."""
    if not items:
        return 0
    rows = [
        {
            "exercise_type":   "D1",
            "status":          "draft",
            "content_payload": item,
            "created_by":      admin_id,
        }
        for item in items
    ]
    supabase_admin.table("vocabulary_exercises").insert(rows).execute()
    logger.info(
        "[admin/exercises] chunk insert: +%d drafts (admin=%s)", len(rows), admin_id,
    )
    return len(rows)


def _generate_and_insert_batch(words: list[str], count: int, admin_id: str) -> dict:
    """
    Drive chunked generation and incremental insert.  Returns a stats dict
    used by the endpoint's response body:

        {
          "inserted_count":  total rows actually written,
          "total_chunks":    chunks attempted,
          "successful_chunks": chunks that returned ≥1 validated item,
          "failed_chunks":   chunks that raised GeminiBatchError,
        }

    Propagates GeminiBatchError ONLY when every chunk fails (the
    "all chunks failed" case from generate_d1_exercises).
    """
    inserted_count = 0
    successful_chunks = 0

    def _on_chunk(items: list[dict]) -> None:
        nonlocal inserted_count, successful_chunks
        n = _insert_chunk_as_drafts(items, admin_id)
        inserted_count += n
        if n > 0:
            successful_chunks += 1

    # generate_d1_exercises does the chunking; the callback persists per chunk.
    # Its return value is the aggregated list, but we don't need it here —
    # the callback already inserted every successful chunk.
    items = generate_d1_exercises(words, count=count, on_chunk_validated=_on_chunk)

    # Compute total/failed chunks from the same shape generate_d1_exercises uses.
    word_count_clamped = max(1, min(count, len(words), 100))
    total_chunks = max(1, math.ceil(word_count_clamped / 10))  # CHUNK_SIZE=10
    failed_chunks = total_chunks - successful_chunks

    logger.info(
        "[admin/exercises] batch summary: inserted=%d, chunks ok=%d/%d, items_returned=%d (admin=%s)",
        inserted_count, successful_chunks, total_chunks, len(items), admin_id,
    )
    return {
        "inserted_count":    inserted_count,
        "total_chunks":      total_chunks,
        "successful_chunks": successful_chunks,
        "failed_chunks":     failed_chunks,
    }


@admin_router.post("/d1/generate-batch", status_code=202)
async def admin_generate_d1_batch(
    body: AdminGenerateBatchRequest,
    authorization: str | None = Header(default=None),
):
    """
    Synchronous + chunked.  Generate in groups of 10 (services.d1_content_gen
    .CHUNK_SIZE) so each Gemini call stays well under its truncation limit,
    and persist drafts incrementally so a failure in chunk N doesn't lose
    chunks 1..N-1.  100 words → 10 chunks → ~120s max, well within Railway's
    response timeout.

    Response shape:
      All chunks ok      → 202, status='completed',  total_chunks==successful_chunks
      Some chunks fail   → 202, status='partial',    failed_chunks > 0
      Every chunk fails  → 502, GeminiBatchError detail (existing api.js path)
    """
    auth_user = await require_admin(authorization)
    if not body.words:
        raise HTTPException(400, "Provide at least one word.")

    # Cost estimate per docs/history/root/PHASE_D_V3_PLAN.md §19: ~$0.0005 / item for Gemini Flash.
    estimated_cost_usd = round(0.0005 * body.count, 4)
    job_id = str(uuid.uuid4())

    logger.info(
        "[admin/exercises] start batch job=%s admin=%s words=%d count=%d",
        job_id, auth_user["id"], len(body.words), body.count,
    )

    try:
        stats = await asyncio.to_thread(
            _generate_and_insert_batch, body.words, body.count, auth_user["id"],
        )
    except GeminiBatchError as e:
        logger.error("[admin/exercises] batch job=%s FAILED: %s", job_id, e, exc_info=True)
        raise HTTPException(
            status_code=502,
            detail="Không tạo được bài tập. Vui lòng thử lại.",
        ) from None
    except HTTPException:
        # AI_KILL_SWITCH refusal: keep its 503 and "paused" message.
        raise
    except Exception as e:
        logger.error("[admin/exercises] batch job=%s unexpected error: %s", job_id, e, exc_info=True)
        raise HTTPException(
            status_code=500,
            detail="Không lưu được lô bài tập. Vui lòng thử lại.",
        ) from None

    inserted = stats["inserted_count"]
    failed_chunks = stats["failed_chunks"]
    total_chunks = stats["total_chunks"]
    successful_chunks = stats["successful_chunks"]

    if failed_chunks == 0:
        status = "completed"
        message = f"{inserted} draft(s) inserted across {total_chunks} chunk(s)."
    else:
        status = "partial"
        message = (
            f"{inserted} draft(s) inserted across {successful_chunks}/{total_chunks} "
            f"chunk(s); {failed_chunks} chunk(s) failed (see server logs)."
        )

    return {
        "job_id":             job_id,
        "status":             status,
        "inserted_count":     inserted,
        "requested_count":    body.count,
        "word_count":         len(body.words),
        "total_chunks":       total_chunks,
        "successful_chunks":  successful_chunks,
        "failed_chunks":      failed_chunks,
        "estimated_cost_usd": estimated_cost_usd,
        "message":            message,
    }
