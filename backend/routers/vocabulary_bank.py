"""
routers/vocabulary_bank.py — Phase B: Personal Vocab Bank API

All endpoints require Auth (JWT Bearer).
Feature flag check: VOCAB_BANK_FEATURE_FLAG_ENABLED env var + users.feature_flags.vocab_enabled.
Prefix: /api/vocabulary/bank
"""

import asyncio
import contextlib
import csv
import hashlib
import io
import logging
import threading
from collections.abc import Sequence
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict
from supabase import create_client

from config import settings
from database import supabase_admin, user_client_options
from routers.auth import get_supabase_user
from services.analytics import fire_event
from services.d1_question_generator import generate_d1_question
from services.feature_flags import is_vocab_bank_enabled
from services.mastery import (
    MASTERED_MIN_INTERVAL_DAYS,
    MASTERED_MIN_REVIEW_COUNT,
    derive_mastery_status,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/vocabulary/bank", tags=["vocabulary-bank"])


# ── Per-user mutation lock (self-cleaning refcount, mirrors auth._claim_followup_lock) ──

_vocab_user_locks_guard = threading.Lock()
_vocab_user_locks: dict[str, tuple[threading.Lock, int]] = {}


@contextlib.contextmanager
def _vocab_user_lock(user_id: str):
    key = str(user_id)
    with _vocab_user_locks_guard:
        lock, waiters = _vocab_user_locks.get(key, (threading.Lock(), 0))
        _vocab_user_locks[key] = (lock, waiters + 1)
    lock.acquire()
    try:
        yield
    finally:
        lock.release()
        with _vocab_user_locks_guard:
            cur_lock, cur_waiters = _vocab_user_locks[key]
            if cur_waiters <= 1:
                _vocab_user_locks.pop(key, None)
            else:
                _vocab_user_locks[key] = (cur_lock, cur_waiters - 1)


# ── User-scoped Supabase client (enforces RLS) ────────────────────────────────

def _user_sb(token: str):
    """Return a Supabase client scoped to the user's JWT so RLS is enforced."""
    client = create_client(settings.SUPABASE_URL, settings.SUPABASE_ANON_KEY, options=user_client_options())
    client.postgrest.auth(token)
    return client


def _token_from_header(authorization: str | None) -> str:
    if not authorization:
        raise HTTPException(401, "Missing Authorization header")
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(401, "Invalid Authorization header")
    return parts[1]


# ── Feature flag check ────────────────────────────────────────────────────────

def _vocab_bank_enabled(user_id: str) -> bool:
    return is_vocab_bank_enabled(user_id, settings.VOCAB_BANK_FEATURE_FLAG_ENABLED)


async def _require_auth(authorization: str | None) -> dict:
    user = await get_supabase_user(authorization)
    return user


# ── Pydantic schemas ──────────────────────────────────────────────────────────

class VocabManualAddRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    headword: str
    context_sentence: str | None = None
    definition_vi: str | None = None
    category: str | None = None


class VocabUpdateStatusRequest(BaseModel):
    """Sprint 10.2 — PATCH /{vocab_id} body changed from a status enum
    to a boolean toggle. The handler writes to flashcard_reviews (SRS
    state); Sprint 10.6 (migration 055) dropped the mastery_status
    column entirely so writes go to flashcard_reviews exclusively.
    Naming the field `mastered` (verb-state, not noun-status) nudges
    callers toward thinking of it as an SRS write."""

    model_config = ConfigDict(extra="ignore")

    mastered: bool


class VocabPendingBulkConfirmRequest(BaseModel):
    """Sprint 10.4 — body for POST /pending/bulk-confirm. Andy Q4
    locked "Keep all" as the only batch action — no Drop all — so the
    request shape is just a list of IDs to confirm. The handler
    scopes by user_id, so a forged list of foreign IDs simply doesn't
    match and the response carries an empty `confirmed` array."""

    model_config = ConfigDict(extra="ignore")

    ids: list[str]


class VocabFPReportRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    reason: str | None = None


# ── Analytics helper ──────────────────────────────────────────────────────────

def _fire_event(event_name: str, event_data: dict, user_id: str) -> None:
    fire_event(event_name, event_data, user_id)


# ── Sprint 10.7 — D1 question cascade on archive/restore ──────────────────────
#
# Every site that flips `user_vocabulary.is_archived` MUST also flip the
# matching `user_d1_questions.is_active` so the session endpoint can
# never serve a question whose source vocab is archived. The session
# endpoint also re-filters defensively (routers/exercises.py — belt +
# suspenders) so a cascade miss surfaces as zero-result, not a broken
# card.
#
# Idempotent — calling with a vocab_id that has no questions or whose
# questions are already in the target state is a no-op. Errors are
# logged at WARN and swallowed: cascade is best-effort, the primary
# archive write must still succeed visibly to the caller.

def _cascade_d1_questions_is_active(sb, vocab_id: str, *, is_active: bool) -> None:
    """Flip `user_d1_questions.is_active` for every row owned by
    `vocab_id`. RLS scopes the UPDATE to the caller's rows."""
    try:
        sb.table("user_d1_questions").update(
            {"is_active": is_active}
        ).eq("vocabulary_id", vocab_id).execute()
    except Exception as e:  # noqa: BLE001 — cascade is best-effort
        logger.warning(
            "[vocabulary_bank] cascade d1_questions is_active=%s failed for vocab_id=%s: %s",
            is_active, vocab_id, e,
        )


# ── Sprint 10.2 — Mastery-SRS derivation helpers ──────────────────────────────

_VOCAB_PAGE_SIZE = 1000
_VOCAB_MAX_PAGES = 20
_SRS_IN_CHUNK_SIZE = 100
_SRS_SELECT_COLS = (
    "vocabulary_id, interval_days, lapse_count, review_count, "
    "ease_factor, next_review_at, last_reviewed_at"
)


def _paged_fetch(build_query, *, label: str, user_id: str) -> list[dict]:
    """Page through a PostgREST query in `_VOCAB_PAGE_SIZE` slices up to
    `_VOCAB_MAX_PAGES`, logging a warning if the page cap is reached."""
    rows: list[dict] = []
    for page in range(_VOCAB_MAX_PAGES):
        start = page * _VOCAB_PAGE_SIZE
        end = start + _VOCAB_PAGE_SIZE - 1
        result = build_query().range(start, end).execute()
        batch = list(getattr(result, "data", None) or [])
        rows.extend(batch)
        if len(batch) < _VOCAB_PAGE_SIZE:
            return rows
    logger.warning(
        "[vocabulary_bank] %s hit %s-page cap (%s rows) for user_id=%s",
        label, _VOCAB_MAX_PAGES, _VOCAB_MAX_PAGES * _VOCAB_PAGE_SIZE, user_id,
    )
    return rows


def _fetch_vocab_rows(sb, user_id: str, source_type: str | None) -> list[dict]:
    """Fetch active bank rows for `user_id` across 1000-row PostgREST pages."""
    def _build():
        query = (
            sb.table("user_vocabulary")
            .select("*")
            .eq("user_id", user_id)
            .eq("is_archived", False)
            .eq("is_skipped", False)  # PR-A: triage skips hide everywhere
            .eq("is_pending", False)  # Sprint 10.4: pending items live behind /pending
        )
        # Sprint 10.2 — `status` filter is honoured AFTER deriving mastery
        # from SRS (the column on disk may be stale during the deprecation
        # window). Filtering at the DB level on a deprecated column would
        # silently drop rows whose SRS state disagrees with the column.
        if source_type:
            query = query.eq("source_type", source_type)
        else:
            # Sprint 10.1.5 — default-exclude needs_review from the main bank.
            # The dedicated GET /needs-review endpoint surfaces those items
            # on a separate "Needs Review" tab. When the caller passes an
            # explicit source_type the filter is honoured (admins / tests
            # can still inspect needs_review rows via ?source_type=needs_review).
            query = query.neq("source_type", "needs_review")
        return query.order("created_at", desc=True).order("id", desc=True)

    return _paged_fetch(_build, label="list_vocab", user_id=user_id)


def _fetch_srs_lookup(
    sb,
    user_id: str,
    vocabulary_ids: Sequence[str] | None = None,
) -> dict:
    """Return a {vocabulary_id: srs_row} dict for flashcard_reviews rows owned
    by `user_id`, scoped to `vocabulary_ids` when provided or paged to avoid
    PostgREST's 1000-row cap for full-bank reads.

    Caller passes the user-scoped Supabase client so RLS gates the
    query — a malicious caller can't trick us into leaking another
    user's review state.
    """
    if vocabulary_ids is not None:
        target_ids = list(dict.fromkeys(vid for vid in vocabulary_ids if vid))
        if not target_ids:
            return {}
        if len(target_ids) == 1:
            result = (
                sb.table("flashcard_reviews")
                .select(_SRS_SELECT_COLS)
                .eq("user_id", user_id)
                .eq("vocabulary_id", target_ids[0])
                .limit(1)
                .execute()
            )
            rows = list(getattr(result, "data", None) or [])
            return {row["vocabulary_id"]: row for row in rows}
        if len(target_ids) <= _VOCAB_PAGE_SIZE:
            first_query = (
                sb.table("flashcard_reviews")
                .select(_SRS_SELECT_COLS)
                .eq("user_id", user_id)
            )
            if hasattr(first_query, "in_"):
                rows: list[dict] = []
                for start in range(0, len(target_ids), _SRS_IN_CHUNK_SIZE):
                    chunk = target_ids[start : start + _SRS_IN_CHUNK_SIZE]
                    query = (
                        first_query
                        if start == 0
                        else sb.table("flashcard_reviews")
                        .select(_SRS_SELECT_COLS)
                        .eq("user_id", user_id)
                    )
                    res = query.in_("vocabulary_id", chunk).execute()
                    rows.extend(list(getattr(res, "data", None) or []))
                return {row["vocabulary_id"]: row for row in rows}

    def _build():
        return (
            sb.table("flashcard_reviews")
            .select(_SRS_SELECT_COLS)
            .eq("user_id", user_id)
            .order("vocabulary_id")
            .order("id")
        )

    rows = _paged_fetch(_build, label="_fetch_srs_lookup", user_id=user_id)
    return {row["vocabulary_id"]: row for row in rows}


def _apply_derived_mastery(rows: list[dict], srs_lookup: dict) -> list[dict]:
    """Mutate each row's `mastery_status` to the derived value. The
    column on disk may be stale during the Sprint 10.2 deprecation
    window — the response shape always reflects current SRS state."""
    for row in rows:
        srs = srs_lookup.get(row.get("id"))
        row["mastery_status"] = derive_mastery_status(srs)
    return rows


# ── GET / — List ──────────────────────────────────────────────────────────────

def _list_vocab_sync(
    user_id: str,
    authorization: str | None,
    status: str | None,
    source_type: str | None,
):
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    rows = _fetch_vocab_rows(sb, user_id, source_type)

    # Sprint 10.2 — derive mastery from flashcard_reviews across all pages.
    srs_lookup = _fetch_srs_lookup(sb, user_id)
    rows = _apply_derived_mastery(rows, srs_lookup)

    if status:
        rows = [r for r in rows if r.get("mastery_status") == status]

    _fire_event("vocab_bank_viewed", {"source": "api"}, user_id)
    return rows


@router.get("/")
async def list_vocab(
    status: str | None = None,
    source_type: str | None = None,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _list_vocab_sync, user["id"], authorization, status, source_type,
    )


# ── GET /needs-review — Sprint 10.1.5 dedicated Needs Review surface ──────────

# Sprint 10.1.5 — separates "items the learner used correctly" (main vocab
# bank) from "items flagged by Claude as misused / non-standard" (this
# endpoint). The two surfaces serve different pedagogical purposes:
# main bank rewards correct usage and seeds flashcards; Needs Review is
# a learning-from-mistakes triage list with the AI's suggestion attached.
#
# Sprint 6.0 archived needs_review entirely; Sprint 10.1.5 reverses that
# archival via re-enabling persistence in routers/grading.py and routing
# the items here instead of letting them pollute the main bank.
def _load_needs_review(sb, user_id: str) -> list[dict]:
    def _build():
        return (
            sb.table("user_vocabulary")
            .select("*")
            .eq("user_id", user_id)
            .eq("source_type", "needs_review")
            .eq("is_archived", False)
            .eq("is_skipped", False)
            .eq("is_pending", False)  # Sprint 10.4
            .order("created_at", desc=True)
            .order("id", desc=True)
        )

    rows = _paged_fetch(_build, label="list_needs_review", user_id=user_id)
    srs_lookup = _fetch_srs_lookup(sb, user_id, [r["id"] for r in rows if r.get("id")])
    return _apply_derived_mastery(rows, srs_lookup)


def _list_needs_review_sync(user_id: str, authorization: str | None):
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)
    rows = _load_needs_review(sb, user_id)

    _fire_event("vocab_needs_review_viewed", {"source": "api"}, user_id)
    return rows


@router.get("/needs-review")
async def list_needs_review(authorization: str | None = Header(default=None)):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_list_needs_review_sync, user["id"], authorization)


# ── Sprint 10.4 — Pending capture confirmation endpoints ─────────────────────
#
# The capture pipeline (routers/grading.py) writes new rows with
# is_pending=true; they're invisible to the bank GET / stats / flashcards
# until the user confirms via result.html. These four endpoints power
# that confirmation surface:
#
#   GET    /pending                  — list pending items (lazy 24h cleanup)
#   POST   /pending/{id}/confirm     — flip is_pending=false
#   POST   /pending/{id}/drop        — soft-delete (is_archived=true)
#   POST   /pending/bulk-confirm     — "Keep all" button
#
# Andy Q3 lock: items older than 24h auto-commit. No background scheduler
# exists, so cleanup runs lazily inside GET /pending — the cost is one
# extra UPDATE per GET when stale items exist (negligible) and the only
# observable lag is that a user who never visits the pending page leaves
# items pending forever. Daily-active users are unaffected.
#
# Order note: these endpoints register BEFORE /{vocab_id} (the bank
# detail GET) so FastAPI matches the literal "pending" prefix first.
# A reordering refactor must preserve this — otherwise GET /pending
# starts hitting get_vocab_detail with vocab_id="pending".


_PENDING_AUTO_COMMIT_HOURS = 24


def _auto_commit_stale_pending(sb, user_id: str) -> int:
    """Sprint 10.4 — lazy cleanup. Flip is_pending=false on any row
    where pending_created_at is older than the cutoff. Runs at the top
    of GET /pending so the returned list never includes a stale row.

    Returns the number of rows auto-committed (useful for tests).
    Fail-soft: any Supabase error is logged WARN and returns 0 —
    the GET still serves the un-cleaned list (worst case: a stale
    pending item shows up, user clicks Keep, becomes confirmed
    explicitly).
    """
    cutoff = (
        datetime.now(timezone.utc)
        - timedelta(hours=_PENDING_AUTO_COMMIT_HOURS)
    ).isoformat()
    try:
        result = (
            sb.table("user_vocabulary")
            .update({"is_pending": False, "pending_created_at": None})
            .eq("user_id", user_id)
            .eq("is_pending", True)
            .lt("pending_created_at", cutoff)
            .execute()
        )
        return len(result.data or [])
    except Exception as e:
        logger.warning(
            "[vocab_bank] auto-commit cleanup failed for user_id=%s: %s",
            user_id, e,
        )
        return 0


def _list_pending_sync(user_id: str, authorization: str | None):
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    # Lazy cleanup first — any row > 24h pending flips to confirmed.
    _auto_commit_stale_pending(sb, user_id)

    result = (
        sb.table("user_vocabulary")
        .select("*")
        .eq("user_id", user_id)
        .eq("is_pending", True)
        .eq("is_archived", False)
        .order("pending_created_at", desc=True)
        .execute()
    )

    _fire_event("vocab_pending_viewed", {"source": "api"}, user_id)
    return result.data or []


@router.get("/pending")
async def list_pending(authorization: str | None = Header(default=None)):
    """Return the user's pending captures, newest first.

    Runs the 24h auto-commit cleanup BEFORE the SELECT so stale items
    never appear in the response (and they don't double-render in the
    pending panel after a user has been away for >24h)."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_list_pending_sync, user["id"], authorization)


# ── Sprint 10.5 — D1 question pre-compute (BackgroundTask) ────────────────────
#
# When a user confirms a pending vocab capture (single or bulk), schedule
# a BackgroundTask that calls d1_question_generator.generate_d1_question
# and INSERTs the result into user_d1_questions. Trade-off (Andy Q1 lock):
# ~46KB storage per active user vs. zero per-exercise latency at D1 fetch
# time. Failure modes (AI down, JSON malformed) are fully fail-soft — the
# confirm path returns success even if generation fails; the backfill
# script (scripts/backfill_d1_questions.py) picks up the slack on the
# next run.

def _run_d1_generation_for_vocab(vocab_id: str) -> None:
    """Background-task body — fetch the vocab row via the service-role
    client, call the generator, INSERT the question. Idempotent: the
    UNIQUE (user_id, vocabulary_id, context_sentence) constraint guards
    against double-inserts when this fires twice for the same vocab."""
    try:
        row_res = (
            supabase_admin.table("user_vocabulary")
            .select(
                "id, user_id, headword, lemma, surface_form, "
                "definition_en, definition_vi, pos, "
                "context_sentence, evidence_substring, is_archived, is_pending"
            )
            .eq("id", vocab_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.warning(
            "[vocab-bank] D1 question generation: vocab lookup failed for vocab_id=%s: %s",
            vocab_id, e,
        )
        return

    rows = row_res.data or []
    if not rows:
        logger.info(
            "[vocab-bank] D1 question generation: vocab_id=%s not found (deleted?)",
            vocab_id,
        )
        return

    vocab_row = rows[0]
    if vocab_row.get("is_archived") or vocab_row.get("is_pending"):
        # Defensive: don't generate questions for archived items or
        # rows that somehow flipped back to pending between schedule
        # and run. Stale schedule, skip silently.
        return

    question = generate_d1_question(vocab_row)
    if not question:
        logger.warning(
            "[vocab-bank] D1 question generation produced no payload for vocab_id=%s",
            vocab_id,
        )
        return

    try:
        supabase_admin.table("user_d1_questions").insert({
            "user_id":                   vocab_row["user_id"],
            "vocabulary_id":             vocab_row["id"],
            "context_sentence":          question["context_sentence"],
            "blank_position_start":      question["blank_position_start"],
            "blank_position_end":        question["blank_position_end"],
            "target_answer":             question["target_answer"],
            # Sprint 10.5 Phase 2 — MCQ options. Haiku/Gemini paths
            # carry a 4-element shuffled array; evidence fallback
            # returns [] for the Phase 2 backfill script to fill.
            "options":                   question.get("options", []),
            "acceptable_variants":       question["acceptable_variants"],
            "hint":                      question["hint"],
            "source_evidence_substring": question.get("source_evidence_substring"),
            "generated_by":              question["generated_by"],
        }).execute()
        logger.info(
            "[vocab-bank] D1 question generated (%s) for vocab_id=%s",
            question["generated_by"], vocab_id,
        )
    except Exception as e:
        # UNIQUE-violation expected on re-run; log at debug, not warning.
        # Other failures (RLS, network) deserve a warning.
        msg = str(e).lower()
        if "duplicate" in msg or "unique" in msg:
            logger.debug(
                "[vocab-bank] D1 question already exists for vocab_id=%s — dedup hit",
                vocab_id,
            )
        else:
            logger.warning(
                "[vocab-bank] D1 question insert failed for vocab_id=%s: %s",
                vocab_id, e,
            )


def _confirm_pending_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Ownership + pending gate — 404 if the row isn't owned by the
        # caller OR isn't currently pending. The pending check prevents a
        # double-confirm from racing the auto-commit cleanup.
        existing = (
            sb.table("user_vocabulary")
            .select("id")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", True)
            .limit(1)
            .execute()
        )
        if not existing.data:
            raise HTTPException(404, "Pending vocab entry not found")

        updated = (
            sb.table("user_vocabulary")
            .update({
                "is_pending": False,
                "pending_created_at": None,
            })
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", True)
            .execute()
        )
        if not updated.data:
            raise HTTPException(404, "Pending vocab entry not found")

    _fire_event("vocab_pending_confirmed", {"vocab_id": vocab_id}, user_id)
    return {"ok": True, "vocab_id": vocab_id}


@router.post("/pending/{vocab_id}/confirm")
async def confirm_pending(
    vocab_id: str,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """Flip a single pending item to confirmed (visible in the bank).

    Sprint 10.5 — on success, schedule D1 question generation as a
    BackgroundTask. Fail-soft: the confirm response carries success
    regardless of generation outcome (the script backfill_d1_questions
    picks up any misses on next run)."""
    user = await _require_auth(authorization)
    result = await asyncio.to_thread(_confirm_pending_sync, user["id"], authorization, vocab_id)

    # Sprint 10.5 — schedule D1 question generation after the response is
    # returned. BackgroundTasks runs in the same process post-response so
    # no extra infra is needed; AI latency (~1–3s) is hidden from the
    # caller. If the task raises, FastAPI catches it — the user sees no
    # error.
    background_tasks.add_task(_run_d1_generation_for_vocab, vocab_id)
    return result


def _drop_pending_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        existing = (
            sb.table("user_vocabulary")
            .select("id")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", True)
            .limit(1)
            .execute()
        )
        if not existing.data:
            raise HTTPException(404, "Pending vocab entry not found")

        # Archive AND clear pending flags so the row exits both surfaces
        # in one write. is_pending stays true would leave a phantom row
        # invisible everywhere; flipping it false plus is_archived=true
        # is the clean exit.
        updated = (
            sb.table("user_vocabulary")
            .update({
                "is_archived": True,
                "is_pending": False,
                "pending_created_at": None,
            })
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", True)
            .execute()
        )
        if not updated.data:
            raise HTTPException(404, "Pending vocab entry not found")

        # Sprint 10.7 — cascade to associated D1 questions. A pending row
        # shouldn't have D1 questions yet (Phase 1 generation runs on
        # confirm, not on capture) but the cascade is cheap + idempotent.
        _cascade_d1_questions_is_active(sb, vocab_id, is_active=False)

    _fire_event("vocab_pending_dropped", {"vocab_id": vocab_id}, user_id)
    return {"ok": True, "vocab_id": vocab_id}


@router.post("/pending/{vocab_id}/drop")
async def drop_pending(
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    """Soft-delete a pending item (is_archived=true). Sprint 10.4
    pattern: drop = archive, consistent with the existing needs-review
    /skip flow. Preserves the row for analytics + an eventual undo path
    via the existing POST /{id}/restore endpoint."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_drop_pending_sync, user["id"], authorization, vocab_id)


def _bulk_confirm_pending_sync(
    user_id: str,
    authorization: str | None,
    body: VocabPendingBulkConfirmRequest,
) -> list[str]:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    ids = [i for i in (body.ids or []) if isinstance(i, str) and i]
    if not ids:
        return []

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    result = (
        sb.table("user_vocabulary")
        .update({"is_pending": False, "pending_created_at": None})
        .eq("user_id", user_id)
        .eq("is_pending", True)
        .in_("id", ids)
        .execute()
    )
    confirmed_ids = [r["id"] for r in (result.data or []) if r.get("id")]

    _fire_event(
        "vocab_pending_bulk_confirmed",
        {"count": len(confirmed_ids)},
        user_id,
    )
    return confirmed_ids


@router.post("/pending/bulk-confirm")
async def bulk_confirm_pending(
    body: VocabPendingBulkConfirmRequest,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """Sprint 10.4 — "Giữ tất cả" button. Andy Q4 locked: this is the
    only batch action (no Drop all). Validates ownership via the
    user_id filter on the UPDATE; foreign IDs in the payload simply
    don't match and aren't included in the response.

    Sprint 10.5 — schedules one D1 question generation per confirmed
    vocab as a BackgroundTask. The tasks run sequentially after the
    response (FastAPI BackgroundTasks default), so N confirmed items
    means N × ~1–3s post-response work — invisible to the caller."""
    user = await _require_auth(authorization)
    confirmed_ids = await asyncio.to_thread(
        _bulk_confirm_pending_sync, user["id"], authorization, body,
    )

    # Sprint 10.5 — one generation task per confirmed vocab.
    for vocab_id in confirmed_ids:
        background_tasks.add_task(_run_d1_generation_for_vocab, vocab_id)
    return {"ok": True, "confirmed": confirmed_ids}


# ── POST /{vocab_id}/restore — Sprint 10.1.5 un-archive a soft-deleted row ────

def _restore_vocab_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        existing = (
            sb.table("user_vocabulary")
            .select("id, is_archived")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        if not existing.data[0].get("is_archived"):
            # Idempotent: restoring an already-alive row is a no-op success.
            return {"ok": True, "vocab_id": vocab_id, "already_alive": True}

        updated = (
            sb.table("user_vocabulary")
            .update({"is_archived": False})
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_archived", True)
            .execute()
        )
        if not updated.data:
            return {"ok": True, "vocab_id": vocab_id, "already_alive": True}

        # Sprint 10.7 — reverse cascade: reactivate associated D1 questions
        # so the user can practise the restored vocab again.
        _cascade_d1_questions_is_active(sb, vocab_id, is_active=True)

    _fire_event("vocab_restored", {"vocab_id": vocab_id}, user_id)
    return {"ok": True, "vocab_id": vocab_id}


# Soft-delete contract: DELETE /{vocab_id} sets is_archived=true; this
# endpoint flips it back to false. Owner-only; no source_type gate (a
# user may want to restore something they archived accidentally,
# regardless of which surface it came from).
@router.post("/{vocab_id}/restore")
async def restore_vocab(
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_restore_vocab_sync, user["id"], authorization, vocab_id)


# ── GET /stats ────────────────────────────────────────────────────────────────

def _load_vocab_stats(sb, user_id: str) -> dict[str, int]:
    def _build():
        return (
            sb.table("user_vocabulary")
            .select("id")
            .eq("user_id", user_id)
            .eq("is_archived", False)
            .eq("is_skipped", False)  # PR-A: skipped rows don't count anywhere
            .eq("is_pending", False)  # Sprint 10.4: pending items count as "not yet in bank"
            .order("id")
        )

    vocab_rows = _paged_fetch(_build, label="get_vocab_stats", user_id=user_id)
    total = len(vocab_rows)
    if total == 0:
        return {"total": 0, "learning": 0, "mastered": 0}

    vocab_ids = [r["id"] for r in vocab_rows if r.get("id")]
    srs_lookup = _fetch_srs_lookup(
        sb,
        user_id,
        vocab_ids if len(vocab_ids) <= _SRS_IN_CHUNK_SIZE else None,
    )
    mastered = sum(
        1 for r in vocab_rows
        if derive_mastery_status(srs_lookup.get(r["id"])) == "mastered"
    )
    return {"total": total, "learning": total - mastered, "mastered": mastered}


def _get_vocab_stats_sync(user_id: str, authorization: str | None) -> dict[str, int]:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    # Sprint 10.2 — counters must reflect SRS-derived mastery, not the
    # deprecated column. Same pattern as the list endpoint: one query
    # for vocab rows, one for SRS rows, derive in Python. Keeps the
    # stats card on home.html consistent with what the bank list shows.
    token = _token_from_header(authorization)
    sb = _user_sb(token)
    return _load_vocab_stats(sb, user_id)


@router.get("/stats")
async def get_vocab_stats(authorization: str | None = Header(default=None)):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_get_vocab_stats_sync, user["id"], authorization)


# ── GET /recent — Items from a specific session ───────────────────────────────

def _load_recent_vocab(sb, user_id: str, session_id: str) -> list[dict]:
    def _build():
        return (
            sb.table("user_vocabulary")
            .select("id, headword, source_type")
            .eq("user_id", user_id)
            .eq("session_id", session_id)
            .eq("is_archived", False)
            .eq("is_skipped", False)  # PR-A: skipped vocab hidden from session lookups too
            .eq("is_pending", False)  # Sprint 10.4: pending items hidden from session lookups
            .order("created_at", desc=False)
            .order("id", desc=False)
        )

    rows = _paged_fetch(_build, label="get_recent_vocab", user_id=user_id)
    srs_lookup = _fetch_srs_lookup(sb, user_id, [r["id"] for r in rows if r.get("id")])
    return _apply_derived_mastery(rows, srs_lookup)


def _get_recent_vocab_sync(
    user_id: str,
    authorization: str | None,
    session_id: str | None,
) -> list[dict]:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    if not session_id:
        raise HTTPException(422, "session_id query parameter is required")

    token = _token_from_header(authorization)
    sb = _user_sb(token)
    return _load_recent_vocab(sb, user_id, session_id)


@router.get("/recent")
async def get_recent_vocab(
    session_id: str | None = None,
    authorization: str | None = Header(default=None),
):
    """Return vocab items added from a specific session (for toast notification)."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _get_recent_vocab_sync, user["id"], authorization, session_id,
    )


# ── GET /recent-updates — Aggregate of recent vocab events ───────────────────
#
# Powers the dashboard "Cập nhật từ vựng gần đây" widget.  Returns recent
# additions grouped by session so a single practice extraction shows up as
# one event with N words instead of N separate cards.  Uncategorized rows
# (manual adds, legacy rows without session_id) are bucketed together.
#
# Registered BEFORE `/{vocab_id}` for the same reason as `/export` — FastAPI
# matches routes in registration order and the path param would otherwise
# swallow the literal path.


def _get_recent_vocab_updates_sync(
    user_id: str,
    authorization: str | None,
    limit: int,
) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    # Pull more rows than the event limit so multi-session days still produce
    # `limit` distinct events after grouping.  RLS scopes to caller via JWT.
    fetch_n = max(limit * 5, 50)
    result = (
        _user_sb(token).table("user_vocabulary")
        .select("id, headword, source_type, session_id, created_at")
        .eq("user_id", user_id)
        .eq("is_archived", False)
        .eq("is_skipped", False)  # PR-A: skipped rows don't appear in dashboard widget
        .eq("is_pending", False)  # Sprint 10.4: pending rows don't appear in dashboard widget
        .order("created_at", desc=True)
        .limit(fetch_n)
        .execute()
    )
    rows = result.data or []

    # Group by session_id; rows without a session collapse into a single
    # "manual" bucket so the widget doesn't render one event per loose row.
    groups: dict[str, list[dict]] = {}
    for row in rows:
        key = row.get("session_id") or "__manual__"
        groups.setdefault(key, []).append(row)

    events: list[dict] = []
    for key, group in groups.items():
        events.append({
            "type": "extraction",
            "session_id": None if key == "__manual__" else key,
            "vocab_count": len(group),
            "vocab_preview": [v.get("headword") for v in group[:3] if v.get("headword")],
            "timestamp": max(v.get("created_at") for v in group if v.get("created_at")),
        })

    events.sort(key=lambda e: e["timestamp"] or "", reverse=True)
    return {"events": events[:limit]}


@router.get("/recent-updates")
async def get_recent_vocab_updates(
    limit: int = Query(10, ge=1, le=50),
    authorization: str | None = Header(default=None),
):
    """Recent vocab events grouped by session for the dashboard widget."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _get_recent_vocab_updates_sync, user["id"], authorization, limit,
    )


# ── GET /export — User-initiated full backup as CSV or JSON ───────────────────
#
# Phase 2.5 — UX self-service export.  Returns *every* vocab row owned by the
# caller, including archived rows (a backup should be lossless).  RLS is
# enforced through `_user_sb(token)`.
#
# IMPORTANT: this route is registered BEFORE `/{vocab_id}` on purpose — FastAPI
# matches in registration order and `/{vocab_id}` would happily swallow
# `/export` as a fake UUID, dispatching it to the detail handler instead.

_EXPORT_COLUMNS = (
    "headword",
    "definition_vi",
    "definition_en",
    "ipa",
    "example_sentence",
    "context_sentence",
    "category",
    "topic",
    "source_type",
    "is_archived",
    "created_at",
)


def _export_filename(fmt: str) -> str:
    return f"vocab_export_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M')}.{fmt}"


_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")


def _csv_safe_cell(value: object) -> object:
    if value is None:
        return ""
    if isinstance(value, str) and value.startswith(_CSV_FORMULA_PREFIXES):
        return f"'{value}"
    return value


def _rows_to_csv_text(rows: list[dict]) -> str:
    """Serialize rows to a UTF-8 CSV string with a leading BOM.

    The BOM gets Excel to render Vietnamese diacritics correctly when the
    user double-clicks the file.  Without it, Excel reads the bytes as
    Windows-1252 and mangles every đ/ô/ư.
    """
    buf = io.StringIO()
    buf.write("\ufeff")  # UTF-8 BOM for Excel
    writer = csv.DictWriter(buf, fieldnames=_EXPORT_COLUMNS, quoting=csv.QUOTE_ALL)
    writer.writeheader()
    for row in rows:
        clean = {k: _csv_safe_cell(row.get(k)) for k in _EXPORT_COLUMNS}
        writer.writerow(clean)
    return buf.getvalue()


def _export_user_vocabulary_sync(
    user_id: str,
    authorization: str | None,
    format: str,
) -> list[dict]:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)

    try:
        result = (
            _user_sb(token)
            .table("user_vocabulary")
            .select(",".join(_EXPORT_COLUMNS))
            .eq("is_skipped", False)  # PR-A: skipped rows excluded from export
            .eq("is_pending", False)  # Sprint 10.4: pending rows excluded from export
            .order("created_at", desc=True)
            .execute()
        )
    except Exception as exc:
        logger.error("[vocab/export] query failed for user=%s: %s", user_id, exc, exc_info=True)
        raise HTTPException(500, "Không xuất được sổ từ vựng. Vui lòng thử lại.") from None

    rows = result.data or []
    _fire_event("vocab_exported", {"format": format, "count": len(rows)}, user_id)
    return rows


@router.get("/export")
async def export_user_vocabulary(
    format: str = Query("csv", pattern="^(csv|json)$"),
    authorization: str | None = Header(default=None),
):
    """Download the caller's full vocab bank as CSV (default) or JSON.

    Includes archived rows on purpose — a backup should be lossless on the
    "is this entry valid" axis.  Skipped rows (PR-A migration 030) ARE
    excluded though: skipping is a forward-looking "I don't want to learn
    this" decision, and the user's stated mental model of export is "what
    I'm currently learning", not "everything I've ever seen".  Same
    feature-flag gate as every other vocab-bank endpoint.
    """
    auth_user = await _require_auth(authorization)
    rows = await asyncio.to_thread(
        _export_user_vocabulary_sync, auth_user["id"], authorization, format,
    )

    if format == "json":
        payload = {
            "exported_at":  datetime.now(timezone.utc).isoformat(),
            "total_count":  len(rows),
            "vocabulary":   rows,
        }
        return JSONResponse(
            content=payload,
            headers={
                "Content-Disposition": f'attachment; filename="{_export_filename("json")}"',
            },
        )

    csv_text = _rows_to_csv_text(rows)
    return StreamingResponse(
        iter([csv_text]),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{_export_filename("csv")}"',
        },
    )


# ── GET /{id} — Detail ────────────────────────────────────────────────────────

def _load_vocab_detail(sb, user_id: str, vocab_id: str) -> dict | None:
    row = (
        sb.table("user_vocabulary")
        .select("*")
        .eq("id", vocab_id)
        .eq("user_id", user_id)
        .eq("is_skipped", False)  # PR-A: skipped rows 404 just like archived
        .eq("is_pending", False)  # Sprint 10.4: pending rows reachable only via /pending
        .limit(1)
        .execute()
    )
    if not row.data:
        return None
    srs_lookup = _fetch_srs_lookup(sb, user_id, [vocab_id])
    return _apply_derived_mastery([row.data[0]], srs_lookup)[0]


def _get_vocab_detail_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)
    detail = _load_vocab_detail(sb, user_id, vocab_id)
    if detail is None:
        raise HTTPException(404, "Vocab entry not found")

    _fire_event("vocab_bank_entry_clicked", {"vocab_id": vocab_id, "status": detail.get("mastery_status")}, user_id)
    return detail


@router.get("/{vocab_id}")
async def get_vocab_detail(
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_get_vocab_detail_sync, user["id"], authorization, vocab_id)


# ── POST / — Manual Add ───────────────────────────────────────────────────────


_DUP_LOOKUP_PAGE_SIZE = 1000


def _escape_ilike_literal(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _find_existing_non_archived_vocab(sb, user_id: str, headword: str) -> dict | None:
    """Locate the non-archived row owning `lower(headword)` in `user_vocabulary`.

    Uses an exact case-insensitive DB `ilike` filter first (independent of
    PostgREST's 1000-row default cap), and falls back to ordered range
    pagination for simple test doubles or edge cases.
    """
    target = headword.lower()
    base_query = (
        sb.table("user_vocabulary")
        .select("*")
        .eq("user_id", user_id)
        .eq("is_archived", False)
    )
    if hasattr(base_query, "ilike") and "*" not in headword:
        rows = (
            base_query.ilike("headword", _escape_ilike_literal(headword))
            .execute()
            .data
            or []
        )
        match = next(
            (r for r in rows if (r.get("headword") or "").strip().lower() == target),
            None,
        )
        if match is not None:
            return match
        return None

    offset = 0
    while True:
        q = (
            sb.table("user_vocabulary")
            .select("*")
            .eq("user_id", user_id)
            .eq("is_archived", False)
        )
        has_pagination = hasattr(q, "order") and hasattr(q, "range")
        if has_pagination:
            q = q.order("id").range(offset, offset + _DUP_LOOKUP_PAGE_SIZE - 1)
        batch = q.execute().data or []
        match = next(
            (r for r in batch if (r.get("headword") or "").strip().lower() == target),
            None,
        )
        if match is not None:
            return match
        if not has_pagination or len(batch) < _DUP_LOOKUP_PAGE_SIZE:
            return None
        offset += _DUP_LOOKUP_PAGE_SIZE


def _upsert_duplicate_manual_vocab(
    sb,
    *,
    user_id: str,
    headword: str,
    new_row: dict,
    clean_context: str | None,
    clean_definition: str | None,
    category: str | None,
    new_lemma: str | None,
    new_pos: str | None,
    new_lemma_version: str | None,
) -> tuple[dict, bool]:
    """Update an existing non-archived row on lower(headword) conflict.

    Preserves the newly supplied `context_sentence` (D-053) instead of
    rejecting with 409, unhides pending/skipped rows on explicit save, and
    backfills blank definition/category/lemma fields. When the existing row was
    AI-flagged ``needs_review`` (mục 601 / D-711), promotes it to ``manual``
    and clears stale wrong-usage metadata (``reason``, ``suggestion``,
    ``evidence_substring``) in the same update, setting ``context_sentence`` to
    the newly supplied sentence (even if equal) or ``None`` when omitted so the
    learner's wrong sentence is never left on study cards. ``example_sentence``
    and other source types keep their existing behavior. Returns
    `(row, already_saved)`.
    """
    existing = _find_existing_non_archived_vocab(sb, user_id, headword)
    if existing is None:
        retried = sb.table("user_vocabulary").insert(new_row).execute()
        return (dict(retried.data[0]) if retried.data else dict(new_row), False)

    patch: dict = {}
    existing_context = (existing.get("context_sentence") or "").strip() or None
    if existing.get("source_type") == "needs_review":
        patch["source_type"] = "manual"
        patch["reason"] = None
        patch["suggestion"] = None
        patch["evidence_substring"] = None
        patch["context_sentence"] = clean_context
    elif clean_context and clean_context != existing_context:
        patch["context_sentence"] = clean_context
    if clean_definition and not (existing.get("definition_vi") or "").strip():
        patch["definition_vi"] = clean_definition
    if category and not existing.get("category"):
        patch["category"] = category
    if new_lemma and not existing.get("lemma"):
        patch["lemma"] = new_lemma
        patch["pos"] = new_pos
        patch["lemma_version"] = new_lemma_version
    if existing.get("is_pending"):
        patch["is_pending"] = False
        patch["pending_created_at"] = None
    if existing.get("is_skipped"):
        patch["is_skipped"] = False

    if not patch:
        return dict(existing), True

    updated = (
        sb.table("user_vocabulary")
        .update(patch)
        .eq("id", existing["id"])
        .eq("user_id", user_id)
        .execute()
    )
    merged = updated.data[0] if updated.data else {**existing, **patch}
    return dict(merged), True


def _add_vocab_manual_sync(
    user_id: str,
    authorization: str | None,
    body: VocabManualAddRequest,
):
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    headword = body.headword.strip()
    if not headword:
        raise HTTPException(422, "headword is required")
    if len(headword) > 100:
        raise HTTPException(422, "headword must be at most 100 characters")

    clean_context = body.context_sentence.strip() if body.context_sentence and body.context_sentence.strip() else None
    clean_definition = body.definition_vi.strip() if body.definition_vi and body.definition_vi.strip() else None

    # Sprint 10.1 — compute lemma + POS at write time so the manual-add
    # path stays consistent with the auto-capture path (both populate
    # surface_form / lemma / pos / lemma_version on the row). Fail-soft:
    # spaCy load failure leaves the lemma columns NULL and the backfill
    # script will retry.
    try:
        from services.lemmatizer import lemmatize, lemma_version
        new_lemma, new_pos = lemmatize(headword)
        new_lemma_version = lemma_version()
    except Exception as lem_err:
        # H103: stay fail-soft (the word is still saved) but never silently.
        logger.warning(
            "[vocab_bank] lemmatize failed (%s: %s) — saving without lemma; "
            "backfill will retry",
            type(lem_err).__name__, lem_err,
        )
        new_lemma, new_pos, new_lemma_version = None, None, None

    row = {
        "user_id":         user_id,
        "headword":        headword,
        "surface_form":    headword,
        "lemma":           new_lemma,
        "pos":             new_pos,
        "lemma_version":   new_lemma_version,
        "context_sentence": clean_context,
        "definition_vi":   clean_definition,
        "category":        body.category,
        "source_type":     "manual",
        # Sprint 10.6 (migration 055) — mastery_status column dropped;
        # derive_mastery_status() returns 'learning' for any row with
        # no flashcard_reviews entry yet (default state for new vocab).
        "is_archived":     False,
    }

    token = _token_from_header(authorization)
    sb = _user_sb(token)
    try:
        result = sb.table("user_vocabulary").insert(row).execute()
    except Exception as e:
        err = str(e)
        if "unique" in err.lower() or "duplicate" in err.lower():
            try:
                resolved, already_saved = _upsert_duplicate_manual_vocab(
                    sb,
                    user_id=user_id,
                    headword=headword,
                    new_row=row,
                    clean_context=clean_context,
                    clean_definition=clean_definition,
                    category=body.category,
                    new_lemma=new_lemma,
                    new_pos=new_pos,
                    new_lemma_version=new_lemma_version,
                )
            except Exception as dup_err:
                logger.error("[vocab_bank POST] duplicate update failed for user=%s: %s", user_id, dup_err, exc_info=True)
                raise HTTPException(500, "Không lưu được từ vựng. Vui lòng thử lại.") from None
            if already_saved:
                return JSONResponse(status_code=200, content=jsonable_encoder({**resolved, "already_saved": True}))
            return resolved
        logger.error("[vocab_bank POST] manual insert failed for user=%s: %s", user_id, e, exc_info=True)
        raise HTTPException(500, "Không lưu được từ vựng. Vui lòng thử lại.") from None

    return result.data[0] if result.data else row


@router.post("/", status_code=201)
async def add_vocab_manual(
    body: VocabManualAddRequest,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_add_vocab_manual_sync, user["id"], authorization, body)


# ── PATCH /{id} — Sprint 10.2: write SRS, not user_vocabulary column ─────────

# Pre-10.2: this handler wrote `mastery_status` directly to
# user_vocabulary. Sprint 10.2 makes flashcard_reviews the single
# source of truth, so the handler now upserts an SRS row that — when
# fed back through derive_mastery_status() — yields the requested
# state. The frontend's "Đánh dấu đã thuộc" button hits this path; the
# SM-2 review loop (Sprint 10.3+) hits POST /api/flashcards/...
# directly. Both ultimately mutate flashcard_reviews. Sprint 10.6
# (migration 055) dropped the user_vocabulary.mastery_status column
# entirely — the response shape still carries `mastery_status`, but
# it's derived from flashcard_reviews on every read.
#
# Mastered upsert recipe (Andy Q1 lock):
#   interval_days = 21 (exactly meets the threshold)
#   lapse_count   = 0  (any prior lapse cleared — Mark as known is
#                       a user-attested override)
#   review_count  = max(existing, 3)  (preserve real history if
#                       higher; otherwise bump to threshold)
#   ease_factor   = max(existing, 2.5)  (default SM-2)
#   next_review_at = now + 21 days
#   last_reviewed_at = now
#
# Unmark recipe:
#   interval_days = 1
#   lapse_count   = 0  (we DON'T fabricate a lapse — un-marking is a
#                       triage gesture, not a forgetting event)
#   review_count  = max(existing, 0)  (preserve)
#   ease_factor   = unchanged
#   next_review_at = now
#   last_reviewed_at = unchanged (we don't fake a review)
def _apply_vocab_status_update(
    sb,
    user_id: str,
    vocab_id: str,
    mastered: bool,
) -> tuple[str, str]:
    # Ownership gate: confirm the vocab row exists and belongs to the
    # caller (RLS would also block, but a 404 is clearer than an
    # empty-update silent-success). Sprint 10.4: pending items are
    # invisible here — mastery toggles only apply to confirmed bank
    # items.
    existing_vocab = (
        sb.table("user_vocabulary")
        .select("id")
        .eq("id", vocab_id)
        .eq("user_id", user_id)
        .eq("is_pending", False)
        .limit(1)
        .execute()
    )
    if not existing_vocab.data:
        raise HTTPException(404, "Vocab entry not found")

    existing_srs_lookup = _fetch_srs_lookup(sb, user_id, [vocab_id])
    existing_srs = existing_srs_lookup.get(vocab_id)
    mastery_before = derive_mastery_status(existing_srs)

    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()

    if mastered:
        # Bump to mastered threshold.
        days_ahead = MASTERED_MIN_INTERVAL_DAYS
        next_review = (now + timedelta(days=days_ahead)).isoformat()
        existing_reviews = (existing_srs or {}).get("review_count") or 0
        existing_ease = (existing_srs or {}).get("ease_factor") or 2.5
        upsert_row = {
            "user_id":          user_id,
            "vocabulary_id":    vocab_id,
            "interval_days":    days_ahead,
            "lapse_count":      0,
            "review_count":     max(existing_reviews, MASTERED_MIN_REVIEW_COUNT),
            "ease_factor":      max(existing_ease, 2.5),
            "next_review_at":   next_review,
            "last_reviewed_at": now_iso,
            "updated_at":       now_iso,
        }
    else:
        # Demote to learning. Preserve last_reviewed_at + ease_factor
        # (we are NOT fabricating a forgetting event).
        existing_reviews = (existing_srs or {}).get("review_count") or 0
        existing_ease = (existing_srs or {}).get("ease_factor") or 2.5
        existing_last_review = (existing_srs or {}).get("last_reviewed_at")
        upsert_row = {
            "user_id":          user_id,
            "vocabulary_id":    vocab_id,
            "interval_days":    1,
            "lapse_count":      0,
            "review_count":     max(existing_reviews, 0),
            "ease_factor":      existing_ease,
            "next_review_at":   now_iso,
            "last_reviewed_at": existing_last_review,
            "updated_at":       now_iso,
        }

    try:
        sb.table("flashcard_reviews").upsert(
            upsert_row,
            on_conflict="user_id,vocabulary_id",
        ).execute()
    except Exception as e:
        logger.error("[vocab_bank PATCH] flashcard_reviews upsert failed for %s: %s", vocab_id, e,
                     exc_info=True)
        raise HTTPException(500, "Không cập nhật được trạng thái ôn tập. Vui lòng thử lại.") from None

    # Sprint 10.6 — column dropped in migration 055. Response shape
    # preserved: derive the mastery_status on the fly from the freshly
    # upserted SRS row and return it. Frontend (my-vocab.js) keys off
    # `mastery_status` in the response, so the contract stays intact.
    mastery_after = derive_mastery_status(upsert_row)
    return mastery_before, mastery_after


def _update_vocab_status_sync(
    user_id: str,
    authorization: str | None,
    vocab_id: str,
    body: VocabUpdateStatusRequest,
) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)
    mastery_before, mastery_after = _apply_vocab_status_update(
        sb,
        user_id,
        vocab_id,
        body.mastered,
    )

    _fire_event("vocab_bank_entry_reviewed", {
        "vocab_id":       vocab_id,
        "mastered":       body.mastered,
        "mastery_before": mastery_before,
        "mastery_after":  mastery_after,
    }, user_id)

    return {"ok": True, "mastery_status": mastery_after}


@router.patch("/{vocab_id}")
async def update_vocab_status(
    vocab_id: str,
    body: VocabUpdateStatusRequest,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _update_vocab_status_sync, user["id"], authorization, vocab_id, body,
    )


# ── DELETE /{id} — Archive ────────────────────────────────────────────────────

def _archive_vocab_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Sprint 10.4: pending rows are reachable only via /pending/{id}/drop,
        # not DELETE — keeps the two surfaces independent so the user can't
        # accidentally archive a pending item from the bank UI (where it
        # shouldn't be visible anyway).
        existing = (
            sb.table("user_vocabulary")
            .select("id")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        updated = (
            sb.table("user_vocabulary")
            .update({"is_archived": True})
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .eq("is_archived", False)
            .execute()
        )
        if updated.data:
            # Sprint 10.7 — cascade to associated D1 questions so the session
            # endpoint never serves a question whose source vocab is archived.
            _cascade_d1_questions_is_active(sb, vocab_id, is_active=False)

    return {"ok": True}


@router.delete("/{vocab_id}")
async def archive_vocab(
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_archive_vocab_sync, user["id"], authorization, vocab_id)


# ── POST /{id}/accept — Promote upgrade suggestion + add to default stack ──
#
# Day 2 dogfood: users didn't realise that `upgrade_suggested` rows are
# already in their bank — they read "gợi ý" as a separate proposal list and
# expected an explicit opt-in step.  This endpoint flips source_type from
# `upgrade_suggested` → `manual`, which is the cheapest signal we can give
# the UI ("this is mine now, not just a suggestion") without inventing a
# new column.  Idempotent: calling on a row that's already `manual` is a
# no-op success.
#
# PR #24 (post-#23 polish): the original report asked for a single
# gesture that both promotes AND enrolls the word in flashcards.  We
# auto-create a manual stack named "Từ vựng đã chấp nhận" the first
# time, then reuse it for every subsequent accept.  Stack/card writes
# are best-effort: a failure there does not reverse the promote, and
# the response carries `flashcard_added` so the UI can word the toast
# accurately.

DEFAULT_ACCEPT_STACK_NAME = "Từ vựng đã chấp nhận"

# Fixed-size hash-striped lock pool so per-user serialization around
# default-stack find-or-create + card insert never grows memory unboundedly.
_ACCEPT_STACK_LOCK_STRIPES = 64
_ACCEPT_STACK_LOCKS = tuple(threading.Lock() for _ in range(_ACCEPT_STACK_LOCK_STRIPES))


def _accept_stack_lock_for(user_id: str) -> threading.Lock:
    digest = hashlib.blake2b(str(user_id).encode("utf-8"), digest_size=4).digest()
    return _ACCEPT_STACK_LOCKS[int.from_bytes(digest, "big") % _ACCEPT_STACK_LOCK_STRIPES]


def _ensure_default_accept_stack(sb, user_id: str) -> str | None:
    """Find-or-create the default accept stack.  Returns its UUID, or None
    if the lookup/create fails so the caller can fall back to promote-only.

    Stack name is unique-per-user by convention (not enforced at DB level
    — a duplicate name would just be ignored on the next call), and short
    enough to fit the VARCHAR(50) + length(trim(...)) >= 3 constraints in
    migration 025.
    """
    try:
        existing = (
            sb.table("flashcard_stacks")
            .select("id")
            .eq("user_id", user_id)
            .eq("name", DEFAULT_ACCEPT_STACK_NAME)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning("[accept] default-stack lookup failed: %s", exc)
        return None

    if existing.data:
        return existing.data[0].get("id")

    try:
        created = (
            sb.table("flashcard_stacks")
            .insert({
                "user_id": user_id,
                "name":    DEFAULT_ACCEPT_STACK_NAME,
                "type":    "manual",
            })
            .execute()
        )
    except Exception as exc:
        logger.warning("[accept] default-stack create failed: %s", exc)
        return None

    return (created.data or [{}])[0].get("id")


def _add_card_if_absent(sb, stack_id: str, vocab_id: str) -> bool:
    """Insert (stack_id, vocab_id) into flashcard_cards unless already there.
    Returns True on success (already-present is also success — idempotent),
    False on any error so the caller can mark `flashcard_added=False`."""
    try:
        dup = (
            sb.table("flashcard_cards")
            .select("id")
            .eq("stack_id", stack_id)
            .eq("vocabulary_id", vocab_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning("[accept] card duplicate-check failed: %s", exc)
        return False
    if dup.data:
        return True

    try:
        sb.table("flashcard_cards").insert({
            "stack_id":      stack_id,
            "vocabulary_id": vocab_id,
        }).execute()
    except Exception as exc:
        logger.warning("[accept] card insert failed: %s", exc)
        return False
    return True


def _accept_suggestion_sync(
    user_id: str,
    authorization: str | None,
    vocab_id: str,
    add_to_default_stack: bool,
) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Sprint 10.4: pending items reachable only via /pending endpoints.
        existing = (
            sb.table("user_vocabulary")
            .select("id, source_type")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        current_source = existing.data[0].get("source_type")
        promoted = False

        if current_source == "upgrade_suggested":
            updated = (
                sb.table("user_vocabulary")
                .update({"source_type": "manual"})
                .eq("id", vocab_id)
                .eq("user_id", user_id)
                .eq("is_pending", False)
                .eq("source_type", "upgrade_suggested")
                .execute()
            )
            promoted = bool(updated.data)
        elif current_source == "manual":
            # Idempotent: already-promoted rows skip the update but still get
            # the optional flashcard add below — useful when a previous accept
            # promoted but failed to enroll the card and the user retries.
            promoted = False
        else:
            # `used_well` / `needs_review` are AI verdicts the user shouldn't
            # overwrite via an "accept" gesture.
            raise HTTPException(
                409,
                f"Cannot accept entry with source_type={current_source!r}; only 'upgrade_suggested' is promotable",
            )

        flashcard_added = False
        stack_id: str | None = None
        stack_name: str | None = None
        if add_to_default_stack:
            with _accept_stack_lock_for(user_id):
                stack_id = _ensure_default_accept_stack(sb, user_id)
                if stack_id:
                    flashcard_added = _add_card_if_absent(sb, stack_id, vocab_id)
                    if flashcard_added:
                        stack_name = DEFAULT_ACCEPT_STACK_NAME
                    else:
                        stack_id = None  # don't return a stack_id we couldn't write to

    if promoted or flashcard_added:
        _fire_event("vocab_suggestion_accepted", {
            "vocab_id":        vocab_id,
            "promoted":        promoted,
            "flashcard_added": flashcard_added,
        }, user_id)

    return {
        "ok":              True,
        "source_type":     "manual",
        "promoted":        promoted,
        "flashcard_added": flashcard_added,
        "stack_id":        stack_id,
        "stack_name":      stack_name,
    }


@router.post("/{vocab_id}/accept")
async def accept_suggestion(
    vocab_id: str,
    add_to_default_stack: bool = Query(default=True),
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _accept_suggestion_sync, user["id"], authorization, vocab_id, add_to_default_stack,
    )


# ── POST /{id}/mark-fixed — Promote needs_review after the user fixed it ─────
#
# Wave 2 Day 1 dogfood: the auto-stack "Cần ôn tập" used to render
# `needs_review` vocab as study cards, which encouraged learners to memorise
# AI-flagged-as-incorrect forms.  The new triage view lets the user review
# the suggestion, fix the underlying grammar/usage themselves, then click
# "Đã sửa" — which calls this endpoint.
#
# Mirrors POST /accept but the source-type gate flips: only `needs_review`
# rows are promotable here, and they always go to the same default stack
# ("Từ vựng đã chấp nhận") so accept + mark-fixed share one bucket and the
# dashboard widget can keep counting them as one event family.


def _mark_vocab_fixed_sync(
    user_id: str,
    authorization: str | None,
    vocab_id: str,
    add_to_default_stack: bool,
) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Sprint 10.4: pending items reachable only via /pending endpoints.
        existing = (
            sb.table("user_vocabulary")
            .select("id, source_type")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        current_source = existing.data[0].get("source_type")
        promoted = False

        if current_source == "needs_review":
            updated = (
                sb.table("user_vocabulary")
                .update({"source_type": "manual"})
                .eq("id", vocab_id)
                .eq("user_id", user_id)
                .eq("is_pending", False)
                .eq("source_type", "needs_review")
                .execute()
            )
            promoted = bool(updated.data)
        elif current_source == "manual":
            # Idempotent retry: row was already promoted on a prior call but the
            # flashcard write may have failed — let the second half run again.
            promoted = False
        else:
            # `used_well` / `upgrade_suggested` use the /accept endpoint or
            # already represent a "no fix needed" verdict, so reject 409 to
            # keep the two flows symmetric and reduce the chance of a misuse
            # silently flipping a non-needs_review row.
            raise HTTPException(
                409,
                f"Cannot mark-fixed entry with source_type={current_source!r}; only 'needs_review' is promotable here",
            )

        flashcard_added = False
        stack_id: str | None = None
        stack_name: str | None = None
        if add_to_default_stack:
            with _accept_stack_lock_for(user_id):
                stack_id = _ensure_default_accept_stack(sb, user_id)
                if stack_id:
                    flashcard_added = _add_card_if_absent(sb, stack_id, vocab_id)
                    if flashcard_added:
                        stack_name = DEFAULT_ACCEPT_STACK_NAME
                    else:
                        stack_id = None

    if promoted or flashcard_added:
        _fire_event("vocab_marked_fixed", {
            "vocab_id":        vocab_id,
            "promoted":        promoted,
            "flashcard_added": flashcard_added,
        }, user_id)

    return {
        "ok":              True,
        "source_type":     "manual",
        "promoted":        promoted,
        "flashcard_added": flashcard_added,
        "stack_id":        stack_id,
        "stack_name":      stack_name,
    }


@router.post("/{vocab_id}/mark-fixed")
async def mark_vocab_fixed(
    vocab_id: str,
    add_to_default_stack: bool = Query(default=True),
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _mark_vocab_fixed_sync, user["id"], authorization, vocab_id, add_to_default_stack,
    )


# ── POST /{id}/skip — Persistent triage skip ────────────────────────────────
#
# Pre-PR #25 the triage view's "🗑️ Bỏ qua" button was a local-only DOM
# remove — the row reappeared on next visit, which testers reported as
# the action not working at all.  This endpoint persists the decision
# via the `is_skipped` column added in migration 030.
#
# Distinct from /report (false-positive flag): skip means "this vocab is
# correct but I don't want to learn it right now"; report means "this
# vocab is wrong, get rid of it".  The two flags compose — a row can be
# both, and downstream filters honour both.
#
# Idempotent on already-skipped rows (returns success without writing).


def _skip_vocab_sync(user_id: str, authorization: str | None, vocab_id: str) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Sprint 10.4: pending items reachable only via /pending endpoints.
        existing = (
            sb.table("user_vocabulary")
            .select("id, is_skipped")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        if existing.data[0].get("is_skipped"):
            return {"ok": True, "vocab_id": vocab_id, "already_skipped": True}

        updated = (
            sb.table("user_vocabulary")
            .update({"is_skipped": True})
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .eq("is_skipped", False)
            .execute()
        )
        if not updated.data:
            return {"ok": True, "vocab_id": vocab_id, "already_skipped": True}

    _fire_event("vocab_skipped", {"vocab_id": vocab_id}, user_id)

    return {"ok": True, "vocab_id": vocab_id, "already_skipped": False}


@router.post("/{vocab_id}/skip")
async def skip_vocab(
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_skip_vocab_sync, user["id"], authorization, vocab_id)


# ── POST /{id}/report — False Positive Report ────────────────────────────────

def _report_false_positive_sync(
    user_id: str,
    authorization: str | None,
    vocab_id: str,
    body: VocabFPReportRequest,
) -> dict:
    if not _vocab_bank_enabled(user_id):
        raise HTTPException(403, "Vocab Bank feature is not enabled for this account")

    token = _token_from_header(authorization)
    sb = _user_sb(token)

    with _vocab_user_lock(user_id):
        # Sprint 10.4: pending items reachable only via /pending endpoints.
        existing = (
            sb.table("user_vocabulary")
            .select("id")
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .limit(1)
            .execute()
        )

        if not existing.data:
            raise HTTPException(404, "Vocab entry not found")

        updated = (
            sb.table("user_vocabulary")
            .update({"is_archived": True})
            .eq("id", vocab_id)
            .eq("user_id", user_id)
            .eq("is_pending", False)
            .eq("is_archived", False)
            .execute()
        )
        changed = bool(updated.data)
        if changed:
            # Sprint 10.7 — cascade to associated D1 questions.
            _cascade_d1_questions_is_active(sb, vocab_id, is_active=False)

    if changed:
        _fire_event("vocab_fp_reported", {
            "vocab_id": vocab_id,
            "reason": body.reason,
        }, user_id)

    return {"ok": True}


@router.post("/{vocab_id}/report")
async def report_false_positive(
    vocab_id: str,
    body: VocabFPReportRequest,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _report_false_positive_sync, user["id"], authorization, vocab_id, body,
    )
