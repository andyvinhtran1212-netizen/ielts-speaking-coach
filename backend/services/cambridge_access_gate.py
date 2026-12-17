"""Cambridge cohort membership and approved-only review gates (D-047 + D-055).

Rules:
- Only learners currently in an active cohort may open or start Cambridge papers
  (or browse them in public catalogs).
- Learners whose cohort has ended may still review submitted Cambridge attempts
  they own (including Vietnamese translations and admin-approved solutions), but
  may not open new Cambridge tests/attempts.
- Outside-cohort (never in a cohort) and anonymous learners may neither open
  Cambridge tests nor receive Cambridge solutions/explanations/translations.
- Only admin-approved Cambridge explanations may be exposed; unapproved drafts
  are withheld even for cohort learners.
"""

from __future__ import annotations

import logging
import re
from typing import Any, Iterable, Literal

from fastapi import HTTPException

from services.class_membership_service import active_cohort_ids_for_student

logger = logging.getLogger(__name__)

CohortStatus = Literal["active", "ended", "outside"]

CAMBRIDGE_COHORT_REQUIRED_MESSAGE = "Đề Cambridge chỉ dành cho học viên đang thuộc lớp."
CAMBRIDGE_REVIEW_OUTSIDE_MESSAGE = "Lời giải và bản dịch đề Cambridge chỉ dành cho học viên của trung tâm."

_CATALOG_PAGE_SIZE = 1000
_CAMBRIDGE_CODE_RE = re.compile(r"(?:^|[-_/])cam(?:bridge)?(?:$|[-_/\d])", re.IGNORECASE)
_APPROVED_EDITORIAL = frozenset({"APPROVED", "EDITORIAL_APPROVED"})
_APPROVED_RIGHTS = frozenset({"APPROVED", "RIGHTS_APPROVED"})
_COHORT_ATTEMPT_PURPOSES = frozenset({"assigned_practice", "mock_delivery"})


def _looks_cambridge_code(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    text = value.strip()
    return bool(text and _CAMBRIDGE_CODE_RE.search(text))


def _meta_is_cambridge(meta: Any) -> bool:
    if not isinstance(meta, dict):
        return False
    if meta.get("is_cambridge") is True:
        return True
    if _looks_cambridge_code(meta.get("source_test_id")):
        return True
    if _looks_cambridge_code(meta.get("source_package_id")):
        return True
    source = str(meta.get("source") or meta.get("content_source") or "").strip().lower()
    return source == "cambridge"


def is_cambridge_paper(
    paper_row: dict | None = None,
    *,
    passages: Iterable[dict] | None = None,
    sections: Iterable[dict] | None = None,
    has_web_explanations: bool = False,
) -> bool:
    """Return True when the paper/passage is identifiable as Cambridge source."""
    if has_web_explanations:
        return True
    if isinstance(paper_row, dict):
        if _looks_cambridge_code(paper_row.get("test_id")) or _looks_cambridge_code(paper_row.get("slug")):
            return True
        if _meta_is_cambridge(paper_row.get("metadata")):
            return True
    for group in (passages, sections):
        if not group:
            continue
        for row in group:
            if not isinstance(row, dict):
                continue
            if _looks_cambridge_code(row.get("slug")) or _meta_is_cambridge(row.get("metadata")):
                return True
    return False


def _inactive_cohort_ids(db, cohort_ids: list[str]) -> set[str]:
    if not cohort_ids:
        return set()
    rows = (
        db.table("cohorts")
        .select("id,is_active,archived_at")
        .in_("id", cohort_ids)
        .execute()
        .data
    ) or []
    return {
        str(row["id"])
        for row in rows
        if isinstance(row, dict)
        and row.get("id")
        and (row.get("archived_at") is not None or row.get("is_active") is False)
    }


def _has_any_membership_history(db, student_ids: list[str]) -> bool:
    if not student_ids:
        return False
    rows = (
        db.table("student_cohort_memberships")
        .select("id")
        .in_("student_id", student_ids)
        .limit(1)
        .execute()
        .data
    ) or []
    return bool(rows)


def _attempt_from_class_or_mock(attempt: dict | None) -> bool:
    if not isinstance(attempt, dict):
        return False
    if attempt.get("class_assignment_item_id") or attempt.get("sitting_id"):
        return True
    return attempt.get("attempt_purpose") in _COHORT_ATTEMPT_PURPOSES


def learner_cambridge_cohort_status(
    db,
    user_id: str | None,
    *,
    attempt: dict | None = None,
) -> CohortStatus:
    """Classify a learner as ``active`` (currently in class), ``ended`` (past class), or ``outside``."""
    if not user_id:
        return "outside"
    try:
        students = (
            db.table("students")
            .select("id,cohort_id,is_active,archived_at")
            .eq("user_id", str(user_id))
            .execute()
            .data
        ) or []
    except Exception as exc:
        logger.warning("[cambridge-gate] student lookup failed user=%s: %s", user_id, exc)
        raise HTTPException(
            503, "Không thể kiểm tra quyền truy cập đề Cambridge. Vui lòng thử lại."
        ) from exc

    if not students:
        return "ended" if _attempt_from_class_or_mock(attempt) else "outside"

    try:
        for student in students:
            if student.get("is_active") is False or student.get("archived_at") is not None:
                continue
            candidate_ids = active_cohort_ids_for_student(db, student, include_archived=False)
            if not candidate_ids:
                continue
            inactive = _inactive_cohort_ids(db, candidate_ids)
            if any(cid not in inactive for cid in candidate_ids):
                return "active"

        if any(s.get("cohort_id") for s in students):
            return "ended"
        student_ids = [str(s["id"]) for s in students if s.get("id")]
        if _has_any_membership_history(db, student_ids) or _attempt_from_class_or_mock(attempt):
            return "ended"
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("[cambridge-gate] cohort lookup failed user=%s: %s", user_id, exc)
        raise HTTPException(
            503, "Không thể kiểm tra quyền truy cập đề Cambridge. Vui lòng thử lại."
        ) from exc
    return "outside"


def require_active_cohort_for_cambridge(
    db,
    paper_row: dict | None,
    user_id: str | None,
    *,
    passages: Iterable[dict] | None = None,
    sections: Iterable[dict] | None = None,
) -> None:
    """Refuse opening/starting Cambridge content unless the learner is in an active cohort."""
    if not is_cambridge_paper(paper_row, passages=passages, sections=sections):
        return
    if learner_cambridge_cohort_status(db, user_id) != "active":
        raise HTTPException(403, CAMBRIDGE_COHORT_REQUIRED_MESSAGE)


def hidden_cambridge_ids(
    db,
    table: str,
    user_id: str | None,
    *,
    columns: str = "id,test_id,metadata",
    filters: dict[str, Any] | None = None,
) -> list[str]:
    """Return Cambridge row IDs in ``table`` to exclude BEFORE pagination/count."""
    rows: list[dict] = []
    start = 0
    while True:
        query = db.table(table).select(columns)
        for col, val in (filters or {}).items():
            query = query.eq(col, val)
        page = (
            query.order("id")
            .range(start, start + _CATALOG_PAGE_SIZE - 1)
            .execute()
            .data
        ) or []
        rows.extend(page)
        if len(page) < _CATALOG_PAGE_SIZE:
            break
        start += _CATALOG_PAGE_SIZE

    cam_ids = [str(row["id"]) for row in rows if isinstance(row, dict) and row.get("id") and is_cambridge_paper(row)]
    if not cam_ids:
        return []
    if learner_cambridge_cohort_status(db, user_id) == "active":
        return []
    return cam_ids


def hidden_cambridge_parent_ids(
    db,
    parent_ids: Iterable[str],
    user_id: str | None,
    *,
    table: str = "listening_tests",
    extra_parent_rows: Iterable[dict] | None = None,
) -> set[str]:
    """Return parent test IDs belonging to Cambridge papers when viewer lacks an active cohort."""
    ids = sorted({str(pid) for pid in parent_ids if pid})
    cam_ids: set[str] = set()
    for row in extra_parent_rows or ():
        if isinstance(row, dict) and row.get("id") and is_cambridge_paper(row):
            cam_ids.add(str(row["id"]))
    for start in range(0, len(ids), 100):
        rows = (
            db.table(table)
            .select("id,test_id,metadata")
            .in_("id", ids[start:start + 100])
            .execute()
            .data
        ) or []
        for row in rows:
            if isinstance(row, dict) and row.get("id") and is_cambridge_paper(row):
                cam_ids.add(str(row["id"]))
    if not cam_ids:
        return set()
    if learner_cambridge_cohort_status(db, user_id) == "active":
        return set()
    return cam_ids


def _set_unavailable_provenance(item: dict, keys: Iterable[str]) -> None:
    prov = item.get("context_provenance")
    if not isinstance(prov, dict):
        return
    for key in keys:
        if key in prov:
            prov[key] = "unavailable"


def _strip_fallback_solutions(skill: str, item: dict) -> None:
    """Clear legacy fallback solution/explanation/stepper/self_review while keeping web_explanation_object."""
    if "explanation" in item:
        item["explanation"] = None
    if skill == "reading":
        item["solution"] = None
        if "stepper" in item:
            item["stepper"] = None
    else:
        item["solution"] = {}
        if "self_review" in item:
            item["self_review"] = {}
    _set_unavailable_provenance(
        item,
        ("explanation", "solution", "self_review"),
    )


def _strip_item_solutions(skill: str, item: dict) -> None:
    item.pop("web_explanation_object", None)
    _set_unavailable_provenance(item, ("web_explanation_object",))
    _strip_fallback_solutions(skill, item)


def _has_explicit_approval_proof(solution: Any) -> bool:
    """Default-deny helper: standalone fallback solutions require explicit approval proof."""
    if not isinstance(solution, dict):
        return False
    if solution.get("ai_generated") is True:
        return False
    return (
        solution.get("editorial_status") in _APPROVED_EDITORIAL
        and solution.get("rights_status") in _APPROVED_RIGHTS
    )


_ADMIN_WITHHELD_APPROVED_PAPER_REASONS = frozenset({
    "disabled_by_admin",
    "waiting_for_admin_result_release",
    "waiting_for_admin_explanation_release",
    "post_test_capture_required",
})


def _has_paper_or_passage_translation_approval(
    web_access: dict | None,
    paper_row: dict | None,
    passage: dict | None,
) -> bool:
    """True only when translation visibility has paper-level or passage-level approval proof."""
    if isinstance(web_access, dict):
        if web_access.get("allowed") is True:
            return True
        if (
            web_access.get("allowed") is False
            and web_access.get("reason") in _ADMIN_WITHHELD_APPROVED_PAPER_REASONS
        ):
            return True
    if _has_explicit_approval_proof(paper_row) or _has_explicit_approval_proof((paper_row or {}).get("metadata")):
        return True
    if isinstance(passage, dict):
        if _has_explicit_approval_proof(passage) or _has_explicit_approval_proof(passage.get("metadata")):
            return True
    return False


def _strip_passage_translations(passages: list[dict] | None) -> bool:
    stripped = False
    for passage in passages or []:
        if isinstance(passage, dict):
            if str(passage.get("translation_vi") or "").strip():
                stripped = True
            passage["translation_vi"] = None
            prov = passage.get("context_provenance")
            if isinstance(prov, dict) and "translation_vi" in prov:
                prov["translation_vi"] = "unavailable"
    return stripped


def apply_cambridge_review_gate(
    db,
    *,
    skill: str,
    paper_row: dict | None,
    attempt: dict,
    review: list[dict],
    passages: list[dict] | None = None,
    web_access: dict | None,
    viewer_user_id: str | None,
    enforce_gate: bool,
) -> dict | None:
    """Enforce D-047 + D-055 on Reading/Listening post-submit review payloads."""
    if not enforce_gate:
        return web_access
    has_web = bool(web_access and web_access.get("has_content"))
    if not is_cambridge_paper(paper_row, passages=passages, has_web_explanations=has_web):
        return web_access

    status = learner_cambridge_cohort_status(
        db,
        None if attempt.get("anon_id") and viewer_user_id is None else viewer_user_id,
        attempt=attempt,
    )
    if status == "outside":
        _strip_passage_translations(passages)
        for item in review:
            if isinstance(item, dict):
                _strip_item_solutions(skill, item)
        if isinstance(web_access, dict) and web_access.get("allowed") is False:
            return web_access
        return {
            "has_content": has_web,
            "allowed": False,
            "reason": "cohort_membership_required",
            "content_version": web_access.get("content_version") if isinstance(web_access, dict) else None,
        }

    # Active or ended cohort: paper/passage-level translation approval is separate from
    # per-item fallback approval (D-061). Default-deny translations when paper/passage proof
    # is missing, including content_version_unavailable and item-only fallback approvals.
    for passage in passages or []:
        if isinstance(passage, dict) and not _has_paper_or_passage_translation_approval(
            web_access, paper_row, passage,
        ):
            _strip_passage_translations([passage])

    paper_web_approved = isinstance(web_access, dict) and web_access.get("allowed") is True
    paper_web_blocked = isinstance(web_access, dict) and web_access.get("allowed") is False
    stripped_any = False
    for item in review:
        if not isinstance(item, dict):
            continue
        if paper_web_blocked:
            _strip_item_solutions(skill, item)
        elif paper_web_approved:
            if not _has_explicit_approval_proof(item.get("solution")):
                _strip_fallback_solutions(skill, item)
        else:
            if not _has_explicit_approval_proof(item.get("solution")):
                if (
                    item.get("web_explanation_object")
                    or item.get("explanation")
                    or item.get("solution")
                    or item.get("stepper")
                    or item.get("self_review")
                ):
                    stripped_any = True
                _strip_item_solutions(skill, item)
    if not paper_web_approved and not paper_web_blocked and web_access is None and stripped_any:
        return {
            "has_content": False,
            "allowed": False,
            "reason": "content_release_gates_blocked",
            "content_version": None,
        }
    return web_access
