"""services/class_archive_service.py — class archive and restore (CLASSARCHIVE-0030).

Migration 337 owns the invariants: ``fn_archive_cohort`` / ``fn_restore_cohort``
lock the class row, write the flag, the archive metadata and one
``class_lifecycle_audit`` row in one transaction, and are idempotent (a repeat
writes no audit row). ``fn_cohort_archive_counts`` feeds the confirm dialog.
All three are service-role only and return NULL for an unknown class.

Definitions (spec §Definitions):
- archived class: ``is_active = false AND archived_at IS NOT NULL``;
- legacy inactive class: ``is_active = false AND archived_at IS NULL``. It was
  inactive before 337 and keeps today's behaviour until an admin applies the
  archive ("Áp dụng lưu trữ") or restores it.

Every helper here is synchronous; async routes call them through
``asyncio.to_thread``.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from fastapi import HTTPException

logger = logging.getLogger(__name__)

ARCHIVE_REASON_MAX = 500
_ID_CHUNK = 100

COHORT_ARCHIVED_CODE = "cohort_archived"
# research.md §4.1 — one message per audience.
COHORT_ARCHIVED_STAFF_MESSAGE = (
    "Lớp đã lưu trữ — khôi phục lớp trước khi thêm học viên hoặc giao bài."
)
COHORT_ARCHIVED_LEARNER_MESSAGE = (
    "Lớp đã lưu trữ — bài này không nhận bài nộp mới. Bài và bản nháp của bạn vẫn được giữ."
)

_COUNT_KEYS = ("active_members", "open_writing_gives", "open_class_items", "unused_class_codes")
_ARCHIVE_STATUSES = ("archived", "already_archived")
_RESTORE_STATUSES = ("restored", "not_archived")


class ClassArchiveReceiptError(RuntimeError):
    """An RPC answered with a shape this backend does not understand."""


# ── State ────────────────────────────────────────────────────────────────

def is_cohort_archived(row: Optional[Mapping[str, Any]]) -> bool:
    """True for an archived class only; a legacy inactive class is not."""
    if not row:
        return False
    return row.get("is_active") is False and row.get("archived_at") is not None


def is_legacy_inactive(row: Optional[Mapping[str, Any]]) -> bool:
    """True for a class that was inactive before 337 and is not enforced."""
    if not row:
        return False
    return row.get("is_active") is False and row.get("archived_at") is None


def cohort_accepts_work(db, cohort_id: Optional[str]) -> bool:
    """False only when ``cohort_id`` names an archived class.

    Reads ``select("*")`` so a schema without the 337 columns still answers
    (every class then accepts work, as before 337). An unknown class or a NULL
    id accepts work here; the caller's own lookup decides the 404. A DB error
    propagates: a gate must not open on a failed read.
    """
    if not cohort_id:
        return True
    rows = (
        db.table("cohorts").select("*").eq("id", str(cohort_id)).limit(1).execute()
    ).data or []
    return not (rows and is_cohort_archived(rows[0]))


def archived_cohort_ids(db, cohort_ids) -> set:
    """The subset of ``cohort_ids`` that are archived classes (legacy ones are not).

    ``select("*")`` for the same pre-337 tolerance as ``cohort_accepts_work``.
    A DB error propagates.
    """
    ids = list(dict.fromkeys(str(value) for value in cohort_ids if value))
    archived: set = set()
    for offset in range(0, len(ids), _ID_CHUNK):
        rows = (
            db.table("cohorts").select("*").in_("id", ids[offset:offset + _ID_CHUNK])
            .execute()
        ).data or []
        archived.update(str(row["id"]) for row in rows
                        if isinstance(row, dict) and row.get("id") and is_cohort_archived(row))
    return archived


def archived_cohort_rows(db, cohort_ids) -> dict:
    """``{id: row}`` for the archived classes among ``cohort_ids`` (``select("*")``).

    Like ``archived_cohort_ids`` but keeps ``archived_at`` for a clock
    comparison (``cohort_archived_by``). A DB error propagates.
    """
    ids = list(dict.fromkeys(str(value) for value in cohort_ids if value))
    archived: dict = {}
    for offset in range(0, len(ids), _ID_CHUNK):
        rows = (
            db.table("cohorts").select("*").in_("id", ids[offset:offset + _ID_CHUNK])
            .execute()
        ).data or []
        archived.update((str(row["id"]), row) for row in rows
                        if isinstance(row, dict) and row.get("id") and is_cohort_archived(row))
    return archived


def cohort_archive_row(db, cohort_id: Optional[str]) -> Optional[dict]:
    """The class row (``select("*")``) or ``None``; a DB error propagates."""
    if not cohort_id:
        return None
    rows = (
        db.table("cohorts").select("*").eq("id", str(cohort_id)).limit(1).execute()
    ).data or []
    return rows[0] if rows and isinstance(rows[0], dict) else None


def require_cohort_accepts_work(db, cohort_id: Optional[str], *, learner: bool = False) -> None:
    """Raise the 409 ``cohort_archived`` when ``cohort_id`` names an archived class."""
    if not cohort_accepts_work(db, cohort_id):
        raise cohort_archived_error(learner=learner)


def class_item_cohort_id(db, item_id: Optional[str]) -> Optional[str]:
    """The class of one class assignment item, ``None`` when unknown.

    A DB error propagates.
    """
    if not item_id:
        return None
    items = (
        db.table("class_assignment_items").select("assignment_id")
        .eq("id", str(item_id)).limit(1).execute()
    ).data or []
    if not items or not items[0].get("assignment_id"):
        return None
    rows = (
        db.table("class_assignments").select("cohort_id")
        .eq("id", str(items[0]["assignment_id"])).limit(1).execute()
    ).data or []
    return str(rows[0]["cohort_id"]) if rows and rows[0].get("cohort_id") else None


def _load_resume_class_context(
    db, item_ids,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], set[str]]:
    """Shared 3 batched read rounds for Resume class items (items -> assignments -> cohorts)."""
    ids = list(dict.fromkeys(str(value) for value in item_ids if value))
    if not ids:
        return {}, {}, set()
    items_by_id: dict[str, dict[str, Any]] = {}
    for offset in range(0, len(ids), _ID_CHUNK):
        rows = (
            db.table("class_assignment_items")
            .select("id, assignment_id, student_id, submitted_at")
            .in_("id", ids[offset:offset + _ID_CHUNK])
            .execute()
        ).data or []
        for row in rows:
            if isinstance(row, dict) and row.get("id") and row.get("assignment_id"):
                items_by_id[str(row["id"])] = row
    assignment_ids = list(dict.fromkeys(str(r["assignment_id"]) for r in items_by_id.values()))
    if not assignment_ids:
        return items_by_id, {}, set()
    assignments_by_id: dict[str, dict[str, Any]] = {}
    for offset in range(0, len(assignment_ids), _ID_CHUNK):
        rows = (
            db.table("class_assignments")
            .select("id, cohort_id, status, publish_at, due_at")
            .in_("id", assignment_ids[offset:offset + _ID_CHUNK])
            .execute()
        ).data or []
        for row in rows:
            if isinstance(row, dict) and row.get("id") and row.get("cohort_id"):
                assignments_by_id[str(row["id"])] = row
    archived_cohorts = archived_cohort_ids(
        db, (str(a["cohort_id"]) for a in assignments_by_id.values())
    )
    return items_by_id, assignments_by_id, archived_cohorts


def archived_class_item_ids(db, item_ids) -> set[str]:
    """The subset of ``class_assignment_item_id`` values whose class is archived.

    Runs at most 3 batched read rounds (items -> assignments -> cohorts) and
    0 reads when ``item_ids`` is empty. Unknown items, assignments, or cohorts
    are not included (rows are kept, matching ``cohort_accepts_work``). Legacy
    inactive classes (``archived_at IS NULL``) are not included. DB errors
    propagate so callers mark the block degraded instead of hiding rows.
    """
    items_by_id, assignments_by_id, archived_cohorts = _load_resume_class_context(db, item_ids)
    if not archived_cohorts:
        return set()
    return {
        item_id
        for item_id, item in items_by_id.items()
        if str((assignments_by_id.get(str(item["assignment_id"])) or {}).get("cohort_id") or "")
        in archived_cohorts
    }


def resume_class_item_state(
    db, item_ids, *, now: Optional[datetime] = None,
) -> tuple[set[str], dict[str, dict[str, Any]], set[str]]:
    """Mục 927 · D-1200: extend the 903 3-read batch with class due metadata.

    Returns ``(archived_item_ids, due_meta_by_item_id, refused_item_ids)`` where
    each entry in ``due_meta_by_item_id`` carries
    ``{"class_due_at": str, "class_closed": bool}``. ``refused_item_ids`` are the
    items whose assignment takes no work now, handed in or not: class dictation
    cannot be reopened there (``validate_class_item_for_test``), so callers drop
    its Resume row even when ``due_meta_by_item_id`` has no entry for the item.
    Adds at most 1 batched read of ``student_cohort_memberships`` when there is
    at least one non-archived, open, unsubmitted class item with a deadline.
    Omits entries when: no deadline, already submitted (retake), assignment not
    open, or learner is no longer an active member of the class. DB errors
    propagate so callers mark the block degraded.
    """
    items_by_id, assignments_by_id, archived_cohorts = _load_resume_class_context(db, item_ids)
    if not items_by_id:
        return set(), {}, set()

    from services.class_assignment_service import (
        is_accepting_submissions,
        is_assignment_open,
    )

    ref_now = now or datetime.now(timezone.utc)
    archived_items: set[str] = set()
    refused_items: set[str] = set()
    candidates: list[tuple[str, str, str, dict[str, Any]]] = []
    for item_id, item in items_by_id.items():
        assignment = assignments_by_id.get(str(item["assignment_id"]))
        if not assignment:
            continue
        cohort_id = str(assignment.get("cohort_id") or "")
        if cohort_id in archived_cohorts:
            archived_items.add(item_id)
            continue
        if not is_accepting_submissions(assignment, now=ref_now):
            refused_items.add(item_id)
        due_at = assignment.get("due_at")
        if not due_at or item.get("submitted_at"):
            continue
        if not is_assignment_open(assignment, now=ref_now):
            continue
        student_id = str(item.get("student_id") or "")
        if not student_id or not cohort_id:
            continue
        candidates.append((item_id, student_id, cohort_id, assignment))

    if not candidates:
        return archived_items, {}, refused_items

    student_ids = list(dict.fromkeys(sid for _, sid, _, _ in candidates))
    cohort_ids = list(dict.fromkeys(cid for _, _, cid, _ in candidates))
    active_pairs: set[tuple[str, str]] = set()
    for s_off in range(0, len(student_ids), _ID_CHUNK):
        s_chunk = student_ids[s_off:s_off + _ID_CHUNK]
        for c_off in range(0, len(cohort_ids), _ID_CHUNK):
            c_chunk = cohort_ids[c_off:c_off + _ID_CHUNK]
            rows = (
                db.table("student_cohort_memberships")
                .select("student_id, cohort_id")
                .in_("student_id", s_chunk)
                .in_("cohort_id", c_chunk)
                .eq("is_active", True)
                .execute()
            ).data or []
            for row in rows:
                if isinstance(row, dict) and row.get("student_id") and row.get("cohort_id"):
                    active_pairs.add((str(row["student_id"]), str(row["cohort_id"])))

    due_meta: dict[str, dict[str, Any]] = {}
    for item_id, student_id, cohort_id, assignment in candidates:
        if (student_id, cohort_id) not in active_pairs:
            continue
        due_meta[item_id] = {
            "class_due_at": str(assignment["due_at"]),
            "class_closed": item_id in refused_items,
        }
    return archived_items, due_meta, refused_items


def require_class_item_accepts_work(db, item_id: Optional[str], *,
                                    learner: bool = False) -> None:
    """``require_cohort_accepts_work`` for the class of a class assignment item."""
    require_cohort_accepts_work(db, class_item_cohort_id(db, item_id), learner=learner)


def require_class_attempt_accepts_work(db, attempt: Mapping[str, Any], *,
                                       surface: str) -> None:
    """FR-004 (Variant A) for a class-linked test attempt being handed in.

    An attempt with a ``class_assignment_item_id`` whose class is archived gets
    the learner 409 ``cohort_archived``, also when it was started before the
    archive (research.md §5 "Class item start/submit"). A legacy inactive
    class and an attempt without a class item pass. A failed read refuses
    with a generic 500 (no DB text): a gate must not open on a failed read.
    """
    item_id = attempt.get("class_assignment_item_id")
    if not item_id:
        return
    try:
        require_class_item_accepts_work(db, item_id, learner=True)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[%s] class archive check failed attempt=%s: %s",
                     surface, attempt.get("id"), exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra trạng thái lớp. Vui lòng thử lại.") from None


def cohort_archived_by(cohort_row: Optional[Mapping[str, Any]], at: Any) -> bool:
    """True when the class is archived and its ``archived_at`` is at or before ``at``.

    A missing or unreadable ``at`` counts as after the archive.
    """
    if not is_cohort_archived(cohort_row):
        return False
    archived = _parse_ts(cohort_row.get("archived_at"))
    moment = _parse_ts(at)
    return archived is None or moment is None or moment >= archived


def archive_finish_allowed(assignment: Mapping[str, Any],
                           cohort_row: Optional[Mapping[str, Any]]) -> bool:
    """D3: a timed Writing give started before the archive may still be finished.

    True only for an archived class, a timed give, not yet submitted, whose
    ``started_at`` is strictly before ``cohorts.archived_at``.
    """
    if not is_cohort_archived(cohort_row) or assignment.get("submitted_at"):
        return False
    if not assignment.get("is_timed"):
        return False
    started = _parse_ts(assignment.get("started_at"))
    archived = _parse_ts(cohort_row.get("archived_at"))
    return bool(started and archived and started < archived)


def _parse_ts(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


# ── 409 mapping ──────────────────────────────────────────────────────────

def cohort_archived_error(*, learner: bool = False) -> HTTPException:
    """The one 409 shape for a write refused because the class is archived."""
    return HTTPException(409, {
        "code": COHORT_ARCHIVED_CODE,
        "message": COHORT_ARCHIVED_LEARNER_MESSAGE if learner else COHORT_ARCHIVED_STAFF_MESSAGE,
    })


# The guards ``RAISE EXCEPTION 'cohort_archived'`` (P0001, DETAIL = class id).
# Match that message, not the token anywhere in the text (#2203 review P3-4):
# PostgREST's error dict, or a psql/psycopg "ERROR:  cohort_archived" line.
_GUARD_TEXT = re.compile(
    r"""['"]message['"]\s*:\s*['"]cohort_archived['"]"""
    r"""|(?m:^(?:.*\bERROR:\s+)?cohort_archived\s*$)"""
)


def is_cohort_archived_error(exc: BaseException) -> bool:
    """True for the ``cohort_archived`` raise of the 337/346 guards."""
    if isinstance(exc, HTTPException):
        return False
    message = getattr(exc, "message", None)
    if isinstance(message, str):
        # postgrest APIError: the structured fields are authoritative.
        return (message.strip() == COHORT_ARCHIVED_CODE
                and getattr(exc, "code", None) in (None, "P0001"))
    return bool(_GUARD_TEXT.search(str(exc)))


def raise_if_cohort_archived(exc: BaseException, *, learner: bool = False) -> None:
    """Re-raise a ``cohort_archived`` DB refusal as the 409; a no-op otherwise.

    Callers check ``student_service.raise_if_student_archived`` first
    (research.md §4.1 precedence).
    """
    if is_cohort_archived_error(exc):
        raise cohort_archived_error(learner=learner) from None


# ── Reason ───────────────────────────────────────────────────────────────

def normalize_reason(reason: Optional[str]) -> Optional[str]:
    """Trimmed reason, ``None`` when empty (D5). Raises ``ValueError`` past 500."""
    if reason is None:
        return None
    text = reason.strip()
    if not text:
        return None
    if len(text) > ARCHIVE_REASON_MAX:
        raise ValueError("archive_reason_too_long")
    return text


def is_reason_too_long_error(exc: BaseException) -> bool:
    return "archive_reason_too_long" in str(exc)


# ── RPCs ─────────────────────────────────────────────────────────────────

def _rpc_object(data: Any) -> Any:
    # PostgREST returns a scalar jsonb as the value itself; tolerate a
    # one-element list as other RPC callers do.
    if isinstance(data, list):
        return data[0] if data else None
    return data


def _check_counts(counts: Any) -> dict:
    if not isinstance(counts, dict) or any(
        not isinstance(counts.get(key), int) or isinstance(counts.get(key), bool)
        for key in _COUNT_KEYS
    ):
        raise ClassArchiveReceiptError("counts")
    return {key: counts[key] for key in _COUNT_KEYS}


def archive_preview(db, cohort_id: str) -> Optional[dict]:
    """What an archive would close now; ``None`` for an unknown class."""
    data = _rpc_object(
        db.rpc("fn_cohort_archive_counts", {"p_cohort_id": cohort_id}).execute().data
    )
    if data is None:
        return None
    return _check_counts(data)


def archive_class(db, *, cohort_id: str, actor_id: str,
                  reason: Optional[str] = None) -> Optional[dict]:
    """``fn_archive_cohort``; ``None`` for an unknown class.

    ``status`` is ``archived`` (one audit row; ``legacy_upgrade`` is true for
    "Áp dụng lưu trữ" on a legacy inactive class) or ``already_archived`` (no
    audit row).
    """
    data = _rpc_object(db.rpc("fn_archive_cohort", {
        "p_cohort_id": cohort_id,
        "p_actor": actor_id,
        "p_reason": reason,
    }).execute().data)
    if data is None:
        return None
    if not isinstance(data, dict) or data.get("status") not in _ARCHIVE_STATUSES:
        raise ClassArchiveReceiptError("archive")
    if data["status"] == "archived":
        _check_counts(data.get("counts"))
        if not isinstance(data.get("legacy_upgrade"), bool):
            raise ClassArchiveReceiptError("archive")
    return data


def restore_class(db, *, cohort_id: str, actor_id: str,
                  reason: Optional[str] = None) -> Optional[dict]:
    """``fn_restore_cohort``; ``None`` for an unknown class.

    ``status`` is ``restored`` (one audit row; ``was_legacy`` is true when a
    legacy inactive class is cleared) or ``not_archived`` (no audit row).
    """
    data = _rpc_object(db.rpc("fn_restore_cohort", {
        "p_cohort_id": cohort_id,
        "p_actor": actor_id,
        "p_reason": reason,
    }).execute().data)
    if data is None:
        return None
    if not isinstance(data, dict) or data.get("status") not in _RESTORE_STATUSES:
        raise ClassArchiveReceiptError("restore")
    if data["status"] == "restored":
        _check_counts(data.get("counts"))
        if not isinstance(data.get("was_legacy"), bool):
            raise ClassArchiveReceiptError("restore")
    return data
