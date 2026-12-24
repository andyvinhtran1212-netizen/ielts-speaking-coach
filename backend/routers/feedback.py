"""User feedback inbox for learner-submitted Reading, Listening, and Vocabulary reports.

Three feedback types, ONE polymorphic table (user_feedback, migration 100):
  • rating — post-review survey: rating_de (1-5) [+ rating_audio (1-5) listening]
  • report — "báo lỗi đề" modal: category + note (+ optional q_num)
  • flag   — per-question "flag bài giải": q_num (+ optional note)

Endpoints:
  POST  /api/feedback                  — submit (auth, Reading anon token, or public Vocabulary report)
  GET   /api/admin/feedback            — admin inbox, grouped by test, filter skill/type/status/test_id
  PATCH /api/admin/feedback/{id}       — admin: set status new|resolved

Identity is NEVER taken from the body: created_by comes from the verified
session, anon_id from the X-Reading-Anon capability token. The attempt's
ownership is enforced (you can only give feedback on an attempt you own), and
test_id (text) is resolved server-side from the attempt for admin grouping.
"""
from __future__ import annotations

import asyncio
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Optional

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, Field, ValidationError

from database import supabase_admin
from routers.admin import require_admin
from routers.auth import get_supabase_user
from services.vocab_content import vocab_service

router = APIRouter(prefix="/api", tags=["feedback"])
logger = logging.getLogger(__name__)

_TYPES = {"rating", "report", "flag"}
_SKILLS = {"reading", "listening", "vocabulary"}
_STATUSES = {"new", "resolved"}
_VOCAB_REPORT_CATEGORIES = {"audio_issue", "content_issue", "other"}
_ATTEMPT_TABLE = {"reading": "reading_test_attempts", "listening": "listening_test_attempts"}
_TEST_TABLE = {"reading": "reading_tests", "listening": "listening_tests"}

# PostgREST may cap a response below the requested limit. Read the operational
# inbox through a stable composite keyset and report a conservative partial
# state if the safety ceiling or an upstream interruption is reached.
FEEDBACK_PAGE = 1000
FEEDBACK_MAX_ROWS = 50_000


class AdminFeedbackItemOut(BaseModel):
    id: str
    type: Literal["rating", "report", "flag"]
    skill: Literal["reading", "listening", "vocabulary"]
    status: Literal["new", "resolved"]
    test_id: str | None = None
    q_num: int | None = Field(default=None, ge=1)
    rating_de: int | None = Field(default=None, ge=1, le=5)
    rating_audio: int | None = Field(default=None, ge=1, le=5)
    category: str | None = Field(default=None, max_length=64)
    note: str | None = Field(default=None, max_length=1000)
    anon_id: Literal["redacted"] | None = None
    identity_kind: Literal["user", "anonymous", "unknown"]
    created_at: str | None = None


class AdminFeedbackGroupOut(BaseModel):
    test_id: str | None = None
    skill: Literal["reading", "listening", "vocabulary"]
    new_count: int
    items: list[AdminFeedbackItemOut]


class AdminFeedbackInboxOut(BaseModel):
    data_status: Literal["complete", "partial", "unavailable"]
    snapshot_to: str
    skill: str | None = None
    feedback_type: str | None = None
    status: str | None = None
    test_id: str | None = None
    items: list[AdminFeedbackItemOut]
    count: int | None
    groups: list[AdminFeedbackGroupOut]
    truncated: bool
    malformed_count: int


class AdminFeedbackStatusOut(BaseModel):
    id: str
    status: Literal["new", "resolved"]


class FeedbackIn(BaseModel):
    type: str
    skill: str
    # Anchor 1 — test attempt (full/mini/drill review). Anchor 2 — practice
    # content (2026-07-17 audit: flag mở rộng cho L1/L2 practice + listening
    # exercise lẻ): passage_slug (reading) HOẶC content_id (listening).
    # Anchor 3 — public Vocabulary Wiki card: vocab_category + vocab_slug.
    # Đúng một anchor phải có mặt.
    attempt_id: Optional[str] = None
    passage_slug: Optional[str] = None
    content_id: Optional[str] = None
    vocab_category: Optional[str] = Field(default=None, max_length=120)
    vocab_slug: Optional[str] = Field(default=None, max_length=160)
    q_num: Optional[int] = None
    rating_de: Optional[int] = None
    rating_audio: Optional[int] = None
    category: Optional[str] = Field(default=None, max_length=64)
    note: Optional[str] = Field(default=None, max_length=1000)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _anonymous_vocab_dedupe_key(test_id: str, category: str) -> str:
    """One anonymous inbox row per card/category/UTC day.

    The value is minted by the server and protected by a database unique index
    (migration 203), so parallel requests cannot race past an application-only
    count check. Authenticated reports remain attributable and do not use this
    anonymous abuse-control key.
    """
    bucket = datetime.now(timezone.utc).date().isoformat()
    return f"{test_id}|{category}|{bucket}"


async def _optional_user(authorization: str | None) -> Optional[dict]:
    """Verified auth user, or None when no/invalid token (so an anonymous
    reading taker can still submit via the anon_id capability token). Never
    raises on a missing token — ownership is enforced downstream."""
    if not authorization:
        return None
    try:
        return await get_supabase_user(authorization)
    except HTTPException:
        return None


def _fetch_owned_attempt(skill: str, attempt_id: str, user: Optional[dict], anon_id: str | None) -> dict:
    """Fetch the attempt and enforce ownership for BOTH kinds (mirrors
    reading_student._fetch_attempt_owned): an authed attempt requires the
    caller's user_id to match; an anonymous (reading) attempt requires the
    matching secret anon_id. Listening attempts are always user-owned."""
    if user is None and not anon_id:
        raise HTTPException(401, "Authentication required")
    res = (
        supabase_admin.table(_ATTEMPT_TABLE[skill])
        .select("id, user_id, test_id" + (", anon_id" if skill == "reading" else ""))
        .eq("id", attempt_id).limit(1).execute()
    )
    if not res.data:
        raise HTTPException(404, "Attempt not found")
    row = res.data[0]
    if skill == "listening":
        from services import listening_blackeye
        owned = user is not None and row.get("user_id") == user.get("id")
        listening_blackeye.guard_generic_target(
            supabase_admin, attempt_id=attempt_id,
            denied_status=422 if owned else 404,
            denied_detail="Black Eye feedback unavailable." if owned else "Attempt not found")
    owner = row.get("user_id")
    if owner:
        if not user or user.get("id") != owner:
            raise HTTPException(403, "Attempt belongs to another user")
    else:
        stored = row.get("anon_id")
        if not anon_id or not stored or not secrets.compare_digest(str(anon_id), str(stored)):
            raise HTTPException(403, "Attempt belongs to another session")
    return row


def _resolve_practice_ref(skill: str, passage_slug: str | None, content_id: str | None) -> str:
    """Validate a practice/exercise anchor and return the denormalised
    test_id label for admin grouping: ``practice:<slug>`` (reading L1/L2)
    hoặc ``exercise:<content_uuid>`` (listening standalone exercise). The
    referenced row must exist — a flag on nothing is a 404, not a row."""
    if skill == "reading":
        slug = (passage_slug or "").strip()
        if not slug:
            raise HTTPException(422, "passage_slug is required for reading practice feedback")
        res = (
            supabase_admin.table("reading_passages")
            .select("id").eq("slug", slug)
            .in_("library", ["l1_vocab", "l2_skill"])
            .limit(1).execute()
        )
        if not res.data:
            raise HTTPException(404, "Passage not found")
        return f"practice:{slug}"
    # listening
    cid = (content_id or "").strip()
    if not cid:
        raise HTTPException(422, "content_id is required for listening exercise feedback")
    try:
        uuid.UUID(cid)
    except ValueError:
        raise HTTPException(422, "content_id must be a UUID")
    from services.listening_blackeye import guard_generic_content
    guard_generic_content(supabase_admin, cid, denied_detail="Content not found")
    return f"exercise:{cid}"


def _resolve_vocabulary_ref(category: str | None, slug: str | None) -> str:
    """Validate a public Vocabulary Wiki card and return its admin-inbox key.

    The card identity is the pair ``(category, slug)`` (migration 122), not the
    slug alone. Keeping that pair in ``test_id`` avoids adding a second content
    identity column to the polymorphic feedback table and gives admin a stable
    deep-link target.
    """
    cat = (category or "").strip()
    card_slug = (slug or "").strip()
    if not cat or not card_slug:
        raise HTTPException(422, "vocab_category and vocab_slug are required")
    # Match the public article endpoint's canonical runtime source. The service
    # prefers vocab_cards but intentionally falls back to bundled Markdown when
    # that table is empty/unavailable, so a visible fallback card must remain
    # reportable as well.
    if vocab_service.get_article(cat, card_slug) is None:
        raise HTTPException(404, "Vocabulary card not found")
    return f"vocabulary:{cat}/{card_slug}"


def _resolve_test_id(skill: str, test_uuid: str | None) -> str | None:
    """attempt.test_id (UUID) → the human test_id (TEXT) used for admin grouping."""
    if not test_uuid:
        return None
    t = (
        supabase_admin.table(_TEST_TABLE[skill])
        .select("test_id").eq("id", test_uuid).limit(1).execute()
    )
    return (t.data[0].get("test_id") if t.data else None)


def _flag_exists(attempt_id: str, q_num: int, user_id: str | None, anon_id: str | None) -> bool:
    query = supabase_admin.table("user_feedback").select("id") \
        .eq("attempt_id", attempt_id).eq("type", "flag").eq("q_num", q_num)
    query = query.eq("created_by", user_id) if user_id else query.eq("anon_id", anon_id)
    return bool(query.limit(1).execute().data)


def _already_flagged() -> HTTPException:
    return HTTPException(409, {"error": "already_flagged", "message": "Bạn đã báo lỗi câu này."})


@router.post("/feedback")
async def submit_feedback(
    body: FeedbackIn,
    authorization: str | None = Header(default=None),
    x_reading_anon: str | None = Header(default=None),
):
    if body.type not in _TYPES:
        raise HTTPException(422, f"type must be one of {sorted(_TYPES)}")
    if body.skill not in _SKILLS:
        raise HTTPException(422, f"skill must be one of {sorted(_SKILLS)}")

    user = await _optional_user(authorization)
    # anon_id only meaningful for reading (listening attempts are always authed)
    anon_id = (x_reading_anon or "").strip() or None if body.skill == "reading" else None

    if body.skill == "vocabulary":
        # Vocabulary Wiki is public and has no attempt row. Reports therefore
        # remain available anonymously, while a valid bearer token still adds
        # created_by through _optional_user above.
        if body.type != "report":
            raise HTTPException(422, "vocabulary feedback only supports report")
        if body.attempt_id or body.passage_slug or body.content_id:
            raise HTTPException(422, "vocabulary feedback requires a vocabulary anchor")
        test_id = _resolve_vocabulary_ref(body.vocab_category, body.vocab_slug)
        anon_id = None
    elif body.attempt_id:
        # Ownership: you may only give feedback on an attempt you own.
        attempt = await asyncio.to_thread(lambda: _fetch_owned_attempt(body.skill, body.attempt_id, user, anon_id))
        test_id = await asyncio.to_thread(lambda: _resolve_test_id(body.skill, attempt.get("test_id")))
    else:
        # Practice/exercise mode — flag/report anchored on the content itself
        # (reading L1/L2 practice, listening standalone exercise). No attempt
        # row exists, so: login required (no anon capability token here) and
        # rating is not applicable (ratings are one-per-attempt).
        if user is None:
            raise HTTPException(401, "Authentication required")
        if body.type == "rating":
            raise HTTPException(422, "rating requires an attempt_id")
        anon_id = None
        test_id = await asyncio.to_thread(lambda: _resolve_practice_ref(body.skill, body.passage_slug, body.content_id))

    # ── per-type validation ──────────────────────────────────────────────────
    def _check_rating(v, name):
        if v is None:
            return
        if not isinstance(v, int) or not (1 <= v <= 5):
            raise HTTPException(422, f"{name} must be an integer 1-5")

    rating_de = body.rating_de
    rating_audio = body.rating_audio
    q_num = body.q_num
    category = (body.category or "").strip() or None
    note = (body.note or "").strip() or None

    if body.type == "rating":
        _check_rating(rating_de, "rating_de")
        _check_rating(rating_audio, "rating_audio")
        if rating_de is None:
            raise HTTPException(422, "rating_de is required for a rating")
        if body.skill == "reading" and rating_audio is not None:
            raise HTTPException(422, "rating_audio is only valid for listening")
        q_num = None  # a rating is test-level
        # ONE rating per attempt per identity (the unique index is the race-safe
        # backstop; this pre-check gives a clean 409 + message).
        existing = supabase_admin.table("user_feedback").select("id") \
            .eq("attempt_id", body.attempt_id).eq("type", "rating")
        existing = existing.eq("created_by", user["id"]) if user else existing.eq("anon_id", anon_id)
        if (await asyncio.to_thread(lambda: existing.execute())).data:
            raise HTTPException(409, "Bạn đã đánh giá đề này rồi.")
    elif body.type == "report":
        if not category and not note:
            raise HTTPException(422, "report requires a category or a note")
        rating_de = rating_audio = None
        if body.skill == "vocabulary":
            # The public card UI emits the first two values. Note-only reports
            # share the finite `other` bucket instead of creating infinitely
            # many NULL categories (NULL values do not collide in a UNIQUE
            # index).
            category = category or "other"
            if category not in _VOCAB_REPORT_CATEGORIES:
                raise HTTPException(
                    422,
                    f"vocabulary category must be one of {sorted(_VOCAB_REPORT_CATEGORIES)}",
                )
            q_num = None
    else:  # flag
        # Attempt-anchored flags target one review card → q_num bắt buộc.
        # Practice/exercise flags may be content-level → q_num optional.
        if q_num is None and body.attempt_id:
            raise HTTPException(422, "flag requires q_num")
        rating_de = rating_audio = None
        # LEARNERCORE-0063 FR-108: one flag per (attempt, question, sender).
        # The partial unique indexes of migration 421 are the race-safe
        # backstop; this pre-check gives the clean 409 without an insert.
        if body.attempt_id and await asyncio.to_thread(
                _flag_exists, body.attempt_id, q_num, user["id"] if user else None, anon_id):
            raise _already_flagged()

    row = {
        "id": str(uuid.uuid4()),
        "type": body.type,
        "skill": body.skill,
        "attempt_id": body.attempt_id,
        "test_id": test_id,
        "q_num": q_num,
        "rating_de": rating_de,
        "rating_audio": rating_audio,
        "category": category,
        "note": note,
        "status": "new",
        "created_by": user["id"] if user else None,
        "anon_id": anon_id if not user else None,
        "anonymous_dedupe_key": (
            _anonymous_vocab_dedupe_key(test_id, category)
            if body.skill == "vocabulary" and user is None else None
        ),
        "created_at": _now(),
    }
    try:
        await asyncio.to_thread(lambda: supabase_admin.table("user_feedback").insert(row).execute())
    except Exception as exc:  # unique-index backstop for a racing double-rating
        msg = str(exc).lower()
        if "uq_feedback_anon_vocab_daily" in msg:
            raise HTTPException(429, {
                "error": "anonymous_feedback_rate_limited",
                "message": "Báo cáo cùng loại cho thẻ này đã được gửi hôm nay.",
            })
        if "uq_feedback_flag_user" in msg or "uq_feedback_flag_anon" in msg:
            raise _already_flagged() from None
        if body.type == "flag" and body.attempt_id and ("duplicate key" in msg or "23505" in msg):
            # A unique violation on an attempt flag can only be a 421 index.
            raise _already_flagged() from None
        if "uq_feedback_rating" in msg or "duplicate key" in msg or "23505" in msg:
            raise HTTPException(409, "Bạn đã đánh giá đề này rồi.")
        logger.error("[feedback] insert failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Không lưu được feedback. Vui lòng thử lại.") from None

    return {"id": row["id"], "status": "new"}


@router.get("/admin/feedback", response_model=AdminFeedbackInboxOut)
async def admin_list_feedback(
    skill: str | None = Query(default=None),
    type: str | None = Query(default=None),
    status: str | None = Query(default=None),
    test_id: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    if skill is not None and skill not in _SKILLS:
        raise HTTPException(422, f"skill must be one of {sorted(_SKILLS)}")
    if type is not None and type not in _TYPES:
        raise HTTPException(422, f"type must be one of {sorted(_TYPES)}")
    if status is not None and status not in _STATUSES:
        raise HTTPException(422, f"status must be one of {sorted(_STATUSES)}")

    snapshot_to = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
    rows: list[dict] = []
    data_status = "complete"
    truncated = False
    cursor_created_at: str | None = None
    cursor_id: Any = None
    try:
        while True:
            q = (
                supabase_admin.table("user_feedback")
                .select(
                    "id,type,skill,status,test_id,q_num,rating_de,rating_audio,"
                    "category,note,created_by,anon_id,created_at"
                )
                .lte("created_at", snapshot_to)
            )
            if skill is not None:
                q = q.eq("skill", skill)
            if type is not None:
                q = q.eq("type", type)
            if status is not None:
                q = q.eq("status", status)
            if test_id is not None:
                q = q.eq("test_id", test_id)
            if cursor_created_at is not None:
                q = q.or_(
                    f"created_at.lt.{cursor_created_at},"
                    f"and(created_at.eq.{cursor_created_at},id.lt.{cursor_id})"
                )
            page_size = min(FEEDBACK_PAGE, FEEDBACK_MAX_ROWS - len(rows))
            batch = (
                q.order("created_at", desc=True)
                .order("id", desc=True)
                .limit(page_size)
                .execute()
                .data
                or []
            )
            if not batch:
                break
            last = batch[-1]
            next_created_at = last.get("created_at")
            next_id = last.get("id")
            if not next_created_at or next_id is None:
                truncated = True
                data_status = "partial"
                break
            if next_created_at == cursor_created_at and next_id == cursor_id:
                raise RuntimeError("feedback pagination cursor did not advance")
            rows.extend(batch)
            cursor_created_at, cursor_id = str(next_created_at), next_id
            if len(rows) >= FEEDBACK_MAX_ROWS:
                truncated = True
                data_status = "partial"
                logger.warning(
                    "admin_feedback: hit the %d-row ceiling; results truncated",
                    FEEDBACK_MAX_ROWS,
                )
                break
    except Exception as exc:
        logger.warning("admin_feedback: query failed: %s", exc)
        if not rows:
            return {
                "data_status": "unavailable", "snapshot_to": snapshot_to,
                "skill": skill, "feedback_type": type, "status": status,
                "test_id": test_id, "items": [], "count": None, "groups": [],
                "truncated": False, "malformed_count": 0,
            }
        truncated = True
        data_status = "partial"

    clean_rows: list[dict] = []
    malformed_count = 0
    for row in rows:
        if (
            not isinstance(row, dict)
            or not row.get("id")
            or row.get("type") not in _TYPES
            or row.get("skill") not in _SKILLS
            or row.get("status") not in _STATUSES
        ):
            malformed_count += 1
            continue
        candidate = {key: row.get(key) for key in (
            "id", "type", "skill", "status", "test_id", "q_num", "rating_de",
            "rating_audio", "category", "note", "created_at",
        )}
        candidate["id"] = str(candidate["id"])
        candidate["anon_id"] = "redacted" if row.get("anon_id") else None
        candidate["identity_kind"] = (
            "user" if row.get("created_by") else
            "anonymous" if row.get("anon_id") else "unknown"
        )
        try:
            clean_rows.append(AdminFeedbackItemOut.model_validate(candidate).model_dump())
        except ValidationError:
            malformed_count += 1

    # Group by BOTH skill and test. Human test ids are not globally unique across
    # Reading/Listening, so test_id alone can merge unrelated operational work.
    groups: list[dict] = []
    index: dict[tuple[str, str], dict] = {}
    for r in clean_rows:
        key = (r["skill"], r.get("test_id") or "(unknown)")
        g = index.get(key)
        if g is None:
            g = {"test_id": r.get("test_id"), "skill": r.get("skill"),
                 "new_count": 0, "items": []}
            index[key] = g
            groups.append(g)
        g["items"].append(r)
        if r.get("status") == "new":
            g["new_count"] += 1

    return {
        "data_status": data_status, "snapshot_to": snapshot_to,
        "skill": skill, "feedback_type": type, "status": status,
        "test_id": test_id, "items": clean_rows, "count": len(clean_rows),
        "groups": groups, "truncated": truncated,
        "malformed_count": malformed_count,
    }


class StatusIn(BaseModel):
    status: str


@router.patch("/admin/feedback/{feedback_id}", response_model=AdminFeedbackStatusOut)
async def admin_patch_feedback_status(
    feedback_id: str,
    body: StatusIn,
    authorization: str | None = Header(default=None),
):
    admin = await require_admin(authorization)
    if body.status not in _STATUSES:
        raise HTTPException(422, f"status must be one of {sorted(_STATUSES)}")

    patch = {"status": body.status}
    if body.status == "resolved":
        patch["resolved_at"] = _now()
        patch["resolved_by"] = admin.get("id") if isinstance(admin, dict) else None
    else:
        patch["resolved_at"] = None
        patch["resolved_by"] = None

    res = (
        supabase_admin.table("user_feedback").update(patch)
        .eq("id", feedback_id).execute()
    )
    if not res.data:
        raise HTTPException(404, "Feedback not found")
    return {"id": feedback_id, "status": body.status}
