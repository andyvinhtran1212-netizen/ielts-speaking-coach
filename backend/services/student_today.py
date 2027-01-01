"""services/student_today.py — the new Today page payload (LEARNERCORE-0063 T13).

    GET  /api/student/today        -> get_today_concurrent(...)
    POST /api/student/today/seen   -> advance_seen_cursor(...)

GET writes nothing of its own; POST writes only the caller's seen cursor.
The one write GET can trigger is the ledger reconcile that
routers.class_student._visible_assignments already performs for every caller
of /api/class/my-assignments (reconcile_test_attempts, reconcile_course_items).
That exception is FR-078 as amended by 0063 amendment 3 (#2484), so #2484
merges before this module. Every query filters explicitly by the
caller (`user_id` / `student_id`), runs on the service role like
services/student_home_aggregator, and each part runs in its own worker thread.
A part that raises lands in `degraded` and keeps its empty default; a source
that does not exist yet (another work package not merged) returns empty and is
NOT degraded (FR-026). Join points for those packages are the `_..._for`
functions below: each returns the empty value until its package wires it.
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
import math
import re
import threading
from datetime import date, datetime, timedelta, timezone
from time import perf_counter
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import quote, urlencode
from zoneinfo import ZoneInfo

from services.speaking_topic_label import topic_label

logger = logging.getLogger(__name__)

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
ASSIGNED_LIMIT = 5
RESUME_LIMIT = 4
NEW_RESULTS_LIMIT = 2
NEW_RESULTS_SEEN_LIMIT = 2
NEW_RESULTS_DEFAULT_WINDOW = timedelta(days=7)  # empty cursor (open question 5)
NEW_RESULTS_SCAN = 50  # per source, oldest first after the cursor
NEW_RESULTS_SEEN_SCAN = 10  # per source, newest first inside the 3-day VN seen window
SEEN_FUTURE_SLACK = timedelta(minutes=1)
SEEN_KEY_RE = re.compile(r"^(writing|speaking):[A-Za-z0-9_-]{1,64}$")

# Core-player runtime admission (frontend/lib/core-player-affinity.mjs): the
# server-side launcher picks the renderer, so Today never pins one itself.
CORE_PLAYER_LAUNCH = "/core-player/launch"

_TASK_LABELS = {"task1_academic": "Writing Task 1", "task1_general": "Writing Task 1",
                "task2": "Writing Task 2"}
_REVIEW_ORIGINS = {
    "listening": frozenset({"full", "mini", "drill", "practice"}),
    "reading": frozenset({"full", "mini"}),
}


def review_href(skill: str, attempt_id: Any, test_type: Optional[str]) -> str:
    """Build a Listening/Reading review href carrying `from` for known library origins."""
    params: Dict[str, str] = {"attempt_id": str(attempt_id)}
    origin = (test_type or "full") if skill == "reading" else test_type
    if origin in _REVIEW_ORIGINS.get(skill, ()):
        params["from"] = str(origin)
    return f"/{skill}/review?{urlencode(params)}"


# ── time helpers ──────────────────────────────────────────────────────────────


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
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def _end_of_tomorrow_vn(now: datetime) -> datetime:
    today = now.astimezone(VN_TZ).date()
    return datetime.combine(today + timedelta(days=2), datetime.min.time(), VN_TZ)


def _launch(surface: str, **query: str) -> str:
    return f"{CORE_PLAYER_LAUNCH}?{urlencode({'surface': surface, **query})}"


# ── assigned (FR-020, FR-022) ─────────────────────────────────────────────────


def _visible_assignments_for(user_id: str, account_name: str, now: datetime,
                             *, reconcile_student_only: bool = False, read_only: bool = False):
    """Thin wrapper over routers.class_student: returns
    (has_class, rows, stale). Imported here to avoid an import cycle. `stale`
    is the router's own flag (a ledger refresh or the Writing lookup failed);
    the page then marks `assigned` degraded, as /api/class/me sets
    homework_stale.

    Today may reconcile the class ledger under FR-078. With `read_only`,
    existing hand-ins are reflected in the reply without updating the ledger."""
    from routers.class_student import _due_sort_key, _student_for_user, _visible_assignments, _visible_writing_gives
    from services import server_timing
    from services.class_membership_service import active_cohort_ids_for_student
    from database import supabase_admin

    _t_stu = perf_counter()
    student = _student_for_user(user_id, account_name)
    if not student:
        server_timing.record_detail("assigned_student", (perf_counter() - _t_stu) * 1000)
        return False, [], False
    cohort_ids = active_cohort_ids_for_student(supabase_admin, student)
    server_timing.record_detail("assigned_student", (perf_counter() - _t_stu) * 1000)
    # Writing given to the learner personally belongs to no class.
    _t_w = perf_counter()
    personal, personal_stale = _visible_writing_gives(student["id"], None, now)
    server_timing.record_detail("assigned_writing_personal", (perf_counter() - _t_w) * 1000)
    if not cohort_ids:
        return False, sorted(personal, key=_due_sort_key), personal_stale
    options = {"reconcile_student_only": True} if reconcile_student_only else {}
    if read_only:
        options = {"read_only": True}
    rows, stale = _visible_assignments(student, now, cohort_ids, **options)
    return True, sorted([*rows, *personal], key=_due_sort_key), bool(stale or personal_stale)


def build_assigned(rows: List[Dict[str, Any]], now: datetime) -> Dict[str, Any]:
    # A submitted course exercise that the teacher reopened (deadline
    # extended after a failed or incomplete hand-in) keeps its receipt but
    # comes back with a work action; it is still open, as /api/class/me counts it.
    from routers.class_student import _COURSE_WORK_ACTIONS
    from services.student_assigned import classify_overdue

    horizon = _end_of_tomorrow_vn(now)
    soon: List[Tuple[Tuple, Dict[str, Any]]] = []
    later = 0
    overdue_old = 0
    for row in rows:
        if row.get("submitted_at") and row.get("course_action") not in _COURSE_WORK_ACTIONS:
            continue
        due = _parse_ts((row.get("assignment") or {}).get("due_at"))
        overdue = classify_overdue(row, now)
        if overdue is not None:
            # Closed overdue tasks still appear under "Quá hạn" on /course/assigned
            # (FR-096), never in Today's actionable N/list or due-later count.
            if overdue == "closed":
                continue
            if overdue == "old":
                overdue_old += 1
                continue
            key = (0, due or horizon, str(row.get("item_id") or ""))
            soon.append((key, row))
        elif due is not None and due < horizon:
            key = (1, due, str(row.get("item_id") or ""))
            soon.append((key, row))
        else:
            later += 1
    soon.sort(key=lambda pair: pair[0])
    return {
        "assigned": [row for _key, row in soon[:ASSIGNED_LIMIT]],
        "assigned_due_soon": len(soon),
        "assigned_due_later": later,
        "assigned_overdue_old": overdue_old,
        "assigned_total_open": len(soon) + later,
    }


# ── resume (FR-023) ───────────────────────────────────────────────────────────

_RESUME_SOURCES = (
    # (kind, table, extra columns)
    ("speaking", "sessions", "part, mode, topic, full_test_attempt_id, class_assignment_item_id"),
    ("reading", "reading_test_attempts", "test_id, class_assignment_item_id"),
    ("listening", "listening_test_attempts", "test_id, class_assignment_item_id, scoring_policy"),
    ("dictation", "dictation_attempts", "test_id, section_num, class_assignment_item_id"),
)
_WRITING_DRAFT_SCAN = 9

# Tables in _RESUME_SOURCES that carry a `sitting_id` column (`dictation_attempts` does not).
_RESUME_HAS_SITTING_ID = frozenset({
    "sessions",
    "reading_test_attempts",
    "listening_test_attempts",
})


def _titles(sb, table: str, ids: List[str]) -> Dict[str, str]:
    if not ids:
        return {}
    rows = sb.table(table).select("id, title").in_("id", ids).execute().data or []
    return {str(r["id"]): r.get("title") or "" for r in rows}


# Programmes whose forms run on /listening/programmes/form/<id>: the ones the
# Listening library lists (`_PROGRAMME_COPY`, routers/listening/student_fulltest.py;
# a test keeps the two equal).
_FORM_PROGRAMMES = frozenset({
    "general-listening-practice", "ielts-listening-practice", "ielts-80-days-listening",
})


def is_standalone_programme_attempt(row: Dict[str, Any], test: Optional[Dict[str, Any]]) -> bool:
    """True when a Listening attempt is a standalone programme form (mục 411, 904).

    ``report_only`` alone is NOT enough because Black Eye papers also use it.
    """
    return (
        row.get("scoring_policy") == "report_only"
        and not row.get("class_assignment_item_id")
        and bool(test)
        and test.get("programme_id") in _FORM_PROGRAMMES
    )


def listening_result_href(
    row: Dict[str, Any],
    test: Optional[Dict[str, Any]],
    test_type: Optional[str] = None,
) -> str:
    """Result/review href for a submitted Listening attempt (mục 904)."""
    if is_standalone_programme_attempt(row, test):
        return f"/listening/programmes/result/{row['id']}"
    return review_href("listening", row["id"], test_type)


def _listening_resume_href(row: Dict[str, Any], test_id: str, scope: Dict[str, str],
                           form_ids: frozenset) -> str:
    """A standalone programme attempt resumes in the programme form, as
    /listening/overview links it: the exam player cannot open it. `report_only`
    alone does not make a form (Black Eye papers use it too), so any other or
    unclassified test keeps the launcher."""
    if row.get("scoring_policy") == "report_only" and not scope and test_id in form_ids:
        return f"/listening/programmes/form/{test_id}"
    return _launch("listening_test", id=test_id, **scope)


def _load_resume_tests(sb, kind: str, ids: List[str]) -> Dict[str, Dict[str, Any]]:
    """Fetch title, status and resume metadata in a single table read per kind.

    Errors propagate so callers mark ``resume`` degraded instead of pretending
    there are no in-progress attempts (Mục 710 · D-839).
    """
    if not ids:
        return {}
    if kind == "reading":
        table = "reading_tests"
        cols = "id, title, test_id, status, time_limit_minutes"
    elif kind == "listening":
        table = "listening_tests"
        cols = "id, title, programme_id, status"
    else:
        table = "listening_tests"
        cols = "id, title, status"
    rows = sb.table(table).select(cols).in_("id", ids).execute().data or []
    return {str(r["id"]): r for r in rows if r.get("id")}


def _student_ids(sb, user_id: str) -> List[str]:
    return [str(r["id"]) for r in (
        sb.table("students").select("id").eq("user_id", user_id).execute().data or [])]


def _writing_draft(sb, user_id: str) -> Optional[Tuple[Optional[datetime], Dict[str, Any]]]:
    """The newest unsubmitted Writing draft as (updated_at, the skill hub's
    resume row). Submit deletes the draft row (routers/writing_student), so a
    row with words is unsubmitted. Scans up to 9 drafts in batched reads so a
    submitted, deleted, or archived-class draft never hides an open one (#903)."""
    from services.class_archive_service import archive_finish_allowed, archived_cohort_rows

    student_ids = _student_ids(sb, user_id)
    if not student_ids:
        return None
    rows = (
        sb.table("writing_drafts").select("assignment_id, word_count, updated_at")
        .in_("student_id", student_ids).gt("word_count", 0)
        .order("updated_at", desc=True).limit(_WRITING_DRAFT_SCAN).execute()
    ).data or []
    assignment_ids = list(dict.fromkeys(
        str(r["assignment_id"]) for r in rows if r.get("assignment_id")
    ))
    if not assignment_ids:
        return None
    assignment_rows = (
        sb.table("writing_assignments")
        .select("id, prompt_id, status, cohort_id, is_timed, started_at, submitted_at")
        .in_("id", assignment_ids)
        .execute()
    ).data or []
    assignments_by_id = {
        str(a["id"]): a for a in assignment_rows if isinstance(a, dict) and a.get("id")
    }
    cohort_ids = list(dict.fromkeys(
        str(a["cohort_id"]) for a in assignments_by_id.values() if a.get("cohort_id")
    ))
    archived_by_id = archived_cohort_rows(sb, cohort_ids) if cohort_ids else {}

    chosen: Optional[Tuple[Dict[str, Any], Dict[str, Any]]] = None
    for draft in rows:
        raw_aid = draft.get("assignment_id")
        if not raw_aid:
            continue
        assignment = assignments_by_id.get(str(raw_aid))
        if not assignment or assignment.get("status") in ("submitted", "graded", "delivered"):
            continue
        cohort_id = str(assignment["cohort_id"]) if assignment.get("cohort_id") else None
        if cohort_id and cohort_id in archived_by_id:
            if not archive_finish_allowed(assignment, archived_by_id[cohort_id]):
                continue
        chosen = (draft, assignment)
        break
    if chosen is None:
        return None
    draft, assignment = chosen
    assignment_id = str(assignment["id"])
    title = "Bản nháp Writing"
    prompt_id = assignment.get("prompt_id")
    if prompt_id:
        prompt = (sb.table("writing_prompts").select("title, task_type").eq("id", prompt_id)
                  .limit(1).execute()).data or []
        if prompt:
            title = prompt[0].get("title") or _TASK_LABELS.get(prompt[0].get("task_type"), title)
    updated = _parse_ts(draft.get("updated_at"))
    href = f"/writing/dashboard?{urlencode({'view': 'all', 'assignment_id': assignment_id})}"
    return updated, {"kind": "writing", "title": title, "state": "draft", "href": href,
                     "updated_at": _iso(updated) if updated else None}


def full_test_resume_groups(
    sb,
    user_id: str,
    attempt_ids: List[str],
    now: datetime,
) -> Dict[str, Optional[Dict[str, Any]]]:
    """Check every Part (without status/expiry filters) for Full Test resume groups.

    Returns ``{attempt_id: {"latest_row": ..., "latest_part": N, "earliest_expires_at": iso}}``
    only when every Part row is ``in_progress``, contiguous from Part 1..N with no
    duplicates, and has a valid ``resume_expires_at`` strictly greater than ``now``.
    Otherwise maps that ``attempt_id`` to ``None``.
    """
    unique_attempts = sorted({str(a) for a in attempt_ids if a})
    if not unique_attempts:
        return {}
    rows = (
        sb.table("sessions")
        .select("id, full_test_attempt_id, part, status, resume_expires_at, started_at")
        .eq("user_id", user_id)
        .eq("mode", "test_full")
        .in_("full_test_attempt_id", unique_attempts)
        .execute()
    ).data or []

    by_attempt: Dict[str, List[Dict[str, Any]]] = {aid: [] for aid in unique_attempts}
    for row in rows:
        aid = str(row.get("full_test_attempt_id") or "")
        if aid in by_attempt and row.get("id"):
            by_attempt[aid].append(row)

    out: Dict[str, Optional[Dict[str, Any]]] = {}
    now_utc = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    for aid, part_rows in by_attempt.items():
        if not part_rows:
            out[aid] = None
            continue
        valid = True
        earliest_exp: Optional[datetime] = None
        seen_parts: Dict[int, Dict[str, Any]] = {}
        for pr in part_rows:
            if pr.get("status") != "in_progress":
                valid = False
                break
            part_num = pr.get("part")
            if not isinstance(part_num, int) or part_num not in (1, 2, 3) or part_num in seen_parts:
                valid = False
                break
            exp_dt = _parse_ts(pr.get("resume_expires_at"))
            if exp_dt is None or exp_dt <= now_utc:
                valid = False
                break
            if earliest_exp is None or exp_dt < earliest_exp:
                earliest_exp = exp_dt
            seen_parts[part_num] = pr
        if not valid or not seen_parts or earliest_exp is None:
            out[aid] = None
            continue
        max_part = max(seen_parts.keys())
        if set(seen_parts.keys()) != set(range(1, max_part + 1)):
            out[aid] = None
            continue
        latest_row = seen_parts[max_part]
        out[aid] = {
            "latest_row": latest_row,
            "latest_part": max_part,
            "earliest_expires_at": _iso(earliest_exp),
        }
    return out


# A learner's own topic can be a whole sentence.
_RESUME_TOPIC_MAX = 80


def _group_speaking_resume_rows(
    sb,
    user_id: str,
    rows: List[Dict[str, Any]],
    now: datetime,
) -> List[Tuple[str, Dict[str, Any]]]:
    """Collapse active Full Test Parts sharing ``full_test_attempt_id`` into 1 row.

    Legacy sessions without ``full_test_attempt_id`` keep their individual rows.
    """
    attempt_ids = sorted({
        str(r["full_test_attempt_id"])
        for r in rows
        if r.get("mode") == "test_full" and r.get("full_test_attempt_id")
    })
    groups = full_test_resume_groups(sb, user_id, attempt_ids, now) if attempt_ids else {}
    emitted_attempts = set()
    entries: List[Tuple[str, Dict[str, Any]]] = []
    for r in rows:
        if r.get("mode") == "test_full" and r.get("full_test_attempt_id"):
            aid = str(r["full_test_attempt_id"])
            if aid in emitted_attempts:
                continue
            emitted_attempts.add(aid)
            group = groups.get(aid)
            if not group:
                continue
            latest_row = dict(group["latest_row"])
            latest_row["resume_expires_at"] = group["earliest_expires_at"]
            entries.append((f"Speaking Full Test, đang ở Part {group['latest_part']}", latest_row))
            continue
        part = r.get("part")
        title = f"Speaking Part {part}" if part else "Speaking"
        topic = topic_label(r.get("topic")).strip() if r.get("mode") != "test_full" else ""
        if len(topic) > _RESUME_TOPIC_MAX:
            topic = topic[:_RESUME_TOPIC_MAX].rstrip() + "…"
        entries.append((f"{title} · {topic}" if topic else title, r))
    return entries


def build_resume(sb, user_id: str, now: datetime) -> List[Dict[str, Any]]:
    from services.class_archive_service import resume_class_item_state
    from services.reading_deadline import keep_published_attempts, submit_deadline_passed

    raw_by_kind: List[Tuple[str, List[Dict[str, Any]]]] = []
    all_class_items: List[str] = []
    for kind, table, extra in _RESUME_SOURCES:
        q = (
            sb.table(table)
            .select(f"id, status, started_at, resume_expires_at, {extra}")
            .eq("user_id", user_id)
            .eq("status", "in_progress")
            .gt("resume_expires_at", _iso(now))
        )
        if table in _RESUME_HAS_SITTING_ID:
            q = q.is_("sitting_id", "null")
        # Fetch extra candidates before dropping expired, unpublished, or
        # archived-class attempts (#433, 710, 903) or collapsing multi-part
        # Full Test Speaking attempts (mục 843) so unusable / multi-Part rows
        # never crowd out open resumable sessions.
        fetch_limit = RESUME_LIMIT * 3
        rows = (
            q.order("started_at", desc=True)
            .limit(fetch_limit)
            .execute()
        ).data or []
        raw_by_kind.append((kind, rows))
        all_class_items.extend(
            str(r["class_assignment_item_id"])
            for r in rows
            if r.get("class_assignment_item_id")
        )

    # Single batched archived-class + due-state lookup across all four sources (#903, #927).
    archived_items, class_due_by_item, refused_items = resume_class_item_state(sb, all_class_items, now=now)

    items: List[Dict[str, Any]] = []
    for kind, rows in raw_by_kind:
        if archived_items:
            rows = [
                r for r in rows
                if str(r.get("class_assignment_item_id") or "") not in archived_items
            ]
        if kind == "speaking":
            # Mục 927 · D-1546: class Speaking past acceptance locks
            # recording, also when the item was already handed in. Drop it.
            rows = [
                r for r in rows
                if str(r.get("class_assignment_item_id") or "") not in refused_items
            ]
            for title, r in _group_speaking_resume_rows(sb, user_id, rows, now):
                class_item = str(r.get("class_assignment_item_id") or "")
                if class_item in refused_items:
                    continue
                items.append(_resume_item(
                    kind, title, r,
                    _launch("speaking", session_id=str(r["id"])),
                    class_due=class_due_by_item.get(class_item),
                ))
            continue
        test_ids = sorted({str(r["test_id"]) for r in rows if r.get("test_id")})
        tests_by_id = _load_resume_tests(sb, kind, test_ids)
        rows = keep_published_attempts(rows, tests_by_id)
        if kind == "reading":
            rows = [
                r for r in rows
                if not submit_deadline_passed(
                    r, tests_by_id.get(str(r.get("test_id") or "")) or {}, now=now,
                )
            ]
        titles = {tid: t.get("title") or "" for tid, t in tests_by_id.items()}
        form_ids = (
            frozenset(tid for tid, t in tests_by_id.items() if t.get("programme_id") in _FORM_PROGRAMMES)
            if kind == "listening" else frozenset()
        )
        # reading_test_attempts.test_id is the reading_tests row UUID, but the
        # reading player resolves ?test_id= against reading_tests.test_id (the
        # public code, mig 086), as class_student's start route does.
        codes = (
            {tid: str(t["test_id"]) for tid, t in tests_by_id.items() if t.get("test_id")}
            if kind == "reading" else {}
        )
        for r in rows:
            test_id = str(r.get("test_id") or "")
            if not test_id:
                continue
            class_item_id = str(r.get("class_assignment_item_id") or "")
            class_due = class_due_by_item.get(class_item_id) if class_item_id else None
            # Mục 927 · D-1200: class dictation past its deadline is a dead end,
            # also when the listening part was already handed in. Drop it.
            if kind == "dictation" and class_item_id in refused_items:
                continue
            title = titles.get(test_id) or {"reading": "Bài Reading", "listening": "Bài Listening",
                                            "dictation": "Chép chính tả"}[kind]
            # Homework attempts keep their class scope: without class_item the
            # players look only for standalone attempts (dictation and drills)
            # and would not find the one Today advertises.
            scope = ({"class_item": class_item_id} if class_item_id else {})
            if kind == "reading":
                code = codes.get(test_id)
                if not code:
                    continue  # no live paper to resume into: never a 404 link
                href = _launch("reading_exam", test_id=code, **scope)
            elif kind == "listening":
                href = _listening_resume_href(r, test_id, scope, form_ids)
            else:
                query = {"test_id": test_id}
                if r.get("section_num"):
                    query["section"] = str(r["section_num"])
                href = _launch("listening_dictation", **query, **scope)
            items.append(_resume_item(kind, title, r, href, class_due=class_due))
    # D-153: the newest assigned Writing draft. A failed read raises like the
    # sources above, so the whole part is `degraded` (FR-026).
    draft = _writing_draft(sb, user_id)
    if draft:
        updated, row = draft
        items.append({"kind": row["kind"], "title": row["title"], "progress": None,
                      "href": row["href"], "expires_at": None, "_started": updated})
    items.sort(key=lambda item: item.pop("_started") or datetime.min.replace(tzinfo=timezone.utc),
               reverse=True)
    return items[:RESUME_LIMIT]


def _resume_item(
    kind: str,
    title: str,
    row: Dict[str, Any],
    href: str,
    *,
    class_due: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    item = {"kind": kind, "title": title, "progress": None, "href": href,
            "expires_at": row.get("resume_expires_at"),
            "_started": _parse_ts(row.get("started_at"))}
    if class_due:
        item["class_due_at"] = class_due["class_due_at"]
        item["class_closed"] = class_due["class_closed"]
    return item


# ── goal (FR-070) ─────────────────────────────────────────────────────────────


def build_goal(sb, user_id: str, now: datetime) -> Optional[Dict[str, Any]]:
    rows = (sb.table("users").select("target_band, exam_date").eq("id", user_id)
            .limit(1).execute()).data or []
    if not rows or rows[0].get("target_band") is None:
        return None
    exam_raw = rows[0].get("exam_date")
    exam: Optional[date] = None
    if exam_raw:
        try:
            exam = date.fromisoformat(str(exam_raw)[:10])
        except ValueError:
            exam = None
    weeks_left = None
    if exam is not None:
        days = (exam - now.astimezone(VN_TZ).date()).days
        weeks_left = math.ceil(days / 7) if days >= 0 else None
    return {"target_band": float(rows[0]["target_band"]),
            "exam_date": exam.isoformat() if exam else None,
            "weeks_left": weeks_left}


# ── new results (FR-025, FR-078) ──────────────────────────────────────────────


def _cursor(sb, user_id: str) -> Tuple[Optional[datetime], str]:
    rows = (sb.table("users").select("today_seen_at, today_seen_key").eq("id", user_id)
            .limit(1).execute()).data or []
    if not rows:
        return None, ""
    return _parse_ts(rows[0].get("today_seen_at")), rows[0].get("today_seen_key") or ""


_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _speaking_result_item(session_row: Dict[str, Any], ts: datetime, *, title: str, href: str) -> Dict[str, Any]:
    key = f"speaking:{session_row['id']}"
    return {
        "kind": "speaking",
        "title": title,
        "returned_at": _iso(ts),
        "key": key,
        "href": href,
    }


def _group_speaking_new_results(
    sb,
    user_id: str,
    sessions: List[Dict[str, Any]],
) -> List[Tuple[datetime, str, Dict[str, Any]]]:
    """Group Speaking Full Test sessions into one result row (mục 738 · D-885).

    Reusable by future "seen results stay 3 days" logic:
    - Single / ``test_part`` / legacy sessions without ``full_test_attempt_id`` stay unchanged.
    - ``mode == 'test_full'`` with ``full_test_attempt_id`` triggers ONE sibling query
      across ALL statuses for ``user_id`` (errors propagate -> block becomes ``degraded``).
    - Complete 3-part chain (Parts 1, 2, 3 all ``completed`` with non-null ``overall_band``):
      even a Part with null ``completed_at`` counts as completed and sorts BEFORE timed
      Parts when choosing the latest Part by ``(ts is not None, ts, id)``.
      If the 3-part link is confirmed via ``resolve_complete_full_test_p1_map``, emit ONE
      row titled ``"Speaking Full Test"`` with the latest Part's timestamp/key and the
      Part 1 full-test result link. If all 3 Parts lack timestamps, emit nothing.
      If the link cannot be confirmed (missing questions or lookup failure), fall back to
      the individual rows from ``sessions``.
    - Incomplete or failed chain: emit no row for that attempt.
    """
    full_test_attempts = sorted({
        str(s["full_test_attempt_id"])
        for s in sessions
        if s.get("mode") == "test_full" and s.get("full_test_attempt_id")
    })
    if not full_test_attempts:
        out: List[Tuple[datetime, str, Dict[str, Any]]] = []
        for s in sessions:
            ts = _parse_ts(s.get("completed_at"))
            if ts is None:
                continue
            part = s.get("part")
            key = f"speaking:{s['id']}"
            title = f"Speaking Part {part}" if part else "Speaking"
            href = f"/result?{urlencode({'id': str(s['id'])})}"
            out.append((ts, key, _speaking_result_item(s, ts, title=title, href=href)))
        return out

    from services.speaking_session_links import (
        resolve_complete_full_test_p1_map,
        resolve_speaking_completed_target,
    )

    # Deliberately un-caught: sibling lookup failure must mark new_results degraded.
    siblings = (
        sb.table("sessions")
        .select("id, part, status, mode, overall_band, completed_at, sitting_id, full_test_attempt_id")
        .eq("user_id", user_id)
        .in_("full_test_attempt_id", full_test_attempts)
        .execute()
    ).data or []
    siblings_by_attempt: Dict[str, List[Dict[str, Any]]] = {att: [] for att in full_test_attempts}
    for sib in siblings:
        att = sib.get("full_test_attempt_id")
        if att is not None and str(att) in siblings_by_attempt:
            siblings_by_attempt[str(att)].append(dict(sib))

    complete_by_attempt: Dict[str, List[Dict[str, Any]]] = {}
    complete_rows_flat: List[Dict[str, Any]] = []
    for att in full_test_attempts:
        sibs = siblings_by_attempt.get(att) or []
        parts = {s.get("part") for s in sibs}
        if (
            len(sibs) == 3
            and parts == {1, 2, 3}
            and all(
                s.get("mode") == "test_full"
                and s.get("status") == "completed"
                and s.get("overall_band") is not None
                for s in sibs
            )
        ):
            complete_by_attempt[att] = sibs
            complete_rows_flat.extend(sibs)

    p1_map = (
        resolve_complete_full_test_p1_map(sb, user_id, complete_rows_flat)
        if complete_rows_flat
        else {}
    )

    out = []
    emitted_attempts: set[str] = set()
    for s in sessions:
        if s.get("mode") == "test_full" and s.get("full_test_attempt_id"):
            att = str(s["full_test_attempt_id"])
            if att not in complete_by_attempt:
                # Rule 3: incomplete or failed full-test chain emits nothing.
                continue
            if att in p1_map:
                if att in emitted_attempts:
                    continue
                emitted_attempts.add(att)
                sibs = complete_by_attempt[att]
                # Empty completed_at counts as finished and sorts BEFORE timed Parts.
                newest_row = max(
                    sibs,
                    key=lambda r: (
                        _parse_ts(r.get("completed_at")) is not None,
                        _parse_ts(r.get("completed_at")) or _EPOCH_UTC,
                        str(r.get("id") or ""),
                    ),
                )
                newest_ts = _parse_ts(newest_row.get("completed_at"))
                if newest_ts is None:
                    # All three Parts lack timestamps: emit nothing without error.
                    continue
                _p1_id, href = resolve_speaking_completed_target(newest_row, p1_map)
                key = f"speaking:{newest_row['id']}"
                out.append((
                    newest_ts,
                    key,
                    _speaking_result_item(newest_row, newest_ts, title="Speaking Full Test", href=href),
                ))
                continue
            # Rule 4: link could not be verified -> fall back to individual rows.

        ts = _parse_ts(s.get("completed_at"))
        if ts is None:
            continue
        key = f"speaking:{s['id']}"
        part = s.get("part")
        title = f"Speaking Part {part}" if part else "Speaking"
        href = f"/result?{urlencode({'id': str(s['id'])})}"
        out.append((ts, key, _speaking_result_item(s, ts, title=title, href=href)))
    return out


def _seen_window_floor(now: datetime) -> datetime:
    """00:00 Vietnam time two calendar days before ``now`` (today + 2 prior days)."""
    start_day = now.astimezone(VN_TZ).date() - timedelta(days=2)
    return datetime(start_day.year, start_day.month, start_day.day, tzinfo=VN_TZ)


def _fetch_writing_results(
    sb,
    student_ids: List[str],
    *,
    floor: datetime,
    upper: Optional[datetime] = None,
    desc: bool = False,
    limit: int = NEW_RESULTS_SCAN,
) -> List[Tuple[datetime, str, Dict[str, Any]]]:
    if not student_ids:
        return []
    from services.writing_self_practice import (
        apply_committed_essay_filter,
        filter_committed_essays,
        run_committed_essay_filtered,
    )

    def _run(extra: str, flt) -> list:
        query = apply_committed_essay_filter(
            sb.table("writing_essays")
            .select(f"id, task_type, delivered_at, is_flagged{extra}")
            .in_("student_id", student_ids)
            .eq("status", "delivered")
            .is_("deleted_at", "null")  # soft-deleted: its result page is a 404
            .is_("sitting_id", "null")
            .gte("delivered_at", _iso(floor)),
            flt,
        )
        if upper is not None:
            query = query.lte("delivered_at", _iso(upper))
        return query.order("delivered_at", desc=desc).limit(limit).execute().data or []

    out: List[Tuple[datetime, str, Dict[str, Any]]] = []
    for e in filter_committed_essays(run_committed_essay_filtered(_run)):
        ts = _parse_ts(e.get("delivered_at"))
        # A flagged hand-in is stored `delivered` but nobody graded it.
        if ts is None or e.get("is_flagged"):
            continue
        key = f"writing:{e['id']}"
        out.append((ts, key, {
            "kind": "writing",
            "title": _TASK_LABELS.get(e.get("task_type"), "Writing"),
            "returned_at": _iso(ts),
            "key": key,
            "href": f"/writing/result?{urlencode({'essay_id': str(e['id'])})}",
        }))
    return out


def _fetch_speaking_results(
    sb,
    user_id: str,
    *,
    floor: datetime,
    upper: Optional[datetime] = None,
    desc: bool = False,
    limit: int = NEW_RESULTS_SCAN,
) -> List[Tuple[datetime, str, Dict[str, Any]]]:
    query = (
        sb.table("sessions")
        .select("id, part, completed_at, overall_band, mode, full_test_attempt_id")
        .eq("user_id", user_id)
        .eq("status", "completed")
        .not_.is_("overall_band", "null")
        .is_("sitting_id", "null")
        .gte("completed_at", _iso(floor))
    )
    if upper is not None:
        query = query.lte("completed_at", _iso(upper))
    rows = query.order("completed_at", desc=desc).limit(limit).execute().data or []
    return _group_speaking_new_results(sb, user_id, rows)


def _dedupe_candidates(
    rows: List[Tuple[datetime, str, Dict[str, Any]]],
) -> List[Tuple[datetime, str, Dict[str, Any]]]:
    by_key: Dict[str, Tuple[datetime, str, Dict[str, Any]]] = {}
    for item in rows:
        by_key.setdefault(item[1], item)
    return list(by_key.values())


def build_new_results(sb, user_id: str, now: datetime) -> Dict[str, Any]:
    seen_at, seen_key = _cursor(sb, user_id)
    floor = seen_at if seen_at is not None else now - NEW_RESULTS_DEFAULT_WINDOW
    student_ids = [str(r["id"]) for r in (
        sb.table("students").select("id").eq("user_id", user_id).execute().data or [])]

    unseen_raw = _dedupe_candidates(
        _fetch_writing_results(sb, student_ids, floor=floor, desc=False, limit=NEW_RESULTS_SCAN)
        + _fetch_speaking_results(sb, user_id, floor=floor, desc=False, limit=NEW_RESULTS_SCAN)
    )
    if seen_at is not None:
        unseen_candidates = [c for c in unseen_raw if (c[0], c[1]) > (seen_at, seen_key)]
    else:
        unseen_candidates = unseen_raw
    unseen_candidates.sort(key=lambda c: (c[0], c[1]))
    unseen_shown = unseen_candidates[:NEW_RESULTS_LIMIT]
    unseen_keys = {c[1] for c in unseen_shown}

    cursor = None
    if unseen_shown:
        newest = unseen_shown[-1]
        cursor = {"seen_until": _iso(newest[0]), "seen_key": newest[1]}

    seen_shown: List[Tuple[datetime, str, Dict[str, Any]]] = []
    if seen_at is not None:
        seen_floor = _seen_window_floor(now)
        if seen_floor <= seen_at:
            seen_raw = _dedupe_candidates(
                _fetch_writing_results(
                    sb, student_ids, floor=seen_floor, upper=seen_at, desc=True, limit=NEW_RESULTS_SEEN_SCAN,
                )
                + _fetch_speaking_results(
                    sb, user_id, floor=seen_floor, upper=seen_at, desc=True, limit=NEW_RESULTS_SEEN_SCAN,
                )
                + [c for c in unseen_raw if c[0] >= seen_floor]
            )
            seen_candidates = [
                c for c in seen_raw
                if c[0] >= seen_floor and (c[0], c[1]) <= (seen_at, seen_key) and c[1] not in unseen_keys
            ]
            seen_candidates.sort(key=lambda c: (c[0], c[1]), reverse=True)
            seen_shown = seen_candidates[:NEW_RESULTS_SEEN_LIMIT]

    items = [
        {**c[2], "seen": False} for c in reversed(unseen_shown)
    ] + [
        {**c[2], "seen": True} for c in seen_shown
    ]
    if items and _results_window_closed(user_id, now):
        return {"new_results": [], "new_results_cursor": None}
    return {"new_results": items, "new_results_cursor": cursor}


def _results_window_closed(user_id: str, now: datetime) -> bool:
    """True once the learner's graded work is closed to them (FR-048): the
    result page answers 410 then, so no link may lead there. A window that
    cannot be read keeps the results (``content_window`` degrades to open)."""
    from services import retention_policy

    return retention_policy.window_closed(retention_policy.content_window(user_id, now), now)


def validate_seen(seen_until: datetime, seen_key: str, now: datetime) -> Optional[str]:
    if seen_until.tzinfo is None:
        return "seen_until_timezone_required"
    if seen_until > now + SEEN_FUTURE_SLACK:
        return "seen_until_in_future"
    if not SEEN_KEY_RE.match(seen_key or ""):
        return "seen_key_invalid"
    return None


def _quoted(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def advance_seen_cursor(sb, user_id: str, seen_until: datetime, seen_key: str) -> None:
    """One conditional UPDATE of the caller's own row: the cursor only moves
    forward in tuple order (today_seen_at, coalesce(today_seen_key, ''));
    an older or equal pair is a no-op, so the call is idempotent.

    Python orders seen_key by code point while PostgREST `lt` uses the DB
    collation. For keys of the form `speaking:<uuid>` / `writing:<uuid>` both
    give the same order: the prefixes differ at the first letter and a uuid
    has `-` at fixed positions, so no collation rule can reorder two keys."""
    at = _quoted(_iso(seen_until))
    key = _quoted(seen_key)
    (
        sb.table("users")
        .update({"today_seen_at": _iso(seen_until), "today_seen_key": seen_key})
        .eq("id", user_id)
        .or_(
            "today_seen_at.is.null,"
            f"today_seen_at.lt.{at},"
            f"and(today_seen_at.eq.{at},or(today_seen_key.is.null,today_seen_key.lt.{key}))"
        )
        .execute()
    )


# ── join points for other packages (empty until wired) ────────────────────────


def _credit_metering_on() -> bool:
    from services import runtime_flags

    try:
        return bool(runtime_flags.is_enabled_strict("credit_metering", default=False))
    except runtime_flags.FlagLookupError:
        return False


def _build_credits(
    balance: Any,
    now: datetime,
    features_by_product: Optional[Dict[str, List[str]]] = None,
) -> Optional[Dict[str, Any]]:
    from services import credits as credits_svc
    from services import entitlements as ent

    items = balance.get("items") if isinstance(balance, dict) else None
    if not isinstance(items, list) or not items:
        return None
    if features_by_product is None:
        product_ids = [
            b.get("product_id")
            for b in items
            if isinstance(b, dict) and b.get("product_id")
        ]
        if product_ids:
            try:
                features_by_product = credits_svc.fetch_product_features(product_ids)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[today] course_products features read failed: %s", exc)
                # D-311: hide credits (None) rather than showing unfiltered total.
                return None
        else:
            features_by_product = {}
    by_kind: Dict[str, int] = {}
    upcoming_balance = 0
    upcoming_from_dt: Optional[datetime] = None
    for b in items:
        if not isinstance(b, dict):
            continue
        key = "online" if b.get("product_kind") == "online" else "class"
        by_kind.setdefault(key, 0)
        item_balance = int(b.get("balance") or 0)
        usable_from = ent.parse_ts(b.get("usable_from"))
        if usable_from is not None and usable_from > now:
            if item_balance > 0:
                # Only count grants available at the earliest usable_from timestamp
                # so the banner never overpromises later-starting grants.
                if upcoming_from_dt is None or usable_from < upcoming_from_dt:
                    upcoming_from_dt = usable_from
                    upcoming_balance = item_balance
                elif usable_from == upcoming_from_dt:
                    upcoming_balance += item_balance
            continue
        by_kind[key] += item_balance
    total = int(balance.get("total") or 0)
    by_skill = credits_svc.skill_balances(items, features_by_product, now)
    positive_skills = [k for k, v in by_skill.items() if v > 0]
    skill_total = (
        by_skill[positive_skills[0]]
        if len(positive_skills) == 1 and by_skill[positive_skills[0]] == total
        else None
    )
    return {
        "total": total,
        "by_kind": by_kind,
        "by_skill": by_skill,
        "skill_total": skill_total,
        "upcoming_balance": upcoming_balance,
        "upcoming_from": (
            upcoming_from_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
            if upcoming_from_dt is not None
            else None
        ),
        "has_source": True,
        "metered": _credit_metering_on(),
    }


def _access_for(user_id: str) -> List[Dict[str, Any]]:      # G04 GET /api/me/courses
    from routers import me_access

    now = datetime.now(timezone.utc)
    items, balance, courses, orders, window = me_access._my_courses_reads(user_id)
    return me_access.build_my_courses(items, balance, courses, orders, now, window)["items"]


def _credits_for(user_id: str) -> Optional[Dict[str, Any]]:  # G04 GET /api/me/credits
    from routers import me_access

    return _build_credits(me_access.fetch_credit_balance(user_id), datetime.now(timezone.utc))


def _orders_open_for(user_id: str) -> List[Dict[str, Any]]:  # G04 enrollment orders
    from services import entitlements as ent

    return ent.fetch_open_order_rows(user_id)


def _has_online_lesson_progress(sb: Any, user_id: str, course_ids: List[str]) -> bool:
    """True when ``user_id`` has at least one ``course_lesson_progress`` row with
    ``opened_at`` or ``completed_at`` non-null on a lesson belonging to an active
    online course in ``course_ids``. On read failure, logs a warning and returns
    ``True`` so Today falls back to ``learning`` instead of 500 or false ``first_day``.
    """
    if not course_ids:
        return False
    try:
        client = sb
        if client is None:
            from database import supabase_admin as client
        progress_rows: List[Dict[str, Any]] = []
        page = 1000
        start = 0
        while True:
            q = (
                client.table("course_lesson_progress")
                .select("lesson_id, opened_at, completed_at")
                .eq("user_id", user_id)
                .or_("opened_at.not.is.null,completed_at.not.is.null")
            )
            if hasattr(q, "range"):
                if hasattr(q, "order"):
                    q = q.order("user_id").order("lesson_id")
                batch = list(q.range(start, start + page - 1).execute().data or [])
                progress_rows.extend(batch)
                if len(batch) < page:
                    break
                start += page
            else:
                progress_rows = list(q.execute().data or [])
                break
        lesson_ids = sorted({
            str(r["lesson_id"])
            for r in progress_rows
            if r.get("lesson_id") and (r.get("opened_at") is not None or r.get("completed_at") is not None)
        })
        if not lesson_ids:
            return False
        for i in range(0, len(lesson_ids), 200):
            matched = (
                client.table("course_lessons")
                .select("id")
                .in_("id", lesson_ids[i : i + 200])
                .in_("course_id", course_ids)
                .limit(1)
                .execute()
            ).data or []
            if matched:
                return True
        return False
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] lesson progress check failed: %s", exc.__class__.__name__)
        return True


def _g04_for(
    user_id: str, now: datetime, *, active: bool = True, sb: Any = None,
) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]], List[Dict[str, Any]], bool]:
    """Read G04 access, credit balance, open orders and first-day progress once
    off the event loop.

    For ``active=False`` (FR-094 inactive learner_v2 account), avoid querying
    class tables (`students`, `student_cohort_memberships`) while keeping online
    entitlements, credits and open enrollment orders available.
    """
    from routers import me_access
    from services import entitlements as ent
    from services import retention_policy

    if active:
        items, balance, courses, orders_map, window = me_access._my_courses_reads(user_id)
    else:
        ent_rows = ent.fetch_entitlement_rows(user_id)
        products = ent.fetch_products(r.get("product_id") for r in ent_rows)
        items = ent.build_access(ent_rows, products, [], [], now)
        balance = me_access.fetch_credit_balance(user_id)
        courses = me_access.fetch_courses(i.course_id for i in items)
        orders_map = {}
        window = retention_policy.window_view(items, now, None)
    orders_open = _orders_open_for(user_id)
    if not orders_map and orders_open:
        orders_map = {
            str(r["product_id"]): r["order_code"]
            for r in orders_open
            if r.get("product_id") and r.get("order_code")
        }
    resolved_features: Optional[Dict[str, List[str]]] = None
    try:
        resolved_features = me_access.resolve_product_features(balance, items)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] course_products features read failed: %s", exc)
    built = me_access.build_my_courses(
        items, balance, courses, orders_map, now, window,
        features_by_product=resolved_features,
    )
    credits_out = (
        _build_credits(balance, now, features_by_product=resolved_features)
        if resolved_features is not None
        else None
    )
    active_online_course_ids = sorted({
        str(item.course_id)
        for item in items
        if item.kind == "online"
        and item.status == "active"
        and item.course_id
        and (item.starts_at is None or item.starts_at <= now)
    }) if active else []
    has_progress = _has_online_lesson_progress(sb, user_id, active_online_course_ids) if active else False
    return built["items"], credits_out, orders_open, has_progress


def _trial_today_left_for(user_id: str) -> Optional[int]:   # TRIALCAP-0080
    return None


_today_thread = threading.local()


def _run_with_today_context(db: Any, now: datetime, fn: Callable[[], Any]) -> Any:
    prev_db = getattr(_today_thread, "db", None)
    prev_now = getattr(_today_thread, "now", None)
    _today_thread.db = db
    _today_thread.now = now
    try:
        return fn()
    finally:
        _today_thread.db = prev_db
        _today_thread.now = prev_now


def _repeat_error_for(user_id: str) -> Optional[Dict[str, Any]]:  # GOI-12 / G12-A1
    from services import grammar_weak_areas
    from services.grammar_content import grammar_service

    db = getattr(_today_thread, "db", None)
    if db is None:
        from database import supabase_admin as db
    now = getattr(_today_thread, "now", None) or datetime.now(timezone.utc)
    areas, rec_rows, practice_events_unavailable = grammar_weak_areas.load_weak_areas_for_user_with_status(
        db, user_id, now=now, get_article=grammar_service.get_article_by_slug, practice_db=db,
    )
    if not areas:
        return None
    top = areas[0]
    slug = str(top.get("tag") or "").strip()
    article = grammar_service.get_article_by_slug(slug) if slug else None
    if not article:
        return None
    category = str(article.get("category") or top.get("category") or "").strip()
    review_href = (
        f"/grammar/{quote(category, safe='')}/{quote(slug, safe='')}"
        if category and slug
        else None
    )
    remaining = max(0, int(top["occurrence_count"]))
    since = (now - timedelta(days=grammar_weak_areas.WINDOW_DAYS)).isoformat()
    completed_sess_ids: set[str] = set()
    try:
        sess_rows = (
            db.table("sessions")
            .select("id")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .gte("completed_at", since)
            .execute()
        ).data or []
        completed_sess_ids.update(r["id"] for r in sess_rows if r.get("id"))
    except Exception:  # noqa: BLE001 — fall back to recommendation session count
        pass
    error_count, total_count = grammar_weak_areas.recent_session_ratio(
        rec_rows, slug, remaining, completed_sess_ids,
    )
    if not error_count:
        return None
    return {
        "label": str(article.get("title") or top.get("label_vi") or slug),
        "count": error_count,
        "of": total_count,
        "review_href": review_href,
        "total_errors": len(areas),
        **({"practice_events_unavailable": True} if practice_events_unavailable else {}),
    }


def _format_next_lesson(found: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if not found:
        return None
    return {
        "course_code": found["course_code"],
        "course_name": found["course_title"],
        "stage_no": found["stage_no"],
        "lesson_code": found["lesson_code"],
        "lesson_no": found["lesson_no"],
        "lesson_count": found["lesson_count"],
        "title": found["title"],
        "video_seconds": found["video_seconds"],
        "practice_items": found["practice_items"],
        "resume_seconds": found["video_position_seconds"],
        "href": f"/course/learn/{found['course_code']}/{found['lesson_code']}",
    }


def _format_completed_course(found: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if not found:
        return None
    code = found.get("course_code")
    title = str(found.get("course_title") or code or "").strip()
    if not title:
        return None
    return {
        "course_code": code,
        "course_name": title,
        "lesson_count": int(found.get("lesson_count") or 0),
        "href": f"/course?{urlencode({'course': code})}" if code else "/course",
    }


def _next_lesson_for(user_id: str) -> Optional[Dict[str, Any]]:  # COURSELESSON-0064
    """The only adapter between ``course_outline.next_lesson`` and the 0063
    contract (plan 5.3): renames fields and builds ``href``; no extra query.
    A failed read raises; ``assemble_today`` logs it and hides the card
    (``take`` records it as a failed part, the page still renders)."""
    from services import course_outline
    return _format_next_lesson(course_outline.next_lesson(user_id))


def _course_state_for(user_id: str) -> tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    from services import course_outline
    nxt, completed = course_outline.today_course_state(user_id)
    next_card = _format_next_lesson(nxt)
    return next_card, (_format_completed_course(completed) if next_card is None else None)


def _open_surveys_for(user_id: str) -> List[Dict[str, Any]]:  # GOI-13
    return []


def _mock_exams_for(user_id: str, sb=None) -> List[Dict[str, Any]]:  # G08-T22, mục 902
    from services.student_tests import build_assigned_exams

    if sb is None:
        from database import supabase_admin
        sb = supabase_admin
    rows = build_assigned_exams(sb, user_id, open_only=True)
    return [
        {
            "title": row["title"],
            "href": row["href"],
            "state": row["state"],
            "closes_at": row.get("closes_at"),
            "has_sitting_in_progress": bool(row.get("has_sitting_in_progress")),
        }
        for row in rows
        if row.get("state") == "open"
    ]


def _safe_repeat_error(user_id: str) -> Optional[Dict[str, Any]]:
    """FR-071: None, an exception or a malformed value all mean "no block";
    the error book never lands in `degraded`."""
    try:
        value = _repeat_error_for(user_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] repeat_error source failed: %s", exc.__class__.__name__)
        return None
    if not isinstance(value, dict):
        return None
    try:
        return {"label": str(value["label"]), "count": int(value["count"]),
                "of": int(value["of"]), "review_href": value.get("review_href"),
                "total_errors": int(value["total_errors"])}
    except (KeyError, TypeError, ValueError):
        return None


# ── state and banner (FR-019, FR-029) ─────────────────────────────────────────


def derive_state(*, has_class: bool, access: List[Dict[str, Any]],
                 orders_open: List[Dict[str, Any]], has_lesson_progress: bool = False) -> str:
    online_live = [a for a in access
                   if a.get("kind") == "online" and a.get("state") in ("active", "expiring")]
    if online_live and not has_lesson_progress:
        return "first_day"
    if online_live or has_class or any(a.get("state") in ("active", "expiring") for a in access):
        return "learning"
    if any(o.get("status") in ("awaiting_transfer", "transfer_reported", "needs_info")
           for o in orders_open):
        return "order_pending"
    return "no_course"


def derive_banner(state: str, access: List[Dict[str, Any]], credits: Optional[Dict[str, Any]],
                  orders_open: List[Dict[str, Any]]) -> Optional[str]:
    online = [a for a in access if a.get("kind") == "online" and a.get("state") != "revoked"]
    if state in ("learning", "first_day", "no_course"):
        if online and all(a.get("state") == "expired" for a in online):
            return "expired"
    if state not in ("learning", "first_day"):
        return None
    covered = {
        a.get("product_slug") or a.get("course_code")
        for a in online
        if a.get("state") != "expired" and not a.get("can_renew")
    } - {None, ""}
    if any(
        a.get("can_renew")
        and a.get("state") != "expired"
        and (a.get("product_slug") or a.get("course_code")) not in covered
        for a in online
    ):
        return "expiring"
    if (
        credits is not None
        and credits.get("total") == 0
        and bool(credits.get("has_source"))
        and bool(credits.get("metered"))
    ):
        if int(credits.get("upcoming_balance") or 0) > 0:
            return "credits_upcoming"
        return "out_of_credits"
    return None


# ── assembly ──────────────────────────────────────────────────────────────────

# "course_state" (D-337 HOLD): a failed lesson/progress read must reach the UI,
# so an empty day is never claimed while the course outline is unknown.
_DEGRADABLE = ("assigned", "resume", "goal", "new_results", "access", "course_state", "returning", "mock_exams")

# TODAY-RETURNING-1 (D-235): read the most frequent study-day sources first so
# regular learners short-circuit in <= 3 queries.
_RETURNING_PRIORITY_ORDER: Tuple[str, ...] = (
    "sessions",
    "listening_test_attempts",
    "reading_test_attempts",
    "course_lesson_progress",
    "quiz_sessions",
    "flashcard_review_log",
    "user_vocabulary",
    "vocabulary_exercise_attempts",
    "article_views",
    "listening_attempts",
    "dictation_sessions",
    "vocab_unit_attempts",
    "writing_self_practice_sessions",
    "mock_exam_sittings",
)
_RETURNING_LOOKBACK_DAYS = 180
_RETURNING_MIN_DAYS_AWAY = 7


def _returning_sources() -> List[Tuple[str, str]]:
    from services import study_day

    by_table = {table: ts_col for table, ts_col in study_day.STUDY_USER_SOURCES}
    ordered: List[Tuple[str, str]] = []
    seen: set[str] = set()
    for table in _RETURNING_PRIORITY_ORDER:
        if table in by_table and table not in seen:
            ordered.append((table, by_table[table]))
            seen.add(table)
    for table, ts_col in study_day.STUDY_USER_SOURCES:
        if table not in seen:
            ordered.append((table, ts_col))
            seen.add(table)
    return ordered


def _returning_select_cols(table: str, ts_col: str) -> str:
    if table == "sessions":
        return f"id, {ts_col}, sitting_id, part, status, last_accessed_at, audio_purged_at, content_purged_at"
    if table == "reading_test_attempts":
        return f"id, user_id, test_id, {ts_col}, sitting_id, status, class_assignment_item_id"
    if table == "listening_test_attempts":
        return f"id, user_id, test_id, {ts_col}, sitting_id, status, class_assignment_item_id, scoring_policy"
    if table == "writing_self_practice_sessions":
        return f"id, {ts_col}, essay_id"
    return ts_col


def _capture_pending(skill: str, row: Dict[str, Any]) -> bool:
    """True when viewing review would return 409 waiting for confidence capture.

    Only called once after confirming the learner is returning (7..180d away),
    so regular learners never run this check. Fails closed (omits link) on error.
    """
    from services import mock_correction_service

    try:
        return bool(mock_correction_service.capture_required_envelope(skill, row, []))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] returning %s capture check failed: %s", skill, exc.__class__.__name__)
        return True


def _speaking_hidden(user_id: Optional[str], row: Dict[str, Any], now: Optional[datetime]) -> bool:
    """True when a completed Speaking session is hidden by retention policy.

    Only called once after confirming the learner is returning (7..180d away),
    so regular learners never run this lookup. Fails closed (omits link) on error.
    """
    from services import retention, retention_policy

    try:
        ref_now = now or datetime.now(timezone.utc)
        window = retention_policy.content_window(user_id, ref_now) if user_id else retention_policy.DEFAULT_WINDOW
        return bool(retention.is_hidden(row, ref_now, retention.RetentionPolicy(window=window)))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] returning speaking retention check failed: %s", exc.__class__.__name__)
        return True


def _returning_last(
    table: str,
    row: Dict[str, Any],
    *,
    user_id: Optional[str] = None,
    now: Optional[datetime] = None,
    sb: Any = None,
) -> Optional[Dict[str, Any]]:
    if table == "sessions":
        if row.get("sitting_id") is not None or not row.get("id"):
            return None
        part = row.get("part")
        link = (
            f"/result?{urlencode({'id': str(row['id'])})}"
            if row.get("status") == "completed" and not _speaking_hidden(user_id, row, now)
            else None
        )
        return {
            "skill": "speaking",
            "title": f"Speaking Part {part}" if part else "Speaking",
            "review_href": link,
        }
    if table == "reading_test_attempts":
        if row.get("sitting_id") is not None or not row.get("id"):
            return None
        link = (
            review_href("reading", row["id"], None)
            if row.get("status") == "submitted" and not _capture_pending("reading", row)
            else None
        )
        return {
            "skill": "reading",
            "title": "Bài Reading",
            "review_href": link,
        }
    if table == "listening_test_attempts":
        if row.get("sitting_id") is not None or not row.get("id"):
            return None
        link: Optional[str] = None
        if row.get("status") == "submitted":
            test_meta: Optional[Dict[str, Any]] = None
            lookup_failed = False
            if row.get("scoring_policy") == "report_only" and not row.get("class_assignment_item_id"):
                test_id = str(row.get("test_id") or "")
                if not test_id or sb is None:
                    lookup_failed = True
                else:
                    try:
                        found = (
                            sb.table("listening_tests")
                            .select("id, programme_id")
                            .eq("id", test_id)
                            .limit(1)
                            .execute()
                        ).data or []
                        test_meta = found[0] if found else None
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("[today] returning listening test lookup failed: %s", exc.__class__.__name__)
                        lookup_failed = True
            if not lookup_failed and not _capture_pending("listening", row):
                link = listening_result_href(row, test_meta, None)
        return {
            "skill": "listening",
            "title": "Bài Listening",
            "review_href": link,
        }
    if table == "writing_self_practice_sessions":
        essay_id = row.get("essay_id")
        if not essay_id:
            return None
        return {
            "skill": "writing",
            "title": "Bài viết tự luyện",
            "review_href": f"/writing/result?{urlencode({'essay_id': str(essay_id)})}",
        }
    return None


def build_returning(sb: Any, user_id: str, now: datetime) -> Optional[Dict[str, Any]]:
    """TODAY-RETURNING-1 (D-235): return ``{days_away, last_day, last}`` when
    the caller's latest activity across ``study_day.STUDY_USER_SOURCES`` is
    7..180 VN days ago; ``None`` for recent or inactive-180d learners."""
    from services import study_day

    today_vn = study_day.vn_today(now)
    recent_cutoff = study_day.vn_day_start_utc(now - timedelta(days=_RETURNING_MIN_DAYS_AWAY - 1))
    window_cutoff = study_day.vn_day_start_utc(now - timedelta(days=_RETURNING_LOOKBACK_DAYS))
    cutoff_iso = _iso(window_cutoff)

    best: Optional[Tuple[datetime, date, str, Dict[str, Any]]] = None
    for table, ts_col in _returning_sources():
        try:
            rows = (
                sb.table(table)
                .select(_returning_select_cols(table, ts_col))
                .eq("user_id", user_id)
                .gte(ts_col, cutoff_iso)
                .order(ts_col, desc=True)
                .limit(1)
                .execute()
            ).data or []
        except Exception as exc:
            if study_day.is_missing_relation_error(exc):
                continue
            raise
        if not rows:
            continue
        row = rows[0]
        ts = study_day.parse_utc(row.get(ts_col))
        if ts is None:
            continue
        if ts >= recent_cutoff:
            return None
        row_day = study_day.vn_day(ts)
        if row_day is None:
            continue
        if (today_vn - row_day).days < _RETURNING_MIN_DAYS_AWAY:
            return None
        if best is None or ts > best[0]:
            best = (ts, row_day, table, row)

    if best is None:
        return None
    _, best_day, best_table, best_row = best
    days_away = (today_vn - best_day).days
    if days_away < _RETURNING_MIN_DAYS_AWAY:
        return None
    return {
        "days_away": days_away,
        "last_day": best_day.isoformat(),
        "last": _returning_last(best_table, best_row, user_id=user_id, now=now, sb=sb),
    }


async def get_resume_view(make_sb: Callable[[], Any], user_id: str, *, active: bool) -> Dict[str, Any]:
    """FR-079 reads only the caller's resumable work, with no ledger reconcile."""
    if not active:
        return {"resume": [], "degraded": []}
    try:
        resume = await asyncio.to_thread(lambda: build_resume(make_sb(), user_id, datetime.now(timezone.utc)))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[today] resume view failed: %s", exc.__class__.__name__)
        return {"resume": [], "degraded": ["resume"]}
    return {"resume": resume, "degraded": []}


async def get_today_concurrent(
    make_sb: Callable[[], Any], user_id: str, *, name: str, account_name: str = "",
    now: Optional[datetime] = None, active: bool = True,
) -> Dict[str, Any]:
    """``active=False`` (FR-094, inactive learner_v2 account): only the parts
    that need no practice data run; attempt, class and result tables are never
    queried and their lists come back empty."""
    now = now or datetime.now(timezone.utc)
    parts: Dict[str, Callable[[], Any]] = {
        "goal": lambda: build_goal(make_sb(), user_id, now),
        "access": lambda: _g04_for(user_id, now, active=active, sb=make_sb() if active else None),
    }
    if active:
        parts.update({
            "assigned": lambda: _visible_assignments_for(user_id, account_name, now),
            "resume": lambda: build_resume(make_sb(), user_id, now),
            "new_results": lambda: build_new_results(make_sb(), user_id, now),
            "course_state": lambda: _course_state_for(user_id),
            "repeat_error": lambda: _run_with_today_context(
                make_sb(), now, lambda: _safe_repeat_error(user_id),
            ),
            "returning": lambda: build_returning(make_sb(), user_id, now),
            "mock_exams": lambda: _mock_exams_for(user_id, make_sb()),
        })
    def _timed_part(part_name: str, fn: Callable[[], Any]) -> Any:
        from services import server_timing
        _t0 = perf_counter()
        try:
            return fn()
        finally:
            server_timing.record_detail(f"today_{part_name}", (perf_counter() - _t0) * 1000)

    # Each worker gets its own copy_context() (never share one Context across threads).
    outcomes = await asyncio.gather(
        *(asyncio.to_thread(contextvars.copy_context().run, _timed_part, pname, fn)
          for pname, fn in parts.items()),
        return_exceptions=True,
    )
    for outcome in outcomes:
        if isinstance(outcome, BaseException) and not isinstance(outcome, Exception):
            raise outcome
    results = dict(zip(parts, outcomes))
    return assemble_today(results, user_id=user_id, name=name, now=now, active=active)


def assemble_today(results: Dict[str, Any], *, user_id: str, name: str,
                   now: datetime, active: bool = True) -> Dict[str, Any]:
    degraded: List[str] = []

    def take(key: str, default: Any) -> Any:
        if key not in results:  # not run (inactive account, FR-094)
            return default
        value = results.get(key)
        if isinstance(value, Exception):
            logger.warning("[today] part %s failed: %s", key, value.__class__.__name__)
            degraded.append(key)
            return default
        return value

    has_class, rows, assigned_stale = take("assigned", (False, [], False))
    if assigned_stale and "assigned" not in degraded:
        # The rows may carry provisional labels; the block shows its own
        # degraded state instead of passing them off as current (FR-026).
        degraded.append("assigned")
    assigned = build_assigned(rows, now)
    raw_access = take("access", ([], None, [], False))
    if len(raw_access) == 3:
        access, credits, orders_open = raw_access
        has_lesson_progress = False
    else:
        access, credits, orders_open, has_lesson_progress = raw_access
    state = derive_state(
        has_class=has_class,
        access=access,
        orders_open=orders_open,
        has_lesson_progress=has_lesson_progress,
    )
    new = take("new_results", {"new_results": [], "new_results_cursor": None})
    if not active:
        if state == "first_day":
            state = "learning"
        # FR-094: no lesson, error book, survey or mock-exam source is read for
        # an inactive account; those blocks are work, not account state.
        return {
            "student": {"name": name},
            "next_lesson": None,
            "completed_course": None,
            **assigned,
            "resume": [],
            "state": state,
            "has_class": has_class,
            "banner": derive_banner(state, access, credits, orders_open),
            "access": access,
            "credits": credits,
            "orders_open": orders_open,
            "goal": take("goal", None),
            "new_results": [],
            "new_results_cursor": None,
            "repeat_error": None,
            "returning": None,
            "trial_today_left": _trial_today_left_for(user_id) if state == "no_course" else None,
            "open_surveys": [],
            "mock_exams": [],
            "degraded": [key for key in _DEGRADABLE if key in degraded],
        }
    if "course_state" in results:
        next_lesson_val, completed_course_val = take("course_state", (None, None))
    else:
        next_lesson_val = take("next_lesson", None)
        completed_course_val = take("completed_course", None) if next_lesson_val is None else None
        if "next_lesson" in degraded or "completed_course" in degraded:
            degraded.append("course_state")
    if state == "first_day" and next_lesson_val is None:
        state = "learning"
    if state in ("no_course", "order_pending") and (next_lesson_val is not None or completed_course_val is not None):
        state = "learning"
    return {
        "student": {"name": name},
        "next_lesson": next_lesson_val,
        "completed_course": completed_course_val,
        **assigned,
        "resume": take("resume", []),
        "state": state,
        "has_class": has_class,
        "banner": derive_banner(state, access, credits, orders_open),
        "access": access,
        "credits": credits,
        "orders_open": orders_open,
        "goal": take("goal", None),
        "new_results": new["new_results"],
        "new_results_cursor": new["new_results_cursor"],
        "repeat_error": results.get("repeat_error") if isinstance(results.get("repeat_error"), dict) else None,
        "returning": take("returning", None),
        "trial_today_left": _trial_today_left_for(user_id) if state == "no_course" else None,
        "open_surveys": _open_surveys_for(user_id),
        "mock_exams": take("mock_exams", []),
        "degraded": [key for key in _DEGRADABLE if key in degraded],
    }
