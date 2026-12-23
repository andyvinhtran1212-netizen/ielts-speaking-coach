"""Cached overdue assignment counter (NOTIFY-0079 plan 5.1.5 / Mục 750 PR 2).

Reuses ``routers.class_student._visible_assignments(..., read_only=True)`` so
the overdue badge matches the class page exactly without duplicating queries or
mutating the ledger on a 60-second background poll. Excludes closed
``single_attempt`` course tests (absent past deadline).

Results are cached per ``user_id`` for at least 60 seconds and invalidated
immediately when the learner submits class work (by ``user_id`` or via an O(1)
in-memory ``student_id -> user_id`` reverse map with zero extra DB queries).
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

from database import supabase_admin
from services.class_membership_service import active_cohort_ids_for_student
from services.quiz_service import (
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    course_completion_mode,
)

logger = logging.getLogger(__name__)

OVERDUE_CACHE_TTL_SECONDS = 60.0
_CACHE_PRUNE_THRESHOLD = 5000
_ID_CHUNK = 100

_lock = threading.Lock()
# user_id -> (overdue_count, expires_at_monotonic)
_cache: dict[str, tuple[int, float]] = {}
# user_id -> monotonic invalidation generation (prevents stale in-flight writes)
_generations: dict[str, int] = {}
# student_id -> set[user_id] (reverse index for zero-query invalidation)
_student_to_users: dict[str, set[str]] = {}


def clear_cache() -> None:
    """Clear the overdue counter cache (test hook)."""
    with _lock:
        _cache.clear()
        _generations.clear()
        _student_to_users.clear()


def _prune_expired_cache_locked(mono_now: float) -> None:
    expired = [uid for uid, (_count, exp) in _cache.items() if exp <= mono_now]
    for uid in expired:
        _cache.pop(uid, None)


def invalidate_for_user(user_id: str | None) -> None:
    """Drop cached overdue count for ``user_id`` and advance its generation."""
    if not user_id:
        return
    uid = str(user_id)
    with _lock:
        _cache.pop(uid, None)
        _generations[uid] = _generations.get(uid, 0) + 1


def invalidate_for_student(student_id: str | None) -> None:
    """Drop cached overdue counts and advance generation for linked users."""
    if not student_id:
        return
    sid = str(student_id)
    with _lock:
        for uid in _student_to_users.get(sid, ()):
            _cache.pop(uid, None)
            _generations[uid] = _generations.get(uid, 0) + 1


def _remember_student_links(user_id: str, student_ids: list[str]) -> None:
    with _lock:
        for sid in student_ids:
            if sid:
                _student_to_users.setdefault(str(sid), set()).add(user_id)


def _fetch_active_students(user_id: str) -> list[dict[str, Any]]:
    rows = (
        supabase_admin.table("students")
        .select("id, full_name, student_code, cohort_id")
        .eq("user_id", user_id)
        .is_("archived_at", "null")
        .order("updated_at", desc=True)
        .limit(20)
        .execute()
        .data
    ) or []
    return [row for row in rows if row.get("id")]


def _single_attempt_assignment_ids(course_assignment_ids: set[str]) -> set[str]:
    if not course_assignment_ids:
        return set()
    ids = sorted(course_assignment_ids)
    excluded: set[str] = set()
    for start in range(0, len(ids), _ID_CHUNK):
        chunk = ids[start:start + _ID_CHUNK]
        rows = (
            supabase_admin.table("class_assignments")
            .select("id, content_config")
            .in_("id", chunk)
            .execute()
            .data
        ) or []
        for row in rows:
            if course_completion_mode(row) == COURSE_COMPLETION_SINGLE_ATTEMPT:
                excluded.add(str(row["id"]))
    return excluded


def _compute_overdue(user_id: str, now: datetime) -> int | None:
    # Local import breaks the routers -> services cycle (plan 5.1.5 / tasks T09).
    from routers.class_student import _visible_assignments

    students = _fetch_active_students(user_id)
    if not students:
        return 0

    _remember_student_links(user_id, [str(s["id"]) for s in students])

    missing_by_id: dict[str, dict[str, Any]] = {}
    course_ids: set[str] = set()

    for student in students:
        cohort_ids = active_cohort_ids_for_student(supabase_admin, student)
        if not cohort_ids:
            continue
        rows, stale = _visible_assignments(
            student, now, cohort_ids, read_only=True,
        )
        if stale:
            logger.warning(
                "[learner_overdue] stale ledger while computing overdue user=%s student=%s",
                user_id,
                student.get("id"),
            )
            return None
        for row in rows:
            if not row.get("is_missing"):
                continue
            item_id = str(row.get("item_id") or "")
            if not item_id:
                continue
            missing_by_id[item_id] = row
            assignment = row.get("assignment") or {}
            if assignment.get("skill") == "course" and assignment.get("id"):
                course_ids.add(str(assignment["id"]))

    if not missing_by_id:
        return 0

    closed_single_attempt = _single_attempt_assignment_ids(course_ids)
    if not closed_single_attempt:
        return len(missing_by_id)

    total = 0
    for row in missing_by_id.values():
        assignment = row.get("assignment") or {}
        if (
            assignment.get("skill") == "course"
            and str(assignment.get("id") or "") in closed_single_attempt
        ):
            continue
        total += 1
    return total


def count_overdue(
    user_id: str,
    *,
    now: datetime | None = None,
    bypass_cache: bool = False,
) -> int | None:
    """Count overdue unsubmitted open class items for ``user_id``.

    Returns ``None`` when the underlying hand-in ledger reconciliation is stale
    (never cached). Uses a 60-second in-process cache guarded by a per-user
    generation counter so concurrent invalidations are never overwritten.
    """
    uid = str(user_id or "")
    if not uid:
        return 0

    use_cache = (now is None) and (not bypass_cache)
    start_gen = 0
    if use_cache:
        mono_now = time.monotonic()
        with _lock:
            hit = _cache.get(uid)
            if hit is not None and hit[1] > mono_now:
                return hit[0]
            start_gen = _generations.get(uid, 0)

    ts = now if now is not None else datetime.now(timezone.utc)
    count = _compute_overdue(uid, ts)

    if use_cache and count is not None:
        mono_now = time.monotonic()
        with _lock:
            if len(_cache) > _CACHE_PRUNE_THRESHOLD:
                _prune_expired_cache_locked(mono_now)
            if _generations.get(uid, 0) == start_gen:
                _cache[uid] = (count, mono_now + OVERDUE_CACHE_TTL_SECONDS)
    return count
