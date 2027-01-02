"""Why a learner needs attention (ADMINIA-0074 FR-09-029; plan 5.4; G09-T03).

ONE function, :func:`compute`, decides the "Cần chú ý" reasons for the
directory (column and filter), the learner summary, the profile, Việc cần làm
(T06) and the teacher area. Callers never re-derive a reason themselves.

Reasons, heaviest first (a status line shows at most two):

* ``late_streak`` — the learner's most recent N class assignments whose
  deadline has passed were all late or not handed in, N =
  ``late_streak_count`` from Cài đặt › Ngưỡng vận hành (T22).
* ``inactive`` — no activity for ``inactive_days``. Activity is the account's
  ``users.last_seen_at`` (falling back to when the account was created); a
  profile with no account has no activity signal and never gets this reason.
* ``bought_not_started`` (admin only, ``include_commerce``) — an online course
  the learner has held for at least ``not_started_days`` (from the earliest
  ``starts_at`` of an active, unexpired entitlement for that course) with no
  ``course_lesson_progress`` row on any of its lessons. A course with no
  published lesson is skipped (nothing to start). Teachers never see it.
* ``course_expiring`` / ``low_credits`` — need the G04 entitlement and credit
  reads, which do not exist yet, so they are never raised (not guessed).

A threshold set to "off" (``None``) disables its reason. A source that cannot
be read is named in ``sources_failed`` and its reason is left out; callers say
so instead of showing "Đang ổn".
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from time import perf_counter
from typing import Any, Callable, Iterable, Optional

from database import supabase_admin
from services import learner_read_pool, test_data_visibility
from services.class_membership_service import left_before_due, parse_left_at
from services.writing_self_practice import (
    apply_committed_essay_filter,
    filter_committed_essays,
    run_committed_essay_filtered,
)

logger = logging.getLogger(__name__)

ORDER = ("late_streak", "inactive", "bought_not_started", "band_drop", "course_expiring", "low_credits")
_ID_CHUNK = 200
_PAGE = 1000
_BAND_WINDOW_DAYS = 90
_BAND_WINDOW_COUNT = 6
_BAND_GROUP_COUNT = 3


@dataclass
class AssignmentHistory:
    """The deadline-passed class assignments of one learner, newest first."""
    past_due: list[dict[str, Any]] = field(default_factory=list)  # {title, due_at, cohort_id, missing, late, left}
    # A lesson item (skill "course") with an empty ledger but some linked lesson
    # work: whether it was handed in, and when, is the ledger repair's call
    # (all sections, late work allowed), which a read cannot make. Such an item
    # is left out of past_due, and the learner's history is not decided.
    unconfirmed: bool = False
    # Mục 1321 · D-1749: same as ``unconfirmed``, counting only classes the
    # learner has not left after the deadline. ``compute()`` uses this flag so
    # an undecided item in a left class never hides active late streaks, while
    # summary cards keep reading ``unconfirmed``.
    unconfirmed_active: bool = False

    @property
    def overdue(self) -> list[dict[str, Any]]:
        return [row for row in self.past_due if row["missing"]]


@dataclass
class AttentionResult:
    reasons: dict[str, list[dict[str, str]]]      # learner key -> [{code, text}], heaviest first
    sources_failed: list[str]
    history: dict[str, AssignmentHistory]          # student id -> history (when read)
    # Learners whose late streak a read cannot decide (a lesson item, see
    # AssignmentHistory.unconfirmed). Their other reasons are still decided.
    undecided: set[str] = field(default_factory=set)
    # Learners whose band_drop could not be decided (Speaking/Writing read failed).
    band_drop_undecided: set[str] = field(default_factory=set)
    # Sources that could not be read at all: nothing they feed is decided.
    unread: list[str] = field(default_factory=list)


def _parse(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _paged(build) -> list[dict]:
    rows: list[dict] = []
    start = 0
    while True:
        page = build().range(start, start + _PAGE - 1).execute().data or []
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


def _read_items(ids: list[str], *, db: Any = None) -> list[dict]:
    client = db if db is not None else supabase_admin
    items: list[dict] = []
    for offset in range(0, len(ids), _ID_CHUNK):
        chunk = ids[offset:offset + _ID_CHUNK]
        items.extend(_paged(lambda c=chunk: client.table("class_assignment_items")
                            .select("id, assignment_id, student_id, state, submitted_at")
                            .in_("student_id", c).order("id")))
    return items


def _read_writing_assignments(ids: list[str],
                              cohort_ids: Optional[frozenset[str]],
                              *,
                              db: Any = None) -> list[dict]:
    client = db if db is not None else supabase_admin
    rows: list[dict] = []
    for offset in range(0, len(ids), _ID_CHUNK):
        chunk = ids[offset:offset + _ID_CHUNK]

        def build(c=chunk):
            q = (client.table("writing_assignments")
                 .select("id, student_id, cohort_id, prompt_id, assignment_group_id, "
                         "name, deadline, submitted_at, status")
                 .in_("student_id", c))
            if cohort_ids is not None:
                q = q.in_("cohort_id", sorted(cohort_ids))
            return q.order("id")

        rows.extend(_paged(build))
    return rows


def _writing_prompt_titles(prompt_ids: list[str], *, db: Any = None) -> dict[str, str]:
    client = db if db is not None else supabase_admin
    titles: dict[str, str] = {}
    unique_ids = sorted(set(prompt_ids))
    for offset in range(0, len(unique_ids), _ID_CHUNK):
        chunk = unique_ids[offset:offset + _ID_CHUNK]
        for row in _paged(lambda c=chunk: client.table("writing_prompts")
                          .select("id, title").in_("id", c).order("id")):
            if row.get("id") and row.get("title"):
                titles[str(row["id"])] = str(row["title"])
    return titles


# Durable Speaking hand-in evidence the class ledger is repaired from
# (reconcile_ledger_from_sessions). ``(table, time column, extra filter)``.
# Reading/Listening hand-ins are decided by the repair's own read-only half,
# class_assignment_service.test_attempt_handins (drill dictation, blackeye
# tests, deadline, archive), so both always agree.
_EVIDENCE = (
    ("sessions", "completed_at", ("status", "completed")),
)
# Lesson work linked to a lesson item; it can only say "something was done".
_LESSON_WORK = (("quiz_sessions", "ended_at"), ("course_writing_submissions", "created_at"))


def _evidence_at(item_ids: list[str], sources=_EVIDENCE, *, db: Any = None) -> dict[str, datetime]:
    """Earliest durable hand-in per class item whose ledger ``submitted_at`` is
    still empty: a completed Speaking session or a submitted Reading/Listening
    attempt linked to the item. Read only: a GET never repairs the ledger (the
    class pages do), it only refuses to read a failed ledger write as missing
    work. Raises on a failed read."""
    client = db if db is not None else supabase_admin
    found: dict[str, datetime] = {}
    for table, col, extra in sources:
        for offset in range(0, len(item_ids), _ID_CHUNK):
            chunk = item_ids[offset:offset + _ID_CHUNK]

            def build(c=chunk, t=table, tc=col, x=extra):
                q = (client.table(t).select(f"id, class_assignment_item_id, {tc}")
                     .in_("class_assignment_item_id", c))
                if x:
                    q = q.eq(*x)
                return q.order("id")

            for row in _paged(build):
                at = _parse(row.get(col))
                key = str(row.get("class_assignment_item_id") or "")
                if at is not None and key and (key not in found or at < found[key]):
                    found[key] = at
    return found


def _archived_cohorts(cohort_ids: set[str], *, db: Any = None) -> set[str]:
    client = db if db is not None else supabase_admin
    found: set[str] = set()
    ids = sorted(cohort_ids)
    for offset in range(0, len(ids), _ID_CHUNK):
        chunk = ids[offset:offset + _ID_CHUNK]
        for row in _paged(lambda c=chunk: client.table("cohorts")
                          .select("id, is_active, archived_at").in_("id", c).order("id")):
            if row.get("is_active") is False and row.get("archived_at"):
                found.add(str(row["id"]))
    return found


def _timed(timings: Any, name: str, fn: Callable[[], Any]) -> Any:
    if timings is None:
        return fn()
    start = perf_counter()
    try:
        return fn()
    finally:
        timings.add(name, (perf_counter() - start) * 1000.0)


def _left_memberships_by_student(student_ids: list[str]) -> dict[tuple[str, str], str]:
    """Read inactive memberships with ``left_at`` for ``student_ids`` (batched).

    Read errors propagate so callers surface failure instead of inventing missing work.
    """
    out: dict[tuple[str, str], str] = {}
    for offset in range(0, len(student_ids), _ID_CHUNK):
        chunk = student_ids[offset:offset + _ID_CHUNK]
        rows = _paged(
            lambda c=chunk: supabase_admin.table("student_cohort_memberships")
            .select("id, student_id, cohort_id, left_at")
            .in_("student_id", c)
            .eq("is_active", False)
            .not_.is_("left_at", "null")
            .order("id")
        )
        for row in rows:
            sid = row.get("student_id")
            cid = row.get("cohort_id")
            left_at = row.get("left_at")
            if sid and cid and left_at:
                out[(str(sid), str(cid))] = str(left_at)
    return out


def class_work(student_ids: Iterable[str], now: datetime,
               cohort_ids: Optional[frozenset[str]] = None,
               *, timings: Any = None, metric_prefix: str = "cw",
               parallel: bool = False) -> dict[str, list[dict[str, Any]]]:
    """Every published class assignment item of each student, with its
    effective hand-in time: the ledger ``submitted_at``, or durable on-time
    evidence when the ledger write failed (see :func:`_evidence_at`). A
    completion after the deadline is not counted, as the ledger repair (which
    refuses late completions there) leaves it. Read only.

    ``cohort_ids`` (a teacher's scope) keeps only those classes' work, before
    any evidence is read; it is filtered in the query. Work of an archived
    class (``is_active`` false and ``archived_at`` set, as
    ``class_archive_service`` reads it) is left out: it is history, not
    something the learner can still hand in. Raises when a table cannot be
    read.

    Each row: ``{item_id, assignment_id, cohort_id, title, due_at,
    submitted_at, handed_in, unconfirmed}`` with datetimes (``due_at`` may be
    ``None``). ``unconfirmed``: a lesson item (skill ``course``) with an empty
    ledger but some linked lesson work, whose hand-in a read cannot decide
    (``handed_in`` is then ``False`` and means nothing).

    ``parallel`` defaults to ``False`` so ``staff_attention.build`` and class
    summaries keep their sequential reads; learner profile endpoints opt in to
    run independent leaf reads through :mod:`services.learner_read_pool`."""
    ids = list(dict.fromkeys(str(s) for s in student_ids if s))
    if cohort_ids is not None and not cohort_ids:
        return {sid: [] for sid in ids}
    db = supabase_admin
    sub_pfx = f"sub_{metric_prefix}_"
    n_pfx = f"n_{metric_prefix}_"
    if parallel and ids:
        items, writing_rows = learner_read_pool.run_parallel([
            lambda: _timed(timings, f"{sub_pfx}items", lambda: _read_items(ids, db=db)),
            lambda: _timed(
                timings,
                f"{sub_pfx}writing",
                lambda: _read_writing_assignments(
                    ids, cohort_ids, db=learner_read_pool.worker_db(db),
                ),
            ),
        ], max_in_flight=4)
    else:
        items = _timed(timings, f"{sub_pfx}items", lambda: _read_items(ids, db=db))
        writing_rows = (
            _timed(timings, f"{sub_pfx}writing", lambda: _read_writing_assignments(ids, cohort_ids, db=db))
            if ids else []
        )
    if timings is not None:
        timings.add(f"{n_pfx}items", len(items))
    assignment_ids = list({str(i["assignment_id"]) for i in items if i.get("assignment_id")})

    def _read_assignments() -> dict[str, dict]:
        found: dict[str, dict] = {}
        for offset in range(0, len(assignment_ids), _ID_CHUNK):
            chunk = assignment_ids[offset:offset + _ID_CHUNK]

            def build(c=chunk):
                q = db.table("class_assignments").select(
                    "id, cohort_id, title, skill, due_at, status, content_config").in_("id", c)
                if cohort_ids is not None:
                    q = q.in_("cohort_id", sorted(cohort_ids))
                return q.order("id")

            for row in _paged(build):
                if row.get("status") == "published":
                    found[str(row["id"])] = row
        return found

    assignments = _timed(timings, f"{sub_pfx}assignments", _read_assignments) if assignment_ids else {}
    cohort_refs = {str(a.get("cohort_id")) for a in assignments.values() if a.get("cohort_id")}
    cohort_refs |= {str(w.get("cohort_id")) for w in writing_rows if w.get("cohort_id")}
    archived = (
        _timed(timings, f"{sub_pfx}cohorts", lambda: _archived_cohorts(cohort_refs, db=db))
        if cohort_refs else set()
    )
    assignments = {k: a for k, a in assignments.items() if str(a.get("cohort_id")) not in archived}
    if timings is not None:
        timings.add(f"{n_pfx}assignments", len(assignments))
    writing_rows = [
        w for w in writing_rows
        if str(w.get("cohort_id") or "") not in archived and _parse(w.get("deadline")) is not None
    ]
    missing_title_prompts = [
        str(w["prompt_id"]) for w in writing_rows
        if not w.get("name") and w.get("prompt_id")
    ]
    items = [i for i in items if str(i.get("assignment_id")) in assignments]
    unledgered = [str(i["id"]) for i in items if not i.get("submitted_at") and i.get("id")]
    if timings is not None:
        timings.add(f"{n_pfx}unledgered", len(unledgered))
    skill_of = {str(i["id"]): assignments[str(i["assignment_id"])].get("skill") for i in items}
    lesson = {i for i in unledgered if skill_of.get(i) == "course"}
    others = [i for i in unledgered if i not in lesson]

    if parallel:
        prompt_titles: dict[str, str] = {}
        evidence: dict[str, datetime] = {}
        handins: dict[str, dict[str, Any]] = {}
        lesson_work: dict[str, datetime] = {}
        jobs: list[tuple[str, Callable[[], Any]]] = []
        if missing_title_prompts:
            jobs.append((
                "prompts",
                lambda: _timed(
                    timings, f"{sub_pfx}prompts",
                    lambda: _writing_prompt_titles(missing_title_prompts, db=learner_read_pool.worker_db(db)),
                ),
            ))
        if others:
            from services.class_assignment_service import test_attempt_handins

            pending = [{"id": str(i["id"]), "assignment_id": str(i["assignment_id"])}
                       for i in items if str(i["id"]) in set(others)]
            assignment_values = list(assignments.values())
            jobs.append((
                "spk_ev",
                lambda: _timed(
                    timings, f"{sub_pfx}spk_ev",
                    lambda: _evidence_at(others, db=learner_read_pool.worker_db(db)),
                ),
            ))
            jobs.append((
                "handins",
                lambda: _timed(
                    timings, f"{sub_pfx}handins",
                    lambda: test_attempt_handins(learner_read_pool.worker_db(db), assignment_values, pending),
                ),
            ))
        if lesson:
            lesson_ids = sorted(lesson)
            for src_idx, (ltable, lcol) in enumerate(_LESSON_WORK):
                jobs.append((
                    f"lesson_{src_idx}",
                    lambda t=ltable, c=lcol: _timed(
                        timings, f"{sub_pfx}lesson_ev",
                        lambda: _evidence_at(lesson_ids, ((t, c, None),), db=learner_read_pool.worker_db(db)),
                    ),
                ))
        if jobs:
            outcomes = learner_read_pool.run_parallel([fn for _, fn in jobs], max_in_flight=4)
            for (kind, _), val in zip(jobs, outcomes):
                if kind == "prompts":
                    prompt_titles = val
                elif kind == "spk_ev":
                    evidence = dict(val)
                elif kind == "handins":
                    handins = val
                else:
                    for item_id, at in val.items():
                        if item_id not in lesson_work or at < lesson_work[item_id]:
                            lesson_work[item_id] = at
            for item_id, hit in handins.items():
                at = _parse(hit.get("when"))
                if at is not None and (item_id not in evidence or at < evidence[item_id]):
                    evidence[item_id] = at
    else:
        prompt_titles = (
            _timed(timings, f"{sub_pfx}prompts", lambda: _writing_prompt_titles(missing_title_prompts, db=db))
            if missing_title_prompts else {}
        )
        evidence = _timed(timings, f"{sub_pfx}spk_ev", lambda: _evidence_at(others, db=db)) if others else {}
        if others:
            from services.class_assignment_service import test_attempt_handins

            pending = [{"id": str(i["id"]), "assignment_id": str(i["assignment_id"])}
                       for i in items if str(i["id"]) in set(others)]
            handins = _timed(
                timings,
                f"{sub_pfx}handins",
                lambda: test_attempt_handins(db, list(assignments.values()), pending),
            )
            for item_id, hit in handins.items():
                at = _parse(hit.get("when"))
                if at is not None and (item_id not in evidence or at < evidence[item_id]):
                    evidence[item_id] = at
        lesson_work = (
            _timed(
                timings,
                f"{sub_pfx}lesson_ev",
                lambda: _evidence_at(sorted(lesson), tuple((t, c, None) for t, c in _LESSON_WORK), db=db),
            )
            if lesson else {}
        )

    candidates: list[tuple[str, dict[str, Any]]] = []
    for item in items:
        a = assignments[str(item["assignment_id"])]
        due = _parse(a.get("due_at"))
        submitted = _parse(item.get("submitted_at"))
        unconfirmed = submitted is None and str(item.get("id")) in lesson_work
        if submitted is None and not unconfirmed:
            # A Speaking or Reading/Listening hand-in on time whose ledger write
            # failed counts as on time. One after the deadline stays missing.
            proof = evidence.get(str(item.get("id")))
            if proof is not None and (due is None or proof <= due):
                submitted = proof
        candidates.append((str(item["student_id"]), {
            "item_id": str(item.get("id")), "assignment_id": str(a["id"]),
            "cohort_id": str(a.get("cohort_id") or ""), "title": a.get("title") or "",
            "due_at": due, "submitted_at": submitted, "unconfirmed": unconfirmed,
            "handed_in": not unconfirmed and (submitted is not None or item.get("state") in ("submitted", "graded")),
        }))
    for wa in writing_rows:
        due = _parse(wa.get("deadline"))
        submitted = _parse(wa.get("submitted_at"))
        handed_in = submitted is not None or wa.get("status") in ("submitted", "graded", "delivered")
        group_id = wa.get("assignment_group_id")
        prompt_id = wa.get("prompt_id")
        assignment_key = (
            f"writing:{group_id}:{prompt_id}" if (group_id and prompt_id) else f"writing:{wa['id']}"
        )
        title = wa.get("name") or (prompt_titles.get(str(prompt_id)) if prompt_id else None) or "Bài viết"
        candidates.append((str(wa["student_id"]), {
            "item_id": f"wa:{wa['id']}",
            "assignment_id": assignment_key,
            "cohort_id": str(wa.get("cohort_id") or ""),
            "title": title,
            "due_at": due,
            "submitted_at": submitted,
            "unconfirmed": False,
            "handed_in": handed_in,
        }))

    # Mục 920 · D-1192: bỏ dòng chưa nộp (kể cả unconfirmed và Writing có cohort_id)
    # của người rời lớp trước hoặc đúng hạn, SAU khi đã đọc xong bằng chứng nộp.
    pending_sids = sorted({
        sid for sid, row in candidates if not row["handed_in"] and row["cohort_id"]
    })
    left_map = (
        _timed(timings, f"{sub_pfx}left", lambda: _left_memberships_by_student(pending_sids))
        if pending_sids else {}
    )
    out: dict[str, list[dict[str, Any]]] = {sid: [] for sid in ids}
    for sid, row in candidates:
        left_raw = (
            left_map.get((sid, row["cohort_id"]))
            if (not row["handed_in"] and row["cohort_id"])
            else None
        )
        if left_raw is not None and left_before_due(left_raw, row["due_at"]):
            continue
        row["left"] = bool(
            not row["handed_in"]
            and row["cohort_id"]
            and parse_left_at(left_raw) is not None
        )
        out.setdefault(sid, []).append(row)
    return out


def history_from_class_work(
    work: dict[str, list[dict[str, Any]]],
    now: datetime,
) -> dict[str, AssignmentHistory]:
    """Build per-student :class:`AssignmentHistory` from a :func:`class_work` result."""
    out = {sid: AssignmentHistory() for sid in work}
    for sid, rows in work.items():
        for row in rows:
            due = row["due_at"]
            if due is None or due > now:
                continue
            if row["unconfirmed"]:
                out[sid].unconfirmed = True
                if not row.get("left"):
                    out[sid].unconfirmed_active = True
                continue
            submitted = row["submitted_at"]
            out[sid].past_due.append({
                "title": row["title"], "due_at": due, "cohort_id": row["cohort_id"],
                "missing": not row["handed_in"],
                "late": not row["handed_in"] or (submitted is not None and submitted > due),
                "left": bool(row.get("left")),
            })
        out[sid].past_due.sort(key=lambda r: r["due_at"], reverse=True)
    return out


def assignment_history(student_ids: Iterable[str], now: datetime,
                       cohort_ids: Optional[frozenset[str]] = None,
                       *, timings: Any = None, metric_prefix: str = "cw",
                       parallel: bool = False) -> dict[str, AssignmentHistory]:
    """The deadline-passed rows of :func:`class_work`, per student, newest
    deadline first. An unconfirmed row is left out and marks the history
    undecided."""
    work = class_work(
        student_ids, now, cohort_ids, timings=timings, metric_prefix=metric_prefix, parallel=parallel,
    )
    return history_from_class_work(work, now)


def _late_streak(history: AssignmentHistory) -> int:
    streak = 0
    for row in history.past_due:
        if row.get("missing") and row.get("left"):
            continue
        if not row["late"]:
            break
        streak += 1
    return streak


def _float_band(value: Any) -> Optional[float]:
    try:
        return None if value is None else float(value)
    except (TypeError, ValueError):
        return None


def _fmt_band(value: float) -> str:
    return f"{value:.1f}".replace(".", ",")


def _read_speaking_scores(
    user_ids: list[str],
    cutoff_iso: str,
    *,
    hide_test: bool = False,
    db: Any = None,
) -> dict[str, list[float]]:
    client = db if db is not None else supabase_admin
    grouped: dict[str, list[tuple[datetime, str, float]]] = {}
    unique_ids = list(dict.fromkeys(str(uid) for uid in user_ids if uid))
    for offset in range(0, len(unique_ids), _ID_CHUNK):
        chunk = unique_ids[offset:offset + _ID_CHUNK]
        rows = _paged(lambda c=chunk: (
            client.table("sessions")
            .select("id, user_id, overall_band, started_at, topic")
            .in_("user_id", c)
            .eq("status", "completed")
            .not_.is_("overall_band", "null")
            .is_("sitting_id", "null")
            .is_("full_test_attempt_id", "null")
            .gte("started_at", cutoff_iso)
            .order("started_at", desc=True)
            .order("id", desc=True)
        ))
        for row in rows:
            if hide_test and test_data_visibility.is_test_label(row.get("topic")):
                continue
            uid = str(row.get("user_id") or "")
            band = _float_band(row.get("overall_band"))
            started = _parse(row.get("started_at"))
            if uid and band is not None and started is not None:
                grouped.setdefault(uid, []).append((started, str(row.get("id") or ""), band))
    out: dict[str, list[float]] = {}
    for uid, items in grouped.items():
        items.sort(key=lambda item: (item[0], item[1]), reverse=True)
        out[uid] = [band for _, _, band in items[:_BAND_WINDOW_COUNT]]
    return out


def _hidden_writing_essay_ids(rows: list[dict], *, db: Any = None) -> set[str]:
    """Essay ids whose prompt text, prompt title, or assignment name is QA/test data."""
    client = db if db is not None else supabase_admin
    hidden: set[str] = set()
    remaining_ids: list[str] = []
    self_prompt_by_essay: dict[str, str] = {}
    for row in rows:
        eid = str(row.get("id") or "")
        if not eid:
            continue
        embedded_prompt = row.get("writing_prompts")
        embedded_title = embedded_prompt.get("title") if isinstance(embedded_prompt, dict) else None
        if test_data_visibility.is_test_label(
            row.get("prompt_text"), row.get("prompt_title"), embedded_title,
        ):
            hidden.add(eid)
            continue
        remaining_ids.append(eid)
        if row.get("self_practice_prompt_id"):
            self_prompt_by_essay[eid] = str(row["self_practice_prompt_id"])

    assignment_by_essay: dict[str, dict[str, str]] = {}
    for offset in range(0, len(remaining_ids), _ID_CHUNK):
        chunk = remaining_ids[offset:offset + _ID_CHUNK]
        for wa in _paged(lambda c=chunk: (
            client.table("writing_assignments")
            .select("id, essay_id, name, prompt_id")
            .in_("essay_id", c)
            .order("id")
        )):
            eid = str(wa.get("essay_id") or "")
            if not eid:
                continue
            assignment_by_essay[eid] = {
                "name": str(wa.get("name") or ""),
                "prompt_id": str(wa.get("prompt_id") or ""),
            }

    prompt_ids = [
        pid for pid in (
            list(self_prompt_by_essay.values())
            + [info["prompt_id"] for info in assignment_by_essay.values() if info["prompt_id"]]
        )
        if pid
    ]
    prompt_titles = _writing_prompt_titles(prompt_ids, db=client) if prompt_ids else {}

    for eid in remaining_ids:
        wa_info = assignment_by_essay.get(eid) or {}
        prompt_id = self_prompt_by_essay.get(eid) or wa_info.get("prompt_id") or ""
        if test_data_visibility.is_test_label(
            wa_info.get("name"),
            prompt_titles.get(prompt_id) if prompt_id else None,
        ):
            hidden.add(eid)
    return hidden


def _read_writing_scores(
    student_ids: list[str],
    cutoff_iso: str,
    *,
    hide_test: bool = False,
    db: Any = None,
) -> dict[str, list[float]]:
    client = db if db is not None else supabase_admin
    grouped: dict[str, list[tuple[datetime, str, float]]] = {}
    unique_ids = list(dict.fromkeys(str(sid) for sid in student_ids if sid))
    candidate_rows: list[dict] = []
    for offset in range(0, len(unique_ids), _ID_CHUNK):
        chunk = unique_ids[offset:offset + _ID_CHUNK]
        rows = run_committed_essay_filtered(
            lambda extra, flt, c=chunk: _paged(
                lambda c=c, extra=extra, flt=flt: apply_committed_essay_filter(
                    client.table("writing_essays")
                    .select(
                        "id, student_id, status, is_flagged, delivered_at"
                        + (", prompt_text" if hide_test else "")
                        + (f"{extra}, self_practice_prompt_id" if (hide_test and extra) else extra)
                        + ", writing_feedback:writing_feedback_current(overall_band_score)"
                    )
                    .in_("student_id", c)
                    .eq("status", "delivered")
                    .is_("deleted_at", "null")
                    .is_("sitting_id", "null")
                    .gte("delivered_at", cutoff_iso),
                    flt,
                )
                .order("delivered_at", desc=True)
                .order("id", desc=True)
            )
        )
        for row in filter_committed_essays(rows):
            if row.get("is_flagged"):
                continue
            candidate_rows.append(row)

    hidden_ids = _hidden_writing_essay_ids(candidate_rows, db=client) if (hide_test and candidate_rows) else set()
    for row in candidate_rows:
        if str(row.get("id") or "") in hidden_ids:
            continue
        sid = str(row.get("student_id") or "")
        delivered = _parse(row.get("delivered_at"))
        fb = row.get("writing_feedback")
        fb = fb[0] if isinstance(fb, list) and fb else fb
        band = _float_band(fb.get("overall_band_score")) if isinstance(fb, dict) else None
        if sid and band is not None and delivered is not None:
            grouped.setdefault(sid, []).append((delivered, str(row.get("id") or ""), band))
    out: dict[str, list[float]] = {}
    for sid, items in grouped.items():
        items.sort(key=lambda item: (item[0], item[1]), reverse=True)
        out[sid] = [band for _, _, band in items[:_BAND_WINDOW_COUNT]]
    return out


def _band_drop_pair(scores: list[float], drop_tenths: int) -> Optional[tuple[float, float]]:
    if len(scores) < _BAND_WINDOW_COUNT:
        return None
    recent_avg = sum(scores[:_BAND_GROUP_COUNT]) / _BAND_GROUP_COUNT
    prev_avg = sum(scores[_BAND_GROUP_COUNT:_BAND_WINDOW_COUNT]) / _BAND_GROUP_COUNT
    if (prev_avg - recent_avg) * 10 + 1e-9 >= drop_tenths:
        return (prev_avg, recent_avg)
    return None


# ── Bought, not started (LEARNER-BOUGHT-NOT-STARTED-1, D-333) ──────────────

_MISSING_TABLE_CODES = frozenset({"42P01", "PGRST205"})


def _missing_table(exc: BaseException) -> bool:
    return str(getattr(exc, "code", "") or "").upper() in _MISSING_TABLE_CODES


def _rows_by_ids(
    table: str,
    columns: str,
    column: str,
    ids: Iterable[str],
    extra=None,
    *,
    tiebreaker: tuple[str, ...] = ("id",),
    db: Any = None,
) -> list[dict]:
    """Rows of ``table`` whose ``column`` is in ``ids``, read in chunks. A table
    that does not exist yet (migration not applied) reads as empty."""
    client = db if db is not None else supabase_admin
    unique = sorted({str(i) for i in ids if i})
    rows: list[dict] = []
    try:
        for offset in range(0, len(unique), _ID_CHUNK):
            chunk = unique[offset:offset + _ID_CHUNK]

            def build(c=chunk):
                q = client.table(table).select(columns).in_(column, c)
                if extra is not None:
                    q = extra(q)
                q = q.order(column)
                for tb in tiebreaker:
                    if tb and tb != column:
                        q = q.order(tb)
                return q

            rows.extend(_paged(build))
    except Exception as exc:
        if _missing_table(exc):
            return []
        raise
    return rows


def _received_zero(value: Any) -> bool:
    if value is None or isinstance(value, bool):
        return False
    try:
        return int(value) == 0
    except (TypeError, ValueError):
        return False


def started_course_pairs(pairs: Iterable[tuple[str, str]], *, db: Any = None) -> tuple[set[str], set[tuple[str, str]]]:
    """Shared item-304 join (``course_lessons.course_id = entitlements.course_id``).

    Given ``(user_id, course_id)`` pairs, returns
    ``(courses_with_published_lessons, started_pairs)``. A pair counts as
    started when ``course_lesson_progress`` has ``opened_at`` or
    ``completed_at`` on ANY lesson of that course (published or not); a row
    with both empty is not a start. Raises when a read fails.
    """
    unique_pairs = {(str(u), str(c)) for u, c in pairs if u and c}
    if not unique_pairs:
        return set(), set()
    lessons = _rows_by_ids(
        "course_lessons", "id, course_id, is_published", "course_id", [c for _, c in unique_pairs], db=db
    )
    course_of = {str(l["id"]): str(l.get("course_id") or "") for l in lessons if l.get("id")}
    with_lessons = {str(l.get("course_id") or "") for l in lessons if l.get("is_published") is True}
    active_users = [u for u, c in unique_pairs if c in with_lessons]
    if not active_users:
        return with_lessons, set()
    progress = _rows_by_ids(
        "course_lesson_progress", "user_id, lesson_id, opened_at, completed_at",
        "user_id", active_users,
        tiebreaker=("lesson_id",),
        db=db,
    )
    started = {
        (str(r.get("user_id") or ""), course_of.get(str(r.get("lesson_id") or ""), ""))
        for r in progress if r.get("opened_at") or r.get("completed_at")
    }
    return with_lessons, started


def _bought_not_started(user_ids: list[str], now: datetime, days: int,
                        *, hide_test: bool = False, db: Any = None) -> dict[str, list[tuple[str, int]]]:
    """user id -> [(course title, days held)] for online courses BOUGHT at least
    ``days`` days ago and never started. Raises when a read fails.

    * Bought: only entitlements with ``source='enrollment_order'`` whose order
      (``source_ref``) is confirmed and not recorded as received 0 đ
      (``received_vnd`` NULL = amount not written down, still a purchase). Renewals confirmed from an order carry the
      same source, so they count; admin grants, access codes and class
      conversions never do, and an older grant never moves the start of a new
      purchase (the start is taken after this filter).
    * Started: a progress row with ``opened_at`` or ``completed_at`` on ANY
      lesson of the course, published or not (an admin may unpublish a lesson
      the learner already opened). A progress row with both empty is not a
      start. Publication only decides whether the course has anything to open.
    """
    ents = _rows_by_ids(
        "entitlements", "id, user_id, product_id, course_id, source, source_ref, status, starts_at, expires_at",
        "user_id", user_ids,
        extra=lambda q: q.eq("status", "active").eq("source", "enrollment_order"), db=db)
    live = []
    for row in ents:
        if row.get("source") != "enrollment_order" or not row.get("source_ref"):
            continue
        expires = _parse(row.get("expires_at"))
        starts = _parse(row.get("starts_at"))
        if starts is None or starts > now or (row.get("expires_at") and (expires is None or expires <= now)):
            continue
        live.append((row, starts))
    if not live:
        return {}
    # A confirmed order recorded as received 0 đ was not paid: excluded.
    # received_vnd NULL means "amount not written down" (the admin screen has
    # no field yet), not 0: the confirm still means a transfer was checked, so
    # it counts as bought.
    confirmed = {str(o["id"]) for o in _rows_by_ids(
        "enrollment_orders", "id, status, received_vnd", "id", [r.get("source_ref") for r, _ in live],
        extra=lambda q: q.eq("status", "confirmed"), db=db)
        if o.get("id") and o.get("status") == "confirmed" and not _received_zero(o.get("received_vnd"))}
    live = [(r, s) for r, s in live if str(r.get("source_ref")) in confirmed]
    if not live:
        return {}
    products = {str(p["id"]): p for p in _rows_by_ids(
        "course_products", "id, kind, title", "id", [r.get("product_id") for r, _ in live], db=db)}
    held: dict[tuple[str, str], tuple[datetime, str]] = {}
    for row, starts in live:
        product = products.get(str(row.get("product_id") or ""))
        if not product or product.get("kind") != "online":
            continue
        title = str(product.get("title") or "")
        if hide_test and test_data_visibility.is_test_label(title):
            continue
        key = (str(row.get("user_id") or ""), str(row.get("course_id") or ""))
        if not all(key):
            continue
        if key not in held or starts < held[key][0]:
            held[key] = (starts, title)
    cutoff = now - timedelta(days=days)
    due = {key: value for key, value in held.items() if value[0] <= cutoff}
    if not due:
        return {}
    with_lessons, started = started_course_pairs(due.keys(), db=db)
    due = {key: value for key, value in due.items() if key[1] in with_lessons}
    if not due:
        return {}
    out: dict[str, list[tuple[str, int]]] = {}
    for (uid, course_id), (starts, title) in sorted(due.items(), key=lambda kv: kv[1][0]):
        if (uid, course_id) not in started:
            out.setdefault(uid, []).append((title, (now - starts).days))
    return out


_UNREAD = object()


def compute(learners: Iterable[dict[str, Any]], thresholds: Optional[dict[str, Optional[int]]],
            *, now: Optional[datetime] = None, history: Any = _UNREAD,
            hide_test: bool = False, include_band_drop: bool = True,
            include_commerce: bool = False, timings: Any = None,
            parallel: bool = False) -> AttentionResult:
    """Reasons for each learner.

    ``learners``: ``{key, student_id?, user_id?, last_active_at?,
    account_created_at?, has_account}``. ``thresholds``: the T22 values, or
    ``None`` when they could not be read (then nothing is decided and
    ``thresholds`` is reported failed). ``history``: an :func:`assignment_history`
    result the caller already read, or ``None`` when that read failed; by
    default it is read here. ``include_band_drop``: ``False`` for teacher-scoped
    reads (FR-102) so unscoped practice bands are never disclosed.
    ``include_commerce``: ``True`` only on admin routes; purchase-based reasons
    (``bought_not_started``) are never computed for teachers or class summaries.
    """
    now = now or datetime.now(timezone.utc)
    people = list(learners)
    reasons: dict[str, list[dict[str, str]]] = {p["key"]: [] for p in people}
    if thresholds is None:
        return AttentionResult(reasons, ["thresholds"], {}, unread=["thresholds"])
    failed: list[str] = []

    if history is _UNREAD:
        student_ids = [p["student_id"] for p in people if p.get("student_id")]
        try:
            history = assignment_history(student_ids, now, timings=timings, parallel=parallel) if student_ids else {}
        except Exception as exc:
            logger.warning("learner_attention: assignment history unavailable (%s)", type(exc).__name__)
            history = None
    history_read = history is not None
    if history is None:
        failed.append("assignments")
        history = {}

    unread = list(failed)
    undecided: set[str] = set()
    band_drop_undecided: set[str] = set()
    late_n = thresholds.get("late_streak_count")
    idle_days = thresholds.get("inactive_days")
    drop_tenths = thresholds.get("band_drop_tenths") if include_band_drop else None

    speaking_scores: dict[str, list[float]] = {}
    writing_scores: dict[str, list[float]] = {}
    scores_failed: set[str] = set()
    not_started_days = thresholds.get("not_started_days") if include_commerce else None
    not_started: dict[str, list[tuple[str, int]]] = {}
    if parallel:
        db = supabase_admin
        leaf_jobs: list[tuple[str, Callable[[], Any]]] = []
        if drop_tenths is not None:
            cutoff_iso = (now - timedelta(days=_BAND_WINDOW_DAYS)).isoformat()
            user_ids = [str(p["user_id"]) for p in people if p.get("user_id")]
            student_ids = [str(p["student_id"]) for p in people if p.get("student_id")]
            if user_ids:
                leaf_jobs.append((
                    "speaking",
                    lambda: _timed(
                        timings, "sub_spk_scores",
                        lambda: _read_speaking_scores(user_ids, cutoff_iso, hide_test=hide_test, db=learner_read_pool.worker_db(db)),
                    ),
                ))
            if student_ids:
                leaf_jobs.append((
                    "writing",
                    lambda: _timed(
                        timings, "sub_wrt_scores",
                        lambda: _read_writing_scores(student_ids, cutoff_iso, hide_test=hide_test, db=learner_read_pool.worker_db(db)),
                    ),
                ))
        if not_started_days is not None:
            comm_user_ids = [str(p["user_id"]) for p in people if p.get("user_id")]
            if comm_user_ids:
                leaf_jobs.append((
                    "course_access",
                    lambda: _bought_not_started(comm_user_ids, now, not_started_days, hide_test=hide_test, db=learner_read_pool.worker_db(db)),
                ))
        if leaf_jobs:
            outcomes = learner_read_pool.run_parallel_outcomes([fn for _, fn in leaf_jobs], max_in_flight=4)
            for (kind, _), (ok, val) in zip(leaf_jobs, outcomes):
                if kind == "speaking":
                    if ok:
                        speaking_scores = val
                    else:
                        logger.warning("learner_attention: speaking scores unavailable (%s)", type(val).__name__)
                        scores_failed.add("speaking")
                        failed.append("speaking")
                elif kind == "writing":
                    if ok:
                        writing_scores = val
                    else:
                        logger.warning("learner_attention: writing scores unavailable (%s)", type(val).__name__)
                        scores_failed.add("writing")
                        failed.append("writing")
                elif kind == "course_access":
                    if ok:
                        not_started = val
                    else:
                        logger.warning("learner_attention: course access unavailable (%s)", type(val).__name__)
                        failed.append("course_access")
    else:
        if drop_tenths is not None:
            cutoff_iso = (now - timedelta(days=_BAND_WINDOW_DAYS)).isoformat()
            user_ids = [str(p["user_id"]) for p in people if p.get("user_id")]
            student_ids = [str(p["student_id"]) for p in people if p.get("student_id")]
            if user_ids:
                try:
                    speaking_scores = _timed(
                        timings,
                        "sub_spk_scores",
                        lambda: _read_speaking_scores(user_ids, cutoff_iso, hide_test=hide_test),
                    )
                except Exception as exc:
                    logger.warning("learner_attention: speaking scores unavailable (%s)", type(exc).__name__)
                    scores_failed.add("speaking")
                    failed.append("speaking")
            if student_ids:
                try:
                    writing_scores = _timed(
                        timings,
                        "sub_wrt_scores",
                        lambda: _read_writing_scores(student_ids, cutoff_iso, hide_test=hide_test),
                    )
                except Exception as exc:
                    logger.warning("learner_attention: writing scores unavailable (%s)", type(exc).__name__)
                    scores_failed.add("writing")
                    failed.append("writing")

        if not_started_days is not None:
            user_ids = [str(p["user_id"]) for p in people if p.get("user_id")]
            if user_ids:
                try:
                    not_started = _bought_not_started(user_ids, now, not_started_days, hide_test=hide_test)
                except Exception as exc:
                    logger.warning("learner_attention: course access unavailable (%s)", type(exc).__name__)
                    failed.append("course_access")

    for p in people:
        found: dict[str, str] = {}
        sid = p.get("student_id")
        uid = p.get("user_id")
        mine = history.get(str(sid), AssignmentHistory()) if sid else AssignmentHistory()
        if mine.unconfirmed_active:
            undecided.add(p["key"])
            if "assignments" not in failed:
                failed.append("assignments")
        # Undecided only for this learner: the others' streaks are still read.
        if late_n is not None and sid and history_read and not mine.unconfirmed_active:
            streak = _late_streak(mine)
            if streak >= late_n:
                found["late_streak"] = f"trễ {streak} bài liên tiếp"
        if idle_days is not None and p.get("has_account"):
            seen = _parse(p.get("last_active_at")) or _parse(p.get("account_created_at"))
            if seen is not None:
                days = (now - seen).days
                if days >= idle_days:
                    found["inactive"] = f"không hoạt động {days} ngày"
        if uid and not_started.get(str(uid)):
            found["bought_not_started"] = "Mua khoá, chưa học: " + "; ".join(
                f"{title} · {held} ngày" for title, held in not_started[str(uid)])
        if drop_tenths is not None:
            drop_parts: list[str] = []
            if uid and "speaking" not in scores_failed:
                spk = _band_drop_pair(speaking_scores.get(str(uid), []), drop_tenths)
                if spk is not None:
                    drop_parts.append(f"Speaking {_fmt_band(spk[0])} → {_fmt_band(spk[1])}")
            if sid and "writing" not in scores_failed:
                wrt = _band_drop_pair(writing_scores.get(str(sid), []), drop_tenths)
                if wrt is not None:
                    drop_parts.append(f"Writing {_fmt_band(wrt[0])} → {_fmt_band(wrt[1])}")
            if drop_parts:
                found["band_drop"] = " · ".join(drop_parts)
            elif (uid and "speaking" in scores_failed) or (sid and "writing" in scores_failed):
                band_drop_undecided.add(p["key"])
        reasons[p["key"]] = [{"code": code, "text": found[code]} for code in ORDER if code in found]
    return AttentionResult(reasons, failed, history, undecided, band_drop_undecided, unread)


def status_line(reasons: list[dict[str, str]], failed: list[str]) -> dict[str, Any]:
    """``{level, reasons}`` for a summary: at most the two heaviest reasons.
    ``level`` is ``None`` when nothing was found but a source failed, so an
    unread learner is never shown as "Đang ổn"."""
    if reasons:
        return {"level": "attention", "reasons": reasons[:2]}
    return {"level": None if failed else "ok", "reasons": []}
