"""routers/reading_student.py — student-facing Reading reads (Sprint 20.2 + 20.3 + 20.5).

Three libraries, ten endpoints (all auth-gated, mirroring the listening user_router):

  L1 Vocab (Sprint 20.2)
    GET  /api/reading/vocab                       — list published L1 passages (cards)
    GET  /api/reading/vocab/{slug}                — passage + glossary + light Qs
    POST /api/reading/vocab/{slug}/check          — grade Qs server-side, instant feedback

  L2 Skill (Sprint 20.3)
    GET  /api/reading/skill                       — list published L2 skill exercises
    GET  /api/reading/skill/{slug}                — exercise + skill-tagged Qs
    POST /api/reading/skill/{slug}/check          — grade Qs server-side

  L3 Full Test (Sprint 20.5 + 20.6 resilience)
    GET   /api/reading/test                                       — list published L3 tests
    GET   /api/reading/test/{test_id}                             — test + 3 passages + 40 Qs (keys stripped)
    POST  /api/reading/test/{test_id}/attempts                    — start: create attempt (started_at NOW)
    GET   /api/reading/test/{test_id}/attempts/in-progress  (20.6)— resume: user's open attempt for this test
    POST  /api/reading/test/attempts/{attempt_id}/renderer-affinity— atomically pin Legacy/Next player
    PATCH /api/reading/test/attempts/{attempt_id}/answers   (20.6)— auto-save one answer (debounced client-side)
    POST  /api/reading/test/attempts/{attempt_id}/submit          — submit + grade + finalize attempt

L1/L2 are ungraded practice (instant per-Q feedback, no attempt rows). L3 is the
graded path: ONE attempt per test (Q7 — continuous 60-min, 3 parts, 40 Qs in a
single reading_test_attempts row), with a 1-active-attempt invariant per (user,
test) — starting a new attempt abandons any open one. Answer keys are STRIPPED
from every student detail fetch (column selection — strip-keys watch-item) and
grading is server-side via `answer_matches`.
"""

from __future__ import annotations

import asyncio
import contextlib
import threading
import hashlib
import logging
import re
import secrets
import time
import weakref
from collections import deque
from datetime import datetime, timezone
from typing import Any, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from config import settings
from database import supabase_admin
from services import content_read_monitor
from services.maintenance_guard import ablock_new_work, block_new_work
from services.maintenance_guard import MAINTENANCE_RESPONSES
from services.core_attempt_observation import (
    admit_start, bind_owned_attempt, note_abandoned_exam_attempts, note_persisted_exam_result, observe_operation,
)
from services.class_assignment_service import (
    DeadlinePassedError,
    ItemNotFoundError,
    TaskMismatchError,
    validate_class_item_for_test,
)
from routers.auth import get_supabase_user
from services.listening_test_grader import answer_matches
from services.reading_diagnostic_engine import build_reading_diagnostic
from services import reading_solution
from services.cambridge_access_gate import (
    CAMBRIDGE_COHORT_REQUIRED_MESSAGE,
    apply_cambridge_review_gate,
    hidden_cambridge_ids,
    is_cambridge_paper,
    learner_cambridge_cohort_status,
    require_active_cohort_for_cambridge,
)
from services import kp_registry
from services import other_open_attempt
from services import test_data_visibility
from services.request_safety import request_client_ip
from services.reading_practice_support import (
    ReadingPracticeCheck, ReadingPracticeDetail, checked_evidence,
    validated_support, word_count, digest,
)
from services.active_player_lifecycle import (
    is_active_player_expired_error,
    is_resume_active,
    require_resume_active,
    resume_expires_at,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/reading", tags=["reading"])

_DIFFICULTY_VALUES = {"foundation", "intermediate", "advanced"}
_SKILL_TAG_VALUES = {
    "skimming", "scanning", "detail", "main_idea", "inference",
    "vocabulary_in_context", "reference_cohesion", "writer_view_TFNG",
}
_EXCERPT_CHARS = 180
_EXCERPT_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s")
_EXCERPT_STANDALONE_LABEL_RE = re.compile(
    r"^\s*(?:\*\*|__)?[A-Z][.:)]?(?:\*\*|__)?[.:)]?\s*$"
)
_EXCERPT_INLINE_BOLD_LABEL_RE = re.compile(
    r"^\s*(?:\*\*|__)[A-Z][.:)]?(?:\*\*|__)[.:)]?\s+"
)
_EXCERPT_RULE_RE = re.compile(r"^\s*(?:-{3,}|\*{3,})\s*$")
_EXCERPT_MD_MARKERS_RE = re.compile(r"[#>*_`~\[\]()]")
_EXCERPT_WHITESPACE_RE = re.compile(r"\s+")


async def _require_auth(authorization: str | None) -> dict:
    return await get_supabase_user(authorization)


# ── reading-access-tracking Part B — share-link + anonymous helpers ───

async def _optional_auth(authorization: str | None) -> Optional[dict]:
    """Return the user dict for a valid Bearer token, else None — never raises.
    Anonymous (share-link) callers have no token, so submit/review must not hard-
    require auth; ownership is then established by the anon_id capability token."""
    if not authorization:
        return None
    try:
        return await get_supabase_user(authorization)
    except Exception:
        return None


async def _is_admin(authorization: str | None) -> bool:
    """Soft admin check — returns bool, never raises (mirrors routers/health.py).
    Lets the mock-review console reach a sealed/other-user attempt's rich
    review without touching _fetch_attempt_owned's ownership contract for
    every other (write-path) caller."""
    if not authorization:
        return False
    from routers.admin import require_admin
    try:
        await require_admin(authorization)
        return True
    except Exception:
        return False


# PC-J436 (PC-J408 G2): the exam routes' sync bodies run in worker threads.
# Before, each body ran in one piece on the single event loop, so one learner's
# start / submit / autosave never overlapped; submit reads the saved answers
# and only then compare-and-sets the attempt, so an autosave landing in between
# would be acknowledged yet never graded. One learner's exam writes therefore
# stay serialised in this process; different learners run in parallel.
# submit/autosave verify ownership before deriving locks from the stored row.
# Authenticated attempts take learner then attempt (start takes only learner).
# Share attempts take only the attempt lock: an optional Bearer or a reused
# anon capability must not serialise independent share attempts.
_learner_write_locks: weakref.WeakValueDictionary = weakref.WeakValueDictionary()


def _learner_write_lock(key: str) -> asyncio.Lock:
    lock = _learner_write_locks.get(key)
    if lock is None:
        lock = _learner_write_locks[key] = asyncio.Lock()
    return lock


def _learner_key(user: Optional[dict], anon_id: str | None) -> str:
    return f"user:{user['id']}" if user else f"anon:{anon_id}"


async def _attempt_write_keys(attempt_id: str, user: Optional[dict], anon_id: str | None) -> tuple[str, ...]:
    if user is None and not anon_id:
        raise HTTPException(401, "Authentication required")
    attempt = await asyncio.to_thread(_fetch_attempt_owned, attempt_id, user, anon_id)
    # Use the canonical ID only after ownership succeeds. The sync write body
    # re-fetches the attempt under these locks to see the latest mutable state.
    attempt_key = f"attempt:{attempt['id']}"
    owner = attempt.get("user_id")
    return (f"user:{owner}", attempt_key) if owner else (attempt_key,)


async def _learner_write(keys: tuple[str, ...], fn, *args):
    """Run the sync write ``fn(*args)`` in a worker thread under the given locks."""
    async with contextlib.AsyncExitStack() as held:
        for key in keys:
            await held.enter_async_context(_learner_write_lock(key))
        work = asyncio.ensure_future(asyncio.to_thread(fn, *args))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            # A thread cannot be interrupted: keep the lock until it ends, however
            # often this request is cancelled, so the learner's next write still
            # sees this one's result. asyncio.wait never cancels ``work``.
            while not work.done():
                with contextlib.suppress(asyncio.CancelledError):
                    await asyncio.wait({work})
            if not work.cancelled():
                work.exception()  # retrieve it: no "exception never retrieved"
            raise


def _gen_anon_id() -> str:
    """An unguessable capability token that OWNS an anonymous attempt (sent back
    on submit/review). Secret + random — never sequential/guessable."""
    return secrets.token_urlsafe(24)


def _client_ip(request: Request | None) -> str | None:
    # X-Real-IP → rightmost untrusted XFF hop → peer (request_safety.py).
    # Only configured proxy CIDRs may be skipped; an invalid hop stops the
    # scan. The same rule keys the ingress/TTS budgets (PC-J202/J183, PC-J520).
    return request_client_ip(request)


# ── Per-IP throttle for the anonymous share start (PC-J120) ───────────
# Every POST /test/share/{token}/attempts inserts a reading_test_attempts row
# and needs no account, so one valid token could create rows without bound.
# In-memory sliding window, per worker (same posture as routers/tts.py and
# RequestSafetyMiddleware): N workers/instances allow N× the budget. Keyed on
# _client_ip, so caller-supplied XFF hops cannot mint fresh budgets. Past
# _SHARE_START_MAX_TRACKED live addresses, new ones share one overflow bucket
# instead of growing the dict.
_SHARE_START_PER_MINUTE = 60
_SHARE_START_RATE_LIMIT_MESSAGE = "Bạn đã mở bài đọc quá nhiều lần. Vui lòng thử lại sau 1 phút."
_SHARE_START_WINDOW_SECONDS = 60
_SHARE_START_MAX_TRACKED = 10_000
_SHARE_START_OVERFLOW_KEY = "\0overflow"
_share_start_hits: dict[str, deque] = {}


def _throttle_share_start(request: Request | None) -> None:
    ip = _client_ip(request)
    if not ip:
        return
    now = time.monotonic()
    cutoff = now - _SHARE_START_WINDOW_SECONDS
    if ip not in _share_start_hits and len(_share_start_hits) >= _SHARE_START_MAX_TRACKED:
        for key in [k for k, q in _share_start_hits.items() if not q or q[-1] <= cutoff]:
            del _share_start_hits[key]
        if len(_share_start_hits) >= _SHARE_START_MAX_TRACKED:
            ip = _SHARE_START_OVERFLOW_KEY
    hits = _share_start_hits.setdefault(ip, deque())
    while hits and hits[0] <= cutoff:
        hits.popleft()
    if len(hits) >= _SHARE_START_PER_MINUTE:
        retry_after = max(1, int(hits[0] - cutoff) + 1)
        logger.info("[reading] share start BLOCK ip budget=%d/min", _SHARE_START_PER_MINUTE)
        raise HTTPException(
            status_code=429,
            detail={
                "error": "rate_limit_exceeded",
                "message": _SHARE_START_RATE_LIMIT_MESSAGE,
                "limit": _SHARE_START_PER_MINUTE,
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        )
    hits.append(now)


def _hash_anon_src(ip: str | None) -> str | None:
    """Salted hash of the client IP for the attempts dashboard (Part C). NEVER
    stores the raw IP. Fail-LOUD in production when READING_ANON_SALT is unset
    (an empty salt would make the hash brute-forceable → defeats the privacy
    purpose); a clearly dev-only fallback keeps local development working."""
    if not ip:
        return None
    salt = settings.READING_ANON_SALT
    if not salt:
        if (settings.ENVIRONMENT or "").lower() == "production":
            raise HTTPException(
                500,
                "READING_ANON_SALT is not configured — refusing to record an "
                "anonymous source unsalted (privacy).",
            )
        salt = "dev-only-insecure-salt"
    return hashlib.sha256((salt + "|" + str(ip)).encode("utf-8")).hexdigest()[:16]


def _fetch_attempt_owned(attempt_id: str, user: Optional[dict], anon_id: str | None) -> dict:
    """Fetch an attempt with ownership enforced for BOTH attempt kinds:
      • authenticated attempt (user_id set) → the caller's auth user_id must
        match (403 otherwise);
      • anonymous attempt (user_id NULL) → the caller must present the matching
        secret anon_id capability token (403 otherwise — NOT "any anonymous").
    Replaces the user_id-only _fetch_attempt_or_404 on the shared (auth+anon)
    paths (submit / review / answers)."""
    # No credential at all (no auth token AND no anon_id) → 401 before any DB
    # work. A caller must present *something* that could own an attempt; this
    # also preserves the pre-Part-B "requires auth" contract for bare requests.
    if user is None and not anon_id:
        raise HTTPException(401, "Authentication required")
    res = (
        supabase_admin.table("reading_test_attempts")
        .select("*").eq("id", attempt_id).limit(1).execute()
    )
    if not res.data:
        raise HTTPException(404, "Attempt not found")
    row = res.data[0]
    owner = row.get("user_id")
    if owner:
        if not user or user.get("id") != owner:
            raise HTTPException(403, "Attempt belongs to another user")
    else:
        stored = row.get("anon_id")
        if not anon_id or not stored or not secrets.compare_digest(str(anon_id), str(stored)):
            raise HTTPException(403, "Attempt belongs to another session")
    return row


def _resolve_share(test_id_or_token: str, *, by_token: bool) -> dict:
    """Resolve a published test for share-link access. by_token=True looks the
    test up by its metadata.share.token and validates expiry (expired/rotated →
    403); by_token=False is a direct test_id (used after the token check). A
    valid share-link is itself the access grant — it BYPASSES the F1 password
    lock by design (D0-approved)."""
    if by_token:
        res = (
            supabase_admin.table("reading_tests")
            .select("id,test_id,title,module,time_limit_minutes,passage_count,"
                    # exam_only MUST be projected: the reservation gate reads it
                # off this row, and a column the query never fetched is always
                # None — the gate silently passed everything through
                # (Codex review, PR #862).
                "total_questions,band_target,status,updated_at,metadata,exam_only,"
                "is_public,public_practice_enabled")
            .eq("metadata->share->>token", test_id_or_token)
            .eq("status", "published")
            .limit(1)
            .execute()
        )
        if not res.data:
            raise HTTPException(404, "Liên kết không hợp lệ hoặc đã bị thay thế.")
        test = res.data[0]
    else:
        test = _fetch_published_test(test_id_or_token)
    share = ((test.get("metadata") or {}).get("share") or {})
    token = share.get("token")
    if not token or token != (test_id_or_token if by_token else share.get("token")):
        raise HTTPException(404, "Liên kết không hợp lệ hoặc đã bị thay thế.")
    expires = share.get("expires_at")
    if expires:
        try:
            exp = datetime.fromisoformat(str(expires).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            raise HTTPException(403, "Liên kết có thời hạn không hợp lệ.")
        if datetime.now(timezone.utc) > exp:
            raise HTTPException(403, "Liên kết đã hết hạn.")
    return test


def _plain_excerpt_text(text: str) -> str:
    """Strip inline markdown punctuation and collapse whitespace."""
    s = _EXCERPT_MD_MARKERS_RE.sub("", text)
    return _EXCERPT_WHITESPACE_RE.sub(" ", s).strip()


def _excerpt(body_markdown: str | None) -> str:
    """First ~180 chars of the passage body as a plain-text card preview.
    Strips heading, divider, and paragraph-label lines before flattening so
    reading cards begin with the passage prose."""
    raw = (body_markdown or "").strip()
    if not raw:
        return ""

    kept: list[str] = []
    for line in raw.splitlines():
        if (
            _EXCERPT_HEADING_RE.match(line)
            or _EXCERPT_RULE_RE.match(line)
            or _EXCERPT_STANDALONE_LABEL_RE.match(line)
        ):
            continue
        cleaned_line = _EXCERPT_INLINE_BOLD_LABEL_RE.sub("", line, count=1)
        if cleaned_line.strip():
            kept.append(cleaned_line)

    s = _plain_excerpt_text("\n".join(kept)) if kept else ""
    if not s:
        s = _plain_excerpt_text(raw)
    return s[:_EXCERPT_CHARS] + ("…" if len(s) > _EXCERPT_CHARS else "")


# ── List ──────────────────────────────────────────────────────────────


def _hidden_passage_ids(user: dict) -> list[str]:
    """TASK B2 — L1/L2 passages whose title marks them as staging test data."""
    if not test_data_visibility.hide_for(email=user.get("email"), user_id=user.get("id")):
        return []
    return test_data_visibility.hidden_title_ids("reading_passages")


def _list_vocab_passages_sync(
    user: dict,
    difficulty: str | None,
    tag: str | None,
    search: str | None,
    limit: int,
    offset: int,
) -> dict:
    """Read-only body of list_vocab_passages; runs in a worker thread."""
    q = (
        supabase_admin.table("reading_passages")
        .select(
            "id,slug,title,body_markdown,difficulty_level,topic_tags,"
            "image_url,word_count,estimated_minutes,created_at",
            count="exact",
        )
        .eq("library", "l1_vocab")
        .eq("status", "published")
        .order("created_at", desc=True)
        .order("id", desc=True)
        .range(offset, offset + limit - 1)
    )
    hidden_ids = _hidden_passage_ids(user)
    cam_hidden = hidden_cambridge_ids(
        supabase_admin,
        "reading_passages",
        user["id"],
        columns="id,slug,metadata",
        filters={"library": "l1_vocab", "status": "published"},
    )
    if cam_hidden:
        hidden_ids = sorted(set(hidden_ids) | set(cam_hidden))
    if hidden_ids:
        # Staging test data (TASK B2) + outside-cohort Cambridge rows — excluded in SQL so total/paging hold.
        q = q.not_.in_("id", hidden_ids)
    if difficulty:
        q = q.eq("difficulty_level", difficulty)
    if tag:
        q = q.contains("topic_tags", [tag])
    if search and search.strip():
        q = q.ilike("title", f"%{search.strip().replace('%', '').replace('_', '')}%")

    res = q.execute()
    items = []
    for row in res.data or []:
        items.append({
            "id":                row["id"],
            "slug":              row["slug"],
            "title":             row["title"],
            "excerpt":           _excerpt(row.get("body_markdown")),
            "difficulty_level":  row.get("difficulty_level"),
            "topic_tags":        row.get("topic_tags") or [],
            "image_url":         row.get("image_url"),
            "word_count":        word_count(row.get("body_markdown") or "") or None,
            "estimated_minutes": row.get("estimated_minutes"),
        })
    return {
        "items":  items,
        "total":  getattr(res, "count", None) or 0,
        "limit":  limit,
        "offset": offset,
    }


@router.get("/vocab")
async def list_vocab_passages(
    difficulty: str | None = Query(default=None),
    tag: str | None = Query(default=None),
    search: str | None = Query(default=None, alias="q", max_length=100),
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """List published L1 vocab-reading passages for the browse page. Returns
    card metadata + a derived excerpt (not the full body)."""
    user = await _require_auth(authorization)

    if difficulty is not None and difficulty not in _DIFFICULTY_VALUES:
        raise HTTPException(422, f"difficulty must be one of {sorted(_DIFFICULTY_VALUES)}")

    return await asyncio.to_thread(
        _list_vocab_passages_sync, user, difficulty, tag, search, limit, offset
    )


# ── Detail ────────────────────────────────────────────────────────────


def _fetch_published_passage(slug: str, library: str, *, include_support_metadata: bool = False) -> dict:
    """Fetch one published passage by slug for the given library. The column
    list deliberately excludes the answer key and explanation — student fetches
    never carry those (strip-keys watch-item)."""
    res = (
        supabase_admin.table("reading_passages")
        .select("id,slug,title,body_markdown,difficulty_level,topic_tags,"
                "image_url,glossary,skill_focus,word_count,estimated_minutes,metadata")
        .eq("slug", slug)
        .eq("library", library)
        .eq("status", "published")
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Reading passage not found or not published")
    row = res.data[0]
    # Surface the full Vietnamese translation + grammar_focus as clean top-level
    # fields; the raw metadata blob stays server-side (reading-translation-vi /
    # reading-l1l2-grammar-toggle). Absent → None / [], so the frontend hides the
    # corresponding toggle gracefully.
    meta = row.pop("metadata", None) or {}
    row["_cambridge_paper"] = {"slug": row.get("slug"), "metadata": meta}
    row["translation_vi"] = meta.get("translation_vi")
    row["grammar_focus"] = meta.get("grammar_focus") or []
    row["glossary"] = row.get("glossary") or []
    row["topic_tags"] = row.get("topic_tags") or []
    support = validated_support(meta, row.get("body_markdown") or "")
    row["practice_support"] = support.model_dump() if support else None
    row["word_count"] = word_count(row.get("body_markdown") or "") or None
    row["source_sha256"] = digest(row.get("body_markdown") or "")
    if include_support_metadata:
        row["_support_metadata"] = meta
    return row


def _require_passage_cohort_if_cambridge_sync(passage: dict, user_id: str) -> None:
    cam_paper = passage.pop("_cambridge_paper", None) or passage
    if is_cambridge_paper(cam_paper):
        require_active_cohort_for_cambridge(supabase_admin, cam_paper, user_id)


def _get_published_passage_detail_sync(slug: str, library: str, user_id: str) -> dict:
    """Shared read-only loader for L1/L2 detail routes; runs in a worker thread."""
    passage = _fetch_published_passage(slug, library)
    _require_passage_cohort_if_cambridge_sync(passage, user_id)

    q = (
        supabase_admin.table("reading_questions")
        .select("q_num,question_type,prompt,payload,skill_tag,sub_skill,order_num")
        .eq("passage_id", passage["id"])
        .order("order_num")
        .execute()
    )
    passage["questions"] = q.data or []
    # The optional stepper solution reveals the answer (its steps end in the
    # answer); L1/L2 have no post-check reveal path, so it must never ship pre-check.
    _strip_solution_from_payload(passage["questions"])
    return passage


def _get_vocab_passage_sync(slug: str, user_id: str) -> dict:
    """Read-only body of get_vocab_passage; runs in a worker thread."""
    return _get_published_passage_detail_sync(slug, "l1_vocab", user_id)


@router.get("/vocab/{slug}", response_model=ReadingPracticeDetail)
async def get_vocab_passage(
    slug: str,
    authorization: str | None = Header(default=None),
):
    """One published L1 passage + its glossary + light comprehension Qs with
    the answer key STRIPPED (answer + explanation withheld until /check)."""
    user = await _require_auth(authorization)
    passage = await asyncio.to_thread(_get_vocab_passage_sync, slug, user["id"])
    content_read_monitor.note_open(user["id"], "reading_vocab", str(slug))
    return passage


# ── Check (instant feedback, server-side) ─────────────────────────────


class _CheckItem(BaseModel):
    q_num:       int
    user_answer: Optional[str] = Field(default="")


class _CheckRequest(BaseModel):
    answers: list[_CheckItem] = Field(default_factory=list)
    source_sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


# Item 419 (READING-EXPLANATION-DISPLAY-CLEAN-1, D-453): some stored
# explanations (content batch expansion-20261015) carry internal English tags
# and SQL-style doubled quotes. This is a display mask only: learner responses
# get the cleaned text, while reading_questions.explanation and the
# grading_details snapshot keep the original, and provenance is computed on
# the original. Only these three exact tags are translated (case-sensitive);
# any other "(word-word)" stays, so real prose is never cut.
_LEARNER_EXPLANATION_TAGS = (
    ("(out-of-scope)", "(ngoài phạm vi bài)"),
    ("(lexical-overlap)", "(bẫy trùng từ)"),
    ("(half-correct)", "(chỉ đúng một nửa)"),
)
# A quote written as two single quotes at BOTH ends: ''…''. A lone apostrophe
# (John's, don't) never matches.
_DOUBLED_QUOTE_RE = re.compile(r"''([^\n]+?)''")


def _learner_explanation(text: str | None) -> str | None:
    """The explanation as a learner reads it. ``None`` and ``""`` come back as
    they are; text without a known tag or doubled quote is returned unchanged."""
    if not isinstance(text, str) or not text:
        return text
    for tag, label in _LEARNER_EXPLANATION_TAGS:
        text = text.replace(tag, label)
    return _DOUBLED_QUOTE_RE.sub(lambda m: "\u201c" + m.group(1) + "\u201d", text)


def _grade_one(question_row: dict, user_answer: str | None) -> dict:
    """Grade a single answer against a reading_questions row's answer key."""
    key = question_row.get("answer") or {}
    primary = key.get("answer")
    alternatives = key.get("alternatives") or []
    candidates = primary if isinstance(primary, list) else [primary]
    candidates = [c for c in candidates if c is not None]

    if question_row.get("question_type") == "mcq_multi":
        def selection(value):
            values = value if isinstance(value, list) else re.split(r"\s*[,;/]\s*", str(value or ""))
            labels = [str(item).strip().upper() for item in values]
            if not labels or any(not re.fullmatch(r"[A-Z]", label) for label in labels) \
                    or len(labels) != len(set(labels)):
                return None
            return frozenset(labels)
        submitted = selection(user_answer)
        expected_sets = [selection(primary), *(selection(item) for item in alternatives)]
        correct = submitted is not None and any(submitted == expected for expected in expected_sets if expected)
    else:
        correct = any(answer_matches(user_answer, str(c), alternatives) for c in candidates)
    expected_display = ", ".join(str(c) for c in candidates) if candidates else ""
    return {
        "q_num":       question_row["q_num"],
        "correct":     correct,
        "expected":    expected_display,
        "explanation": _learner_explanation(question_row.get("explanation")),
        "skill_tag":   question_row.get("skill_tag"),
    }


@router.post("/vocab/{slug}/check", response_model=ReadingPracticeCheck)
async def check_vocab_answers(
    slug: str,
    body: _CheckRequest,
    authorization: str | None = Header(default=None),
):
    """Grade submitted answers for a passage's light Qs and return per-question
    feedback (correct + expected + explanation + skill_tag). No persistence —
    L1 is ungraded practice."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_check_for, slug, "l1_vocab", body, user["id"])


# ── Sprint 20.3 — L2 Skill Practice ────────────────────────────────────


def _list_skill_exercises_sync(
    user: dict,
    difficulty: str | None,
    skill: str | None,
    search: str | None,
    limit: int,
    offset: int,
) -> dict:
    """Read-only body of list_skill_exercises; runs in a worker thread."""
    q = (
        supabase_admin.table("reading_passages")
        .select(
            "id,slug,title,body_markdown,difficulty_level,topic_tags,"
            "image_url,skill_focus,word_count,estimated_minutes,created_at",
            count="exact",
        )
        .eq("library", "l2_skill")
        .eq("status", "published")
        .order("created_at", desc=True)
        .order("id", desc=True)
        .range(offset, offset + limit - 1)
    )
    hidden_ids = _hidden_passage_ids(user)
    cam_hidden = hidden_cambridge_ids(
        supabase_admin,
        "reading_passages",
        user["id"],
        columns="id,slug,metadata",
        filters={"library": "l2_skill", "status": "published"},
    )
    if cam_hidden:
        hidden_ids = sorted(set(hidden_ids) | set(cam_hidden))
    if hidden_ids:
        # Staging test data (TASK B2) + outside-cohort Cambridge rows — excluded in SQL so total/paging hold.
        q = q.not_.in_("id", hidden_ids)
    if difficulty:
        q = q.eq("difficulty_level", difficulty)
    if skill:
        q = q.eq("skill_focus", skill)
    if search and search.strip():
        q = q.ilike("title", f"%{search.strip().replace('%', '').replace('_', '')}%")

    res = q.execute()
    items = []
    for row in res.data or []:
        items.append({
            "id":                row["id"],
            "slug":              row["slug"],
            "title":             row["title"],
            "excerpt":           _excerpt(row.get("body_markdown")),
            "difficulty_level":  row.get("difficulty_level"),
            "topic_tags":        row.get("topic_tags") or [],
            "image_url":         row.get("image_url"),
            "skill_focus":       row.get("skill_focus"),
            "word_count":        word_count(row.get("body_markdown") or "") or None,
            "estimated_minutes": row.get("estimated_minutes"),
        })
    return {
        "items":  items,
        "total":  getattr(res, "count", None) or 0,
        "limit":  limit,
        "offset": offset,
    }


@router.get("/skill")
async def list_skill_exercises(
    difficulty: str | None = Query(default=None),
    skill: str | None = Query(default=None),
    search: str | None = Query(default=None, alias="q", max_length=100),
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """List published L2 skill-practice exercises. The L2-specific filter is
    `skill` (`reading_passages.skill_focus`) — the primary IELTS reading skill
    the exercise targets, one of the D2 enum (skimming, scanning, detail,
    main_idea, inference, vocabulary_in_context, reference_cohesion,
    writer_view_TFNG). Returns card metadata + a derived excerpt; not the body."""
    user = await _require_auth(authorization)

    if difficulty is not None and difficulty not in _DIFFICULTY_VALUES:
        raise HTTPException(422, f"difficulty must be one of {sorted(_DIFFICULTY_VALUES)}")
    if skill is not None and skill not in _SKILL_TAG_VALUES:
        raise HTTPException(422, f"skill must be one of {sorted(_SKILL_TAG_VALUES)}")

    return await asyncio.to_thread(
        _list_skill_exercises_sync, user, difficulty, skill, search, limit, offset
    )


def _get_skill_exercise_sync(slug: str, user_id: str) -> dict:
    """Read-only body of get_skill_exercise; runs in a worker thread."""
    return _get_published_passage_detail_sync(slug, "l2_skill", user_id)


@router.get("/skill/{slug}", response_model=ReadingPracticeDetail)
async def get_skill_exercise(
    slug: str,
    authorization: str | None = Header(default=None),
):
    """One published L2 exercise (passage body + skill-tagged Qs, answer
    keys stripped from the fetch — strip-keys watch-item)."""
    user = await _require_auth(authorization)
    passage = await asyncio.to_thread(_get_skill_exercise_sync, slug, user["id"])
    content_read_monitor.note_open(user["id"], "reading_skill", str(slug))
    return passage


@router.post("/skill/{slug}/check", response_model=ReadingPracticeCheck)
async def check_skill_answers(
    slug: str,
    body: _CheckRequest,
    authorization: str | None = Header(default=None),
):
    """Grade L2 exercise answers server-side, return per-question feedback.
    No persistence (L2 is ungraded practice; the graded path is L3, 20.5)."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_check_for, slug, "l2_skill", body, user["id"])


# ── Shared check helper (DRY across L1 + L2) ──────────────────────────


def _check_for(slug: str, library: str, body: "_CheckRequest", user_id: str | None = None) -> dict:
    """Library-agnostic check: look up the passage by slug+library, load its
    questions with their answer keys (server-side only), grade each submitted
    answer via _grade_one. The fetch column list intentionally INCLUDES
    `answer`/`explanation` here — those never leave the server (they're used
    to grade + the grading response includes only the public-safe fields)."""
    passage = _fetch_published_passage(slug, library, include_support_metadata=True)
    cam_paper = passage.pop("_cambridge_paper", None) or passage
    require_active_cohort_for_cambridge(supabase_admin, cam_paper, user_id)
    if body.source_sha256 and body.source_sha256 != passage["source_sha256"]:
        raise HTTPException(409, "Reading passage changed; reload before checking")
    rows = (
        supabase_admin.table("reading_questions")
        .select("q_num,question_type,prompt,payload,answer,explanation,skill_tag")
        .eq("passage_id", passage["id"])
        .execute()
    )
    by_qnum = {r["q_num"]: r for r in (rows.data or [])}

    results = []
    for item in body.answers:
        qrow = by_qnum.get(item.q_num)
        if qrow is None:
            continue  # ignore answers to unknown q_nums
        result = _grade_one(qrow, item.user_answer)
        evidence = checked_evidence(passage.get("_support_metadata") or {}, passage.get("body_markdown") or "", qrow)
        result["evidence"] = evidence.model_dump() if evidence else None
        results.append(result)
    return {"results": results}


# ── Sprint 20.5 — L3 Full Test ────────────────────────────────────────


_READING_MODULES = {"academic", "general_training"}
# Re-exported under legacy names for admin_reading.py and existing tests (#433).
from services.reading_deadline import (
    SUBMIT_GRACE_SECONDS as _SUBMIT_GRACE_SECONDS,
    submit_deadline_passed as _submit_deadline_passed,
)
_DIAGNOSTIC_ATTEMPT_LIMIT = 8


def _strip_solution_from_payload(questions: list[dict]) -> None:
    """In-place: drop payload.solution from each question (reading-rich-test-
    solution). The rich solution reveals the answer + source, so it must never
    ship during the test — only the post-submit chữa-bài review surfaces it."""
    for q in questions:
        pl = q.get("payload")
        if isinstance(pl, dict):
            from services.mock_player_context import without_private_marking
            pl = without_private_marking(pl)
            pl.pop("solution", None)
            q["payload"] = pl


def _fetch_published_test(test_id: str) -> dict:
    """Fetch one published L3 test by test_id (TEXT UNIQUE — mig 086).
    404 on missing/draft/archived so admins can stage tests without exposing
    them to students.

    ``updated_at`` is included so the exam UI can version-gate its
    per-test localStorage cache (Sprint 20.13c, Interactive HTML
    Standards §5.1). Bumping the row (re-import, admin edit) invalidates
    any stale cached highlights/notes/etc.
    """
    res = (
        supabase_admin.table("reading_tests")
        .select("id,test_id,title,module,time_limit_minutes,passage_count,"
                # exam_only MUST be projected: the reservation gate reads it
                # off this row, and a column the query never fetched is always
                # None — the gate silently passed everything through
                # (Codex review, PR #862).
                "total_questions,band_target,status,updated_at,metadata,exam_only,"
                "is_public,public_practice_enabled,test_type")
        .eq("test_id", test_id)
        .eq("status", "published")
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Reading test not found or not published")
    return res.data[0]


def _require_test_unlocked(test: dict, password: str | None) -> None:
    """reading-access-tracking F1 — server-side password gate. If the test is
    locked (metadata.access.locked), the caller MUST supply the matching
    password; wrong/absent → 403. The lock is real: the bundle is never
    returned without the password (no frontend-only hiding). A valid share-link
    bypasses this (handled on the /share route, not here)."""
    access = (test.get("metadata") or {}).get("access") or {}
    if not access.get("locked"):
        return
    expected = access.get("password")
    # F1 — constant-time comparison (avoid a timing side channel on the lock
    # password). compare_digest only runs once both are non-empty strings.
    if (not expected or not password
            or not secrets.compare_digest(str(password).strip(), str(expected))):
        raise HTTPException(403, "Bài thi đang khoá — cần nhập đúng mật khẩu để truy cập.")


def _test_is_public(test: dict) -> bool:
    """Canonical visibility, with a deploy-order fallback for old rows/fakes."""
    if "is_public" in test:
        return bool(test.get("is_public"))
    return bool(test.get("public_practice_enabled")) or not bool(test.get("exam_only"))


def _assert_exam_content_allowed(test: dict, user_id, class_item: str | None = None,
                                 *, purpose="delivery", sitting_id=None, allow_admission=False) -> dict:
    """A test reserved for mock exams is served ONLY to a student sitting one.

    Hiding it from the browse list is not enough — a direct link (a bookmark, a
    URL passed between cohorts) went straight through the detail endpoint. But
    the mock runner itself loads Reading/Listening through these SAME student
    endpoints, so a blanket refusal would break the exam this flag protects: the
    entitlement is the sitting (mig 170).

    404, not 403: to anyone without a sitting the paper does not exist, and
    saying "forbidden" would confirm the test id is real.
    """
    from services.mock_paper_policy import authorize
    return authorize(supabase_admin, "reading", test["id"], user_id,
                     purpose=purpose, class_item_id=class_item,
                     sitting_id=sitting_id, allow_admission=allow_admission)


def _build_reading_test_detail(test_id: str, password: str | None = None,
                               user_id=None, class_item: str | None = None, sitting_id=None) -> dict:
    """Return the student-safe L3 test bundle with answer keys stripped.
    Enforces the lock gate (F1) unless the caller already owns an active,
    unexpired attempt for this test, then drops the raw metadata (never leak
    the password to the client)."""
    test = dict(_fetch_published_test(test_id))
    decision = _assert_exam_content_allowed(test, user_id, class_item, sitting_id=sitting_id)
    if not decision.get("attempt_id"):
        require_active_cohort_for_cambridge(supabase_admin, test, user_id)
    from services.mock_paper_policy import owned_delivery_snapshot
    attempt, snapshot = owned_delivery_snapshot(supabase_admin, "reading", test["id"], user_id, decision)
    if attempt is None:
        _require_test_unlocked(test, password)
    if snapshot is not None:
        from services.mock_player_context import reading_snapshot_bundle
        return reading_snapshot_bundle(snapshot, sign_images=_stamp_diagram_image_urls)
    locked = bool(((test.get("metadata") or {}).get("access") or {}).get("locked"))
    test.pop("metadata", None)
    test["locked"] = locked
    return _assemble_test_detail(test)


def _assemble_test_detail(test: dict) -> dict:
    """Assemble the student-safe bundle (passages + questions, answer keys +
    solution stripped) for an already-resolved, access-checked test row. Shared
    by the authed fetch (lock-gated) and the anonymous /share route (lock-
    bypassed). The caller must have already dropped metadata / set `locked`."""
    test.pop("metadata", None)

    passages_res = (
        supabase_admin.table("reading_passages")
        .select("id,slug,title,body_markdown,passage_order,word_count,"
                "estimated_minutes,topic_tags")
        .eq("test_id", test["id"])
        .eq("library", "l3_test")
        .order("passage_order")
        .execute()
    )
    passages = passages_res.data or []

    passage_ids = [p["id"] for p in passages]
    questions: list[dict] = []
    if passage_ids:
        q_res = (
            supabase_admin.table("reading_questions")
            # Sprint 20.14f-α — include `id` so the admin diagram-image
            # manager can address rows by UUID. The id column is public
            # (mig 086 has no policy restricting it) and the student
            # client ignores fields it doesn't use, so the additive
            # projection is safe.
            .select("id,q_num,question_type,prompt,payload,skill_tag,sub_skill,"
                    "order_num,passage_id")
            .in_("passage_id", passage_ids)
            .order("q_num")
            .execute()
        )
        questions = q_res.data or []

    # Stamp each question with its passage's order — saves the client a
    # second lookup when rendering the part header above each block.
    passage_order_by_id = {p["id"]: p.get("passage_order") for p in passages}
    for q in questions:
        q["passage_order"] = passage_order_by_id.get(q.get("passage_id"))

    # Sprint 20.14f-α — sign + emit `payload.image_url` for diagram /
    # flow-chart questions that carry an admin-uploaded image. The on-
    # row source-of-truth is `payload.template.image_storage_path`
    # (written by the admin upload endpoint); we mint a 2h signed URL
    # per request — never persist the signed URL. Matches the listening
    # `_sign_map_image_url` 2h student-fetch TTL.
    _stamp_diagram_image_urls(questions)

    # reading-rich-test-solution — the detailed solution rides payload.solution
    # (steps, source excerpt, answer reasoning). It MUST NOT leak during the
    # test: strip it here, same spirit as the answer-key strip. It's surfaced
    # only post-submit via the chữa-bài review endpoint (Part C).
    _strip_solution_from_payload(questions)

    # Mục 1297 — widen old matching_information rows missing choice lists when
    # the passage runs consecutively from A past H (never shorten below A–H).
    from services.mock_review_context import widen_matching_info_paragraph_labels_for_delivery
    widen_matching_info_paragraph_labels_for_delivery(passages, questions)

    test["passages"] = passages
    test["questions"] = questions
    return test


# Sprint 20.14f-α — student fetch helper. Lives at module scope so the
# unit tests can patch the signer without going through the full route.
_DIAGRAM_FLOW_TYPES = ("diagram_label_completion", "flow_chart_completion")
_DIAGRAM_IMAGE_TTL_STUDENT = 2 * 3600   # 2h — matches listening student fetch


def _stamp_diagram_image_urls(questions: list[dict]) -> None:
    """In-place: for each diagram_label / flow_chart question that has
    `payload.template.image_storage_path`, mint a signed URL and
    surface it as `payload.image_url`. Other questions are untouched.

    Best-effort: failures (bucket missing, signing error) leave
    `image_url` unset and the frontend falls back to the legacy
    ASCII mono-block render. The empty bucket case is the most likely
    production miss (bucket creation is the one out-of-band deploy
    step); the renderer handles `image_url` absent cleanly.
    """
    from config import settings

    bucket = settings.READING_IMAGES_BUCKET
    for q in questions:
        if q.get("question_type") not in _DIAGRAM_FLOW_TYPES:
            continue
        payload = q.get("payload") or {}
        template = payload.get("template") or {}
        storage_path = template.get("image_storage_path")
        if not storage_path:
            continue
        try:
            signed = supabase_admin.storage.from_(bucket).create_signed_url(
                storage_path, _DIAGRAM_IMAGE_TTL_STUDENT,
            )
            url = (signed or {}).get("signedURL") or (signed or {}).get("signed_url")
        except Exception as exc:                                              # pragma: no cover
            logger.warning(
                "[reading_image] sign URL for q_num=%s failed: %s",
                q.get("q_num"), exc,
            )
            url = None
        if url:
            # Use a mutable copy so the row's stored payload (already a
            # reference to the JSONB dict from supabase-py) isn't
            # mutated in a way that confuses upstream callers.
            payload = dict(payload)
            payload["image_url"] = url
            q["payload"] = payload


def _fetch_in_progress_payload(
    user_id: str | None,
    test_id: str,
    test: dict,
    *,
    raise_on_missing: bool,
    anon_id: str | None = None,
    class_item: str | None = None,
    sitting_id: UUID | None = None,
) -> dict | None:
    """Return the open in-progress attempt payload for ``test`` if present.
    Owned EITHER by an authenticated user (``user_id``) OR — for share-link
    takers — by an anonymous capability token (``anon_id``). Exactly one of the
    two is set by the caller; the other filter is omitted.

    ``class_item`` narrows the resume to THIS homework. Resuming is the one path
    that skips attempt creation, and creation is where the class link is
    stamped — so without the filter a student opening their homework would be
    offered an unfinished free-practice attempt on the same paper, resume it,
    submit it, and the class would still show the task as owed.

    The narrowing is deliberately ONE-WAY. Opening the same paper from the
    library (no ``class_item``) may still resume a linked homework attempt: the
    student is finishing the work they started, and the link they already
    earned goes on standing.
    """
    q = supabase_admin.table("reading_test_attempts").select(
        "*"
    )
    # Owner filter FIRST (the authed user_id, or the anonymous anon_id token),
    # then test + status. Exactly one ownership filter is applied.
    if anon_id is not None:
        q = q.eq("anon_id", anon_id)
    else:
        q = q.eq("user_id", user_id)
    q = q.eq("test_id", test["id"]).eq("status", "in_progress")
    if class_item:
        q = q.eq("class_assignment_item_id", class_item)
    if sitting_id:
        q = q.eq("sitting_id", str(sitting_id))
    res = (
        q.order("started_at", desc=True)
        .limit(1)
        .execute()
    )
    if not res.data or not is_resume_active(res.data[0]):
        if raise_on_missing:
            raise HTTPException(404, "No in-progress attempt for this test")
        return None

    row = res.data[0]
    from services.mock_paper_policy import guard_owned_attempt, attempt_receipt
    from services.mock_attempt_flags import review_flag_state
    guard_owned_attempt(supabase_admin, "reading", row, purpose="resume")
    from services.mock_paper_policy import load_marking_snapshot
    snapshot = load_marking_snapshot(supabase_admin, "reading", row)
    if snapshot is not None:
        test = snapshot["paper_row"]
    persisted_res = (
        supabase_admin.table("reading_attempt_answers")
        .select("q_num,user_answer,answered_at")
        .eq("attempt_id", row["id"])
        .order("q_num")
        .execute()
    )
    answers = [
        {
            "q_num":       a["q_num"],
            "user_answer": a.get("user_answer") or "",
            "answered_at": a.get("answered_at"),
        }
        for a in (persisted_res.data or [])
    ]
    return {
        **attempt_receipt(row),
        **review_flag_state(supabase_admin, "reading", row),
        "attempt_id":         row["id"],
        "source":             other_open_attempt.attempt_source(row),
        "test_id":            test_id,
        "status":             row["status"],
        "started_at":         row.get("started_at"),
        "answers":            answers,
        "time_limit_minutes": test["time_limit_minutes"],
        "renderer_affinity":  row.get("renderer_affinity"),
        "resume_expires_at":  row.get("resume_expires_at"),
        # EXAMREAD-0067 FR-005: the server decides, with the exact comparison
        # `submit` applies, whether this attempt can still be handed in.
        "submit_deadline_passed": _submit_deadline_passed(row, test),
        "server_now":         datetime.now(timezone.utc).isoformat(),
    }


class ReadingTestListItem(BaseModel):
    id: str
    test_id: Optional[str] = None
    title: Optional[str] = None
    module: Optional[str] = None
    time_limit_minutes: Optional[int] = None
    passage_count: Optional[int] = None
    total_questions: Optional[int] = None
    band_target: Optional[Any] = None
    created_at: Optional[str] = None
    user_best_score: Optional[int] = None
    user_best_total: Optional[int] = None
    user_attempt_count: int = 0
    user_submitted_attempt_count: int = 0
    user_has_resumable_attempt: bool = False
    user_latest_attempt_id: Optional[str] = None


class ReadingTestListResponse(BaseModel):
    items: list[ReadingTestListItem]
    total: int
    limit: int
    offset: int
    attempts_lookup_failed: bool = False


def _reading_attempt_time(att: dict, key: str) -> float:
    raw = att.get(key)
    if not isinstance(raw, str) or not raw.strip():
        return 0.0
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _list_reading_tests_sync(
    user: dict,
    module: str | None,
    test_type: str | None,
    limit: int,
    offset: int,
) -> dict:
    """Read-only body of list_reading_tests; runs in a worker thread."""
    hidden_ids = (
        test_data_visibility.hidden_title_ids("reading_public_practice_catalog")
        if test_data_visibility.hide_for(email=user.get("email"), user_id=user.get("id"))
        else []
    )
    cam_hidden = hidden_cambridge_ids(
        supabase_admin,
        "reading_public_practice_catalog",
        user["id"],
        columns="id,test_id,metadata",
        filters={"status": "published", "is_public": True},
    )
    if cam_hidden:
        hidden_ids = sorted(set(hidden_ids) | set(cam_hidden))

    q = (
        supabase_admin.table("reading_public_practice_catalog")
        .select("id,test_id,title,module,time_limit_minutes,passage_count,"
                "total_questions,band_target,created_at",
                count="exact")
        .eq("status", "published")
        .order("created_at", desc=True)
        .order("id", desc=True)
        .range(offset, offset + limit - 1)
    )
    if module:
        q = q.eq("module", module)
    if test_type == "mini":
        q = q.eq("test_type", "mini")
    else:
        q = q.eq("test_type", "full")
    # Visibility is an explicit admin choice, independent from mock/class use.
    q = q.eq("is_public", True)
    if hidden_ids:
        # Staging test data (TASK B2) — excluded in SQL so total/paging hold.
        q = q.not_.in_("id", hidden_ids)
    res = q.execute()
    rows = res.data or []
    test_ids = [r["id"] for r in rows if r.get("id")]

    user_best: dict[str, int] = {}
    user_best_attempt_id: dict[str, str] = {}
    user_best_rank: dict[str, tuple[float, float, int]] = {}
    user_best_total: dict[str, int] = {}
    user_count: dict[str, int] = {}
    user_submitted_count: dict[str, int] = {}
    submitted_candidates_by_test: dict[str, list[tuple[tuple[float, float, int], dict]]] = {}
    in_progress_latest_by_test: dict[str, tuple[tuple[float, int], dict]] = {}
    attempts_lookup_failed = False
    sittings_by_id: dict[str, dict] = {}
    if test_ids:
        from services.mock_exam_service import (
            is_sitting_result_visible,
            load_sitting_visibility_by_id,
        )
        from services.supabase_paging import fetch_all

        try:
            def _build_user_attempts_query():
                return (
                    supabase_admin.table("reading_test_attempts")
                    .select(
                        "id,test_id,score,status,submitted_at,created_at,"
                        "resume_expires_at,sitting_id,class_assignment_item_id"
                    )
                    .eq("user_id", user["id"])
                    .in_("test_id", test_ids)
                    .order("created_at")
                    .order("id")
                )

            att_rows = fetch_all(
                _build_user_attempts_query,
                label="reading_tests_user_attempts",
            )
            sitting_ids = sorted({
                str(att["sitting_id"]).strip()
                for att in att_rows
                if att.get("sitting_id") is not None and str(att.get("sitting_id")).strip()
            })
            if sitting_ids:
                sittings_by_id = load_sitting_visibility_by_id(
                    sitting_ids,
                    db=supabase_admin,
                )
            for idx, att in enumerate(att_rows):
                tid = att.get("test_id")
                if not tid:
                    continue
                sid = att.get("sitting_id")
                if sid is not None and str(sid).strip():
                    if not is_sitting_result_visible(sittings_by_id.get(str(sid).strip())):
                        continue
                user_count[tid] = user_count.get(tid, 0) + 1
                status = att.get("status")
                if status == "in_progress" and att.get("sitting_id") is None:
                    rank = (_reading_attempt_time(att, "created_at"), idx)
                    prev_in_progress = in_progress_latest_by_test.get(tid)
                    if prev_in_progress is None or rank > prev_in_progress[0]:
                        in_progress_latest_by_test[tid] = (rank, att)
                if status == "submitted":
                    user_submitted_count[tid] = user_submitted_count.get(tid, 0) + 1
                    aid = att.get("id")
                    if isinstance(aid, str) and aid.strip():
                        rank = (
                            _reading_attempt_time(att, "submitted_at"),
                            _reading_attempt_time(att, "created_at"),
                            idx,
                        )
                        submitted_candidates_by_test.setdefault(tid, []).append((rank, att))
        except Exception as exc:
            logger.warning("[reading] attempts lookup failed: %s", exc)
            attempts_lookup_failed = True
            user_best.clear()
            user_count.clear()
            user_submitted_count.clear()
            submitted_candidates_by_test.clear()
            in_progress_latest_by_test.clear()

    from services.library_attempt_visibility import (
        latest_reviewable_attempt_id_by_test,
        select_reviewable_attempt_ids,
    )

    reviewable_ids = select_reviewable_attempt_ids(
        submitted_candidates_by_test,
        skill="reading",
        db=supabase_admin,
        sittings_by_id=sittings_by_id,
    )
    # Mục 922 · D-1194 & Mục 1324 · D-1754: evaluate EVERY submitted attempt
    # against reviewable_ids and keep the winning attempt's ID right here (ties
    # go to the later-submitted attempt) so an unreviewable attempt never
    # contributes score or denominator.
    for tid, items in submitted_candidates_by_test.items():
        for rank, att in items:
            aid = str(att.get("id") or "").strip()
            if not aid or aid not in reviewable_ids:
                continue
            score = att.get("score")
            if isinstance(score, (int, float)) and not isinstance(score, bool):
                score_int = int(score)
                prev = user_best.get(tid)
                prev_rank = user_best_rank.get(tid)
                if (
                    prev is None
                    or score_int > prev
                    or (score_int == prev and (prev_rank is None or rank > prev_rank))
                ):
                    user_best[tid] = score_int
                    user_best_attempt_id[tid] = aid
                    user_best_rank[tid] = rank
    if user_best_attempt_id:
        from services.listening_test_grader import scored_question_count

        details_by_id: dict[str, Any] = {}
        best_ids = list(dict.fromkeys(user_best_attempt_id.values()))
        try:
            for start in range(0, len(best_ids), 100):
                batch = best_ids[start : start + 100]
                det_res = (
                    supabase_admin.table("reading_test_attempts")
                    .select("id,grading_details")
                    .in_("id", batch)
                    .execute()
                )
                for det_row in det_res.data or []:
                    rid = str(det_row.get("id") or "").strip()
                    if rid:
                        details_by_id[rid] = det_row.get("grading_details")
        except Exception as exc:
            logger.warning("[reading] best attempt grading_details lookup failed: %s", exc)
            details_by_id.clear()
        for tid, aid in user_best_attempt_id.items():
            details = details_by_id.get(aid)
            if isinstance(details, list):
                cnt = scored_question_count(details)
                if cnt > 0:
                    user_best_total[tid] = cnt
    user_latest_attempt_ids = latest_reviewable_attempt_id_by_test(
        submitted_candidates_by_test,
        reviewable_ids,
    )
    now_dt = datetime.now(timezone.utc)
    out_items = []
    for r in rows:
        tid = r["id"]
        out_items.append({
            **r,
            "user_best_score": user_best.get(tid),
            "user_best_total": user_best_total.get(tid),
            "user_attempt_count": user_count.get(tid, 0),
            "user_submitted_attempt_count": user_submitted_count.get(tid, 0),
            # Same rule as GET /attempts/in-progress, so "Làm tiếp" never leads to a refusal.
            "user_has_resumable_attempt": (
                tid in in_progress_latest_by_test
                and is_resume_active(in_progress_latest_by_test[tid][1], now=now_dt)
            ),
            "user_latest_attempt_id": user_latest_attempt_ids.get(tid),
        })
    return {
        "items":  out_items,
        "total":  getattr(res, "count", None) or 0,
        "limit":  limit,
        "offset": offset,
        "attempts_lookup_failed": attempts_lookup_failed,
    }


@router.get("/test", response_model=ReadingTestListResponse)
async def list_reading_tests(
    module: str | None = Query(default=None),
    test_type: str | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """List published L3 tests for the browse page. Returns card-shaped metadata
    only — passage bodies + questions live behind GET .../{test_id}.

    test_type segregates the FULL-test and MINI-test libraries (Reading mini
    test), reading the real ``test_type`` column (mig 158 — NOT NULL, CHECK
    full|mini; legacy NULL-metadata rows were backfilled to 'full'):
      - "mini" → ONLY mini tests.
      - "full" or omitted (default) → ONLY full tests.
    A mini is just a full test the admin flagged at import; the rest of the
    pipeline (passages/questions/grader) is identical."""
    user = await _require_auth(authorization)
    if module is not None and module not in _READING_MODULES:
        raise HTTPException(422, f"module must be one of {sorted(_READING_MODULES)}")
    if test_type is not None and test_type not in ("mini", "full"):
        raise HTTPException(422, "test_type must be 'mini' or 'full'")
    return await asyncio.to_thread(
        _list_reading_tests_sync, user, module, test_type, limit, offset
    )


@router.get("/test/{test_id}")
async def get_reading_test(
    test_id: str,
    authorization: str | None = Header(default=None),
    x_reading_password: str | None = Header(default=None, alias="X-Reading-Password"),
):
    """One L3 test — full bundle for the exam UI:
      • test metadata (module, time_limit_minutes, total_questions)
      • 3 passages (passage_order 1–3, body_markdown, title, slug)
      • their questions (answer keys STRIPPED — strip-keys watch-item;
        the column list deliberately excludes `answer` + `explanation`)

    Q7 (cluster 20.4c approval gate): ONE continuous attempt covers all
    three parts. The exam UI scrolls between them; the backend doesn't
    enforce a per-part lock here — that's a UX call in 20.6."""
    user = await _require_auth(authorization)
    detail = await asyncio.to_thread(
        _build_reading_test_detail, test_id, x_reading_password, user["id"]
    )
    content_read_monitor.note_open(user["id"], "reading_test", str(test_id))
    return detail


@router.get("/test/{test_id}/boot")
async def boot_reading_test(
    test_id: str,
    class_item: str | None = None,
    sitting_id: UUID | None = None,
    authorization: str | None = Header(default=None),
    x_reading_password: str | None = Header(default=None, alias="X-Reading-Password"),
):
    """Combined exam boot payload.

    Perf-1 collapses the previous frontend waterfall:
    GET /api/reading/test/{id} → GET /attempts/in-progress.
    The response keeps the existing detail payload under ``test`` and returns
    ``in_progress`` as either the existing resume payload or ``null``.
    """
    user = await _require_auth(authorization)
    payload = await asyncio.to_thread(
        _boot_reading_test_sync, test_id, x_reading_password, user["id"], class_item, sitting_id
    )
    content_read_monitor.note_open(user["id"], "reading_test", str(test_id))
    return payload


def _boot_reading_test_sync(test_id: str, x_reading_password: str | None, user_id: str,
                            class_item: str | None, sitting_id: UUID | None) -> dict:
    """Read-only body of boot_reading_test; runs in a worker thread."""
    test = _build_reading_test_detail(
        test_id, x_reading_password, user_id, class_item=class_item, sitting_id=sitting_id
    )
    in_progress = _fetch_in_progress_payload(
        user_id, test_id, test, raise_on_missing=False, class_item=class_item, sitting_id=sitting_id
    )
    # D-1245: the page resumes `in_progress` itself; only an attempt it does NOT offer needs a notice.
    other = {} if in_progress or sitting_id else other_open_attempt.best_effort(
        lambda: _other_open_reading_attempt(user_id, test["id"]), skill="reading")
    return {"test": test, "in_progress": in_progress, **other}


def _other_open_reading_attempt(user_id: str, test_uuid: str) -> dict | None:
    """The attempt a start would close (mig 088 allows one per learner and test), or
    the running mock exam that a start is refused for. Two reads at most."""
    rows = (supabase_admin.table("reading_test_attempts").select("*")
            .eq("user_id", user_id).eq("test_id", test_uuid).eq("status", "in_progress")
            .limit(1).execute().data or [])
    if not rows or not is_resume_active(rows[0]):
        return None
    row = rows[0]
    if row.get("sitting_id"):
        if not other_open_attempt.mock_attempt_is_live(supabase_admin, "reading", row):
            return None
        return other_open_attempt.describe(row, answered=None, closable=False)
    return other_open_attempt.describe_closing([(row, _count_saved_answers(row))])


def _count_saved_answers(attempt: dict) -> int:
    saved = (supabase_admin.table("reading_attempt_answers").select("user_answer")
             .eq("attempt_id", attempt["id"]).execute().data or [])
    return other_open_attempt.count_answered(saved)


def _unlock_reading_test_sync(test_id: str, password: str | None) -> dict:
    """Read-only body of unlock_reading_test; runs in a worker thread."""
    test = _fetch_published_test(test_id)
    _require_test_unlocked(test, password)
    return {"ok": True}


@router.post("/test/{test_id}/unlock")
async def unlock_reading_test(
    test_id: str,
    body: dict,
    authorization: str | None = Header(default=None),
):
    """reading-access-tracking F1 — verify a locked test's password. Returns
    {ok: true} so the client can proceed (and then send X-Reading-Password on
    the boot/fetch/start calls); wrong/absent password → 403. Unlocked tests
    return ok:true immediately."""
    await _require_auth(authorization)
    return await asyncio.to_thread(
        _unlock_reading_test_sync, test_id, (body or {}).get("password")
    )


# ── reading-access-tracking Part B — anonymous share-link access ──────
# NO auth: a valid, unexpired share-token IS the access grant (it bypasses the
# F1 lock by design). The bundle is still answer-key + solution stripped.


def _boot_shared_reading_test_sync(
    share_token: str,
    x_reading_anon: str | None,
) -> dict:
    """Read-only body of boot_shared_reading_test; runs in a worker thread."""
    test = _resolve_share(share_token, by_token=True)
    if is_cambridge_paper(test):
        raise HTTPException(403, CAMBRIDGE_COHORT_REQUIRED_MESSAGE)
    _assert_exam_content_allowed(test, None, purpose="practice")
    if not _test_is_public(test):
        # A share link is by definition anonymous, so there is no sitting to
        # check — a mock-exam paper can never be entitled through this route.
        # An admin who reserved a test after minting a link must not have that
        # link keep working (mig 170).
        raise HTTPException(404, "Không tìm thấy đề đọc này.")
    test_text_id = test.get("test_id")
    detail = dict(test)
    detail["locked"] = False              # the valid share token IS the grant (bypass F1)

    in_progress = None
    if x_reading_anon:
        in_progress = _fetch_in_progress_payload(
            None, test_text_id, detail, raise_on_missing=False,
            anon_id=x_reading_anon,
        )
    if in_progress and in_progress.get("paper_revision") is not None:
        from services.mock_paper_policy import load_marking_snapshot
        from services.mock_player_context import reading_snapshot_bundle
        snapshot = load_marking_snapshot(supabase_admin, "reading", {"id": in_progress["attempt_id"],
            "test_id": test["id"], "paper_revision": in_progress["paper_revision"]})
        detail = reading_snapshot_bundle(snapshot, sign_images=_stamp_diagram_image_urls)
        detail["locked"] = False
    else:
        detail = _assemble_test_detail(detail)
    return {"test": detail, "in_progress": in_progress}


@router.get("/test/share/{share_token}/boot")
async def boot_shared_reading_test(
    share_token: str,
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Anonymous boot via share-link. Validates the token + expiry, returns the
    student-safe bundle (lock bypassed), and — if the caller already holds an
    anon_id for an in-progress attempt on this test — the resume payload."""
    return await asyncio.to_thread(
        _boot_shared_reading_test_sync, share_token, x_reading_anon
    )


class _ReadingAttemptStartRequest(BaseModel):
    """Opt in to first-player renderer claiming for a new attempt.

    A missing body is the N-1 contract and stays pinned to the database's
    Legacy default. `claim-v1` deliberately inserts NULL so the stable player
    URL can atomically own the attempt before any answer mutation.
    """

    renderer_affinity_protocol: Literal["claim-v1"] | None = None
    purpose: Literal["practice", "assigned_practice", "mock_delivery"] | None = None
    mock_sitting_id: UUID | None = None
    # D-1245: the open attempts the learner agreed to close; missing = a page that does not ask.
    agreed_to_close: list[other_open_attempt.AgreedClose] | None = Field(default=None, max_length=100)


class _ReadingAttemptRendererAffinityRequest(BaseModel):
    renderer_affinity: Literal["legacy", "next"]


def _resolve_shared_start_test_sync(share_token: str) -> dict:
    """Resolve and gate a share-link test before maintenance / lock acquisition."""
    test = _resolve_share(share_token, by_token=True)
    if is_cambridge_paper(test):
        raise HTTPException(403, CAMBRIDGE_COHORT_REQUIRED_MESSAGE)
    _assert_exam_content_allowed(test, None, purpose="practice")
    if not _test_is_public(test):
        # Share links are anonymous by definition, so there is no sitting that
        # could entitle this. Gating the share BOOT alone left the start route
        # open: a token minted before the paper was reserved could still create
        # an owned attempt, and submit/review then exposes the answer key
        # (Codex adversarial review, 2026-07-26).
        raise HTTPException(404, "Không tìm thấy đề đọc này.")
    return test


_anon_start_locks_guard = threading.Lock()
_anon_start_locks: dict[tuple[str, str], tuple[threading.Lock, int]] = {}


@contextlib.contextmanager
def _anon_start_lock(anon_id: str, test_id: str):
    key = (str(anon_id), str(test_id))
    with _anon_start_locks_guard:
        lock, waiters = _anon_start_locks.get(key, (threading.Lock(), 0))
        _anon_start_locks[key] = (lock, waiters + 1)
    lock.acquire()
    try:
        yield
    finally:
        lock.release()
        with _anon_start_locks_guard:
            cur_lock, cur_waiters = _anon_start_locks[key]
            if cur_waiters <= 1:
                _anon_start_locks.pop(key, None)
            else:
                _anon_start_locks[key] = (cur_lock, cur_waiters - 1)


def _start_shared_reading_test_attempt_sync(
    test: dict,
    body: _ReadingAttemptStartRequest | None,
    anon_id: str,
    client_ip: str | None,
) -> dict:
    """Sync body of start_shared_reading_test_attempt; runs in a worker thread."""
    import uuid as _uuid

    test_uuid = test["id"]
    share = ((test.get("metadata") or {}).get("share") or {})

    admit_start()
    attempt_id = str(_uuid.uuid4())
    started_at = datetime.now(timezone.utc).isoformat()
    expires_at = resume_expires_at(started_at)
    payload = {
        "id":          attempt_id,
        "test_id":     test_uuid,
        "user_id":     None,                       # anonymous
        "anon_id":     anon_id,
        "share_token": share.get("token"),
        "attempt_purpose": "practice",
        "anon_src":    _hash_anon_src(client_ip),
        "status":      "in_progress",
        "answers":     [],
        "started_at":  started_at,
        "resume_expires_at": expires_at,
    }
    affinity_aware = body is not None and body.renderer_affinity_protocol == "claim-v1"
    if affinity_aware:
        payload["renderer_affinity"] = None
    # Maintain one active anonymous attempt per (anon_id, test): serialize
    # abandon + insert per (anon_id, test_id) because uniq_reading_test_attempts_active
    # only indexes user_id IS NOT NULL.
    with _anon_start_lock(anon_id, test_uuid):
        abandoned_result = (
            supabase_admin.table("reading_test_attempts")
            .update({"status": "abandoned"})
            .eq("anon_id", anon_id).eq("test_id", test_uuid).eq("status", "in_progress")
            .execute()
        )
        note_abandoned_exam_attempts(abandoned_result, test_id=test_uuid, anon_id=anon_id)
        inserted = supabase_admin.table("reading_test_attempts").insert(payload).execute()
    bind_owned_attempt(payload, started=True)
    from services.mock_paper_policy import attempt_receipt
    from services.mock_attempt_flags import review_flag_state
    canonical = inserted.data[0] if inserted.data else payload
    return {
        **attempt_receipt(canonical),
        **review_flag_state(supabase_admin, "reading", canonical),
        "attempt_id":         attempt_id,
        "anon_id":            anon_id,             # client MUST keep this (ownership)
        "started_at":         started_at,
        "time_limit_minutes": test.get("time_limit_minutes") or 60,
        "resume_expires_at":  expires_at,
        "renderer_affinity":   None if affinity_aware else "legacy",
        "server_now":         datetime.now(timezone.utc).isoformat(),
    }


@router.post("/test/share/{share_token}/attempts", responses=MAINTENANCE_RESPONSES)
@observe_operation("reading_exam", "start", correlate_by=("share_token", "body"))
async def start_shared_reading_test_attempt(
    share_token: str,
    request: Request,
    body: _ReadingAttemptStartRequest | None = None,
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Anonymous start via share-link. Validates the token, mints a NEW anon_id
    capability token (the client stores + replays it on submit/review) when one
    isn't supplied, records a SALTED IP hash (anon_src — never the raw IP), and
    creates an attempt with user_id NULL. Returns attempt_id + anon_id."""
    _throttle_share_start(request)        # before any DB read or write
    client_ip = _client_ip(request)
    test = await asyncio.to_thread(_resolve_shared_start_test_sync, share_token)

    # Keep ablock_new_work outside _learner_write and before minting anon_id.
    await ablock_new_work()  # FR-016: an anonymous start is always a NEW attempt
    if x_reading_anon:
        anon_id = x_reading_anon
        # Scope lock by (anon_id, test_id) — never bare _learner_key — so
        # unrelated share links with a reused anon_id do not queue behind each other.
        return await _learner_write(
            (f"anon:{anon_id}:{test['id']}",),
            _start_shared_reading_test_attempt_sync,
            test, body, anon_id, client_ip,
        )
    anon_id = _gen_anon_id()
    return await asyncio.to_thread(
        _start_shared_reading_test_attempt_sync,
        test, body, anon_id, client_ip,
    )


def _refuse_over_live_mock_attempt(user_id: str, test_uuid: str) -> list[str]:
    """D-1245: work for a class or practice never closes a mock exam attempt that the
    learner can still do. 409 ``mock_attempt_open``, before anything is closed.

    Returns the ids of open mock attempts that can no longer be done (exam ended or
    voided, resume window over); a start closes those as before, so a finished exam
    does not keep the test locked. An unreadable state raises 503 and closes nothing."""
    from services.mock_paper_policy import unavailable
    try:
        rows = (supabase_admin.table("reading_test_attempts").select("*")
                .eq("user_id", user_id).eq("test_id", test_uuid).eq("status", "in_progress")
                .execute().data or [])
    except Exception as exc:
        raise unavailable("start", "reading", test_uuid) from exc
    mocks = [row for row in rows if row.get("sitting_id")]
    for row in mocks:
        if other_open_attempt.mock_attempt_is_live(supabase_admin, "reading", row):
            raise HTTPException(409, {"reason": other_open_attempt.MOCK_ATTEMPT_OPEN})
    return [str(row["id"]) for row in mocks]


def _agreed_open_attempts(user_id: str, test_uuid: str, agreed: list) -> list[str]:
    """D-1245: the open attempts outside a mock exam that this start may close: 409 when
    one holds more than the learner agreed to give up, 503 when it cannot be read.

    An answer saved between this read and the close, a moment later, is not seen."""
    from services.mock_paper_policy import unavailable
    try:
        rows = (supabase_admin.table("reading_test_attempts").select("*")
                .eq("user_id", user_id).eq("test_id", test_uuid).eq("status", "in_progress")
                .is_("sitting_id", "null").execute().data or [])
        return other_open_attempt.ids_to_close(rows, _count_saved_answers, agreed)
    except HTTPException:
        raise
    except Exception as exc:
        raise unavailable("start", "reading", test_uuid) from exc


def _abandon_open_attempts(user_id: str, test_uuid: str, ended_mock_ids: list[str] | None = None,
                           agreed_ids: list[str] | None = None) -> None:
    """Maintain the 1-active-attempt invariant per (user, test). Mirrors the
    listening pattern (mig 068 / listening.py:4914) — any prior in-progress
    attempt for the same (user, test) is marked abandoned before a new one
    is created.

    Sprint 20.9 D2 — this is now the *application* leg of a two-layer
    invariant. The *database* leg is migration 088's partial unique index
    `uniq_reading_test_attempts_active`. Together they enforce Q7 even
    under concurrent POSTs: the abandon step usually wins; on the rare
    race where two starts both observe no in-progress row, the unique
    index rejects the second INSERT and the router retries (see
    `start_reading_test_attempt`).

    D-1245: an attempt of a mock exam is closed only when named in
    ``ended_mock_ids``, so one that opens right after the check stays open. With
    ``agreed_ids`` the same holds for every other attempt."""
    def close(narrow) -> None:
        abandoned_result = (
            narrow(supabase_admin.table("reading_test_attempts")
                   .update({"status": "abandoned"})
                   .eq("user_id", user_id)
                   .eq("test_id", test_uuid)
                   .eq("status", "in_progress"))
            .execute()
        )
        note_abandoned_exam_attempts(abandoned_result, test_id=test_uuid, user_id=user_id)

    if agreed_ids is None:
        close(lambda query: query.is_("sitting_id", "null"))
    for attempt_id in [*(agreed_ids or []), *(ended_mock_ids or [])]:
        close(lambda query: query.eq("id", attempt_id))


# Sprint 20.9 D2 — the partial unique index in mig 088 surfaces collisions as
# Postgres error 23505 (unique_violation); supabase-py wraps that in APIError
# with `code='23505'` on `.code` or `.details`. Bound the retry loop tightly:
# the abandon step on the next iteration will always succeed (it sees the row
# the other request inserted) and the next insert wins. Three tries is plenty
# headroom; we raise 503 only if the system is genuinely contended.
_START_RETRY_MAX = 3


def _is_unique_violation(exc: Exception) -> bool:
    """True when a supabase-py exception is a Postgres unique-constraint
    violation. supabase-py / postgrest-py surface this with PG error code
    `23505`; the exact attribute name varies across client versions, so we
    sniff both the attribute and the stringified payload."""
    code = getattr(exc, "code", None) or getattr(exc, "pgcode", None)
    if code == "23505":
        return True
    msg = str(exc)
    return "23505" in msg or "duplicate key" in msg.lower()


@router.post("/test/{test_id}/attempts", responses=MAINTENANCE_RESPONSES)
@observe_operation("reading_exam", "start", correlate_by=("test_id", "body", "class_item"))
async def start_reading_test_attempt(
    test_id: str,
    body: _ReadingAttemptStartRequest | None = None,
    class_item: str | None = None,
    authorization: str | None = Header(default=None),
    x_reading_password: str | None = Header(default=None, alias="X-Reading-Password"),
):
    """Open a new student attempt (Q7: one row per attempt; abandon any
    prior open attempt for this user+test). Returns the attempt_id +
    started_at + time_limit_minutes so the client can drive the countdown.
    The server's started_at is the authoritative anchor for the submit-time
    elapsed-check (Q5 server-guard, with a generous grace window).

    Sprint 20.9 D2: race-safe via the partial unique index in mig 088.
    Semantics under contention: newest start wins, prior in-progress is
    abandoned. Two concurrent POSTs from the same (user, test) will produce
    exactly one in_progress row in the DB; the loser retries its
    abandon-then-insert and wins next iteration."""
    user = await _require_auth(authorization)
    return await _learner_write(
        (_learner_key(user, None),), _start_reading_test_attempt_sync,
        test_id, body, class_item, x_reading_password, user,
    )


def _start_reading_test_attempt_sync(test_id: str, body: _ReadingAttemptStartRequest | None,
                                     class_item: str | None, x_reading_password: str | None,
                                     user: dict) -> dict:
    """Sync body of start_reading_test_attempt; runs in a worker thread."""
    import uuid
    from datetime import datetime, timezone

    test = _fetch_published_test(test_id)
    require_active_cohort_for_cambridge(supabase_admin, test, user["id"])
    # Reserved for a mock exam. Gating the DETAIL route was not enough: a caller
    # who starts an attempt here owns it, and the review endpoint trusts attempt
    # ownership rather than exam entitlement — so a blank submit then hands back
    # the passages, expected answers and solutions (Codex adversarial review,
    # 2026-07-26).
    decision = _assert_exam_content_allowed(test, user["id"], class_item,
        purpose=body.purpose if body and body.purpose else "delivery",
        sitting_id=body.mock_sitting_id if body else None, allow_admission=True)
    _require_test_unlocked(test, x_reading_password)   # F1 gate on start too
    test_uuid = test["id"]

    if decision["attempt_purpose"] == "mock_delivery":
        from services.mock_paper_policy import admit_mock_attempt
        admit_start()
        admitted = admit_mock_attempt(supabase_admin, "reading", test_uuid, user["id"],
            decision["mock_sitting_id"], affinity_protocol=body.renderer_affinity_protocol if body else None)
        bind_owned_attempt({"id": admitted["attempt_id"], "test_id": test_uuid,
            "user_id": user["id"], "status": admitted["status"]}, started=not admitted.get("acquired_existing"))
        from services.mock_attempt_flags import review_flag_state
        return {**admitted, **review_flag_state(supabase_admin, "reading", {"id": admitted["attempt_id"]}),
                "test_id": test_id}

    block_new_work()  # FR-016: a mock_delivery attempt (above) is part of a sitting that is running; this is NEW work

    if class_item:
        try:
            validate_class_item_for_test(
                supabase_admin, user["id"], class_item,
                skill="reading", test_id=test_uuid,
            )
        except DeadlinePassedError as exc:
            raise HTTPException(409, str(exc))
        except (ItemNotFoundError, TaskMismatchError) as exc:
            raise HTTPException(400, str(exc))

    admit_start()
    last_exc: Exception | None = None
    for _retry in range(_START_RETRY_MAX):
        # Again on every try: another tab or a mock exam may open an attempt between two tries.
        ended_mock_ids = _refuse_over_live_mock_attempt(user["id"], test_uuid)
        agreed_ids = (None if body is None or body.agreed_to_close is None
                      else _agreed_open_attempts(user["id"], test_uuid, body.agreed_to_close))
        _abandon_open_attempts(user["id"], test_uuid, ended_mock_ids, agreed_ids)
        attempt_id = str(uuid.uuid4())
        started_at = datetime.now(timezone.utc).isoformat()
        expires_at = resume_expires_at(started_at)
        payload = {
            "id":         attempt_id,
            "test_id":    test_uuid,
            "user_id":    user["id"],
            "attempt_purpose": decision["attempt_purpose"],
            "status":     "in_progress",
            "answers":    [],
            "started_at": started_at,
            "resume_expires_at": expires_at,
        }
        affinity_aware = body is not None and body.renderer_affinity_protocol == "claim-v1"
        if affinity_aware:
            payload["renderer_affinity"] = None
        # Class homework: stamp WHICH task this attempt is being done for, so
        # the ledger never has to work it out afterwards (mig 181). Validated
        # first — an unchecked id from the query string would let a student mark
        # any homework done with any paper.
        if class_item:
            payload["class_assignment_item_id"] = class_item
        try:
            inserted = supabase_admin.table("reading_test_attempts").insert(payload).execute()
        except Exception as exc:
            if _is_unique_violation(exc):
                # Another concurrent POST just inserted an in_progress row
                # between our abandon and our insert. Loop: re-abandon
                # (which will now see + abandon their row) and try again.
                last_exc = exc
                continue
            raise

        bind_owned_attempt(payload, started=True)
        from services.mock_paper_policy import attempt_receipt
        from services.mock_attempt_flags import review_flag_state
        canonical = inserted.data[0] if inserted.data else payload
        return {
            **attempt_receipt(canonical),
            **review_flag_state(supabase_admin, "reading", canonical),
            "attempt_id":         attempt_id,
            "test_id":            test_id,
            "status":             "in_progress",
            "started_at":         started_at,
            "time_limit_minutes": test["time_limit_minutes"],
            "resume_expires_at":  expires_at,
            "renderer_affinity":   None if affinity_aware else "legacy",
            "server_now":         datetime.now(timezone.utc).isoformat(),
        }

    logger.error(
        "start_reading_test_attempt: unique-violation retry budget exhausted "
        "for user=%s test=%s; last_exc=%s",
        user["id"], test_uuid, last_exc,
    )
    raise HTTPException(503, "Concurrent start contention — please retry.")


def _fetch_attempt_or_404(attempt_id: str, user_id: str) -> dict:
    res = (
        supabase_admin.table("reading_test_attempts")
        .select("*")
        .eq("id", attempt_id)
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Attempt not found")
    row = res.data[0]
    if row.get("user_id") != user_id:
        raise HTTPException(403, "Attempt belongs to another user")
    return row


def _claim_reading_attempt_renderer_affinity_sync(
    attempt_id: UUID,
    renderer_affinity: str,
    user: Optional[dict],
    x_reading_anon: str | None,
) -> dict:
    """Sync body of claim_reading_attempt_renderer_affinity; runs in a worker thread."""
    owned_attempt = _fetch_attempt_owned(str(attempt_id), user, x_reading_anon)
    require_resume_active(owned_attempt)
    owner_user_id = owned_attempt.get("user_id")
    try:
        result = supabase_admin.rpc(
            "fn_claim_reading_attempt_renderer_affinity",
            {
                "p_attempt_id": str(attempt_id),
                "p_user_id": owner_user_id,
                "p_anon_id": x_reading_anon if owner_user_id is None else None,
                "p_renderer_affinity": renderer_affinity,
            },
        ).execute()
    except Exception as exc:
        logger.error(
            "[reading-renderer-affinity] claim failed attempt=%s renderer=%s: %s",
            attempt_id,
            renderer_affinity,
            exc,
        )
        if is_active_player_expired_error(exc):
            require_resume_active(owned_attempt)
            raise HTTPException(410, "Attempt đã hết thời gian tiếp tục.") from exc
        raise HTTPException(
            500, "Không thể xác nhận phiên bản player. Hãy tải lại trang."
        )

    rows = result.data or []
    if len(rows) != 1:
        raise HTTPException(404, "Attempt không tồn tại")
    affinity = rows[0].get("renderer_affinity")
    if affinity not in {"legacy", "next"}:
        raise HTTPException(500, "Attempt chưa có renderer hợp lệ")
    return {"attempt_id": str(attempt_id), "renderer_affinity": affinity}


@router.post("/test/attempts/{attempt_id}/renderer-affinity")
async def claim_reading_attempt_renderer_affinity(
    attempt_id: UUID,
    body: _ReadingAttemptRendererAffinityRequest,
    authorization: str | None = Header(default=None),
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Claim a stable Reading player on first boot; never move it later.

    Both account-owned and anonymous share attempts use the same canonical
    column. Ownership is checked before the RPC for precise HTTP errors and is
    repeated inside the atomic UPDATE so a claim can never cross owners.
    """
    user = await _optional_auth(authorization)
    return await asyncio.to_thread(
        _claim_reading_attempt_renderer_affinity_sync,
        attempt_id,
        body.renderer_affinity,
        user,
        x_reading_anon,
    )


class _SubmitAnswerItem(BaseModel):
    q_num:       int
    user_answer: Optional[str] = Field(default="")


class _SubmitRequest(BaseModel):
    """Submit input. The 20.5 backend accepts the full answer set in the body
    (no PATCH-based incremental save yet — that's a 20.6 UX addition); the
    server discards anything not in the test's answer key, so partial sets
    are graded as "missing = incorrect" without rejecting the submit."""
    answers: list[_SubmitAnswerItem] = Field(default_factory=list)


@router.post("/test/attempts/{attempt_id}/submit")
@observe_operation("reading_exam", "submit", correlate_by=("attempt_id", "body"))
async def submit_reading_test_attempt(
    attempt_id: str,
    body: _SubmitRequest,
    authorization: str | None = Header(default=None),
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Finalize an L3 attempt: load the answer key, grade, write the
    immutable grading payload to the attempt row, return the result.

    Ownership is auth user_id (authenticated) OR the anon_id capability token
    (anonymous share-link attempts) — reading-access-tracking B.

    Q5 server-guard: if (now − started_at) exceeds the test's time_limit
    plus a 5-minute grace, the submit is rejected as expired. The grace
    absorbs clock skew + network latency between the client countdown
    hitting zero and the POST arriving."""
    user = await _optional_auth(authorization)
    return await _learner_write(
        await _attempt_write_keys(attempt_id, user, x_reading_anon), _submit_reading_test_attempt_sync,
        attempt_id, body, user, x_reading_anon,
    )


_REIMPORT_IN_PROGRESS_CODE = "reading_reimport_in_progress"
_REIMPORT_IN_PROGRESS_DETAIL = (
    "Đề đang được cập nhật nên chưa thể chấm bài lúc này. "
    "Các đáp án đã đồng bộ trước đó vẫn được giữ nguyên; "
    "nếu bạn vừa sửa đáp án chưa kịp lưu, hãy giữ nguyên trang và nộp lại sau ít phút."
)


def _reading_answer_key_for_attempt(attempt: dict, *, explanation_rows: list[dict] | None = None) -> list[dict]:
    """The answer key the final submit grades with (and recheck reuses).

    A frozen mock snapshot wins; otherwise the test's current question rows
    with scoring overrides applied — the path that produced
    ``grading_details``. Sync: call from a worker thread.
    """
    from services import mock_correction_service
    from services import reading_test_grader as grader
    from services.mock_paper_policy import frozen_answer_key
    answer_key = frozen_answer_key(supabase_admin, "reading", attempt)
    if answer_key is not None:
        return answer_key

    test_uuid = attempt["test_id"]
    # Pull every passage's reading_questions for this test, stamp each row
    # with its passage's passage_order so the grader's by_part rollup works.
    passages_res = (
        supabase_admin.table("reading_passages")
        .select("id,passage_order")
        .eq("test_id", test_uuid)
        .eq("library", "l3_test")
        .execute()
    )
    passages = passages_res.data or []
    if not passages:
        raise HTTPException(500, "Test bundle thiếu passage rows.")
    passage_order_by_id = {p["id"]: p.get("passage_order") for p in passages}

    q_res = (
        supabase_admin.table("reading_questions")
        .select("q_num,question_type,prompt,payload,answer,skill_tag,explanation,passage_id")
        .in_("passage_id", list(passage_order_by_id.keys()))
        .execute()
    )
    q_rows = q_res.data or []

    def _fail_reimport_503(reason: str) -> None:
        logger.warning("submit: test %s %s — returning 503", test_uuid, reason)
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": _REIMPORT_IN_PROGRESS_CODE,
                "message": _REIMPORT_IN_PROGRESS_DETAIL,
            },
        )

    passage_ids_with_questions = {
        row.get("passage_id") for row in q_rows if row.get("passage_id") is not None
    }
    if any(pid not in passage_ids_with_questions for pid in passage_order_by_id):
        _fail_reimport_503("has l3_test passage(s) with 0 questions during submit")
    answer_key = grader.collect_answer_key(q_rows, passage_order_by_id)
    answer_key = mock_correction_service.apply_scoring_overrides(
        "reading", test_uuid, answer_key, frozen_rows=explanation_rows,
    )
    if not answer_key:
        _fail_reimport_503("yielded empty answer_key during submit")
    return answer_key


def _submit_reading_test_attempt_sync(attempt_id: str, body: _SubmitRequest,
                                      user: Optional[dict], x_reading_anon: str | None) -> dict:
    """Sync body of submit_reading_test_attempt; runs in a worker thread."""
    from datetime import datetime, timezone

    from services import reading_test_grader as grader

    attempt = _fetch_attempt_owned(attempt_id, user, x_reading_anon)
    bind_owned_attempt(attempt)
    if attempt.get("status") == "submitted":
        # Mục 1156 / D-1513: best-effort backfill of missing/incomplete
        # mock_item_attempts rows on re-submit; never alters response/status.
        try:
            from services import mock_correction_service as _mcs

            _mcs.repair_item_observations("reading", attempt)
        except Exception:  # noqa: BLE001
            logger.warning(
                "[reading-submit] observation repair failed attempt=%s",
                attempt_id,
                exc_info=True,
            )
        # A mock parent retries this exact request when the first response is
        # lost. The grading write already committed, so returning the same
        # sealed acknowledgement is the only safe reconciliation: a 422 leaves
        # the parent unable to distinguish "already graded" from a malformed
        # submit and it never stamps the section as collected.
        sitting_id = attempt.get("sitting_id")
        if sitting_id:
            from services import mock_exam_service
            if mock_exam_service.is_sealed(sitting_id):
                receipt = {"received": True, "sitting_id": sitting_id, "sealed": True}
                from services import mock_correction_service
                capture = mock_correction_service.capture_required_envelope(
                    "reading", attempt, attempt.get("grading_details") or []
                )
                if capture:
                    receipt.update(capture)
                return receipt
        raise HTTPException(422, "Attempt đã submit rồi — không thể submit lại.")
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt status không hợp lệ.")
    require_resume_active(attempt)
    # CLASSARCHIVE-0030 FR-004: an archived class takes no hand-in, also from
    # an attempt started before the archive. The submitted replay above stays.
    from services.class_archive_service import require_class_attempt_accepts_work
    require_class_attempt_accepts_work(supabase_admin, attempt, surface="reading")

    # Resolve the test for the time-limit guard + Academic/GT routing.
    test_uuid = attempt["test_id"]
    from services.mock_paper_policy import load_marking_snapshot, guard_owned_attempt
    guard_owned_attempt(supabase_admin, "reading", attempt, purpose="submit")
    marking_snapshot = load_marking_snapshot(supabase_admin, "reading", attempt)
    if marking_snapshot is not None:
        test_row = marking_snapshot["paper_row"]
    else:
        test_res = (
            supabase_admin.table("reading_tests")
            .select("id,test_id,time_limit_minutes,module")
            .eq("id", test_uuid).limit(1).execute()
        )
        if not test_res.data:
            raise HTTPException(500, "Test row cho attempt này đã biến mất.")
        test_row = test_res.data[0]

    # Q5 server-guard: enforce the limit at submit (client countdown is the
    # primary UX layer; this is the backstop).
    #
    # Sprint 20.9 D4 — fail closed on malformed started_at (audit P2-1). The
    # 20.5 implementation defaulted elapsed_seconds=0 on parse failure or
    # missing value, which silently disabled the Q5 guard. A corrupted
    # `started_at` (e.g. a manual DB edit, a botched migration, or a future
    # storage-format change) would let a stale attempt grade as if it had
    # just started. Now we 422 instead — the guard fails closed, the
    # operator notices, and the integrity invariant survives.
    started_at_str = attempt.get("started_at")
    now = datetime.now(timezone.utc)
    if not started_at_str:
        logger.error("submit: attempt %s has no started_at — fail-closed (422)",
                     attempt_id)
        raise HTTPException(422, "Attempt thiếu started_at — không thể chấm điểm an toàn.")
    try:
        started = datetime.fromisoformat(started_at_str.replace("Z", "+00:00"))
    except (TypeError, ValueError) as exc:
        logger.error("submit: attempt %s has unparseable started_at=%r (%s) — fail-closed (422)",
                     attempt_id, started_at_str, exc)
        raise HTTPException(422, "Attempt có started_at không hợp lệ — không thể chấm điểm an toàn.")
    elapsed_seconds = int((now - started).total_seconds())
    limit_seconds = int(test_row["time_limit_minutes"]) * 60
    # 4-skill mock: the sitting's ONE total timer governs, not this section's
    # standalone limit — a 150-minute mock legitimately keeps Reading open well
    # past the 60-minute standalone Reading limit. Skip the section guard for
    # attempts bound to a mock sitting (the mock finalise path is the deadline).
    if not attempt.get("sitting_id") and elapsed_seconds > limit_seconds + _SUBMIT_GRACE_SECONDS:
        raise HTTPException(422, "Time limit exceeded — attempt expired.")

    from services import mock_correction_service
    try:
        explanation_rows = mock_correction_service.load_explanation_rows_with_retry(
            "reading", test_uuid,
        )
    except mock_correction_service.CorrectionError:
        if marking_snapshot is None:
            logger.warning(
                "submit: explanation lookup failed after retries test=%s (no snapshot) — returning 503",
                test_uuid,
            )
            raise HTTPException(
                status_code=503,
                detail=mock_correction_service.SUBMIT_READ_UNAVAILABLE_DETAIL,
            )
        logger.warning(
            "submit: explanation lookup failed after retries test=%s (has snapshot) — continuing without explanation rows",
            test_uuid,
        )
        explanation_rows = []
    answer_key = _reading_answer_key_for_attempt(attempt, explanation_rows=explanation_rows)

    # Sprint 20.9 D3 — gather authoritative answers from reading_attempt_answers
    # (where PATCH /answers has been atomically upserting per (attempt, q_num)
    # since mig 088). The submit body is still accepted as a final-batch
    # fallback: anything in the body overrides the persisted row for that q_num
    # (last-write-wins), which preserves the 20.5 contract that "the body is
    # graded" — but the persisted per-q_num rows fill the gap when the body is
    # incomplete (the common case after auto-save).
    persisted_res = (
        supabase_admin.table("reading_attempt_answers")
        .select("q_num,user_answer")
        .eq("attempt_id", attempt_id)
        .execute()
    )
    answers_by_qnum: dict[int, str] = {}
    for row in (persisted_res.data or []):
        try:
            qn = int(row["q_num"])
        except (KeyError, TypeError, ValueError):
            continue
        answers_by_qnum[qn] = row.get("user_answer") or ""
    for a in body.answers:
        answers_by_qnum[int(a.q_num)] = a.user_answer or ""
    user_answers = [
        {"q_num": qn, "user_answer": ua}
        for qn, ua in sorted(answers_by_qnum.items())
    ]
    result = grader.grade_attempt(user_answers, answer_key, module=test_row.get("module") or "academic")
    if attempt.get("sitting_id"):
        from services import mock_exam_service
        mock_exam_service.drop_band_in_raw_exam(attempt, "reading", result)

    # Mục 1191 / D-1552: read seal state & explanation policy BEFORE the CAS
    # finalize write (with retry) so a transient post-write read failure can
    # never turn a committed submission into a 500 or leak unreleased answers.
    sitting_id = attempt.get("sitting_id")
    is_sealed_val: bool | None = False
    if sitting_id:
        from services import mock_exam_service
        is_sealed_val = mock_correction_service.load_sealed_with_retry(
            lambda: mock_exam_service.is_sealed(sitting_id),
            attempt_id=attempt_id,
        )
    prefetched_policy: dict | None = None
    policy_unavailable = False
    if attempt.get("user_id") and explanation_rows:
        prefetched_policy = mock_correction_service.load_policy_with_retry("reading", attempt)
        policy_unavailable = prefetched_policy is None

    # Re-check the hard player deadline atomically with the final write. The
    # answer-key reads and grading above can straddle resume_expires_at even
    # though the admission check passed at request start.
    submitted_at = datetime.now(timezone.utc).isoformat()
    finalized = (
        supabase_admin.table("reading_test_attempts").update({
            "status":             "submitted",
            "answers":            user_answers,
            "score":              result["score"],
            "grading_details":    result["per_question"],
            "skill_breakdown":    result["skill_breakdown"],
            "band_estimate":      result["band_estimate"],
            "submitted_at":       submitted_at,
            "time_spent_seconds": max(0, elapsed_seconds),
        })
        .eq("id", attempt_id)
        .eq("status", "in_progress")
        .gt("resume_expires_at", submitted_at)
        .execute()
    )
    if not finalized.data:
        fresh = _fetch_attempt_owned(attempt_id, user, x_reading_anon)
        if fresh.get("status") == "in_progress":
            require_resume_active(fresh)
        raise HTTPException(409, "Attempt đã thay đổi; hãy tải lại trạng thái.")

    note_persisted_exam_result(finalized.data[0], expected_questions=answer_key)
    submitted_attempt = {
        **attempt,
        "status": "submitted",
        "answers": user_answers,
        "score": result["score"],
        "grading_details": result["per_question"],
        "skill_breakdown": result["skill_breakdown"],
        "band_estimate": result["band_estimate"],
        "submitted_at": submitted_at,
    }
    performance_finalized = mock_correction_service.finalize_item_observations(
        "reading", submitted_attempt, result["per_question"], frozen_rows=explanation_rows,
    )
    # Sealed 4-skill mock: this attempt belongs to a sitting whose scores are
    # withheld until an admin releases results. We STILL grade + persist above
    # (that's the draft the admin reviews) — we just never expose the score to
    # the student here. The gate is server-side, not a hidden button.
    if sitting_id:
        if is_sealed_val is None:
            return {
                "attempt_id": attempt_id,
                "sitting_id": sitting_id,
                "received": True,
                "sealed": True,
                "result_withheld": True,
                "performance_finalized": performance_finalized,
            }
        if is_sealed_val:
            receipt = {"received": True, "sitting_id": sitting_id, "sealed": True}
            if policy_unavailable:
                receipt["result_withheld"] = True
                return receipt
            capture = mock_correction_service.capture_required_envelope(
                "reading",
                submitted_attempt,
                result["per_question"],
                frozen_rows=explanation_rows,
                policy=prefetched_policy,
                skip_capture_lookup=True,
            )
            if capture:
                receipt.update(capture)
            return receipt

    capture = mock_correction_service.capture_required_envelope(
        "reading",
        submitted_attempt,
        result["per_question"],
        frozen_rows=explanation_rows,
        policy=mock_correction_service.STRICTEST_POLICY if policy_unavailable else prefetched_policy,
        skip_capture_lookup=True,
    )
    if capture:
        capture["performance_finalized"] = performance_finalized
        return capture

    return {
        "attempt_id":         attempt_id,
        "module":             test_row.get("module") or "academic",
        "score":              result["score"],
        "max_score":          result["max_score"],
        "band_estimate":      result["band_estimate"],
        # Item 419: grading_details above stores the grader's original
        # explanation; only this response carries the learner text.
        "per_question":       [{**row, "explanation": _learner_explanation(row.get("explanation"))}
                               if "explanation" in row else row for row in result["per_question"]],
        "skill_breakdown":    result["skill_breakdown"],
        "by_part":            result["by_part"],
        "time_spent_seconds": max(0, elapsed_seconds),
        "performance_finalized": performance_finalized,
    }


# ── reading-rich Part C — post-submit chữa-bài (solution review) ──────


def _can_self_practice_reading_sync(attempt: dict, test_row: dict, *, viewer_user_id: str | None = None) -> bool:
    """Canonical standalone retry check matching fn_resolve_mock_paper_access(purpose='practice')."""
    if attempt.get("_admin_preview") or attempt.get("sitting_id"):
        return False
    if attempt.get("class_assignment_item_id"):
        return False
    if attempt.get("attempt_purpose") in ("mock_delivery", "assigned_practice") or attempt.get("anon_id"):
        return False
    if not test_row.get("test_id"):
        return False
    if test_row.get("status", "published") != "published" or not _test_is_public(test_row):
        return False
    if is_cambridge_paper(test_row):
        uid = viewer_user_id if viewer_user_id is not None else attempt.get("user_id")
        if learner_cambridge_cohort_status(supabase_admin, uid) != "active":
            return False
    test_uuid = attempt.get("test_id")
    if not test_uuid:
        return False
    from services.mock_paper_policy import PaperPolicyError, authorize
    try:
        decision = authorize(supabase_admin, "reading", str(test_uuid), None, purpose="practice")
    except (HTTPException, PaperPolicyError):
        return False
    return decision.get("attempt_purpose") == "practice"


def _assemble_reading_review(
    attempt: dict,
    attempt_id,
    *,
    check_self_practice: bool = True,
    viewer_user_id: str | None = None,
    enforce_cambridge_gate: bool = False,
) -> dict:
    """Build the chữa-bài payload from an attempt + its test.

    Split out of the student endpoint so the ADMIN PREVIEW reuses it byte for
    byte (Đợt 2). A second renderer for the same thing is how a preview stops
    matching what the student sees — the one thing it exists to show.

    Takes an attempt-SHAPED dict, not necessarily a real row: the preview passes
    a synthetic one with every user answer blank. `attempt_id` is None there,
    and the caller owns all authorisation — this function checks nothing.
    """
    from services.mock_review_context import (
        attach_review_web_explanations, context_reference, load_review_snapshot,
        provenance, question_context,
    )
    snapshot = load_review_snapshot(supabase_admin, "reading", attempt)
    test_uuid = attempt["test_id"]
    if snapshot is not None:
        test_row = snapshot["paper_row"]
        passage_rows = snapshot["source_rows"]
        question_rows = snapshot["marking_rows"]
    else:
        test_res = (
            supabase_admin.table("reading_tests")
            .select("id,test_id,title,module,test_type,status,is_public,public_practice_enabled,exam_only,time_limit_minutes,metadata")
            .eq("id", test_uuid).limit(1).execute()
        )
        test_row = (test_res.data or [{}])[0]
        passages_res = (
            supabase_admin.table("reading_passages")
            .select("id,slug,title,body_markdown,passage_order,metadata")
            .eq("test_id", test_uuid).eq("library", "l3_test")
            .order("passage_order").execute()
        )
        passage_rows = passages_res.data or []
        passage_ids = [p["id"] for p in passage_rows]
        question_rows = []
        if passage_ids:
            q_res = (
                supabase_admin.table("reading_questions")
                .select("id,q_num,question_type,prompt,payload,explanation,passage_id")
                .in_("passage_id", passage_ids).execute()
            )
            question_rows = q_res.data or []
    passages: list[dict] = []
    for row in passage_rows:
        # A private snapshot contains full rows: select only rendered fields.
        p = {key: row.get(key) for key in ("id", "slug", "title", "body_markdown", "passage_order")}
        meta = row.get("metadata") or {}
        p["metadata"] = meta
        p["translation_vi"] = meta.get("translation_vi")
        p["context_provenance"] = {key: provenance(value, snapshot,
            present=(key in meta if key == "translation_vi" else key in row))
            for key, value in p.items()}
        passages.append(p)

    # Per-Q rich solution + prompt/type for context (joined by q_num).
    sol_by_qnum: dict = {}
    ctx_by_qnum: dict = {}
    # URLs are derived afresh from the pinned asset identity. Keep the raw
    # snapshot untouched so its context digest never includes expiring URLs.
    question_rows = [dict(row) for row in question_rows]
    _stamp_diagram_image_urls(question_rows)
    for q in question_rows:
        qn = q.get("q_num")
        payload = q.get("payload") or {}
        if "solution" in payload:
            sol_by_qnum[qn] = payload["solution"]
        ctx_by_qnum[qn] = q

    grading = attempt.get("grading_details") or []
    review: list[dict] = []
    by_part: dict = {}
    for g in grading:
        qn = g.get("q_num")
        ctx = ctx_by_qnum.get(qn) or {}
        item = dict(g)
        item["prompt"] = ctx.get("prompt")
        item["question_type"] = ctx.get("question_type")
        # Prefer the submission-time snapshot. Editing or deleting a question
        # later must not rewrite the rationale on a historical attempt. Older
        # grading rows predate the explanation snapshot, so only an absent key
        # falls back to the current question context (an intentionally empty
        # persisted explanation stays empty).
        explanation = g["explanation"] if "explanation" in g else ctx.get("explanation")
        # Item 419: the learner reads the cleaned text; provenance below is
        # computed on the stored original.
        learner_explanation = _learner_explanation(explanation)
        item["explanation"] = learner_explanation
        rationale_qn = g.get("rationale_q_num")
        solution_qn = rationale_qn if isinstance(rationale_qn, int) else (
            qn if attempt.get("_admin_preview") else (
                None if g.get("group") == "grouped_mcq_single" else qn
            )
        )
        item["solution"] = sol_by_qnum.get(solution_qn)
        item["question_context"] = question_context(ctx, snapshot)
        item["context_provenance"] = {
            "prompt": provenance(item["prompt"], snapshot, present="prompt" in ctx),
            "question_type": provenance(item["question_type"], snapshot, present="question_type" in ctx),
            "explanation": provenance(explanation, snapshot, persisted="explanation" in g,
                present="explanation" in g or "explanation" in ctx),
            "solution": provenance(item["solution"], snapshot, present=solution_qn in sol_by_qnum),
            "question_context": provenance(item["question_context"], snapshot, present=bool(ctx)),
        }
        # Phase 0.3 — normalized stepper view-model (reconciles rich prose
        # solutions AND plain `explanation` into one stepper shape + surfaces
        # kp_refs). Backward-compatible: `solution` above is kept untouched.
        item["stepper"] = reading_solution.build_stepper(
            sol_by_qnum.get(solution_qn), learner_explanation)
        # Phase 2 FE: attach {title, category} to each kp_ref so the stepper can
        # show article titles and deep-link grammar refs.
        if item["stepper"]:
            reading_solution.enrich_kp_refs(item["stepper"], kp_registry.label_for)
        review.append(item)
        po = g.get("passage_order")
        bucket = by_part.setdefault("p%s" % po if po else "p?", {"correct": 0, "total": 0})
        bucket["total"] += 1
        if g.get("correct"):
            bucket["correct"] += 1

    web_access = attach_review_web_explanations("reading", attempt, review, snapshot)
    web_access = apply_cambridge_review_gate(
        supabase_admin,
        skill="reading",
        paper_row=test_row,
        attempt=attempt,
        review=review,
        passages=passages,
        web_access=web_access,
        viewer_user_id=viewer_user_id if viewer_user_id is not None else attempt.get("user_id"),
        enforce_gate=enforce_cambridge_gate,
    )
    for passage in passages:
        passage.pop("metadata", None)

    is_admin_preview = bool(attempt.get("_admin_preview"))
    return {
        **({"test_type": "mini"} if test_row.get("test_type") == "mini" else {}),
        "attempt_id":       attempt_id,
        "status":           attempt.get("status"),
        "test_id":          test_row.get("test_id"),
        "title":            test_row.get("title"),
        "module":           test_row.get("module") or "academic",
        "self_practice_eligible": (
            _can_self_practice_reading_sync(attempt, test_row, viewer_user_id=viewer_user_id)
            if check_self_practice else False
        ),
        "sitting_id":       None if is_admin_preview else attempt.get("sitting_id"),
        # Admin preview uses a synthetic blank attempt (admin_reading.py); keep
        # timing fields explicitly None so no paper time_limit leaks as fake data.
        "time_spent_seconds": None if is_admin_preview else attempt.get("time_spent_seconds"),
        "time_limit_minutes": None if is_admin_preview else test_row.get("time_limit_minutes"),
        "score":            attempt.get("score"),
        "max_score":        len(grading),
        "band_estimate":    attempt.get("band_estimate"),
        "skill_breakdown":  attempt.get("skill_breakdown") or {},
        "by_part":          by_part,
        "passages":         passages,
        "review":           review,
        "web_explanation_access": web_access,
        "context_source": context_reference(snapshot),
    }

def _require_reading_review_open(attempt: dict, *, is_admin: bool) -> None:
    """When a fetched attempt's answers may be shown. Ownership is the caller's job.

    409 not submitted → 403 sealed mock → 409 confidence capture pending; an
    admin skips the last two. The review and the recheck share this gate.
    """
    if attempt.get("status") != "submitted":
        raise HTTPException(409, "Chưa có chữa bài — attempt chưa submit.")

    # Sealed 4-skill mock: the review reveals the answer key + rich solution, so
    # it stays 403 until an admin releases the sitting. Server-side gate — the
    # during-test fetch already strips the key; this is the other leak path.
    sitting_id = attempt.get("sitting_id")
    if sitting_id and not is_admin:
        from services import mock_exam_service
        if mock_exam_service.is_sealed(sitting_id):
            raise HTTPException(
                403, "Kết quả đang chờ giám khảo duyệt — chưa thể xem chữa bài.")

    if not is_admin:
        from services import mock_correction_service
        capture = mock_correction_service.capture_required_envelope(
            "reading", attempt, attempt.get("grading_details") or []
        )
        if capture:
            raise HTTPException(
                409, mock_correction_service.capture_required_detail(capture),
                headers={"Cache-Control": "private, no-store"},
            )


def _review_reading_test_attempt_sync(
    attempt_id: str,
    user: Optional[dict],
    is_admin: bool,
    x_reading_anon: str | None,
) -> dict:
    """Read-only body of review_reading_test_attempt; runs in a worker thread.

    Order invariant: ownership/admin lookup -> submitted check (409) -> sealed
    4-skill mock gate (403) -> confidence-required gate (409) -> assemble review
    -> attach caller's flagged question numbers.
    """
    if is_admin:
        res = supabase_admin.table("reading_test_attempts").select("*").eq(
            "id", attempt_id,
        ).limit(1).execute()
        if not res.data:
            raise HTTPException(404, "Attempt not found")
        attempt = res.data[0]
    else:
        attempt = _fetch_attempt_owned(attempt_id, user, x_reading_anon)
    _require_reading_review_open(attempt, is_admin=is_admin)

    review = _assemble_reading_review(
        attempt,
        attempt_id,
        check_self_practice=not is_admin,
        viewer_user_id=user["id"] if user else None,
        enforce_cambridge_gate=not is_admin,
    )
    # LEARNERCORE-0063 FR-109: the questions the caller already flagged here
    # (a share-link taker by its anon_id capability token).
    from services.review_notes import my_flagged_q_nums
    anon_id = None if user else ((x_reading_anon or "").strip() or None)
    review["my_flagged_q_nums"] = my_flagged_q_nums(
        supabase_admin,
        attempt_id=attempt_id,
        user_id=user["id"] if user else None,
        anon_id=anon_id,
    )
    # READING-REVIEW-RETRY-FIRST-1 (D-751): offer "Thử lại câu sai trước" only
    # where the recheck route would answer this caller. The gate above already
    # passed for a learner; an admin bypassed it, so ask again without the bypass.
    retry_allowed = bool(user and attempt.get("user_id") and attempt["user_id"] == user.get("id"))
    if retry_allowed and is_admin:
        try:
            _require_reading_review_open(attempt, is_admin=False)
        except HTTPException:
            retry_allowed = False
    review["retry_allowed"] = retry_allowed
    return review


@router.get("/test/attempts/{attempt_id}/review")
async def review_reading_test_attempt(
    attempt_id: UUID,
    authorization: str | None = Header(default=None),
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Post-submit solution review ("chữa bài"). Returns, ONLY for a SUBMITTED
    attempt owned by the caller: the score/band/skill breakdown, the per-Q
    grading (user vs correct), and — now REVEALED — each question's rich
    `payload.solution` (steps / source / vocab / paraphrase / trap / tips) plus
    the passage bodies + VI translation.

    Ownership = auth user_id OR the anon_id capability token (anonymous share-
    link attempts can review THEIR OWN attempt only — another anon_id 403s;
    reading-access-tracking B).

    Security boundary (reading-rich Part A): the solution is stripped from the
    DURING-test fetch; this endpoint is the only place it surfaces, and it
    HARD-gates on status == 'submitted' (409 otherwise) so an in-progress or
    abandoned attempt can never leak the answers.

    Admin bypass (2026-07-12): an admin may open ANY submitted attempt's
    review — including a still-sealed 4-skill mock — so the mock-review
    console can show the same rich chữa-bài while the admin is deciding the
    band, before they release results. Ownership + the seal gate still apply
    to everyone else (the student can't see it early just by being an admin
    of a DIFFERENT sitting)."""
    user = await _optional_auth(authorization)
    is_admin = await _is_admin(authorization)
    return await asyncio.to_thread(
        _review_reading_test_attempt_sync, str(attempt_id), user, is_admin, x_reading_anon
    )


# READING-REVIEW-RETRY-FIRST-1 (D-751): question kinds a learner may re-try on
# the review page. Allow-list: typed gap-fills / short answers, TRUE-FALSE,
# YES-NO and one-answer multiple choice. Matching and mcq_multi are 422, and so
# is a "choose TWO/THREE" set stored as several mcq_single rows.
_RECHECK_KINDS = frozenset({
    "sentence_completion", "summary_completion", "notes_completion",
    "table_completion", "form_completion", "flow_chart_completion",
    "diagram_label_completion", "short_answer",
    "true_false_not_given", "yes_no_not_given", "mcq_single",
})


class ReadingRecheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Long enough for an unlabelled option, which is sent as its full text.
    user_answer: str = Field(max_length=2000)


class ReadingRecheckResponse(BaseModel):
    q_num: int
    correct: bool


def _recheck_reading_answer(attempt_id: str, user_id: str, q_num: int, user_answer: str) -> dict:
    """Sync: mark one re-tried answer with the submit's key and rules. Writes nothing."""
    from services import reading_test_grader as grader
    from services.mock_response_policy import ResponsePolicyError

    res = (supabase_admin.table("reading_test_attempts")
           .select("*").eq("id", attempt_id).limit(1).execute())
    if not res.data:
        raise HTTPException(404, "Attempt not found")
    attempt = res.data[0]
    # Signed-in owner only: a share-link attempt has no user_id, and its
    # anon_id token is not accepted here.
    if not attempt.get("user_id") or attempt["user_id"] != user_id:
        raise HTTPException(403, "Attempt belongs to another user")
    _require_reading_review_open(attempt, is_admin=False)

    # Grouping is read off the full key: one row alone never looks grouped.
    row = next((ak for ak in _reading_answer_key_for_attempt(attempt)
                if ak.get("q_num") == q_num), None)
    if row is None:
        raise HTTPException(404, "Question not found")
    stored = next((g for g in (attempt.get("grading_details") or [])
                   if isinstance(g, dict) and g.get("q_num") == q_num), None)
    if (row.get("question_type") not in _RECHECK_KINDS or row.get("group_key")
            or stored is None or stored.get("group")):
        raise HTTPException(422, "Câu này không thử lại được.")
    try:
        marked = grader.grade_attempt(
            [{"q_num": q_num, "user_answer": user_answer}], [row])["per_question"][0]
    except ResponsePolicyError as exc:
        raise HTTPException(422, "Câu này không thử lại được.") from exc
    # The page shows the answer stored at submit. If the key was edited since,
    # a mark on the new key could contradict it (or the score), so refuse.
    if (marked["expected"] != stored.get("expected")
            or ("alternatives" in stored
                and (stored["alternatives"] or []) != marked["alternatives"])):
        raise HTTPException(422, "Đáp án câu này đã đổi sau khi bạn nộp bài.")
    return {"q_num": q_num, "correct": bool(marked["correct"])}


@router.post(
    "/test/attempts/{attempt_id}/questions/{q_num}/recheck",
    response_model=ReadingRecheckResponse,
)
async def recheck_reading_review_answer(
    attempt_id: UUID,
    body: ReadingRecheckRequest,
    response: Response,
    q_num: int = Path(ge=1, le=200),
    authorization: str | None = Header(default=None),
):
    """READING-REVIEW-RETRY-FIRST-1: re-mark one answer on the review page.

    Read-only — the attempt, its score and grading_details never change. Same
    gate as the review but for the signed-in owner only: no admin bypass, no
    share-link token. 422 when the kind cannot be re-tried or its key changed
    after submit. Returns only ``{q_num, correct}``.
    """
    response.headers["Cache-Control"] = "private, no-store"
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _recheck_reading_answer, str(attempt_id), user["id"], q_num, body.user_answer)


# ── EXAMREAD-0067 FR-012 — abandon a self-selected attempt ────────────


def _abandon_conflict(reason: str) -> HTTPException:
    return HTTPException(409, {"reason": reason}, headers={"Cache-Control": "private, no-store"})


def _abandon_reading_attempt_sync(attempt_id: str, user_id: str) -> tuple[dict, list]:
    """Sync body, runs under the learner and attempt locks.

    The conditional UPDATE is the only thing that changes the status. Every
    condition is in it (owner, ``in_progress``, no sitting or class item,
    resume window, still inside ``time_limit``), with ``now`` taken right before
    it, so a racing `submit` (whose finalize also needs ``in_progress``) and an
    abandon cannot both write. A miss is re-read to say why.

    Returns the response body and the rows the UPDATE acknowledged (empty on a
    repeat), for the evidence receipt.
    """
    attempt = _fetch_attempt_owned(attempt_id, {"id": user_id}, None)
    from services.mock_paper_policy import load_marking_snapshot
    snapshot = load_marking_snapshot(supabase_admin, "reading", attempt)
    if snapshot is not None:
        test_row = snapshot["paper_row"]
    else:
        test_res = (
            supabase_admin.table("reading_tests").select("id,time_limit_minutes")
            .eq("id", attempt["test_id"]).limit(1).execute()
        )
        if not test_res.data:
            raise HTTPException(500, "Test row cho attempt này đã biến mất.")
        test_row = test_res.data[0]
    limit_seconds = int(test_row["time_limit_minutes"]) * 60
    now = datetime.now(timezone.utc)
    closed = (
        supabase_admin.table("reading_test_attempts")
        .update({"status": "abandoned", "updated_at": now.isoformat()})
        .eq("id", attempt_id)
        .eq("user_id", user_id)
        .eq("status", "in_progress")
        .is_("sitting_id", "null")
        .is_("class_assignment_item_id", "null")
        .gt("resume_expires_at", now.isoformat())
        .gt("started_at", datetime.fromtimestamp(now.timestamp() - limit_seconds, timezone.utc).isoformat())
        .execute().data or []
    )
    body = {"attempt_id": attempt_id, "status": "abandoned"}
    if closed:
        return body, closed
    res = (
        supabase_admin.table("reading_test_attempts").select("*")
        .eq("id", attempt_id).eq("user_id", user_id).limit(1).execute()
    )
    if not res.data:
        raise HTTPException(404, "Attempt not found")
    fresh = res.data[0]
    status = fresh.get("status")
    if status == "abandoned":
        return body, []
    if status == "submitted":
        raise _abandon_conflict("already_submitted")
    if fresh.get("sitting_id") or fresh.get("class_assignment_item_id"):
        raise _abandon_conflict("not_self_selected")
    if status == "in_progress":
        if not is_resume_active(fresh):
            raise _abandon_conflict("resume_expired")
        # Inside the resume window but the UPDATE still missed: its own time
        # condition is what failed (past time_limit; the timed-out auto-submit
        # has priority). A malformed started_at fails closed the same way.
        try:
            started = datetime.fromisoformat(str(fresh["started_at"]).replace("Z", "+00:00"))
            if started.tzinfo is None:
                started = started.replace(tzinfo=timezone.utc)
            expired = (datetime.now(timezone.utc) - started).total_seconds() >= limit_seconds
        except (KeyError, TypeError, ValueError):
            expired = True
        if expired:
            raise _abandon_conflict("time_expired")
    raise _abandon_conflict("attempt_changed")


@router.post("/test/attempts/{attempt_id}/abandon")
async def abandon_reading_test_attempt(
    attempt_id: UUID,
    authorization: str | None = Header(default=None),
):
    """EXAMREAD-0067 FR-012: abandon a self-selected Reading test.

    Bearer only (a share-link guest has no Bearer: 401). 200
    ``{attempt_id, status: "abandoned"}``, also when repeated. 404 when the
    attempt is not the caller's. 409 ``{"reason": ...}``: ``already_submitted``,
    ``not_self_selected`` (class item, mock sitting), ``resume_expired``,
    ``time_expired`` (past ``time_limit``: the auto-submit has priority).
    An abandoned attempt has no result.
    """
    user = await _require_auth(authorization)
    attempt_key = str(attempt_id)
    try:
        keys = await _attempt_write_keys(attempt_key, user, None)
    except HTTPException as exc:
        if exc.status_code == 403:  # someone else's attempt: do not confirm it exists
            raise HTTPException(404, "Attempt not found") from exc
        raise
    result, closed = await _learner_write(keys, _abandon_reading_attempt_sync, attempt_key, user["id"])
    if len(closed) == 1:
        # Receipt only for the one row this request's UPDATE changed.
        from services.core_attempt_observation import record_explicit_exam_abandonment
        await record_explicit_exam_abandonment(
            closed, surface="reading_exam", attempt_id=attempt_key,
            test_id=str(closed[0].get("test_id")), user_id=user["id"],
        )
    from starlette.responses import JSONResponse
    return JSONResponse(result, headers={"Cache-Control": "private, no-store"})


# ── Sprint 20.6 — resilience: in-progress lookup + auto-save PATCH ────


def _get_in_progress_reading_attempt_sync(
    test_id: str,
    user_id: str,
    class_item: str | None,
    sitting_id: UUID | None,
) -> dict:
    """Read-only body of get_in_progress_reading_attempt; runs in a worker thread."""
    test = _fetch_published_test(test_id)
    return _fetch_in_progress_payload(
        user_id, test_id, test, raise_on_missing=True, class_item=class_item, sitting_id=sitting_id
    )


@router.get("/test/{test_id}/attempts/in-progress")
async def get_in_progress_reading_attempt(
    test_id: str,
    class_item: str | None = None,
    sitting_id: UUID | None = None,
    authorization: str | None = Header(default=None),
):
    """Find the user's open attempt for this test, if any. Used by the exam
    page on (re)load to **resume** an interrupted attempt: returns the same
    shape as POST .../attempts (attempt_id, started_at, time_limit_minutes)
    plus the saved `answers` array so the client can repaint state. 404 when
    no in-progress attempt exists — the client then calls POST attempts to
    start fresh. The Q7 invariant (≤1 active attempt per user+test) makes
    this lookup unambiguous."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _get_in_progress_reading_attempt_sync, test_id, user["id"], class_item, sitting_id
    )


class _AnswerPatchItem(BaseModel):
    q_num:       int = Field(..., ge=1, le=40)
    user_answer: Optional[str] = Field(default="")


@router.patch("/test/attempts/{attempt_id}/answers")
@observe_operation("reading_exam", "save", correlate_by=("attempt_id", "body"))
async def patch_reading_test_attempt_answer(
    attempt_id: str,
    body: _AnswerPatchItem,
    authorization: str | None = Header(default=None),
    x_reading_anon: str | None = Header(default=None, alias="X-Reading-Anon"),
):
    """Upsert a single answer (auto-save). Idempotent by q_num — re-PATCH
    of the same q_num overwrites the prior value.

    Sprint 20.9 D3 (audit P1-3) — atomic by design. Writes go to
    `reading_attempt_answers` keyed by (attempt_id, q_num) PK, so two
    overlapping PATCHes for DIFFERENT q_nums never see each other and
    cannot lose data. (The pre-20.9 implementation read the whole answers
    JSONB array, filtered, appended, and wrote back — classic
    read-modify-write race that could drop concurrent edits.)

    Same q_num concurrency is last-write-wins — acceptable for autosave
    (the latest user input is the intended answer), and the per-q_num
    `answered_at` timestamp preserves an audit trail if anyone cares to
    inspect it later.

    Rejected when the attempt is not in_progress (422) so a stale tab
    can't accidentally write to a submitted/abandoned attempt."""
    user = await _optional_auth(authorization)
    return await _learner_write(
        await _attempt_write_keys(attempt_id, user, x_reading_anon), _patch_reading_test_attempt_answer_sync,
        attempt_id, body, user, x_reading_anon,
    )


def _patch_reading_test_attempt_answer_sync(attempt_id: str, body: _AnswerPatchItem,
                                            user: Optional[dict], x_reading_anon: str | None) -> dict:
    """Sync body of patch_reading_test_attempt_answer; runs in a worker thread."""
    from datetime import datetime, timezone

    attempt = _fetch_attempt_owned(attempt_id, user, x_reading_anon)
    bind_owned_attempt(attempt)
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
    require_resume_active(attempt)
    # CLASSARCHIVE-0030 FR-004: an archived class takes no new answer either,
    # also on an attempt started before the archive (same gate as submit).
    from services.class_archive_service import require_class_attempt_accepts_work
    require_class_attempt_accepts_work(supabase_admin, attempt, surface="reading")

    # PK upsert — supabase-py routes this to PostgREST's `Prefer:
    # resolution=merge-duplicates` semantics. PostgreSQL handles the conflict
    # against the (attempt_id, q_num) PK in a single statement; no concurrent
    # PATCH for a different q_num can see a stale snapshot.
    try:
        supabase_admin.table("reading_attempt_answers").upsert({
            "attempt_id":  attempt_id,
            "q_num":       body.q_num,
            "user_answer": body.user_answer or "",
            "answered_at": datetime.now(timezone.utc).isoformat(),
        }, on_conflict="attempt_id,q_num").execute()
    except Exception as exc:
        if is_active_player_expired_error(exc):
            require_resume_active(attempt)
            raise HTTPException(410, "Attempt đã hết thời gian tiếp tục.") from exc
        raise

    from services import mock_correction_service
    performance_event_recorded = mock_correction_service.record_answer_commit(
        "reading", attempt_id, attempt.get("user_id"), body.q_num,
        body.user_answer or "",
    )

    # Echo a small ack with the persisted-row count for the test surface to
    # verify state. We don't echo the whole answers array — the client
    # already knows its own input and the GET /attempts/in-progress route
    # is the canonical hydrator for a fresh tab.
    count_res = (
        supabase_admin.table("reading_attempt_answers")
        .select("q_num", count="exact")
        .eq("attempt_id", attempt_id)
        .execute()
    )
    return {
        "attempt_id": attempt_id,
        "q_num":      body.q_num,
        "answered":   getattr(count_res, "count", None) or 0,
        "performance_event_recorded": performance_event_recorded,
    }


def _fetch_submitted_attempts_for_user(user_id: str, limit: int = _DIAGNOSTIC_ATTEMPT_LIMIT) -> list[dict]:
    res = (
        supabase_admin.table("reading_test_attempts")
        .select("id,status,submitted_at,score,band_estimate,skill_breakdown")
        .eq("user_id", user_id)
        .eq("status", "submitted")
        # READING-DIAGNOSTIC-SEALED-MOCK-1: self-practice only. A 4-skill
        # mock's Reading attempt (sitting_id set) is read on the mock result
        # page, which withholds it while the sitting is sealed.
        .is_("sitting_id", "null")
        .order("submitted_at", desc=True)
        .limit(limit)
        .execute()
    )
    return res.data or []


_SEALED_REVIEW_DETAIL = "Kết quả đang chờ giám khảo duyệt — chưa thể xem chữa bài."


def _fetch_diagnostic_attempt(attempt_id: str, user_id: str, *, is_admin: bool) -> dict:
    """An explicitly requested attempt: owner-only, submitted, and never a
    mock attempt whose sitting is still sealed (same 403 as the review)."""
    selected = _fetch_attempt_or_404(attempt_id, user_id)
    if selected.get("status") != "submitted":
        raise HTTPException(422, "Diagnostic chỉ hỗ trợ submitted attempts.")
    sitting_id = selected.get("sitting_id")
    if sitting_id and not is_admin:
        from services import mock_exam_service
        if mock_exam_service.is_sealed(sitting_id):
            raise HTTPException(403, _SEALED_REVIEW_DETAIL)
    return selected


def _reading_diagnostic_payload(user_id: str, attempt_id: str | None, *, is_admin: bool) -> dict:
    """Sync body of ``GET /diagnostic``: call through ``asyncio.to_thread``."""
    attempts = _fetch_submitted_attempts_for_user(user_id)
    # A mock attempt opened explicitly (released, or the admin's own) is shown
    # as the current view only; it never joins the self-practice history that
    # feeds aggregate accuracy and trend.
    outside: dict | None = None
    if not attempts and attempt_id:
        selected = _fetch_diagnostic_attempt(attempt_id, user_id, is_admin=is_admin)
        if selected.get("sitting_id"):
            outside = selected
        else:
            attempts = [selected]
    elif not attempts:
        return build_reading_diagnostic([], [], selected_attempt_id=attempt_id)

    selected_attempt_id = attempt_id
    if selected_attempt_id and outside is None:
        if not any(a.get("id") == selected_attempt_id for a in attempts):
            selected = _fetch_diagnostic_attempt(selected_attempt_id, user_id, is_admin=is_admin)
            if selected.get("sitting_id"):
                outside = selected
            else:
                attempts = [selected] + [a for a in attempts if a.get("id") != selected_attempt_id]

    if outside is not None:
        current_skills = list((outside.get("skill_breakdown") or {}).keys())
        return build_reading_diagnostic(
            attempts,
            _fetch_l2_skill_exercises(current_skills),
            selected_attempt_id=selected_attempt_id,
            selected_attempt=outside,
        )

    current_attempt = attempts[0]
    if selected_attempt_id:
        for attempt in attempts:
            if attempt.get("id") == selected_attempt_id:
                current_attempt = attempt
                break

    current_skills = list((current_attempt.get("skill_breakdown") or {}).keys())
    exercises = _fetch_l2_skill_exercises(current_skills)
    return build_reading_diagnostic(
        attempts,
        exercises,
        selected_attempt_id=selected_attempt_id or current_attempt.get("id"),
    )


def _fetch_l2_skill_exercises(skill_tags: list[str]) -> list[dict]:
    tags = sorted({tag for tag in skill_tags if tag in _SKILL_TAG_VALUES})
    if not tags:
        return []
    res = (
        supabase_admin.table("reading_passages")
        .select("id,slug,title,skill_focus,difficulty_level,estimated_minutes,topic_tags,created_at")
        .eq("library", "l2_skill")
        .eq("status", "published")
        .in_("skill_focus", tags)
        .order("created_at", desc=True)
        .execute()
    )
    return res.data or []


@router.get("/diagnostic")
async def get_reading_diagnostic(
    attempt_id: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
):
    """Rule-based learner diagnostic over submitted L3 attempts.

    The selected attempt (explicit attempt_id or latest submitted attempt)
    drives the "current" weakness view; prior submitted attempts provide the
    trend signal. L2 recommendations are exact skill_tag → skill_focus matches.
    """
    user = await _require_auth(authorization)
    is_admin = await _is_admin(authorization) if attempt_id else False
    return await asyncio.to_thread(
        _reading_diagnostic_payload, user["id"], attempt_id, is_admin=is_admin)
