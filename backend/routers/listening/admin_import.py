"""routers.listening.admin_import — admin test-bundle import (BACKENDSPLIT-0076 T004).

The "Cambridge IELTS test bundle" block of the former single-file
routers/listening.py (lines 2471–3830), cut and pasted unchanged: test CRUD,
audio upload and assembly, full-test and drill import. The package re-exports
every name; tests patch ``routers.listening``, never this module (see __init__.py).
"""

from __future__ import annotations

import asyncio
import hashlib
import uuid
from typing import Any, Literal, Optional
from fastapi import (
    APIRouter, File, Header, HTTPException, Query,
    UploadFile,
)
from pydantic import BaseModel, ConfigDict, Field
from services import listening_blackeye as blackeye
from services.exam_copy_visibility import apply_exam_copy_filter
from starlette.concurrency import run_in_threadpool
from config import settings
from services.errors import clip_user_value, describe_parse_error
from database import supabase_admin
from services.class_assignment_service import (
    active_exam_assignment_references,
    DeadlinePassedError,
    ItemNotFoundError,
    TaskMismatchError,
    validate_class_item_for_test,
)
from services import listening_fulltest_import
from services import listening_drill_import

from ._common import _upload_audio_to_bucket, admin_router, logger, require_admin


# ── Sprint 13.4 — Cambridge IELTS test bundle (listening_tests) ──────────────


_TEST_STATUS_VALUES = {"draft", "published", "archived"}
# Sprint 13.4.2 — markdown parser ships with a tighter 1 MB cap per file
# (markdown is text-only; Pilot 01 is ~30KB so 1MB is generous).
_CONVERT_MAX_DOCX_BYTES = 1 * 1024 * 1024
_CONVERT_ALLOWED_EXTENSIONS = (".md", ".markdown")


class ListeningTestPatchRequest(BaseModel):
    """PATCH /admin/listening/tests/{id} body — Sprint 13.4.

    Allow-list (all optional, partial-update friendly):
      test_id, title, version, band_target, accent_profile, themes.
    """
    model_config = ConfigDict(extra="forbid")

    test_id:        Optional[str]              = None
    title:          Optional[str]              = None
    version:        Optional[str]              = None
    band_target:    Optional[float]            = None
    accent_profile: Optional[list[str]]        = None
    themes:         Optional[dict[str, str]]   = None
    # Dành riêng cho kỳ thi thử — ẩn khỏi thư viện học viên (mig 170).
    exam_only:      Optional[bool]              = None
    # Canonical self-practice visibility (mig 258), independent of mock/class.
    is_public:      Optional[bool]              = None


class ListeningTestStatusPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: str


@admin_router.get("/tests")
async def admin_list_listening_tests(
    status: str = Query(default="all"),
    search: str = Query(default=""),
    test_type: str = Query(default="all"),
    include_exam_copies: bool = Query(default=True),
    exam_copies_only: bool = Query(default=False),
    limit: int  = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """Paginated list of test bundles for the admin browser.

    status defaults to 'all'. ``search`` is a substring match against
    ``test_id`` (case-insensitive ilike). Each row carries a synthetic
    ``audio_ready_count`` — how many of the 4 section rows already have
    audio_storage_path set (powers the "X/4 sections có audio" column).

    `test_type` accepts a concrete type, `exam` (= full|mini|drill, everything
    that existed before the generated `practice` bank) or `all`.

    It defaults to **all**, and the narrowing is the CALLER's job. It used to
    default to `exam`, to keep a few hundred imported practice items from
    filling the mock-exam picker's first page and pushing the Cambridge papers
    out of sight. But four clients share this endpoint and only that one wants
    the narrow view: the tests browser, the audit page and the import lookup
    all call it plain, so the default silently made the entire practice bank
    unfindable — an operator could not audit or publish an imported pack at
    all. A default that hides rows is the wrong shape for a management list;
    the picker asks for `exam` explicitly instead.
    """
    await require_admin(authorization)

    if not isinstance(include_exam_copies, bool):
        include_exam_copies = True
    if not isinstance(exam_copies_only, bool):
        exam_copies_only = False
    if exam_copies_only and not include_exam_copies:
        raise HTTPException(422, "exam_copies_only cannot be combined with include_exam_copies=false")
    if status not in _TEST_STATUS_VALUES | {"all", "active"}:
        raise HTTPException(
            422,
            f"status must be one of {sorted(_TEST_STATUS_VALUES | {'all', 'active'})}",
        )
    _ADMIN_TYPE_FILTERS = {"exam", "all", "full", "mini", "drill", "practice"}
    # Called directly (unit tests, internal reuse) an omitted Query() param
    # arrives as its FieldInfo sentinel, not the default string — comparing that
    # to "all" is false, so the filter would fall through to
    # `eq("test_type", <FieldInfo>)` and quietly return nothing.
    if not isinstance(test_type, str):
        test_type = "all"
    if test_type not in _ADMIN_TYPE_FILTERS:
        raise HTTPException(
            422, f"test_type must be one of {sorted(_ADMIN_TYPE_FILTERS)}")

    non_current_ids: set[str] = set()
    if not include_exam_copies and not exam_copies_only and status != "archived":
        from services.content_versions import fetch_non_current_entity_ids

        non_current_ids = await run_in_threadpool(
            fetch_non_current_entity_ids, supabase_admin, "listening_test"
        )
    from services.content_versions import fetch_page_excluding_non_current

    def _build_listening_page(start: int, end: int):
        q = (
            supabase_admin.table("listening_tests")
            .select("*", count="exact")
            .order("created_at", desc=True)
            .order("id", desc=True)
            .range(start, end)
        )
        if test_type == "exam":
            q = q.in_("test_type", ["full", "mini", "drill"])
        elif test_type != "all":
            q = q.eq("test_type", test_type)
        if status == "active":
            q = q.neq("status", "archived")
        elif status != "all":
            q = q.eq("status", status)
        if search.strip():
            q = q.ilike("test_id", f"%{search.strip()}%")
        q = apply_exam_copy_filter(
            q,
            include_exam_copies=include_exam_copies,
            exam_copies_only=exam_copies_only,
        )
        return blackeye.exclude_tests(supabase_admin, q, key="id")

    if len(non_current_ids) <= 100:
        res = (await run_in_threadpool(lambda: _build_listening_page(offset, offset + limit - 1)))
        if non_current_ids:
            res = res.not_.in_("id", sorted(non_current_ids))
        exec_res = res.execute()
        total = getattr(exec_res, "count", None)
        if not isinstance(total, int) or isinstance(total, bool) or total < 0:
            raise HTTPException(503, "Không xác định được tổng số đề Listening. Vui lòng tải lại.")
        items = exec_res.data or []
    else:
        items, total = await run_in_threadpool(
            fetch_page_excluding_non_current,
            _build_listening_page,
            non_current_ids,
            offset=offset,
            limit=limit,
            source_name="listening_tests",
        )

    # Annotate each test with audio-readiness counts. One round-trip per
    # response (admin lists are page-sized, so this is fine for now).
    test_ids = [t["id"] for t in items]
    audio_counts: dict[str, int] = {}
    section_counts: dict[str, int] = {}
    if test_ids:
        sections = (
            supabase_admin.table("listening_content")
            .select("test_id,audio_storage_path")
            .in_("test_id", test_ids)
            .execute()
        )
        for row in sections.data or []:
            tid = row.get("test_id")
            if not tid:
                continue
            section_counts[tid] = section_counts.get(tid, 0) + 1
            if row.get("audio_storage_path"):
                audio_counts[tid] = audio_counts.get(tid, 0) + 1

    for item in items:
        item["section_count"]      = section_counts.get(item["id"], 0)
        item["audio_ready_count"]  = audio_counts.get(item["id"], 0)

    return {
        "items":  items,
        "total":  total,
        "limit":  limit,
        "offset": offset,
    }


@admin_router.get("/tests/{test_id}")
async def admin_get_listening_test(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Single test detail — bundles the 4 section content_ids +
    per-section exercise counts so the admin tests-detail page (Sprint
    13.5) can render without N+1 lookups.
    """
    await require_admin(authorization)

    res = (
        supabase_admin.table("listening_tests")
        .select("*")
        .eq("id", test_id)
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Test bundle not found")
    test = res.data[0]

    sections_res = (
        supabase_admin.table("listening_content")
        .select("id,section_num,title,status,audio_storage_path,transcript")
        .eq("test_id", test_id)
        .order("section_num")
        .execute()
    )
    sections = sections_res.data or []
    content_ids = [s["id"] for s in sections]

    exercise_counts: dict[str, int] = {}
    if content_ids:
        ex_res = (
            supabase_admin.table("listening_exercises")
            .select("content_id")
            .in_("content_id", content_ids)
            .execute()
        )
        for row in ex_res.data or []:
            cid = row["content_id"]
            exercise_counts[cid] = exercise_counts.get(cid, 0) + 1

    for s in sections:
        s["exercise_count"] = exercise_counts.get(s["id"], 0)
        s["audio_ready"] = bool(s.get("audio_storage_path"))

    # Sprint 13.5.6 — surface plan-label exercises so the admin
    # tests-detail page can show a "Hình map" panel per exercise
    # without a second round-trip. We deliberately strip the answers
    # field at this admin surface as well — admins manage answer keys
    # through the import-fulltest re-import flow, not this endpoint.
    plan_label_exercises: list[dict] = []
    if content_ids:
        pl_res = (
            supabase_admin.table("listening_exercises")
            .select("id,content_id,payload")
            .in_("content_id", content_ids)
            .execute()
        )
        section_num_by_id = {s["id"]: s.get("section_num") for s in sections}
        for row in pl_res.data or []:
            payload = row.get("payload") or {}
            if payload.get("variant") != "mcq_letter_label":
                continue
            metadata = payload.get("metadata") or {}
            plan_label_exercises.append({
                "id":               row["id"],
                "content_id":       row["content_id"],
                "section_num":      section_num_by_id.get(row["content_id"]),
                "map_description":  metadata.get("map_description")
                                    or payload.get("map_description")
                                    or "",
                "letter_options":   metadata.get("letter_options")
                                    or payload.get("letter_options")
                                    or list("ABCDEFGH"),
                # Sprint 13.5.9 — surface the curated prompt (when the
                # parser found one) + the source used by the most recent
                # successful generation so the admin UI can show
                # "custom" vs "template" without a second round-trip.
                "map_image_custom_prompt": (
                    metadata.get("map_image_custom_prompt")
                    or payload.get("map_image_custom_prompt")
                    or None
                ),
                "map_image_prompt_source": payload.get("map_image_prompt_source"),
                "has_map_image":    bool(payload.get("map_image_storage_path")),
                "map_image_model":  payload.get("map_image_model"),
                "map_image_generated_at": payload.get("map_image_generated_at"),
                # Sprint 13.5.9.3 — provenance flag so the admin panel
                # can render a "Manual upload" vs "API: <model>" badge
                # without inferring from null fields.
                "map_image_source": payload.get("map_image_source")
                                    or ("api_generation" if payload.get("map_image_model") else None),
            })

    test["sections"] = sections
    test["content_ids"] = content_ids
    test["plan_label_exercises"] = plan_label_exercises
    return test


@admin_router.patch("/tests/{test_id}")
async def admin_patch_listening_test(
    test_id: str,
    body: ListeningTestPatchRequest,
    authorization: str | None = Header(default=None),
):
    """Update editable metadata fields on a listening_tests row.

    Metadata-only requests retain the existing field allow-list. Requests
    containing visibility fields use the serialized policy writer; mixed
    metadata/policy requests are rejected atomically by its policy allow-list.
    """
    actor = await require_admin(authorization)

    existing = (
        supabase_admin.table("listening_tests")
        .select("*")
        .eq("id", test_id)
        .limit(1)
        .execute()
    )
    if not existing.data:
        raise HTTPException(404, "Test bundle not found")
    current = existing.data[0]

    update: dict = {}

    if body.test_id is not None:
        new_id = body.test_id.strip()
        if not new_id:
            raise HTTPException(422, "test_id must not be empty")
        if new_id != current.get("test_id"):
            # UNIQUE — surface 422 before Supabase rejects with 23505.
            dup = (
                supabase_admin.table("listening_tests")
                .select("id")
                .eq("test_id", new_id)
                .limit(1)
                .execute()
            )
            if dup.data:
                raise HTTPException(422, f"Test ID '{clip_user_value(new_id)}' đã tồn tại.")
        update["test_id"] = new_id

    if body.title is not None:
        title = body.title.strip()
        if not title:
            raise HTTPException(422, "title must not be empty")
        update["title"] = title

    if body.exam_only is not None:
        update["exam_only"] = bool(body.exam_only)

    if body.is_public is not None:
        update["is_public"] = bool(body.is_public)

    if body.version is not None:
        update["version"] = body.version.strip() or "1.0"

    if body.band_target is not None:
        if not (1.0 <= body.band_target <= 9.0):
            raise HTTPException(422, "band_target must be in [1.0, 9.0]")
        update["band_target"] = body.band_target

    if body.accent_profile is not None:
        update["accent_profile"] = [
            str(a).strip() for a in body.accent_profile if str(a).strip()
        ]

    if body.themes is not None:
        update["themes"] = {
            str(k): str(v) for k, v in body.themes.items()
        }

    if not update:
        return current

    if "exam_only" in update or "is_public" in update:
        from services.mock_paper_policy import mutate, unavailable
        if not isinstance(current.get("policy_revision"), int):
            raise unavailable("policy_update", "listening", test_id)
        return mutate(supabase_admin, "listening", test_id, update, actor["id"],
                      expected_revision=current["policy_revision"])

    res = (
        supabase_admin.table("listening_tests")
        .update(update)
        .eq("id", test_id)
        .execute()
    )
    rows = res.data or []
    return rows[0] if rows else {**current, **update}


@admin_router.patch("/tests/{test_id}/status")
async def admin_patch_listening_test_status(
    test_id: str,
    body: ListeningTestStatusPatchRequest,
    authorization: str | None = Header(default=None),
):
    """Transition a listening_tests row between draft / published /
    archived.

    Sprint 13.4.3 — transitions to 'published' enforce the audio gate
    via ``listening_audio.can_publish``: at least one of
    ``full_audio_storage_path`` (mode=full_premixed) or
    ``assembled_audio_storage_path`` (mode=parts_auto_assembled) must
    be populated. Mode 'parts_only' is always blocked from publish.
    """
    from services import listening_audio                                  # local import

    await require_admin(authorization)

    new_status = body.status.strip().lower()
    if new_status not in _TEST_STATUS_VALUES:
        raise HTTPException(
            422, f"status must be one of {sorted(_TEST_STATUS_VALUES)}",
        )

    existing = (
        supabase_admin.table("listening_tests")
        .select("*")
        .eq("id", test_id)
        .limit(1)
        .execute()
    )
    if not existing.data:
        raise HTTPException(404, "Test bundle not found")
    current = existing.data[0]

    if new_status != "published" and (current.get("status") or "") == "published":
        active_gives = active_exam_assignment_references(
            supabase_admin, "listening", test_id,
        )
        if active_gives:
            names = ", ".join(
                str(row.get("title") or row["id"]) for row in active_gives[:3]
            )
            raise HTTPException(
                409,
                f"Đề đang được giao trong bài còn nhận nộp: {names}. Hãy đóng bài giao trước.",
            )

    # Sprint 13.4.3 publish gate.
    if new_status == "published":
        allowed, reason = listening_audio.can_publish(current)
        if not allowed:
            raise HTTPException(422, reason or "Không thể publish — kiểm tra audio.")

    res = (
        supabase_admin.table("listening_tests")
        .update({"status": new_status})
        .eq("id", test_id)
        .execute()
    )
    rows = res.data or []
    if rows:
        return rows[0]
    return {"id": test_id, "status": new_status}


@admin_router.delete("/tests/{test_id}")
async def admin_delete_listening_test(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Soft-delete a Cambridge test bundle.

    Sprint 13.4 lock: cascade — flips the test + all its section rows to
    status='archived'. ON DELETE CASCADE in migration 066 is a safety net
    for ops-level hard deletes; the endpoint itself never hard-deletes.
    """
    await require_admin(authorization)

    existing = (
        supabase_admin.table("listening_tests")
        .select("id")
        .eq("id", test_id)
        .limit(1)
        .execute()
    )
    if not existing.data:
        raise HTTPException(404, "Test bundle not found")

    active_gives = active_exam_assignment_references(
        supabase_admin, "listening", test_id,
    )
    if active_gives:
        names = ", ".join(str(row.get("title") or row["id"]) for row in active_gives[:3])
        raise HTTPException(
            409,
            f"Đề đang được giao trong bài còn nhận nộp: {names}. Hãy đóng bài giao trước.",
        )

    # Archive the parent.
    (
        supabase_admin.table("listening_tests")
        .update({"status": "archived"})
        .eq("id", test_id)
        .execute()
    )
    # Cascade archive the section rows so they drop out of admin views.
    (
        supabase_admin.table("listening_content")
        .update({"status": "archived"})
        .eq("test_id", test_id)
        .execute()
    )
    return {"id": test_id, "status": "archived"}


@admin_router.delete("/tests/{test_id}/hard")
async def admin_hard_delete_listening_test(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Sprint 13.5.4 — permanently delete a Cambridge test bundle.

    Cascades through FK ON DELETE CASCADE chains:
      * listening_tests (the row itself)
      * listening_content (FK test_id → tests.id ON DELETE CASCADE)
      * listening_exercises (FK content_id → content.id ON DELETE CASCADE)
      * listening_test_attempts (FK test_id → tests.id ON DELETE CASCADE)

    Also performs best-effort cleanup of storage objects so audio files
    don't orphan in the bucket:
      * tests.full_audio_storage_path
      * tests.assembled_audio_storage_path
      * each section's content.audio_storage_path

    Storage failures are logged but never block the DB delete — orphans
    are a low-impact issue compared to leaving the row.

    Distinct from the soft-delete (PATCH status='archived') endpoint
    which preserves attempt history for analytics/compliance. Use the
    hard delete only when historical retention is no longer needed.
    """
    await require_admin(authorization)

    test_row = (
        supabase_admin.table("listening_tests")
        .select("id,test_id,full_audio_storage_path,assembled_audio_storage_path")
        .eq("id", test_id)
        .limit(1)
        .execute()
    )
    if not test_row.data:
        raise HTTPException(404, "Test bundle not found")
    test = test_row.data[0]

    active_gives = active_exam_assignment_references(
        supabase_admin, "listening", test_id,
    )
    if active_gives:
        names = ", ".join(str(row.get("title") or row["id"]) for row in active_gives[:3])
        raise HTTPException(
            409,
            f"Đề đang được giao trong bài còn nhận nộp: {names}. Hãy đóng bài giao trước.",
        )

    content_rows = (
        supabase_admin.table("listening_content")
        .select("id,audio_storage_path")
        .eq("test_id", test_id)
        .execute()
    )
    content_paths = [
        c.get("audio_storage_path")
        for c in (content_rows.data or [])
        if c.get("audio_storage_path")
    ]

    storage_paths = [
        p for p in (
            test.get("full_audio_storage_path"),
            test.get("assembled_audio_storage_path"),
            *content_paths,
        ) if p
    ]
    storage_removed = 0
    storage_failed: list[str] = []
    for path in storage_paths:
        try:
            supabase_admin.storage.from_(
                settings.LISTENING_AUDIO_BUCKET,
            ).remove([path])
            storage_removed += 1
        except Exception as exc:                                          # pragma: no cover
            logger.warning(
                "[listening] hard-delete storage cleanup failed for %s: %s",
                path, exc,
            )
            storage_failed.append(path)

    # Count cascade targets BEFORE the delete so the response is
    # auditable (after the delete the rows are gone).
    exercise_count = 0
    if content_rows.data:
        ex_count_res = (
            supabase_admin.table("listening_exercises")
            .select("id", count="exact")
            .in_("content_id", [c["id"] for c in content_rows.data])
            .execute()
        )
        exercise_count = ex_count_res.count or len(ex_count_res.data or [])
    attempt_count_res = (
        supabase_admin.table("listening_test_attempts")
        .select("id", count="exact")
        .eq("test_id", test_id)
        .execute()
    )
    attempt_count = attempt_count_res.count or len(attempt_count_res.data or [])

    (
        supabase_admin.table("listening_tests")
        .delete()
        .eq("id", test_id)
        .execute()
    )

    return {
        "deleted":          True,
        "id":               test_id,
        "test_id":          test.get("test_id"),
        "cascade_count": {
            "content":      len(content_rows.data or []),
            "exercises":    exercise_count,
            "attempts":     attempt_count,
            "storage_files_removed": storage_removed,
            "storage_files_failed":  storage_failed,
        },
    }


# ── Sprint 13.4 — Convert DOCX → test bundle ─────────────────────────────────


def _read_markdown_upload(upload: UploadFile, label: str) -> bytes:
    """Sprint 13.4.2 — accept .md/.markdown text bundles (was .docx in 13.4)."""
    name = (upload.filename or "").lower()
    if not name.endswith(_CONVERT_ALLOWED_EXTENSIONS):
        raise HTTPException(
            422,
            f"{label} phải là file .md hoặc .markdown (nhận: {clip_user_value(upload.filename)!r})",
        )
    data = upload.file.read()
    if len(data) == 0:
        raise HTTPException(422, f"{label} rỗng — không đọc được nội dung.")
    if len(data) > _CONVERT_MAX_DOCX_BYTES:
        raise HTTPException(
            422,
            f"{label} vượt 1 MB ({len(data) // 1024} KB).",
        )
    return data


# listening-fulltest-md-import (Phase A) — JSON sidecar (timings.json) reader.
_FULLTEST_MAX_TEXT_BYTES = 2 * 1024 * 1024   # Solution.md can run ~200KB+; allow headroom


def _read_json_upload(upload: UploadFile, label: str) -> dict:
    import json as _json
    name = (upload.filename or "").lower()
    if not name.endswith(".json"):
        raise HTTPException(422, f"{label} phải là file .json (nhận: {clip_user_value(upload.filename)!r})")
    data = upload.file.read()
    if not data:
        raise HTTPException(422, f"{label} rỗng — không đọc được nội dung.")
    if len(data) > _FULLTEST_MAX_TEXT_BYTES:
        raise HTTPException(422, f"{label} quá lớn ({len(data) // 1024} KB).")
    try:
        return _json.loads(data.decode("utf-8"))
    except Exception as exc:
        raise HTTPException(422, f"{label} không phải JSON hợp lệ: {describe_parse_error(exc)}") from exc


def _read_text_upload(upload: UploadFile, label: str, *, exts: tuple) -> bytes:
    """Like _read_markdown_upload but with a higher size cap (Solution.md is
    large) + caller-chosen extensions."""
    name = (upload.filename or "").lower()
    if not name.endswith(exts):
        raise HTTPException(422, f"{label} phải là file {' / '.join(exts)} (nhận: {clip_user_value(upload.filename)!r})")
    data = upload.file.read()
    if not data:
        raise HTTPException(422, f"{label} rỗng — không đọc được nội dung.")
    if len(data) > _FULLTEST_MAX_TEXT_BYTES:
        raise HTTPException(422, f"{label} quá lớn ({len(data) // 1024} KB).")
    return data


def _fulltest_dup_sections(result) -> list[tuple[int | None, str]]:
    """Match listening_fulltest_import.py:733-740 transcript construction (no placeholder)."""
    display = result.display_transcript or {}
    questions = list(getattr(result, "questions", None) or [])
    by_q = {q["q_num"]: q for q in questions if isinstance(q, dict) and q.get("q_num") is not None}
    section_nums = sorted(
        set(display.keys())
        | {q.get("section_num") for q in questions if isinstance(q, dict) and q.get("section_num") is not None}
    )
    sections: list[tuple[int | None, str]] = []
    for sec_num in section_nums:
        disp = display.get(sec_num)
        if disp:
            text = "\n\n".join(disp)
        else:
            script_bits = [
                (by_q[q].get("solution") or {}).get("script")
                for q in sorted(by_q)
                if by_q[q].get("section_num") == sec_num
            ]
            text = "\n\n".join(s for s in script_bits if s)
        sections.append((sec_num, text))
    return sections


def _append_listening_dup_warnings(
    preview: dict,
    *,
    test_id: str,
    raw_title: str,
    sections: list[tuple[int | None, str]],
) -> None:
    """Append read-only duplicate warnings without altering errors/ok (Mục 722)."""
    from services.content_duplicate_check import check_listening_duplicates

    _matches, dup_warnings = check_listening_duplicates(
        supabase_admin,
        test_id=test_id,
        raw_title=raw_title,
        sections=sections,
    )
    if dup_warnings:
        preview["warnings"] = list(preview.get("warnings") or []) + dup_warnings


def _load_active_listening_test_for_versioning(test_id_external: str) -> tuple[dict | None, list[dict], list[dict]]:
    res = (
        supabase_admin.table("listening_tests")
        .select("*")
        .eq("test_id", test_id_external)
        .neq("status", "archived")
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if not rows or not isinstance(rows[0], dict):
        return None, [], []
    test_row = dict(rows[0])
    tid = str(test_row["id"])
    sections = list(
        (
            supabase_admin.table("listening_content")
            .select("id,test_id,section_num,title,transcript,accent_tag,cefr_level,ielts_section,topic_tags,metadata")
            .eq("test_id", tid)
            .execute()
            .data
        ) or []
    )
    cids = [str(s["id"]) for s in sections if s.get("id")]
    exercises: list[dict] = []
    if cids:
        exercises = list(
            (
                supabase_admin.table("listening_exercises")
                .select("id,content_id,exercise_type,order_num,cefr_level,payload")
                .in_("content_id", cids)
                .execute()
                .data
            ) or []
        )
    return test_row, sections, exercises


def _resolve_listening_test_row(test_id_or_uuid: str) -> dict:
    from services.content_versions import parse_uuid_or_none

    rows: list[dict] = []
    parsed_uuid = parse_uuid_or_none(test_id_or_uuid)
    if parsed_uuid is not None:
        res = (
            supabase_admin.table("listening_tests")
            .select("id,test_id,title,status,test_type,created_at,updated_at")
            .eq("id", parsed_uuid)
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None) or []
    if not rows:
        res = (
            supabase_admin.table("listening_tests")
            .select("id,test_id,title,status,test_type,created_at,updated_at")
            .eq("test_id", test_id_or_uuid)
            .neq("status", "archived")
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy đề Listening.")
    return dict(rows[0])


def _fetch_listening_test_version_row(target_id: str) -> dict | None:
    res = (
        supabase_admin.table("listening_tests")
        .select("id,test_id,title,status,test_type,created_at,updated_at")
        .eq("id", target_id)
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    return dict(rows[0]) if rows and isinstance(rows[0], dict) else None


def _listening_dry_run_version_warnings(result, qp_text: str, test_id_external: str) -> tuple[bool, list[str]]:
    """Return (has_active, warnings) for Listening full-test dry-run (mục 727 PR V2)."""
    from services.content_versions import (
        check_paper_dependencies,
        classify_listening_import_diff,
        count_all_attempts,
        count_submitted_attempts,
        format_non_published_replace_error,
        format_replace_dry_run_warning,
        get_version_info,
        should_replace_instead_of_overwrite,
    )

    ex_row, ex_sections, ex_exercises = _load_active_listening_test_for_versioning(test_id_external)
    if ex_row is None:
        return False, []
    if ex_row.get("content_package_id"):
        return True, ["Đề Listening thuộc gói nội dung cố định nên không thể đổi mã tự động."]
    incoming_sections = listening_fulltest_import.build_section_persistence(result, qp_text)
    diff = classify_listening_import_diff(ex_sections, ex_exercises, incoming_sections)
    if diff["mode"] == "identical":
        return True, ["Nội dung chữ giống bản hiện tại — khi ghi sẽ tải đối chiếu audio; giống hệt thì giữ nguyên, khác audio thì thay phiên bản."]
    if diff["mode"] == "answer_key_only":
        return True, ["Chỉ thay đổi đáp án phần chữ — khi ghi sẽ đối chiếu audio; giống hệt thì sửa tại chỗ (Luật 2a), khác audio thì thay phiên bản."]
    if diff["mode"] == "in_place_edit":
        return True, ["Chỉ thay đổi lời giải/đáp án phần chữ — khi ghi sẽ đối chiếu audio; giống hệt thì sửa tại chỗ (Luật 2), khác audio thì thay phiên bản."]
    if diff["mode"] == "unsupported_in_place":
        fields_str = ", ".join(diff.get("unsupported_fields") or [])
        return True, [f"Chưa thể sửa tại chỗ ({fields_str}) — hãy chỉnh thông tin đề trên trang chi tiết Listening hoặc nhập bằng mã đề mới."]
    eid = str(ex_row["id"])
    submitted = count_submitted_attempts(supabase_admin, "listening_test", eid)
    total_att = count_all_attempts(supabase_admin, "listening_test", eid)
    try:
        deps = check_paper_dependencies(supabase_admin, "listening", eid)
    except HTTPException as exc:
        return True, [str(exc.detail)]
    if should_replace_instead_of_overwrite(ex_row, has_attempts=total_att > 0, has_deps=bool(deps)):
        ex_status = str(ex_row.get("status") or "").strip().lower()
        if ex_status != "published":
            return True, [format_non_published_replace_error(ex_status)]
        v_info = get_version_info(supabase_admin, "listening_test", eid)
        return True, [
            format_replace_dry_run_warning(v_info["version_no"], submitted),
            "Bản mới chưa có lời giải web.",
        ]
    return True, []


@admin_router.post("/import-fulltest")
async def admin_import_fulltest_dry_run(
    question_paper: UploadFile = File(...),
    solution:       UploadFile = File(...),
    timings:        UploadFile = File(...),
    authorization: str | None = Header(default=None),
):
    """listening-fulltest-md-import (Phase A) — dry-run parse of the
    full-test pack (Question_Paper.md + Solution.md + timings.json; the audio
    mp3 is uploaded at commit). Returns the merged 40-question preview +
    FAIL-LOUD validation (every missing answer / missing audio window /
    audio↔timings divergence is an explicit error). No DB writes — the admin
    reviews, then commits (A2)."""
    await require_admin(authorization)

    qp_bytes  = _read_text_upload(question_paper, "Question Paper", exts=(".md", ".markdown"))
    sol_bytes = _read_text_upload(solution,       "Solution",       exts=(".md", ".markdown"))
    timings_dict = _read_json_upload(timings, "timings.json")

    try:
        result = listening_fulltest_import.parse_fulltest(
            qp_bytes.decode("utf-8"), sol_bytes.decode("utf-8"), timings_dict,
        )
    except Exception as exc:
        logger.exception("Full-test import dry-run failed")
        raise HTTPException(422, f"Lỗi khi phân tích full-test pack: {describe_parse_error(exc)}") from exc

    preview = result.as_preview()

    # Surface version replacement / Luật 2a preview warnings when an active test_id exists.
    test_id_external = (result.metadata or {}).get("test_id")
    if test_id_external:
        has_active, v_warnings = await run_in_threadpool(
            _listening_dry_run_version_warnings, result, qp_bytes.decode("utf-8"), test_id_external
        )
        if has_active:
            preview["duplicate_test_id"] = True
            preview.setdefault("warnings", []).extend(v_warnings)

    sections = _fulltest_dup_sections(result)
    await asyncio.to_thread(
        _append_listening_dup_warnings,
        preview,
        test_id=test_id_external or "",
        raw_title=str((result.metadata or {}).get("title") or ""),
        sections=sections,
    )
    return preview


_FULLTEST_MAX_AUDIO_BYTES = 60 * 1024 * 1024   # 60MB headroom over the ~26MB pack


@admin_router.post("/import-fulltest/commit")
async def admin_import_fulltest_commit(
    question_paper: UploadFile = File(...),
    solution:       UploadFile = File(...),
    timings:        UploadFile = File(...),
    audio:          UploadFile = File(...),
    mini:           bool = Query(default=False),
    authorization: str | None = Header(default=None),
):
    """listening-fulltest-md-import (Phase A2) — persist a full-test pack +
    its premixed audio. RE-PARSES the 3 text files (authoritative, never trusts
    client-sent parsed data) → fail-loud 422 on any validation error → uploads
    the mp3 to the listening-audio bucket → writes 1 listening_tests
    (full_premixed) + 4 listening_content + block-shaped listening_exercises
    (payload enriched with per-question audio_windows + solutions). The rows are
    the SAME shape the existing player + grader + attempt flow consume, so an
    imported test is takeable / gradeable / reviewable with no other changes.
    No migration (Pattern #15)."""
    from services import listening_audio

    admin = await require_admin(authorization)

    qp_bytes  = _read_text_upload(question_paper, "Question Paper", exts=(".md", ".markdown"))
    sol_bytes = _read_text_upload(solution,       "Solution",       exts=(".md", ".markdown"))
    timings_dict = _read_json_upload(timings, "timings.json")

    audio_name = (audio.filename or "").lower()
    from services.storage_limits import read_upload_capped, upload_error
    if not audio_name.endswith(".mp3"):
        raise upload_error("listening-audio", 415, message=f"Audio phải là .mp3 (nhận: {clip_user_value(audio.filename)!r})",
                           allowed=["audio/mpeg"])
    audio_bytes = read_upload_capped(
        audio, _FULLTEST_MAX_AUDIO_BYTES,
        lambda size: upload_error("listening-audio", 413, max_bytes=_FULLTEST_MAX_AUDIO_BYTES,
                                  message=f"Audio quá lớn ({size//(1024*1024)} MB > 60 MB)."))

    # Parse + FAIL-LOUD validation (the accuracy gate).
    try:
        res = listening_fulltest_import.parse_fulltest(
            qp_bytes.decode("utf-8"), sol_bytes.decode("utf-8"), timings_dict)
    except Exception as exc:
        logger.exception("Full-test commit parse failed")
        raise HTTPException(422, f"Lỗi khi phân tích full-test pack: {describe_parse_error(exc)}") from exc
    if not res.ok:
        raise HTTPException(422, {"message": "Pack không hợp lệ — sửa rồi import lại.",
                                  "errors": res.errors, "warnings": res.warnings})

    test_id_external = (res.metadata or {}).get("test_id")
    if not test_id_external:
        raise HTTPException(422, "Thiếu test_id (heading H1 của Question Paper).")

    # Validate the audio (size/duration). A mini test is a SINGLE section, so its
    # audio is minutes (not ~30 min) — use the section-level floor (60s/20KB) for
    # mini, the full-test floor (300s/50KB) for a real full test. Both validators
    # return {duration_seconds, size_bytes, errors, warnings}, so downstream use
    # of `av` is unchanged. (Without this, mini commit 422'd on the 300s floor
    # even though validate/preview — which never sees the audio — passed.)
    av = (listening_audio.validate_section_audio(audio_bytes, test_type="mini") if mini
          else listening_audio.validate_full_audio(audio_bytes))
    if av["errors"]:
        raise HTTPException(422, "; ".join(av["errors"]))

    # Active test_id check (mục 727 PR V2):
    # - content_package_id -> 409 immediately BEFORE uploading audio or creating draft (C4).
    # - identical -> action='unchanged', NO upload, NO DB write (B3).
    # - answer_key_only / in_place_edit (Luật 2/2a) -> atomic in-place log + edit RPC
    #   ONLY when audio + all other fields match (B2/B4).
    # - published / attempted / referenced -> create replacement draft inheriting policy/cohorts
    #   and swap atomically via fn_replace_content_version (blocked -> 409 keeping draft).
    audio_sha256 = hashlib.sha256(audio_bytes).hexdigest()
    offsets = res.metadata.get("section_offsets") or {}
    cue_points = listening_fulltest_import.build_cue_points(offsets)
    incoming_meta = {
        "source_format":   "listening-fulltest-v1.1",
        "section_offsets": offsets,
        "band_conversion": res.metadata.get("band_conversion") or [],
        "full_audio_sha256": audio_sha256,
    }
    incoming_test_meta = {
        "title":                       res.metadata.get("title") or test_id_external,
        "version":                     res.metadata.get("format_version") or "1.0",
        "band_target":                 res.metadata.get("band_target"),
        "accent_profile":              list(res.metadata.get("accent_profile") or []),
        "themes":                      dict(res.metadata.get("topic_distribution") or {}),
        "full_audio_duration_seconds": av["duration_seconds"],
        "full_audio_size_bytes":       av["size_bytes"],
        "full_audio_sha256":           audio_sha256,
        "cue_points":                  cue_points,
        "test_type":                   "mini" if mini else "full",
        "metadata":                    incoming_meta,
    }

    replacing_existing: dict | None = None
    existing_deps: list[dict] = []
    existing_map_images: dict[tuple[Any, str, int], dict] = {}
    stale_drafts: list[dict] = []
    ex_row, ex_sections, ex_exercises = await run_in_threadpool(
        _load_active_listening_test_for_versioning, test_id_external
    )
    if ex_row is not None:
        # C4: reject packaged Listening tests upfront before uploading audio or writing draft.
        if ex_row.get("content_package_id"):
            raise HTTPException(
                409,
                "Đề Listening thuộc gói nội dung cố định nên không thể đổi mã tự động.",
            )
        from services.content_versions import (
            call_apply_in_place_edit,
            check_paper_dependencies,
            classify_listening_import_diff,
            count_all_attempts,
            extract_listening_map_images,
            find_unused_pending_drafts,
            format_non_published_replace_error,
            should_replace_instead_of_overwrite,
        )

        # Bug 5: when existing row lacks stored full_audio_sha256, download old audio and hash it
        # so Luật 2a can verify exact bytes; if download fails, leave missing -> fail-closed structural.
        ex_row_for_diff = dict(ex_row)
        ex_meta = dict(ex_row.get("metadata") or {}) if isinstance(ex_row.get("metadata"), dict) else {}
        if not ex_meta.get("full_audio_sha256") and ex_row.get("full_audio_storage_path"):
            old_path = str(ex_row["full_audio_storage_path"])
            def _hash_stored_audio() -> str | None:
                try:
                    raw = bytes(
                        supabase_admin.storage.from_(settings.LISTENING_AUDIO_BUCKET).download(old_path)
                    )
                    return hashlib.sha256(raw).hexdigest() if raw else None
                except Exception as exc:
                    logger.warning("[fulltest] could not hash stored audio %s for Luật 2a: %s", old_path, exc)
                    return None
            stored_sha = await run_in_threadpool(_hash_stored_audio)
            if stored_sha:
                ex_meta["full_audio_sha256"] = stored_sha
                ex_row_for_diff["metadata"] = ex_meta

        incoming_sections_probe = listening_fulltest_import.build_section_persistence(
            res, qp_bytes.decode("utf-8")
        )
        diff = classify_listening_import_diff(
            ex_sections, ex_exercises, incoming_sections_probe,
            existing_test=ex_row_for_diff,
            incoming_test_meta=incoming_test_meta,
        )
        if diff["mode"] == "identical":
            return {
                "id": str(ex_row["id"]),
                "test_id": test_id_external,
                "action": "unchanged",
                "warnings": res.warnings,
            }
        if diff["mode"] in ("answer_key_only", "in_place_edit"):
            change_type = diff.get("change_type") or (
                "answer_key_fix" if diff["mode"] == "answer_key_only" else "in_place_edit"
            )
            rpc_res = await run_in_threadpool(
                call_apply_in_place_edit,
                supabase_admin,
                kind="listening_test",
                entity_id=str(ex_row["id"]),
                updates=diff["updates"],
                changed_fields=diff.get("changed_fields") or ["answer"],
                change_type=change_type,
                reason="import_answer_key_fix" if change_type == "answer_key_fix" else "import_in_place_edit",
                actor_id=admin.get("id") if isinstance(admin, dict) else None,
            )
            return {
                "id": str(ex_row["id"]),
                "test_id": test_id_external,
                "action": "answer_key_fixed" if change_type == "answer_key_fix" else "updated_in_place",
                "log_id": rpc_res.get("log_id"),
                "updated_count": rpc_res.get("updated_count"),
                "warnings": res.warnings,
            }
        if diff["mode"] == "unsupported_in_place":
            raise HTTPException(
                409,
                f"Chưa thể sửa tại chỗ ({clip_user_value(', '.join(diff.get('unsupported_fields') or []))}) "
                "trên đề đang dùng. Hãy chỉnh thông tin đề trên trang chi tiết Listening hoặc nhập bằng mã đề mới.",
            )
        eid = str(ex_row["id"])
        total_att = await run_in_threadpool(
            count_all_attempts, supabase_admin, "listening_test", eid
        )
        existing_deps = await run_in_threadpool(
            check_paper_dependencies, supabase_admin, "listening", eid
        )
        if not should_replace_instead_of_overwrite(
            ex_row, has_attempts=total_att > 0, has_deps=bool(existing_deps)
        ):
            raise HTTPException(
                422, f"Test ID '{clip_user_value(test_id_external)}' đang ACTIVE (status={ex_row.get('status')}) "
                     f"— archive bản cũ rồi import lại, hoặc đổi test_id.")
        ex_status = str(ex_row.get("status") or "").strip().lower()
        if ex_status != "published":
            # C1: RPC 521 rejects old_not_published — fail upfront before uploading audio or writing draft.
            raise HTTPException(409, format_non_published_replace_error(ex_status))
        existing_map_images = extract_listening_map_images(ex_sections, ex_exercises)
        stale_drafts = await run_in_threadpool(
            find_unused_pending_drafts,
            supabase_admin,
            kind="listening_test",
            base_code=test_id_external,
            old_entity_id=eid,
        )
        replacing_existing = ex_row

    test_uuid = str(uuid.uuid4())
    draft_test_code = f"{test_id_external}-DRAFT-{test_uuid[:8]}" if replacing_existing else test_id_external

    # 1) listening_tests row (full_premixed; audio path set after upload).
    storage_path = f"tests/{test_uuid}/full.mp3"
    test_metadata = dict(incoming_meta)
    if replacing_existing is not None:
        test_metadata["replaces_entity_id"] = str(replacing_existing["id"])
        test_metadata["replace_pending"] = True
    test_payload = {
        "id":                          test_uuid,
        "test_id":                     draft_test_code,
        "title":                       incoming_test_meta["title"],
        "version":                     incoming_test_meta["version"],
        "band_target":                 incoming_test_meta["band_target"],
        "accent_profile":              incoming_test_meta["accent_profile"],
        "themes":                      incoming_test_meta["themes"],
        "full_audio_storage_path":     storage_path,
        "full_audio_duration_seconds": av["duration_seconds"],
        "full_audio_size_bytes":       av["size_bytes"],
        "cue_points":                  cue_points,
        "audio_assembly_mode":         "full_premixed",
        "metadata":                    test_metadata,
        # Mig 157 — test_type là cột thật có CHECK ('mini' 1 section vs
        # 'full' 4 sections); list endpoint student lọc trên cột này.
        "test_type":                   "mini" if mini else "full",
        "status":                      "draft",
        "is_public":                   False,
    }
    if replacing_existing is not None:
        from services.content_versions import build_inherit_policy_fields

        # Rule 5 & Rule 6: inherit course_level + visibility flags (NO password/share)
        # and force web_explanation_mode='disabled' BEFORE calling replace RPC.
        test_payload.update(build_inherit_policy_fields(replacing_existing))
    # ── Persist ALL-OR-NOTHING with full rollback ────────────────────
    # Postgres has no cross-statement transaction over PostgREST here, so on ANY
    # failure we explicitly delete everything created (exercises → content →
    # test row → uploaded object) and 422 with the failing stage. This is the
    # fix for the prod 500 that left an orphan draft + mp3: never half-import,
    # never block the next re-import with a stray ACTIVE row.
    created_content_ids: list[str] = []
    audio_uploaded = False
    sections_created = 0
    exercises_created = 0

    def _rollback() -> None:
        try:
            for cid in created_content_ids:
                supabase_admin.table("listening_exercises").delete().eq("content_id", cid).execute()
            supabase_admin.table("listening_content").delete().eq("test_id", test_uuid).execute()
            supabase_admin.table("listening_tests").delete().eq("id", test_uuid).execute()
            if audio_uploaded:
                try:
                    supabase_admin.storage.from_(settings.LISTENING_AUDIO_BUCKET).remove([storage_path])
                except Exception:
                    logger.warning("[fulltest] rollback: storage remove failed for %s", storage_path)
        except Exception:
            logger.exception("[fulltest] rollback cleanup itself failed for test %s", test_uuid)

    matched_map_image_keys: set[tuple[Any, str, int]] = set()
    try:
        supabase_admin.table("listening_tests").insert(test_payload).execute()           # 1) test row
        _upload_audio_to_bucket(storage_path, audio_bytes)                               # 2) mp3
        audio_uploaded = True
        sections = listening_fulltest_import.build_section_persistence(                  # 3) content + exercises
            res, qp_bytes.decode("utf-8"))
        for sec in sections:
            content_row = dict(sec["content_row"])
            snum = content_row.get("section_num")
            content_row["id"] = str(uuid.uuid4())
            content_row["test_id"] = test_uuid
            supabase_admin.table("listening_content").insert(content_row).execute()
            created_content_ids.append(content_row["id"])
            sections_created += 1
            for ex in sec["exercise_rows"]:
                ex_type = ex.get("exercise_type", "dictation")
                order_num = ex.get("order_num", 1)
                ex_payload = dict(ex.get("payload", {}) or {})
                if existing_map_images:
                    map_key = (snum, str(ex_type or ""), int(order_num or 0))
                    preserved_map = existing_map_images.get(map_key)
                    if preserved_map:
                        ex_payload.update(preserved_map)
                        matched_map_image_keys.add(map_key)
                supabase_admin.table("listening_exercises").insert({
                    "id":            str(uuid.uuid4()),
                    "content_id":    content_row["id"],
                    "exercise_type": ex_type,
                    "payload":       ex_payload,
                    "order_num":     order_num,
                    "cefr_level":    content_row.get("cefr_level"),
                    "status":        "draft",
                }).execute()
                exercises_created += 1
        # Mini test: a mini has 1 section, a full test has 4. The loader already
        # validated the section count (1–4); here we only guard against a partial
        # write (0 sections / 0 exercises).
        if sections_created < 1 or exercises_created == 0:
            raise RuntimeError(
                f"persist incomplete (sections={sections_created}, exercises={exercises_created})")
    except HTTPException:
        _rollback()
        raise
    except Exception as exc:
        logger.exception("[fulltest] commit persist failed — rolling back test %s", test_uuid)
        _rollback()
        raise HTTPException(
            500, "Lỗi khi lưu full-test (đã rollback sạch, không để lại rác). Vui lòng thử lại.") from None

    if replacing_existing is not None:
        from services.content_versions import (
            call_replace_content_version,
            copy_exam_content_cohorts,
            delete_listening_draft_cascade,
            log_content_change_before,
            verify_draft_not_committed,
        )

        map_image_warnings: list[str] = []
        unmatched_maps = sorted(
            set(existing_map_images) - matched_map_image_keys,
            key=lambda k: (str(k[0]), k[1], k[2]),
        )
        if unmatched_maps:
            labels = ", ".join(f"S{s} {t} #{o}" for s, t, o in unmatched_maps)
            map_image_warnings.append(
                f"Không khớp được ảnh bản đồ (map_image) từ bản cũ sang bản mới cho: {labels} — hãy kiểm tra và tải lại ảnh nếu cần."
            )

        def _retire_stale_listening_drafts() -> list[str]:
            from services.content_versions import snapshot_draft_before_delete

            retire_warnings: list[str] = []
            for sd in stale_drafts:
                sd_id = str(sd["id"])
                if sd_id == test_uuid:
                    continue
                try:
                    snap = snapshot_draft_before_delete(supabase_admin, "listening_test", sd)
                    log_content_change_before(
                        supabase_admin,
                        kind="listening_test",
                        entity_id=sd_id,
                        before=snap,
                        changed_fields=["pending_draft_replaced"],
                        reason="pending_draft_replaced",
                        actor_id=admin.get("id") if isinstance(admin, dict) else None,
                    )
                    delete_listening_draft_cascade(
                        supabase_admin,
                        sd_id,
                        sd.get("full_audio_storage_path"),
                        settings.LISTENING_AUDIO_BUCKET,
                    )
                except Exception as retire_exc:
                    # Bug 4: never turn a committed replace into 500 or mask an original 409.
                    logger.warning(
                        "[fulltest] failed to retire stale pending draft %s: %s",
                        sd_id, retire_exc,
                    )
                    retire_warnings.append(
                        "Chưa dọn được bản nháp chờ cũ — có thể xoá tay sau."
                    )
            return retire_warnings

        await run_in_threadpool(
            copy_exam_content_cohorts,
            supabase_admin,
            "listening",
            str(replacing_existing["id"]),
            test_uuid,
        )
        try:
            rpc_res = await run_in_threadpool(
                call_replace_content_version,
                supabase_admin,
                kind="listening_test",
                old_entity_id=str(replacing_existing["id"]),
                new_entity_id=test_uuid,
                actor_id=admin.get("id") if isinstance(admin, dict) else None,
                reason="import_replace",
                mode="replace",
            )
        except HTTPException as exc:
            if exc.status_code == 409:
                retire_warnings = await run_in_threadpool(_retire_stale_listening_drafts)
                # Rule 3: keep the latest draft saved so admin sees exact blocker.
                raise HTTPException(
                    409,
                    {
                        "message": exc.detail,
                        "draft_id": test_uuid,
                        "action": "draft_saved",
                        "dependencies": existing_deps,
                        "warnings": map_image_warnings + retire_warnings,
                    },
                ) from exc
            # C3: verify RPC didn't commit despite an error/timeout before deleting draft + audio!
            safe_to_delete = await run_in_threadpool(
                verify_draft_not_committed, supabase_admin, "listening_test", test_uuid
            )
            if safe_to_delete is True:
                await run_in_threadpool(
                    delete_listening_draft_cascade,
                    supabase_admin,
                    test_uuid,
                    storage_path if audio_uploaded else None,
                    settings.LISTENING_AUDIO_BUCKET,
                )
            raise
        retire_warnings = await run_in_threadpool(_retire_stale_listening_drafts)
        return {
            "id":                test_uuid,
            "replaced_id":       str(replacing_existing["id"]),
            "test_id":           test_id_external,
            "old_code":          rpc_res.get("old_code"),
            "version_no":        rpc_res.get("new_version_no"),
            "action":            "replaced",
            "status":            "published",
            "sections_created":  sections_created,
            "exercises_created": exercises_created,
            "audio": {"storage_path": storage_path,
                      "duration_seconds": av["duration_seconds"],
                      "size_bytes": av["size_bytes"]},
            "warnings":          list(res.warnings or []) + map_image_warnings + retire_warnings + ["Bản mới chưa có lời giải web."],
        }

    return {
        "id":                test_uuid,
        "test_id":           test_id_external,
        "status":            "draft",
        "sections_created":  sections_created,
        "exercises_created": exercises_created,
        "audio": {"storage_path": storage_path,
                  "duration_seconds": av["duration_seconds"],
                  "size_bytes": av["size_bytes"]},
        "warnings":          res.warnings,
        "next_step":         "Mở /admin/listening/tests → kiểm tra → đặt status='published' để mở cho học sinh.",
    }


async def _publish_drill(
    drill_id: uuid.UUID,
    authorization: str | None,
    *,
    sync_owner: str | None = None,
):
    """Publish an imported drill only after its audio and every rich answer
    are present. The test row is flipped last so incomplete child rows never
    become visible in the learner library during a partial failure. Retrying
    the same UUID is safe after a transient PostgREST error.
    """
    from services import listening_audio

    await require_admin(authorization)
    identifier = str(drill_id)
    tests = (supabase_admin.table("listening_tests").select("*")
             .eq("id", identifier).limit(1).execute().data or [])
    if not tests or tests[0].get("test_type") != "drill":
        raise HTTPException(404, "Skill drill not found")
    test = tests[0]
    if test.get("status") not in {"draft", "published"}:
        raise HTTPException(409, "Skill drill is archived")
    held_owner = (test.get("metadata") or {}).get("sync_owner")
    if held_owner != sync_owner:
        raise HTTPException(409, "Drill đang được đồng bộ bởi yêu cầu khác.")
    allowed, reason = listening_audio.can_publish(test)
    if not allowed:
        raise HTTPException(422, reason or "Audio chưa sẵn sàng.")

    contents = (supabase_admin.table("listening_content")
                .select("id,status,transcript,metadata")
                .eq("test_id", identifier).execute().data or [])
    if len(contents) != 1 or not (contents[0].get("transcript") or "").strip():
        raise HTTPException(422, "Drill phải có đúng một section và transcript.")
    content_id = str(contents[0]["id"])
    exercises = (supabase_admin.table("listening_exercises")
                 .select("id,status,payload,exercise_type")
                 .eq("content_id", content_id).execute().data or [])
    if not exercises:
        raise HTTPException(422, "Drill chưa có bài tập.")
    answer_count = 0
    for exercise in exercises:
        payload = exercise.get("payload") or {}
        questions = payload.get("questions") or []
        answers = payload.get("answers") or []
        solutions = payload.get("solutions") or {}
        windows = payload.get("audio_windows") or {}
        if not isinstance(questions, list) or not isinstance(answers, list) or not isinstance(solutions, dict) or not isinstance(windows, dict):
            raise HTTPException(422, "Bài tập có cấu trúc câu hỏi/đáp án/lời giải không hợp lệ.")
        question_ids = [str(question.get("q_num") or question.get("qnum") or "") for question in questions if isinstance(question, dict)]
        answer_ids = [str(answer.get("q_num") or answer.get("qnum") or "") for answer in answers if isinstance(answer, dict)]
        if (not question_ids or len(question_ids) != len(questions)
                or len(answer_ids) != len(answers) or "" in question_ids + answer_ids
                or len(set(question_ids)) != len(question_ids)
                or len(set(answer_ids)) != len(answer_ids)
                or set(question_ids) != set(answer_ids)
                or set(question_ids) != set(solutions)
                or set(question_ids) != set(windows)):
            raise HTTPException(422, "Câu hỏi, đáp án, lời giải và mốc nghe lại phải khớp từng số câu.")
        for answer in answers:
            q = str(answer.get("q_num") or answer.get("qnum") or "")
            detail = solutions.get(q) or {}
            if not q or q not in windows or not all(
                (detail.get(key) or "").strip()
                for key in ("why_correct", "script", "translation_vi")
            ):
                raise HTTPException(422, f"Câu {clip_user_value(q or '?')} thiếu lời giải/script/audio window.")
            answer_count += 1

    # Publish descendants first. A retry converges after any interrupted write.
    for exercise in exercises:
        if exercise.get("status") != "published":
            supabase_admin.table("listening_exercises").update({"status": "published"}).eq("id", exercise["id"]).execute()
    if contents[0].get("status") != "published":
        supabase_admin.table("listening_content").update({"status": "published"}).eq("id", content_id).execute()
    if test.get("status") != "published" or test.get("is_public") is not True:
        supabase_admin.table("listening_tests").update({"status": "published", "is_public": True}).eq("id", identifier).execute()

    checked_test = (supabase_admin.table("listening_tests").select("id,status,is_public")
                    .eq("id", identifier).limit(1).execute().data or [])
    checked_content = (supabase_admin.table("listening_content").select("id,status")
                       .eq("id", content_id).limit(1).execute().data or [])
    checked_exercises = (supabase_admin.table("listening_exercises").select("id,status")
                        .eq("content_id", content_id).execute().data or [])
    if (not checked_test or checked_test[0].get("status") != "published"
            or checked_test[0].get("is_public") is not True
            or not checked_content or checked_content[0].get("status") != "published"
            or len(checked_exercises) != len(exercises)
            or any(row.get("status") != "published" for row in checked_exercises)):
        raise HTTPException(503, "Publish chưa được xác nhận đầy đủ; thử lại cùng UUID.")
    return {"id": identifier, "test_id": test["test_id"], "status": "published",
            "is_public": True, "content_count": 1, "exercise_count": len(exercises),
            "answer_count": answer_count}


@admin_router.post("/drills/{drill_id}/publish")
async def admin_publish_drill(
    drill_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """Publish an imported drill only after its audio and every rich answer
    are present. The test row is flipped last so incomplete child rows never
    become visible in the learner library during a partial failure. Retrying
    the same UUID is safe after a transient PostgREST error.
    """
    return await _publish_drill(drill_id, authorization)


# ── Skill-drill import (Skills Practice) ─────────────────────────────────────
# A drill = a 1-section mini test isolating ONE question type. Imported one
# drill per request (JSON + optional timings.json + optional mp3); the admin
# panel orchestrates the batch. Rows are the SAME shape the player/grader/review
# consume — see services/listening_drill_import.parse_drill. No migration
# (metadata.test_type='drill' rides the existing JSONB, Pattern #15).

_DRILL_MAX_AUDIO_BYTES = 30 * 1024 * 1024   # a single section is minutes, not 30m


@admin_router.post("/drills/{drill_id}/sync")
async def admin_sync_drill(
    drill_id: uuid.UUID,
    source_json: UploadFile = File(...),
    solution: UploadFile = File(...),
    timings: UploadFile = File(...),
    audio: UploadFile = File(...),
    authorization: str | None = Header(default=None),
):
    """Refresh one existing drill in place, preserving UUIDs and attempts.

    The uploaded section MP3 is reused verbatim; a content-addressed path
    leaves the previous object available for rollback. Each write is safe to
    retry for the same bundle if a network response is lost.
    """
    from services import listening_audio

    await require_admin(authorization)
    sj = _read_json_upload(source_json, "Source JSON")
    source_json.file.seek(0)
    source_hash = hashlib.sha256(source_json.file.read()).hexdigest()
    timing_dict = _read_json_upload(timings, "timings.json")
    timings.file.seek(0)
    timing_hash = hashlib.sha256(timings.file.read()).hexdigest()
    solution_bytes = _read_text_upload(solution, "Solution.md", exts=(".md", ".markdown"))
    from services.storage_limits import read_upload_capped, upload_error
    if not (audio.filename or "").lower().endswith(".mp3"):
        raise upload_error("listening-audio", 415, message="Audio phải là .mp3.", allowed=["audio/mpeg"])
    audio_bytes = read_upload_capped(
        audio, _DRILL_MAX_AUDIO_BYTES,
        lambda _size: upload_error("listening-audio", 413, max_bytes=_DRILL_MAX_AUDIO_BYTES,
                                   message="Audio vượt giới hạn 30 MB."))
    av = listening_audio.validate_section_audio(audio_bytes, test_type="drill")
    if av["errors"]:
        raise HTTPException(422, "; ".join(av["errors"]))
    sections = timing_dict.get("sections") or []
    if len(sections) != 1 or sections[0].get("file") != audio.filename:
        raise HTTPException(422, "MP3 không khớp section file trong timings.json.")
    if abs(float(sections[0].get("duration") or 0) - float(av["duration_seconds"])) > 1.0:
        raise HTTPException(422, "Thời lượng audio section khác timings.json hơn 1 giây.")

    try:
        parsed = listening_drill_import.parse_drill(sj, timing_dict, solution_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(422, f"Không phân tích được nguồn drill: {describe_parse_error(exc)}") from exc
    if parsed.errors:
        raise HTTPException(422, {"message": "Drill không hợp lệ.", "errors": parsed.errors})

    identifier = str(drill_id)
    rows = (supabase_admin.table("listening_tests").select("*")
            .eq("id", identifier).limit(1).execute().data or [])
    if not rows or rows[0].get("test_type") != "drill":
        raise HTTPException(404, "Skill drill not found")
    current = rows[0]
    if current.get("status") == "archived" or current.get("test_id") != parsed.test_metadata.get("test_id"):
        raise HTTPException(409, "UUID, Test ID hoặc trạng thái drill không khớp nguồn.")
    if (current.get("metadata") or {}).get("sync_owner"):
        raise HTTPException(409, "Drill đang được đồng bộ bởi yêu cầu khác.")
    contents = (supabase_admin.table("listening_content").select("*")
                .eq("test_id", identifier).execute().data or [])
    if len(contents) != 1:
        raise HTTPException(409, "Drill cũ không có đúng một section; cần sửa thủ công.")
    content = contents[0]
    existing_exercises = (supabase_admin.table("listening_exercises")
                          .select("id,content_id,order_num,exercise_type")
                          .eq("content_id", content["id"]).execute().data or [])
    by_order = {row.get("order_num"): row for row in existing_exercises}
    new_orders = [row.get("order_num") for row in parsed.exercise_rows]
    if (len(by_order) != len(existing_exercises) or len(by_order) != len(new_orders)
            or set(by_order) != set(new_orders)):
        raise HTTPException(409, "Cấu trúc exercise cũ khác nguồn; không thay UUID đang được attempt tham chiếu.")

    # Claim the JSONB row atomically before touching any public child. The
    # metadata-path predicate is checked by Postgres inside the UPDATE, so a
    # second admin cannot acquire the same drill after it becomes draft.
    owner = uuid.uuid4().hex
    claimed_metadata = {**(current.get("metadata") or {}), "sync_owner": owner}
    (supabase_admin.table("listening_tests")
     .update({"status": "draft", "is_public": False, "metadata": claimed_metadata})
     .eq("id", identifier).eq("status", current["status"])
     .is_("metadata->>sync_owner", None).execute())
    hidden = (supabase_admin.table("listening_tests").select("status,is_public,metadata")
              .eq("id", identifier).limit(1).execute().data or [])
    if (not hidden or hidden[0].get("status") != "draft" or hidden[0].get("is_public") is not False
            or (hidden[0].get("metadata") or {}).get("sync_owner") != owner):
        raise HTTPException(409, "Không chiếm được quyền đồng bộ độc quyền; chưa ghi nội dung.")

    def release_owner() -> None:
        latest = (supabase_admin.table("listening_tests").select("metadata")
                  .eq("id", identifier).limit(1).execute().data or [])
        metadata = dict((latest[0].get("metadata") or {}) if latest else {})
        if metadata.get("sync_owner") != owner:
            raise HTTPException(503, "Quyền đồng bộ đã đổi; chưa thể xác nhận giải phóng khóa.")
        metadata.pop("sync_owner")
        (supabase_admin.table("listening_tests").update({"metadata": metadata})
         .eq("id", identifier).eq("metadata->>sync_owner", owner).execute())
        checked = (supabase_admin.table("listening_tests").select("metadata")
                   .eq("id", identifier).limit(1).execute().data or [])
        if not checked or (checked[0].get("metadata") or {}).get("sync_owner"):
            raise HTTPException(503, "Chưa xác nhận giải phóng quyền đồng bộ.")

    succeeded = False
    try:
        audio_hash = hashlib.sha256(audio_bytes).hexdigest()
        new_path = f"drills/{identifier}/sync-{audio_hash[:16]}.mp3"
        if current.get("full_audio_storage_path") != new_path:
            _upload_audio_to_bucket(new_path, audio_bytes)
        tm = parsed.test_metadata
        new_test_metadata = {**claimed_metadata, **(tm.get("metadata") or {}),
                             "source_hashes": {"source_json": source_hash,
                                               "solution_md": hashlib.sha256(solution_bytes).hexdigest(),
                                               "timings_json": timing_hash, "audio_mp3": audio_hash}}
        new_content = {key: value for key, value in parsed.content_row.items()
                       if key not in {"id", "test_id", "status"}}
        new_content["metadata"] = {**(content.get("metadata") or {}), **new_content["metadata"]}
        for fresh in parsed.exercise_rows:
            old = by_order[fresh["order_num"]]
            supabase_admin.table("listening_exercises").update({
                "exercise_type": fresh["exercise_type"], "payload": fresh["payload"],
                "order_num": fresh["order_num"], "cefr_level": parsed.content_row.get("cefr_level"),
            }).eq("id", old["id"]).execute()
        supabase_admin.table("listening_content").update(new_content).eq("id", content["id"]).execute()
        supabase_admin.table("listening_tests").update({
            "title": tm.get("title") or current.get("title"),
            "band_target": tm.get("band_target"),
            "accent_profile": list(tm.get("accent_profile") or []),
            "themes": dict(tm.get("themes") or {}), "cue_points": parsed.cue_points,
            "audio_assembly_mode": "full_premixed", "full_audio_storage_path": new_path,
            "full_audio_duration_seconds": av["duration_seconds"],
            "full_audio_size_bytes": av["size_bytes"], "metadata": new_test_metadata,
        }).eq("id", identifier).execute()
        checked_test = (supabase_admin.table("listening_tests").select("metadata,full_audio_storage_path")
                        .eq("id", identifier).limit(1).execute().data or [])
        checked_content = (supabase_admin.table("listening_content").select("transcript,metadata")
                           .eq("id", content["id"]).limit(1).execute().data or [])
        checked_exercises = (supabase_admin.table("listening_exercises")
                             .select("id,payload,order_num").eq("content_id", content["id"]).execute().data or [])
        expected_payloads = {by_order[row["order_num"]]["id"]: row["payload"] for row in parsed.exercise_rows}
        if (not checked_test or (checked_test[0].get("metadata") or {}).get("source_hashes") != new_test_metadata["source_hashes"]
                or checked_test[0].get("full_audio_storage_path") != new_path
                or not checked_content or checked_content[0].get("transcript") != new_content["transcript"]
                or checked_content[0].get("metadata") != new_content["metadata"]
                or len(checked_exercises) != len(expected_payloads)
                or any(row.get("payload") != expected_payloads.get(row.get("id")) for row in checked_exercises)):
            raise HTTPException(503, "Cập nhật drill chưa khớp nguồn; thử lại cùng UUID trước khi phát hành.")
        published = await _publish_drill(drill_id, authorization, sync_owner=owner)
        succeeded = True
        return {**published, "audio_sha256": audio_hash, "source_hashes": new_test_metadata["source_hashes"]}
    finally:
        if not succeeded:
            try:
                (supabase_admin.table("listening_tests").update({"status": "draft", "is_public": False})
                 .eq("id", identifier).eq("metadata->>sync_owner", owner).execute())
            except Exception:
                logger.exception("[drill-sync] failed to hide incomplete drill %s", identifier)
        try:
            release_owner()
        except Exception:
            logger.exception("[drill-sync] failed to release owner for %s", identifier)
            if succeeded:
                raise


@admin_router.post("/drills/import")
async def admin_import_drill_dry_run(
    source_json:   UploadFile = File(...),
    timings:       UploadFile | None = File(default=None),
    solution:      UploadFile | None = File(default=None),
    authorization: str | None = Header(default=None),
):
    """ADDITIVE dry-run parse of one skill-drill Source JSON (+ optional
    timings.json). No DB writes — returns a preview row (drill_type, level,
    task, question_count, has_audio, errors, warnings) for the batch table."""
    await require_admin(authorization)

    sj = _read_json_upload(source_json, "Source JSON")
    timings_dict = _read_json_upload(timings, "timings.json") if timings is not None else None
    solution_text = (_read_text_upload(solution, "Solution.md", exts=(".md", ".markdown")).decode("utf-8")
                     if solution is not None else None)

    try:
        res = listening_drill_import.parse_drill(sj, timings_dict, solution_text)
    except Exception as exc:
        logger.exception("Drill import dry-run failed")
        raise HTTPException(422, f"Lỗi khi phân tích drill JSON: {describe_parse_error(exc)}") from exc

    test_ext = (res.test_metadata.get("test_id")
                or sj.get("test_id") or sj.get("drill_id") or "")
    md = res.test_metadata.get("metadata") or {}
    preview = {
        "test_id":        test_ext,
        "title":          res.test_metadata.get("title") or test_ext,
        "drill_type":     md.get("drill_type"),
        "level":          md.get("level"),
        "task":           md.get("task"),
        "question_count": res.question_count,
        "has_audio":      res.has_audio,
        "ok":             not res.errors,
        "errors":         res.errors,
        "warnings":       res.warnings,
    }
    if test_ext:
        dup = (
            supabase_admin.table("listening_tests")
            .select("id,status").eq("test_id", test_ext)
            .neq("status", "archived").limit(1).execute()
        )
        if dup.data:
            preview["duplicate_test_id"] = True
            preview["warnings"] = list(preview["warnings"]) + [
                f"Test ID '{test_ext}' đang ACTIVE (status={dup.data[0].get('status')}) "
                f"— archive bản cũ trước khi import lại."]
    await asyncio.to_thread(
        _append_listening_dup_warnings,
        preview,
        test_id=test_ext,
        raw_title=str(sj.get("title") or ""),
        sections=[(res.section_num or 1, str((res.content_row or {}).get("transcript") or ""))],
    )
    return preview


@admin_router.post("/drills/import/commit")
async def admin_import_drill_commit(
    source_json:   UploadFile = File(...),
    timings:       UploadFile | None = File(default=None),
    solution:      UploadFile | None = File(default=None),
    audio:         UploadFile | None = File(default=None),
    authorization: str | None = Header(default=None),
):
    """Persist one skill-drill: 1 listening_tests (test_type='drill') +
    1 listening_content + block-shaped listening_exercises (payload enriched
    with audio_windows + solutions + map_svg). If an mp3 is provided the drill
    is audio-ready (full_premixed); without audio it imports as ``draft`` and
    stays hidden from students ("Sắp có") until audio lands. ALL-OR-NOTHING with
    explicit rollback (no PostgREST transaction), same guard as full-test."""
    from services import listening_audio

    await require_admin(authorization)

    sj = _read_json_upload(source_json, "Source JSON")
    timings_dict = _read_json_upload(timings, "timings.json") if timings is not None else None
    solution_text = (_read_text_upload(solution, "Solution.md", exts=(".md", ".markdown")).decode("utf-8")
                     if solution is not None else None)

    audio_bytes: bytes | None = None
    av: dict | None = None
    if audio is not None:
        audio_name = (audio.filename or "").lower()
        if not audio_name.endswith(".mp3"):
            from services.storage_limits import upload_error
            raise upload_error("listening-audio", 415, message=f"Audio phải là .mp3 (nhận: {clip_user_value(audio.filename)!r})",
                               allowed=["audio/mpeg"])
        # Audio without timings would publish an "audio-ready" drill whose
        # exercises have NO audio_windows — the review's per-question 🔊 replay
        # (driven solely by item.audio_window) would silently vanish. Require
        # timings whenever audio is provided so an audio-ready drill always has
        # its replay windows.
        if timings_dict is None:
            raise HTTPException(
                422, "Có audio thì phải kèm timings.json (để tạo cửa sổ nghe lại "
                     "theo từng câu). Thêm timings.json rồi import lại, hoặc import "
                     "không audio (drill sẽ ở trạng thái 'Sắp có').")
        from services.storage_limits import read_upload_capped, upload_error
        audio_bytes = read_upload_capped(
            audio, _DRILL_MAX_AUDIO_BYTES,
            lambda size: upload_error("listening-audio", 413, max_bytes=_DRILL_MAX_AUDIO_BYTES,
                                      message=f"Audio quá lớn ({size//(1024*1024)} MB > 30 MB)."))
        av = listening_audio.validate_section_audio(audio_bytes, test_type="drill")
        if av["errors"]:
            raise HTTPException(422, "; ".join(av["errors"]))

    try:
        res = listening_drill_import.parse_drill(sj, timings_dict, solution_text)
    except Exception as exc:
        logger.exception("Drill commit parse failed")
        raise HTTPException(422, f"Lỗi khi phân tích drill JSON: {describe_parse_error(exc)}") from exc
    if res.errors:
        raise HTTPException(422, {"message": "Drill không hợp lệ — sửa rồi import lại.",
                                  "errors": res.errors, "warnings": res.warnings})

    test_id_external = res.test_metadata.get("test_id")
    if not test_id_external:
        raise HTTPException(422, "Thiếu test_id / drill_id trong Source JSON.")

    dup = (
        supabase_admin.table("listening_tests")
        .select("id,status").eq("test_id", test_id_external)
        .neq("status", "archived").limit(1).execute()
    )
    if dup.data:
        raise HTTPException(
            422, f"Test ID '{clip_user_value(test_id_external)}' đang ACTIVE (status={dup.data[0].get('status')}) "
                 f"— archive bản cũ rồi import lại.")

    test_uuid = str(uuid.uuid4())
    storage_path = f"drills/{test_uuid}/full.mp3" if audio_bytes else None
    tm = res.test_metadata
    source_json.file.seek(0)
    source_hashes = {"source_json": hashlib.sha256(source_json.file.read()).hexdigest()}
    if timings is not None:
        timings.file.seek(0)
        source_hashes["timings_json"] = hashlib.sha256(timings.file.read()).hexdigest()
    if solution_text is not None:
        source_hashes["solution_md"] = hashlib.sha256(solution_text.encode("utf-8")).hexdigest()
    if audio_bytes:
        source_hashes["audio_mp3"] = hashlib.sha256(audio_bytes).hexdigest()
    test_payload = {
        "id":              test_uuid,
        "test_id":         test_id_external,
        "title":           tm.get("title") or test_id_external,
        "band_target":     tm.get("band_target"),
        "accent_profile":  list(tm.get("accent_profile") or []),
        "themes":          dict(tm.get("themes") or {}),
        "cue_points":      res.cue_points,
        "audio_assembly_mode": "full_premixed",
        "metadata":        {**(tm.get("metadata") or {}), "source_hashes": source_hashes},
        # Mig 157 — test_type là cột thật (CHECK full|mini|drill).
        "test_type":       tm.get("test_type") or "drill",
        "status":          "draft",
    }
    if audio_bytes and av:
        test_payload["full_audio_storage_path"]     = storage_path
        test_payload["full_audio_duration_seconds"] = av["duration_seconds"]
        test_payload["full_audio_size_bytes"]       = av["size_bytes"]

    created_content_ids: list[str] = []
    audio_uploaded = False

    def _rollback() -> None:
        try:
            for cid in created_content_ids:
                supabase_admin.table("listening_exercises").delete().eq("content_id", cid).execute()
            supabase_admin.table("listening_content").delete().eq("test_id", test_uuid).execute()
            supabase_admin.table("listening_tests").delete().eq("id", test_uuid).execute()
            if audio_uploaded and storage_path:
                try:
                    supabase_admin.storage.from_(settings.LISTENING_AUDIO_BUCKET).remove([storage_path])
                except Exception:
                    logger.warning("[drill] rollback: storage remove failed for %s", storage_path)
        except Exception:
            logger.exception("[drill] rollback cleanup itself failed for %s", test_uuid)

    exercises_created = 0
    try:
        supabase_admin.table("listening_tests").insert(test_payload).execute()
        if audio_bytes and storage_path:
            _upload_audio_to_bucket(storage_path, audio_bytes)
            audio_uploaded = True
        content_row = dict(res.content_row)
        content_row["id"] = str(uuid.uuid4())
        content_row["test_id"] = test_uuid
        supabase_admin.table("listening_content").insert(content_row).execute()
        created_content_ids.append(content_row["id"])
        for ex in res.exercise_rows:
            supabase_admin.table("listening_exercises").insert({
                "id":            str(uuid.uuid4()),
                "content_id":    content_row["id"],
                "exercise_type": ex.get("exercise_type", "dictation"),
                "payload":       ex.get("payload", {}),
                "order_num":     ex.get("order_num", 1),
                "cefr_level":    content_row.get("cefr_level"),
                "status":        "draft",
            }).execute()
            exercises_created += 1
        if exercises_created == 0:
            raise RuntimeError("persist incomplete (0 exercises)")
    except HTTPException:
        _rollback()
        raise
    except Exception as exc:
        logger.exception("[drill] commit persist failed — rolling back %s", test_uuid)
        _rollback()
        raise HTTPException(500, "Lỗi khi lưu drill (đã rollback sạch). Vui lòng thử lại.") from None

    return {
        "id":                test_uuid,
        "test_id":           test_id_external,
        "status":            "draft",
        "drill_type":        (tm.get("metadata") or {}).get("drill_type"),
        "level":             (tm.get("metadata") or {}).get("level"),
        "has_audio":         bool(audio_bytes),
        "exercises_created": exercises_created,
        "warnings":          res.warnings,
        "next_step":         ("Mở /admin/listening/tests → publish khi đã có audio."
                              if audio_bytes else
                              "Đã import metadata (chưa có audio) — thêm audio rồi publish."),
    }


# ── Mục 727 PR V2: Listening version history & reuse ──────────────────────────

@admin_router.get("/tests/{test_id}/versions")
async def list_listening_test_versions(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Return version lineage for a Listening test (never returns change-log ``before``)."""
    await require_admin(authorization)
    from services.content_versions import get_version_history

    test_row = await run_in_threadpool(_resolve_listening_test_row, test_id)
    return await run_in_threadpool(
        get_version_history, supabase_admin, "listening_test", str(test_row["id"])
    )


@admin_router.get("/tests/{test_id}/versions/{version_id}")
async def get_listening_test_version_detail(
    test_id: str,
    version_id: str,
    authorization: str | None = Header(default=None),
):
    """Read-only inspection of one version belonging to the same Listening family."""
    await require_admin(authorization)
    from services.content_versions import (
        count_submitted_attempts,
        get_version_info,
        resolve_version_entity_id,
    )

    test_row = await run_in_threadpool(_resolve_listening_test_row, test_id)
    target_id = await run_in_threadpool(
        resolve_version_entity_id, supabase_admin, "listening_test", str(test_row["id"]), version_id
    )
    row = await run_in_threadpool(_fetch_listening_test_version_row, target_id)
    if row is None:
        raise HTTPException(404, "Không tìm thấy phiên bản đề Listening.")
    info = await run_in_threadpool(get_version_info, supabase_admin, "listening_test", target_id)
    submitted = await run_in_threadpool(
        count_submitted_attempts, supabase_admin, "listening_test", target_id
    )
    return {
        "read_only": True,
        "version": {**info, "submitted_attempt_count": submitted},
        "test": row,
    }


@admin_router.post("/tests/{test_id}/versions/{version_id}/reuse")
async def reuse_listening_test_version(
    test_id: str,
    version_id: str,
    authorization: str | None = Header(default=None),
):
    """Restore an old Listening version as current via migration 521 RPC (mode='reuse')."""
    admin = await require_admin(authorization)
    from services.content_versions import (
        call_replace_content_version,
        get_version_history,
        resolve_version_entity_id,
    )

    test_row = await run_in_threadpool(_resolve_listening_test_row, test_id)
    target_id = await run_in_threadpool(
        resolve_version_entity_id, supabase_admin, "listening_test", str(test_row["id"]), version_id
    )
    history = await run_in_threadpool(
        get_version_history, supabase_admin, "listening_test", str(test_row["id"])
    )
    current_id = str(history["current_entity_id"])
    if current_id == target_id:
        raise HTTPException(409, "Phiên bản này đang là bản hiện hành.")
    return await run_in_threadpool(
        call_replace_content_version,
        supabase_admin,
        kind="listening_test",
        old_entity_id=current_id,
        new_entity_id=target_id,
        actor_id=admin.get("id") if isinstance(admin, dict) else None,
        reason="admin_reuse",
        mode="reuse",
    )
