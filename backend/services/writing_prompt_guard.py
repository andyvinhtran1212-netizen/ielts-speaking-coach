"""Mục 936 · D-1210 (WR-PROMPT-EDIT-IN-USE-1): shared guard before editing a Writing prompt in use."""
from __future__ import annotations

import logging
from typing import Any, Optional

from fastapi import HTTPException

from services.writing_image_access import canonical_image_ref

logger = logging.getLogger(__name__)

_PAGE_SIZE = 1000
_IN_CHUNK = 200


def normalize_prompt_text(value: Any) -> str:
    # The admin form always sends the text trimmed, so outer whitespace on a stored
    # row must not count as a content change (a title edit would ask for nothing).
    return str(value or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def prompt_content_changed(current: dict, patch: dict) -> bool:
    """True iff prompt_text, task_type, or canonical image really differs from `current`."""
    if "prompt_text" in patch:
        if normalize_prompt_text(patch.get("prompt_text")) != normalize_prompt_text(current.get("prompt_text")):
            return True
    next_task_type = patch.get("task_type", current.get("task_type"))
    if next_task_type != current.get("task_type"):
        return True
    if "prompt_image_url" in patch or "prompt_image_public_id" in patch or "task_type" in patch:
        if next_task_type != "task1_academic":
            next_url = None
            next_pid = None
        else:
            next_url = patch.get("prompt_image_url", current.get("prompt_image_url"))
            next_pid = patch.get("prompt_image_public_id", current.get("prompt_image_public_id"))
        if canonical_image_ref(next_url) != canonical_image_ref(current.get("prompt_image_url")):
            return True
        if next_pid != current.get("prompt_image_public_id"):
            return True
    return False


def _paged_select(db, table: str, cols: str, apply_filters) -> list[dict]:
    out: list[dict] = []
    start = 0
    while True:
        page = (
            apply_filters(db.table(table).select(cols))
            .order("id")
            .range(start, start + _PAGE_SIZE - 1)
            .execute()
            .data
        ) or []
        out.extend(page)
        if len(page) < _PAGE_SIZE:
            return out
        start += _PAGE_SIZE


def _max_ts(a: Optional[str], b: Optional[str]) -> Optional[str]:
    sa = str(a or "").strip()
    sb = str(b or "").strip()
    if not sa:
        return sb or None
    if not sb:
        return sa
    return sa if sa >= sb else sb


def count_in_progress_for_prompt(db, prompt_id: str) -> dict:
    """Count assigned and self-practice learners actively mid-draft on `prompt_id`.

    Raises HTTPException(503) if any count query fails (fail-closed: never save).
    """
    pid = str(prompt_id)
    try:
        assignments = _paged_select(
            db,
            "writing_assignments",
            "id, status, started_at",
            lambda q: q.eq("prompt_id", pid).in_("status", ["in_progress", "pending"]),
        )
        assignment_ids = [str(a["id"]) for a in assignments if a.get("id")]
        draft_by_assignment: dict[str, dict] = {}
        for i in range(0, len(assignment_ids), _IN_CHUNK):
            chunk = assignment_ids[i:i + _IN_CHUNK]
            draft_rows = (
                db.table("writing_drafts")
                .select("assignment_id, draft_text, updated_at")
                .in_("assignment_id", chunk)
                .execute()
                .data
            ) or []
            for d in draft_rows:
                aid = str(d.get("assignment_id") or "")
                if aid and str(d.get("draft_text") or "").strip():
                    draft_by_assignment[aid] = d

        assigned = 0
        last_saved_at: Optional[str] = None
        for a in assignments:
            draft = draft_by_assignment.get(str(a.get("id") or ""))
            if a.get("status") != "in_progress" and not a.get("started_at") and draft is None:
                continue
            assigned += 1
            # The last save is the draft row's own clock; the assignment row also
            # moves for lease renewals and admin edits.
            last_saved_at = _max_ts(last_saved_at, (draft or {}).get("updated_at"))

        sp_rows = _paged_select(
            db,
            "writing_self_practice_sessions",
            "id, status, draft_text, updated_at",
            lambda q: q.eq("prompt_id", pid).in_("status", ["in_progress", "submitting"]),
        )
        self_practice = 0
        for s in sp_rows:
            if str(s.get("draft_text") or "").strip():
                self_practice += 1
                last_saved_at = _max_ts(last_saved_at, s.get("updated_at"))
    except Exception as exc:  # noqa: BLE001 — fail-closed on count error
        logger.warning("[writing-prompt] in-use count failed prompt=%s: %s", pid, exc)
        raise HTTPException(
            503,
            "Không kiểm tra được số học viên đang làm bài theo đề này. Vui lòng thử lại.",
        ) from exc

    return {
        "assigned": assigned,
        "self_practice": self_practice,
        "last_saved_at": last_saved_at,
    }


def check_prompt_edit_in_use(
    db,
    prompt_id: str,
    current: dict,
    patch: dict,
    *,
    confirm_in_progress: bool,
) -> None:
    """Block content edits to a prompt with active drafts unless explicitly confirmed.

    Note: between the 409 prompt and the admin clicking "Vẫn lưu", another learner
    may start a draft; that race is explicitly accepted (Mục 936 Phản biện #7).
    """
    if confirm_in_progress or not prompt_content_changed(current, patch):
        return
    counts = count_in_progress_for_prompt(db, prompt_id)
    total = counts["assigned"] + counts["self_practice"]
    if total > 0:
        raise HTTPException(
            409,
            {
                "code": "prompt_in_use",
                "assigned": counts["assigned"],
                "self_practice": counts["self_practice"],
                "last_saved_at": counts["last_saved_at"],
                "message": f"{total} học viên có bài đang viết dở theo đề này.",
            },
        )
