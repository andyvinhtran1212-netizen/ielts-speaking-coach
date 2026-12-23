"""routers/admin_reading.py — Admin content import for the Reading module
(Sprint 20.1, cluster 20.x foundation).

Phase 1 ships ONE endpoint:

  POST /admin/reading/content/import   — L1 vocab-reading passage import
                                         (Markdown + YAML frontmatter)

It mirrors the writing content import (admin_writing_tips.py `content_router`)
— same dry-run-then-commit, upsert-by-slug contract — but upserts into the
`reading_passages` table (library='l1_vocab'), NOT writing_tips. Reading keeps
its own tables per the cluster 20.0 Discovery watch-item (the writing_tips
table + writing-only task_type are not a fit, and a rename of writing_tips is
deferred debt — do not entangle reading into it).

Contract: docs/clusters/20_x/reading_content_format_v1.md.

Out of scope (later sprints): L2 skill-exercise + L3 full-test structured
question import (reading_questions / reading_tests) is a separate pipeline
(Sprints 20.3 / 20.5); the student-facing reads live in a reading_student
router (Sprint 20.2). There is no admin import UI yet — this endpoint is
driven by the test suite / curl until the admin page lands (Sprint 20.3/20.8).
"""

from __future__ import annotations

import uuid

import asyncio
import logging
import secrets
import string
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, File, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute

from database import supabase_admin
from routers.admin import _require_db_engine, require_admin
from models.reading_grammar_focus import (
    MAX_REQUEST_BYTES, ReadingGrammarFocusEditRequest,
    ReadingGrammarFocusEditResult, ReadingGrammarFocusErrorResponse,
    ReadingGrammarFocusRead,
)
from services.reading_grammar_focus import (
    ReadingGrammarFocusError, edit_focus, read_focus,
)
from services.class_assignment_service import active_exam_assignment_references
from services.exam_copy_visibility import apply_exam_copy_filter
from services.errors import clip_user_value, new_ref
from services.content_import_service import (
    FrontmatterError,
    _split_frontmatter,
    build_reading_passage_payload,
    build_reading_question_payloads,
    build_reading_test_payloads,
    parse_reading_passage,
    parse_reading_test,
    slugify,
    validate_reading_passage,
    validate_reading_test,
)

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/admin/reading/content",
    tags=["admin-reading-content"],
)


_LIBRARIES = {"l1_vocab", "l2_skill", "l3_test"}
_STATUSES = {"draft", "published", "archived", "active"}
_LIST_PAGE_SIZE = 1000


def _grammar_focus_engine():
    try:
        return _require_db_engine()
    except HTTPException as exc:
        if exc.status_code != 500:
            raise
        # This capability explicitly fails closed when the existing atomic
        # transport is absent; never substitute a non-atomic PostgREST write.
        return None


_GRAMMAR_FOCUS_ERRORS = {
    status: {"model": ReadingGrammarFocusErrorResponse}
    for status in (404, 409, 503)
}


@router.get("/passages/{slug}/grammar-focus", response_model=ReadingGrammarFocusRead,
            responses=_GRAMMAR_FOCUS_ERRORS)
async def get_reading_grammar_focus(slug: str, authorization: str | None = Header(None)):
    await require_admin(authorization)
    try:
        return await read_focus(_grammar_focus_engine(), slug)
    except ReadingGrammarFocusError as exc:
        raise HTTPException(exc.status_code, exc.as_detail()) from exc


class _BoundedGrammarFocusRoute(APIRoute):
    """Check the original JSON byte size before FastAPI decodes this PATCH."""
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded(request: Request):
            if len(await request.body()) > MAX_REQUEST_BYTES:
                return JSONResponse(status_code=422, content={"detail": [{
                    "loc": ["body"], "type": "payload_too_large",
                    "msg": "Grammar Focus request exceeds 256KiB UTF-8 JSON.",
                }]})
            return await handler(request)

        return bounded


async def patch_reading_grammar_focus(
    slug: str, body: ReadingGrammarFocusEditRequest,
    authorization: str | None = Header(None),
):
    admin = await require_admin(authorization)
    try:
        return await edit_focus(_grammar_focus_engine(), slug, admin["id"], body)
    except ReadingGrammarFocusError as exc:
        raise HTTPException(exc.status_code, exc.as_detail()) from exc


router.add_api_route(
    "/passages/{slug}/grammar-focus", patch_reading_grammar_focus,
    methods=["PATCH"], response_model=ReadingGrammarFocusEditResult,
    responses=_GRAMMAR_FOCUS_ERRORS, route_class_override=_BoundedGrammarFocusRoute,
)


def _check_image_url_reachable(url: str, timeout_s: float = 3.0) -> list[str]:
    """Audit 2026-07-17 — HEAD-check một image_url ngoài (Cloudinary dán tay,
    không được app quản lý). Trả list warning string (rỗng = OK). Fail-soft:
    lỗi mạng/timeout → warning "không kiểm tra được", KHÔNG raise — check này
    chỉ chạy ở dry-run preview và không được phép chặn import.

    Quét định kỳ toàn corpus: scripts/check_reading_image_links.py.
    """
    import httpx

    try:
        resp = httpx.head(url, timeout=timeout_s, follow_redirects=True)
        if resp.status_code == 405:  # host không hỗ trợ HEAD → thử GET nhẹ
            resp = httpx.get(url, timeout=timeout_s, follow_redirects=True,
                             headers={"Range": "bytes=0-0"})
        if resp.status_code >= 400:
            return [f"image_url trả HTTP {resp.status_code} — ảnh có thể đã chết: {url}"]
        return []
    except Exception as exc:  # noqa: BLE001 — fail-soft by design
        return [f"Không kiểm tra được image_url ({type(exc).__name__}) — xác minh tay: {url}"]


def _normalise_l3_test_row(r: dict) -> dict:
    """A reading_tests row → the shared admin-list row shape (slug = test_id,
    difficulty_level ← module, skill_focus ← '60 phút · 40 câu' summary). The
    frontend renders ONE row per L3 test with full preview/edit/delete actions
    (l3-action-consistency), so test_id is the canonical identity everywhere."""
    mins = r.get("time_limit_minutes")
    tot = r.get("total_questions")
    summary = " · ".join(filter(None, [
        f"{mins} phút" if mins else None,
        f"{tot} câu" if tot else None,
    ]))
    metadata = r.get("metadata") if isinstance(r.get("metadata"), dict) else {}
    content_audit = metadata.get("content_audit")
    content_audit = content_audit if isinstance(content_audit, dict) else {}
    return {
        "id":               r.get("id"),
        "slug":             r.get("test_id"),
        "library":          "l3_test",
        "title":            r.get("title"),
        "status":           r.get("status"),
        "difficulty_level": r.get("module"),
        "skill_focus":      summary,
        "topic_tags":       [],
        "exam_only":        bool(r.get("exam_only")),
        "is_public":        (bool(r.get("is_public"))
                             if "is_public" in r
                             else not bool(r.get("exam_only"))),
        "updated_at":       r.get("updated_at"),
        "created_at":       r.get("created_at"),
        # reading-access-tracking F1 — surface lock state for the admin row
        # action (never the password itself).
        "locked":           bool((metadata.get("access") or {}).get("locked")),
        # reading-access-tracking B2 — surface share-link state for the admin
        # row "🔗 Link" control: whether a link is active + its (non-secret)
        # expiry. The token itself is NEVER surfaced here (it is the access
        # grant — shown only once at generate time, like the F1 password).
        "share_active":     bool((metadata.get("share") or {}).get("token")),
        "share_expires_at": (metadata.get("share") or {}).get("expires_at"),
        # Manual/source audit is deliberately distinct from published status.
        # It is canonical metadata shared with Listening and survives re-import
        # only when the importer preserves the test metadata intentionally.
        "content_audit_status": content_audit.get("status"),
        "content_audited_at":   content_audit.get("audited_at"),
    }


def _exact_count(result, source: str) -> int:
    count = getattr(result, "count", None)
    if not isinstance(count, int) or count < 0:
        logger.error("admin Reading list missing exact count: %s", source)
        raise HTTPException(503, "Không xác minh được tổng nội dung Reading.")
    return count


def _apply_reading_status_filter(query, status: str | None):
    if status == "active":
        return query.neq("status", "archived")
    if status:
        return query.eq("status", status)
    return query


def _l3_test_rows(
    status: str | None,
    last_index: int,
    *,
    include_exam_copies: bool = True,
    exam_copies_only: bool = False,
) -> tuple[list[dict], int]:
    """All L3 tests, normalised — for splicing into the 'Tất cả' view so L3
    shows as test rows, not raw passages (l3-action-consistency)."""
    from services.content_versions import (
        NON_CURRENT_URL_LIMIT,
        exclude_non_current_query,
        fetch_non_current_entity_ids,
        fetch_page_excluding_non_current,
    )

    non_current_ids = (
        fetch_non_current_entity_ids(supabase_admin, "reading_test")
        if not include_exam_copies and not exam_copies_only and status != "archived"
        else set()
    )

    def _build_page(start: int, end: int):
        q = (
            supabase_admin.table("reading_tests")
            .select(
                "id,test_id,title,module,time_limit_minutes,passage_count,"
                "total_questions,band_target,status,updated_at,created_at,metadata,"
                "exam_only,is_public",
                count="exact",
            )
            .order("updated_at", desc=True, nullsfirst=False)
            .order("id", desc=True)
            .range(start, end)
        )
        q = _apply_reading_status_filter(q, status)
        q = apply_exam_copy_filter(
            q,
            include_exam_copies=include_exam_copies,
            exam_copies_only=exam_copies_only,
        )
        return q

    if len(non_current_ids) > NON_CURRENT_URL_LIMIT:
        batch, total = fetch_page_excluding_non_current(
            _build_page, non_current_ids, offset=0, limit=last_index + 1,
            source_name="reading_tests",
        )
        return [_normalise_l3_test_row(r) for r in batch], total

    # Bug 6: preserve page-by-page loop even when <= 100 non-current IDs so PostgREST
    # never caps reading_tests at 1,000 rows.
    rows: list[dict] = []
    total: int | None = None
    for start in range(0, last_index + 1, _LIST_PAGE_SIZE):
        q = _build_page(start, min(last_index, start + _LIST_PAGE_SIZE - 1))
        q = exclude_non_current_query(q, non_current_ids)
        result = q.execute()
        page_total = _exact_count(result, "reading_tests")
        if total is not None and page_total != total:
            raise HTTPException(503, "Thư viện Reading thay đổi trong lúc phân trang; hãy tải lại.")
        total = page_total
        batch = result.data or []
        rows.extend(_normalise_l3_test_row(r) for r in batch)
        if len(batch) < min(_LIST_PAGE_SIZE, last_index - start + 1):
            break
    return rows, (total if total is not None else 0)


@router.get("")
async def list_reading_content(
    library: str | None = Query(default=None),
    status: str | None = Query(default=None),
    identity: str | None = Query(default=None, min_length=1, max_length=240),
    include_exam_copies: bool = Query(default=True),
    exam_copies_only: bool = Query(default=False),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(None),
):
    """Admin list across reading_passages OR reading_tests (Sprint 20.3 →
    Sprint 20.8). Returns all rows regardless of publish state (distinct from
    the student endpoints, which filter status='published'). Optional library +
    status filters. Light fields only — clients fetch the body via re-import or
    a future detail endpoint.

    Sprint 20.8 A4: when library='l3_test', the listing switches to the
    reading_tests table (one row per uploaded test, not three rows per test
    via reading_passages). This matches the import unit (one .md upload = one
    test_id) and gives a coherent admin view. Output rows share a normalised
    shape with the L1/L2 case so the frontend's list template stays uniform.
    """
    await require_admin(authorization)

    if not isinstance(include_exam_copies, bool):
        include_exam_copies = True
    if not isinstance(exam_copies_only, bool):
        exam_copies_only = False
    if exam_copies_only and not include_exam_copies:
        raise HTTPException(422, "exam_copies_only cannot be combined with include_exam_copies=false")
    if library is not None and library not in _LIBRARIES:
        raise HTTPException(422, f"library must be one of {sorted(_LIBRARIES)}")
    if status is not None and status not in _STATUSES:
        raise HTTPException(422, f"status must be one of {sorted(_STATUSES)}")
    if identity is not None and library is None:
        raise HTTPException(422, "identity requires a library")

    # ── "L3 Full Test" tab → one row per test (reading_tests) ──────────
    if library == "l3_test":
        def _build_l3_page(start: int, end: int):
            q = (
                supabase_admin.table("reading_tests")
                .select(
                    "id,test_id,title,module,time_limit_minutes,passage_count,"
                    # Visibility drives the public/hidden control in the admin list.
                    "total_questions,band_target,status,updated_at,created_at,metadata,"
                    "exam_only,is_public",
                    count="exact",
                )
                .order("updated_at", desc=True, nullsfirst=False)
                .order("id", desc=True)
                .range(start, end)
            )
            if identity:
                q = q.eq("test_id", identity)
            q = _apply_reading_status_filter(q, status)
            q = apply_exam_copy_filter(
                q,
                include_exam_copies=include_exam_copies,
                exam_copies_only=exam_copies_only,
            )
            return q

        from services.content_versions import fetch_non_current_entity_ids, fetch_page_excluding_non_current

        non_current_ids: set[str] = set()
        if not include_exam_copies and not exam_copies_only and status != "archived":
            non_current_ids = await asyncio.to_thread(
                fetch_non_current_entity_ids, supabase_admin, "reading_test"
            )

        items, total = await asyncio.to_thread(
            fetch_page_excluding_non_current,
            _build_l3_page,
            non_current_ids,
            offset=offset,
            limit=limit,
            source_name="reading_tests",
        )
        return {
            "items":  [_normalise_l3_test_row(r) for r in items],
            "total":  total,
            "limit":  limit,
            "offset": offset,
        }

    # ── L1 / L2 explicit tab → just those passages ─────────────────────
    if library in ("l1_vocab", "l2_skill"):
        if exam_copies_only:
            return {"items": [], "total": 0, "limit": limit, "offset": offset}
        q = (
            supabase_admin.table("reading_passages")
            .select(
                "id,slug,library,title,status,difficulty_level,skill_focus,"
                "topic_tags,updated_at,created_at",
                count="exact",
            )
            .order("updated_at", desc=True, nullsfirst=False)
            .order("id", desc=True)
            .range(offset, offset + limit - 1)
            .eq("library", library)
        )
        if identity:
            q = q.eq("slug", identity)
        q = _apply_reading_status_filter(q, status)
        res = q.execute()
        return {
            "items":  res.data or [],
            "total":  _exact_count(res, "reading_passages"),
            "limit":  limit,
            "offset": offset,
        }

    # ── "Tất cả" (no library filter) → L1 + L2 passages + L3 TEST rows ──
    # l3-action-consistency: L3 appears as ONE test row per test (slug=test_id)
    # with full preview/edit/delete — NOT three raw passage rows (preview-only
    # + ambiguous to delete). Exclude l3_test passages, splice in the normalised
    # reading_tests rows, then sort by recency. A global page needs at most
    # `offset + limit` rows from each source: anything below that source-local
    # rank cannot enter the requested page. Counts remain exact and independent
    # of the bounded fetch. The old code fetched `limit` passages but every L3
    # test, then reported `len(merged)` — a plausible but incomplete total.
    fetch_count = offset + limit
    passage_items: list[dict] = []
    passage_total: int | None = 0 if exam_copies_only else None
    if not exam_copies_only:
        for start in range(0, fetch_count, _LIST_PAGE_SIZE):
            pq = (
                supabase_admin.table("reading_passages")
                .select(
                    "id,slug,library,title,status,difficulty_level,skill_focus,"
                    "topic_tags,updated_at,created_at",
                    count="exact",
                )
                .neq("library", "l3_test")
                .order("updated_at", desc=True, nullsfirst=False)
                .order("id", desc=True)
                .range(start, min(fetch_count - 1, start + _LIST_PAGE_SIZE - 1))
            )
            pq = _apply_reading_status_filter(pq, status)
            passage_result = pq.execute()
            page_total = _exact_count(passage_result, "reading_passages")
            if passage_total is not None and page_total != passage_total:
                raise HTTPException(503, "Thư viện Reading thay đổi trong lúc phân trang; hãy tải lại.")
            passage_total = page_total
            batch = passage_result.data or []
            passage_items.extend(batch)
            if len(batch) < min(_LIST_PAGE_SIZE, fetch_count - start):
                break

    test_items, test_total = _l3_test_rows(
        status,
        fetch_count - 1,
        include_exam_copies=include_exam_copies,
        exam_copies_only=exam_copies_only,
    )
    merged = list(passage_items) + test_items
    # Python's stable sort preserves each source's SQL `(updated_at, id)` order
    # within timestamp ties, while source concatenation gives a deterministic
    # passage-before-test tie-break without comparing heterogeneous id types.
    merged.sort(key=lambda r: r.get("updated_at") or "", reverse=True)
    return {
        "items":  merged[offset:offset + limit],
        "total":  (passage_total if passage_total is not None else 0) + test_total,
        "limit":  limit,
        "offset": offset,
    }




def _refuse_foreign_passage_slug(row: dict, slug: str, *, owner_test_id,
                                 require_owner: bool = False) -> None:
    """Báo cáo săn lỗi B1-12 / B1-13: `reading_passages.slug` là khoá duy nhất
    toàn bảng, nên "upsert theo slug" mà không xét chủ sẽ ghi đè passage của
    đề KHÁC (L3) hoặc của bài L1/L2, rồi bước thay câu hỏi xoá sạch câu hỏi
    của nó. Chỉ cho ghi đè passage thuộc đúng chủ: L1/L2 (owner None) chỉ đè
    passage không thuộc đề nào; L3 chỉ đè passage của chính đề đó.
    """
    current = row.get("test_id")
    # L3 (require_owner): chỉ được cập nhật slug có sẵn khi đề đích ĐÃ tồn tại
    # và đúng là chủ hiện tại. Đề L3 mới (owner None) gặp slug của bài L1/L2
    # (test_id NULL) KHÔNG được coi là "cùng chủ" (HOLD #2702).
    foreign = (
        owner_test_id is None or current is None or str(current) != str(owner_test_id)
    ) if require_owner else str(current or "") != str(owner_test_id or "")
    if foreign:
        where = f"đề {current}" if current else "một bài đọc lẻ (L1/L2)"
        raise HTTPException(
            409,
            f"Slug '{clip_user_value(slug)}' đã được dùng cho {clip_user_value(where)}. "
            "Đổi slug trong file rồi nhập lại.",
        )


def _l3_slug_preflight(test_id: str, slugs: list) -> tuple:
    """Đọc chủ test (theo test_id) và các passage đang giữ những slug này."""
    owner = (
        supabase_admin.table("reading_tests")
        .select("id")
        .eq("test_id", test_id)
        .limit(1)
        .execute()
    )
    owner_uuid = owner.data[0]["id"] if owner.data else None
    clashes = (
        supabase_admin.table("reading_passages")
        .select("id, slug, test_id")
        .in_("slug", slugs)
        .execute()
    ).data if slugs else []
    return owner_uuid, clashes or []

def _reading_passage_dup_warnings(parsed) -> list[str]:
    from services.content_duplicate_check import READ_ERROR_WARNING, check_reading_passage_duplicates

    try:
        _matches, warnings = check_reading_passage_duplicates(
            supabase_admin,
            slug=getattr(parsed, "slug", None) or "",
            title=getattr(parsed, "title", None) or "",
            body_markdown=getattr(parsed, "body_markdown", None) or "",
        )
        return warnings
    except Exception as exc:  # noqa: BLE001
        logger.warning("[dup-check] reading passage check failed: %s", type(exc).__name__)
        return [READ_ERROR_WARNING]


def _reading_test_dup_warnings(parsed) -> list[str]:
    from services.content_duplicate_check import READ_ERROR_WARNING, check_reading_test_duplicates

    try:
        _matches, warnings = check_reading_test_duplicates(
            supabase_admin,
            test_id=getattr(parsed, "test_id", None) or "",
            title=getattr(parsed, "title", None) or "",
            passages=list(getattr(parsed, "passages", None) or []),
        )
        return warnings
    except Exception as exc:  # noqa: BLE001
        logger.warning("[dup-check] reading test check failed: %s", type(exc).__name__)
        return [READ_ERROR_WARNING]


@router.post("/import")
async def import_reading_content(
    file: UploadFile = File(...),
    dry_run: bool = Query(default=True),
    confirm_unlock: bool = Query(default=False),
    authorization: str | None = Header(None),
):
    """Parse an uploaded `.md` file, validate, and (when dry_run=false + no
    errors) upsert into the appropriate tables.

    Dispatches by content_type:
      • reading_passage_l1 / reading_skill_exercise → reading_passages
        (+ reading_questions) — L1/L2 path, idempotent by slug.
      • reading_full_test → reading_tests + 3 reading_passages
        (library='l3_test') + reading_questions — L3 path (Sprint 20.5),
        idempotent by test_id (test row) + slug (each passage).

    Response: { parsed_data, validation_errors, dry_run, committed_id,
    action }. dry_run (default true) and any validation error both
    short-circuit before touching the DB."""
    admin = await require_admin(authorization)

    raw = await file.read()
    text = raw.decode("utf-8", errors="replace")

    # Peek the content_type once before committing to a parser. Frontmatter
    # parse errors short-circuit the same way for both L1/L2 and L3.
    try:
        fm, _body = _split_frontmatter(text)
    except FrontmatterError as exc:
        return {
            "parsed_data": None,
            "validation_errors": [{"field": "frontmatter", "message": str(exc)}],
            "dry_run": dry_run,
            "committed_id": None,
            "action": None,
        }

    if fm.get("content_type") == "reading_full_test":
        return await _import_l3_full_test(text, dry_run, admin, confirm_unlock=confirm_unlock)

    # L1 / L2 path (unchanged Sprint 20.1/20.3 logic below).
    try:
        parsed = parse_reading_passage(text)
    except FrontmatterError as exc:
        return {
            "parsed_data": None,
            "validation_errors": [{"field": "frontmatter", "message": str(exc)}],
            "dry_run": dry_run,
            "committed_id": None,
            "action": None,
        }

    # Fill the effective slug for the preview + commit (only when omitted).
    if not parsed.slug:
        parsed.slug = slugify(parsed.title or "")

    errors = validate_reading_passage(parsed)
    result = {
        "parsed_data": parsed.as_preview(),
        "validation_errors": errors,
        "dry_run": dry_run,
        "committed_id": None,
        "action": None,
        "warnings": [],
    }
    if dry_run or errors:
        # Audit 2026-07-17 — HEAD-check ảnh ngoài (Cloudinary URL dán tay)
        # CHỈ ở dry-run: link chết hiện thành warning trong preview, không
        # chặn import (fail-soft cả khi mạng lỗi/timeout).
        if dry_run:
            if parsed.image_url:
                result["warnings"].extend(_check_image_url_reachable(parsed.image_url))
            result["warnings"].extend(await asyncio.to_thread(_reading_passage_dup_warnings, parsed))
        return result

    # ── Commit: upsert by slug ──
    payload = build_reading_passage_payload(parsed, parsed.slug)
    try:
        existing = (
            supabase_admin.table("reading_passages")
            .select("id, test_id, status")
            .eq("slug", parsed.slug)
            .limit(1)
            .execute()
        )
        if existing.data:
            _refuse_foreign_passage_slug(existing.data[0], parsed.slug, owner_test_id=None)
            if existing.data[0].get("status") == "archived":
                raise HTTPException(409, "Mã này là bài đã cất. Hãy dùng mã khác.")
            upd = (
                supabase_admin.table("reading_passages").update(payload)
                .eq("slug", parsed.slug).is_("test_id", "null").execute()
            )
            if not upd.data:
                # HOLD #2702: passage vừa bị gắn vào một đề giữa lúc đọc và ghi.
                raise HTTPException(
                    409,
                    f"Slug '{clip_user_value(parsed.slug)}' vừa được dùng cho một đề. Đổi slug rồi nhập lại.",
                )
            passage_id = existing.data[0]["id"]
            result["action"] = "updated"
        else:
            payload["created_by"] = admin["id"]
            r = supabase_admin.table("reading_passages").insert(payload).execute()
            if not r.data:
                raise HTTPException(500, "Không lưu được nội dung.")
            passage_id = r.data[0]["id"]
            result["action"] = "created"
        result["committed_id"] = passage_id

        # Sync the passage's comprehension questions (idempotent: replace the
        # whole set on re-import so a corrected file fully overwrites). Delete
        # then insert — snapshot existing rows first so a failed insert rolls back.
        q_rows = (
            build_reading_question_payloads(parsed.questions, passage_id)
            if parsed.questions
            else []
        )
        previous_rows = (
            await asyncio.to_thread(_fetch_passage_question_rows, passage_id)
            if result["action"] == "updated"
            else []
        )
        supabase_admin.table("reading_questions").delete().eq("passage_id", passage_id).execute()
        if q_rows:
            try:
                supabase_admin.table("reading_questions").insert(q_rows).execute()
            except Exception:
                await asyncio.to_thread(
                    _restore_passage_questions, None, passage_id, previous_rows
                )
                raise
        result["question_count"] = len(parsed.questions)
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("import_reading_content commit failed slug=%s: %s", parsed.slug, exc)
        raise HTTPException(500, "Không lưu được nội dung. Vui lòng thử lại.")

    return result


@router.post("/import-bundle")
async def import_reading_test_bundle(
    test_file: UploadFile = File(...),
    solution_file: UploadFile = File(...),
    dry_run: bool = Query(default=True),
    published: bool = Query(default=False),
    mini: bool = Query(default=False),
    confirm_unlock: bool = Query(default=False),
    authorization: str | None = Header(None),
):
    """reading-rich-test-solution (Part A) — import a TEST + SOLUTION markdown
    PAIR (the human-readable prose format). The answer keys live ONLY in the
    solution file, so both are required: the prose parser merges them into a
    ParsedReadingTest and commits through the SAME idempotent L3 path as the
    YAML import (_commit_l3_parsed). Rich per-Q solution → payload.solution; VI
    translation + extracted IMG-PROMPT blocks → reading_passages.metadata.

    dry_run=true (default) parses + validates without touching the DB."""
    admin = await require_admin(authorization)
    from services.reading_prose_import import build_parsed_reading_test_from_prose

    test_text = (await test_file.read()).decode("utf-8", errors="replace")
    sol_text = (await solution_file.read()).decode("utf-8", errors="replace")
    try:
        parsed = build_parsed_reading_test_from_prose(
            test_text, sol_text, published=published,
        )
    except ValueError as exc:
        ref = new_ref()
        logger.warning("prose-bundle validation rejected ref=%s: %s", ref, exc)
        return {
            "parsed_data":       None,
            "validation_errors": [{
                "field":   "test_id",
                "message": "Thiếu mã đề (Test ID) hợp lệ trong file đề Reading.",
                "ref":     ref,
            }],
            "dry_run":           dry_run,
            "committed_id":      None,
            "action":            None,
        }
    except Exception:                                            # noqa: BLE001
        ref = new_ref()
        logger.error("prose-bundle parse failed ref=%s", ref, exc_info=True)
        return {
            "parsed_data":       None,
            "validation_errors": [{
                "field":   "bundle",
                "message": "Không đọc được bộ đề, kiểm tra định dạng file test và solution rồi thử lại.",
                "ref":     ref,
            }],
            "dry_run":           dry_run,
            "committed_id":      None,
            "action":            None,
        }
    # Reading mini test — the toggle flags this test as 'mini' (1-passage) vs
    # 'full' in the reading_tests.test_type column (mig 158), the field the
    # student list endpoint segregates on. The prose pipeline is otherwise
    # identical.
    result = await _commit_l3_parsed(
        parsed, dry_run, admin, test_type=("mini" if mini else "full"),
        confirm_unlock=confirm_unlock,
    )
    # bundle-import-ui — surface what the prose parse extracted so the admin
    # dry-run preview can confirm fidelity (translation + IMG-PROMPT + rich
    # solution aren't in the generic as_preview()).
    result["bundle_summary"] = {
        "passages_with_translation": sum(
            1 for p in parsed.passages if p.get("translation_vi")),
        "img_prompt_blocks": sum(
            len(p.get("img_prompts") or []) for p in parsed.passages),
        "questions_with_solution": sum(
            1 for p in parsed.passages for q in (p.get("questions") or [])
            if q.get("solution")),
    }
    # W-0 — surface non-fatal parse warnings (dropped rows / unmapped labels)
    # FIRST, then append duplicate-check warnings from _commit_l3_parsed (Mục 722).
    dup_warnings = list(result.get("warnings") or [])
    result["warnings"] = list(getattr(parsed, "warnings", []) or []) + dup_warnings
    return result


# ── Sprint 20.5 — L3 full-test import handler ─────────────────────────


# l3-edit-delete-block-images — diagram/flow image metadata written by the
# upload endpoint into payload.template. The authored MD never carries these,
# so an edit (re-import = delete-then-insert of questions) must SNAPSHOT and
# RESTORE them, or editing a test would silently wipe its uploaded diagrams.
# The image lives on the run's first question (first-Q-owns the block image).
_IMAGE_TEMPLATE_KEYS = (
    "image_storage_path", "image_size_bytes", "image_format",
    "image_source", "image_uploaded_at", "image_uploaded_by",
)


_QUERY_PAGE_SIZE = 1000


def _paged_select(build_query, *, page_size: int = _QUERY_PAGE_SIZE) -> list[dict]:
    """Read every page of a deterministically ordered keyset PostgREST query."""
    probe = build_query(None)
    if not hasattr(probe, "limit") or not hasattr(probe, "gt"):
        return list(probe.execute().data or [])
    rows: list[dict] = []
    last_id = None
    while True:
        batch = list(build_query(last_id).limit(page_size).execute().data or [])
        rows.extend(batch)
        if len(batch) < page_size:
            return rows
        next_id = batch[-1].get("id")
        if next_id is None or next_id == last_id:
            return rows
        last_id = next_id


def _fetch_passage_question_rows(passage_id: str) -> list[dict]:
    """Snapshot all existing reading_questions rows for a passage before
    delete-then-insert so a failed insert can restore them with original ids."""
    def _build(last_id):
        q = supabase_admin.table("reading_questions").select("*").eq("passage_id", passage_id)
        if last_id is not None and hasattr(q, "gt"):
            q = q.gt("id", last_id)
        return q.order("id") if hasattr(q, "order") else q

    return [dict(r) for r in _paged_select(_build)]


def _restore_passage_questions(
    test_id: str | None,
    passage_id: str,
    previous_rows: list[dict],
) -> None:
    """Best-effort rollback: re-insert snapshotted reading_questions rows
    preserving original ids after a post-delete insert error."""
    if not previous_rows:
        return
    try:
        supabase_admin.table("reading_questions").insert(
            [dict(r) for r in previous_rows]
        ).execute()
    except Exception as restore_exc:
        logger.error(
            "Failed to restore reading_questions after insert error test_id=%s passage_id=%s: %s",
            test_id,
            passage_id,
            restore_exc,
        )


def _count_active_reading_attempts(test_id: str) -> int:
    """Count non-expired standalone in_progress attempts blocking L3 re-import."""
    from routers.reading_student import _submit_deadline_passed
    from services.active_player_lifecycle import is_resume_active

    test_res = (
        supabase_admin.table("reading_tests")
        .select("id,time_limit_minutes")
        .eq("test_id", test_id)
        .limit(1)
        .execute()
    )
    if not test_res.data:
        return 0
    test_row = test_res.data[0]
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()

    def _build(last_id):
        q = (
            supabase_admin.table("reading_test_attempts")
            .select("id,status,started_at,resume_expires_at,sitting_id")
            .eq("test_id", test_row["id"])
            .eq("status", "in_progress")
            .is_("sitting_id", "null")
        )
        if hasattr(q, "gt"):
            q = q.gt("resume_expires_at", now_iso)
            if last_id is not None:
                q = q.gt("id", last_id)
        if hasattr(q, "order"):
            q = q.order("id")
        return q

    attempts = _paged_select(_build)
    return sum(
        1
        for attempt in attempts
        if not attempt.get("sitting_id")
        and is_resume_active(attempt, now=now)
        and not _submit_deadline_passed(attempt, test_row, now=now)
    )


def _extract_question_images(rows: list[dict]) -> dict:
    """q_num → preserved payload.template image_* keys extracted from rows."""
    snap: dict = {}
    for r in rows:
        template = ((r.get("payload") or {}).get("template")) or {}
        img = {k: template[k] for k in _IMAGE_TEMPLATE_KEYS if k in template}
        if img:
            snap[r.get("q_num")] = img
    return snap


def _snapshot_question_images(passage_id: str) -> dict:
    """q_num → preserved payload.template image_* keys for a passage's existing
    questions (so a re-import keeps admin-uploaded diagram/flow images)."""
    try:
        rows = (
            supabase_admin.table("reading_questions")
            .select("q_num,payload")
            .eq("passage_id", passage_id)
            .execute()
            .data
        ) or []
    except Exception:                                            # pragma: no cover
        return {}
    return _extract_question_images(rows)


def _restore_question_images(q_rows: list[dict], preserved: dict) -> None:
    """In-place: re-merge preserved image_* keys into the new rows' payload.
    template, matched by q_num."""
    for row in q_rows:
        img = preserved.get(row.get("q_num"))
        if not img:
            continue
        payload = dict(row.get("payload") or {})
        template = dict(payload.get("template") or {})
        template.update(img)
        payload["template"] = template
        row["payload"] = payload


async def _import_l3_full_test(
    text: str,
    dry_run: bool,
    admin: dict,
    *,
    confirm_unlock: bool = False,
) -> dict:
    """Commit an L3 full-test: one reading_tests row + 1..3 reading_passages
    rows + their reading_questions. Idempotent by test_id (test row) and by
    slug (each passage). Re-import REPLACES the question set for each
    passage (delete-then-insert) AND reconciles passages removed from the
    source file (Sprint 20.9 D1 — Codex audit P1-1): any reading_passages
    row attached to this test_id whose slug is not in the new payload is
    DELETED before the upsert step, so re-uploading a corrected file leaves
    no orphan rows. The FK on reading_questions is ON DELETE CASCADE, so
    the orphaned questions clean themselves up.

    The supabase-py client doesn't expose transactions over REST, so the
    sequence runs best-effort sequential. A failure mid-way is logged and
    surfaces as a 500 — the residual partial-state risk is documented in
    reading_content_format_v2.md §10 (quirk #8) and §11/P1-4; an admin
    re-import keys by test_id + slug + the new reconciliation step, so a
    second commit converges the state."""
    return await _commit_l3_parsed(
        parse_reading_test(text), dry_run, admin, confirm_unlock=confirm_unlock
    )


def _lookup_existing_l3_time_limit(test_id: str) -> int | None:
    """Best-effort read of existing reading_tests.time_limit_minutes for dry-run
    preview parity when re-importing with omitted duration."""
    try:
        res = (
            supabase_admin.table("reading_tests")
            .select("time_limit_minutes")
            .eq("test_id", test_id)
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None)
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            return None
        limit = rows[0].get("time_limit_minutes")
        if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0:
            return limit
    except Exception:
        return None
    return None


def _lookup_l3_test_identity_and_status(test_id: str) -> tuple[str | None, str | None]:
    """Read existing reading_tests (id, status) before any write (mục 730 · D-867).

    Deliberately does NOT swallow errors: a failed status check on commit must
    abort with 500 instead of risking overwriting an archived historical paper.
    """
    res = (
        supabase_admin.table("reading_tests")
        .select("id,status")
        .eq("test_id", test_id)
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None)
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return None, None
    row_id = rows[0].get("id")
    status = rows[0].get("status")
    return (
        str(row_id) if row_id is not None else None,
        status if isinstance(status, str) else None,
    )


def _lookup_archived_replacement_code(test_uuid: str | None) -> str | None:
    """Best-effort lookup of dup_cleanup_R replacement test_id from UUID ledger keys."""
    if not test_uuid:
        return None
    try:
        res = (
            supabase_admin.table("mock_correction_release_events")
            .select("new_state")
            .eq("scope_type", "reading_test")
            .eq("scope_id", test_uuid)
            .eq("action", "dup_cleanup_R")
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None)
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            return None
        new_state = rows[0].get("new_state")
        replacement_id = (
            str(new_state.get("thay_bang") or "").strip()
            if isinstance(new_state, dict)
            else ""
        )
        if not replacement_id:
            return None
        repl_res = (
            supabase_admin.table("reading_tests")
            .select("test_id")
            .eq("id", replacement_id)
            .limit(1)
            .execute()
        )
        repl_rows = getattr(repl_res, "data", None)
        if not isinstance(repl_rows, list) or not repl_rows or not isinstance(repl_rows[0], dict):
            return None
        code = str(repl_rows[0].get("test_id") or "").strip()
        return code or None
    except Exception as exc:
        logger.warning("lookup archived replacement failed test_uuid=%s: %s", test_uuid, exc)
    return None


def _archived_test_message(test_uuid: str | None) -> str:
    replacement = _lookup_archived_replacement_code(test_uuid)
    if replacement:
        return (
            "Mã này là bản đã cất. Hãy dùng mã khác, hoặc nhập vào bản đang dùng: "
            f"{clip_user_value(replacement)}."
        )
    return "Mã này là bản đã cất. Hãy dùng mã khác."


def _load_reading_test_for_versioning(test_id: str) -> tuple[dict | None, list[dict], list[dict]]:
    """Read existing reading_tests row + passages + questions for diff/inherit."""
    res = (
        supabase_admin.table("reading_tests")
        .select("*")
        .eq("test_id", test_id)
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if not rows or not isinstance(rows[0], dict):
        return None, [], []
    test_row = dict(rows[0])
    test_uuid = str(test_row["id"])
    passages = list(
        (
            supabase_admin.table("reading_passages")
            .select("id,test_id,passage_order,title,slug,body_markdown,word_count,estimated_minutes,topic_tags,metadata,library")
            .eq("test_id", test_uuid)
            .eq("library", "l3_test")
            .execute()
            .data
        ) or []
    )
    passage_ids = [str(p["id"]) for p in passages if p.get("id")]
    questions: list[dict] = []
    if passage_ids:
        questions = list(
            (
                supabase_admin.table("reading_questions")
                .select("id,passage_id,q_num,question_type,prompt,payload,answer,skill_tag,sub_skill,explanation,order_num")
                .in_("passage_id", passage_ids)
                .execute()
                .data
            ) or []
        )
    return test_row, passages, questions


def _extract_reading_images_by_slug(
    existing_passages: list[dict],
    existing_questions: list[dict],
) -> dict[tuple[str, Any], dict]:
    """Snapshot uploaded diagram/flow images keyed by ``(passage_slug, q_num)`` (B6)."""
    pid_to_slug = {str(p["id"]): str(p.get("slug") or "") for p in existing_passages if p.get("id")}
    snap: dict[tuple[str, Any], dict] = {}
    for q in existing_questions:
        slug = pid_to_slug.get(str(q.get("passage_id")), "")
        if not slug:
            continue
        template = ((q.get("payload") or {}).get("template")) or {}
        img = {k: template[k] for k in _IMAGE_TEMPLATE_KEYS if k in template}
        if img:
            snap[(slug, q.get("q_num"))] = img
    return snap


def _apply_effective_reading_time_limit(
    test_row_payload: dict,
    existing_row: dict,
    parsed: Any,
) -> int | None:
    """Keep existing ``time_limit_minutes`` when omitted on re-import (D-119 / B5)."""
    if getattr(parsed, "time_limit_minutes_explicit", False):
        return None
    existing_limit = existing_row.get("time_limit_minutes")
    if isinstance(existing_limit, int) and not isinstance(existing_limit, bool) and existing_limit > 0:
        test_row_payload["time_limit_minutes"] = existing_limit
        return existing_limit
    return None


def _persist_reading_replacement_draft(
    plan: dict,
    admin: dict,
    existing_row: dict,
    *,
    existing_passages: list[dict] | None = None,
    existing_questions: list[dict] | None = None,
    test_type: str | None = None,
    time_limit_minutes_explicit: bool = False,
) -> tuple[str, int, list[str]]:
    """Create a replacement draft inheriting course_level, cohorts, and access flags.

    Written BEFORE calling ``fn_replace_content_version`` (Rule 5 & Rule 6):
    - Preserves ``time_limit_minutes`` when omitted and ``test_type`` when None (B5).
    - Preserves uploaded question images matched by ``(slug, q_num)`` and reports
      unmatched images in ``image_warnings`` (B6).
    - Inherits ``course_level``, ``is_public``, ``exam_only``, ``public_practice_enabled``
      and ``exam_content_cohorts``.
    - Forces ``web_explanation_mode = 'disabled'`` (never auto-copies explanations).
    - NEVER copies ``metadata.access`` password lock or share tokens (D2).
    - Rolls back the entire draft on any mid-write failure (C3).
    """
    from services.content_versions import (
        build_inherit_policy_fields,
        copy_exam_content_cohorts,
        delete_reading_draft_cascade,
    )

    short = str(uuid.uuid4())[:8]
    base_code = str(plan["test_row"].get("test_id") or existing_row.get("test_id") or "READING")
    draft_code = f"{base_code}-DRAFT-{short}"

    draft_payload = dict(plan["test_row"])
    draft_payload["test_id"] = draft_code
    draft_payload["status"] = "draft"
    draft_payload["created_by"] = admin["id"]
    if not time_limit_minutes_explicit:
        existing_limit = existing_row.get("time_limit_minutes")
        if isinstance(existing_limit, int) and not isinstance(existing_limit, bool) and existing_limit > 0:
            draft_payload["time_limit_minutes"] = existing_limit
    if test_type is not None:
        draft_payload["test_type"] = test_type
    elif existing_row.get("test_type") is not None:
        draft_payload["test_type"] = existing_row.get("test_type")
    # Preserve existing metadata WITHOUT password lock (`access`) or share token (D2).
    base_meta = dict(existing_row.get("metadata") or {})
    if isinstance(draft_payload.get("metadata"), dict):
        base_meta.update(draft_payload["metadata"])
    base_meta.pop("access", None)
    base_meta.pop("lock", None)
    base_meta.pop("share", None)
    base_meta["replaces_entity_id"] = str(existing_row["id"])
    base_meta["replace_pending"] = True
    draft_payload["metadata"] = base_meta
    draft_payload.update(build_inherit_policy_fields(existing_row))

    inserted = supabase_admin.table("reading_tests").insert(draft_payload).execute()
    if not getattr(inserted, "data", None):
        raise HTTPException(500, "Không lưu được bản nháp thay thế.")
    draft_id = str(inserted.data[0]["id"])

    img_snap = _extract_reading_images_by_slug(existing_passages or [], existing_questions or [])
    matched_img_keys: set[tuple[str, Any]] = set()
    image_warnings: list[str] = []

    try:
        copy_exam_content_cohorts(supabase_admin, "reading", str(existing_row["id"]), draft_id)

        slug_map: dict[str, str] = {}
        for prow in plan["passage_rows"]:
            orig_slug = str(prow.get("slug") or "")
            draft_slug = f"{orig_slug}-draft-{short}" if orig_slug else f"p-{short}"
            p_payload = dict(prow)
            p_payload["test_id"] = draft_id
            p_payload["slug"] = draft_slug
            p_payload["created_by"] = admin["id"]
            pr = supabase_admin.table("reading_passages").insert(p_payload).execute()
            if not getattr(pr, "data", None):
                raise HTTPException(500, "Không lưu được passage cho bản nháp thay thế.")
            slug_map[orig_slug] = str(pr.data[0]["id"])

        total_qs = 0
        for orig_slug, q_rows_partial in plan["passage_questions"]:
            slug_key = str(orig_slug)
            pid = slug_map.get(slug_key)
            if not pid or not q_rows_partial:
                continue
            q_rows = [dict(r, passage_id=pid) for r in q_rows_partial]
            for row in q_rows:
                img_key = (slug_key, row.get("q_num"))
                img = img_snap.get(img_key)
                if img:
                    payload = dict(row.get("payload") or {})
                    template = dict(payload.get("template") or {})
                    template.update(img)
                    payload["template"] = template
                    row["payload"] = payload
                    matched_img_keys.add(img_key)
            supabase_admin.table("reading_questions").insert(q_rows).execute()
            total_qs += len(q_rows)
    except Exception:
        delete_reading_draft_cascade(supabase_admin, draft_id)
        raise

    unmatched_keys = sorted(set(img_snap) - matched_img_keys, key=lambda k: (k[0], str(k[1])))
    if unmatched_keys:
        labels = ", ".join(f"{s} Q{q}" for s, q in unmatched_keys)
        image_warnings.append(
            f"Không khớp được ảnh câu hỏi từ bản cũ sang bản mới cho: {labels} — hãy kiểm tra và tải lại ảnh nếu cần."
        )
    return draft_id, total_qs, image_warnings


def _resolve_reading_test_uuid(test_id_or_uuid: str) -> dict:
    from services.content_versions import parse_uuid_or_none

    res = (
        supabase_admin.table("reading_tests")
        .select("id,test_id,title,status")
        .eq("test_id", test_id_or_uuid)
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if not rows:
        parsed_uuid = parse_uuid_or_none(test_id_or_uuid)
        if parsed_uuid is not None:
            res = (
                supabase_admin.table("reading_tests")
                .select("id,test_id,title,status")
                .eq("id", parsed_uuid)
                .limit(1)
                .execute()
            )
            rows = getattr(res, "data", None) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy đề đọc.")
    return dict(rows[0])


async def _commit_l3_parsed(
    parsed,
    dry_run: bool,
    admin: dict,
    test_type: str | None = None,
    *,
    confirm_unlock: bool = False,
) -> dict:
    """Commit a pre-parsed ParsedReadingTest. Shared by the strict-YAML import
    (_import_l3_full_test) and the reading-rich-test-solution prose-bundle
    import, so both go through the SAME idempotent test_id/slug upsert +
    image-preserving question replace."""
    errors = validate_reading_test(parsed)
    result = {
        "parsed_data":       parsed.as_preview(),
        "validation_errors": errors,
        "dry_run":           dry_run,
        "committed_id":      None,
        "action":            None,
        "warnings":          [],
    }
    if dry_run or errors:
        if dry_run and not errors:
            if parsed.test_id:
                try:
                    existing_id, existing_status = await asyncio.to_thread(
                        _lookup_l3_test_identity_and_status, parsed.test_id
                    )
                except Exception as exc:
                    logger.warning(
                        "dry-run reading status check failed test_id=%s: %s",
                        parsed.test_id, exc,
                    )
                    existing_id, existing_status = None, None
                    result["warnings"].append("Chưa kiểm được đề đã cất hay chưa.")
                if existing_status == "archived":
                    result["warnings"].append(
                        await asyncio.to_thread(_archived_test_message, existing_id)
                    )
                elif existing_id:
                    from services.content_versions import (
                        check_paper_dependencies,
                        classify_reading_import_diff,
                        count_all_attempts,
                        count_submitted_attempts,
                        format_locked_paper_warning,
                        format_non_published_replace_error,
                        format_replace_dry_run_warning,
                        get_version_info,
                        is_reading_paper_locked,
                        should_replace_instead_of_overwrite,
                    )

                    ex_row, ex_passages, ex_questions = await asyncio.to_thread(
                        _load_reading_test_for_versioning, parsed.test_id
                    )
                    if ex_row is not None:
                        dry_plan = build_reading_test_payloads(parsed)
                        _apply_effective_reading_time_limit(dry_plan["test_row"], ex_row, parsed)
                        diff = classify_reading_import_diff(
                            ex_passages, ex_questions, dry_plan,
                            existing_test=ex_row,
                            incoming_test_type=test_type,
                        )
                        result["warnings"].extend(diff.get("warnings") or [])
                        if diff["mode"] == "identical":
                            result["warnings"].append(
                                "Nội dung giống hệt bản hiện tại — không cần ghi thêm bản mới."
                            )
                        elif diff["mode"] == "answer_key_only":
                            result["warnings"].append(
                                "Chỉ thay đổi đáp án — sẽ sửa tại chỗ và lưu lịch sử trước khi sửa (Luật 2a)."
                            )
                        elif diff["mode"] == "in_place_edit":
                            result["warnings"].append(
                                "Chỉ thay đổi lời giải/solution/đáp án — sẽ sửa tại chỗ và lưu lịch sử trước khi sửa (Luật 2)."
                            )
                        elif diff["mode"] == "unsupported_in_place":
                            total_att = await asyncio.to_thread(
                                count_all_attempts, supabase_admin, "reading_test", existing_id
                            )
                            try:
                                deps = await asyncio.to_thread(
                                    check_paper_dependencies, supabase_admin, "reading", existing_id
                                )
                            except HTTPException as exc:
                                deps = None
                                result["warnings"].append(str(exc.detail))
                            if deps is not None and should_replace_instead_of_overwrite(
                                ex_row, has_attempts=total_att > 0, has_deps=bool(deps)
                            ):
                                fields_str = ", ".join(diff.get("unsupported_fields") or [])
                                result["warnings"].append(
                                    f"Chưa thể sửa tại chỗ ({fields_str}) trên đề đang dùng — hãy dùng mã đề mới để nhập bản khác."
                                )
                        else:
                            submitted = await asyncio.to_thread(
                                count_submitted_attempts, supabase_admin, "reading_test", existing_id
                            )
                            total_att = await asyncio.to_thread(
                                count_all_attempts, supabase_admin, "reading_test", existing_id
                            )
                            try:
                                deps = await asyncio.to_thread(
                                    check_paper_dependencies, supabase_admin, "reading", existing_id
                                )
                            except HTTPException as exc:
                                deps = None
                                result["warnings"].append(str(exc.detail))
                            if deps is not None and should_replace_instead_of_overwrite(
                                ex_row, has_attempts=total_att > 0, has_deps=bool(deps)
                            ):
                                ex_status = str(ex_row.get("status") or "").strip().lower()
                                if ex_status != "published":
                                    result["warnings"].append(format_non_published_replace_error(ex_status))
                                else:
                                    v_info = await asyncio.to_thread(
                                        get_version_info, supabase_admin, "reading_test", existing_id
                                    )
                                    result["warnings"].append(
                                        format_replace_dry_run_warning(v_info["version_no"], submitted)
                                    )
                                    result["warnings"].append("Bản mới chưa có lời giải web.")
                                if is_reading_paper_locked(ex_row):
                                    result["warnings"].append(format_locked_paper_warning())
            if parsed.test_id and not getattr(parsed, "time_limit_minutes_explicit", False):
                existing_limit = await asyncio.to_thread(
                    _lookup_existing_l3_time_limit, parsed.test_id
                )
                if existing_limit is not None:
                    result["parsed_data"]["time_limit_minutes"] = existing_limit
            result["warnings"].extend(await asyncio.to_thread(_reading_test_dup_warnings, parsed))
        return result

    plan = build_reading_test_payloads(parsed)

    # Báo cáo săn lỗi B1-12: kiểm chủ của mọi slug TRƯỚC lần ghi đầu tiên, để
    # một slug trùng không để lại test đã ghi nửa chừng (bước 2a còn xoá
    # passage).
    slugs = [r.get("slug") for r in plan["passage_rows"] if r.get("slug")]
    try:
        owner_uuid, clashes = await asyncio.to_thread(_l3_slug_preflight, parsed.test_id, slugs)
    except Exception as exc:
        logger.error("import_reading_content L3 slug preflight failed test_id=%s: %s",
                     parsed.test_id, exc)
        raise HTTPException(500, "Không kiểm được slug của test. Vui lòng thử lại.")
    for row in clashes:
        _refuse_foreign_passage_slug(row, row.get("slug"), owner_test_id=owner_uuid,
                                     require_owner=True)

    if parsed.test_id:
        try:
            existing_id, existing_status = await asyncio.to_thread(
                _lookup_l3_test_identity_and_status, parsed.test_id
            )
        except Exception as exc:
            logger.error(
                "import_reading_content L3 status check failed test_id=%s: %s",
                parsed.test_id,
                exc,
            )
            raise HTTPException(500, "Không kiểm được trạng thái của test. Vui lòng thử lại.")
        if existing_status == "archived":
            msg = await asyncio.to_thread(_archived_test_message, existing_id)
            raise HTTPException(409, msg)

    existing_version_snapshot: tuple[dict, list[dict], list[dict]] | None = None
    if parsed.test_id and existing_status is not None and existing_id is not None:
        from services.content_versions import (
            call_apply_in_place_edit,
            call_replace_content_version,
            check_paper_dependencies,
            classify_reading_import_diff,
            count_all_attempts,
            delete_reading_draft_cascade,
            find_unused_pending_drafts,
            format_locked_paper_warning,
            format_non_published_replace_error,
            is_reading_paper_locked,
            log_content_change_before,
            should_replace_instead_of_overwrite,
            verify_draft_not_committed,
        )

        ex_row, ex_passages, ex_questions = await asyncio.to_thread(
            _load_reading_test_for_versioning, parsed.test_id
        )
        if ex_row is not None:
            existing_version_snapshot = (ex_row, ex_passages, ex_questions)
            effective_limit = _apply_effective_reading_time_limit(plan["test_row"], ex_row, parsed)
            if effective_limit is not None:
                result["parsed_data"]["time_limit_minutes"] = effective_limit
            diff = classify_reading_import_diff(
                ex_passages, ex_questions, plan,
                existing_test=ex_row,
                incoming_test_type=test_type,
            )
            result["warnings"].extend(diff.get("warnings") or [])
            if diff["mode"] == "identical":
                result["committed_id"] = existing_id
                result["action"] = "unchanged"
                return result
            if diff["mode"] in ("answer_key_only", "in_place_edit"):
                # Luật 2 / 2a (D-883): supported in-place edit runs via atomic log+update RPC.
                change_type = diff.get("change_type") or (
                    "answer_key_fix" if diff["mode"] == "answer_key_only" else "in_place_edit"
                )
                rpc_res = await asyncio.to_thread(
                    call_apply_in_place_edit,
                    supabase_admin,
                    kind="reading_test",
                    entity_id=existing_id,
                    updates=diff["updates"],
                    changed_fields=diff.get("changed_fields") or ["answer"],
                    change_type=change_type,
                    reason="import_answer_key_fix" if change_type == "answer_key_fix" else "import_in_place_edit",
                    actor_id=admin.get("id"),
                )
                result["committed_id"] = existing_id
                result["action"] = "answer_key_fixed" if change_type == "answer_key_fix" else "updated_in_place"
                result["log_id"] = rpc_res.get("log_id")
                result["updated_count"] = rpc_res.get("updated_count")
                return result
            total_att = await asyncio.to_thread(
                count_all_attempts, supabase_admin, "reading_test", existing_id
            )
            deps = await asyncio.to_thread(
                check_paper_dependencies, supabase_admin, "reading", existing_id
            )
            replace_needed = should_replace_instead_of_overwrite(
                ex_row, has_attempts=total_att > 0, has_deps=bool(deps)
            )
            # Bug 2: only block unsupported_in_place when the paper CANNOT be overwritten as an unused draft.
            if diff["mode"] == "unsupported_in_place":
                if replace_needed:
                    raise HTTPException(
                        409,
                        f"Chưa thể sửa tại chỗ ({clip_user_value(', '.join(diff.get('unsupported_fields') or []))}) "
                        "trên đề đang dùng. Đáp án, giải thích và solution Reading đã được hỗ trợ sửa tại chỗ; "
                        "với thông tin bài đọc/tiêu đề hãy dùng mã đề mới để nhập bản khác.",
                    )
            if replace_needed:
                ex_status = str(ex_row.get("status") or "").strip().lower()
                if ex_status != "published":
                    # C1: RPC 521 rejects old_not_published — fail upfront before writing a draft.
                    raise HTTPException(409, format_non_published_replace_error(ex_status))
                if is_reading_paper_locked(ex_row) and not confirm_unlock:
                    # D2: require explicit confirmation before replacing a password-locked paper.
                    raise HTTPException(409, format_locked_paper_warning())

                from services.content_versions import snapshot_draft_before_delete

                stale_drafts = await asyncio.to_thread(
                    find_unused_pending_drafts,
                    supabase_admin,
                    kind="reading_test",
                    base_code=str(plan["test_row"].get("test_id") or existing_id),
                    old_entity_id=existing_id,
                )
                draft_id, total_qs, image_warnings = await asyncio.to_thread(
                    _persist_reading_replacement_draft,
                    plan,
                    admin,
                    ex_row,
                    existing_passages=ex_passages,
                    existing_questions=ex_questions,
                    test_type=test_type,
                    time_limit_minutes_explicit=bool(getattr(parsed, "time_limit_minutes_explicit", False)),
                )

                def _retire_stale_drafts() -> list[str]:
                    retire_warnings: list[str] = []
                    for sd in stale_drafts:
                        sd_id = str(sd["id"])
                        if sd_id == draft_id:
                            continue
                        try:
                            snap = snapshot_draft_before_delete(supabase_admin, "reading_test", sd)
                            log_content_change_before(
                                supabase_admin,
                                kind="reading_test",
                                entity_id=sd_id,
                                before=snap,
                                changed_fields=["pending_draft_replaced"],
                                reason="pending_draft_replaced",
                                actor_id=admin.get("id"),
                            )
                            delete_reading_draft_cascade(supabase_admin, sd_id)
                        except Exception as retire_exc:
                            # Bug 4: never turn a committed replace into 500 or mask an original 409.
                            logger.warning(
                                "[reading] failed to retire stale pending draft %s: %s",
                                sd_id, retire_exc,
                            )
                            retire_warnings.append(
                                "Chưa dọn được bản nháp chờ cũ — có thể xoá tay sau."
                            )
                    return retire_warnings

                try:
                    rpc_res = await asyncio.to_thread(
                        call_replace_content_version,
                        supabase_admin,
                        kind="reading_test",
                        old_entity_id=existing_id,
                        new_entity_id=draft_id,
                        actor_id=admin.get("id"),
                        reason="import_replace",
                        mode="replace",
                    )
                except HTTPException as exc:
                    if exc.status_code == 409:
                        retire_warnings = await asyncio.to_thread(_retire_stale_drafts)
                        # Rule 3: keep the latest draft saved so admin sees exact blocker.
                        raise HTTPException(
                            409,
                            {
                                "message": exc.detail,
                                "draft_id": draft_id,
                                "action": "draft_saved",
                                "dependencies": deps,
                                "warnings": image_warnings + retire_warnings,
                            },
                        ) from exc
                    # C3: verify RPC didn't commit despite an error/timeout before deleting draft!
                    safe_to_delete = await asyncio.to_thread(
                        verify_draft_not_committed, supabase_admin, "reading_test", draft_id
                    )
                    if safe_to_delete is True:
                        await asyncio.to_thread(delete_reading_draft_cascade, supabase_admin, draft_id)
                    raise
                retire_warnings = await asyncio.to_thread(_retire_stale_drafts)
                result["committed_id"] = draft_id
                result["replaced_id"] = existing_id
                result["action"] = "replaced"
                result["version_no"] = rpc_res.get("new_version_no")
                result["old_code"] = rpc_res.get("old_code")
                result["question_count"] = total_qs
                result["warnings"].extend(image_warnings)
                result["warnings"].extend(retire_warnings)
                result["warnings"].append("Bản mới chưa có lời giải web.")
                return result

    if parsed.test_id:
        try:
            active_count = await asyncio.to_thread(_count_active_reading_attempts, parsed.test_id)
        except Exception as exc:
            logger.error(
                "import_reading_content L3 active-attempt check failed test_id=%s: %s",
                parsed.test_id,
                exc,
            )
            raise HTTPException(500, "Không kiểm được lượt đang làm của test. Vui lòng thử lại.")
        if active_count > 0:
            raise HTTPException(
                409,
                f"Đề đang có {active_count} người làm, hãy nhập lại sau.",
            )

    try:
        # 1) Upsert reading_tests row by test_id (TEXT UNIQUE — mig 086).
        test_existing = (
            supabase_admin.table("reading_tests")
            .select("id,time_limit_minutes")
            .eq("test_id", parsed.test_id)
            .limit(1)
            .execute()
        )
        if test_existing.data:
            existing_row = test_existing.data[0]
            # D3: log `before` snapshot before overwriting an unused draft.
            if existing_version_snapshot is not None:
                from services.content_versions import log_content_change_before

                snap_test, snap_passages, snap_questions = existing_version_snapshot
                await asyncio.to_thread(
                    log_content_change_before,
                    supabase_admin,
                    kind="reading_test",
                    entity_id=str(existing_row["id"]),
                    before={
                        "test": snap_test,
                        "passages": snap_passages,
                        "questions": snap_questions,
                    },
                    changed_fields=["draft_overwrite"],
                    reason="draft_overwrite",
                    actor_id=admin.get("id"),
                )
            update_payload = dict(plan["test_row"])
            # Preserve existing DB time_limit_minutes when re-importing with
            # omitted duration so active attempts and historical reviews keep
            # their original time limit.
            if not getattr(parsed, "time_limit_minutes_explicit", False):
                existing_limit = existing_row.get("time_limit_minutes")
                if existing_limit is not None or "time_limit_minutes" not in existing_row:
                    update_payload.pop("time_limit_minutes", None)
                if isinstance(existing_limit, int) and not isinstance(existing_limit, bool) and existing_limit > 0:
                    result["parsed_data"]["time_limit_minutes"] = existing_limit
            supabase_admin.table("reading_tests").update(update_payload).eq(
                "test_id", parsed.test_id
            ).execute()
            test_uuid = existing_row["id"]
            result["action"] = "updated"
        else:
            test_payload = dict(plan["test_row"])
            test_payload["created_by"] = admin["id"]
            r = supabase_admin.table("reading_tests").insert(test_payload).execute()
            if not r.data:
                raise HTTPException(500, "Không lưu được test.")
            test_uuid = r.data[0]["id"]
            result["action"] = "created"
        result["committed_id"] = test_uuid

        # Reading mini test — mig 158: test_type là cột thật (CHECK full|mini),
        # không stamp metadata nữa. test_type=None (YAML import, back-compat)
        # → không đụng: insert mới nhận DEFAULT 'full', re-import giữ nguyên.
        if test_type is not None:
            supabase_admin.table("reading_tests").update(
                {"test_type": test_type}
            ).eq("id", test_uuid).execute()

        # 2a) Sprint 20.9 D1 — RECONCILE removed passages. List the passages
        #     currently attached to this test, compare with the incoming slugs,
        #     and delete any that the operator removed from the source file.
        #     Their reading_questions go with them via the ON DELETE CASCADE
        #     FK in mig 086. This makes "fully overwrites" actually true in
        #     code, not just docs (audit P1-1).
        incoming_slugs = {
            prow.get("slug") for prow in plan["passage_rows"] if prow.get("slug")
        }
        existing_passages_res = (
            supabase_admin.table("reading_passages")
            .select("id,slug")
            .eq("test_id", test_uuid)
            .eq("library", "l3_test")
            .execute()
        )
        removed_slugs: list[str] = []
        for row in (existing_passages_res.data or []):
            slug = row.get("slug")
            if slug and slug not in incoming_slugs:
                supabase_admin.table("reading_passages").delete().eq(
                    "id", row["id"]
                ).execute()
                removed_slugs.append(slug)
        if removed_slugs:
            logger.info(
                "L3 import reconciled %d removed passage(s) for test_id=%s: %s",
                len(removed_slugs), parsed.test_id, removed_slugs,
            )
        result["removed_passage_slugs"] = removed_slugs

        # 2b) Upsert each passage by slug (with test_id FK = the test we just
        #     created/found). Collect the passage_id per slug so step 3 can
        #     fan questions out.
        slug_to_passage_id: dict[str, str] = {}
        for prow in plan["passage_rows"]:
            prow = dict(prow)
            prow["test_id"] = test_uuid
            slug = prow.get("slug")
            existing = (
                supabase_admin.table("reading_passages")
                .select("id, test_id")
                .eq("slug", slug)
                .limit(1)
                .execute()
            )
            if existing.data:
                # HOLD #2702: chốt đúng chủ NGAY tại lệnh ghi (không chỉ dựa
                # vào preflight) và chỉ thay câu hỏi khi lệnh ghi thật sự trúng
                # passage của đề này.
                _refuse_foreign_passage_slug(existing.data[0], slug, owner_test_id=test_uuid,
                                             require_owner=True)
                upd = supabase_admin.table("reading_passages").update(prow).eq(
                    "slug", slug
                ).eq("test_id", test_uuid).execute()
                if not upd.data:
                    raise HTTPException(
                        409,
                        f"Slug '{clip_user_value(slug)}' vừa đổi chủ trong lúc nhập. Nhập lại sau.",
                    )
                slug_to_passage_id[slug] = existing.data[0]["id"]
            else:
                prow["created_by"] = admin["id"]
                r = supabase_admin.table("reading_passages").insert(prow).execute()
                if not r.data:
                    raise HTTPException(500, f"Không lưu được passage '{slug}'.")
                slug_to_passage_id[slug] = r.data[0]["id"]

        # 3) Replace each passage's reading_questions (delete-then-insert).
        # Snapshot uploaded diagram/flow images first, restore them onto the
        # new rows by q_num — an edit/re-import must not destroy them
        # (l3-edit-delete-block-images).
        total_qs = 0
        for slug, q_rows_partial in plan["passage_questions"]:
            passage_id = slug_to_passage_id.get(slug)
            if not passage_id:
                continue
            previous_rows = await asyncio.to_thread(_fetch_passage_question_rows, passage_id)
            preserved = _extract_question_images(previous_rows)
            supabase_admin.table("reading_questions").delete().eq(
                "passage_id", passage_id
            ).execute()
            if q_rows_partial:
                q_rows = [dict(r, passage_id=passage_id) for r in q_rows_partial]
                if preserved:
                    _restore_question_images(q_rows, preserved)
                try:
                    supabase_admin.table("reading_questions").insert(q_rows).execute()
                except Exception:
                    await asyncio.to_thread(
                        _restore_passage_questions, parsed.test_id, passage_id, previous_rows
                    )
                    raise
                total_qs += len(q_rows)
        result["question_count"] = total_qs
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("import_reading_content L3 commit failed test_id=%s: %s",
                     parsed.test_id, exc)
        raise HTTPException(500, "Không lưu được test. Vui lòng thử lại.")

    return result


# ── Sprint 20.15 — L3 test admin preview + delete ──────────────────────
#
# Two test-level admin ops Andy flagged from the 20.14 dogfood:
#   GET    /admin/reading/content/tests/{test_id} — verification view
#          (full bundle WITH answer keys + explanations, any status)
#   DELETE /admin/reading/content/tests/{test_id} — attempt-safe delete
#          (hard cascade when 0 attempts, soft `status=archived` when
#          any attempt rows exist; never destroys student attempt data)
#
# Both look up by the human `test_id` text key (e.g. "AVR-READ-001") to
# match the admin list rows. The existing student detail endpoint
# (`routers/reading_student.py::get_reading_test`) is what students hit
# — it filters `status='published'` and STRIPS answer keys; the admin
# preview here filters NOTHING and includes the answer column.


def _fetch_admin_test_or_404(test_id: str) -> dict:
    """Read one reading_tests row by `test_id` (human key, TEXT UNIQUE in
    mig 086) for admin operations. 404 if absent; status filter is NOT
    applied — admins need to inspect / delete drafts + archived rows
    too. The student endpoint applies its own `status='published'` filter
    independently."""
    res = (
        supabase_admin.table("reading_tests")
        .select("id,test_id,title,module,time_limit_minutes,passage_count,"
                "total_questions,band_target,status,created_at,updated_at")
        .eq("test_id", test_id)
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, f"Reading test {clip_user_value(test_id)!r} not found.")
    return res.data[0]


@router.get("/tests/{test_id}")
async def admin_get_reading_test(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Sprint 20.15 D1 — admin verification view of an uploaded L3 test.

    Same shape as the student detail (passages + questions stamped with
    passage_order + image_url signed for diagram/flow questions) but:
      • accepts any status (draft / published / archived) — admin needs
        to preview drafts before publishing
      • the question projection INCLUDES the answer key + explanation
        columns the student fetch deliberately strips. The whole
        purpose of the admin preview is to verify the keys are right
        before students see the test, so a "leak" here IS the feature.
    """
    await require_admin(authorization)
    test = _fetch_admin_test_or_404(test_id)

    passages_res = (
        supabase_admin.table("reading_passages")
        .select("id,slug,title,body_markdown,passage_order,word_count,"
                "estimated_minutes,topic_tags,status,metadata")
        .eq("test_id", test["id"])
        .eq("library", "l3_test")
        .order("passage_order")
        .execute()
    )
    passages = passages_res.data or []
    # reading-rich Part B — surface the extracted IMG-PROMPT blocks (Part A
    # stored them in metadata.img_prompts) as a clean top-level field so the
    # admin preview can show each prompt next to its block-image upload (#374),
    # for the copy → generate-externally → upload workflow. The rest of the
    # metadata blob stays server-side.
    for p in passages:
        p["img_prompts"] = (p.pop("metadata", None) or {}).get("img_prompts") or []

    passage_ids = [p["id"] for p in passages]
    questions: list[dict] = []
    if passage_ids:
        q_res = (
            supabase_admin.table("reading_questions")
            # Admin projection INCLUDES `answer` + `explanation` — the
            # student endpoint omits these on purpose; admin preview
            # exists precisely to check them.
            .select("id,q_num,question_type,prompt,payload,answer,"
                    "explanation,skill_tag,sub_skill,order_num,passage_id")
            .in_("passage_id", passage_ids)
            .order("q_num")
            .execute()
        )
        questions = q_res.data or []

    passage_order_by_id = {p["id"]: p.get("passage_order") for p in passages}
    for q in questions:
        q["passage_order"] = passage_order_by_id.get(q.get("passage_id"))

    # Sign diagram/flow images for the preview too — admin needs to see
    # what students will see. Reuse the existing helper from the student
    # router (single source of truth for the storage-path → signed-URL
    # transform).
    from routers.reading_student import _stamp_diagram_image_urls
    _stamp_diagram_image_urls(questions)

    test["passages"] = passages
    test["questions"] = questions
    return test


@router.delete("/tests/{test_id}")
async def admin_delete_reading_test(
    test_id: str,
    authorization: str | None = Header(default=None),
):
    """Sprint 20.15 D2 — attempt-safe delete (archive only since HOLD #2702).

    The route NEVER hard-deletes. It sets `status='archived'`; passages,
    questions and attempts stay intact. Student-facing endpoints filter
    `status='published'`, so archived = invisible to new starters.

    Why no hard delete even at 0 attempts: starting an attempt
    (`reading_student._start_reading_test_attempt_sync`) reads `published`
    and INSERTs in two separate statements, and the count + cascade delete
    here are separate statements too. Without one atomic lock shared by both
    paths, a start that already passed its read could be cascade-deleted.
    Archiving loses nothing.

    Response shape is unchanged: ``{"action": "archived",
    "attempts_preserved": N}`` (N may be 0). The admin UI already renders
    `archived`.
    """
    await require_admin(authorization)
    test = _fetch_admin_test_or_404(test_id)
    test_uuid = test["id"]

    active_gives = active_exam_assignment_references(
        supabase_admin, "reading", test_uuid,
    )
    if active_gives:
        names = ", ".join(str(row.get("title") or row["id"]) for row in active_gives[:3])
        raise HTTPException(
            409,
            f"Đề đang được giao trong bài còn nhận nộp: {names}. Hãy đóng bài giao trước.",
        )

    # Count attempt rows. We use a head-style count so we don't haul
    # the rows themselves into memory; a single int back from supabase
    # is enough to branch the action.
    attempts_res = (
        supabase_admin.table("reading_test_attempts")
        .select("id", count="exact")
        .eq("test_id", test_uuid)
        .limit(1)
        .execute()
    )
    # Báo cáo săn lỗi B1-11: `count` vắng (None) KHÔNG có nghĩa là 0. Coi nó
    # là 0 thì nhánh xoá cứng chạy và FK cascade xoá luôn lượt làm của học
    # viên. Không biết chắc ⇒ đi nhánh an toàn (lưu trữ), dựa thêm vào hàng
    # trả về của `limit(1)`.
    raw_count = getattr(attempts_res, "count", None)
    rows = getattr(attempts_res, "data", None) or []
    if raw_count is not None:
        attempt_count = max(int(raw_count), len(rows))
        count_known = True
    else:
        attempt_count = len(rows)
        count_known = False

    # HOLD #2702: chỉ lưu trữ, kể cả khi đếm được 0 — xem docstring.
    (
        supabase_admin.table("reading_tests")
        .update({"status": "archived"})
        .eq("id", test_uuid)
        .execute()
    )
    logger.info(
        "[admin_reading] soft-delete (archived) test_id=%s attempts=%d count_known=%s",
        test_id, attempt_count, count_known,
    )
    return {
        "test_id":             test_id,
        "action":              "archived",
        "attempts_preserved":  attempt_count,
    }


# ── reading-access-tracking F1 — lock / unlock + password ─────────────

def _gen_test_password() -> str:
    """Access-code-style password (XXXX-XXXX), via secrets. Each lock mints a
    fresh one — the old password dies."""
    alphabet = string.ascii_uppercase + string.digits
    grp = lambda: "".join(secrets.choice(alphabet) for _ in range(4))
    return grp() + "-" + grp()


@router.post("/tests/{test_id}/exam-only")
async def admin_set_reading_exam_only(
    test_id: str,
    body: dict,
    authorization: str | None = Header(default=None),
):
    """Giữ riêng một đề đọc cho kỳ thi thử — hoặc trả nó lại thư viện.

    Mig 170 gives listening and writing a way to set the flag but left reading
    with none, so a paper imported and published for a FUTURE exam stayed in the
    student library until the moment an exam referenced it — the exact
    pre-assignment leak the flag exists to close (Codex review, PR #862).

    Keyed by the human test_id the admin list shows, like every other route
    here — an admin should never have to find a UUID.
    """
    actor = await require_admin(authorization)
    value = bool(body.get("exam_only"))
    rows = supabase_admin.table("reading_tests").select("id").eq("test_id", test_id).limit(1).execute().data or []
    if not rows:
        raise HTTPException(404, f"Không tìm thấy đề đọc '{clip_user_value(test_id)}'.")
    from services.mock_paper_policy import mutate
    row = mutate(supabase_admin, "reading", rows[0]["id"], {"exam_only": value}, actor["id"],
                 expected_revision=body.get("expected_revision"))
    return {"test_id": test_id, "exam_only": row["exam_only"], "policy_revision": row["policy_revision"]}


@router.patch("/tests/{test_id}/visibility")
async def admin_set_reading_visibility(
    test_id: str,
    body: dict,
    authorization: str | None = Header(default=None),
):
    """Set public visibility independently from mock/class assignment."""
    actor = await require_admin(authorization)
    if "is_public" not in body:
        raise HTTPException(422, "Thiếu is_public.")
    value = bool(body.get("is_public"))
    rows = supabase_admin.table("reading_tests").select("id").eq("test_id", test_id).limit(1).execute().data or []
    if not rows:
        raise HTTPException(404, f"Không tìm thấy đề đọc '{clip_user_value(test_id)}'.")
    from services.mock_paper_policy import mutate
    row = mutate(supabase_admin, "reading", rows[0]["id"], {"is_public": value}, actor["id"],
                 expected_revision=body.get("expected_revision"), overlap=body.get("overlap"))
    return {"test_id": test_id, "is_public": row["is_public"], "policy_revision": row["policy_revision"]}


@router.post("/tests/{test_id}/lock")
async def admin_lock_reading_test(
    test_id: str,
    body: dict,
    authorization: str | None = Header(default=None),
):
    """Toggle a test's password lock (for mock exams). Locking mints a NEW
    auto-generated password (regenerated every lock — the old one dies, access-
    code style) and returns it so the admin can copy + share it. Unlocking
    clears the password. The lock is enforced server-side in reading_student
    (the test bundle / start are 403'd without the matching X-Reading-Password).

    The lock config rides reading_tests.metadata.access (Pattern #15 — no
    schema change); read-modify-write preserves the rest of metadata
    (translation, img_prompts, …)."""
    admin = await require_admin(authorization)
    locked = bool((body or {}).get("locked"))

    res = (
        supabase_admin.table("reading_tests")
        .select("id,metadata").eq("test_id", test_id).limit(1).execute()
    )
    if not res.data:
        raise HTTPException(404, f"Reading test {clip_user_value(test_id)!r} not found.")
    row = res.data[0]
    metadata = dict(row.get("metadata") or {})

    if locked:
        password = _gen_test_password()
        metadata["access"] = {
            "locked":     True,
            "password":   password,
            "locked_at":  None,           # stamped by the row's updated_at
            "locked_by":  admin.get("id"),
        }
    else:
        password = None
        metadata["access"] = {"locked": False}

    supabase_admin.table("reading_tests").update(
        {"metadata": metadata}
    ).eq("id", row["id"]).execute()
    logger.info("[admin_reading] %s test_id=%s by=%s",
                "lock" if locked else "unlock", test_id, admin.get("id"))
    return {"test_id": test_id, "locked": locked, "password": password}


_SHARE_MAX_DAYS = 90
_SHARE_DEFAULT_DAYS = 7


@router.post("/tests/{test_id}/share")
async def admin_share_reading_test(
    test_id: str,
    body: dict,
    authorization: str | None = Header(default=None),
):
    """reading-access-tracking Part B — generate / rotate / revoke a shareable,
    time-limited link for a full reading test. ANYONE with a live link (incl.
    anonymous, no account) can take the test and review the solution; the link
    BYPASSES the F1 password lock (it is itself the grant).

      body = {"expires_in_days": N}  → mint a FRESH token (rotation: the old one
                                       dies instantly because the student resolve
                                       looks up by the current metadata.share.token)
      body = {"revoke": true}        → drop the share entirely (all links die)

    Config rides reading_tests.metadata.share (Pattern #15 — no schema change);
    read-modify-write preserves the rest of metadata (access/translation/…).
    The token is unguessable (secrets.token_urlsafe). The client builds the URL
    (GitHub Pages origin) from the returned token."""
    admin = await require_admin(authorization)
    body = body or {}

    res = (
        supabase_admin.table("reading_tests")
        .select("id,metadata").eq("test_id", test_id).limit(1).execute()
    )
    if not res.data:
        raise HTTPException(404, f"Reading test {clip_user_value(test_id)!r} not found.")
    row = res.data[0]
    metadata = dict(row.get("metadata") or {})

    if body.get("revoke"):
        metadata.pop("share", None)
        supabase_admin.table("reading_tests").update(
            {"metadata": metadata}
        ).eq("id", row["id"]).execute()
        logger.info("[admin_reading] share-revoke test_id=%s by=%s",
                    test_id, admin.get("id"))
        return {"test_id": test_id, "share": None}

    try:
        days = int(body.get("expires_in_days") or _SHARE_DEFAULT_DAYS)
    except (TypeError, ValueError):
        raise HTTPException(422, "expires_in_days must be an integer")
    if not (1 <= days <= _SHARE_MAX_DAYS):
        raise HTTPException(422, f"expires_in_days must be 1..{_SHARE_MAX_DAYS}")

    token = secrets.token_urlsafe(24)            # unguessable; rotation kills the old
    expires_at = (datetime.now(timezone.utc) + timedelta(days=days)).isoformat()
    metadata["share"] = {
        "token":      token,
        "expires_at": expires_at,
        "created_by": admin.get("id"),
    }
    supabase_admin.table("reading_tests").update(
        {"metadata": metadata}
    ).eq("id", row["id"]).execute()
    logger.info("[admin_reading] share-generate test_id=%s days=%s by=%s",
                test_id, days, admin.get("id"))
    return {
        "test_id":    test_id,
        "share": {
            "token":          token,
            "expires_at":     expires_at,
            "expires_in_days": days,
        },
    }


@router.delete("/passages/{slug}")
async def admin_delete_reading_passage(
    slug: str,
    authorization: str | None = Header(default=None),
):
    """admin-reading-l1-l2-actions — delete a standalone L1/L2 passage by slug.

    L1 vocab + L2 skill are *ungraded* practice: instant per-Q feedback with
    NO persistence — there is no L1/L2 attempt table (only `reading_test_
    attempts`, which references L3 tests). So unlike the L3 delete there is no
    student data to protect, and this is always a HARD delete: it removes the
    `reading_passages` row and cascades its `reading_questions` via the mig 086
    `passage_id` FK. Content is recoverable by re-importing the source `.md`.

    L3 passages are NOT deletable here — they belong to a test and must go
    through ``DELETE /tests/{test_id}`` (attempt-safe). This keeps the
    reading-admin-preview-fix (#363) separation intact: L3 = test_id path,
    L1/L2 = slug path, never crossed. An L3 slug → 409 pointing at the right
    endpoint.
    """
    await require_admin(authorization)

    res = (
        supabase_admin.table("reading_passages")
        .select("id,library,title")
        .eq("slug", slug)
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, "Reading passage not found")
    passage = res.data[0]

    if passage.get("library") not in ("l1_vocab", "l2_skill"):
        # An L3 passage row — refuse and point at the attempt-safe test delete.
        raise HTTPException(
            409,
            "L3 test passages must be deleted via the test (DELETE "
            "/admin/reading/content/tests/{test_id}), not by passage slug.",
        )

    (
        supabase_admin.table("reading_passages")
        .delete()
        .eq("id", passage["id"])
        .execute()
    )
    logger.info(
        "[admin_reading] hard-delete passage slug=%s library=%s",
        slug, passage.get("library"),
    )
    return {
        "slug":    slug,
        "library": passage.get("library"),
        "action":  "deleted",
    }


# ── Sprint 20.14f-α — Diagram / flow-chart image upload ──────────────
#
# Manual image upload for `diagram_label_completion` /
# `flow_chart_completion` questions. Standards §2A.13 + §2A.12 accept
# both ASCII art and a real image; this endpoint is the image path
# (AI-gen is Sprint 20.14f-β, deferred).
#
# Sits on a sibling router with a different URL prefix
# (`/admin/reading/questions/...`) so it doesn't pollute the
# content-import router. Both are registered in main.py.
#
# Why a separate file boundary wasn't created: the upload endpoints are
# small (~120 LOC) and share the same admin auth + supabase_admin
# client the import router already uses. Splitting into a third reading
# admin file would mean a third Mind-side index without earning the
# isolation.

questions_router = APIRouter(
    prefix="/admin/reading/questions",
    tags=["admin-reading-questions"],
)

_DIAGRAM_FLOW_TYPES = ("diagram_label_completion", "flow_chart_completion")
_SIGNED_URL_TTL_PREVIEW = 3600   # 1h — admin upload-preview round-trip


def _fetch_question_or_404(question_id: str) -> dict:
    """Read one reading_questions row. 404 if absent, 422 if its
    question_type isn't in the diagram / flow family — both upload +
    delete need to refuse non-image-bearing types up front."""
    res = (
        supabase_admin.table("reading_questions")
        .select("id, q_num, question_type, payload, passage_id")
        .eq("id", question_id)
        .limit(1)
        .execute()
    )
    if not res.data:
        raise HTTPException(404, f"Reading question {clip_user_value(question_id)} not found.")
    row = res.data[0]
    if row.get("question_type") not in _DIAGRAM_FLOW_TYPES:
        raise HTTPException(
            422,
            f"Image upload is only available for {', '.join(_DIAGRAM_FLOW_TYPES)} "
            f"questions; this question is {row.get('question_type')!r}.",
        )
    return row


def _resolve_test_id_for_question(passage_id: str) -> str:
    """Walk passage_id → reading_passages.test_id (the parent L3 test UUID)
    so the storage path bins images by test. 500 if either lookup fails —
    every diagram/flow Q must belong to an L3 passage with a non-NULL
    test_id (mig 086 NOT NULL on reading_questions.passage_id, and L3
    passages always carry test_id by Sprint 20.5 import contract)."""
    res = (
        supabase_admin.table("reading_passages")
        .select("test_id")
        .eq("id", passage_id)
        .limit(1)
        .execute()
    )
    test_id = (res.data or [{}])[0].get("test_id")
    if not test_id:
        raise HTTPException(
            500,
            f"Reading passage {passage_id} has no parent test_id; cannot "
            "scope the diagram image storage path.",
        )
    return str(test_id)


def _sign_diagram_image_url(storage_path: str | None,
                            expires_in: int = _SIGNED_URL_TTL_PREVIEW) -> str | None:
    """Best-effort signed URL for a diagram image. Returns ``None`` on
    any failure so the admin UI can degrade to a "image uploaded but
    preview unavailable" notice without a follow-up round-trip."""
    if not storage_path:
        return None
    from config import settings
    try:
        signed = supabase_admin.storage.from_(
            settings.READING_IMAGES_BUCKET,
        ).create_signed_url(storage_path, expires_in)
    except Exception as exc:                                                  # pragma: no cover
        logger.warning("[reading_image] signed URL mint failed: %s", exc)
        return None
    return (signed or {}).get("signedURL") or (signed or {}).get("signed_url")


@questions_router.post("/{question_id}/upload-diagram-image")
async def admin_upload_diagram_image(
    question_id: str,
    image_file: UploadFile = File(...),
    authorization: str | None = Header(default=None),
):
    """Sprint 20.14f-α — manual image upload for a diagram / flow-chart
    question. Mirrors the listening map-image upload (Sprint 13.5.9.3).

    Returns the updated `payload.template` bundle + a 1h signed URL so
    the admin UI can preview the image without a follow-up fetch.

    Status codes:
      • 200 — upload succeeded
      • 400 — image too small (<100 B)
      • 413 — image too large (>5 MB)
      • 415 — unsupported format (only PNG/JPG/WebP via magic-byte sniff)
      • 422 — question_type isn't diagram_label_completion /
              flow_chart_completion
      • 404 — question_id not found
      • 500 — bucket / storage error (likely deploy precondition: the
              `READING_IMAGES_BUCKET` Supabase bucket doesn't exist yet)
    """
    from services.reading_image import (
        InvalidImageError, upload_diagram_image,
    )

    admin_user = await require_admin(authorization)
    question = _fetch_question_or_404(question_id)
    test_id = _resolve_test_id_for_question(question["passage_id"])

    contents = await image_file.read()
    try:
        meta = upload_diagram_image(
            contents=contents,
            question_id=question_id,
            test_id=test_id,
            supabase=supabase_admin,
            uploaded_by=admin_user.get("id"),
        )
    except InvalidImageError as exc:
        raise HTTPException(exc.http_status, exc.detail)

    # Merge metadata into payload.template. The existing payload may
    # already carry a template (e.g. summary_text on summary_completion
    # — not applicable here, but defensive). Read-modify-write keeps
    # any unrelated template keys intact.
    payload = dict(question.get("payload") or {})
    template = dict(payload.get("template") or {})
    template.update(meta)
    payload["template"] = template

    (
        supabase_admin.table("reading_questions")
        .update({"payload": payload})
        .eq("id", question_id)
        .execute()
    )

    logger.info(
        "[reading_image] upload q=%s size=%d fmt=%s by=%s",
        question_id, meta["image_size_bytes"], meta["image_format"],
        admin_user.get("id"),
    )

    return {
        "question_id":        question_id,
        "image_storage_path": meta["image_storage_path"],
        "image_size_bytes":   meta["image_size_bytes"],
        "image_format":       meta["image_format"],
        "image_source":       meta["image_source"],
        "image_uploaded_at":  meta["image_uploaded_at"],
        "signed_url":         _sign_diagram_image_url(meta["image_storage_path"]),
    }


@questions_router.delete("/{question_id}/diagram-image")
async def admin_delete_diagram_image(
    question_id: str,
    authorization: str | None = Header(default=None),
):
    """Sprint 20.14f-α — remove the diagram image so the admin can
    re-upload (e.g. after a new render). Both the Storage object and
    the `payload.template.image_*` metadata are cleared.

    Status codes:
      • 200 — deleted (or no-op if no image was present)
      • 404 — question_id not found
      • 422 — wrong question_type
    """
    from config import settings

    admin_user = await require_admin(authorization)
    question = _fetch_question_or_404(question_id)

    payload = dict(question.get("payload") or {})
    template = dict(payload.get("template") or {})
    storage_path = template.get("image_storage_path")

    if storage_path:
        try:
            supabase_admin.storage.from_(
                settings.READING_IMAGES_BUCKET,
            ).remove([storage_path])
        except Exception as exc:                                              # pragma: no cover
            logger.warning(
                "[reading_image] delete bytes failed q=%s path=%s: %s",
                question_id, storage_path, exc,
            )
            # Continue — clearing the row metadata is the primary
            # source of truth, the stale bytes can be reaped later.

    # Strip every image_* key from template; keep unrelated template
    # fields (e.g. a future summary_text) intact.
    for k in ("image_storage_path", "image_size_bytes", "image_format",
              "image_source", "image_uploaded_at", "image_uploaded_by"):
        template.pop(k, None)
    if template:
        payload["template"] = template
    else:
        payload.pop("template", None)

    (
        supabase_admin.table("reading_questions")
        .update({"payload": payload})
        .eq("id", question_id)
        .execute()
    )

    logger.info(
        "[reading_image] delete q=%s by=%s",
        question_id, admin_user.get("id"),
    )

    return {"question_id": question_id, "deleted": bool(storage_path)}


@router.get("/tests/{test_uuid}/preview")
async def admin_preview_reading_test(
    test_uuid: str,
    authorization: str | None = Header(default=None),
):
    """Xem trước một đề đọc bằng ĐÚNG giao diện chữa bài của học viên.

    Đợt 2 (mig 170). Reuses _assemble_reading_review byte for byte rather than
    rendering a second admin-only view — a preview that renders differently from
    the student page is not a preview.

    Deliberately the CHỮA BÀI shape, not the exam shape: verifying a paper needs
    the questions AND the answers AND the explanations, which is exactly what
    the review payload carries and the exam payload strips.

    Creates NOTHING — the synthetic attempt never touches the database, so this
    consumes no attempt and leaves no trace in anyone's history.
    """
    from services import reading_test_grader as grader

    await require_admin(authorization)

    # Keyed by the HUMAN test_id first — that is the canonical identity across
    # this whole admin surface (_normalise_l3_test_row sets slug = test_id, and
    # the admin list links by it). Keying only on the internal UUID made the
    # advertised preview 404 from every link the admin list produces
    # (Codex review, PR #863). A UUID is still accepted so either link works;
    # test_id is TEXT UNIQUE and id is UUID, so the two can never collide.
    test_res = (
        supabase_admin.table("reading_tests").select("id,module")
        .eq("test_id", test_uuid).limit(1).execute()
    )
    if not test_res.data:
        test_res = (
            supabase_admin.table("reading_tests").select("id,module")
            .eq("id", test_uuid).limit(1).execute()
        )
    if not test_res.data:
        raise HTTPException(404, "Không tìm thấy đề đọc này.")
    test_uuid = test_res.data[0]["id"]      # everything below wants the UUID

    passages = (
        supabase_admin.table("reading_passages").select("id,passage_order")
        .eq("test_id", test_uuid).eq("library", "l3_test").execute().data or []
    )
    order_by_id = {p["id"]: p.get("passage_order") for p in passages}
    q_res = (
        supabase_admin.table("reading_questions")
        .select("q_num,question_type,prompt,payload,answer,skill_tag,explanation,passage_id")
        .in_("passage_id", list(order_by_id.keys())).execute()
    ) if order_by_id else None
    answer_key = grader.collect_answer_key(
        (q_res.data if q_res else []) or [], order_by_id)

    # Grade an EMPTY submission with the real grader rather than hand-building
    # the rows: per_question then carries exactly the shape the review page
    # expects, and cannot drift from what a real attempt produces.
    result = grader.grade_attempt(
        [], answer_key, module=(test_res.data[0].get("module") or "academic"))

    synthetic = {
        "test_id":          test_uuid,
        "_admin_preview":   True,
        # 'submitted' is what makes the page render the review layout; nothing
        # is persisted, so this is a rendering hint, not a claim.
        "status":           "submitted",
        "score":            None,
        "band_estimate":    None,
        "skill_breakdown":  {},
        "grading_details":  result.get("per_question") or [],
    }
    from routers.reading_student import _assemble_reading_review
    out = _assemble_reading_review(synthetic, None)
    out["preview"] = True                  # let the page label itself honestly
    return out


# ── Mục 727 PR V2: Reading version history & reuse ───────────────────────────

@router.get("/tests/{test_id}/versions")
async def list_reading_test_versions(
    test_id: str,
    authorization: str | None = Header(None),
):
    """Return version lineage for a Reading test (never returns change-log ``before``)."""
    await require_admin(authorization)
    from services.content_versions import get_version_history

    test_row = await asyncio.to_thread(_resolve_reading_test_uuid, test_id)
    return await asyncio.to_thread(
        get_version_history, supabase_admin, "reading_test", str(test_row["id"])
    )


def _fetch_reading_test_version_row(target_id: str) -> dict | None:
    row_res = (
        supabase_admin.table("reading_tests")
        .select("id,test_id,title,module,status,time_limit_minutes,passage_count,total_questions,created_at,updated_at")
        .eq("id", target_id)
        .limit(1)
        .execute()
    )
    rows = getattr(row_res, "data", None) or []
    return dict(rows[0]) if rows and isinstance(rows[0], dict) else None


@router.get("/tests/{test_id}/versions/{version_id}")
async def get_reading_test_version_detail(
    test_id: str,
    version_id: str,
    authorization: str | None = Header(None),
):
    """Read-only inspection of one version belonging to the same Reading family."""
    await require_admin(authorization)
    from services.content_versions import (
        count_submitted_attempts,
        get_version_info,
        resolve_version_entity_id,
    )

    test_row = await asyncio.to_thread(_resolve_reading_test_uuid, test_id)
    target_id = await asyncio.to_thread(
        resolve_version_entity_id, supabase_admin, "reading_test", str(test_row["id"]), version_id
    )
    row = await asyncio.to_thread(_fetch_reading_test_version_row, target_id)
    if row is None:
        raise HTTPException(404, "Không tìm thấy phiên bản đề đọc.")
    info = await asyncio.to_thread(get_version_info, supabase_admin, "reading_test", target_id)
    submitted = await asyncio.to_thread(
        count_submitted_attempts, supabase_admin, "reading_test", target_id
    )
    return {
        "read_only": True,
        "version": {**info, "submitted_attempt_count": submitted},
        "test": row,
    }


@router.post("/tests/{test_id}/versions/{version_id}/reuse")
async def reuse_reading_test_version(
    test_id: str,
    version_id: str,
    authorization: str | None = Header(None),
):
    """Restore an old Reading version as current via migration 521 RPC (mode='reuse')."""
    admin = await require_admin(authorization)
    from services.content_versions import (
        call_replace_content_version,
        get_version_history,
        resolve_version_entity_id,
    )

    test_row = await asyncio.to_thread(_resolve_reading_test_uuid, test_id)
    target_id = await asyncio.to_thread(
        resolve_version_entity_id, supabase_admin, "reading_test", str(test_row["id"]), version_id
    )
    history = await asyncio.to_thread(
        get_version_history, supabase_admin, "reading_test", str(test_row["id"])
    )
    current_id = str(history["current_entity_id"])
    if current_id == target_id:
        raise HTTPException(409, "Phiên bản này đang là bản hiện hành.")
    return await asyncio.to_thread(
        call_replace_content_version,
        supabase_admin,
        kind="reading_test",
        old_entity_id=current_id,
        new_entity_id=target_id,
        actor_id=admin.get("id"),
        reason="admin_reuse",
        mode="reuse",
    )
