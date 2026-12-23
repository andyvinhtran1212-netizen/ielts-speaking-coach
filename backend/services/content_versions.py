"""Shared backend service for CONTENT-VERSIONS-1 (mục 727 PR V2 · D-863, D-873).

Wraps migration 521 tables and RPCs:
- ``content_versions`` (`current` / `old` / `exam_copy`)
- ``content_change_log`` (backend-only before-images; NEVER returned by list/history APIs)
- ``fn_replace_content_version`` (replace / reuse, serialized through mig 306)
- ``fn_apply_content_in_place_edit`` (Luật 2a · D-883 atomic log + edit)

All functions perform synchronous Supabase I/O and MUST be called from async
routes via ``asyncio.to_thread`` or ``run_in_threadpool``.
"""

from __future__ import annotations

import logging
import uuid
from typing import Any

from fastapi import HTTPException

from services.errors import clip_user_value

logger = logging.getLogger(__name__)

VERSIONED_KINDS = ("reading_test", "listening_test", "speaking_topic", "writing_prompt")
IMAGE_TEMPLATE_KEYS = (
    "image_storage_path",
    "image_size_bytes",
    "image_format",
    "image_source",
    "image_uploaded_at",
    "image_uploaded_by",
)
MAP_IMAGE_KEYS = (
    "map_image_storage_path",
    "map_image_size_bytes",
    "map_image_format",
    "map_image_source",
    "map_image_model",
    "map_image_prompt",
    "map_image_prompt_source",
    "map_image_generated_at",
    "map_image_uploaded_at",
    "map_image_uploaded_by",
    "map_image_custom_prompt",
)
_SUBMITTED_STATUSES = ("submitted", "completed")
_NON_ANSWER_EX_KEYS = ("answer", "answers", "accepted_answers", "alternatives", "grading_rules")
_MINOR_EX_PAYLOAD_KEYS = ("solutions", "instructions", "instruction", "hint", "hints", "label", "labels", "note", "notes")
NON_CURRENT_URL_LIMIT = 100
_READING_TEST_COMPARE_FIELDS = (
    "title",
    "module",
    "time_limit_minutes",
    "passage_count",
    "total_questions",
    "band_target",
)
_READING_PASSAGE_COMPARE_FIELDS = (
    "passage_order",
    "title",
    "body_markdown",
    "word_count",
    "estimated_minutes",
    "topic_tags",
)
_LISTENING_TEST_COMPARE_FIELDS = (
    "title",
    "version",
    "band_target",
    "accent_profile",
    "themes",
    "cue_points",
    "test_type",
)
_LISTENING_SECTION_COMPARE_FIELDS = (
    "title",
    "accent_tag",
    "cefr_level",
    "ielts_section",
    "topic_tags",
)


def parse_uuid_or_none(value: str | None) -> str | None:
    """Return canonical UUID string if ``value`` is a valid UUID, else ``None``."""
    if not value or not isinstance(value, str):
        return None
    try:
        return str(uuid.UUID(value.strip()))
    except (ValueError, AttributeError, TypeError):
        return None


def _paged_select(build_query, page_size: int = 500) -> list[dict]:
    rows: list[dict] = []
    last_id = None
    while True:
        batch = list(getattr(build_query(last_id).limit(page_size).execute(), "data", None) or [])
        rows.extend(batch)
        if len(batch) < page_size:
            return rows
        next_id = batch[-1].get("id")
        if next_id is None or next_id == last_id:
            return rows
        last_id = next_id


def fetch_non_current_entity_ids(client: Any, kind: str) -> set[str]:
    """Return entity UUIDs explicitly marked non-current (``old`` or ``exam_copy``).

    Rows WITHOUT a ``content_versions`` entry are deliberately absent from this
    set so unversioned papers remain treated as ``current`` and never vanish.
    """
    if kind not in VERSIONED_KINDS:
        return set()

    def _build(last_id):
        q = (
            client.table("content_versions")
            .select("id,entity_id,role")
            .eq("kind", kind)
            .neq("role", "current")
        )
        if last_id is not None:
            q = q.gt("id", last_id)
        q = q.order("id")
        return q

    rows = _paged_select(_build)
    return {
        str(r["entity_id"])
        for r in rows
        if isinstance(r, dict) and r.get("entity_id") is not None and r.get("role") != "current"
    }


def exclude_non_current_query(query: Any, non_current_ids: set[str], *, column: str = "id") -> Any:
    """Apply SQL exclusion of non-current IDs when within safe URL length."""
    if not non_current_ids:
        return query
    sorted_ids = sorted(non_current_ids)
    if len(sorted_ids) > NON_CURRENT_URL_LIMIT:
        raise ValueError(
            f"non_current_ids length {len(sorted_ids)} exceeds safe PostgREST URL limit "
            f"({NON_CURRENT_URL_LIMIT}); use fetch_page_excluding_non_current"
        )
    return query.not_.in_(column, sorted_ids)


def fetch_page_excluding_non_current(
    build_page_query,
    non_current_ids: set[str],
    *,
    offset: int,
    limit: int,
    column: str = "id",
    scan_batch_size: int = 200,
    source_name: str = "content",
) -> tuple[list[dict], int]:
    """Execute a list query excluding arbitrarily many non-current IDs.

    Uses SQL ``not_.in_`` when ``len(non_current_ids) <= NON_CURRENT_URL_LIMIT``
    and fails closed with ``503`` if PostgREST omits exact ``count`` (Bug 7).
    For larger sets (e.g. 500+ non-current IDs), scans pages in Python so the
    PostgREST URL never overflows while preserving exact ``total`` and pagination.
    """
    if len(non_current_ids) <= NON_CURRENT_URL_LIMIT:
        q = build_page_query(offset, offset + limit - 1)
        if non_current_ids:
            q = q.not_.in_(column, sorted(non_current_ids))
        res = q.execute()
        data = list(getattr(res, "data", None) or [])
        count = getattr(res, "count", None)
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            raise HTTPException(503, f"Không xác minh được tổng số {source_name}. Vui lòng tải lại.")
        return data, count

    matched: list[dict] = []
    start = 0
    total_seen = 0
    while True:
        res = build_page_query(start, start + scan_batch_size - 1).execute()
        batch = list(getattr(res, "data", None) or [])
        for row in batch:
            row_id = str(row.get(column)) if isinstance(row, dict) and row.get(column) is not None else ""
            if row_id in non_current_ids:
                continue
            if offset <= total_seen < offset + limit:
                matched.append(row)
            total_seen += 1
        if len(batch) < scan_batch_size:
            break
        start += scan_batch_size
    return matched, total_seen


def get_version_info(client: Any, kind: str, entity_id: str) -> dict[str, Any]:
    """Return lineage metadata for an entity; unversioned entities default to v1 current."""
    res = (
        client.table("content_versions")
        .select("id,family_id,version_no,role,replaced_by,reason,actor_id,created_at")
        .eq("kind", kind)
        .eq("entity_id", str(entity_id))
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if rows and isinstance(rows[0], dict):
        row = rows[0]
        return {
            "exists": True,
            "family_id": str(row.get("family_id") or entity_id),
            "version_no": int(row.get("version_no") or 1),
            "role": str(row.get("role") or "current"),
            "replaced_by": str(row["replaced_by"]) if row.get("replaced_by") else None,
            "reason": row.get("reason"),
            "actor_id": str(row["actor_id"]) if row.get("actor_id") else None,
            "created_at": row.get("created_at"),
        }
    return {
        "exists": False,
        "family_id": str(entity_id),
        "version_no": 1,
        "role": "current",
        "replaced_by": None,
        "reason": None,
        "actor_id": None,
        "created_at": None,
    }


def count_submitted_attempts(client: Any, kind: str, entity_id: str) -> int:
    table = "reading_test_attempts" if kind == "reading_test" else "listening_test_attempts"
    res = (
        client.table(table)
        .select("id", count="exact")
        .eq("test_id", str(entity_id))
        .in_("status", list(_SUBMITTED_STATUSES))
        .limit(0)
        .execute()
    )
    count = getattr(res, "count", None)
    if isinstance(count, int) and not isinstance(count, bool):
        return count
    rows = getattr(res, "data", None)
    return len(rows) if isinstance(rows, list) else 0


def count_all_attempts(client: Any, kind: str, entity_id: str) -> int:
    table = "reading_test_attempts" if kind == "reading_test" else "listening_test_attempts"
    res = (
        client.table(table)
        .select("id", count="exact")
        .eq("test_id", str(entity_id))
        .limit(0)
        .execute()
    )
    count = getattr(res, "count", None)
    if isinstance(count, int) and not isinstance(count, bool):
        return count
    rows = getattr(res, "data", None)
    return len(rows) if isinstance(rows, list) else 0


def check_paper_dependencies(client: Any, skill: str, entity_id: str) -> list[dict]:
    """Read protected dependencies through migration 306's canonical RPC.

    FAIL-CLOSED (D1): never swallows RPC errors into ``[]``. An unreadable
    dependency check MUST abort instead of letting an in-use draft be overwritten.
    """
    try:
        res = client.rpc(
            "fn_mock_paper_dependencies",
            {"p_skill": skill, "p_id": str(entity_id)},
        ).execute()
    except Exception as exc:
        logger.warning("fn_mock_paper_dependencies failed skill=%s id=%s: %s", skill, entity_id, exc)
        raise HTTPException(
            503,
            "Chưa kiểm tra được các kỳ thi hoặc bài giao đang dùng đề này. Vui lòng thử lại.",
        ) from exc
    data = getattr(res, "data", None)
    if data is None:
        return []
    if not isinstance(data, list):
        raise HTTPException(
            503,
            "Dữ liệu phụ thuộc đề trả về không hợp lệ. Vui lòng thử lại.",
        )
    return data


def should_replace_instead_of_overwrite(
    existing_row: dict,
    *,
    has_attempts: bool,
    has_deps: bool,
) -> bool:
    """Rule 1 + V2 review invariant.

    A depublished paper (``status == 'draft'``) that already has submitted/prior
    attempts or protected references MUST NEVER fall back to in-place overwrite.
    """
    status = str(existing_row.get("status") or "").strip().lower()
    return status != "draft" or has_attempts or has_deps


def is_reading_paper_locked(existing_row: dict) -> bool:
    """Return True when ``reading_tests.metadata.access.locked`` is truthy."""
    meta = existing_row.get("metadata")
    if not isinstance(meta, dict):
        return False
    access = meta.get("access")
    return isinstance(access, dict) and bool(access.get("locked"))


def format_replace_dry_run_warning(version_no: int, submitted_count: int) -> str:
    return f"Sẽ thay bản {int(version_no)}, bản cũ vào lịch sử, giữ {int(submitted_count)} bài nộp."


def format_non_published_replace_error(status: str) -> str:
    return (
        f"Đề cũ đang ở trạng thái '{status}' (không phải published) nhưng đã có lượt làm hoặc "
        "phụ thuộc nên không thể tự thay phiên bản. Hãy đăng lại bản cũ (published) rồi nhập lại, "
        "hoặc dùng mã đề mới."
    )


def format_locked_paper_warning() -> str:
    return (
        "Đề cũ đang khoá mật khẩu. Bản mới sẽ KHÔNG tự chuyển mật khẩu cũ; "
        "hãy gửi xác nhận mở khoá (confirm_unlock=true) trước khi ghi và đặt lại mật khẩu sau nếu cần."
    )


def build_inherit_policy_fields(existing_row: dict) -> dict[str, Any]:
    """Rule 5 & Rule 6 (`727.md:28-29`).

    Inherits ``course_level``, ``is_public``, ``exam_only``, and
    ``public_practice_enabled`` onto the replacement draft BEFORE calling
    ``fn_replace_content_version``. Password hashes and share tokens are NEVER
    copied automatically. ``web_explanation_mode`` is forced to ``'disabled'``
    until explanations are attached for the new version.
    """
    fields: dict[str, Any] = {
        "course_level": existing_row.get("course_level"),
        "is_public": bool(existing_row.get("is_public", False)),
        "exam_only": bool(existing_row.get("exam_only", False)),
        "public_practice_enabled": bool(existing_row.get("public_practice_enabled", False)),
        "web_explanation_mode": "disabled",
    }
    return fields


def log_content_change_before(
    client: Any,
    *,
    kind: str,
    entity_id: str,
    before: Any,
    changed_fields: list[str],
    change_type: str = "in_place_edit",
    reason: str = "draft_overwrite",
    actor_id: str | None = None,
) -> str | None:
    """Persist a ``before`` snapshot into ``content_change_log`` (Luật 1 · D3)."""
    res = (
        client.table("content_change_log")
        .insert({
            "kind": kind,
            "entity_id": str(entity_id),
            "change_type": change_type,
            "before": before,
            "changed_fields": changed_fields,
            "reason": reason,
            "actor_id": str(actor_id) if actor_id else None,
        })
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if rows and isinstance(rows[0], dict) and rows[0].get("id") is not None:
        return str(rows[0]["id"])
    return None


def _escape_like_literal(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def find_unused_pending_drafts(
    client: Any,
    *,
    kind: str,
    base_code: str,
    old_entity_id: str,
) -> list[dict]:
    """Return existing unused pending replacement drafts strictly tied to ``old_entity_id`` (C2/Bug 3)."""
    table = "reading_tests" if kind == "reading_test" else "listening_tests"
    skill = "reading" if kind == "reading_test" else "listening"
    escaped = _escape_like_literal(base_code)
    res = (
        client.table(table)
        .select("*")
        .eq("status", "draft")
        .like("test_id", f"{escaped}-DRAFT-%")
        .execute()
    )
    rows = getattr(res, "data", None) or []
    candidates: list[dict] = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("id"):
            continue
        rid = str(row["id"])
        if rid == str(old_entity_id):
            continue
        meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        if meta.get("replace_pending") is not True:
            continue
        if str(meta.get("replaces_entity_id") or "") != str(old_entity_id):
            continue
        if count_all_attempts(client, kind, rid) > 0:
            continue
        if check_paper_dependencies(client, skill, rid):
            continue
        v_info = get_version_info(client, kind, rid)
        if v_info["exists"]:
            continue
        candidates.append(row)
    return candidates


def snapshot_draft_before_delete(client: Any, kind: str, draft_row: dict) -> dict[str, Any]:
    """Capture full child rows (passages+questions or sections+exercises) before deleting a stale draft (Bug 3)."""
    draft_id = str(draft_row["id"])
    if kind == "reading_test":
        passages = list(
            (client.table("reading_passages").select("*").eq("test_id", draft_id).execute().data) or []
        )
        pids = [str(p["id"]) for p in passages if isinstance(p, dict) and p.get("id")]
        questions: list[dict] = []
        if pids:
            questions = list(
                (client.table("reading_questions").select("*").in_("passage_id", pids).execute().data) or []
            )
        return {"test": draft_row, "passages": passages, "questions": questions}
    sections = list(
        (client.table("listening_content").select("*").eq("test_id", draft_id).execute().data) or []
    )
    cids = [str(s["id"]) for s in sections if isinstance(s, dict) and s.get("id")]
    exercises: list[dict] = []
    if cids:
        exercises = list(
            (client.table("listening_exercises").select("*").in_("content_id", cids).execute().data) or []
        )
    return {"test": draft_row, "sections": sections, "exercises": exercises}


def verify_draft_not_committed(client: Any, kind: str, draft_id: str) -> bool | None:
    """Read back draft before cleanup after an ambiguous RPC error (C3).

    Returns:
      - ``True``  if safe to delete (confirmed still ``draft`` and unversioned)
      - ``False`` if already committed (``published`` or exists in ``content_versions``)
      - ``None``  if read-back failed (do NOT delete when uncertain)
    """
    table = "reading_tests" if kind == "reading_test" else "listening_tests"
    try:
        res = (
            client.table(table)
            .select("id,status")
            .eq("id", str(draft_id))
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None) or []
        if not rows:
            return False
        status = str(rows[0].get("status") or "").strip().lower()
        if status != "draft":
            return False
        v_info = get_version_info(client, kind, draft_id)
        if v_info["exists"]:
            return False
        return True
    except Exception as exc:
        logger.warning("verify_draft_not_committed failed kind=%s draft_id=%s: %s", kind, draft_id, exc)
        return None


def delete_reading_draft_cascade(client: Any, draft_id: str) -> None:
    """Best-effort delete of an uncommitted Reading replacement draft."""
    try:
        p_res = (
            client.table("reading_passages")
            .select("id")
            .eq("test_id", str(draft_id))
            .execute()
        )
        for p in (getattr(p_res, "data", None) or []):
            pid = p.get("id") if isinstance(p, dict) else None
            if pid:
                client.table("reading_questions").delete().eq("passage_id", str(pid)).execute()
        client.table("reading_passages").delete().eq("test_id", str(draft_id)).execute()
        client.table("exam_content_cohorts").delete().eq("content_kind", "reading").eq(
            "content_id", str(draft_id)
        ).execute()
        client.table("reading_tests").delete().eq("id", str(draft_id)).execute()
    except Exception:
        logger.exception("[reading] failed to clean up draft %s", draft_id)


def delete_listening_draft_cascade(client: Any, draft_id: str, storage_path: str | None, bucket: str) -> None:
    """Best-effort delete of an uncommitted Listening replacement draft + audio."""
    try:
        c_res = (
            client.table("listening_content")
            .select("id")
            .eq("test_id", str(draft_id))
            .execute()
        )
        for c in (getattr(c_res, "data", None) or []):
            cid = c.get("id") if isinstance(c, dict) else None
            if cid:
                client.table("listening_exercises").delete().eq("content_id", str(cid)).execute()
        client.table("listening_content").delete().eq("test_id", str(draft_id)).execute()
        client.table("exam_content_cohorts").delete().eq("content_kind", "listening").eq(
            "content_id", str(draft_id)
        ).execute()
        client.table("listening_tests").delete().eq("id", str(draft_id)).execute()
        if storage_path:
            try:
                client.storage.from_(bucket).remove([storage_path])
            except Exception:
                logger.warning("[listening] rollback: storage remove failed for %s", storage_path)
    except Exception:
        logger.exception("[listening] failed to clean up draft %s", draft_id)


def copy_exam_content_cohorts(client: Any, skill: str, old_entity_id: str, new_entity_id: str) -> list[str]:
    """Copy assigned cohort links from old paper to replacement draft before RPC."""
    res = (
        client.table("exam_content_cohorts")
        .select("cohort_id")
        .eq("content_kind", skill)
        .eq("content_id", str(old_entity_id))
        .execute()
    )
    cohort_ids = sorted({
        str(r["cohort_id"])
        for r in (getattr(res, "data", None) or [])
        if isinstance(r, dict) and r.get("cohort_id") is not None
    })
    for cohort_id in cohort_ids:
        client.table("exam_content_cohorts").insert({
            "content_kind": skill,
            "content_id": str(new_entity_id),
            "cohort_id": cohort_id,
        }).execute()
    return cohort_ids


def _strip_image_template(payload: Any) -> dict:
    if not isinstance(payload, dict):
        return {}
    out = dict(payload)
    tpl = out.get("template")
    if isinstance(tpl, dict):
        out["template"] = {k: v for k, v in tpl.items() if k not in IMAGE_TEMPLATE_KEYS}
    return out


def _strip_solution_from_payload(payload: dict) -> dict:
    return {k: v for k, v in payload.items() if k != "solution"}


def _norm_dict(value: Any) -> dict:
    return dict(value) if isinstance(value, dict) else {}


def _norm_list(value: Any) -> list:
    return list(value) if isinstance(value, list) else []


def _norm_str(value: Any) -> str:
    return "" if value is None else str(value)


def _is_missing_text(value: Any) -> bool:
    return value is None or (isinstance(value, str) and value.strip() == "")


def classify_reading_import_diff(
    existing_passages: list[dict],
    existing_questions: list[dict],
    incoming_plan: dict,
    *,
    existing_test: dict | None = None,
    incoming_test_type: str | None = None,
) -> dict[str, Any]:
    """Classify Reading L3 import diff for Luật 2 / 2a (D-883, B1, B3, B4).

    Returns one of:
      - ``{"mode": "identical", "updates": []}``
      - ``{"mode": "answer_key_only", "updates": [...], "changed_fields": ["answer"], "change_type": "answer_key_fix"}``
      - ``{"mode": "in_place_edit", "updates": [...], "changed_fields": [...], "change_type": "in_place_edit"}``
      - ``{"mode": "unsupported_in_place", "unsupported_fields": [...], "updates": []}``
      - ``{"mode": "structural", "updates": []}``
    """
    unsupported_fields: set[str] = set()

    # 1) Compare test-level fields written by import.
    if existing_test is not None:
        in_test = incoming_plan.get("test_row") or {}
        if "status" in in_test:
            ex_status = _norm_str(existing_test.get("status")).strip().lower()
            in_status = _norm_str(in_test.get("status")).strip().lower()
            # Bug 1: a draft paper re-imported as "published" must NEVER be treated as unchanged.
            if ex_status == "draft" and in_status == "published":
                return {"mode": "structural", "updates": []}
        for field in _READING_TEST_COMPARE_FIELDS:
            ex_val = existing_test.get(field)
            in_val = in_test.get(field)
            if field in ("title", "module"):
                if _norm_str(ex_val) != _norm_str(in_val):
                    return {"mode": "structural", "updates": []}
            elif ex_val != in_val:
                return {"mode": "structural", "updates": []}
        if incoming_test_type is not None:
            ex_type = existing_test.get("test_type")
            if ex_type is not None and str(ex_type) != str(incoming_test_type):
                return {"mode": "structural", "updates": []}

    # 2) Compare passages (structure + metadata).
    incoming_passages = incoming_plan.get("passage_rows") or []
    if len(existing_passages) != len(incoming_passages):
        return {"mode": "structural", "updates": []}

    ex_by_slug = {str(p.get("slug") or ""): p for p in existing_passages}
    in_by_slug = {str(p.get("slug") or ""): p for p in incoming_passages}
    if set(ex_by_slug) != set(in_by_slug):
        return {"mode": "structural", "updates": []}

    pid_to_slug = {str(p.get("id")): str(p.get("slug") or "") for p in existing_passages if p.get("id")}
    for slug, ex_p in ex_by_slug.items():
        in_p = in_by_slug[slug]
        for field in _READING_PASSAGE_COMPARE_FIELDS:
            if field == "topic_tags":
                if _norm_list(ex_p.get(field)) != _norm_list(in_p.get(field)):
                    return {"mode": "structural", "updates": []}
            elif field in ("title", "body_markdown"):
                if _norm_str(ex_p.get(field)) != _norm_str(in_p.get(field)):
                    return {"mode": "structural", "updates": []}
            elif ex_p.get(field) != in_p.get(field):
                return {"mode": "structural", "updates": []}
        if _norm_dict(ex_p.get("metadata")) != _norm_dict(in_p.get("metadata")):
            unsupported_fields.add("passage.metadata")

    # 3) Match questions by (slug, q_num).
    ex_q_by_key: dict[tuple[str, int], dict] = {}
    for q in existing_questions:
        slug = pid_to_slug.get(str(q.get("passage_id")), "")
        q_num = q.get("q_num")
        if not slug or not isinstance(q_num, int):
            return {"mode": "structural", "updates": []}
        ex_q_by_key[(slug, q_num)] = q

    in_q_by_key: dict[tuple[str, int], dict] = {}
    for slug, q_rows in incoming_plan.get("passage_questions") or []:
        for q in q_rows:
            q_num = q.get("q_num")
            if not slug or not isinstance(q_num, int):
                return {"mode": "structural", "updates": []}
            in_q_by_key[(str(slug), q_num)] = q

    if set(ex_q_by_key) != set(in_q_by_key):
        return {"mode": "structural", "updates": []}

    updates: list[dict[str, Any]] = []
    changed_fields: set[str] = set()
    kept_missing_solution_keys: set[tuple[str, int]] = set()
    for key, ex_q in ex_q_by_key.items():
        in_q = in_q_by_key[key]
        if _norm_str(ex_q.get("question_type")) != _norm_str(in_q.get("question_type")):
            return {"mode": "structural", "updates": []}
        if _norm_str(ex_q.get("prompt")) != _norm_str(in_q.get("prompt")):
            return {"mode": "structural", "updates": []}
        if ex_q.get("skill_tag") != in_q.get("skill_tag"):
            return {"mode": "structural", "updates": []}
        if _norm_str(ex_q.get("sub_skill")) != _norm_str(in_q.get("sub_skill")):
            return {"mode": "structural", "updates": []}
        if "order_num" in ex_q and "order_num" in in_q and ex_q.get("order_num") != in_q.get("order_num"):
            return {"mode": "structural", "updates": []}

        ex_payload = _strip_image_template(ex_q.get("payload"))
        in_payload = _strip_image_template(in_q.get("payload"))
        if _strip_solution_from_payload(ex_payload) != _strip_solution_from_payload(in_payload):
            return {"mode": "structural", "updates": []}

        row_update: dict[str, Any] = {"id": str(ex_q["id"])}
        if ex_q.get("answer") != in_q.get("answer"):
            row_update["answer"] = in_q.get("answer")
            changed_fields.add("answer")
        ex_exp = _norm_str(ex_q.get("explanation"))
        raw_in_exp = in_q.get("explanation")
        if _is_missing_text(raw_in_exp):
            if ex_exp.strip() != "":
                kept_missing_solution_keys.add(key)
        elif ex_exp != _norm_str(raw_in_exp):
            row_update["explanation"] = _norm_str(raw_in_exp)
            changed_fields.add("explanation")
        # Bug 8 / D-895: V1 mig 521 now accepts `solution` directly on reading_test in-place edit.
        ex_sol = ex_payload.get("solution")
        raw_in_sol = in_payload.get("solution") if "solution" in in_payload else None
        if _is_missing_text(raw_in_sol):
            if not _is_missing_text(ex_sol):
                kept_missing_solution_keys.add(key)
        elif ex_sol != raw_in_sol:
            row_update["solution"] = raw_in_sol
            changed_fields.add("solution")
        if len(row_update) > 1:
            updates.append(row_update)

    warnings: list[str] = []
    if kept_missing_solution_keys:
        warnings.append(
            f"Tệp không có lời giải cho {len(kept_missing_solution_keys)} câu, giữ lời giải hiện có"
        )

    if unsupported_fields:
        return {
            "mode": "unsupported_in_place",
            "unsupported_fields": sorted(unsupported_fields),
            "changed_fields": sorted(changed_fields | unsupported_fields),
            "updates": [],
            "warnings": warnings,
        }

    if not updates:
        return {"mode": "identical", "updates": [], "warnings": warnings}
    if changed_fields == {"answer"}:
        return {
            "mode": "answer_key_only",
            "updates": updates,
            "changed_fields": ["answer"],
            "change_type": "answer_key_fix",
            "warnings": warnings,
        }
    return {
        "mode": "in_place_edit",
        "updates": updates,
        "changed_fields": sorted(changed_fields),
        "change_type": "in_place_edit",
        "warnings": warnings,
    }


def _strip_map_image_keys(payload: Any) -> dict:
    if not isinstance(payload, dict):
        return {}
    return {k: v for k, v in payload.items() if k not in MAP_IMAGE_KEYS}


def _extract_map_image_keys(payload: Any) -> dict:
    if not isinstance(payload, dict):
        return {}
    return {k: payload[k] for k in MAP_IMAGE_KEYS if k in payload}


def extract_listening_map_images(
    existing_sections: list[dict],
    existing_exercises: list[dict],
) -> dict[tuple[Any, str, int], dict]:
    """Snapshot uploaded ``map_image_*`` metadata keyed by ``(section_num, exercise_type, order_num)``."""
    cid_to_num = {str(s["id"]): s.get("section_num") for s in existing_sections if s.get("id")}
    snap: dict[tuple[Any, str, int], dict] = {}
    for ex in existing_exercises:
        img = _extract_map_image_keys(ex.get("payload"))
        if img:
            key = (cid_to_num.get(str(ex.get("content_id"))), str(ex.get("exercise_type") or ""), int(ex.get("order_num") or 0))
            snap[key] = img
    return snap


def _strip_listening_answers(payload: Any) -> dict:
    cleaned = _strip_map_image_keys(payload)
    for k in _NON_ANSWER_EX_KEYS:
        cleaned.pop(k, None)
    if isinstance(cleaned.get("questions"), list):
        qs = []
        for q in cleaned["questions"]:
            if isinstance(q, dict):
                qs.append({k: v for k, v in q.items() if k not in _NON_ANSWER_EX_KEYS})
            else:
                qs.append(q)
        cleaned["questions"] = qs
    return cleaned


def _strip_listening_minor_fields(payload: dict) -> dict:
    out = dict(payload)
    for k in _MINOR_EX_PAYLOAD_KEYS:
        out.pop(k, None)
    return out


def _audio_matches(existing_test: dict, incoming_test_meta: dict | None) -> bool:
    """Fail-closed audio identity comparison (B2)."""
    if not incoming_test_meta:
        return False
    ex_dur = existing_test.get("full_audio_duration_seconds")
    in_dur = incoming_test_meta.get("full_audio_duration_seconds")
    ex_size = existing_test.get("full_audio_size_bytes")
    in_size = incoming_test_meta.get("full_audio_size_bytes")
    if not ex_dur or not in_dur or not ex_size or not in_size:
        return False
    ex_meta = _norm_dict(existing_test.get("metadata"))
    ex_sha = ex_meta.get("full_audio_sha256")
    in_sha = incoming_test_meta.get("full_audio_sha256")
    if ex_sha and in_sha:
        return str(ex_sha) == str(in_sha)
    if in_sha and not ex_sha:
        return False
    return ex_dur == in_dur and ex_size == in_size


def classify_listening_import_diff(
    existing_sections: list[dict],
    existing_exercises: list[dict],
    incoming_sections: list[dict],
    *,
    existing_test: dict | None = None,
    incoming_test_meta: dict | None = None,
) -> dict[str, Any]:
    """Classify Listening full-test import diff for Luật 2 / 2a (D-883, B2, B3, B4)."""
    unsupported_fields: set[str] = set()

    # 1) Compare test-level metadata + audio (fail-closed if audio cannot be verified).
    if existing_test is not None:
        if not _audio_matches(existing_test, incoming_test_meta):
            return {"mode": "structural", "updates": []}
        assert incoming_test_meta is not None
        for field in _LISTENING_TEST_COMPARE_FIELDS:
            if field in ("title", "version", "test_type"):
                if _norm_str(existing_test.get(field)) != _norm_str(incoming_test_meta.get(field)):
                    if field == "title":
                        unsupported_fields.add("test.title")
                    else:
                        return {"mode": "structural", "updates": []}
            elif field == "accent_profile":
                if _norm_list(existing_test.get(field)) != _norm_list(incoming_test_meta.get(field)):
                    unsupported_fields.add("test.accent_profile")
            elif field == "themes":
                if _norm_dict(existing_test.get(field)) != _norm_dict(incoming_test_meta.get(field)):
                    unsupported_fields.add("test.themes")
            elif field == "cue_points":
                if _norm_list(existing_test.get(field)) != _norm_list(incoming_test_meta.get(field)):
                    return {"mode": "structural", "updates": []}
            elif existing_test.get(field) != incoming_test_meta.get(field):
                return {"mode": "structural", "updates": []}
        ex_meta = _norm_dict(existing_test.get("metadata"))
        in_meta = _norm_dict(incoming_test_meta.get("metadata"))
        if _norm_dict(ex_meta.get("section_offsets")) != _norm_dict(in_meta.get("section_offsets")):
            return {"mode": "structural", "updates": []}
        if _norm_list(ex_meta.get("band_conversion")) != _norm_list(in_meta.get("band_conversion")):
            return {"mode": "structural", "updates": []}

    # 2) Compare sections (count, transcript, timestamps, metadata).
    if len(existing_sections) != len(incoming_sections):
        return {"mode": "structural", "updates": []}

    ex_sec_by_num = {s.get("section_num"): s for s in existing_sections}
    in_sec_by_num = {(s.get("content_row") or {}).get("section_num"): s for s in incoming_sections}
    if set(ex_sec_by_num) != set(in_sec_by_num):
        return {"mode": "structural", "updates": []}

    cid_to_num = {str(s["id"]): s.get("section_num") for s in existing_sections if s.get("id")}
    ex_by_key: dict[tuple[Any, str, int], dict] = {}
    for ex in existing_exercises:
        snum = cid_to_num.get(str(ex.get("content_id")))
        key = (snum, str(ex.get("exercise_type") or ""), int(ex.get("order_num") or 0))
        ex_by_key[key] = ex

    in_by_key: dict[tuple[Any, str, int], dict] = {}
    for snum, in_sec in in_sec_by_num.items():
        ex_sec = ex_sec_by_num[snum]
        in_row = in_sec.get("content_row") or {}
        if _norm_str(ex_sec.get("transcript")) != _norm_str(in_row.get("transcript")):
            return {"mode": "structural", "updates": []}
        for field in _LISTENING_SECTION_COMPARE_FIELDS:
            if field == "topic_tags":
                if _norm_list(ex_sec.get(field)) != _norm_list(in_row.get(field)):
                    unsupported_fields.add(f"section.{field}")
            elif field == "title":
                if _norm_str(ex_sec.get(field)) != _norm_str(in_row.get(field)):
                    unsupported_fields.add("section.title")
            elif ex_sec.get(field) != in_row.get(field):
                return {"mode": "structural", "updates": []}
        ex_smeta = _norm_dict(ex_sec.get("metadata"))
        in_smeta = _norm_dict(in_row.get("metadata"))
        if ex_smeta != in_smeta:
            # Timestamps (section_offset, dictation_segments) are structural!
            if (
                ex_smeta.get("section_offset") != in_smeta.get("section_offset")
                or ex_smeta.get("dictation_segments") != in_smeta.get("dictation_segments")
            ):
                return {"mode": "structural", "updates": []}
            unsupported_fields.add("section.metadata")
        for ex in in_sec.get("exercise_rows") or []:
            key = (snum, str(ex.get("exercise_type") or ""), int(ex.get("order_num") or 0))
            in_by_key[key] = ex

    if set(ex_by_key) != set(in_by_key):
        return {"mode": "structural", "updates": []}

    # 3) Compare exercises (payload minus map_image_*).
    updates: list[dict[str, Any]] = []
    changed_fields: set[str] = set()
    for key, ex in ex_by_key.items():
        in_ex = in_by_key[key]
        ex_clean = _strip_map_image_keys(ex.get("payload"))
        in_clean = _strip_map_image_keys(in_ex.get("payload"))
        if ex_clean == in_clean:
            continue
        ex_no_ans = _strip_listening_answers(ex.get("payload"))
        in_no_ans = _strip_listening_answers(in_ex.get("payload"))
        if ex_no_ans != in_no_ans:
            if _strip_listening_minor_fields(ex_no_ans) != _strip_listening_minor_fields(in_no_ans):
                return {"mode": "structural", "updates": []}
            changed_fields.add("explanation")
        else:
            changed_fields.add("answer")
        merged_payload = dict(in_clean)
        merged_payload.update(_extract_map_image_keys(ex.get("payload")))
        updates.append({"id": str(ex["id"]), "payload": merged_payload})

    if unsupported_fields:
        return {
            "mode": "unsupported_in_place",
            "unsupported_fields": sorted(unsupported_fields),
            "changed_fields": sorted(changed_fields | unsupported_fields),
            "updates": [],
        }

    if not updates:
        return {"mode": "identical", "updates": []}
    if changed_fields == {"answer"}:
        return {
            "mode": "answer_key_only",
            "updates": updates,
            "changed_fields": ["answer"],
            "change_type": "answer_key_fix",
        }
    return {
        "mode": "in_place_edit",
        "updates": updates,
        "changed_fields": sorted(changed_fields),
        "change_type": "in_place_edit",
    }


def _map_rpc_error(exc: Exception, *, default_msg: str) -> HTTPException:
    text = str(exc)
    if "content_version_blocked" in text:
        return HTTPException(
            409,
            "Đề cũ đang vướng bài giao mở, kỳ thi chưa xong hoặc lượt làm dở. "
            "Bản mới đã được lưu ở dạng nháp.",
        )
    if "content_version_package_immutable" in text:
        return HTTPException(
            409,
            "Đề Listening thuộc gói nội dung cố định nên không thể đổi mã tự động.",
        )
    if "old_not_published" in text:
        return HTTPException(
            409,
            "Đề cũ không ở trạng thái published nên chưa thể tự thay phiên bản. "
            "Hãy đăng lại bản cũ (published) rồi nhập lại, hoặc dùng mã đề mới.",
        )
    if "content_version_conflict" in text:
        return HTTPException(409, "Xung đột phiên bản đề. Hãy tải lại và thử lại.")
    if "content_version_entity_not_found" in text or "content_change_target_not_found" in text:
        return HTTPException(404, "Không tìm thấy đề hoặc câu hỏi cần cập nhật.")
    if "content_version_invalid" in text or "content_change_" in text:
        return HTTPException(422, default_msg)
    return HTTPException(500, default_msg)


def call_replace_content_version(
    client: Any,
    *,
    kind: str,
    old_entity_id: str,
    new_entity_id: str,
    actor_id: str | None = None,
    reason: str | None = None,
    mode: str = "replace",
) -> dict[str, Any]:
    """Invoke migration 521 ``fn_replace_content_version`` atomically."""
    try:
        res = client.rpc(
            "fn_replace_content_version",
            {
                "p_kind": kind,
                "p_old_entity_id": str(old_entity_id),
                "p_new_entity_id": str(new_entity_id),
                "p_actor_id": str(actor_id) if actor_id else None,
                "p_reason": reason,
                "p_mode": mode,
            },
        ).execute()
        data = getattr(res, "data", None)
        if not isinstance(data, dict):
            raise RuntimeError("fn_replace_content_version returned unexpected payload")
        return data
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(
            "fn_replace_content_version failed kind=%s old=%s new=%s mode=%s: %s",
            kind, old_entity_id, new_entity_id, mode, exc,
        )
        raise _map_rpc_error(exc, default_msg="Không thể thay phiên bản đề. Vui lòng thử lại.") from exc


def call_apply_in_place_edit(
    client: Any,
    *,
    kind: str,
    entity_id: str,
    updates: list[dict],
    changed_fields: list[str] | None = None,
    change_type: str = "answer_key_fix",
    reason: str | None = None,
    actor_id: str | None = None,
) -> dict[str, Any]:
    """Invoke migration 521 ``fn_apply_content_in_place_edit`` atomically (Luật 2a)."""
    try:
        res = client.rpc(
            "fn_apply_content_in_place_edit",
            {
                "p_kind": kind,
                "p_entity_id": str(entity_id),
                "p_updates": updates,
                "p_changed_fields": changed_fields or ["answer"],
                "p_change_type": change_type,
                "p_reason": reason,
                "p_actor_id": str(actor_id) if actor_id else None,
            },
        ).execute()
        data = getattr(res, "data", None)
        if not isinstance(data, dict):
            raise RuntimeError("fn_apply_content_in_place_edit returned unexpected payload")
        return data
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(
            "fn_apply_content_in_place_edit failed kind=%s id=%s: %s",
            kind, entity_id, exc,
        )
        raise _map_rpc_error(exc, default_msg="Không thể sửa đáp án tại chỗ (chưa ghi thay đổi nào).") from exc


def get_version_history(client: Any, kind: str, entity_id: str) -> dict[str, Any]:
    """Return version lineage for an entity's family without exposing change-log ``before``."""
    table = "reading_tests" if kind == "reading_test" else "listening_tests"
    info = get_version_info(client, kind, entity_id)
    family_id = info["family_id"]

    if info["exists"]:
        rows = (
            client.table("content_versions")
            .select("entity_id,family_id,version_no,role,replaced_by,reason,actor_id,created_at")
            .eq("kind", kind)
            .eq("family_id", family_id)
            .order("version_no", desc=True)
            .execute()
        ).data or []
    else:
        rows = [{
            "entity_id": str(entity_id),
            "family_id": family_id,
            "version_no": 1,
            "role": "current",
            "replaced_by": None,
            "reason": None,
            "actor_id": None,
            "created_at": None,
        }]

    entity_ids = [str(r["entity_id"]) for r in rows if r.get("entity_id")]
    meta_by_id: dict[str, dict] = {}
    if entity_ids:
        t_rows = (
            client.table(table)
            .select("id,test_id,title,status,created_at,updated_at")
            .in_("id", entity_ids)
            .execute()
        ).data or []
        meta_by_id = {str(r["id"]): r for r in t_rows if isinstance(r, dict) and r.get("id")}

    versions = []
    for row in rows:
        eid = str(row["entity_id"])
        meta = meta_by_id.get(eid) or {}
        versions.append({
            "entity_id": eid,
            "code": meta.get("test_id"),
            "title": meta.get("title"),
            "status": meta.get("status"),
            "version_no": int(row.get("version_no") or 1),
            "role": row.get("role"),
            "replaced_by": str(row["replaced_by"]) if row.get("replaced_by") else None,
            "reason": row.get("reason"),
            "actor_id": str(row["actor_id"]) if row.get("actor_id") else None,
            "created_at": row.get("created_at") or meta.get("created_at"),
            "submitted_attempt_count": count_submitted_attempts(client, kind, eid),
        })

    versions.sort(key=lambda v: v["version_no"], reverse=True)
    return {
        "kind": kind,
        "family_id": family_id,
        "current_entity_id": next(
            (v["entity_id"] for v in versions if v.get("role") == "current"),
            str(entity_id),
        ),
        "versions": versions,
    }


def resolve_version_entity_id(client: Any, kind: str, family_member_id: str, target_id: str) -> str:
    """Confirm ``target_id`` is a valid UUID and belongs to the same family (D4)."""
    normalized_target = parse_uuid_or_none(target_id)
    if normalized_target is None:
        raise HTTPException(
            422,
            f"Mã phiên bản '{clip_user_value(target_id)}' không hợp lệ (không phải UUID).",
        )
    src = get_version_info(client, kind, family_member_id)
    tgt = get_version_info(client, kind, normalized_target)
    if src["family_id"] != tgt["family_id"]:
        raise HTTPException(
            404,
            f"Phiên bản '{clip_user_value(normalized_target)}' không thuộc cùng họ đề.",
        )
    return normalized_target
