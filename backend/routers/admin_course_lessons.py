"""routers/admin_course_lessons.py — lesson list and publish flags (COURSELESSON-0064 T28).

Backs the "Chương trình" card of `/admin/courses/[id]` (G09-T13), which only reads
the lesson list and flips two flags. Lessons themselves come from
`scripts/import_course_lessons.py`; this router never creates or deletes one.

``course_lessons`` has no client policy (migration 506): the backend reads and
writes it as service_role, after `require_admin`.

* `GET /admin/courses/{course_id}/lessons` — every lesson of the course in
  `lesson_no` order, published or not. It carries no `body_md` and never the
  `video_ref` (a private-host path stays server-side; the card needs neither).
* `GET /admin/course-lessons/{id}` — full detail of one lesson including drafts,
  with `body_md`, video (`private_host` returns `available: false` and never
  `video_ref`), and practice bank (`bank_id`, `code`, `title`, `openable`).
* `POST /admin/courses/{course_id}/lessons/publish` — bulk toggle of up to 200
  lessons in one transaction, row-locked in `id` order, checking
  `expected_is_published` / `expected_is_preview`, reusing `plan_flags`, and
  writing one `governance_audit` row per lesson that actually changed.
* `GET /admin/courses/{course_id}/sell-check` — read-only pre-sale check
  (`blockers`, `warnings`, `can_sell`); any DB read failure returns 503.
* `PATCH /admin/course-lessons/{id}` — `{is_published?, is_preview?}` and nothing
  else (FR-048). Turning `is_published` off also turns `is_preview` off; turning
  `is_preview` on while the lesson is not published is a 409
  `preview_requires_published`. The database CHECK `course_lessons_preview_published`
  is the last line: a race that would break it is also a 409, never a 500.

Every effective change writes one `governance_audit` row (`course_lesson_flags`,
detail = lesson id and old → new flags) in the SAME database transaction as the
flag update (row locked with FOR UPDATE): if the audit insert fails, the flags
are not changed, and a committed change always has its audit row. This needs the
configured SQL engine (`routers.admin._db_engine`); without it the route is a
500, never a silent non-atomic write.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
import uuid
from typing import Any

from fastapi import APIRouter, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from database import supabase_admin
from routers.admin import _actor_id, require_admin
from services import course_lesson_import as lesson_import
from services import course_lesson_zip_import as zip_import
from services import course_outline as outline

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin", "course-lessons"])

# `body_md` and `video_ref` are deliberately not selected.
LIST_COLUMNS = (
    "id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, summary, "
    "video_source, video_seconds, practice_bank_id, is_published, is_preview, updated_at"
)
DETAIL_COLUMNS = f"{LIST_COLUMNS}, body_md, video_ref"
SELL_CHECK_COLUMNS = (
    "id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, "
    "body_md, video_source, video_ref, practice_bank_id, is_published, is_preview"
)
IMPORT_COLUMNS = (
    "id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, summary, "
    "body_md, video_source, video_ref, video_seconds, practice_bank_id, "
    "is_published, is_preview, updated_at"
)
_PAGE = 1000
_BANK_CHUNK = 100
_MAX_BULK_PUBLISH = 200


class LessonFlagsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_published: bool | None = None
    is_preview: bool | None = None


class AdminLessonVideo(BaseModel):
    source: str
    ref: str | None = None
    seconds: int | None = None
    available: bool


class AdminLessonPractice(BaseModel):
    bank_id: str
    code: str | None = None
    title: str | None = None
    openable: bool


class AdminLessonDetailResponse(BaseModel):
    id: str
    course_id: str
    stage_no: int
    stage_title: str
    lesson_no: int
    lesson_code: str
    title: str
    summary: str | None = None
    body_md: str | None = None
    video: AdminLessonVideo | None = None
    practice: AdminLessonPractice | None = None
    is_published: bool
    is_preview: bool
    updated_at: str | None = None


class BulkPublishItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    lesson_id: str = Field(min_length=1)
    expected_is_published: bool
    expected_is_preview: bool


class BulkPublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_published: bool
    items: list[BulkPublishItem] = Field(min_length=1, max_length=_MAX_BULK_PUBLISH)


class AdminLessonPublishSummary(BaseModel):
    id: str
    course_id: str
    stage_no: int
    stage_title: str
    lesson_no: int
    lesson_code: str
    title: str
    summary: str | None = None
    video_source: str | None = None
    video_seconds: int | None = None
    practice_bank_id: str | None = None
    is_published: bool
    is_preview: bool
    updated_at: str | None = None
    changed: bool
    audit_logged: bool


class BulkPublishResponse(BaseModel):
    lessons: list[AdminLessonPublishSummary]
    changed_count: int
    unchanged_count: int


class SellCheckIssue(BaseModel):
    code: str
    lesson_id: str | None = None
    lesson_code: str | None = None
    message: str


class SellCheckResponse(BaseModel):
    can_sell: bool
    blockers: list[SellCheckIssue]
    warnings: list[SellCheckIssue]


class LessonImportProblem(BaseModel):
    path: str
    line: int | None = None
    message: str


class PublishedLessonUpdate(BaseModel):
    id: str
    lesson_code: str
    title: str


class CourseLessonImportResponse(BaseModel):
    committed: bool
    insert_count: int
    update_count: int
    unchanged_count: int
    warnings: list[str]
    problems: list[LessonImportProblem]
    published_updates: list[PublishedLessonUpdate]
    plan_hash: str | None = None
    audit_logged: bool = False


def _admin_unavailable() -> HTTPException:
    return HTTPException(503, {
        "code": "admin_unavailable",
        "message": "Chưa tải được dữ liệu. Vui lòng thử lại.",
    })


def _preview_requires_published() -> HTTPException:
    return HTTPException(409, {
        "code": "preview_requires_published",
        "message": "Chỉ bài đã xuất bản mới được bật xem thử.",
    })


def _paged(build) -> list[dict]:
    out: list[dict] = []
    start = 0
    while True:
        page = build().range(start, start + _PAGE - 1).execute().data or []
        out.extend(page)
        if len(page) < _PAGE:
            return out
        start += _PAGE


def _read_admin_quiz_banks(bank_ids: list[str]) -> dict[str, dict]:
    """Admin-only quiz_banks lookup selecting ``title`` as well as ``code``.

    Deliberately separate from ``services.course_outline.fetch_quiz_banks`` so
    learner-facing queries keep their narrower projection untouched.
    """
    wanted = sorted({str(b) for b in bank_ids if b})
    if not wanted:
        return {}
    out: dict[str, dict] = {}
    for offset in range(0, len(wanted), _BANK_CHUNK):
        chunk = wanted[offset:offset + _BANK_CHUNK]
        rows = (
            supabase_admin.table("quiz_banks")
            .select("id, code, title, skill_area, is_published")
            .in_("id", chunk)
            .execute().data
        ) or []
        for row in rows:
            out[str(row["id"])] = row
    return out


def _video_block(row: dict) -> AdminLessonVideo | None:
    if not row.get("video_source"):
        return None
    available = outline.video_available(row)
    return AdminLessonVideo(
        source=row["video_source"],
        ref=row.get("video_ref") if available else None,
        seconds=row.get("video_seconds"),
        available=available,
    )


def _practice_block(bank_id: Any, banks_by_id: dict[str, dict]) -> AdminLessonPractice | None:
    if not bank_id:
        return None
    bid = str(bank_id)
    bank = banks_by_id.get(bid)
    if bank is None:
        return AdminLessonPractice(bank_id=bid, code=None, title=None, openable=False)
    return AdminLessonPractice(
        bank_id=str(bank["id"]),
        code=bank.get("code"),
        title=bank.get("title"),
        openable=outline.is_openable_practice_bank(bank),
    )


def _list_lessons(course_id: str) -> list[dict]:
    try:
        course = (supabase_admin.table("courses").select("id").eq("id", course_id).limit(1).execute().data) or []
        if not course:
            raise HTTPException(404, "Không tìm thấy khoá")
        return (supabase_admin.table("course_lessons").select(LIST_COLUMNS)
                .eq("course_id", course_id).order("lesson_no").execute().data) or []
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] list failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải chương trình. Vui lòng thử lại.") from None


def _get_lesson_detail(lesson_id: str) -> AdminLessonDetailResponse:
    try:
        rows = (
            supabase_admin.table("course_lessons")
            .select(DETAIL_COLUMNS)
            .eq("id", lesson_id)
            .limit(1)
            .execute().data
        ) or []
        if not rows:
            raise HTTPException(404, "Không tìm thấy bài học")
        row = rows[0]
        bank_id = row.get("practice_bank_id")
        banks_by_id = _read_admin_quiz_banks([str(bank_id)]) if bank_id else {}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] detail failed: %s", exc.__class__.__name__, exc_info=True)
        raise _admin_unavailable() from None

    updated_at = row.get("updated_at")
    return AdminLessonDetailResponse(
        id=str(row["id"]),
        course_id=str(row["course_id"]),
        stage_no=int(row["stage_no"]),
        stage_title=str(row["stage_title"]),
        lesson_no=int(row["lesson_no"]),
        lesson_code=str(row["lesson_code"]),
        title=str(row["title"]),
        summary=row.get("summary"),
        body_md=row.get("body_md"),
        video=_video_block(row),
        practice=_practice_block(row.get("practice_bank_id"), banks_by_id),
        is_published=bool(row.get("is_published")),
        is_preview=bool(row.get("is_preview")),
        updated_at=str(updated_at) if updated_at is not None else None,
    )


def _build_sell_check(course_id: str) -> SellCheckResponse:
    try:
        course = (supabase_admin.table("courses").select("id").eq("id", course_id).limit(1).execute().data) or []
        if not course:
            raise HTTPException(404, "Không tìm thấy khoá")
        lessons = _paged(
            lambda: supabase_admin.table("course_lessons")
            .select(SELL_CHECK_COLUMNS)
            .eq("course_id", course_id)
            .order("lesson_no")
            .order("id")
        )
        bank_ids = [str(r["practice_bank_id"]) for r in lessons if r.get("practice_bank_id")]
        banks_by_id = _read_admin_quiz_banks(bank_ids) if bank_ids else {}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] sell-check failed: %s", exc.__class__.__name__, exc_info=True)
        raise _admin_unavailable() from None

    blockers: list[SellCheckIssue] = []
    warnings: list[SellCheckIssue] = []
    published = [r for r in lessons if r.get("is_published")]
    drafts = [r for r in lessons if not r.get("is_published")]

    if not published:
        blockers.append(SellCheckIssue(
            code="no_published_lessons",
            message="Khoá chưa có bài nào được xuất bản.",
        ))

    for row in published:
        lid = str(row["id"])
        lcode = str(row.get("lesson_code") or "")
        has_body = bool(str(row.get("body_md") or "").strip())
        has_playable_video = outline.video_available(row) and bool(str(row.get("video_ref") or "").strip())
        bank_id = row.get("practice_bank_id")
        bank = banks_by_id.get(str(bank_id)) if bank_id else None
        has_openable_practice = bool(bank_id) and outline.is_openable_practice_bank(bank)

        if not has_body and not has_playable_video and not has_openable_practice:
            warnings.append(SellCheckIssue(
                code="empty_content",
                lesson_id=lid,
                lesson_code=lcode,
                message=f"Bài {lcode} thiếu cả nội dung chữ, video phát được và bộ câu luyện mở được.",
            ))

        if row.get("video_source") == "private_host":
            warnings.append(SellCheckIssue(
                code="private_host_video",
                lesson_id=lid,
                lesson_code=lcode,
                message=f"Bài {lcode} dùng video private_host chưa phát được cho học viên.",
            ))

        if bank_id and not has_openable_practice:
            bank_label = (bank or {}).get("title") or (bank or {}).get("code") or str(bank_id)
            if bank is not None and bank.get("skill_area") == "course":
                reason = "thuộc loại 'course'"
            elif bank is not None and not bank.get("is_published"):
                reason = "chưa xuất bản"
            else:
                reason = "không tìm thấy hoặc chưa mở được"
            warnings.append(SellCheckIssue(
                code="practice_bank_not_openable",
                lesson_id=lid,
                lesson_code=lcode,
                message=f"Bài {lcode} gắn bộ câu {bank_label} {reason}.",
            ))

    stage_titles: dict[int, dict[str, dict]] = {}
    for row in lessons:
        sno = int(row["stage_no"])
        stitle = str(row.get("stage_title") or "").strip()
        stage_titles.setdefault(sno, {}).setdefault(stitle, row)
    for sno in sorted(stage_titles):
        variants = stage_titles[sno]
        if len(variants) > 1:
            sample = list(variants.values())[1]
            names = ", ".join(f'"{t}"' for t in variants)
            warnings.append(SellCheckIssue(
                code="stage_title_mismatch",
                lesson_id=str(sample["id"]),
                lesson_code=str(sample.get("lesson_code") or ""),
                message=f"Chương {sno} có nhiều tên khác nhau: {names}.",
            ))

    if published and not any(r.get("is_preview") for r in published):
        warnings.append(SellCheckIssue(
            code="no_preview_lesson",
            message="Khoá chưa có bài học thử nào.",
        ))

    if drafts:
        first = min(drafts, key=lambda r: (int(r["lesson_no"]), str(r["id"])))
        warnings.append(SellCheckIssue(
            code="has_draft_lessons",
            lesson_id=str(first["id"]),
            lesson_code=str(first.get("lesson_code") or ""),
            message=f"Còn {len(drafts)} bài chưa xuất bản (bản nháp).",
        ))

    return SellCheckResponse(
        can_sell=not blockers,
        blockers=blockers,
        warnings=warnings,
    )


_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

_SELECT_COURSE = text("SELECT id FROM public.courses WHERE id = CAST(:course_id AS uuid)")
_SELECT_COURSE_FOR_UPDATE = text(
    "SELECT id::text AS id, code FROM public.courses WHERE id = CAST(:course_id AS uuid) FOR UPDATE")
_SELECT_COURSE_LESSONS_FOR_UPDATE = text(
    f"SELECT to_jsonb(t) FROM (SELECT {IMPORT_COLUMNS} FROM public.course_lessons "
    "WHERE course_id = CAST(:course_id AS uuid) ORDER BY id FOR UPDATE) t")
_SELECT_ALL_QUIZ_BANKS = text(
    "SELECT to_jsonb(t) FROM (SELECT id, code, skill_area, is_published "
    "FROM public.quiz_banks ORDER BY id) t")
_INSERT_LESSON = text(
    "INSERT INTO public.course_lessons "
    "(course_id, stage_no, stage_title, lesson_no, lesson_code, title, summary, "
    "body_md, video_source, video_ref, video_seconds, practice_bank_id) "
    "VALUES (CAST(:course_id AS uuid), :stage_no, :stage_title, :lesson_no, :lesson_code, "
    ":title, :summary, :body_md, :video_source, :video_ref, :video_seconds, "
    "CAST(:practice_bank_id AS uuid))")
_UPDATE_LESSON_CONTENT = text(
    "UPDATE public.course_lessons SET "
    "stage_no = :stage_no, stage_title = :stage_title, lesson_no = :lesson_no, "
    "title = :title, summary = :summary, body_md = :body_md, "
    "video_source = :video_source, video_ref = :video_ref, video_seconds = :video_seconds, "
    "practice_bank_id = CAST(:practice_bank_id AS uuid) "
    "WHERE id = CAST(:id AS uuid) AND course_id = CAST(:course_id AS uuid)")
_INSERT_IMPORT_AUDIT = text(
    "INSERT INTO public.governance_audit (action, admin_id, detail) "
    "VALUES ('course_lessons_import', CAST(:admin_id AS uuid), :detail)")
_SELECT_FOR_UPDATE = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = CAST(:id AS uuid) FOR UPDATE) t")
_SELECT_ROW = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = CAST(:id AS uuid)) t")
_SELECT_MANY_FOR_UPDATE = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = ANY(CAST(:ids AS uuid[])) ORDER BY id FOR UPDATE) t")
_SELECT_MANY_ROWS = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = ANY(CAST(:ids AS uuid[])) ORDER BY id) t")
_UPDATE_FLAGS = text(
    "UPDATE public.course_lessons SET is_published = :is_published, is_preview = :is_preview "
    "WHERE id = CAST(:id AS uuid)")
_UPDATE_MANY_FLAGS = text(
    "UPDATE public.course_lessons SET is_published = :is_published, is_preview = false "
    "WHERE course_id = CAST(:course_id AS uuid) AND id = ANY(CAST(:ids AS uuid[]))")
_INSERT_AUDIT = text(
    "INSERT INTO public.governance_audit (action, admin_id, detail) "
    "VALUES ('course_lesson_flags', CAST(:admin_id AS uuid), :detail)")
_INSERT_MANY_AUDIT = text(
    "INSERT INTO public.governance_audit (action, admin_id, detail) "
    "SELECT 'course_lesson_flags', CAST(:admin_id AS uuid), d "
    "FROM jsonb_array_elements_text(CAST(:details_json AS jsonb)) AS d")


def plan_flags(old: dict, updates: dict) -> dict:
    """The flags a PATCH would leave (FR-048); 409 when the request is impossible."""
    new = {**old, **updates}
    if updates.get("is_published") is False and updates.get("is_preview") is True:
        raise _preview_requires_published()  # the body contradicts itself
    if updates.get("is_published") is False:
        new["is_preview"] = False
    if new["is_preview"] and not new["is_published"]:
        raise _preview_requires_published()
    return new


def _json_row(value: Any) -> dict:
    return json.loads(value) if isinstance(value, str) else dict(value)


async def _patch_flags(admin: dict, lesson_id: str, updates: dict) -> dict[str, Any]:
    from routers import admin as admin_pkg

    if not _UUID_RE.match(lesson_id):
        raise HTTPException(404, "Không tìm thấy bài học")
    engine = admin_pkg._require_db_engine()
    try:
        async with engine.begin() as conn:
            found = (await conn.execute(_SELECT_FOR_UPDATE, {"id": lesson_id})).scalar_one_or_none()
            if found is None:
                raise HTTPException(404, "Không tìm thấy bài học")
            current = _json_row(found)
            old = {"is_published": current["is_published"], "is_preview": current["is_preview"]}
            new = plan_flags(old, updates)
            if new == old:
                return {**current, "audit_logged": False, "changed": False}
            await conn.execute(_UPDATE_FLAGS, {"id": lesson_id, **new})
            await conn.execute(_INSERT_AUDIT, {
                "admin_id": _actor_id(admin),
                "detail": json.dumps({"lesson_id": lesson_id, "old": old, "new": new},
                                     ensure_ascii=False, sort_keys=True),
            })
            row = _json_row((await conn.execute(_SELECT_ROW, {"id": lesson_id})).scalar_one())
        # Leaving the block commits the update and the audit row together.
        return {**row, "audit_logged": True, "changed": True}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        if "course_lessons_preview_published" in str(exc):
            raise _preview_requires_published() from None
        logger.error("[admin_course_lessons] patch failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài học. Vui lòng thử lại.") from None


async def _bulk_publish_flags(
    admin: dict,
    course_id: str,
    body: BulkPublishRequest,
) -> BulkPublishResponse:
    from routers import admin as admin_pkg

    if not _UUID_RE.match(course_id):
        raise HTTPException(404, "Không tìm thấy khoá")

    seen: set[str] = set()
    duplicates: list[str] = []
    items_by_id: dict[str, BulkPublishItem] = {}
    malformed: list[str] = []
    for item in body.items:
        norm = item.lesson_id.strip().lower()
        if norm in seen:
            if norm not in duplicates:
                duplicates.append(norm)
            continue
        seen.add(norm)
        if not _UUID_RE.match(norm):
            malformed.append(item.lesson_id)
        else:
            items_by_id[norm] = item

    if duplicates:
        raise HTTPException(422, {
            "code": "duplicate_lesson_ids",
            "message": "Danh sách có mã bài bị trùng.",
            "lesson_ids": duplicates,
        })

    engine = admin_pkg._require_db_engine()
    course_norm = course_id.lower()
    ordered_ids = sorted(items_by_id)
    actor_id = _actor_id(admin)

    try:
        async with engine.begin() as conn:
            exists = (await conn.execute(_SELECT_COURSE, {"course_id": course_id})).scalar_one_or_none()
            if exists is None:
                raise HTTPException(404, "Không tìm thấy khoá")

            ordered_uuids = [uuid.UUID(lid) for lid in ordered_ids]
            locked_raw = (
                await conn.execute(_SELECT_MANY_FOR_UPDATE, {"ids": ordered_uuids})
            ).scalars().all()
            fetched_by_id: dict[str, dict] = {}
            for raw in locked_raw:
                current = _json_row(raw)
                fetched_by_id[str(current["id"]).lower()] = current

            not_in_course = list(malformed)
            locked: dict[str, dict] = {}
            for lid in ordered_ids:
                current = fetched_by_id.get(lid)
                if current is None or str(current.get("course_id") or "").lower() != course_norm:
                    not_in_course.append(lid)
                    continue
                locked[lid] = current

            if not_in_course:
                raise HTTPException(409, {
                    "code": "lesson_not_in_course",
                    "message": "Có bài không thuộc khoá học này hoặc không còn tồn tại.",
                    "lesson_ids": sorted(not_in_course),
                })

            changed_elsewhere = [
                lid for lid in ordered_ids
                if (bool(locked[lid]["is_published"]) != items_by_id[lid].expected_is_published
                    or bool(locked[lid]["is_preview"]) != items_by_id[lid].expected_is_preview)
            ]
            if changed_elsewhere:
                raise HTTPException(409, {
                    "code": "lesson_changed",
                    "message": "Trạng thái một số bài đã thay đổi ở nơi khác. Hãy tải lại rồi thử lại.",
                    "lesson_ids": changed_elsewhere,
                })

            changed_ids: list[str] = []
            audit_details: list[str] = []
            for lid in ordered_ids:
                current = locked[lid]
                old = {"is_published": bool(current["is_published"]), "is_preview": bool(current["is_preview"])}
                new = plan_flags(old, {"is_published": body.is_published})
                if new != old:
                    # Publishing a draft always leaves is_preview=false (CHECK invariant),
                    # and unpublishing always clears is_preview=false (plan_flags).
                    assert new["is_preview"] is False
                    changed_ids.append(lid)
                    audit_details.append(json.dumps(
                        {"lesson_id": lid, "old": old, "new": new},
                        ensure_ascii=False,
                        sort_keys=True,
                    ))

            updated_by_id: dict[str, dict] = {}
            if changed_ids:
                changed_uuids = [uuid.UUID(lid) for lid in changed_ids]
                await conn.execute(_UPDATE_MANY_FLAGS, {
                    "course_id": course_id,
                    "is_published": body.is_published,
                    "ids": changed_uuids,
                })
                await conn.execute(_INSERT_MANY_AUDIT, {
                    "admin_id": actor_id,
                    "details_json": json.dumps(audit_details, ensure_ascii=False),
                })
                reread_raw = (
                    await conn.execute(_SELECT_MANY_ROWS, {"ids": changed_uuids})
                ).scalars().all()
                for raw in reread_raw:
                    row = _json_row(raw)
                    updated_by_id[str(row["id"]).lower()] = row

            changed_set = set(changed_ids)
            out_rows: list[AdminLessonPublishSummary] = []
            for lid in ordered_ids:
                did_change = lid in changed_set
                row = updated_by_id[lid] if did_change else locked[lid]
                updated_at = row.get("updated_at")
                out_rows.append(AdminLessonPublishSummary(
                    id=str(row["id"]),
                    course_id=str(row["course_id"]),
                    stage_no=int(row["stage_no"]),
                    stage_title=str(row["stage_title"]),
                    lesson_no=int(row["lesson_no"]),
                    lesson_code=str(row["lesson_code"]),
                    title=str(row["title"]),
                    summary=row.get("summary"),
                    video_source=row.get("video_source"),
                    video_seconds=row.get("video_seconds"),
                    practice_bank_id=str(row["practice_bank_id"]) if row.get("practice_bank_id") else None,
                    is_published=bool(row["is_published"]),
                    is_preview=bool(row["is_preview"]),
                    updated_at=str(updated_at) if updated_at is not None else None,
                    changed=did_change,
                    audit_logged=did_change,
                ))
            changed_count = len(changed_ids)
            unchanged_count = len(ordered_ids) - changed_count
        out_rows.sort(key=lambda r: (r.lesson_no, r.id))
        return BulkPublishResponse(
            lessons=out_rows,
            changed_count=changed_count,
            unchanged_count=unchanged_count,
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        if "course_lessons_preview_published" in str(exc):
            raise _preview_requires_published() from None
        logger.error("[admin_course_lessons] bulk publish failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài học. Vui lòng thử lại.") from None


def _import_response_from_plan(
    *,
    plan: zip_import.ZipImportPlan,
    existing_lessons: list[dict],
    committed: bool,
    plan_hash: str | None,
    audit_logged: bool,
) -> CourseLessonImportResponse:
    by_code = {str(r["lesson_code"]): r for r in existing_lessons}
    insert_count = sum(1 for item in plan.items if item.action == "insert")
    update_count = sum(1 for item in plan.items if item.action == "update")
    unchanged_count = sum(1 for item in plan.items if item.action == "unchanged")
    published_updates = [
        PublishedLessonUpdate(
            id=str(existing["id"]),
            lesson_code=item.lesson.lesson_code,
            title=item.lesson.title,
        )
        for item in plan.items
        if item.action == "update"
        for existing in [by_code.get(item.lesson.lesson_code)]
        if existing and existing.get("is_published")
    ]
    return CourseLessonImportResponse(
        committed=committed,
        insert_count=insert_count,
        update_count=update_count,
        unchanged_count=unchanged_count,
        warnings=list(plan.warnings),
        problems=[
            LessonImportProblem(path=p.path, line=p.line, message=p.message)
            for p in plan.problems
        ],
        published_updates=published_updates,
        plan_hash=plan_hash,
        audit_logged=audit_logged,
    )


def _dry_run_import(course_id: str, zip_bytes: bytes) -> CourseLessonImportResponse:
    try:
        courses = (
            supabase_admin.table("courses")
            .select("id, code")
            .eq("id", course_id)
            .limit(1)
            .execute().data
        ) or []
        if not courses:
            raise HTTPException(404, "Không tìm thấy khoá")
        course_code = str(courses[0].get("code") or "")
        existing_lessons = _paged(
            lambda: supabase_admin.table("course_lessons")
            .select(IMPORT_COLUMNS)
            .eq("course_id", course_id)
            .order("id")
        )
        banks = _paged(
            lambda: supabase_admin.table("quiz_banks")
            .select("id, code, skill_area, is_published")
            .order("id")
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] import dry-run read failed: %s", exc.__class__.__name__, exc_info=True)
        raise _admin_unavailable() from None

    plan = zip_import.plan_from_zip(
        zip_bytes=zip_bytes,
        course_code=course_code,
        existing_lessons=existing_lessons,
        banks=banks,
    )
    plan_hash = (
        None
        if plan.problems
        else zip_import.compute_plan_hash(
            zip_bytes=zip_bytes,
            course_id=course_id,
            existing_lessons=existing_lessons,
            banks=banks,
        )
    )
    return _import_response_from_plan(
        plan=plan,
        existing_lessons=existing_lessons,
        committed=False,
        plan_hash=plan_hash,
        audit_logged=False,
    )


async def _commit_import(
    admin: dict,
    course_id: str,
    zip_bytes: bytes,
    expected_plan_hash: str,
) -> CourseLessonImportResponse:
    from routers import admin as admin_pkg

    engine = admin_pkg._require_db_engine()
    actor_id = _actor_id(admin)
    try:
        async with engine.begin() as conn:
            course_row = (
                await conn.execute(_SELECT_COURSE_FOR_UPDATE, {"course_id": course_id})
            ).mappings().first()
            if course_row is None:
                raise HTTPException(404, "Không tìm thấy khoá")
            course_code = str(course_row["code"] or "")
            existing_raw = (
                await conn.execute(_SELECT_COURSE_LESSONS_FOR_UPDATE, {"course_id": course_id})
            ).scalars().all()
            existing_lessons = [_json_row(r) for r in existing_raw]
            banks_raw = (await conn.execute(_SELECT_ALL_QUIZ_BANKS)).scalars().all()
            banks = [_json_row(r) for r in banks_raw]

            # Check plan_hash BEFORE extracting/parsing so concurrent drift returns 409
            # (never a misleading 422 from a new lesson_no collision) and avoids holding
            # FOR UPDATE locks while parsing a stale request.
            fresh_hash = zip_import.compute_plan_hash(
                zip_bytes=zip_bytes,
                course_id=course_id,
                existing_lessons=existing_lessons,
                banks=banks,
            )
            if not hmac.compare_digest(fresh_hash.encode(), expected_plan_hash.encode()):
                raise HTTPException(409, {
                    "code": "plan_changed",
                    "message": "Bài học vừa đổi ở nơi khác. Kiểm lại trước khi ghi.",
                })

            plan = await asyncio.to_thread(
                zip_import.plan_from_zip,
                zip_bytes=zip_bytes,
                course_code=course_code,
                existing_lessons=existing_lessons,
                banks=banks,
            )
            if plan.problems:
                raise HTTPException(422, {
                    "code": "import_invalid",
                    "message": "Tệp nạp có lỗi định dạng. Chưa ghi bài nào.",
                    "problems": [
                        {"path": p.path, "line": p.line, "message": p.message}
                        for p in plan.problems
                    ],
                })

            by_code = {str(r["lesson_code"]): r for r in existing_lessons}
            inserted_codes: list[str] = []
            updated_codes: list[str] = []
            unchanged_count = 0
            for item in plan.items:
                row_params = {
                    field: item.row.get(field)
                    for field in lesson_import.WRITE_FIELDS
                }
                row_params["course_id"] = course_id
                if item.action == "insert":
                    await conn.execute(_INSERT_LESSON, row_params)
                    inserted_codes.append(item.lesson.lesson_code)
                elif item.action == "update":
                    existing = by_code[item.lesson.lesson_code]
                    row_params["id"] = str(existing["id"])
                    await conn.execute(_UPDATE_LESSON_CONTENT, row_params)
                    updated_codes.append(item.lesson.lesson_code)
                else:
                    unchanged_count += 1

            audit_logged = False
            if inserted_codes or updated_codes:
                detail = {
                    "course_id": course_id.lower(),
                    "inserted_codes": inserted_codes,
                    "updated_codes": updated_codes,
                    "counts": {
                        "insert": len(inserted_codes),
                        "update": len(updated_codes),
                        "unchanged": unchanged_count,
                    },
                }
                await conn.execute(_INSERT_IMPORT_AUDIT, {
                    "admin_id": actor_id,
                    "detail": json.dumps(detail, ensure_ascii=False, sort_keys=True),
                })
                audit_logged = True

        return _import_response_from_plan(
            plan=plan,
            existing_lessons=existing_lessons,
            committed=True,
            plan_hash=fresh_hash,
            audit_logged=audit_logged,
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        err_text = str(exc)
        if any(tok in err_text for tok in ("course_lessons_no_key", "course_lessons_code_key", "23505", "UniqueViolation")):
            raise HTTPException(409, {
                "code": "lesson_conflict",
                "message": "Trùng số bài hoặc mã bài do có thao tác nạp khác chạy cùng lúc. Kiểm lại trước khi ghi.",
            }) from None
        # No exc_info: SQLAlchemy puts the bound values, so the lesson text, in the message.
        logger.error("[admin_course_lessons] import commit failed: %s (%s)",
                     exc.__class__.__name__, getattr(exc, "orig", None).__class__.__name__)
        raise HTTPException(500, "Lỗi khi nạp bài học. Vui lòng thử lại.") from None


@router.get("/courses/{course_id}/lessons")
async def list_course_lessons(course_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    await require_admin(authorization)
    if not _UUID_RE.match(course_id):
        raise HTTPException(404, "Không tìm thấy khoá")
    return {"lessons": await asyncio.to_thread(_list_lessons, course_id)}


@router.get("/courses/{course_id}/sell-check", response_model=SellCheckResponse)
async def get_course_sell_check(
    course_id: str,
    authorization: str | None = Header(default=None),
) -> SellCheckResponse:
    await require_admin(authorization)
    if not _UUID_RE.match(course_id):
        raise HTTPException(404, "Không tìm thấy khoá")
    return await asyncio.to_thread(_build_sell_check, course_id)


@router.post("/courses/{course_id}/lessons/import", response_model=CourseLessonImportResponse)
async def import_course_lessons_zip(
    course_id: str,
    file: UploadFile = File(...),
    plan_hash: str | None = Form(default=None),
    authorization: str | None = Header(default=None),
) -> CourseLessonImportResponse:
    admin = await require_admin(authorization)
    if not _UUID_RE.match(course_id):
        raise HTTPException(404, "Không tìm thấy khoá")
    zip_bytes = await file.read(zip_import.MAX_ZIP_BYTES + 1)
    if len(zip_bytes) > zip_import.MAX_ZIP_BYTES:
        raise HTTPException(422, {
            "code": "archive_too_large",
            "message": "Tệp nén vượt quá 10 MB.",
        })
    normalized_hash = (plan_hash or "").strip()
    if not normalized_hash:
        return await asyncio.to_thread(_dry_run_import, course_id, zip_bytes)
    return await _commit_import(admin, course_id, zip_bytes, normalized_hash)


@router.post("/courses/{course_id}/lessons/publish", response_model=BulkPublishResponse)
async def bulk_publish_course_lessons(
    course_id: str,
    body: BulkPublishRequest,
    authorization: str | None = Header(default=None),
) -> BulkPublishResponse:
    admin = await require_admin(authorization)
    return await _bulk_publish_flags(admin, course_id, body)


@router.get("/course-lessons/{lesson_id}", response_model=AdminLessonDetailResponse)
async def get_course_lesson_detail(
    lesson_id: str,
    authorization: str | None = Header(default=None),
) -> AdminLessonDetailResponse:
    await require_admin(authorization)
    if not _UUID_RE.match(lesson_id):
        raise HTTPException(404, "Không tìm thấy bài học")
    return await asyncio.to_thread(_get_lesson_detail, lesson_id)


@router.patch("/course-lessons/{lesson_id}")
async def patch_course_lesson(
    lesson_id: str,
    body: LessonFlagsPatch,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    admin = await require_admin(authorization)
    updates = body.model_dump(exclude_unset=True)
    if not updates or any(v is None for v in updates.values()):
        raise HTTPException(400, "Cần ít nhất một trường is_published hoặc is_preview (true/false)")
    return await _patch_flags(admin, lesson_id, updates)
