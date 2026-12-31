"""services/writing_assignment_status_sync.py — keep `writing_assignments.status`
in step with its submitted essay's lifecycle (W-ASSIGN-STATUS).

Before this module the only writer of `graded_at` / `delivered_at` was the admin
PATCH in `admin_writing_assignments.py`, so an assignment stayed `submitted`
forever after AI grading and after the essay was returned. The hooks below are
called from the essay lifecycle points:

  • AI grading finished (essay → graded)       → `mark_assignment_graded`
  • essay returned (essay → delivered)          → `mark_assignment_delivered`
      instructor_workflow.deliver, admin_writing._deliver_essay (single + bulk),
      essay_service.deliver_reviewed_essay (mock release)
  • delivery revoked (essay delivered→reviewed) → `revert_assignment_delivery`
      instructor_workflow.sync_revoke_review (both revoke paths call it)

Contract:
  • Best-effort — every function catches and logs; the grading / delivery /
    revoke flow that calls it never fails because of this sync.
  • Idempotent and forward-only — each UPDATE is guarded by the source status,
    so a re-run (same grading job, retried delivery) is a 0-row no-op and a
    regrade (essay back through grading → graded) never moves a `delivered`
    assignment backwards. Only an explicit revoke steps delivered → graded.
  • `pending` / `in_progress` assignments are never touched (no status guard
    admits them), and an essay without an assignment (self-practice, mock
    exam) matches 0 rows.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from database import supabase_admin

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def mark_assignment_graded(essay_id) -> bool:
    """submitted → graded (+ graded_at) once AI grading has persisted.
    Returns True on success (including 0-row no-op), False on error."""
    try:
        supabase_admin.table("writing_assignments").update({
            "status":    "graded",
            "graded_at": _now_iso(),
        }).eq("essay_id", str(essay_id)).eq("status", "submitted").execute()
        return True
    except Exception as exc:  # noqa: BLE001 — best-effort, never break grading
        logger.warning(
            "[assignment-sync] mark graded failed essay=%s: %s", essay_id, exc,
        )
        return False


def mark_assignment_delivered(essay_id) -> bool:
    """submitted|graded → delivered (+ delivered_at); back-fills graded_at when
    the assignment skipped the graded step (e.g. delivered before this sync
    existed, or the graded hook failed).
    Returns True on success (including 0-row no-op), False on error."""
    try:
        now = _now_iso()
        flipped = supabase_admin.table("writing_assignments").update({
            "status":       "delivered",
            "delivered_at": now,
        }).eq("essay_id", str(essay_id)).in_(
            "status", ["submitted", "graded"],
        ).execute()
        if flipped.data:
            supabase_admin.table("writing_assignments").update({
                "graded_at": now,
            }).eq("essay_id", str(essay_id)).eq(
                "status", "delivered",
            ).is_("graded_at", "null").execute()
        return True
    except Exception as exc:  # noqa: BLE001 — best-effort, never break delivery
        logger.warning(
            "[assignment-sync] mark delivered failed essay=%s: %s", essay_id, exc,
        )
        return False


def revert_assignment_delivery(essay_id) -> None:
    """delivered → graded (delivered_at cleared) when a return is revoked.
    graded_at is kept: the essay is still graded, only no longer returned."""
    try:
        supabase_admin.table("writing_assignments").update({
            "status":       "graded",
            "delivered_at": None,
        }).eq("essay_id", str(essay_id)).eq("status", "delivered").execute()
    except Exception as exc:  # noqa: BLE001 — best-effort, never break revoke
        logger.warning(
            "[assignment-sync] revert delivery failed essay=%s: %s", essay_id, exc,
        )


def revert_assignment_to_submitted(essay_id) -> None:
    """graded → submitted (graded_at & delivered_at cleared) when AI grading
    fails without a restorable prior grade. Preserves `delivered` (only an
    explicit revoke leaves delivered) and respects the 5-state CHECK constraint
    (never writes 'failed'). Best-effort."""
    try:
        supabase_admin.table("writing_assignments").update({
            "status":       "submitted",
            "graded_at":    None,
            "delivered_at": None,
        }).eq("essay_id", str(essay_id)).eq("status", "graded").execute()
    except Exception as exc:  # noqa: BLE001 — best-effort, never break failure path
        logger.warning(
            "[assignment-sync] revert to submitted failed essay=%s: %s", essay_id, exc,
        )


_ALLOWED_ASSIGNMENT_STATUSES = frozenset({
    "pending", "in_progress", "submitted", "graded", "delivered",
})
_RECONCILE_PAGE_SIZE = 1000
_RECONCILE_ID_CHUNK = 200


def _paged_linked_assignments(db) -> list[dict]:
    """Fetch all `writing_assignments` rows with a non-null `essay_id`,
    ordered by `id` so PostgREST pagination never skips rows."""
    rows: list[dict] = []
    start = 0
    cols = "id, essay_id, status, submitted_at, graded_at, delivered_at"
    while True:
        batch = (
            db.table("writing_assignments")
            .select(cols)
            .not_.is_("essay_id", "null")
            .order("id")
            .range(start, start + _RECONCILE_PAGE_SIZE - 1)
            .execute()
            .data
            or []
        )
        if not batch:
            return rows
        rows.extend(batch)
        start += len(batch)


def _essays_by_id(db, essay_ids: list[str]) -> dict[str, dict]:
    found: dict[str, dict] = {}
    unique_ids = sorted(set(essay_ids))
    for offset in range(0, len(unique_ids), _RECONCILE_ID_CHUNK):
        chunk = unique_ids[offset:offset + _RECONCILE_ID_CHUNK]
        rows = (
            db.table("writing_essays")
            .select("id, status, delivered_at, deleted_at")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if row.get("id") is not None:
                found[str(row["id"])] = row
    return found


def _plan_reconcile_patch(
    assignment: dict,
    essay: dict,
    now_iso: str,
) -> tuple[str, dict] | None:
    """Compute (target_status, patch_dict) within the 5-state DB CHECK, or None."""
    a_status = assignment.get("status")
    e_status = essay.get("status")
    admissible = a_status in ("submitted", "graded", "delivered") or (
        assignment.get("submitted_at") is not None and a_status in ("pending", "in_progress")
    )
    if not admissible:
        return None

    if e_status == "delivered":
        if a_status != "delivered":
            patch: dict = {
                "status": "delivered",
                "delivered_at": assignment.get("delivered_at") or essay.get("delivered_at") or now_iso,
            }
            if not assignment.get("graded_at"):
                patch["graded_at"] = now_iso
            return "delivered", patch
        return None

    if e_status in ("graded", "reviewed"):
        if a_status == "delivered":
            return "graded", {"status": "graded", "delivered_at": None}
        if a_status != "graded":
            return "graded", {
                "status": "graded",
                "graded_at": assignment.get("graded_at") or now_iso,
            }
        return None

    if e_status in ("pending", "grading"):
        # Active initial grading or active regrade in flight — never pull
        # graded/delivered assignments backwards while a job is running.
        return None

    if e_status == "failed":
        if a_status == "graded":
            return "submitted", {
                "status": "submitted",
                "graded_at": None,
                "delivered_at": None,
            }
        return None

    return None


def reconcile_writing_assignments(
    db=None,
    *,
    limit: int | None = None,
) -> dict:
    """Dry-run audit comparing `writing_assignments.status` against `writing_essays.status`.

    Strictly read-only (0 DB writes). Plans proposed transitions inside the
    5-state `writing_assignments.status` CHECK constraint
    (`pending | in_progress | submitted | graded | delivered`):
      • `essay='delivered'` -> assignment `'delivered'` (+ timestamps)
      • `essay in ('graded', 'reviewed')` -> assignment `'graded'` (clears `delivered_at` if pulled back)
      • `essay in ('pending', 'grading')` -> untouched (preserves active initial grading / active regrade)
      • `essay='failed'` -> surfaced in `ai_failed`; if `assignment='graded'`,
        plans `'submitted'` (`delivered` assignments are never downgraded)
    """
    client = db or supabase_admin
    now_iso = _now_iso()
    assignments = _paged_linked_assignments(client)
    essay_ids = [str(a["essay_id"]) for a in assignments if a.get("essay_id")]
    essays = _essays_by_id(client, essay_ids) if essay_ids else {}

    changes: list[dict] = []
    ai_failed: list[dict] = []

    for assignment in assignments:
        eid = str(assignment.get("essay_id") or "")
        essay = essays.get(eid)
        if not essay or essay.get("deleted_at") is not None:
            continue

        aid = str(assignment["id"])
        before_status = assignment.get("status")
        e_status = essay.get("status")
        if e_status == "failed":
            ai_failed.append({
                "assignment_id": aid,
                "essay_id": eid,
                "assignment_status": before_status,
                "essay_status": "failed",
            })

        planned = _plan_reconcile_patch(assignment, essay, now_iso)
        if planned is None:
            continue
        target_status, patch = planned
        if target_status not in _ALLOWED_ASSIGNMENT_STATUSES:
            raise ValueError(f"Illegal target status {target_status!r} for writing_assignments")

        changes.append({
            "assignment_id": aid,
            "essay_id": eid,
            "before_status": before_status,
            "after_status": target_status,
            "essay_status": e_status,
            "patch": patch,
        })

    if limit is not None:
        changes = changes[:max(0, limit)]

    return {
        "dry_run": True,
        "scanned": len(assignments),
        "matched_changes": len(changes),
        "applied": 0,
        "changes": changes,
        "ai_failed": ai_failed,
    }
