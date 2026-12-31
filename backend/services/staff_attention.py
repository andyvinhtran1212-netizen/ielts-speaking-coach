"""Việc cần làm / Việc của tôi (ADMINIA-0074 FR-090…093, FR-104; plan 5.4;
G09-T06). Read only.

:func:`build` returns the body of ``GET /admin/attention`` (``cohort_ids``
None) or ``GET /instructor/attention`` (a teacher's classes from
``services.staff_scope``). One function per queue row; each row fails on its
own:

* a source that cannot be read → ``count=None, error=True``;
* a package that has not shipped → ``count=None, unavailable=True``;
* never a stand-in 0.

Sources (all read at request time, nothing cached):

* ``exams_today`` (admin) — published ``mock_exams`` that start or open today in
  Vietnam time: ``starts_at`` for a live exam scheduled with the
  ``mock_exam_audiences`` flag on, ``open_from`` for the rest.
* ``writing_review`` — live Writing essays a person still has to look at:
  AI-graded (``graded``) or AI-failed (``failed``, also ``ai_failed``). Age is
  from when the current AI grade was written (``writing_feedback_current``;
  a failed essay: from when it was submitted), against
  ``writing_review_hours``. A teacher counts only work given to one of their
  current classes (``writing_assignments.cohort_id``) that they can also
  open (``instructor_access.assert_essay_owned`` rule), as quick search does.
* ``assignments_overdue`` — published class assignments past their deadline
  with at least one learner who has not handed in (``learner_attention``'s
  hand-in rule, so the ledger-repair evidence is honoured); archived classes
  are left out.
* ``regrade_new`` — ``essay_regrade_requests`` still ``pending``, against
  ``regrade_hours``; a teacher counts those on the same essays.
* ``feedback_open`` (admin) — ``user_feedback`` still ``new``, against
  ``feedback_unanswered_hours``; excludes only ``type = 'rating'`` rows that
  ``error_log_grouping.feedback_reason`` classifies as not low-star (> 2 stars
  or missing both ratings). Reports, flags, unknown/empty types still count.
* ``incident_groups_open`` (admin; item 397, D-430) — incident-inbox groups of
  the ``errors`` and ``grading`` sources whose status is open (``new`` or
  ``in_review``), by the inbox's own rule (``incident_inbox.effective_status``,
  so a closed group with a record past its watermark counts again). Feedback
  groups are left out: ``feedback_open`` is their row. Overdue: any group the
  inbox marks overdue (``incident_unclaimed_hours``). A failed source is still
  ``error``. ``truncated`` alone is no longer an error (the inbox reads open
  ``error_logs`` rows past the newest window); ``open_truncated`` returns the
  counted number with ``at_least=True``, unless the count is 0, which is
  ``error`` so the page never claims "no incidents".
* ``speaking_mock_pending`` (item 417) — mock-exam sittings waiting for a
  Speaking band, by ``speaking_mock_queue.pending_items`` (the one rule the
  grading queue uses), in the caller's classes, test accounts hidden when
  asked. Count, oldest submission and overdue (``speaking_mock_hours``) only:
  no names, no bands, no link.
* ``enrollments_reported`` (admin; item 624, D-740) — ``enrollment_orders``
  with ``status='transfer_reported'`` (ADMINIA-0074 FR-012; expired
  late-reported, ``needs_info``, ``awaiting_transfer``, ``confirmed`` and
  ``cancelled`` are excluded). Age is from ``transfer_reported_at`` against
  ``order_confirm_hours``; test accounts are NOT hidden so the count matches
  the ``/admin/enrollments`` tab. Missing table → ``unavailable``; any other
  failed read → ``error``, never 0.
* ``care_due_today`` (admin count; item 417) — open care notes (not done,
  not removed) due on or before today in Vietnam time
  (``learner_care_notes.open_due_by``); overdue when one was due before
  today. Care notes are admin only (Q16 b), so a teacher gets
  ``unavailable`` and the table is not read. A missing
  ``learner_care_notes`` table (mig 442 not applied) makes the row
  ``unavailable``; any other failed read makes it ``error``, never 0.
* Not shipped yet, so ``unavailable``: ``course_tests_awaiting_release``
  (GOI-11 E) and the G04 rows ``entitlements_expiring``,
  ``classes_unmetered``.

Blocks: ``classes_week`` (lessons in the next 7 Vietnam days),
``attention_learners`` (``learner_attention.compute``, the directory's rule,
at most 8, most reasons first then by name) and, for admins, ``ops_week``.

Rows and blocks run side by side on up to six threads (item 440); see
:func:`build`. Logs name the block, the exception type and the block's ms
only: no learner data.
"""

from __future__ import annotations

import logging
import statistics
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from time import perf_counter
from typing import Any, Callable, Optional

from database import supabase_admin
from services import admin_learner_directory as directory
from services import (
    error_log_grouping,
    incident_inbox,
    learner_attention,
    learner_care_notes,
    mock_exam_modes,
    runtime_flags,
    speaking_mock_queue,
    test_data_visibility,
)
from services.class_membership_service import active_memberships_for_cohorts

logger = logging.getLogger(__name__)

VN = timezone(timedelta(hours=7))
ATTENTION_LIMIT = 8
WEEK_DAYS = 7
_ID_CHUNK = 200
_REVIEW_STATUSES = ("graded", "failed")

# Rows and blocks only an admin gets (FR-104).
ADMIN_ONLY_QUEUES = ("exams_today", "enrollments_reported", "incident_groups_open",
                     "feedback_open", "classes_unmetered")
# Rows whose source ships with a later package.
UNAVAILABLE = ("course_tests_awaiting_release", "entitlements_expiring",
               "classes_unmetered")
# Rows a teacher gets as ``unavailable`` while an admin gets the count (the
# key stays in the teacher body). Care notes are admin only (Q16 b).
TEACHER_UNAVAILABLE = ("care_due_today",)
# Inbox sources counted by ``incident_groups_open``; feedback has its own row.
INCIDENT_SOURCES = ("errors", "grading")


def _parse(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _chunks(ids: list[str]):
    for offset in range(0, len(ids), _ID_CHUNK):
        yield ids[offset:offset + _ID_CHUNK]


def _queue(count: int, oldest: Optional[datetime], limit_hours: Optional[int], now: datetime,
           *, overdue: Optional[bool] = None, at_least: bool = False) -> dict[str, Any]:
    if overdue is None:
        overdue = bool(count and oldest is not None and limit_hours is not None
                       and now - oldest >= timedelta(hours=limit_hours))
    row = {"count": count, "oldest_at": oldest, "overdue": overdue, "error": False, "unavailable": False}
    if at_least:
        row["at_least"] = True
    return row


def _failed_queue(**extra: Any) -> dict[str, Any]:
    return {"count": None, "oldest_at": None, "overdue": False, "error": True, "unavailable": False, **extra}


def _unavailable_queue(**extra: Any) -> dict[str, Any]:
    return {"count": None, "oldest_at": None, "overdue": False, "error": False, "unavailable": True, **extra}


class TimingLog:
    """Thread-safe per-request names-and-numbers collector (no IDs or emails)."""

    def __init__(self, origin_ts: Optional[float] = None) -> None:
        self.origin_ts = perf_counter() if origin_ts is None else origin_ts
        self._lock = threading.Lock()
        self._values: dict[str, float] = {
            "memo_wait": 0.0,
            "n_people": 0.0,
            "n_att_cw_items": 0.0,
            "n_att_cw_unledgered": 0.0,
            "n_att_cw_assignments": 0.0,
            "n_due_cw_items": 0.0,
            "n_due_cw_unledgered": 0.0,
            "n_due_cw_assignments": 0.0,
        }

    def add(self, name: str, value: float) -> None:
        with self._lock:
            self._values[name] = self._values.get(name, 0.0) + max(float(value), 0.0)

    def set(self, name: str, value: float) -> None:
        with self._lock:
            self._values[name] = max(float(value), 0.0)

    def snapshot(self) -> dict[str, float]:
        with self._lock:
            return dict(self._values)


class _Ctx:
    """One request. Shared reads are memoised so two rows never disagree.

    Blocks run on several threads (item 440), so the memo is locked per key:
    the first caller reads, any other caller of the same key waits for that
    read and gets the same outcome. A read that raises is kept too: every
    block that needs it fails with the same error, so which panels go blank
    never depends on which thread asked first. Memoised reads nest only
    one way (``attention`` → ``people``; ``past_due_work`` → ``past_due`` and
    ``past_due_writing``), never in a loop, so key locks cannot deadlock.

    ``failed`` is the list of the block that is running on this thread, so
    blocks never append to one list from several threads; :func:`build`
    joins them in a fixed order."""

    def __init__(self, *, now: datetime, thresholds: Optional[dict[str, Optional[int]]],
                 cohort_ids: Optional[frozenset[str]], viewer_id: Optional[str], hide_test: bool,
                 timings: Optional[TimingLog] = None):
        self.now = now
        self.thresholds = thresholds
        self.cohort_ids = cohort_ids
        self.viewer_id = viewer_id
        self.hide_test = hide_test
        self.timings = timings
        self._failed: list[str] = []
        self._local = threading.local()
        self._memo: dict[str, tuple[Any, Exception | None]] = {}
        self._memo_guard = threading.Lock()
        self._memo_locks: dict[str, threading.Lock] = {}

    @property
    def failed(self) -> list[str]:
        mine = getattr(self._local, "failed", None)
        return self._failed if mine is None else mine

    @property
    def is_admin(self) -> bool:
        return self.cohort_ids is None

    def limit(self, key: str) -> Optional[int]:
        return (self.thresholds or {}).get(key)

    def memo(self, key: str, fn: Callable[[], Any]) -> Any:
        with self._memo_guard:
            if key in self._memo:
                value, error = self._memo[key]
                if error is not None:
                    raise error
                return value
            lock = self._memo_locks.setdefault(key, threading.Lock())
        wait_start = perf_counter()
        lock.acquire()
        try:
            if self.timings is not None:
                self.timings.add("memo_wait", (perf_counter() - wait_start) * 1000.0)
            with self._memo_guard:
                if key in self._memo:
                    value, error = self._memo[key]
                    if error is not None:
                        raise error
                    return value
            try:
                outcome: tuple[Any, Exception | None] = (fn(), None)
            except Exception as exc:  # noqa: BLE001 - kept, then raised to every caller
                outcome = (None, exc)
            with self._memo_guard:
                self._memo[key] = outcome
            value, error = outcome
        finally:
            lock.release()
        if error is not None:
            raise error
        return value


# ── Essays a person still has to look at ─────────────────────────────────

def _owned_essay_ids(ctx: _Ctx, essays: list[dict]) -> set[str]:
    """The essays of ``essays`` that are work of one of the teacher's current
    classes (a ``writing_assignments`` row with ``cohort_id`` in
    ``ctx.cohort_ids``, FR-104) AND that the teacher can open
    (``instructor_access.assert_essay_owned``: that class assignment was given
    by them, or the essay's learner has ``students.instructor_id`` = them).
    Same rule as quick search (``admin_search._teacher_essays``). A teacher
    with no class gets nothing, whatever they gave earlier. Every read is
    paged and chunked."""
    me = ctx.viewer_id
    if not me or not ctx.cohort_ids:
        return set()
    classes = sorted(ctx.cohort_ids)
    ids = sorted({str(e["id"]) for e in essays if e.get("id")})
    in_class: set[str] = set()
    given_by_me: set[str] = set()
    for chunk in _chunks(ids):
        rows = directory._paged(lambda c=chunk: supabase_admin.table("writing_assignments")
                                .select("id, essay_id, assigned_by").in_("essay_id", c)
                                .in_("cohort_id", classes).order("id"))
        for r in rows:
            if r.get("essay_id"):
                in_class.add(str(r["essay_id"]))
                if str(r.get("assigned_by")) == me:
                    given_by_me.add(str(r["essay_id"]))
    students = sorted({str(e["student_id"]) for e in essays if e.get("student_id")
                       and str(e["id"]) in in_class and str(e["id"]) not in given_by_me})
    mine: set[str] = set()
    for chunk in _chunks(students):
        rows = directory._paged(lambda c=chunk: supabase_admin.table("students")
                                .select("id").eq("instructor_id", me).in_("id", c).order("id"))
        mine |= {str(r["id"]) for r in rows if r.get("id")}
    return given_by_me | {str(e["id"]) for e in essays
                          if str(e.get("id")) in in_class and str(e.get("student_id")) in mine}


def _scope_essays(ctx: _Ctx, rows: list[dict], key: str = "id") -> list[dict]:
    if ctx.is_admin or ctx.viewer_id is None:
        return rows
    owned = _owned_essay_ids(ctx, [{"id": r.get(key), "student_id": r.get("student_id")} for r in rows])
    return [r for r in rows if str(r.get(key)) in owned]


def _without_void_sittings(rows: list[dict]) -> list[dict]:
    """Drop essays of a voided mock sitting: the void keeps the essay row for
    audit, at its old status, and nobody will review it."""
    sittings = sorted({str(r["sitting_id"]) for r in rows if r.get("sitting_id")})
    void: set[str] = set()
    for chunk in _chunks(sittings):
        void |= {str(r["id"]) for r in directory._paged(
            lambda c=chunk: supabase_admin.table("mock_exam_sittings")
            .select("id").in_("id", c).eq("status", "void").order("id"))}
    return [r for r in rows if str(r.get("sitting_id") or "") not in void]


def review_essays(ctx: _Ctx) -> list[dict]:
    """``[{id, student_id, status, created_at}]`` awaiting a person, in scope."""
    def read() -> list[dict]:
        try:
            rows = directory._paged(lambda: supabase_admin.table("writing_essays")
                                    .select("id, student_id, status, created_at, sitting_id, is_self_practice")
                                    .in_("status", list(_REVIEW_STATUSES)).is_("deleted_at", "null")
                                    .neq("is_self_practice", True).order("id"))
        except Exception as exc:
            from services.writing_self_practice import is_missing_column_error
            if not is_missing_column_error(exc, "is_self_practice"):
                raise
            rows = directory._paged(lambda: supabase_admin.table("writing_essays")
                                    .select("id, student_id, status, created_at, sitting_id")
                                    .in_("status", list(_REVIEW_STATUSES)).is_("deleted_at", "null").order("id"))
        rows = [r for r in rows if not r.get("is_self_practice")]
        return _scope_essays(ctx, _without_void_sittings(rows))
    return ctx.memo("review_essays", read)


def q_writing_review(ctx: _Ctx) -> dict[str, Any]:
    essays = review_essays(ctx)
    graded = sorted(str(e["id"]) for e in essays if e.get("status") == "graded")
    graded_at: dict[str, datetime] = {}
    for chunk in _chunks(graded):
        for row in directory._paged(lambda c=chunk: supabase_admin.table("writing_feedback_current")
                                    .select("essay_id, created_at").in_("essay_id", c).order("essay_id")):
            at = _parse(row.get("created_at"))
            key = str(row.get("essay_id") or "")
            if at is not None and key and (key not in graded_at or at > graded_at[key]):
                graded_at[key] = at
    anchors = [graded_at.get(str(e["id"])) or _parse(e.get("created_at")) for e in essays]
    anchors = [a for a in anchors if a is not None]
    out = _queue(len(essays), min(anchors) if anchors else None, ctx.limit("writing_review_hours"), ctx.now)
    # The queue page keeps mock essays in their own tab.
    out["mock"] = sum(1 for e in essays if e.get("sitting_id"))
    out["ai_failed"] = sum(1 for e in essays if e.get("status") == "failed")
    return out


def q_regrade_new(ctx: _Ctx) -> dict[str, Any]:
    rows = directory._paged(lambda: supabase_admin.table("essay_regrade_requests")
                            .select("id, essay_id, created_at").eq("status", "pending").order("id"))
    if not ctx.is_admin and ctx.viewer_id is not None and rows:
        essay_ids = sorted({str(r["essay_id"]) for r in rows if r.get("essay_id")})
        essays: list[dict] = []
        for chunk in _chunks(essay_ids):
            essays += directory._paged(lambda c=chunk: supabase_admin.table("writing_essays")
                                       .select("id, student_id").in_("id", c).order("id"))
        owned = _owned_essay_ids(ctx, essays)
        rows = [r for r in rows if str(r.get("essay_id")) in owned]
    times = [t for t in (_parse(r.get("created_at")) for r in rows) if t is not None]
    return _queue(len(rows), min(times) if times else None, ctx.limit("regrade_hours"), ctx.now)


def _counts_as_open_feedback(row: dict[str, Any]) -> bool:
    """Exclude only ``type == "rating"`` rows without a low-star reason."""
    if row.get("type") == "rating" and error_log_grouping.feedback_reason(row) is None:
        return False
    return True


def q_feedback_open(ctx: _Ctx) -> dict[str, Any]:
    rows = directory._paged(lambda: supabase_admin.table("user_feedback")
                            .select("id, created_at, type, rating_de, rating_audio")
                            .eq("status", "new").order("id"))
    counted = [r for r in rows if _counts_as_open_feedback(r)]
    times = [t for t in (_parse(r.get("created_at")) for r in counted) if t is not None]
    return _queue(len(counted), min(times) if times else None, ctx.limit("feedback_unanswered_hours"), ctx.now)


def q_enrollments_reported(ctx: _Ctx) -> dict[str, Any]:
    """Count enrollment orders in ``transfer_reported`` (item 624, D-740)."""
    try:
        rows = directory._paged(lambda: supabase_admin.table("enrollment_orders")
                                .select("id, transfer_reported_at")
                                .eq("status", "transfer_reported").order("id"))
    except Exception as exc:
        if not _is_missing_table(exc):
            raise
        logger.warning("staff_attention: enrollments_reported table missing (%s)", type(exc).__name__)
        return _unavailable_queue()
    times = [t for t in (_parse(r.get("transfer_reported_at")) for r in rows) if t is not None]
    return _queue(len(rows), min(times) if times else None, ctx.limit("order_confirm_hours"), ctx.now)


def q_incident_groups_open(ctx: _Ctx) -> dict[str, Any]:
    snap = incident_inbox.snapshot(INCIDENT_SOURCES)
    if snap.sources_failed:
        logger.warning("staff_attention: incident_groups_open incomplete (failed=%s)", snap.sources_failed)
        ctx.failed.append("incident_groups_open")
        return _failed_queue()
    at_least = bool(snap.open_truncated)
    stored = incident_inbox.stored_states(list(snap.groups)) if snap.groups else {}
    count, oldest, overdue = 0, None, False
    for key, group in snap.groups.items():
        state = stored.get(key)
        status, reopened = incident_inbox.effective_status(group, state)
        if status not in incident_inbox.OPEN_STATUSES:
            continue
        count += 1
        start = incident_inbox.opened_at(group, state, reopened)
        if start is not None and (oldest is None or start < oldest):
            oldest = start
        if incident_inbox.is_overdue(group, state, status, reopened, ctx.thresholds, ctx.now):
            overdue = True
    if at_least and count == 0:
        logger.warning("staff_attention: incident_groups_open open_truncated with 0 open groups (%s)",
                       snap.open_truncated)
        ctx.failed.append("incident_groups_open")
        return _failed_queue()
    return _queue(count, oldest, None, ctx.now, overdue=overdue, at_least=at_least)


def vn_today(now: datetime) -> date:
    return now.astimezone(VN).date()


def _hidden_user_ids(ctx: _Ctx) -> frozenset[str]:
    if not ctx.hide_test:
        return frozenset()
    return ctx.memo("hidden_user_ids", lambda: frozenset(test_data_visibility.test_user_ids()))


def q_speaking_mock_pending(ctx: _Ctx) -> dict[str, Any]:
    items = speaking_mock_queue.pending_items(cohort_ids=ctx.cohort_ids, hide_user_ids=_hidden_user_ids(ctx),
                                              overdue_hours=ctx.limit("speaking_mock_hours"), now=ctx.now)
    times = [t for t in (_parse(i.get("submitted_at")) for i in items) if t is not None]
    return _queue(len(items), min(times) if times else None, None, ctx.now,
                  overdue=any(i.get("overdue") for i in items))


def _is_missing_table(exc: BaseException) -> bool:
    code = str(getattr(exc, "code", "") or "")
    text = str(exc)
    return code in {"42P01", "PGRST205"} or "42P01" in text or "PGRST205" in text


def q_care_due_today(ctx: _Ctx) -> dict[str, Any]:
    today = vn_today(ctx.now)
    hidden_students = (ctx.memo("hidden_student_ids", lambda: frozenset(test_data_visibility.hidden_student_ids()))
                       if ctx.hide_test else frozenset())
    try:
        rows = learner_care_notes.open_due_by(today, hide_user_ids=_hidden_user_ids(ctx),
                                              hide_student_ids=hidden_students)
    except Exception as exc:
        if not _is_missing_table(exc):
            raise
        # mig 442 not applied here: the package has not shipped, so no number.
        logger.warning("staff_attention: care_due_today table missing (%s)", type(exc).__name__)
        return _unavailable_queue()
    days = sorted({str(r["due_on"])[:10] for r in rows})
    oldest = datetime.combine(date.fromisoformat(days[0]), datetime.min.time(), tzinfo=VN) if days else None
    return _queue(len(rows), oldest, None, ctx.now, overdue=bool(days) and days[0] < today.isoformat())


def _exam_opens_at(exam: dict) -> Optional[datetime]:
    """A live exam starts at ``starts_at``; a self-paced one, and a live one
    from before migration 445, opens at ``open_from``. A mode change can leave
    the other column filled."""
    if exam.get("starts_at") and not mock_exam_modes.is_self_paced(exam.get("exam_mode")):
        return _parse(exam["starts_at"])
    return _parse(exam.get("open_from"))


def q_exams_today(ctx: _Ctx) -> dict[str, Any]:
    start = datetime.combine(vn_today(ctx.now), datetime.min.time(), tzinfo=VN)
    end = start + timedelta(days=1)
    # Strict: ``starts_at`` exists only after migration 445, which this flag
    # stands for, and an unreadable flag must fail the row, not hide an exam.
    scheduled = runtime_flags.is_enabled_strict("mock_exam_audiences", default=False)
    columns = "id, open_from, starts_at, exam_mode" if scheduled else "id, open_from"

    def due_today(column: str) -> list[dict]:
        return directory._paged(lambda: supabase_admin.table("mock_exams")
                                .select(columns).eq("status", "published")
                                .gte(column, start.isoformat()).lt(column, end.isoformat()).order("id"))

    exams = {r["id"]: r for r in due_today("open_from")}
    if scheduled:
        exams.update((r["id"], r) for r in due_today("starts_at"))
    times = [t for t in map(_exam_opens_at, exams.values()) if t is not None and start <= t < end]
    return _queue(len(times), min(times) if times else None, None, ctx.now, overdue=False)


# ── Class assignments ─────────────────────────────────────────────────────

def _past_due_assignments(ctx: _Ctx) -> list[dict]:
    def read() -> list[dict]:
        if ctx.cohort_ids is not None and not ctx.cohort_ids:
            return []

        def build():
            q = (supabase_admin.table("class_assignments").select("id, cohort_id, due_at, status")
                 .eq("status", "published").lt("due_at", ctx.now.isoformat()))
            if ctx.cohort_ids is not None:
                q = q.in_("cohort_id", sorted(ctx.cohort_ids))
            return q.order("id")
        return directory._paged(build)
    return ctx.memo("past_due", read)


def _writing_group_key(row: dict) -> str:
    group_id = row.get("assignment_group_id")
    prompt_id = row.get("prompt_id")
    if group_id and prompt_id:
        return f"writing:{group_id}:{prompt_id}"
    return f"writing:{row['id']}"


def _past_due_writing_assignments(ctx: _Ctx) -> list[dict]:
    def read() -> list[dict]:
        if ctx.cohort_ids is not None and not ctx.cohort_ids:
            return []

        def build():
            q = supabase_admin.table("writing_assignments").select(
                "id, student_id, cohort_id, prompt_id, assignment_group_id, deadline")
            if ctx.cohort_ids is not None:
                q = q.in_("cohort_id", sorted(ctx.cohort_ids))
            return q.order("id")

        rows = directory._paged(build)
        return [
            r for r in rows
            if (due := _parse(r.get("deadline"))) is not None and due < ctx.now
        ]
    return ctx.memo("past_due_writing", read)


def _past_due_work(ctx: _Ctx) -> dict[str, list[dict]]:
    """``learner_attention.class_work`` rows of the past-due assignments,
    grouped by assignment id."""
    def read() -> dict[str, list[dict]]:
        class_past_due = _past_due_assignments(ctx)
        writing_past_due = _past_due_writing_assignments(ctx)
        assignments = (
            {str(a["id"]) for a in class_past_due if a.get("id")}
            | {_writing_group_key(w) for w in writing_past_due if w.get("id")}
        )
        if not assignments:
            return {}
        students: set[str] = {
            str(w["student_id"]) for w in writing_past_due if w.get("student_id")
        }
        class_ids = sorted({str(a["id"]) for a in class_past_due if a.get("id")})
        for chunk in _chunks(class_ids):
            for item in directory._paged(lambda c=chunk: supabase_admin.table("class_assignment_items")
                                         .select("id, assignment_id, student_id").in_("assignment_id", c).order("id")):
                if item.get("student_id"):
                    students.add(str(item["student_id"]))
        work = learner_attention.class_work(
            sorted(students), ctx.now, ctx.cohort_ids,
            timings=ctx.timings, metric_prefix="due_cw",
        ) if students else {}
        # Mục 920 · D-1192: bỏ mục chưa nộp của học viên chưa có tài khoản.
        pending_sids = sorted({
            sid
            for sid, rows in work.items()
            for row in rows
            if not row["handed_in"]
            and row["assignment_id"] in assignments
            and row.get("due_at") is not None
            and row["due_at"] < ctx.now
        })
        unactivated: set[str] = set()
        for chunk in _chunks(pending_sids):
            for st in directory._paged(lambda c=chunk: supabase_admin.table("students")
                                       .select("id, user_id").in_("id", c).order("id")):
                if st.get("id") and not st.get("user_id"):
                    unactivated.add(str(st["id"]))
        out: dict[str, list[dict]] = {}
        for sid, rows in work.items():
            for row in rows:
                due = row.get("due_at")
                if row["assignment_id"] in assignments and due is not None and due < ctx.now:
                    if not row["handed_in"] and sid in unactivated:
                        continue
                    out.setdefault(row["assignment_id"], []).append(row)
        return out
    return ctx.memo("past_due_work", read)


def q_assignments_overdue(ctx: _Ctx) -> dict[str, Any]:
    work = _past_due_work(ctx)
    dues: list[datetime] = []
    for rows in work.values():
        # An undecided lesson item is neither counted as missing nor as handed in.
        # Mục 1321 · D-1749: skip unsubmitted rows from learners who left after due
        # (filter here, NOT in _past_due_work, so on_time_rate keeps full history).
        missing_dues = [
            r["due_at"] for r in rows
            if not r["handed_in"] and not r["unconfirmed"] and not r.get("left")
            and r["due_at"] is not None
            and r["due_at"] < ctx.now
        ]
        if missing_dues:
            dues.append(min(missing_dues))
    return _queue(len(dues), min(dues) if dues else None, None, ctx.now, overdue=bool(dues))


# ── Blocks ────────────────────────────────────────────────────────────────

def _lesson(row: dict) -> dict[str, Any]:
    return {"lesson_id": str(row["id"]), "lesson_no": row.get("lesson_no"),
            "date": row.get("lesson_date"), "starts_at": row.get("starts_at")}


def classes_week(ctx: _Ctx) -> list[dict[str, Any]]:
    if ctx.cohort_ids is not None and not ctx.cohort_ids:
        return []
    ids = sorted(ctx.cohort_ids) if ctx.cohort_ids is not None else None

    def cohorts_build(c=None):
        q = supabase_admin.table("cohorts").select("id, name, is_active, archived_at")
        if c is not None:
            q = q.in_("id", c)
        return q.order("id")

    cohort_rows = ([r for chunk in _chunks(ids) for r in directory._paged(lambda c=chunk: cohorts_build(c))]
                   if ids is not None else directory._paged(cohorts_build))
    live = {str(r["id"]): r for r in cohort_rows
            if r.get("id") and not (r.get("is_active") is False and r.get("archived_at"))}
    if not live:
        return []
    today = vn_today(ctx.now)
    lessons: list[dict] = []
    for chunk in _chunks(sorted(live)):
        lessons += directory._paged(lambda c=chunk: supabase_admin.table("class_lessons")
                                    .select("id, cohort_id, lesson_no, lesson_date, starts_at")
                                    .in_("cohort_id", c).gte("lesson_date", today.isoformat())
                                    .lt("lesson_date", (today + timedelta(days=WEEK_DAYS)).isoformat())
                                    .order("id"))
    by_cohort: dict[str, list[dict]] = {}
    for row in lessons:
        if row.get("id") and row.get("lesson_date") and str(row.get("cohort_id")) in live:
            by_cohort.setdefault(str(row["cohort_id"]), []).append(row)
    if not by_cohort:
        return []

    published: list[dict] = []
    for chunk in _chunks(sorted(by_cohort)):
        published += directory._paged(lambda c=chunk: supabase_admin.table("class_assignments")
                                      .select("id, cohort_id, lesson_id, created_at")
                                      .in_("cohort_id", c).eq("status", "published").order("id"))
    lessons_given = {str(a["lesson_id"]) for a in published if a.get("lesson_id")}
    latest: dict[str, dict] = {}
    for a in published:
        cid = str(a.get("cohort_id"))
        if cid not in latest or (str(a.get("created_at") or ""), str(a["id"])) > (
                str(latest[cid].get("created_at") or ""), str(latest[cid]["id"])):
            latest[cid] = a

    # Essays still to review that were given to the class (writing_assignments.cohort_id).
    pending: dict[str, set[str]] = {}
    essay_ids = sorted(str(e["id"]) for e in review_essays(ctx))
    for chunk in _chunks(essay_ids):
        for row in directory._paged(lambda c=chunk: supabase_admin.table("writing_assignments")
                                    .select("id, essay_id, cohort_id").in_("essay_id", c).order("id")):
            if row.get("cohort_id") and row.get("essay_id"):
                pending.setdefault(str(row["cohort_id"]), set()).add(str(row["essay_id"]))

    out: list[dict[str, Any]] = []
    for cid, rows in by_cohort.items():
        rows.sort(key=lambda r: (str(r["lesson_date"]), str(r.get("starts_at") or ""), r.get("lesson_no") or 0, str(r["id"])))
        first = rows[0]
        following = rows[1] if len(rows) > 1 and str(first["lesson_date"]) == today.isoformat() else None
        out.append({
            "cohort_id": cid, "name": live[cid].get("name"),
            "next_lesson": _lesson(first),
            "following_lesson": _lesson(following) if following else None,
            "has_assignment": str(first["id"]) in lessons_given,
            "pending_review": len(pending.get(cid, set())),
            "last_assignment_id": str(latest[cid]["id"]) if cid in latest else None,
        })
    out.sort(key=lambda c: (str(c["next_lesson"]["date"]), str(c["next_lesson"]["starts_at"] or ""),
                            directory.fold(c["name"]), c["cohort_id"]))
    return out


def _people(ctx: _Ctx) -> list[directory.Person]:
    def read() -> list[directory.Person]:
        start = perf_counter()
        try:
            raw_people = directory.load_people(hide_test=ctx.hide_test)
        finally:
            if ctx.timings is not None:
                ctx.timings.add("sub_people", (perf_counter() - start) * 1000.0)
        people = [p for p in raw_people if not (p.student and p.student.get("archived_at"))]
        if ctx.cohort_ids is None:
            if ctx.timings is not None:
                ctx.timings.set("n_people", len(people))
            return people
        members = {str(m["student_id"]) for m in
                   (active_memberships_for_cohorts(supabase_admin, sorted(ctx.cohort_ids)) if ctx.cohort_ids else [])
                   if m.get("student_id")}
        scoped = [p for p in people if p.student_id in members]
        if ctx.timings is not None:
            ctx.timings.set("n_people", len(scoped))
        return scoped
    return ctx.memo("people", read)


def _attention(ctx: _Ctx) -> learner_attention.AttentionResult:
    def read() -> learner_attention.AttentionResult:
        people = _people(ctx)
        sids = [p.student_id for p in people if p.student_id]
        history: Any
        try:
            history = (
                learner_attention.assignment_history(
                    sids, ctx.now, ctx.cohort_ids,
                    timings=ctx.timings, metric_prefix="att_cw",
                )
                if sids else {}
            )
        except Exception as exc:
            logger.warning("staff_attention: block=assignment_history failed (%s)", type(exc).__name__)
            history = None
        return learner_attention.compute([p.attention_input() for p in people], ctx.thresholds,
                                         now=ctx.now, history=history, hide_test=ctx.hide_test,
                                         include_band_drop=(ctx.cohort_ids is None),
                                         timings=ctx.timings)
    return ctx.memo("attention", read)


def attention_learners(ctx: _Ctx) -> Optional[list[dict[str, Any]]]:
    result = _attention(ctx)
    for source in result.sources_failed:
        name = f"attention_learners.{source}"
        if name not in ctx.failed:
            ctx.failed.append(name)
    if result.unread:
        return None
    people = [p for p in _people(ctx) if result.reasons.get(p.ref)]
    people.sort(key=lambda p: (-len(result.reasons[p.ref]), directory.sort_key(p)))
    top = people[:ATTENTION_LIMIT]
    if top:
        start = perf_counter()
        try:
            cohorts = directory.cohorts_of(top)
        finally:
            if ctx.timings is not None:
                ctx.timings.add("sub_cohorts_of", (perf_counter() - start) * 1000.0)
    else:
        cohorts = {}
    out = []
    for p in top:
        mine = [c for c in cohorts.get(p.student_id or "", [])
                if ctx.cohort_ids is None or c["id"] in ctx.cohort_ids]
        out.append({"ref": p.ref, "name": p.name, "cohort": mine[0] if mine else None,
                    "reasons": result.reasons[p.ref]})
    return out


def on_time_rate(ctx: _Ctx) -> Optional[dict[str, Any]]:
    """Share of class items due in the last 7 days handed in by their deadline."""
    since = ctx.now - timedelta(days=WEEK_DAYS)
    by_cohort: dict[str, list[int]] = {}
    for rows in _past_due_work(ctx).values():
        for r in rows:
            due = r["due_at"]
            if due is None or due < since or due >= ctx.now or r["unconfirmed"] or not r["cohort_id"]:
                continue
            # A ledger row in state submitted/graded with no submitted_at has
            # no hand-in time to compare; learner_attention counts it as
            # handed in, so it is counted on time here too (never as late).
            on_time = r["handed_in"] and (r["submitted_at"] is None or r["submitted_at"] <= due)
            tally = by_cohort.setdefault(r["cohort_id"], [0, 0])
            tally[0] += int(on_time)
            tally[1] += 1
    total = sum(t[1] for t in by_cohort.values())
    if not total:
        return None
    lowest = min(by_cohort, key=lambda c: (by_cohort[c][0] / by_cohort[c][1], c))
    return {"value": round(sum(t[0] for t in by_cohort.values()) / total, 4), "lowest_cohort_id": lowest or None}


def inactive_learners(ctx: _Ctx) -> Optional[int]:
    result = _attention(ctx)
    if result.unread or ctx.limit("inactive_days") is None:
        return None
    return sum(1 for reasons in result.reasons.values() if any(r["code"] == "inactive" for r in reasons))


def review_wait_median_hours(ctx: _Ctx) -> Optional[float]:
    """Median hours from the first AI grade to the review, over essays
    reviewed in the last 7 days. A review is done either on the admin path
    (``writing_essays.admin_reviewed_at``) or on the teacher path
    (``instructor_reviews.delivered_at``, which leaves ``admin_reviewed_at``
    empty); an essay done on both counts once, at its earliest completion."""
    since = (ctx.now - timedelta(days=WEEK_DAYS)).isoformat()
    done: dict[str, datetime] = {}

    def keep(essay_id: Any, at: Optional[datetime]) -> None:
        key = str(essay_id or "")
        if key and at is not None and (key not in done or at < done[key]):
            done[key] = at

    try:
        reviewed_rows = directory._paged(lambda: supabase_admin.table("writing_essays")
                                         .select("id, admin_reviewed_at, is_self_practice").gte("admin_reviewed_at", since)
                                         .is_("deleted_at", "null").neq("is_self_practice", True).order("id"))
    except Exception as exc:
        from services.writing_self_practice import is_missing_column_error
        if not is_missing_column_error(exc, "is_self_practice"):
            raise
        reviewed_rows = directory._paged(lambda: supabase_admin.table("writing_essays")
                                         .select("id, admin_reviewed_at").gte("admin_reviewed_at", since)
                                         .is_("deleted_at", "null").order("id"))
    for e in reviewed_rows:
        if not e.get("is_self_practice"):
            keep(e.get("id"), _parse(e.get("admin_reviewed_at")))
    teacher: dict[str, datetime] = {}
    for r in directory._paged(lambda: supabase_admin.table("instructor_reviews")
                              .select("id, essay_id, delivered_at").eq("status", "delivered")
                              .gte("delivered_at", since).order("id")):
        at, key = _parse(r.get("delivered_at")), str(r.get("essay_id") or "")
        if key and at is not None and (key not in teacher or at < teacher[key]):
            teacher[key] = at
    live: set[str] = set()
    for chunk in _chunks(sorted(teacher)):
        live |= {str(e["id"]) for e in directory._paged(
            lambda c=chunk: supabase_admin.table("writing_essays").select("id")
            .in_("id", c).is_("deleted_at", "null").order("id")) if e.get("id")}
    for key in live:
        keep(key, teacher[key])

    first: dict[str, datetime] = {}
    for chunk in _chunks(sorted(done)):
        # GV-1a version-management read: the first AI grade is the essay's
        # earliest version row, so every version is read, not the current view.
        for row in directory._paged(lambda c=chunk: supabase_admin.table("writing_feedback")
                                    .select("id, essay_id, created_at").in_("essay_id", c).order("id")):
            at, key = _parse(row.get("created_at")), str(row.get("essay_id") or "")
            if at is not None and key and (key not in first or at < first[key]):
                first[key] = at
    waits = [(done[k] - first[k]).total_seconds() / 3600 for k in done if k in first and done[k] >= first[k]]
    return round(statistics.median(waits), 1) if waits else None


# ── Assembly ──────────────────────────────────────────────────────────────

_QUEUES: dict[str, Callable[[_Ctx], dict[str, Any]]] = {
    "exams_today": q_exams_today,
    "writing_review": q_writing_review,
    "assignments_overdue": q_assignments_overdue,
    "regrade_new": q_regrade_new,
    "enrollments_reported": q_enrollments_reported,
    "feedback_open": q_feedback_open,
    "incident_groups_open": q_incident_groups_open,
    "speaking_mock_pending": q_speaking_mock_pending,
    "care_due_today": q_care_due_today,
}
QUEUE_ORDER = ("exams_today", "writing_review", "speaking_mock_pending", "course_tests_awaiting_release",
               "assignments_overdue", "regrade_new", "enrollments_reported", "care_due_today",
               "incident_groups_open", "feedback_open", "entitlements_expiring", "classes_unmetered")


# Item 440: blocks run on at most this many threads inside the one worker
# thread the route already uses (``asyncio.to_thread``).
MAX_WORKERS = 6


def _attempt(ctx: _Ctx, name: str, fn: Callable[[], Any], on_error: Any) -> Any:
    metric_name = name.replace(".", "_")
    start = perf_counter()
    if ctx.timings is not None:
        ctx.timings.set(f"s_{metric_name}", (start - ctx.timings.origin_ts) * 1000.0)
    try:
        return fn()
    except Exception as exc:
        logger.warning("staff_attention: block=%s failed (%s)", name, type(exc).__name__)
        ctx.failed.append(name)
        return on_error
    finally:
        if ctx.timings is not None:
            ctx.timings.set(f"b_{metric_name}", (perf_counter() - start) * 1000.0)


def _run_block(ctx: _Ctx, name: str, fn: Callable[[], Any], on_error: Any) -> tuple[Any, list[str], int]:
    """One block on the current thread: its value, the source names it
    failed (its own list, never shared) and how long it took in ms."""
    ctx._local.failed = []
    started = perf_counter()
    try:
        value = _attempt(ctx, name, fn, on_error)
        return value, ctx._local.failed, round((perf_counter() - started) * 1000)
    finally:
        ctx._local.failed = None


def build(*, cohort_ids: Optional[frozenset[str]], viewer_id: Optional[str], hide_test: bool,
          thresholds: Optional[dict[str, Optional[int]]], now: Optional[datetime] = None,
          timings: TimingLog | dict[str, int] | None = None,
          block_ms: dict[str, int] | None = None,
          max_workers: int = MAX_WORKERS) -> dict[str, Any]:
    """``cohort_ids`` None: the admin body. Otherwise the teacher body for
    those classes, and ``viewer_id`` is the teacher (for the essays they can
    open). ``thresholds`` None: they could not be read, so nothing is marked
    overdue by age and ``thresholds`` is named in ``sources_failed``.

    Item 440: every row and block is independent, so they run side by side
    on up to ``max_workers`` threads; shared reads stay single through the
    locked memo. ``sources_failed`` keeps one fixed order (thresholds, the
    rows in ``QUEUE_ORDER``, ``classes_week``, ``attention_learners``, then
    ``ops_week``) whatever finishes first, so ``max_workers=1`` gives the
    same body.

    Item 468 PR A: ``timings``, when a :class:`TimingLog`, collects per-block
    start/duration metrics, memo lock wait, sub-stages, and row counts (names
    and numbers only). A plain ``dict`` passed as ``timings`` (or ``block_ms``)
    receives each block's rounded integer ms."""
    build_start = perf_counter()
    timing_log = timings if isinstance(timings, TimingLog) else None
    ms_out = block_ms if block_ms is not None else (timings if isinstance(timings, dict) else None)
    ctx = _Ctx(now=now or datetime.now(timezone.utc), thresholds=thresholds, cohort_ids=cohort_ids,
               viewer_id=viewer_id, hide_test=hide_test, timings=timing_log)
    failed: list[str] = ["thresholds"] if thresholds is None else []
    admin = cohort_ids is None

    queues: dict[str, Any] = {}
    blocks: list[tuple[str, Callable[[], Any], Any]] = []
    for key in QUEUE_ORDER:
        if not admin and key in ADMIN_ONLY_QUEUES:
            continue
        extra = {"ai_failed": None} if key == "writing_review" else {}
        if key in UNAVAILABLE or (not admin and key in TEACHER_UNAVAILABLE):
            queues[key] = _unavailable_queue(**extra)
        else:
            queues[key] = None   # filled in below, keeping QUEUE_ORDER
            blocks.append((key, lambda k=key: _QUEUES[k](ctx), _failed_queue(**extra)))
    blocks.append(("classes_week", lambda: classes_week(ctx), None))
    blocks.append(("attention_learners", lambda: attention_learners(ctx), None))
    if admin:
        blocks.append(("ops_week.on_time_rate", lambda: on_time_rate(ctx), None))
        blocks.append(("ops_week.inactive_learners", lambda: inactive_learners(ctx), None))
        blocks.append(("ops_week.review_wait_median_hours", lambda: review_wait_median_hours(ctx), None))

    workers = max(1, min(max_workers, len(blocks)))
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="staff-attention") as pool:
        futures = [(name, pool.submit(_run_block, ctx, name, fn, on_error)) for name, fn, on_error in blocks]
        results: dict[str, Any] = {}
        for name, future in futures:
            value, block_failed, ms = future.result()
            results[name] = value
            failed.extend(block_failed)
            if ms_out is not None:
                ms_out[name] = ms

    for key, row in queues.items():
        if row is None:
            queues[key] = results[key]
    out: dict[str, Any] = {
        "queues": queues,
        "classes_week": results["classes_week"],
        "attention_learners": results["attention_learners"],
    }
    if admin:
        out["ops_week"] = {
            "on_time_rate": results["ops_week.on_time_rate"],
            "inactive_learners": results["ops_week.inactive_learners"],
            "review_wait_median_hours": results["ops_week.review_wait_median_hours"],
        }
    out["sources_failed"] = list(dict.fromkeys(failed))
    out["generated_at"] = ctx.now
    if timing_log is not None:
        timing_log.set("build_ms", (perf_counter() - build_start) * 1000.0)
    return out
