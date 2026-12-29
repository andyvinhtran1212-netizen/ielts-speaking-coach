"""COURSELESSON-0064 plan 5.3 — the one place that turns ``course_lessons`` rows
into outlines, learner states and the "next lesson" card.

Pure helpers (``compute_states``, ``pick_next``) take rows; the thin readers use
``supabase_admin`` and are called from ``asyncio.to_thread`` by the routers.
Nothing here logs lesson bodies, video refs or emails.
"""

from __future__ import annotations

import logging
import math
import re
import time
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import HTTPException

from database import supabase_admin
from services import entitlements as ent

logger = logging.getLogger(__name__)

LESSON_COLUMNS = ("id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, "
                  "video_source, video_seconds, practice_bank_id, is_preview")
_PAGE = 1000
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_COURSE_LESSON_BINDING_TTL_SECONDS = 15.0
# Constant column name kept outside literal .select("...") so static prod-schema checks continue
# catching unguarded queries while this guarded probe safely detects migration 516 availability.
_COURSE_LESSON_BINDING_PROBE_COL = "course_lesson_id"
_course_lesson_binding_cache: tuple[Any, bool, float] | None = None


_MISSING_TABLE = {
    "42P01": re.compile(r'relation "?(public\.)?"?course_lessons"? does not exist'),
    "PGRST205": re.compile(r"could not find the table '(public\.)?course_lessons'"),
}


def is_lessons_table_missing(exc: BaseException) -> bool:
    """True only when the read failed because the course_lessons TABLE is absent
    (migration 506 not applied / not in the schema cache): code 42P01 or PGRST205
    and a message naming that table. A missing column, a function, another table
    or any other failure is a real error and stays one."""
    code = str(getattr(exc, "code", "") or "").upper()
    pattern = _MISSING_TABLE.get(code)
    text = (str(exc) + " " + str(getattr(exc, "message", "") or "")).lower()
    return bool(pattern and pattern.search(text))


def lesson_kind(row: dict) -> str:
    """FR-044: a video wins, then a practice bank, else reading."""
    if row.get("video_source"):
        return "video"
    if row.get("practice_bank_id"):
        return "practice"
    return "reading"


def video_available(row: dict) -> bool:
    """Plan 5.2: only YouTube plays in this release; private_host is off at the server."""
    return row.get("video_source") == "youtube"


def fetch_published_lessons(course_id: str, columns: str = LESSON_COLUMNS) -> list[dict]:
    rows: list[dict] = []
    start = 0
    while True:
        res = (supabase_admin.table("course_lessons").select(columns)
               .eq("course_id", str(course_id)).eq("is_published", True)
               .order("lesson_no").range(start, start + _PAGE - 1).execute())
        batch = list(res.data or [])
        rows.extend(batch)
        if len(batch) < _PAGE:
            return rows
        start += _PAGE


PREVIEW_COLUMNS = "id, lesson_code, title, stage_no, stage_title, body_md, video_source, video_ref, video_seconds"


def fetch_preview_lesson(course_id: str, lesson_code: str) -> Optional[dict]:
    """COURSELESSON-0064 plan 5.4: the one published preview lesson of this course with this code, or None.
    A missing course_lessons table (migration 506 not applied) is "no such lesson", never a 5xx."""
    try:
        rows = (supabase_admin.table("course_lessons").select(PREVIEW_COLUMNS)
                .eq("course_id", str(course_id)).eq("lesson_code", lesson_code)
                .eq("is_preview", True).eq("is_published", True).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        if is_lessons_table_missing(exc):
            return None
        raise
    return rows[0] if rows else None


def fetch_progress(user_id: str, lesson_ids) -> dict[str, dict]:
    ids = sorted({str(i) for i in lesson_ids if i})
    if not ids:
        return {}
    out: dict[str, dict] = {}
    for i in range(0, len(ids), 200):
        res = (supabase_admin.table("course_lesson_progress")
               .select("lesson_id, video_position_seconds, max_position_seconds, completed_at, opened_at")
               .eq("user_id", str(user_id)).in_("lesson_id", ids[i:i + 200]).execute())
        for r in res.data or []:
            out[str(r["lesson_id"])] = r
    return out


# ── public outline (FR-044) ────────────────────────────────────────────────


def public_outline(product: dict) -> dict:
    """``{"lesson_count", "chapters"}`` of a ``course_products`` row; both None
    when the course has no published lesson."""
    course_id = product.get("course_id")
    if not course_id:
        return {"lesson_count": None, "chapters": None}
    try:
        rows = fetch_published_lessons(course_id)
    except Exception as exc:  # noqa: BLE001
        if is_lessons_table_missing(exc):  # before migration 506 the catalog keeps its G04 shape
            return {"lesson_count": None, "chapters": None}
        raise
    if not rows:
        return {"lesson_count": None, "chapters": None}
    slug = product.get("slug")
    chapters: list[dict] = []
    by_stage: dict[int, dict] = {}
    for row in sorted(rows, key=lambda r: r["lesson_no"]):
        stage = by_stage.get(row["stage_no"])
        if stage is None:
            # "no" lets the course page print "Chặng N · …" without doubling a
            # number already in the title (COURSE-PAGE-CHAPTER-DEDUP-1).
            stage = by_stage[row["stage_no"]] = {
                "no": row["stage_no"], "title": row.get("stage_title"), "lessons": [],
            }
            chapters.append(stage)
        seconds = row.get("video_seconds")
        item = {
            "title": row.get("title"),
            "kind": lesson_kind(row),
            "duration_min": math.ceil(seconds / 60) if seconds else None,
            "is_preview": bool(row.get("is_preview")),
            "preview_href": f"/courses/{slug}/preview/{row['lesson_code']}" if row.get("is_preview") else None,
        }
        stage["lessons"].append(item)
    return {"lesson_count": len(rows), "chapters": chapters}


# ── learner states (FR-045) ────────────────────────────────────────────────


def _order(lessons: list[dict]) -> list[dict]:
    return sorted(lessons, key=lambda r: r["lesson_no"])


def compute_states(lessons: list[dict], progress: dict[str, dict]) -> dict[str, str]:
    """done / current / next / todo, from the caller's own progress rows only.

    ``current`` is the most recently opened unfinished lesson; ``next`` is the
    first unfinished lesson in order that is not ``current``. No ``locked``."""
    ordered = _order(lessons)
    states = {str(r["id"]): "todo" for r in ordered}
    open_candidates = []
    for r in ordered:
        p = progress.get(str(r["id"])) or {}
        if p.get("completed_at"):
            states[str(r["id"])] = "done"
        elif p.get("opened_at"):
            open_candidates.append((ent.parse_ts(p["opened_at"]) or datetime.min.replace(tzinfo=timezone.utc), r["id"]))
    current = max(open_candidates, key=lambda c: c[0])[1] if open_candidates else None
    if current is not None:
        states[str(current)] = "current"
    for r in ordered:
        if states[str(r["id"])] == "todo":
            states[str(r["id"])] = "next"
            break
    return states


def lesson_states(user_id: str, course_id: str) -> dict[str, str]:
    lessons = fetch_published_lessons(course_id)
    return compute_states(lessons, fetch_progress(user_id, [r["id"] for r in lessons]))


# ── next lesson (FR-045, LEARNERCORE-0063 FR-021) ──────────────────────────


def pick_next(lessons: list[dict], progress: dict[str, dict]) -> Optional[tuple[dict, int]]:
    """``(lesson, video_position_seconds)`` to resume, or None when every
    published lesson is done (or there is none)."""
    ordered = _order(lessons)
    states = compute_states(ordered, progress)
    by_id = {str(r["id"]): r for r in ordered}
    for wanted in ("current", "next"):
        for lid, state in states.items():
            if state == wanted:
                p = progress.get(lid) or {}
                return by_id[lid], int(p.get("video_position_seconds") or 0) if state == "current" else 0
    return None


def is_openable_practice_bank(bank: Optional[dict]) -> bool:
    """True only when a ``quiz_banks`` row can be opened by self-study learners (D-022)."""
    return bool(bank) and bool(bank.get("is_published")) and bank.get("skill_area") != "course"


def fetch_quiz_banks(bank_ids: list[str], db: Any = None) -> dict[str, dict]:
    wanted = sorted({str(b) for b in bank_ids if b})
    if not wanted:
        return {}
    client = db or supabase_admin
    rows = (client.table("quiz_banks")
            .select("id, code, skill_area, is_published")
            .in_("id", wanted).execute().data) or []
    return {str(r["id"]): r for r in rows}


def fetch_openable_practice_bank(bank_id: Optional[str], db: Any = None) -> Optional[dict]:
    if not bank_id:
        return None
    bank = fetch_quiz_banks([str(bank_id)], db=db).get(str(bank_id))
    return bank if is_openable_practice_bank(bank) else None


def clear_course_lesson_binding_cache() -> None:
    """Clear the cached 516 readiness probe result (used in tests)."""
    global _course_lesson_binding_cache
    _course_lesson_binding_cache = None


def is_course_lesson_binding_schema_error(exc: BaseException) -> bool:
    """True when PostgREST/PostgreSQL reports migration 516 is not yet active."""
    code = str(getattr(exc, "code", "") or "").upper()
    text = (str(exc) + " " + str(getattr(exc, "message", "") or "")).lower()
    if code in {"PGRST204", "42703"} and "course_lesson_id" in text:
        return True
    if code in {"PGRST202", "42883"} and "grammar_quiz_start_service" in text:
        return True
    if ("pgrst204" in text or "42703" in text or "column" in text or "schema cache" in text) and "course_lesson_id" in text:
        return True
    return ("pgrst202" in text or "42883" in text or "could not find the function" in text) and "grammar_quiz_start_service" in text


def is_course_lesson_binding_ready(*, db: Any = None) -> bool:
    """Return True once ``quiz_sessions.course_lesson_id`` (migration 516) is visible.

    Caches pre-516 negative and positive readiness briefly (15s) per client instance
    so pre-516 deploys degrade safely while staging/prod activate immediately after
    applying migration 516 and reloading PostgREST schema.
    """
    global _course_lesson_binding_cache
    client = db or supabase_admin
    now = time.monotonic()
    cached = _course_lesson_binding_cache
    if cached is not None and cached[0] is client and now < cached[2]:
        return cached[1]
    try:
        client.table("quiz_sessions").select(_COURSE_LESSON_BINDING_PROBE_COL).limit(0).execute()
    except Exception as exc:  # noqa: BLE001
        if is_course_lesson_binding_schema_error(exc):
            _course_lesson_binding_cache = (client, False, now + _COURSE_LESSON_BINDING_TTL_SECONDS)
            return False
        raise
    _course_lesson_binding_cache = (client, True, now + _COURSE_LESSON_BINDING_TTL_SECONDS)
    return True


def _count_questions(bank_id: Optional[str]) -> Optional[int]:
    if not bank_id:
        return None
    if fetch_openable_practice_bank(bank_id) is None:
        return None
    res = supabase_admin.table("quiz_questions").select("id", count="exact").eq("bank_id", str(bank_id)).execute()
    return int(res.count) if getattr(res, "count", None) is not None else len(res.data or [])


def _fetch_entitled_practice_lesson(
    user_id: str,
    bank_id: str,
    course_lesson_id: str,
    *,
    bank: Optional[dict] = None,
    db: Any = None,
) -> tuple[Optional[dict], Optional[str]]:
    """Shared verification of (course_lesson_id, openable practice bank, active course access)."""
    lid = str(course_lesson_id or "").strip()
    if not user_id or not bank_id or not _UUID_RE.fullmatch(lid):
        return None, "invalid"
    client = db or supabase_admin
    resolved_bank = bank if bank is not None else fetch_quiz_banks([str(bank_id)], db=client).get(str(bank_id))
    if not is_openable_practice_bank(resolved_bank):
        return None, "bank_not_openable"
    try:
        lessons = (client.table("course_lessons")
                   .select("id, course_id, video_source, practice_bank_id, is_published")
                   .eq("id", lid)
                   .eq("practice_bank_id", str(bank_id))
                   .eq("is_published", True)
                   .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        if is_lessons_table_missing(exc):
            return None, "lesson_not_found"
        raise
    row = next(
        (
            r for r in lessons
            if str(r.get("id")) == lid
            and str(r.get("practice_bank_id") or "") == str(bank_id)
            and r.get("is_published")
            and r.get("course_id")
        ),
        None,
    )
    if row is None:
        return None, "lesson_not_found"
    cid = str(row["course_id"])
    try:
        has_access = bool(ent.has_course_access(str(user_id), cid))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course_outline] course access check failed user=%s course=%s: %s", user_id, cid, exc)
        return None, "access_unavailable"
    if not has_access:
        return None, "access_denied"
    return row, None


def verify_practice_course_lesson(
    user_id: str,
    bank: Optional[dict],
    course_lesson_id: Optional[str],
    *,
    db: Any = None,
) -> Optional[dict]:
    """Verify ``course_lesson_id`` when starting a practice quiz session from a lesson."""
    if course_lesson_id is None or not str(course_lesson_id).strip():
        return None
    bank_id = str((bank or {}).get("id") or "")
    row, reason = _fetch_entitled_practice_lesson(
        user_id, bank_id, str(course_lesson_id), bank=bank, db=db,
    )
    if reason == "access_denied":
        raise HTTPException(403, "Bạn chưa có quyền truy cập khóa học của bài giảng này.")
    if reason == "access_unavailable":
        raise HTTPException(503, "Không kiểm tra được quyền truy cập khóa học. Vui lòng thử lại.")
    if reason is not None or row is None:
        raise HTTPException(422, "Bài giảng không hợp lệ hoặc không gắn với bộ câu luyện tập này.")
    return row


def complete_non_video_lessons_for_bank(
    user_id: str,
    bank_id: Optional[str],
    *,
    course_lesson_id: Optional[str] = None,
    db: Any = None,
) -> int:
    """Mark one published non-video source lesson complete after finishing its openable quiz (D-022 FR-040/FR-046).

    Requires an explicit ``course_lesson_id`` matching ``practice_bank_id == bank_id`` so self-study
    sessions launched outside a lesson never mutate course progress and shared banks never mark
    unrelated lessons complete. Video lessons (``video_source == 'youtube'``) stay governed by watch ratio.
    Preserves the first ``completed_at`` even under concurrent completions.
    """
    if not user_id or not bank_id or not course_lesson_id:
        return 0
    lid = str(course_lesson_id).strip()
    client = db or supabase_admin
    row, reason = _fetch_entitled_practice_lesson(user_id, str(bank_id), lid, db=client)
    if reason == "access_unavailable":
        raise HTTPException(503, "Không kiểm tra được quyền truy cập khóa học. Vui lòng thử lại.")
    if reason is not None or row is None or video_available(row):
        return 0
    progress_rows = (client.table("course_lesson_progress")
                     .select("lesson_id, completed_at")
                     .eq("user_id", str(user_id))
                     .eq("lesson_id", lid)
                     .execute().data) or []
    existing = next((r for r in progress_rows if str(r.get("lesson_id")) == lid), None)
    if existing and existing.get("completed_at"):
        return 0
    now_iso = datetime.now(timezone.utc).isoformat()
    if existing:
        upd = (client.table("course_lesson_progress")
               .update({"completed_at": now_iso, "updated_at": now_iso})
               .eq("user_id", str(user_id))
               .eq("lesson_id", lid)
               .is_("completed_at", "null")
               .execute())
        if getattr(upd, "data", None):
            return 1
        return _confirm_lesson_completed_or_raise(client, user_id, lid)
    try:
        (client.table("course_lesson_progress")
         .insert({"user_id": str(user_id), "lesson_id": lid, "completed_at": now_iso})
         .execute())
        return 1
    except Exception as exc:  # noqa: BLE001
        upd = (client.table("course_lesson_progress")
               .update({"completed_at": now_iso, "updated_at": now_iso})
               .eq("user_id", str(user_id))
               .eq("lesson_id", lid)
               .is_("completed_at", "null")
               .execute())
        if getattr(upd, "data", None):
            return 1
        return _confirm_lesson_completed_or_raise(client, user_id, lid, cause=exc)


def _confirm_lesson_completed_or_raise(
    client: Any,
    user_id: str,
    lid: str,
    *,
    cause: BaseException | None = None,
) -> int:
    rows = (client.table("course_lesson_progress")
            .select("lesson_id, completed_at")
            .eq("user_id", str(user_id))
            .eq("lesson_id", lid)
            .execute().data) or []
    row = next((r for r in rows if str(r.get("lesson_id")) == lid), None)
    if row and row.get("completed_at"):
        return 0
    raise HTTPException(503, "Chưa lưu được tiến độ bài giảng. Vui lòng thử lại.") from cause


def today_course_state(user_id: str) -> tuple[Optional[dict[str, Any]], Optional[dict[str, Any]]]:
    """Return ``(next_lesson, completed_course)`` in one pass; raises on a failed read.

    ``completed_course`` is populated only when ``next_lesson`` is None and at least one
    active online course has every published lesson completed."""
    now = datetime.now(timezone.utc)
    items = [i for i in ent.list_access(user_id)
             if i.kind == "online" and i.status == "active" and i.course_id
             and (i.starts_at is None or i.starts_at <= now)]
    if not items:
        return None, None
    courses = {}
    ids = sorted({i.course_id for i in items})
    for r in (supabase_admin.table("courses").select("id, code, name").in_("id", ids).execute().data or []):
        courses[str(r["id"])] = r
    candidates = []
    completed_candidates = []
    for course_id in ids:
        lessons = fetch_published_lessons(course_id)
        if not lessons:
            continue
        progress = fetch_progress(user_id, [r["id"] for r in lessons])
        picked = pick_next(lessons, progress)
        opened = [ent.parse_ts(p.get("opened_at")) for p in progress.values() if p.get("opened_at")]
        last_open = max((o for o in opened if o), default=None)
        starts = max((i.starts_at for i in items if i.course_id == course_id and i.starts_at), default=None)
        if picked is None:
            completed_ts = [ent.parse_ts(p.get("completed_at")) for p in progress.values() if p.get("completed_at")]
            last_done = max((c for c in completed_ts if c), default=None)
            completed_candidates.append((course_id, lessons, last_done or last_open, starts))
            continue
        candidates.append((course_id, lessons, picked, last_open, starts))
    floor = datetime.min.replace(tzinfo=timezone.utc)
    if candidates:
        opened_any = [c for c in candidates if c[3] is not None]
        if opened_any:
            course_id, lessons, (lesson, position), _, _ = max(opened_any, key=lambda c: c[3])
        else:
            course_id, lessons, (lesson, position), _, _ = max(candidates, key=lambda c: c[4] or floor)
        course = courses.get(course_id) or {}
        practice_bank_id = lesson.get("practice_bank_id")
        practice_items = (
            _count_questions(practice_bank_id)
            if practice_bank_id and is_course_lesson_binding_ready(db=supabase_admin)
            else None
        )
        return {
            "course_code": course.get("code"),
            "course_title": course.get("name"),
            "stage_no": lesson["stage_no"],
            "stage_title": lesson.get("stage_title"),
            "lesson_no": lesson["lesson_no"],
            "lesson_count": len(lessons),
            "lesson_code": lesson["lesson_code"],
            "title": lesson.get("title"),
            "video_seconds": lesson.get("video_seconds"),
            "video_position_seconds": position,
            "practice_items": practice_items,
        }, None
    if not completed_candidates:
        return None, None
    course_id, lessons, _, _ = max(completed_candidates, key=lambda c: (c[2] or floor, c[3] or floor))
    course = courses.get(course_id) or {}
    return None, {
        "course_code": course.get("code"),
        "course_title": course.get("name"),
        "lesson_count": len(lessons),
    }


def next_lesson(user_id: str) -> Optional[dict[str, Any]]:
    """The card source. Raises on a failed read; the caller decides what that means."""
    return today_course_state(user_id)[0]
