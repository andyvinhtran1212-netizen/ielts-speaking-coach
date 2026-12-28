"""routers/course_learner.py — the learner side of course lessons (COURSELESSON-0064 FR-040..FR-046, plan 5.2).

* ``GET   /api/course/{course_code}/lessons``              outline with the caller's state per lesson
* ``GET   /api/course/{course_code}/lessons/{lesson_code}`` one lesson (body, video, prev/next)
* ``PATCH /api/course/lessons/{lesson_id}/progress``        save position / completion / opened

Order of checks (plan 5.2): course code (404) -> ``has_course_access`` (read failure
is a 503, never "has access"; no access is a 403, or ``course_access_expired``
with ``can_renew``) -> lesson (404). A caller without access learns nothing about
which lessons exist. The two GETs never write. ``body_md``, ``video_ref`` and email
are never logged.

``course_lessons`` / ``course_lesson_progress`` have no client policy (migration
506); every read and write here is service_role / the SQL engine, which bypass RLS.
The access check in this file is therefore the only guard. The progress write is
one ``INSERT … ON CONFLICT DO UPDATE … RETURNING`` on the caller's own row (user id
from the verified token), so two tabs cannot overwrite ``max_position_seconds``.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, model_validator
from sqlalchemy import text

from config import settings
from database import supabase_admin
from routers.auth import get_supabase_user
from services import content_read_monitor
from services import course_outline as outline
from services import entitlements as ent

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/course", tags=["course-learner"])

_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_DETAIL_COLUMNS = ("id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, body_md, "
                   "video_source, video_ref, video_seconds, practice_bank_id, is_published")
_MAX_SECONDS = 2_000_000_000  # fits int4
_MAX_SEQ = 9_000_000_000_000_000  # fits int8, and every JavaScript integer


def _error(status: int, code: str, message: str, **extra) -> HTTPException:
    return HTTPException(status, detail={"error_code": code, "message": message, **extra})


class ProgressPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Optional: `opened` and `completed` updates carry no position, so a stale value
    # captured at page load can never overwrite where the learner is now.
    video_position_seconds: Optional[StrictInt] = Field(default=None, ge=0, le=_MAX_SECONDS)
    # Order of position writes: the epoch the server issued on `opened`, and a per-page counter.
    # Both are required with a position; neither comes from a device clock.
    position_epoch: Optional[StrictInt] = Field(default=None, ge=1, le=_MAX_SEQ)
    position_seq: Optional[StrictInt] = Field(default=None, ge=0, le=_MAX_SEQ)
    completed: Optional[StrictBool] = None
    opened: Optional[StrictBool] = None

    @model_validator(mode="after")
    def _something_to_save(self):
        if self.video_position_seconds is None and self.completed is None and self.opened is None:
            raise ValueError("nothing to save")
        given = (self.video_position_seconds is not None, self.position_epoch is not None, self.position_seq is not None)
        if any(given) and not all(given):
            raise ValueError("position, position_epoch and position_seq go together")
        return self


def _iso(value) -> Optional[str]:
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


# ── access ────────────────────────────────────────────────────────────────


def _course_by_code(code: str) -> Optional[dict]:
    rows = supabase_admin.table("courses").select("id, code, name").eq("code", code).limit(1).execute().data or []
    return rows[0] if rows else None


def _access_verdict(user_id: str, course_id: str) -> dict:
    """``{"ok": True, "item"}`` or ``{"ok": False, "expired": bool, "can_renew": bool}``.
    Raises on any read failure (the route turns that into 503)."""
    if ent.has_course_access(user_id, course_id):
        all_items = ent.list_access(user_id)
        active = [i for i in all_items if i.course_id == course_id and i.status == "active"]
        if active:
            far = datetime.max.replace(tzinfo=timezone.utc)
            item = max(active, key=lambda i: i.expires_at or far)
        else:
            item = None
        return {"ok": True, "item": item}
    now = datetime.now(timezone.utc)
    all_items = ent.list_access(user_id)
    items = [i for i in all_items if i.course_id == course_id]
    expired = [i for i in items if i.status == "expired"]
    if not expired:
        return {"ok": False, "expired": False, "can_renew": False}
    latest = max(expired, key=lambda i: i.expires_at or now)
    can_renew = False
    if latest.is_entitlement and not ent.has_later_entitlement(all_items, latest):
        orders = ent.fetch_open_orders(user_id)
        can_renew = ent.can_renew(product=latest.product or {}, state="expired", expires_at=latest.expires_at,
                                  has_open_order=bool(orders.get(latest.product_id or "")),
                                  window_days=settings.ENROLL_RENEW_WINDOW_DAYS, now=now)
    return {"ok": False, "expired": True, "can_renew": bool(can_renew)}


async def _require_access(user_id: str, course: dict) -> Optional[Any]:
    try:
        verdict = await asyncio.to_thread(_access_verdict, user_id, course["id"])
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[course_learner] access check failed: %s", exc.__class__.__name__)
        raise _error(503, "course_access_unavailable", "Chưa mở được bài, thử lại.") from None
    if verdict["ok"]:
        return verdict["item"]
    if verdict["expired"]:
        raise _error(403, "course_access_expired", "Quyền học của bạn đã hết hạn.", can_renew=verdict["can_renew"])
    raise _error(403, "course_access_required", "Bạn chưa có quyền học khoá này.")


async def _course_or_404(code: str) -> dict:
    try:
        course = await asyncio.to_thread(_course_by_code, code)
    except Exception as exc:  # noqa: BLE001
        logger.error("[course_learner] course lookup failed: %s", exc.__class__.__name__)
        raise _error(503, "course_access_unavailable", "Chưa mở được bài, thử lại.") from None
    if not course:
        raise _error(404, "course_not_found", "Không tìm thấy khoá học.")
    return course


def _read_failed(exc: Exception) -> HTTPException:
    logger.error("[course_learner] read failed: %s", exc.__class__.__name__)
    return _error(503, "course_access_unavailable", "Chưa mở được bài, thử lại.")


# ── GET outline ───────────────────────────────────────────────────────────


def _build_outline(user_id: str, course: dict, item) -> dict:
    lessons = outline.fetch_published_lessons(course["id"])
    states = outline.compute_states(lessons, outline.fetch_progress(user_id, [r["id"] for r in lessons]))
    bank_ids = [str(r["practice_bank_id"]) for r in lessons if r.get("practice_bank_id")]
    banks_by_id = outline.fetch_quiz_banks(bank_ids, db=supabase_admin) if bank_ids else {}
    has_openable_bank = any(outline.is_openable_practice_bank(b) for b in banks_by_id.values())
    practice_ready = has_openable_bank and outline.is_course_lesson_binding_ready(db=supabase_admin)
    stages: list[dict] = []
    by_stage: dict[int, dict] = {}
    for row in sorted(lessons, key=lambda r: r["lesson_no"]):
        stage = by_stage.get(row["stage_no"])
        if stage is None:
            stage = by_stage[row["stage_no"]] = {"stage_no": row["stage_no"], "title": row.get("stage_title"),
                                                  "lessons": []}
            stages.append(stage)
        bank = banks_by_id.get(str(row.get("practice_bank_id") or ""))
        stage["lessons"].append({
            "lesson_id": str(row["id"]), "lesson_code": row["lesson_code"], "lesson_no": row["lesson_no"],
            "title": row.get("title"), "kind": outline.lesson_kind(row),
            "video_seconds": row.get("video_seconds"),
            "has_practice": practice_ready and outline.is_openable_practice_bank(bank),
            "state": states[str(row["id"])],
        })
    now = datetime.now(timezone.utc)
    can_renew = False
    if item is not None and item.is_entitlement:
        orders = ent.fetch_open_orders(user_id)
        can_renew = ent.can_renew(product=item.product or {}, state=item.status, expires_at=item.expires_at,
                                  has_open_order=bool(orders.get(item.product_id or "")),
                                  window_days=settings.ENROLL_RENEW_WINDOW_DAYS, now=now)
    return {
        "course": {"code": course["code"], "title": course.get("name"),
                   "access": {"expires_at": _iso(item.expires_at) if item else None, "can_renew": bool(can_renew)}},
        "coming_soon": not lessons,
        "stages": stages,
    }


@router.get("/{course_code}/lessons")
async def course_lessons(course_code: str, authorization: Optional[str] = Header(default=None)) -> dict[str, Any]:
    user = await get_supabase_user(authorization)
    course = await _course_or_404(course_code)
    item = await _require_access(user["id"], course)
    try:
        return await asyncio.to_thread(_build_outline, user["id"], course, item)
    except Exception as exc:  # noqa: BLE001
        raise _read_failed(exc) from None


# ── GET lesson ────────────────────────────────────────────────────────────


def _video_block(row: dict) -> Optional[dict]:
    if not row.get("video_source"):
        return None
    available = outline.video_available(row)
    return {"source": row["video_source"], "ref": row.get("video_ref") if available else None,
            "seconds": row.get("video_seconds"), "available": available}


def _last_quiz_score(user_id: str, bank_id: str, question_count: int) -> Optional[dict]:
    page_size = 20
    offset = 0
    floor = datetime.min.replace(tzinfo=timezone.utc)
    while True:
        rows = (supabase_admin.table("quiz_sessions")
                .select("id, total_correct, total_questions, ended_at, ended_by, grammar_admission_kind")
                .eq("user_id", str(user_id))
                .eq("bank_id", str(bank_id))
                .eq("ended_by", "completed")
                .gt("total_questions", 0)
                .or_("grammar_admission_kind.is.null,grammar_admission_kind.neq.review")
                .order("ended_at", desc=True)
                .order("id", desc=True)
                .range(offset, offset + page_size - 1)
                .execute().data) or []
        if not rows:
            return None
        completed = [
            r for r in rows
            if r.get("ended_by") == "completed"
            and r.get("ended_at")
            and r.get("grammar_admission_kind") != "review"
            and int(r.get("total_questions") or 0) > 0
        ]
        if completed:
            completed.sort(
                key=lambda r: (ent.parse_ts(r.get("ended_at")) or floor, str(r.get("id") or "")),
                reverse=True,
            )
            for latest in completed:
                sid = latest.get("id")
                if sid:
                    attempt_rows = (supabase_admin.table("quiz_attempts")
                                    .select("id")
                                    .eq("session_id", str(sid))
                                    .eq("user_id", str(user_id))
                                    .limit(1)
                                    .execute().data) or []
                    if not attempt_rows:
                        continue
                total_raw = latest.get("total_questions")
                ended_at = latest.get("ended_at")
                return {
                    "score": int(latest.get("total_correct") or 0),
                    "total": int(total_raw) if total_raw is not None else int(question_count),
                    "attempted_at": _iso(ended_at) if isinstance(ended_at, datetime) else str(ended_at),
                }
        if len(rows) < page_size:
            return None
        offset += page_size


def _practice_block(user_id: str, bank_id: Optional[str]) -> Optional[dict]:
    if not bank_id:
        return None
    bank = outline.fetch_openable_practice_bank(str(bank_id), db=supabase_admin)
    if bank is None or not outline.is_course_lesson_binding_ready(db=supabase_admin):
        return None
    res = supabase_admin.table("quiz_questions").select("id", count="exact").eq("bank_id", str(bank["id"])).execute()
    question_count = int(res.count) if getattr(res, "count", None) is not None else len(res.data or [])
    return {
        "bank_id": str(bank["id"]),
        "bank_slug": str(bank.get("code") or bank["id"]),
        "question_count": question_count,
        "last_score": _last_quiz_score(user_id, str(bank["id"]), question_count),
    }


def _build_lesson(user_id: str, course: dict, lesson_code: str) -> Optional[dict]:
    lessons = outline.fetch_published_lessons(course["id"], _DETAIL_COLUMNS)
    ordered = sorted(lessons, key=lambda r: r["lesson_no"])
    index = next((i for i, r in enumerate(ordered) if r["lesson_code"] == lesson_code), None)
    if index is None:
        return None
    row = ordered[index]
    progress = outline.fetch_progress(user_id, [row["id"]]).get(str(row["id"])) or {}

    def ref(r: Optional[dict]) -> Optional[dict]:
        return {"lesson_code": r["lesson_code"], "title": r.get("title")} if r else None

    return {
        "lesson_id": str(row["id"]), "lesson_code": row["lesson_code"], "title": row.get("title"),
        "stage": {"stage_no": row["stage_no"], "title": row.get("stage_title")},
        "body_md": row.get("body_md"),
        "video": _video_block(row),
        "practice": _practice_block(user_id, row.get("practice_bank_id")),
        "progress": {"video_position_seconds": int(progress.get("video_position_seconds") or 0),
                     "completed": bool(progress.get("completed_at"))},
        "prev": ref(ordered[index - 1] if index > 0 else None),
        "next": ref(ordered[index + 1] if index + 1 < len(ordered) else None),
    }


@router.get("/{course_code}/lessons/{lesson_code}")
async def course_lesson(course_code: str, lesson_code: str,
                        authorization: Optional[str] = Header(default=None)) -> dict[str, Any]:
    user = await get_supabase_user(authorization)
    course = await _course_or_404(course_code)
    await _require_access(user["id"], course)
    try:
        found = await asyncio.to_thread(_build_lesson, user["id"], course, lesson_code)
    except Exception as exc:  # noqa: BLE001
        raise _read_failed(exc) from None
    if found is None:
        raise _error(404, "lesson_not_found", "Không tìm thấy bài học.")
    content_read_monitor.note_open(user["id"], "course_lesson", f"{course_code}:{lesson_code}")
    return found


# ── PATCH progress ────────────────────────────────────────────────────────

_SAVE_PROGRESS = text("""
INSERT INTO public.course_lesson_progress AS p
    (user_id, lesson_id, video_position_seconds, max_position_seconds, open_epoch, position_epoch, position_seq,
     completed_at, opened_at)
-- A position counts only when its session was issued by `opened` (epoch <= the row's open_epoch); on a new
-- row that means the epoch handed out by this very call. Anything else is ignored whole, never stored.
VALUES (CAST(:uid AS uuid), CAST(:lid AS uuid),
        CASE WHEN CAST(:epoch AS bigint) <= CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
             THEN COALESCE(CAST(:pos AS integer), 0) ELSE 0 END,
        CASE WHEN CAST(:epoch AS bigint) <= CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
             THEN COALESCE(CAST(:pos AS integer), 0) ELSE 0 END,
        CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END,
        CASE WHEN CAST(:epoch AS bigint) <= CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
             THEN COALESCE(CAST(:epoch AS bigint), 0) ELSE 0 END,
        CASE WHEN CAST(:epoch AS bigint) <= CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
             THEN COALESCE(CAST(:seq AS bigint), 0) ELSE 0 END,
        CASE WHEN CAST(:manual AS boolean)
               OR (CAST(:threshold AS integer) IS NOT NULL
                   AND CAST(:epoch AS bigint) <= CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
                   AND COALESCE(CAST(:pos AS integer), 0) >= CAST(:threshold AS integer))
             THEN now() END,
        CASE WHEN CAST(:opened AS boolean) THEN now() END)
ON CONFLICT (user_id, lesson_id) DO UPDATE SET
    -- `opened` hands out the next page-session epoch (the row lock serialises it).
    open_epoch = CASE WHEN CAST(:opened AS boolean) THEN p.open_epoch + 1 ELSE p.open_epoch END,
    -- The resume point moves only for a position whose (epoch, seq) is larger than the one stored;
    -- a late older write keeps its high-water mark (below) but never wins the resume point.
    video_position_seconds = CASE WHEN CAST(:pos AS integer) IS NOT NULL
                                       AND CAST(:epoch AS bigint) <= p.open_epoch + CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
                                       AND (CAST(:epoch AS bigint), CAST(:seq AS bigint)) > (p.position_epoch, p.position_seq)
                                  THEN CAST(:pos AS integer) ELSE p.video_position_seconds END,
    position_epoch = CASE WHEN CAST(:pos AS integer) IS NOT NULL
                               AND CAST(:epoch AS bigint) <= p.open_epoch + CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
                               AND (CAST(:epoch AS bigint), CAST(:seq AS bigint)) > (p.position_epoch, p.position_seq)
                          THEN CAST(:epoch AS bigint) ELSE p.position_epoch END,
    position_seq = CASE WHEN CAST(:pos AS integer) IS NOT NULL
                             AND CAST(:epoch AS bigint) <= p.open_epoch + CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END
                             AND (CAST(:epoch AS bigint), CAST(:seq AS bigint)) > (p.position_epoch, p.position_seq)
                        THEN CAST(:seq AS bigint) ELSE p.position_seq END,
    max_position_seconds = GREATEST(p.max_position_seconds, (CASE WHEN CAST(:epoch AS bigint) <= p.open_epoch + CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END THEN COALESCE(CAST(:pos AS integer), 0) ELSE 0 END)),
    completed_at = COALESCE(p.completed_at,
        CASE WHEN CAST(:manual AS boolean)
               OR (CAST(:threshold AS integer) IS NOT NULL
                   AND GREATEST(p.max_position_seconds, (CASE WHEN CAST(:epoch AS bigint) <= p.open_epoch + CASE WHEN CAST(:opened AS boolean) THEN 1 ELSE 0 END THEN COALESCE(CAST(:pos AS integer), 0) ELSE 0 END)) >= CAST(:threshold AS integer))
             THEN now() END),
    opened_at = CASE WHEN CAST(:opened AS boolean) THEN now() ELSE p.opened_at END,
    updated_at = now()
RETURNING video_position_seconds, max_position_seconds, open_epoch, (completed_at IS NOT NULL) AS completed
""")


def _lesson_for_progress(lesson_id: str) -> Optional[dict]:
    rows = (supabase_admin.table("course_lessons")
            .select("id, course_id, video_source, video_seconds, is_published")
            .eq("id", lesson_id).limit(1).execute().data) or []
    return rows[0] if rows and rows[0].get("is_published") else None


def _course_of(course_id: str) -> Optional[dict]:
    rows = supabase_admin.table("courses").select("id, code, name").eq("id", course_id).limit(1).execute().data or []
    return rows[0] if rows else None


_UNKNOWN_DURATION_CAP = 86_400  # a position is accepted up to 24 h when the duration is not recorded


def plan_progress(lesson: dict, body: ProgressPatch) -> dict:
    """Server-side clamp and completion rule (FR-046); the client config is never consulted.

    Known duration (video_seconds > 0): position is clamped to it and the lesson
    completes automatically at ceil(ratio x duration). Unknown duration (a YouTube
    lesson published without video_seconds): the position is still saved (clamped
    to 24 h, never negative), there is no automatic threshold, and the learner may
    mark the lesson complete by hand, so it can never be stuck unfinished."""
    playable = outline.video_available(lesson)
    seconds = int(lesson.get("video_seconds") or 0) if playable else 0
    timed = playable and seconds > 0
    cap = seconds if timed else (_UNKNOWN_DURATION_CAP if playable else 0)
    pos = None if body.video_position_seconds is None else max(0, min(int(body.video_position_seconds), cap))
    threshold = math.ceil(settings.COURSE_LESSON_DONE_RATIO * seconds) if timed else None
    return {"pos": pos, "epoch": body.position_epoch, "seq": body.position_seq, "manual": bool(body.completed) and not timed, "threshold": threshold,
            "opened": bool(body.opened)}


@router.patch("/lessons/{lesson_id}/progress")
async def save_progress(lesson_id: str, body: ProgressPatch,
                        authorization: Optional[str] = Header(default=None)) -> dict[str, Any]:
    user = await get_supabase_user(authorization)
    if not _UUID_RE.fullmatch(lesson_id):
        raise _error(404, "lesson_not_found", "Không tìm thấy bài học.")
    try:
        lesson = await asyncio.to_thread(_lesson_for_progress, lesson_id)
        course = await asyncio.to_thread(_course_of, lesson["course_id"]) if lesson else None
    except Exception as exc:  # noqa: BLE001
        raise _read_failed(exc) from None
    if not lesson or not course:
        raise _error(404, "lesson_not_found", "Không tìm thấy bài học.")
    await _require_access(user["id"], course)

    from routers.admin import _require_db_engine  # the SQL engine; 500 when DATABASE_URL is unset
    engine = _require_db_engine()
    params = {"uid": user["id"], "lid": lesson_id, **plan_progress(lesson, body)}
    try:
        async with engine.begin() as conn:
            row = (await conn.execute(_SAVE_PROGRESS, params)).mappings().one()
    except Exception as exc:  # noqa: BLE001
        logger.error("[course_learner] progress write failed: %s", exc.__class__.__name__)
        raise _error(500, "progress_save_failed", "Chưa lưu được tiến độ, thử lại.") from None
    return {"video_position_seconds": int(row["video_position_seconds"]),
            "max_position_seconds": int(row["max_position_seconds"]), "epoch": int(row["open_epoch"]),
            # A position whose session was never issued by `opened` is not written; say so instead of a silent 200.
            "position_rejected": params["pos"] is not None and not (0 <= params["epoch"] <= int(row["open_epoch"])),
            "completed": bool(row["completed"])}
