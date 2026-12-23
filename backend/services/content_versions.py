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
_SUBMITTED_STATUSES = ("submitted", "completed")
_NON_ANSWER_EX_KEYS = ("answer", "answers", "accepted_answers", "alternatives", "grading_rules")


def _paged_select(build_query, page_size: int = 500) -> list[dict]:
    probe = build_query(None)
    if not hasattr(probe, "limit") or not hasattr(probe, "gt"):
        return list(getattr(probe.execute(), "data", None) or [])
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
        if last_id is not None and hasattr(q, "gt"):
            q = q.gt("id", last_id)
        if hasattr(q, "order"):
            q = q.order("id")
        return q

    rows = _paged_select(_build)
    return {
        str(r["entity_id"])
        for r in rows
        if isinstance(r, dict) and r.get("entity_id") is not None and r.get("role") != "current"
    }


def exclude_non_current_query(query: Any, non_current_ids: set[str], *, column: str = "id") -> Any:
    """Apply SQL exclusion of non-current IDs so totals and pagination remain exact."""
    if not non_current_ids:
        return query
    return query.not_.in_(column, sorted(non_current_ids))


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
    """Read protected dependencies through migration 306's canonical RPC."""
    try:
        res = client.rpc(
            "fn_mock_paper_dependencies",
            {"p_skill": skill, "p_id": str(entity_id)},
        ).execute()
        data = getattr(res, "data", None)
        return data if isinstance(data, list) else []
    except Exception as exc:
        logger.warning("fn_mock_paper_dependencies failed skill=%s id=%s: %s", skill, entity_id, exc)
        return []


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


def format_replace_dry_run_warning(version_no: int, submitted_count: int) -> str:
    return f"Sẽ thay bản {int(version_no)}, bản cũ vào lịch sử, giữ {int(submitted_count)} bài nộp."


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


def classify_reading_import_diff(
    existing_passages: list[dict],
    existing_questions: list[dict],
    incoming_plan: dict,
) -> dict[str, Any]:
    """Classify Reading L3 import diff for Luật 2a (D-883).

    Returns:
      - ``{"mode": "identical", "updates": []}``
      - ``{"mode": "answer_key_only", "updates": [...], "changed_fields": ["answer"]}``
      - ``{"mode": "structural", "updates": []}``
    """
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
        for field in ("passage_order", "title", "body_markdown"):
            if (ex_p.get(field) or "") != (in_p.get(field) or ""):
                return {"mode": "structural", "updates": []}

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
    for key, ex_q in ex_q_by_key.items():
        in_q = in_q_by_key[key]
        if (ex_q.get("question_type") or "") != (in_q.get("question_type") or ""):
            return {"mode": "structural", "updates": []}
        if (ex_q.get("prompt") or "") != (in_q.get("prompt") or ""):
            return {"mode": "structural", "updates": []}
        if _strip_image_template(ex_q.get("payload")) != _strip_image_template(in_q.get("payload")):
            return {"mode": "structural", "updates": []}
        if ex_q.get("answer") != in_q.get("answer"):
            updates.append({"id": str(ex_q["id"]), "answer": in_q.get("answer")})

    if not updates:
        return {"mode": "identical", "updates": []}
    return {"mode": "answer_key_only", "updates": updates, "changed_fields": ["answer"]}


def _strip_listening_answers(payload: Any) -> dict:
    if not isinstance(payload, dict):
        return {}
    cleaned = {k: v for k, v in payload.items() if k not in _NON_ANSWER_EX_KEYS}
    if isinstance(payload.get("questions"), list):
        qs = []
        for q in payload["questions"]:
            if isinstance(q, dict):
                qs.append({k: v for k, v in q.items() if k not in _NON_ANSWER_EX_KEYS})
            else:
                qs.append(q)
        cleaned["questions"] = qs
    return cleaned


def classify_listening_import_diff(
    existing_sections: list[dict],
    existing_exercises: list[dict],
    incoming_sections: list[dict],
) -> dict[str, Any]:
    """Classify Listening full-test import diff for Luật 2a (D-883)."""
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
        if (ex_sec.get("transcript") or "") != (in_row.get("transcript") or ""):
            return {"mode": "structural", "updates": []}
        for ex in in_sec.get("exercise_rows") or []:
            key = (snum, str(ex.get("exercise_type") or ""), int(ex.get("order_num") or 0))
            in_by_key[key] = ex

    if set(ex_by_key) != set(in_by_key):
        return {"mode": "structural", "updates": []}

    updates: list[dict[str, Any]] = []
    for key, ex in ex_by_key.items():
        in_ex = in_by_key[key]
        if _strip_listening_answers(ex.get("payload")) != _strip_listening_answers(in_ex.get("payload")):
            return {"mode": "structural", "updates": []}
        if ex.get("payload") != in_ex.get("payload"):
            updates.append({"id": str(ex["id"]), "payload": in_ex.get("payload")})

    if not updates:
        return {"mode": "identical", "updates": []}
    return {"mode": "answer_key_only", "updates": updates, "changed_fields": ["answer"]}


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
    """Confirm ``target_id`` belongs to the same family as ``family_member_id``."""
    src = get_version_info(client, kind, family_member_id)
    tgt = get_version_info(client, kind, target_id)
    if src["family_id"] != tgt["family_id"]:
        raise HTTPException(
            404,
            f"Phiên bản '{clip_user_value(target_id)}' không thuộc cùng họ đề.",
        )
    return str(target_id)
