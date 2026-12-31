"""GET /api/student/assigned (LEARNERCORE-0063 amendment 3, T30a).

The new "Bài được giao" page reads the same list as /api/class/my-assignments,
through the T13 wrapper over ``routers.class_student._visible_assignments``
(using the same list selection, decoration and hand-in rules), and
adds four fields per row so the page never derives them in the browser:

- ``accepting``: does the server still take a hand-in for this row, by the rule
  that already guards it. Class ledger rows (speaking, listening, reading,
  grammar, vocab, course) use ``is_accepting_submissions``, and a course row
  must also have a playable ``course_action``; a Writing give uses
  the Writing submit route's own rule, which has no deadline cutoff (a late
  essay is still taken while the give is ``pending``/``in_progress``).
- ``group``: overdue | todo | awaiting_review | returned (FR-096, plan.md).
- ``action``: start | resume | review_submitted | result | self_practice | none
  (FR-097), matching the target the current /my-class page opens.
- ``self_practice_available``: an unsubmitted row that no longer accepts, of a
  self-practice skill, whose paper is open to public self-practice right now
  (``class_self_practice.paper_open_for_self_practice``, T30b). Writing stays
  false until G08 ships its self-practice prompt bank.

Read-only except for the ledger reconcile ``_visible_assignments`` performs
for the caller's own items (FR-103 exception, HOLD patch approved 23/11).
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from services.class_assignment_service import is_accepting_submissions
from services import student_today
from services.granted_courses import read_repractice_courses

logger = logging.getLogger(__name__)

# The same set `_visible_assignments` uses to keep a submitted course row as
# work still owed (routers/class_student.py `_COURSE_WORK_ACTIONS`).
COURSE_WORK_ACTIONS = frozenset({"start", "continue", "retake", "retry_full", "expired_pending"})
# The course actions that open the player for new work (start_assignment).
COURSE_PLAYABLE_ACTIONS = frozenset({"start", "continue", "retake", "retry_full"})
SELF_PRACTICE_SKILLS = frozenset({"speaking", "writing", "listening", "reading"})
# Writing submit route: only these give states take a draft or a hand-in
# (routers/writing_student.py `_ACTIVE_ASSIGNMENT_STATES`).
WRITING_ACTIVE_STATES = frozenset({"pending", "in_progress"})
_WRITING_AWAITING = frozenset({"submitted", "graded"})


def _skill(row: Dict[str, Any]) -> str:
    return str((row.get("assignment") or {}).get("skill") or "")


def accepting_for(row: Dict[str, Any], now: datetime) -> bool:
    """Does the server still take a hand-in for this row (FR-099)?"""
    if row.get("submitted_at") and _skill(row) != "course":
        return False
    if _skill(row) == "writing":
        return str(row.get("state") or "") in WRITING_ACTIVE_STATES
    if _skill(row) == "course" and row.get("course_action") not in COURSE_PLAYABLE_ACTIONS:
        # `course_action` is the course rule's own verdict: `expired_pending`
        # (the timer ran out, the hand-in is being collected), `review` and
        # `closed` take no new work even before the deadline.
        return False
    assignment = row.get("assignment") or {}
    # `_visible_assignments` only returns ledger rows whose assignment is open
    # (published and revealed), so the remaining gate is the deadline, read by
    # the same function every hand-in route calls.
    return is_accepting_submissions(
        {"id": assignment.get("id"), "status": "published", "due_at": assignment.get("due_at")},
        now=now,
    )


# An overdue task the server still accepts stops being "act on it now" after
# this many days; Today folds it into its "older overdue" count (item 191).
OVERDUE_OLD_DAYS = 14


def classify_overdue(row: Dict[str, Any], now: datetime) -> Optional[str]:
    """Where an overdue row stands: ``open`` | ``old`` | ``closed``; None when
    the row is not overdue at all.

    - ``closed``: overdue and the server no longer takes a hand-in.
    - ``old``: overdue, still accepted, due more than OVERDUE_OLD_DAYS ago.
    - ``open``: overdue, still accepted, recent enough to act on.

    Pure, and the one rule Today (``student_today.build_assigned``) and the
    /home class strip (``/api/class/me`` progress) both read, so the two pages
    cannot drift on what "overdue but still submittable" means. The caller
    decides whether a row with a hand-in on record counts as work at all.
    """
    due = student_today._parse_ts((row.get("assignment") or {}).get("due_at"))
    if not (bool(row.get("is_missing")) or (due is not None and due < now)):
        return None
    if not accepting_for(row, now):
        return "closed"
    if due is not None and due < now - timedelta(days=OVERDUE_OLD_DAYS):
        return "old"
    return "open"


def group_for(row: Dict[str, Any], accepting: bool) -> str:
    """FR-096 and the HOLD patch: a course row the server still counts as work
    is to-do even when it has a submitted_at (a failed attempt reopened by an
    extended deadline)."""
    if _skill(row) == "course" and row.get("course_action") in COURSE_WORK_ACTIONS:
        return "todo" if accepting else "overdue"
    if not row.get("submitted_at"):
        return "overdue" if (not accepting or row.get("is_missing")) else "todo"
    if _skill(row) == "writing" and row.get("review_state") in _WRITING_AWAITING:
        return "awaiting_review"
    if _skill(row) == "course" and (row.get("course_test") or {}).get("state") == "awaiting_release":
        # COURSETESTRELEASE-0082 (FR-099): course_test.state is the single source of truth.
        return "awaiting_review"
    return "returned"


def _grammar_lesson(row: Dict[str, Any]) -> bool:
    config = (row.get("assignment") or {}).get("content_config") or {}
    return isinstance(config, dict) and config.get("assignment_type") == "grammar_lesson"


def action_for(row: Dict[str, Any], accepting: bool, self_practice: bool) -> str:
    """FR-097: the one button a row offers, with the same target the current
    /my-class page opens (lib/my-class-model.mjs `assignmentAction`)."""
    skill = _skill(row)
    submitted = bool(row.get("submitted_at"))
    missing = bool(row.get("is_missing"))
    state = str(row.get("state") or "")
    if skill == "writing":
        if row.get("review_state") == "returned" and row.get("result_path"):
            return "result"
        if submitted:
            return "review_submitted"
        return "start" if accepting else ("self_practice" if self_practice else "none")
    if skill == "course":
        # `expired_pending` opens the read-only "Đang thu bài" lane, as the
        # current /my-class page does.
        mapped = {"start": "start", "continue": "resume", "retake": "start",
                  "retry_full": "start", "review": "result",
                  "expired_pending": "review_submitted"}
        course_action = row.get("course_action") or ("review" if submitted else "start")
        action = mapped.get(course_action, "none")
        # Never offer new work the server would refuse.
        return "none" if action in ("start", "resume") and not accepting else action
    if skill == "grammar" and _grammar_lesson(row) and (submitted or (missing and state == "opened")):
        return "result"
    if skill in ("speaking", "listening", "reading") and submitted:
        return "result"
    if skill == "speaking" and missing and state != "assigned":
        # Existing rule: an overdue Speaking task with a started session opens
        # that session read-only (spec edge case "Bài Speaking quá hạn").
        return "result"
    if not submitted and accepting:
        return "resume" if state == "opened" else "start"
    if not submitted and self_practice:
        return "self_practice"
    return "none"


def _self_practice_open_ids(rows: List[Dict[str, Any]], user_id: Optional[str] = None,
                            now: Optional[datetime] = None) -> Set[str]:
    """Item ids whose paper is open for public self-practice right now (T30b,
    `class_self_practice.paper_open_for_self_practice`, one read per skill for
    the whole list). A failed read hides the button rather than failing the
    page: the route re-checks at call time anyway."""
    from database import supabase_admin
    from services.class_self_practice import paper_open_for_self_practice
    try:
        return paper_open_for_self_practice(supabase_admin, rows, user_id, now=now)
    except Exception as exc:
        logger.warning("[student-assigned] self-practice paper read failed: %s", exc)
        return set()


def decorate(rows: List[Dict[str, Any]], now: datetime,
             open_ids: Optional[Callable[[List[Dict[str, Any]]], Set[str]]] = None,
             user_id: Optional[str] = None,
             ) -> List[Dict[str, Any]]:
    open_ids = open_ids or (lambda candidates: _self_practice_open_ids(candidates, user_id, now))
    candidates: List[Dict[str, Any]] = []
    flags: List[Tuple[Dict[str, Any], bool]] = []
    for row in rows:
        accepting = accepting_for(row, now)
        flags.append((row, accepting))
        if not row.get("submitted_at") and not accepting and _skill(row) in SELF_PRACTICE_SKILLS:
            candidates.append(row)
    candidate_ids = {str(row.get("item_id")) for row in candidates}
    available = (open_ids(candidates) & candidate_ids) if candidates else set()
    out = []
    for row, accepting in flags:
        self_practice = str(row.get("item_id")) in available
        out.append({
            **row,
            "group": group_for(row, accepting),
            "action": action_for(row, accepting, self_practice),
            "accepting": accepting,
            "self_practice_available": self_practice,
        })
    return out


_LESSON_CHUNK = 200
_DICTATION_CHUNK = 100


def _lesson_links(
    rows: List[Dict[str, Any]],
    skill_drill_out: Optional[Dict[str, Optional[Dict[str, Any]]]] = None,
) -> Tuple[Dict[str, Optional[str]], bool]:
    """FR-123 (amendment 6, T30c): `{assignment_id: lesson_id}` from the
    `class_assignments.lesson_id` column (mig 177), for the class rows already
    in the list and the caller's own classes only. Writing gives live in
    `writing_assignments`, which has no lesson column, so they are skipped
    (always null). `content_config.lesson_id` (a grammar lesson code) is never
    read here. Also extracts `skill_drill` into `skill_drill_out` when passed
    (item 1022) without returning raw config to the browser. Returns
    `(links, ok)`; a failed read is `({}, False)`."""
    ids: List[str] = []
    cohorts: Set[str] = set()
    for row in rows:
        assignment = row.get("assignment") or {}
        if _skill(row) == "writing" or not assignment.get("id"):
            continue
        ids.append(str(assignment["id"]))
        if assignment.get("cohort_id"):
            cohorts.add(str(assignment["cohort_id"]))
    ids = list(dict.fromkeys(ids))
    if not ids or not cohorts:
        return {}, True
    from database import supabase_admin
    links: Dict[str, Optional[str]] = {}
    try:
        for start in range(0, len(ids), _LESSON_CHUNK):
            chunk = ids[start:start + _LESSON_CHUNK]
            data = (
                supabase_admin.table("class_assignments")
                .select("id, lesson_id, skill_drill:content_config->skill_drill")
                .in_("id", chunk).in_("cohort_id", sorted(cohorts)).execute().data
            ) or []
            for r in data:
                aid = str(r.get("id"))
                lesson = r.get("lesson_id")
                links[aid] = str(lesson) if lesson else None
                if skill_drill_out is not None:
                    drill = r.get("skill_drill")
                    skill_drill_out[aid] = drill if isinstance(drill, dict) else None
    except Exception as exc:
        logger.warning("[student-assigned] lesson link read failed: %s", exc)
        if skill_drill_out is not None:
            skill_drill_out.clear()
        return {}, False
    return links, True


def with_lesson_ids(
    items: List[Dict[str, Any]],
    skill_drill_out: Optional[Dict[str, Optional[Dict[str, Any]]]] = None,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Adds `lesson_id` (str | None) to every row; `ok` is False when the read failed."""
    if skill_drill_out is not None:
        links, ok = _lesson_links(items, skill_drill_out=skill_drill_out)
    else:
        links, ok = _lesson_links(items)
    out = []
    for row in items:
        assignment = row.get("assignment") or {}
        lesson = None if _skill(row) == "writing" else links.get(str(assignment.get("id") or ""))
        out.append({**row, "lesson_id": lesson})
    return out, ok


def _dictation_left_ids(
    items: List[Dict[str, Any]],
    skill_drill_by_assignment: Dict[str, Optional[Dict[str, Any]]],
) -> Set[str]:
    """Item 1022 (D-1324): item ids of unsubmitted listening assignments with
    required dictation (non-empty `sections`) that already have a submitted
    listening attempt while `listening_drill_homework.completed_at(...)` is
    still None. Runs zero reads when no row qualifies; on error logs a warning
    and returns an empty set without adding to `degraded`."""
    eligible: Dict[str, Dict[str, Any]] = {}
    for row in items:
        if _skill(row) != "listening" or row.get("submitted_at"):
            continue
        item_id = str(row.get("item_id") or "")
        assignment_id = str((row.get("assignment") or {}).get("id") or "")
        if not item_id or not assignment_id:
            continue
        drill = skill_drill_by_assignment.get(assignment_id)
        if not isinstance(drill, dict) or not drill.get("dictation_required"):
            continue
        if not (drill.get("sections") or []):
            continue
        eligible[item_id] = drill
    if not eligible:
        return set()
    from database import supabase_admin
    from services import listening_drill_homework
    from services.class_assignment_service import _at, _paged

    eligible_ids = sorted(eligible)
    earliest_at: Dict[str, Tuple[datetime, str]] = {}
    try:
        for offset in range(0, len(eligible_ids), _DICTATION_CHUNK):
            chunk = eligible_ids[offset:offset + _DICTATION_CHUNK]
            attempts = _paged(
                supabase_admin,
                "listening_test_attempts",
                "id,class_assignment_item_id,submitted_at",
                lambda q, c=chunk: q.in_("class_assignment_item_id", c).eq("status", "submitted"),
            )
            for attempt in attempts:
                iid = str(attempt.get("class_assignment_item_id") or "")
                if iid not in eligible:
                    continue
                raw_ts = attempt.get("submitted_at")
                parsed = _at(raw_ts)
                if parsed is None:
                    continue
                if iid not in earliest_at or parsed < earliest_at[iid][0]:
                    earliest_at[iid] = (parsed, str(raw_ts))
        if not earliest_at:
            return set()
        dictation_by_item = listening_drill_homework.evidence_by_item(
            supabase_admin, sorted(earliest_at),
        )
    except Exception as exc:
        logger.warning("[student-assigned] dictation check failed: %s", exc)
        return set()

    left: Set[str] = set()
    for iid, (_parsed, listening_at) in earliest_at.items():
        assignment = {"skill": "listening", "content_config": {"skill_drill": eligible[iid]}}
        try:
            finished = listening_drill_homework.completed_at(
                assignment, listening_at, dictation_by_item.get(iid, []),
            )
        except Exception as exc:
            # `skill_drill` is free-form JSON: one malformed config must not fail the list.
            logger.warning("[student-assigned] dictation config unreadable item=%s: %s", iid, exc)
            continue
        if finished is None:
            left.add(iid)
    return left


def _cohort_names(cohort_ids: List[str]) -> Dict[str, str]:
    """`{cohort_id: name}` for the classes already in the caller's list, in one
    read. A failed read names nothing: the list still stands without it."""
    if not cohort_ids:
        return {}
    from database import supabase_admin
    try:
        data = (
            supabase_admin.table("cohorts").select("id, name")
            .in_("id", cohort_ids).execute().data
        ) or []
    except Exception as exc:
        logger.warning("[student-assigned] class name read failed: %s", exc)
        return {}
    return {str(r.get("id")): r["name"] for r in data if r.get("name")}


def with_cohort_names(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Sets `assignment.cohort_name` on every row, Writing gives included
    (item 609); None when the class has no name or could not be read."""
    names = _cohort_names(sorted({
        str(row["assignment"]["cohort_id"]) for row in items
        if (row.get("assignment") or {}).get("cohort_id")}))
    return [{**row, "assignment": {
        **(row.get("assignment") or {}),
        "cohort_name": names.get(str((row.get("assignment") or {}).get("cohort_id") or "")),
    }} for row in items]


def _total_open(rows: List[Dict[str, Any]], now: datetime) -> Optional[int]:
    """The number on the "Bài được giao" card (item 1268), by the rule /course
    and Today count by. A failed count costs the number, never the list."""
    try:
        return student_today.build_assigned(rows, now)["assigned_total_open"]
    except Exception as exc:
        logger.warning("[student-assigned] open count failed: %s", exc)
        return None


def get_assigned(user_id: str, account_name: str, now: datetime) -> Dict[str, Any]:
    """The whole payload. A failed list read lands in `degraded` (the page says
    the list could not be read) rather than an empty "no work" answer."""
    degraded: List[str] = []
    has_class, items, stale = False, [], False
    total_open: Optional[int] = None
    try:
        has_class, rows, stale = student_today._visible_assignments_for(
            user_id, account_name, now, reconcile_student_only=True,
        )
        items = decorate(rows, now, user_id=user_id)
    except Exception as exc:
        logger.warning("[student-assigned] list read failed user=%s: %s", user_id, exc)
        degraded.append("items")
    else:
        total_open = _total_open(rows, now)
        skill_drill_by_assignment: Dict[str, Optional[Dict[str, Any]]] = {}
        items, links_ok = with_lesson_ids(items, skill_drill_out=skill_drill_by_assignment)
        if not links_ok:
            degraded.append("lesson_links")
        dictation_left = _dictation_left_ids(items, skill_drill_by_assignment)
        items = [
            {**row, "dictation_left": str(row.get("item_id") or "") in dictation_left}
            for row in items
        ]
        items = with_cohort_names(items)
    repractice: List[Dict[str, str]] = []
    try:
        repractice = [{"code": row["course_code"], "title": row["title"]}
                      for row in read_repractice_courses(user_id, now)]
    except Exception as exc:
        logger.warning("[student-assigned] re-practice grants read failed user=%s: %s", user_id, exc)
        degraded.append("repractice")
    return {
        "has_class": has_class,
        "items": items,
        "assigned_total_open": total_open,
        "repractice": repractice,
        "homework_stale": bool(stale),
        "degraded": degraded,
    }
