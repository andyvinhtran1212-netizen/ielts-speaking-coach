"""
routers/flashcards.py — Phase D Wave 2: Flashcards + SRS user endpoints.

All routes are auth-required AND feature-flag-gated.  Service-role client is
NEVER used here — flashcards are user-owned content and RLS on
flashcard_stacks / flashcard_cards / flashcard_reviews / flashcard_review_log
is the only protection against cross-user reads/writes.

Step 3 of Phase D Wave 2 ships the stack-management endpoints (list /
preview / create / detail / delete).  Card listing, due-queue, review
submission, and stats land in step 4 against the same router.

Auto-stacks are virtual: GET /stacks returns four entries with ids
"auto:due" / "auto:all_vocab" / "auto:recent" / "auto:needs_review" and dynamic counts
sourced from user_vocabulary / flashcard_reviews on every call.  None of those entries is
persisted in flashcard_stacks — that table only holds manual stacks.
"""

import asyncio
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from supabase import create_client

from config import settings
from database import supabase_admin, user_client_options
from routers.auth import get_supabase_user
from services.feature_flags import is_flashcard_enabled
from services.learner_write_lock import learner_write_lock
from services.errors import clip_user_value
from services.pg_search import (
    ilike_eq_any_filter,
    ilike_or_filter,
    in_filter_values,
    needs_in_quoting,
)
from services.rate_limit import enforce_flashcard_rate_limit
from services.flashcard_due import (
    _DUE_REVIEW_PAGE,
    _VOCAB_ID_CHUNK,
    count_due_vocab as _service_count_due_vocab,
    fetch_all_due_reviews as _fetch_all_due_reviews,
    fetch_eligible_due_vocab as _fetch_eligible_due_vocab,
    ordered_due_vocab_ids as _ordered_due_vocab_ids,
)
from services.srs import due_cutoff, update_srs
from services import kp_evidence

logger = logging.getLogger(__name__)


user_router = APIRouter(prefix="/api/flashcards", tags=["flashcards"])


# ── Constants ────────────────────────────────────────────────────────────────


AUTO_STACK_IDS = ("auto:due", "auto:all_vocab", "auto:recent", "auto:needs_review")

_AUTO_STACK_NAMES = {
    "auto:due":           "Đến hạn hôm nay",
    "auto:all_vocab":     "Tất cả từ vựng",
    "auto:recent":        "Mới thêm gần đây",
    "auto:needs_review":  "Cần ôn tập",
}

# "Recent" auto-stack window — matches acceptance criterion §12.
_RECENT_LIMIT = 20

# Filter keys accepted on POST /stacks and POST /stacks/preview.  Anything
# else in the body is silently dropped by _normalize_filter_config so a
# stray field can't 500 the route.
_ALLOWED_FILTER_KEYS = {"topics", "categories", "search", "added_after"}

# Sentinel inside filter_config["topics"] meaning "rows with topic IS NULL".
# Frontend's "Chưa phân loại" chip emits this; backend translates it into a
# topic-IS-NULL clause so manual-add vocab (session_id NULL → topic NULL)
# can still be targeted by Manual Stack filters.  Wave 2 audit MEDIUM #1.
_UNCATEGORIZED_TOPIC = "__uncategorized__"

# Source-type values valid in filter_config["categories"] — matches the
# CHECK constraint on user_vocabulary.source_type minus the 'manual' bucket
# (which the modal hides behind the dedicated topic dropdown).
_VALID_SOURCE_TYPES = {"used_well", "needs_review", "upgrade_suggested", "manual"}


# ── Helpers ──────────────────────────────────────────────────────────────────


def _bearer_token(authorization: str | None) -> str:
    if not authorization:
        raise HTTPException(401, "Missing Authorization header")
    parts = authorization.split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(401, "Invalid Authorization header")
    return parts[1]


def _user_sb(token: str):
    """
    Supabase client bound to the caller's JWT.  Same pattern as
    routers/exercises._user_sb — service-role MUST NOT be used on
    user-facing flashcard routes.
    """
    client = create_client(settings.SUPABASE_URL, settings.SUPABASE_ANON_KEY, options=user_client_options())
    client.postgrest.auth(token)
    return client


def _require_flashcards_enabled(user_id: str) -> None:
    if not is_flashcard_enabled(user_id, settings.FLASHCARD_ENABLED):
        raise HTTPException(403, "Flashcards are not enabled for your account.")


def _is_auto_stack_id(stack_id: str) -> bool:
    """True only for the three known virtual ids — unknown 'auto:foo'
    strings return False so the caller can 404 cleanly."""
    return stack_id in AUTO_STACK_IDS


def _validate_stack_name(name: str) -> str:
    """
    Mirror the CHECK in migration 025 (length(trim(name)) >= 3) plus the
    50-char ceiling from the spec.  Returns the trimmed name on success.
    """
    if not isinstance(name, str):
        raise ValueError("name must be a string")
    trimmed = name.strip()
    if len(trimmed) < 3:
        raise ValueError("name must be at least 3 characters after trimming")
    if len(trimmed) > 50:
        raise ValueError("name must be at most 50 characters")
    return trimmed


def _normalize_filter_config(cfg: dict | None) -> dict:
    """
    Drop unknown keys, coerce list values to lists of strings, and validate
    `categories` membership.  Empty/null values are kept out of the result so
    the resolver below can branch with `if "topics" in out`.
    """
    if not cfg:
        return {}
    out: dict = {}
    for key in _ALLOWED_FILTER_KEYS:
        if key not in cfg:
            continue
        val = cfg[key]
        if val is None:
            continue
        if key in ("topics", "categories"):
            if not isinstance(val, list):
                raise ValueError(f"filter_config.{clip_user_value(key)} must be a list")
            cleaned = [str(v).strip() for v in val if str(v).strip()]
            if not cleaned:
                continue
            if key == "categories":
                bad = [c for c in cleaned if c not in _VALID_SOURCE_TYPES]
                if bad:
                    # PC-J225: count only — the refused values are client input.
                    raise ValueError(
                        f"filter_config.categories chứa {len(bad)} giá trị không hợp lệ"
                    )
            out[key] = cleaned
        elif key == "search":
            s = str(val).strip()
            if s:
                out[key] = s
        elif key == "added_after":
            # ISO date string expected — leave string parsing to PostgREST.
            s = str(val).strip()
            if s:
                out[key] = s
    return out


def _split_topics(topics: list[str]) -> tuple[list[str], bool]:
    """
    Pull the _UNCATEGORIZED_TOPIC sentinel out of a topics list and return
    (real_topics, include_uncategorized).  Used by both _apply_filter and
    its tests.  Order is preserved on the real topics so any downstream
    deterministic IN() clause stays stable.
    """
    real: list[str] = []
    include_null = False
    for t in topics or []:
        if t == _UNCATEGORIZED_TOPIC:
            include_null = True
        else:
            real.append(t)
    return real, include_null


def _apply_flashcard_eligible_vocab(builder, *, prefix: str = ""):
    """Restrict a query builder to vocabulary eligible for flashcard study.

    One shared rule across auto-stacks, preview, create, manual-stack counts,
    manual-stack card reads, and topic listing: a row is eligible only when
    not archived, not skipped, not pending, and not AI-flagged
    ``needs_review``. Pass ``prefix="user_vocabulary."`` when filtering an
    embedded ``user_vocabulary!inner(...)`` join. Pure query-builder helper
    (zero DB calls).
    """
    return (
        builder.eq(f"{prefix}is_archived", False)
        .eq(f"{prefix}is_skipped", False)
        .eq(f"{prefix}is_pending", False)
        .neq(f"{prefix}source_type", "needs_review")
    )


def _apply_filter(builder, filter_config: dict):
    """
    Apply a normalized filter_config to a supabase-py query builder against
    user_vocabulary.  Pulled out so POST /preview, POST / (create), and
    GET /stacks/{auto-id}/cards (step 4) share one resolver.

    Always restricts via ``_apply_flashcard_eligible_vocab`` so archived,
    skipped, pending, and AI-flagged ``needs_review`` rows never bleed into a
    flashcard stack.

    Topic filter handles the special _UNCATEGORIZED_TOPIC sentinel:
      - real topics + uncategorized → rows where topic IN (...) OR topic IS NULL
      - real topics only            → rows where topic IN (...)
      - uncategorized only          → rows where topic IS NULL
      - empty                       → no topic restriction
    Values with PostgREST special characters (comma, colon, dot, parens,
    double-quote, backslash, whitespace) are quoted with ``in_filter_values``
    and sent via ``.filter("topic", "in", ...)`` when uncombined because
    postgrest-py's ``in_()`` does not escape ``"`` or ``\\``.
    """
    builder = _apply_flashcard_eligible_vocab(builder)
    if "topics" in filter_config:
        real_topics, include_null = _split_topics(filter_config["topics"])
        if real_topics and include_null:
            # PostgREST or_() needs comma-joined predicates.  The in.()
            # token expects parens around the value list.
            builder = builder.or_(f"topic.in.{in_filter_values(real_topics)},topic.is.null")
        elif real_topics:
            if any(needs_in_quoting(t) for t in real_topics):
                builder = builder.filter("topic", "in", in_filter_values(real_topics))
            else:
                builder = builder.in_("topic", real_topics)
        elif include_null:
            builder = builder.is_("topic", "null")
        # else: topics list collapsed to empty after _split — no-op.
    if "categories" in filter_config:
        builder = builder.in_("source_type", filter_config["categories"])
    if "added_after" in filter_config:
        builder = builder.gte("created_at", filter_config["added_after"])
    if "search" in filter_config:
        # F2 — PostgREST-safe or_(): double-quotes the value so commas/parens in
        # the term don't break the logic tree (the old comma->space replace was
        # lossy). Searches headword + definition_vi per spec section 6.
        builder = builder.or_(ilike_or_filter(["headword", "definition_vi"],
                                              filter_config["search"]))
    return builder


_COUNT_ERROR_DETAIL = "Chưa đọc được số này. Tải lại trang để thử lại."


def _count_user_vocab(sb, *, source_type: str | None = None,
                      not_archived_only: bool = True) -> int | None:
    """One-shot count helper used by the auto-stack list endpoint.

    Returns ``None`` on a database read error so callers never disguise a
    failure as an empty stack (mục 849 · D-1079).
    """
    try:
        builder = _apply_flashcard_eligible_vocab(
            sb.table("user_vocabulary").select("id", count="exact")
        )
        if source_type is not None:
            builder = builder.eq("source_type", source_type)
        res = builder.limit(1).execute()
        return int(res.count or 0)
    except Exception as e:
        logger.warning("[flashcards] vocab count failed: %s", e)
        return None


def _count_struggling_vocab(sb) -> int | None:
    """
    Count of vocab the user has lapsed on at least once during flashcard
    study.  Returns ``None`` on a database read error (mục 849 · D-1079).
    """
    try:
        struggling: list[dict] = []
        offset = 0
        while True:
            page = (
                sb.table("flashcard_reviews")
                .select("vocabulary_id")
                .gt("lapse_count", 0)
                .order("id", desc=False)
                .range(offset, offset + _DUE_REVIEW_PAGE - 1)
                .execute()
            ).data or []
            struggling.extend(page)
            if len(page) < _DUE_REVIEW_PAGE:
                break
            offset += len(page)
    except Exception as e:
        logger.warning("[flashcards] struggling-review count failed: %s", e)
        return None

    vocab_ids = _ordered_due_vocab_ids(struggling)
    if not vocab_ids:
        return 0

    try:
        rows: list[dict] = []
        for start in range(0, len(vocab_ids), _VOCAB_ID_CHUNK):
            chunk = vocab_ids[start : start + _VOCAB_ID_CHUNK]
            page = (
                sb.table("user_vocabulary")
                .select("id")
                .in_("id", chunk)
                .eq("is_archived", False)
                .eq("is_skipped", False)
                .eq("is_pending", False)  # Sprint 10.4
                .neq("source_type", "needs_review")
                .execute()
            ).data or []
            rows.extend(page)
    except Exception as e:
        logger.warning("[flashcards] struggling-vocab resolve failed: %s", e)
        return None
    return len(rows)


def _count_due_vocab(sb, user_id: str) -> int | None:
    """Shared sync count of eligible flashcards due in the current VN study day.

    Returns ``None`` on a database read error (mục 849 · D-1079).
    """
    try:
        return _service_count_due_vocab(sb, user_id)
    except Exception as e:
        logger.warning("[flashcards] due-vocab count failed: %s", e)
        return None
class FlashcardStackItem(BaseModel):
    id: str
    name: str
    type: str
    card_count: int | None
    count_failed: bool = False
    filter_config: dict | None = None
    created_at: str | None = None


class FlashcardStackListResponse(BaseModel):
    stacks: list[FlashcardStackItem]


class FlashcardDueCountResponse(BaseModel):
    count: int


class FlashcardStatsResponse(BaseModel):
    total_vocab: int | None
    total_reviewed: int | None
    due_now: int | None
    manual_stacks: int | None
    failures: list[str] = Field(default_factory=list)


def _fetch_due_vocab_cards(sb, user_id: str) -> list[dict]:
    """Fetch all eligible due vocabulary rows ordered earliest next_review_at first."""
    cutoff_iso = due_cutoff().isoformat()
    review_rows = _fetch_all_due_reviews(sb, user_id, cutoff_iso)
    vocab_ids = _ordered_due_vocab_ids(review_rows)
    if not vocab_ids:
        return []
    fetched = _fetch_eligible_due_vocab(sb, user_id, vocab_ids, fields=_VOCAB_FIELDS)
    by_id = {v["id"]: v for v in fetched if v.get("id")}
    return [by_id[vid] for vid in vocab_ids if vid in by_id]


# ── Pydantic schemas ─────────────────────────────────────────────────────────


class PreviewRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    filter_config: dict[str, Any] = Field(default_factory=dict)


class CreateStackRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(min_length=1, max_length=100)
    # `type` is fixed at 'manual' in the schema; accept it from clients for
    # forward-compat but ignore non-manual values rather than 422-ing.
    type: str | None = Field(default="manual")
    filter_config: dict[str, Any] = Field(default_factory=dict)


class AddCardRequest(BaseModel):
    """Body for POST /api/flashcards/stacks/{id}/cards (step 4)."""
    model_config = ConfigDict(extra="ignore")
    vocabulary_id: str = Field(min_length=1)


class ReviewRequest(BaseModel):
    """Body for POST /api/flashcards/{vocab_id}/review (step 4)."""
    model_config = ConfigDict(extra="ignore")
    rating: str
    # Native Next player always sends this. Optional for the legacy rollback
    # artifact until Gate F removes it.
    client_review_id: uuid.UUID | None = None

    @field_validator("rating")
    @classmethod
    def _rating_must_be_known(cls, v: str) -> str:
        if v not in ("again", "hard", "good", "easy"):
            raise ValueError("rating must be one of: again, hard, good, easy")
        return v


def _filter_due_rows(rows: list[dict], *, now: datetime, limit: int | None = None) -> list[dict]:
    """
    Filter `rows` to only those whose next_review_at is <= due_cutoff(now)
    (04:00 VN study-day rollover), sorted ascending so the earliest-due card
    pops first.  `limit` is applied AFTER the sort so pagination respects the
    same ordering as the index in migration 027 (user_id, next_review_at).

    Pure function — no DB I/O — so test_due_queue.py can pin the contract
    with synthetic rows and a fixed `now`.  Rows missing `next_review_at`
    are dropped rather than treated as "always due" so a malformed record
    can't poison the queue.
    """
    cutoff = due_cutoff(now)
    parsed: list[tuple[datetime, dict]] = []
    for row in rows:
        raw = row.get("next_review_at")
        if not raw:
            continue
        try:
            dt = datetime.fromisoformat(str(raw))
        except ValueError:
            continue
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        if dt <= cutoff:
            parsed.append((dt, row))
    parsed.sort(key=lambda pair: pair[0])
    out = [row for _, row in parsed]
    if limit is not None:
        out = out[: int(limit)]
    return out


def _audio_by_headword(headwords: list[str]) -> dict[str, str]:
    """headword(lower) → pregenerated mp3 URL, from the public `vocab_cards`.

    Audit 2026-07-28 (§A1): the personal SRS study screen rendered no play button
    at all, because `user_vocabulary` has no audio column — the wallet is built
    from a learner's own transcripts, not from the curated cards. Every one of the
    1 835 vocab_cards rows DOES have a working `audio_headword` (verified: 3 569
    URLs, all HTTP 200), so resolve it by headword at serve time. Same pattern as
    quiz_service._resolve_question_audio — no migration, no second writer.

    Best-effort: a miss simply leaves the URL empty and the player falls back to
    an unavailable-audio state until the Kokoro batch is prepared.
    """
    # One representative per case-insensitive headword: the match is
    # case-insensitive, so querying "gridlock" AND "Gridlock" AND "GRIDLOCK"
    # would just triple the filter for identical rows.
    seen: dict[str, str] = {}
    for h in headwords:
        t = (h or "").strip()
        if t:
            seen.setdefault(t.lower(), t)
    keys = [seen[k] for k in sorted(seen)]
    if not keys:
        return {}
    out: dict[str, str] = {}
    # Case-INSENSITIVE exact match, not in_(): user_vocabulary headwords come from
    # a learner's own transcripts ("gridlock"), vocab_cards stores title case
    # ("Gridlock"), and PostgreSQL compares TEXT case-sensitively — an in_() on
    # lowercased keys matched nothing at all. Chunked because the or_() string
    # rides in the query string, so a whole stack's worth would build a URL long
    # enough for PostgREST to reject.
    for i in range(0, len(keys), 50):
        try:
            rows = (
                supabase_admin.table("vocab_cards")
                .select("headword, audio_headword")
                .or_(ilike_eq_any_filter("headword", keys[i:i + 50])).execute()
            ).data or []
        except Exception as e:  # noqa: BLE001 — audio is an enhancement, never fatal
            logger.warning("[flashcards] audio lookup failed (non-fatal): %s", e)
            return {}
        for r in rows:
            hw = (r.get("headword") or "").strip().lower()
            url = (r.get("audio_headword") or "").strip()
            if hw and url:
                out.setdefault(hw, url)
    return out


def _with_audio(cards: list[dict]) -> list[dict]:
    """Stamp `audio_headword` onto card views (in place) and return them."""
    audio = _audio_by_headword([c.get("headword") for c in cards if not c.get("audio_headword")])
    for c in cards:
        if not c.get("audio_headword"):
            c["audio_headword"] = audio.get((c.get("headword") or "").strip().lower(), "")
    return cards


def _personal_audio(vocab_row: dict) -> str:
    """A changed headword must never keep playing the previous word's clip."""
    from services.tts_audio import audio_path, KOKORO_DEFAULT_VOICE
    text = (vocab_row.get("headword") or "").strip()
    if not text or not vocab_row.get("audio_headword"):
        return ""
    expected = (settings.SUPABASE_URL.rstrip("/") + "/storage/v1/object/public/vocab-audio/"
                + audio_path(text, KOKORO_DEFAULT_VOICE, "kokoro"))
    return expected if vocab_row["audio_headword"] == expected else ""


def _vocab_card_view(vocab_row: dict, review_row: dict | None) -> dict:
    """
    Card-shaped JSON for the study page.  Pulled out so list_cards_in_stack
    and get_due_cards return the exact same shape — frontend has one
    renderer regardless of where the card came from.
    """
    return {
        "id":                vocab_row.get("id"),
        "headword":          vocab_row.get("headword"),
        "audio_headword":    _personal_audio(vocab_row),
        "definition_vi":     vocab_row.get("definition_vi"),
        "definition_en":     vocab_row.get("definition_en"),
        "ipa":               vocab_row.get("ipa"),
        "example_sentence":  vocab_row.get("example_sentence"),
        "context_sentence":  vocab_row.get("context_sentence"),
        "topic":             vocab_row.get("topic"),
        "category":          vocab_row.get("category"),
        "source_type":       vocab_row.get("source_type"),
        "review": {
            "interval_days":    review_row["interval_days"],
            "ease_factor":      review_row["ease_factor"],
            "review_count":     review_row["review_count"],
            "lapse_count":      review_row["lapse_count"],
            "last_reviewed_at": review_row.get("last_reviewed_at"),
            "next_review_at":   review_row["next_review_at"],
        } if review_row else None,
    }


def _review_upsert_payload(user_id: str, vocabulary_id: str, srs_state: dict) -> dict:
    """
    Build the row dict for `flashcard_reviews` UPSERT.  Crucially does NOT
    include stack_id — SRS state is shared across stacks per acceptance
    criterion §12, and the schema enforces UNIQUE(user_id, vocabulary_id).
    """
    return {
        "user_id":          user_id,
        "vocabulary_id":    vocabulary_id,
        "interval_days":    srs_state["interval_days"],
        "ease_factor":      srs_state["ease_factor"],
        "review_count":     srs_state["review_count"],
        "lapse_count":      srs_state["lapse_count"],
        "last_reviewed_at": srs_state["last_reviewed_at"],
        "next_review_at":   srs_state["next_review_at"],
        "updated_at":       srs_state["last_reviewed_at"],
    }


# ── Stack management endpoints (Step 3) ──────────────────────────────────────


@user_router.get("/stacks", response_model=FlashcardStackListResponse)
async def list_stacks(authorization: str | None = Header(default=None)):
    """
    Return the user's 3 virtual auto-stacks (with dynamic card counts) plus
    every manual stack they own.  Manual stacks come back ordered by
    created_at DESC so the most recently created stack sits at the top of
    the modal.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _list_stacks_sync,
        auth_user["id"],
        _bearer_token(authorization),
    )


_STACK_COUNT_PAGE_SIZE = 1000
_STACK_COUNT_MAX_PAGES = 50
_STACK_COUNT_ID_CHUNK = 200


def _count_eligible_manual_stack_cards(sb, stack_ids: list[str]) -> dict[str, int] | None:
    """Count eligible cards across manual stacks without per-stack N+1 queries.

    Uses the caller's RLS-scoped ``sb`` client and ``_apply_flashcard_eligible_vocab``
    so archived, skipped, pending, and ``needs_review`` rows never inflate counts.
    Returns ``None`` on any read failure, malformed response, or truncation cap so
    callers report ``card_count=None, count_failed=True`` instead of silent ``0``.
    """
    if not stack_ids:
        return {}
    counts: dict[str, int] = {sid: 0 for sid in stack_ids}
    seen_ids: set[str] = set()
    try:
        for idx in range(0, len(stack_ids), _STACK_COUNT_ID_CHUNK):
            chunk = stack_ids[idx:idx + _STACK_COUNT_ID_CHUNK]
            start = 0
            completed = False
            for _ in range(_STACK_COUNT_MAX_PAGES):
                query = (
                    _apply_flashcard_eligible_vocab(
                        sb.table("flashcard_cards")
                        .select("id, stack_id, user_vocabulary!inner(id)")
                        .in_("stack_id", chunk),
                        prefix="user_vocabulary.",
                    )
                    .order("id")
                )
                has_range = callable(getattr(query, "range", None))
                if has_range:
                    query = query.range(start, start + _STACK_COUNT_PAGE_SIZE - 1)
                res = query.execute()
                raw_rows = getattr(res, "data", None)
                if not isinstance(raw_rows, list):
                    logger.warning("[flashcards] grouped card count returned non-list data")
                    return None
                for card in raw_rows:
                    if not isinstance(card, dict):
                        logger.warning("[flashcards] grouped card count returned malformed row")
                        return None
                    cid = card.get("id")
                    if cid is not None:
                        cid_str = str(cid)
                        if cid_str in seen_ids:
                            continue
                        seen_ids.add(cid_str)
                    sid = card.get("stack_id")
                    if sid in counts:
                        counts[sid] += 1
                if not has_range or len(raw_rows) < _STACK_COUNT_PAGE_SIZE:
                    completed = True
                    break
                start += _STACK_COUNT_PAGE_SIZE
            if not completed:
                logger.warning(
                    "[flashcards] grouped card count hit max_pages=%d; failing closed",
                    _STACK_COUNT_MAX_PAGES,
                )
                return None
    except Exception as e:
        logger.warning("[flashcards] grouped manual stack card count failed: %s", e)
        return None
    return counts


def _list_stacks_sync(user_id: str, token: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    # Auto-stack counts.
    # PR-B: `auto:needs_review` no longer counts source_type='needs_review'
    # rows (those are AI grammar verdicts triaged on the My Vocab page).
    # The stack now represents vocab the user has LAPSED on during flashcard
    # study — i.e. SRS struggle, where re-study is the right intervention.
    due_count = _count_due_vocab(sb, user_id)
    all_count = _count_user_vocab(sb)
    recent_count = min(_RECENT_LIMIT, all_count) if all_count is not None else None
    needs_review_count = _count_struggling_vocab(sb)

    auto_stacks = [
        {
            "id":           "auto:due",
            "name":         _AUTO_STACK_NAMES["auto:due"],
            "type":         "auto",
            "card_count":   due_count,
            "count_failed": due_count is None,
        },
        {
            "id":           "auto:all_vocab",
            "name":         _AUTO_STACK_NAMES["auto:all_vocab"],
            "type":         "auto",
            "card_count":   all_count,
            "count_failed": all_count is None,
        },
        {
            "id":           "auto:recent",
            "name":         _AUTO_STACK_NAMES["auto:recent"],
            "type":         "auto",
            "card_count":   recent_count,
            "count_failed": recent_count is None,
        },
        {
            "id":           "auto:needs_review",
            "name":         _AUTO_STACK_NAMES["auto:needs_review"],
            "type":         "auto",
            "card_count":   needs_review_count,
            "count_failed": needs_review_count is None,
        },
    ]

    # Manual stacks via RLS-scoped client — only the caller's rows visible.
    try:
        rows = (
            sb.table("flashcard_stacks")
            .select("id, name, type, filter_config, created_at")
            .order("created_at", desc=True)
            .execute()
        ).data or []
    except Exception as e:
        logger.error("[flashcards] list_stacks select failed: %s", e)
        raise HTTPException(500, "Could not load stacks.")

    stack_ids = [row["id"] for row in rows]
    counts_by_stack = _count_eligible_manual_stack_cards(sb, stack_ids)

    manual_stacks: list[dict] = []
    for row in rows:
        sid = row["id"]
        if counts_by_stack is None or sid not in counts_by_stack:
            cnt = None
            count_failed = True
        else:
            cnt = counts_by_stack[sid]
            count_failed = False
        manual_stacks.append({
            "id":           sid,
            "name":         row["name"],
            "type":         row.get("type") or "manual",
            "card_count":   cnt,
            "count_failed": count_failed,
            "created_at":   row.get("created_at"),
        })

    return {"stacks": auto_stacks + manual_stacks}


@user_router.get("/vocab-topics")
async def list_vocab_topics(authorization: str | None = Header(default=None)):
    """
    Distinct user_vocabulary.topic values for the Manual Stack modal's topic
    dropdown, plus a `has_uncategorized` flag so the frontend can render a
    dedicated "Chưa phân loại" chip when topicless vocab exists.

    Cheap thanks to the partial index from migration 028 (real topics) and
    a count="exact" probe with limit=1 (uncategorized check — we only need
    presence, not the actual rows).

    Audit Wave 2 MEDIUM #1: previously the endpoint dropped NULL topics
    silently and the modal had no entry point for topicless rows.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _list_vocab_topics_sync,
        auth_user["id"],
        _bearer_token(authorization),
    )


def _list_vocab_topics_sync(user_id: str, token: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    topics: list[str] | None = []
    try:
        # PostgREST has no DISTINCT; pull the column and de-dupe in Python.
        # Safe — total cardinality is small (one row per session topic per user).
        rows = (
            _apply_flashcard_eligible_vocab(
                sb.table("user_vocabulary").select("topic")
            )
            .not_.is_("topic", "null")
            .execute()
        ).data or []
        seen: set[str] = set()
        for r in rows:
            t = (r.get("topic") or "").strip()
            if t and t not in seen:
                seen.add(t)
                topics.append(t)
        topics.sort()
    except Exception as e:
        logger.warning("[flashcards] list_vocab_topics topics failed: %s", e)
        topics = None

    has_uncategorized: bool | None = False
    try:
        # limit=1 + count="exact" = "is there at least one row?" without
        # materialising the whole set.  Same trick used by /due/count.
        nul = (
            _apply_flashcard_eligible_vocab(
                sb.table("user_vocabulary").select("id", count="exact")
            )
            .is_("topic", "null")
            .limit(1)
            .execute()
        )
        has_uncategorized = int(nul.count or 0) > 0
    except Exception as e:
        logger.warning("[flashcards] list_vocab_topics null-probe failed: %s", e)
        has_uncategorized = None

    return {"topics": topics, "has_uncategorized": has_uncategorized}


@user_router.post("/stacks/preview")
async def preview_stack(
    body: PreviewRequest,
    authorization: str | None = Header(default=None),
):
    """
    Resolve filter_config without persisting — return the matching count and
    the first 10 headwords so the modal can render a live preview.

    Frontend debounces and re-calls on every filter tweak.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _preview_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        body,
    )


def _preview_stack_sync(user_id: str, token: str, body: PreviewRequest):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    try:
        cfg = _normalize_filter_config(body.filter_config)
    except ValueError as ve:
        raise HTTPException(422, str(ve))

    try:
        builder = sb.table("user_vocabulary").select("headword", count="exact")
        builder = _apply_filter(builder, cfg)
        # Limit to 10 — count="exact" still returns the true total via res.count.
        res = builder.order("created_at", desc=True).limit(10).execute()
    except Exception as e:
        logger.error("[flashcards] preview failed: %s", e)
        raise HTTPException(500, "Could not preview stack.")

    headwords = [r.get("headword") for r in (res.data or []) if r.get("headword")]
    return {
        "card_count":         int(res.count or 0),
        "preview_headwords":  headwords,
    }


@user_router.post("/stacks", status_code=201)
async def create_stack(
    body: CreateStackRequest,
    authorization: str | None = Header(default=None),
):
    """
    Create a manual stack and eagerly populate flashcard_cards from the
    filter result.  Returning card_count means the frontend can redirect
    straight to the study page without a follow-up GET.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _create_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        body,
    )


def _create_stack_sync(user_id: str, token: str, body: CreateStackRequest):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    try:
        name = _validate_stack_name(body.name)
        cfg = _normalize_filter_config(body.filter_config)
    except ValueError as ve:
        raise HTTPException(422, str(ve))

    # Step 1: create the stack row.  WITH CHECK on flashcard_stacks_insert
    # blocks any caller trying to spoof user_id.
    try:
        ins = (
            sb.table("flashcard_stacks")
            .insert({
                "user_id":       user_id,
                "name":          name,
                "type":          "manual",
                "filter_config": cfg or None,
            })
            .execute()
        )
        stack = (ins.data or [None])[0]
        if not stack:
            raise HTTPException(500, "Could not create stack.")
    except HTTPException:
        raise
    except Exception as e:
        logger.error("[flashcards] create_stack insert failed: %s", e)
        raise HTTPException(500, "Could not create stack.")

    # Step 2: resolve filter → vocabulary ids and bulk-insert flashcard_cards.
    # Empty filter is a valid choice (user wants to add cards manually later)
    # so we only insert when there are matching rows.
    inserted_cards = 0
    try:
        vbuilder = sb.table("user_vocabulary").select("id")
        vbuilder = _apply_filter(vbuilder, cfg)
        # No upper limit — a user with 5k vocab who picks "all" gets 5k cards;
        # the UNIQUE constraint protects against accidental dups on retry.
        v_rows = vbuilder.execute().data or []
        if v_rows:
            payloads = [
                {"stack_id": stack["id"], "vocabulary_id": r["id"]}
                for r in v_rows
                if r.get("id")
            ]
            sb.table("flashcard_cards").insert(payloads).execute()
            inserted_cards = len(payloads)
    except Exception as e:
        # Card-population failure shouldn't undo the stack creation — the
        # user can always add cards later.  Log and continue.
        logger.warning(
            "[flashcards] create_stack card-fill failed stack=%s: %s",
            stack["id"], e,
        )

    return {
        "id":         stack["id"],
        "name":       stack["name"],
        "type":       stack["type"],
        "card_count": inserted_cards,
        "created_at": stack["created_at"],
    }


@user_router.get("/stacks/{stack_id}", response_model=FlashcardStackItem)
async def get_stack(
    stack_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Detail endpoint — handles both 'auto:*' virtual ids and persisted UUIDs.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        stack_id,
    )


def _get_stack_sync(user_id: str, token: str, stack_id: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    if stack_id.startswith("auto:"):
        if not _is_auto_stack_id(stack_id):
            raise HTTPException(404, "Stack not found.")
        if stack_id == "auto:due":
            count = _count_due_vocab(sb, user_id)
        elif stack_id == "auto:all_vocab":
            count = _count_user_vocab(sb)
        elif stack_id == "auto:recent":
            all_cnt = _count_user_vocab(sb)
            count = min(_RECENT_LIMIT, all_cnt) if all_cnt is not None else None
        elif stack_id == "auto:needs_review":
            count = _count_struggling_vocab(sb)
        else:
            raise HTTPException(404, "Stack not found.")
        return {
            "id":           stack_id,
            "name":         _AUTO_STACK_NAMES[stack_id],
            "type":         "auto",
            "card_count":   count,
            "count_failed": count is None,
        }

    # Persisted stack — RLS hides other users' rows so an empty result == 404.
    try:
        res = (
            sb.table("flashcard_stacks")
            .select("id, name, type, filter_config, created_at")
            .eq("id", stack_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[flashcards] get_stack failed id=%s: %s", stack_id, e)
        raise HTTPException(500, "Could not load stack.")

    if not res.data:
        raise HTTPException(404, "Stack not found.")
    row = res.data[0]
    count_failed = False
    try:
        cnt: int | None = int((
            _apply_flashcard_eligible_vocab(
                sb.table("flashcard_cards")
                .select("id, user_vocabulary!inner(id)", count="exact")
                .eq("stack_id", stack_id),
                prefix="user_vocabulary.",
            )
            .limit(1)
            .execute()
        ).count or 0)
    except Exception as e:
        logger.warning("[flashcards] get_stack count failed id=%s: %s", stack_id, e)
        cnt = None
        count_failed = True
    return {
        "id":            row["id"],
        "name":          row["name"],
        "type":          row.get("type") or "manual",
        "filter_config": row.get("filter_config"),
        "card_count":    cnt,
        "count_failed":  count_failed,
        "created_at":    row.get("created_at"),
    }


@user_router.delete("/stacks/{stack_id}", status_code=204)
async def delete_stack(
    stack_id: str,
    authorization: str | None = Header(default=None),
):
    """
    Auto-stacks are virtual — return 400 instead of 404 so a confused
    caller doesn't think the stack vanished.  Manual stacks delete via the
    RLS-scoped client; ON DELETE CASCADE on flashcard_cards cleans up
    membership rows automatically.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _delete_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        stack_id,
    )


def _delete_stack_sync(user_id: str, token: str, stack_id: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    if stack_id.startswith("auto:"):
        raise HTTPException(400, "Auto-stacks cannot be deleted.")

    try:
        res = sb.table("flashcard_stacks").delete().eq("id", stack_id).execute()
    except Exception as e:
        logger.error("[flashcards] delete_stack failed id=%s: %s", stack_id, e)
        raise HTTPException(500, "Could not delete stack.")

    # RLS makes a non-owner's delete return zero rows rather than raising —
    # surface that as 404 so the UI can clear stale state.
    if not res.data:
        raise HTTPException(404, "Stack not found.")
    return None


# ── Card endpoints + due queue + review (Step 4) ─────────────────────────────


_VOCAB_FIELDS = (
    "id, headword, audio_headword, definition_vi, definition_en, "
    "ipa, example_sentence, "
    "context_sentence, topic, category, source_type, created_at, "
    # PR-A: pulled into the SELECT so the manual-stack JOIN path can
    # post-filter skipped rows in memory.  `_vocab_card_view` strips it
    # from the response so the field never leaks to the frontend.
    "is_skipped"
)


def _fetch_reviews_by_vocab(sb, vocab_ids: list[str]) -> dict[str, dict]:
    """
    Bulk-fetch flashcard_reviews for a set of vocabulary ids and return as
    a {vocab_id: review_row} map.  RLS scopes to the caller's rows so this
    can never leak another user's SRS state.

    Chunks by ``_VOCAB_ID_CHUNK`` to stay under PostgREST URL limits and
    raises on DB errors instead of swallowing them (mục 836 đợt 2).
    """
    deduped = list(dict.fromkeys(vid for vid in vocab_ids if vid))
    if not deduped:
        return {}
    out: dict[str, dict] = {}
    for start in range(0, len(deduped), _VOCAB_ID_CHUNK):
        chunk = deduped[start : start + _VOCAB_ID_CHUNK]
        res = (
            sb.table("flashcard_reviews")
            .select("vocabulary_id, interval_days, ease_factor, review_count, "
                    "lapse_count, last_reviewed_at, next_review_at")
            .in_("vocabulary_id", chunk)
            .execute()
        )
        for row in (res.data or []):
            if row.get("vocabulary_id"):
                out[row["vocabulary_id"]] = row
    return out


@user_router.get("/stacks/{stack_id}/cards")
async def list_cards_in_stack(
    stack_id: str,
    authorization: str | None = Header(default=None),
):
    """
    List cards in a stack — handles both 'auto:*' virtual ids (resolved
    against user_vocabulary with the matching filter) and persisted UUIDs
    (resolved through flashcard_cards JOIN user_vocabulary).

    Each card includes its current SRS state, or null when the user has
    never reviewed that vocabulary entry.  SRS is shared across stacks,
    so a card returned from stack A and from stack B carries the same
    review record (acceptance criterion §12).
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _list_cards_in_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        stack_id,
    )


def _list_cards_in_stack_sync(user_id: str, token: str, stack_id: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    vocab_rows: list[dict] = []
    try:
        if stack_id.startswith("auto:"):
            if not _is_auto_stack_id(stack_id):
                raise HTTPException(404, "Bộ thẻ này không tồn tại.")

            if stack_id == "auto:due":
                vocab_rows = _fetch_due_vocab_cards(sb, user_id)
            elif stack_id == "auto:needs_review":
                # PR-B redefine: this stack now represents SRS struggle —
                # vocab the user has lapsed on at least once during flashcard
                # review.  Re-study is the right intervention (vs the AI
                # grammar-verdict triage flow which lives on My Vocab).
                #
                # Order: highest lapse_count first, then lowest ease_factor
                # as tiebreaker (more difficult cards rise to the top).
                # `_VOCAB_FIELDS` doesn't include the SRS columns, so we
                # fetch reviews separately and merge below in the same
                # `_fetch_reviews_by_vocab` step the manual-stack path uses.
                review_rows: list[dict] = []
                offset = 0
                while True:
                    page = (
                        sb.table("flashcard_reviews")
                        .select("vocabulary_id, lapse_count, ease_factor")
                        .gt("lapse_count", 0)
                        .order("lapse_count", desc=True)
                        .order("ease_factor", desc=False)
                        .order("id", desc=False)
                        .range(offset, offset + _DUE_REVIEW_PAGE - 1)
                        .execute()
                    ).data or []
                    review_rows.extend(page)
                    if len(page) < _DUE_REVIEW_PAGE:
                        break
                    offset += len(page)
                vocab_ids = _ordered_due_vocab_ids(review_rows)
                if not vocab_ids:
                    vocab_rows = []
                else:
                    fetched: list[dict] = []
                    for start in range(0, len(vocab_ids), _VOCAB_ID_CHUNK):
                        chunk = vocab_ids[start : start + _VOCAB_ID_CHUNK]
                        page = (
                            _apply_flashcard_eligible_vocab(
                                sb.table("user_vocabulary").select(_VOCAB_FIELDS)
                                .in_("id", chunk)
                            )
                            .execute()
                        ).data or []
                        fetched.extend(page)
                    # Preserve the lapse-priority ordering by re-keying.
                    by_id = {v["id"]: v for v in fetched if v.get("id")}
                    vocab_rows = [by_id[vid] for vid in vocab_ids if vid in by_id]
            else:
                if stack_id not in ("auto:all_vocab", "auto:recent"):
                    raise HTTPException(404, "Bộ thẻ này không tồn tại.")
                builder = _apply_flashcard_eligible_vocab(
                    sb.table("user_vocabulary").select(_VOCAB_FIELDS)
                )
                if stack_id == "auto:recent":
                    builder = builder.order("created_at", desc=True).limit(_RECENT_LIMIT)
                else:
                    builder = builder.order("created_at", desc=True)
                vocab_rows = (builder.execute().data or [])
        else:
            # Manual stack: confirm it exists & is owned (RLS), then JOIN
            # flashcard_cards through user_vocabulary with the shared
            # flashcard-eligibility filters applied directly in PostgREST.
            stack = (
                sb.table("flashcard_stacks")
                .select("id")
                .eq("id", stack_id)
                .limit(1)
                .execute()
            )
            if not stack.data:
                raise HTTPException(404, "Bộ thẻ này không tồn tại.")
            cards = (
                _apply_flashcard_eligible_vocab(
                    sb.table("flashcard_cards")
                    .select(f"vocabulary_id, added_at, user_vocabulary!inner({_VOCAB_FIELDS})")
                    .eq("stack_id", stack_id),
                    prefix="user_vocabulary.",
                )
                .order("added_at", desc=True)
                .execute()
            ).data or []
            vocab_rows = [c["user_vocabulary"] for c in cards if c.get("user_vocabulary")]
    except HTTPException:
        raise
    except Exception as e:
        logger.error("[flashcards] list_cards_in_stack failed stack=%s: %s", stack_id, e)
        raise HTTPException(500, "Could not load cards.")

    try:
        review_map = _fetch_reviews_by_vocab(sb, [r["id"] for r in vocab_rows if r.get("id")])
    except Exception as e:
        logger.error("[flashcards] list_cards_in_stack reviews fetch failed stack=%s: %s", stack_id, e)
        raise HTTPException(500, "Could not load cards.")
    return {
        "stack_id": stack_id,
        "cards":    _with_audio(
            [_vocab_card_view(r, review_map.get(r["id"])) for r in vocab_rows]),
    }


@user_router.post("/stacks/{stack_id}/cards", status_code=201)
async def add_card_to_stack(
    stack_id: str,
    body: AddCardRequest,
    authorization: str | None = Header(default=None),
):
    """
    Add a vocabulary entry to a manual stack.  Auto-stacks reject — they're
    rule-defined, not curated.  UNIQUE(stack_id, vocabulary_id) catches
    duplicates and we surface those as 409 with a clear message so the
    "Add to flashcard" button (Step 7) can render a helpful toast.

    `needs_review` vocab is blocked here as defense-in-depth.  The frontend
    already hides the +Stack button for those rows (Day 2 dogfood UX
    polish), but enrolling AI-flagged-as-incorrect vocab into spaced
    repetition would teach the wrong form, so the route refuses too.
    Users must promote / fix the entry first (e.g. accept upgrade or edit).
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _add_card_to_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        stack_id,
        body,
    )


def _add_card_to_stack_sync(user_id: str, token: str, stack_id: str, body: AddCardRequest):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    if stack_id.startswith("auto:"):
        raise HTTPException(400, "Auto-stacks are managed automatically.")

    # Block needs_review vocab before the insert.  RLS on user_vocabulary
    # already scopes the SELECT to the caller, so a foreign vocab_id reads
    # as an empty result and we let the existing INSERT-time RLS error
    # path (404 below) handle it — no information leak.
    try:
        vocab_lookup = (
            sb.table("user_vocabulary")
            .select("source_type, is_archived, is_skipped, is_pending")
            .eq("id", body.vocabulary_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[flashcards] add_card_to_stack vocab lookup failed: %s", e)
        raise HTTPException(500, "Could not add card.")

    if vocab_lookup.data:
        vocab_row = vocab_lookup.data[0]
        if vocab_row.get("is_archived") or vocab_row.get("is_skipped") or vocab_row.get("is_pending"):
            raise HTTPException(
                400,
                "Từ này không còn trong sổ từ đang học nên chưa thêm được vào nhóm.",
            )
        if vocab_row.get("source_type") == "needs_review":
            raise HTTPException(
                400,
                "Vocab cần xem lại không thể đưa vào flashcard. "
                "Hãy chỉnh lại từ trước khi học.",
            )

    try:
        ins = (
            sb.table("flashcard_cards")
            .insert({"stack_id": stack_id, "vocabulary_id": body.vocabulary_id})
            .execute()
        )
    except Exception as e:
        msg = str(e).lower()
        if "duplicate" in msg or "unique" in msg or "23505" in msg:
            raise HTTPException(409, "Card already in this stack.")
        # The migration's INSERT WITH CHECK (caller owns both stack AND vocab)
        # surfaces as a 403/permission error from PostgREST when violated —
        # treat as 404 so an attacker can't probe foreign ids.
        if "policy" in msg or "row-level" in msg or "permission" in msg:
            raise HTTPException(404, "Stack or vocabulary not found.")
        logger.error("[flashcards] add_card_to_stack failed: %s", e)
        raise HTTPException(500, "Could not add card.")

    if not ins.data:
        raise HTTPException(404, "Stack or vocabulary not found.")
    return ins.data[0]


@user_router.delete("/stacks/{stack_id}/cards/{vocab_id}", status_code=204)
async def remove_card_from_stack(
    stack_id: str,
    vocab_id: str,
    authorization: str | None = Header(default=None),
):
    """Remove a card from a manual stack — auto-stacks reject."""
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _remove_card_from_stack_sync,
        auth_user["id"],
        _bearer_token(authorization),
        stack_id,
        vocab_id,
    )


def _remove_card_from_stack_sync(user_id: str, token: str, stack_id: str, vocab_id: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    if stack_id.startswith("auto:"):
        raise HTTPException(400, "Auto-stacks are managed automatically.")

    try:
        res = (
            sb.table("flashcard_cards")
            .delete()
            .eq("stack_id", stack_id)
            .eq("vocabulary_id", vocab_id)
            .execute()
        )
    except Exception as e:
        logger.error("[flashcards] remove_card failed stack=%s vocab=%s: %s",
                     stack_id, vocab_id, e)
        raise HTTPException(500, "Could not remove card.")

    if not res.data:
        raise HTTPException(404, "Card not found in this stack.")
    return None


@user_router.get("/due")
async def get_due_cards(
    limit: int = 20,
    authorization: str | None = Header(default=None),
):
    """
    Cards whose next_review_at is at or before now (UTC), oldest first.
    Includes the user_vocabulary detail so the frontend can render the
    flip card without a follow-up GET.

    Brand-new vocabulary entries with no flashcard_reviews row yet are
    considered "due" too — they need an initial review for SRS to start
    tracking them.  This is implemented by including all user_vocabulary
    rows that have no matching review record AND limiting the slug.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_due_cards_sync,
        auth_user["id"],
        _bearer_token(authorization),
        limit,
    )


def _get_due_cards_sync(user_id: str, token: str, limit: int):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    limit = max(1, min(int(limit or 20), 100))
    now = datetime.now(timezone.utc)
    cutoff_iso = due_cutoff(now).isoformat()

    # Primary: scheduled-review queue.
    try:
        review_rows = (
            sb.table("flashcard_reviews")
            .select("vocabulary_id, interval_days, ease_factor, review_count, "
                    "lapse_count, last_reviewed_at, next_review_at")
            .lte("next_review_at", cutoff_iso)
            .order("next_review_at", desc=False)
            .limit(limit)
            .execute()
        ).data or []
    except Exception as e:
        logger.error("[flashcards] due reviews fetch failed: %s", e)
        raise HTTPException(500, "Could not load due queue.")

    if not review_rows:
        return {"cards": []}

    vocab_ids = [r["vocabulary_id"] for r in review_rows if r.get("vocabulary_id")]
    try:
        vocab_rows = (
            sb.table("user_vocabulary")
            .select(_VOCAB_FIELDS)
            .in_("id", vocab_ids)
            .eq("is_archived", False)
            .eq("is_skipped", False)  # PR-A: skipped vocab vanishes from due queue
            .eq("is_pending", False)  # Sprint 10.4
            .execute()
        ).data or []
    except Exception as e:
        logger.error("[flashcards] due vocab join failed: %s", e)
        raise HTTPException(500, "Could not load due queue.")

    by_vocab = {v["id"]: v for v in vocab_rows if v.get("id")}
    cards = []
    for r in review_rows:
        v = by_vocab.get(r["vocabulary_id"])
        if not v:
            # Vocabulary archived, skipped, or deleted — drop from queue
            # rather than surfacing a phantom card.
            continue
        cards.append(_vocab_card_view(v, r))
    return {"cards": _with_audio(cards)}


@user_router.get("/due/count", response_model=FlashcardDueCountResponse)
async def get_due_count(authorization: str | None = Header(default=None)):
    """
    Lightweight counter for the dashboard "X thẻ đến hạn" badge — separate
    endpoint so the badge doesn't pull full card payloads on every refresh.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_due_count_sync,
        auth_user["id"],
        _bearer_token(authorization),
    )


def _get_due_count_sync(user_id: str, token: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)
    count = _count_due_vocab(sb, user_id)
    if count is None:
        raise HTTPException(503, _COUNT_ERROR_DETAIL)
    return {"count": count}


def _load_review_receipt(sb, user_id: str, client_review_id: str) -> dict | None:
    """Fail closed when retry identity cannot be checked safely."""
    try:
        result = (
            sb.table("flashcard_review_log")
            .select("id, user_id, vocabulary_id, rating, client_review_id")
            .eq("user_id", user_id)
            .eq("client_review_id", client_review_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[flashcards] idempotency lookup failed user=%s key=%s: %s",
            user_id, client_review_id, exc,
        )
        raise HTTPException(500, "Could not verify review idempotency.")
    return (result.data or [None])[0]


def _review_receipt_conflicts(receipt: dict, vocab_id: str, rating: str) -> bool:
    return (receipt.get("vocabulary_id") != vocab_id
            or receipt.get("rating") != rating)


def _is_review_idempotency_conflict(exc: Exception) -> bool:
    """Recognize only migration 212's stable SQLSTATE + exact message."""
    code = getattr(exc, "code", None)
    message = getattr(exc, "message", None)
    if exc.args and isinstance(exc.args[0], dict):
        code = code or exc.args[0].get("code")
        message = message or exc.args[0].get("message")
    return (str(code or "") == "22023"
            and message == "client_review_id is already bound to different input")


@user_router.post("/{vocab_id}/review")
async def submit_review(
    vocab_id: str,
    body: ReviewRequest,
    authorization: str | None = Header(default=None),
):
    """
    Self-rate a card. The client operation ID, rate-limit receipt, and SRS
    state are committed as one replay-safe transaction by migration 212.

    Two-step flow:
      1. Look up the existing flashcard_reviews row (or fall back to
         per-vocab defaults — ease=2.5, interval=1, count=0, lapse=0).
         Validates that the vocab belongs to the caller via the SELECT
         on user_vocabulary (RLS hides foreign rows).
      2. Compute the next derived state and let the RPC atomically claim the
         operation ID + UPSERT the shared SRS row.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _submit_review_sync,
        auth_user["id"],
        _bearer_token(authorization),
        vocab_id,
        body,
    )


def _submit_review_sync(
    user_id: str,
    token: str,
    vocab_id: str,
    body: ReviewRequest,
):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    # Serialize per-user review writes on the same user_id key used by D1 attempts
    # (Mục 1144 · D-1480); kp_evidence stays outside the lock.
    client_review_id = str(body.client_review_id) if body.client_review_id else str(uuid.uuid4())
    with learner_write_lock(str(user_id)):
        rpc_res, headword = _submit_review_locked(
            sb, user_id, vocab_id, body, client_review_id,
        )

    # ── Phase 1: a self-rating is a direct recall signal on the word's vocab KP
    # (source=srs_review, +1 good/easy, -1 again/hard). Best-effort — the helper
    # swallows all errors (no-op until migrations 128/129 land, and skips words
    # with no matching vocab_card KP), so it never affects the review response.
    persisted = (rpc_res.data or [None])[0] if isinstance(rpc_res.data, list) else rpc_res.data
    if not isinstance(persisted, dict):
        logger.error("[flashcards] review RPC returned no receipt vocab=%s", vocab_id)
        raise HTTPException(500, "Could not confirm saved review.")

    replayed = persisted.get("replayed")
    if not isinstance(replayed, bool):
        logger.error("[flashcards] review RPC returned invalid replay flag vocab=%s", vocab_id)
        raise HTTPException(500, "Could not confirm saved review.")

    if not replayed:
        kp_evidence.record_srs_review(
            user_id, headword, body.rating,
            context={"vocabulary_id": vocab_id})

    # Prefer the authoritative persisted row (server-incremented review_count)
    # for the response; fall back to the Python state if the RPC returned nothing.
    return {
        "vocab_id":       vocab_id,
        "status":         "success",
        "replayed":       replayed,
        "next_review_at": persisted.get("next_review_at"),
        "interval_days":  persisted.get("interval_days"),
        "ease_factor":    persisted.get("ease_factor"),
        "review_count":   persisted.get("review_count"),
    }


def _submit_review_locked(
    sb,
    user_id: str,
    vocab_id: str,
    body: ReviewRequest,
    client_review_id: str,
):
    existing_receipt = _load_review_receipt(sb, user_id, client_review_id) if body.client_review_id else None
    if existing_receipt:
        if _review_receipt_conflicts(existing_receipt, vocab_id, body.rating):
            raise HTTPException(409, "Thẻ này đã được lưu với mức đánh giá khác. Tải lại trang để ôn tiếp.")
    else:
        try:
            enforce_flashcard_rate_limit(
                user_id=user_id,
                daily_limit=settings.FLASHCARD_DAILY_REVIEW_LIMIT,
            )
        except HTTPException as limit_error:
            # The original request may have committed between our first lookup
            # and the quota count. Recover that lost ACK instead of rejecting a
            # now-persisted replay at the exact daily boundary.
            if limit_error.status_code != 429 or not body.client_review_id:
                raise
            existing_receipt = _load_review_receipt(sb, user_id, client_review_id)
            if not existing_receipt:
                raise
            if _review_receipt_conflicts(existing_receipt, vocab_id, body.rating):
                raise HTTPException(409, "Thẻ này đã được lưu với mức đánh giá khác. Tải lại trang để ôn tiếp.")

    # Confirm the vocab belongs to the caller before writing review state.
    try:
        v_check = (
            sb.table("user_vocabulary")
            .select("id, headword")  # headword feeds the KP evidence signal (Phase 1)
            .eq("id", vocab_id)
            .eq("is_pending", False)  # Sprint 10.4: pending vocab isn't reviewable
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[flashcards] review vocab check failed: %s", e)
        raise HTTPException(500, "Could not record review.")
    if not v_check.data:
        raise HTTPException(404, "Từ này không còn trong sổ từ của bạn.")

    # Existing review row, or defaults on first review.
    try:
        existing = (
            sb.table("flashcard_reviews")
            .select("interval_days, ease_factor, review_count, lapse_count, last_reviewed_at, next_review_at")
            .eq("vocabulary_id", vocab_id)
            .limit(1)
            .execute()
        ).data or []
    except Exception as e:
        # Log ONLY the exception class name (0 PII); never fall back to defaults
        # because writing 1-day/ease-2.5 would wipe a mature card's schedule.
        logger.warning("[flashcards] review existing fetch failed: %s", type(e).__name__)
        raise HTTPException(503, "Máy chủ đang bận. Bạn thử lại nhé.") from None

    if existing:
        cur = existing[0]
    else:
        cur = {"interval_days": 1, "ease_factor": 2.5, "review_count": 0, "lapse_count": 0}

    # Duck-typed object for srs.update_srs.
    class _R:  # noqa: N801 — local single-use shim
        pass
    r = _R()
    r.interval_days = cur["interval_days"]
    r.ease_factor   = cur["ease_factor"]
    r.review_count  = cur["review_count"]
    r.lapse_count   = cur["lapse_count"]

    try:
        new_state = update_srs(
            r,
            body.rating,
            last_reviewed_at=cur.get("last_reviewed_at"),
            next_review_at=cur.get("next_review_at"),
        )
    except ValueError as ve:
        # Pydantic already rejected unknown ratings, but a future caller
        # bypassing the model still gets a 422 here rather than 500.
        raise HTTPException(422, str(ve))

    # Atomic + idempotent write via migration 212. The Python
    # update_srs above stays the single source of truth for the derived fields
    # (interval/ease/next_review); the RPC increments review_count/lapse_count
    # SERVER-SIDE so two concurrent reviews of the same card don't lose an
    # increment (which would under-count the mastery threshold). lapse_delta is
    # the rating-determined increment (0 or 1), independent of the stale read.
    lapse_delta = int(new_state["lapse_count"]) - int(cur["lapse_count"])
    try:
        rpc_res = sb.rpc("fn_apply_srs_review_idempotent", {
            "p_client_review_id": client_review_id,
            "p_vocab_id":         vocab_id,
            "p_rating":           body.rating,
            "p_interval":         new_state["interval_days"],
            "p_ease":             new_state["ease_factor"],
            "p_lapse_delta":      lapse_delta,
            "p_last_reviewed_at": new_state["last_reviewed_at"],
            "p_next_review_at":   new_state["next_review_at"],
        }).execute()
    except Exception as e:
        if _is_review_idempotency_conflict(e):
            raise HTTPException(409, "Thẻ này đã được lưu với mức đánh giá khác. Tải lại trang để ôn tiếp.")
        logger.error("[flashcards] review RPC failed: %s", e)
        raise HTTPException(500, "Could not save review.")

    return rpc_res, (v_check.data[0] or {}).get("headword")


@user_router.get("/stats", response_model=FlashcardStatsResponse)
async def get_stats(authorization: str | None = Header(default=None)):
    """
    Summary stats for the flashcards landing page.  Cheap counts only —
    heavier analytics (heatmaps, streaks) are out of scope per §1.
    """
    auth_user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        _get_stats_sync,
        auth_user["id"],
        _bearer_token(authorization),
    )


def _get_stats_sync(user_id: str, token: str):
    _require_flashcards_enabled(user_id)
    sb = _user_sb(token)

    def _count(table: str, **filters) -> int | None:
        try:
            b = sb.table(table).select("id", count="exact")
            for k, v in filters.items():
                if k.endswith("__lte"):
                    b = b.lte(k[:-5], v)
                elif k.endswith("__gte"):
                    b = b.gte(k[:-5], v)
                else:
                    b = b.eq(k, v)
            return int((b.limit(1).execute()).count or 0)
        except Exception as e:
            logger.warning("[flashcards] stats %s count failed: %s", table, e)
            return None

    total_vocab = _count("user_vocabulary", is_archived=False)
    total_reviewed = _count("flashcard_reviews")
    due_now = _count_due_vocab(sb, user_id)
    manual_stacks = _count("flashcard_stacks")
    failures = [
        name for name, value in (
            ("total_vocab", total_vocab),
            ("total_reviewed", total_reviewed),
            ("due_now", due_now),
            ("manual_stacks", manual_stacks),
        )
        if value is None
    ]
    return {
        "total_vocab":     total_vocab,
        "total_reviewed":  total_reviewed,
        "due_now":         due_now,
        "manual_stacks":   manual_stacks,
        "failures":        failures,
    }
