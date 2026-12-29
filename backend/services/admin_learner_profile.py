"""The learner profile's Tổng quan tab (ADMINIA-0074 FR-024, FR-030, FR-031;
plan 5.4 ``GET /admin/learners/{ref}/overview``; G09-T04).

Each block is its own function. A block whose source cannot be read is
``None`` and its name goes to ``sources_failed``; the other blocks still
answer. Nothing here guesses: a value with no source yet (G04 courses and
credits, term milestones) is ``None``, not ``0`` or ``[]``.

* ``alerts``  — the reasons of ``learner_attention.compute`` (the one
  attention function, FR-029), plus the codes that were checked and did not
  fire (``checked_off``). ``course_expiring`` and ``low_credits`` need G04 and
  are neither open nor checked off.
* ``goal``    — the admin's goal (``students.target_band/target_date``) and the
  learner's own (``users.target_band/exam_date``) side by side (FR-030). A
  difference is ``conflict``, never an alert. ``estimated_band`` is the Overall
  of the learner's latest released mock exam that has all four skills.
* ``continuity`` — an 8 × 7 grid of Vietnam-time days (Monday first, the
  current week last, days after today ``None``), the current streak and the
  minutes of recorded study time this week and last week (FR-031).
* ``scores``  — grammar lesson accuracy, Writing, Speaking practice and mock
  Overall bands over time.

Synchronous; the router calls each block through ``asyncio.to_thread``.
"""

from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

from database import supabase_admin
from services import learner_attention, learner_read_pool, study_day
from services.admin_learner_directory import Person, goals_conflict

logger = logging.getLogger(__name__)

_UNREAD = object()

VN = study_day.VN_TZ
WEEKS = 8
_PAGE = 1000
_ID_CHUNK = 200
_SKILLS = ("listening", "reading", "writing", "speaking")
_FINISHED = (None, "completed", "time_cap")   # quiz_sessions.ended_by of a finished run

_ACTIONS = {
    "late_streak": "Xem bài được giao",
    "inactive": "Gửi nhắc",
    "bought_not_started": "Xem khoá và quyền",
    "band_drop": "Xem bài làm",
    "course_expiring": "Xem khoá và quyền",
    "low_credits": "Xem lượt chấm",
}


def _paged(build: Callable[[], Any]) -> list[dict]:
    rows: list[dict] = []
    start = 0
    while True:
        page = build().range(start, start + _PAGE - 1).execute().data or []
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


def _parse(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _num(value: Any) -> Optional[float]:
    try:
        return None if value is None else round(float(value), 1)
    except (TypeError, ValueError):
        return None


def _iso(value: Any) -> Optional[str]:
    parsed = _parse(value)
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if parsed else None


# ── 1 · Alerts ─────────────────────────────────────────────────────────────

def alerts(person: Person, thresholds: Optional[dict], *, now: datetime,
           failed_sources: Optional[list[str]] = None,
           hide_test: bool = False,
           history: Any = _UNREAD) -> dict[str, Any]:
    """Raises when the thresholds or the class work cannot be read: an
    unchecked learner is never shown as "Không có cảnh báo"."""
    if thresholds is None:
        raise RuntimeError("thresholds unavailable")
    result = learner_attention.compute(
        [person.attention_input()],
        thresholds,
        now=now,
        history=learner_attention._UNREAD if history is _UNREAD else history,
        hide_test=hide_test,
        include_commerce=True,
        parallel=True,
    )
    if result.unread:
        raise RuntimeError("attention sources unread: " + ",".join(result.unread))
    if failed_sources is not None:
        failed_sources.extend(result.sources_failed)
    reasons = result.reasons.get(person.ref, [])
    fired = {r["code"] for r in reasons}
    checked: list[str] = []
    # A lesson item a read cannot decide leaves only the late streak
    # undecided: it is neither open nor checked off, and the other reasons
    # still show.
    undecided = ["late_streak"] if person.ref in result.undecided else []
    if person.ref in result.band_drop_undecided:
        undecided.append("band_drop")
    if thresholds.get("late_streak_count") is not None and person.student_id and "late_streak" not in undecided:
        checked.append("late_streak")
    if thresholds.get("inactive_days") is not None and person.user is not None:
        checked.append("inactive")
    if thresholds.get("not_started_days") is not None and person.user is not None:
        # D-333: a failed course-access read is "chưa xác định", never "Không bật".
        if "course_access" in result.sources_failed:
            undecided.append("bought_not_started")
        else:
            checked.append("bought_not_started")
    if (thresholds.get("band_drop_tenths") is not None
            and (person.user is not None or person.student_id is not None)
            and "band_drop" not in undecided):
        checked.append("band_drop")
    return {
        "open": [{"code": r["code"], "text": r["text"], "action": _ACTIONS[r["code"]]} for r in reasons],
        "checked_off": [code for code in checked if code not in fired],
        "undecided": undecided,
    }


# ── 2 · Goal ───────────────────────────────────────────────────────────────

def _released_sittings(user_id: str) -> list[str]:
    return [str(s["id"]) for s in _paged(lambda: supabase_admin.table("mock_exam_sittings").select("id")
                                         .eq("user_id", user_id).eq("status", "released").order("id"))
            if s.get("id")]


def _released_mock_overall(user_id: str) -> Optional[float]:
    ids = _released_sittings(user_id)
    if not ids:
        return None
    reviews: list[dict] = []
    for offset in range(0, len(ids), _ID_CHUNK):
        chunk = ids[offset:offset + _ID_CHUNK]
        reviews.extend(_paged(lambda c=chunk: supabase_admin.table("mock_exam_reviews")
                              .select("id, sitting_id, status, final_bands, released_at")
                              .in_("sitting_id", c).eq("status", "released").order("id")))
    reviews.sort(key=lambda r: _parse(r.get("released_at")) or datetime.min.replace(tzinfo=timezone.utc),
                 reverse=True)
    for review in reviews:
        bands = review.get("final_bands") or {}
        if all(_num(bands.get(skill)) is not None for skill in _SKILLS) and _num(bands.get("overall")) is not None:
            return _num(bands["overall"])
    return None


def goal(person: Person) -> dict[str, Any]:
    student, user = person.student or {}, person.user or {}
    admin = {"target_band": _num(student.get("target_band")), "target_date": student.get("target_date") or None}
    learner = {"target_band": _num(user.get("target_band")), "exam_date": user.get("exam_date") or None}
    has_admin = any(v is not None for v in admin.values())
    has_learner = any(v is not None for v in learner.values())
    # A field set on one side only is not a conflict: only a field both sides
    # hold with different values is (the same rule as fn_learner_goal_resolve).
    conflict = bool(has_admin and has_learner and goals_conflict(
        admin["target_band"], admin["target_date"], learner["target_band"], learner["exam_date"]))
    estimated = _released_mock_overall(str(user["id"])) if person.user else None
    return {"admin": admin, "learner": learner, "conflict": conflict, "estimated_band": estimated}


class GoalNoConflict(Exception):
    """There is nothing to resolve: one source is empty or both agree."""


class GoalChanged(Exception):
    """A goal changed after the page showed it: the choice is not applied."""


class GoalNotLinked(Exception):
    """The profile is no longer that account's: the choice is not applied."""


def resolve_goal(person: Person, use: str, seen: dict[str, Any], actor_id: Optional[str]) -> None:
    """FR-030 "Dùng giá trị này": copy the ``use`` source's goal onto both
    ``students`` and ``users`` and log it, in one transaction
    (``fn_learner_goal_resolve``, mig 452). ``seen`` is both goals as the
    page showed them; the function compares them under the row locks, so a
    goal edited since (even one still in conflict) is never overwritten with
    values the admin did not see. Raises :class:`GoalChanged`,
    :class:`GoalNotLinked`, :class:`GoalNoConflict`, or the database error
    (452 not applied, a failed write)."""
    if person.student is None or person.user is None:
        raise GoalNoConflict()
    try:
        supabase_admin.rpc("fn_learner_goal_resolve", {
            "p_student_id": str(person.student["id"]), "p_user_id": str(person.user["id"]),
            "p_use": use, "p_seen": seen, "p_actor": actor_id,
        }).execute()
    except Exception as exc:
        if "goal_changed" in str(exc):
            raise GoalChanged() from exc
        if "learner_not_linked" in str(exc):
            raise GoalNotLinked() from exc
        if "no_conflict" in str(exc):
            raise GoalNoConflict() from exc
        raise


# ── 3 · Continuity ─────────────────────────────────────────────────────────

# (table, owner column, time column, seconds column or None). Writing essays
# are left out: an admin hands them in for the learner (self-practice sessions
# live in writing_self_practice_sessions below).
_ACTIVITY = (
    ("quiz_sessions", "user_id", "started_at", "duration_sec"),
    ("reading_test_attempts", "user_id", "submitted_at", "time_spent_seconds"),
    ("listening_test_attempts", "user_id", "submitted_at", "audio_duration_listened_seconds"),
    ("listening_attempts", "user_id", "created_at", None),
    ("article_views", "user_id", "last_viewed_at", None),
    ("user_vocabulary", "user_id", "created_at", None),
    ("vocabulary_exercise_attempts", "user_id", "attempted_at", None),
    ("flashcard_review_log", "user_id", "reviewed_at", None),
)


def _week_start(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _activity(person: Person, since: datetime, until: Optional[datetime]) -> list[tuple[datetime, float]]:
    """Every study instant of the learner in ``[since, until)`` with its
    recorded seconds (0 when the source has no duration).

    Independent tables are read concurrently (at most 4 in flight per request)
    through the shared bounded ``learner_read_pool``. ``responses`` waits for
    ``sessions`` inside the same slot so it overlaps later waves. Missing
    optional tables are ignored individually; if multiple tables fail, all
    in-flight reads finish and the earliest error in original order is raised."""
    lo = since.isoformat()
    hi = until.isoformat() if until else None
    db = supabase_admin

    def window(q, col):
        q = q.gte(col, lo)
        return q.lt(col, hi) if hi else q

    def parse_entry(ts: Any, secs: Any = None) -> Optional[tuple[datetime, float]]:
        when = _parse(ts)
        if when is None:
            return None
        try:
            seconds = max(float(secs), 0.0) if secs else 0.0
        except (TypeError, ValueError):
            seconds = 0.0
        return (when, seconds)

    def read_activity_table(table: str, owner: str, col: str, secs_col: Optional[str], owner_id: str) -> list[tuple[datetime, float]]:
        client = learner_read_pool.worker_db(db)
        cols = ", ".join(c for c in ("id", col, secs_col) if c)
        entries: list[tuple[datetime, float]] = []
        for row in _paged(lambda: window(client.table(table).select(cols).eq(owner, owner_id), col).order("id")):
            entry = parse_entry(row.get(col), row.get(secs_col) if secs_col else None)
            if entry is not None:
                entries.append(entry)
        return entries

    def read_study_source(table: str, col: str, owner_col: str, owner_id: str) -> list[tuple[datetime, float]]:
        client = learner_read_pool.worker_db(db)
        key_col = study_day.table_key_column(table)
        entries: list[tuple[datetime, float]] = []
        try:
            for row in _paged(
                lambda: window(
                    client.table(table).select(f"{key_col}, {col}").eq(owner_col, owner_id),
                    col,
                ).order(key_col)
            ):
                entry = parse_entry(row.get(col))
                if entry is not None:
                    entries.append(entry)
        except Exception as exc:
            if not study_day.is_missing_relation_error(exc):
                raise
        return entries

    def read_speaking_sessions_and_responses(uid: str) -> list[tuple[datetime, float]]:
        # Speaking sessions mark their day; their time is the length of the
        # recorded answers. `responses` waits strictly on `sessions`.
        client = learner_read_pool.worker_db(db)
        entries: list[tuple[datetime, float]] = []
        sessions = _paged(lambda: window(client.table("sessions").select("id, started_at")
                                         .eq("user_id", uid), "started_at").order("id"))
        for row in sessions:
            entry = parse_entry(row.get("started_at"))
            if entry is not None:
                entries.append(entry)
        session_ids = [str(r["id"]) for r in sessions]
        for offset in range(0, len(session_ids), _ID_CHUNK):
            chunk = session_ids[offset:offset + _ID_CHUNK]
            for row in _paged(lambda c=chunk: client.table("responses")
                              .select("id, recorded_at, duration_seconds").in_("session_id", c).order("id")):
                if row.get("duration_seconds"):
                    entry = parse_entry(row.get("recorded_at"), row["duration_seconds"])
                    if entry is not None:
                        entries.append(entry)
        return entries

    # (logical_order, fn) — schedule sessions+responses first (slot 0) so the
    # 2-step chain starts in wave 1 while preserving original error priority.
    ordered_tasks: list[tuple[int, Callable[[], list[tuple[datetime, float]]]]] = []
    order_seq = 0
    sessions_task: Optional[tuple[int, Callable[[], list[tuple[datetime, float]]]]] = None
    if person.user:
        uid = str(person.user["id"])
        for table, owner, col, secs_col in _ACTIVITY:
            ordered_tasks.append((
                order_seq,
                lambda t=table, o=owner, c=col, sc=secs_col, u=uid: read_activity_table(t, o, c, sc, u),
            ))
            order_seq += 1
        for table, col in study_day.OPTIONAL_STUDY_USER_SOURCES:
            ordered_tasks.append((
                order_seq,
                lambda t=table, c=col, u=uid: read_study_source(t, c, "user_id", u),
            ))
            order_seq += 1
        sessions_task = (order_seq, lambda u=uid: read_speaking_sessions_and_responses(u))
        order_seq += 1
    if person.student_id:
        sid = person.student_id
        for table, col in study_day.STUDENT_STUDY_SOURCES:
            ordered_tasks.append((
                order_seq,
                lambda t=table, c=col, s=sid: read_study_source(t, c, "student_id", s),
            ))
            order_seq += 1

    scheduled: list[tuple[int, Callable[[], list[tuple[datetime, float]]]]] = []
    if sessions_task is not None:
        scheduled.append(sessions_task)
    scheduled.extend(ordered_tasks)

    if not scheduled:
        return []
    outcomes = learner_read_pool.run_parallel_outcomes(
        [fn for _, fn in scheduled],
        max_in_flight=4,
    )
    by_order = sorted(
        ((order_idx, ok, val) for (order_idx, _), (ok, val) in zip(scheduled, outcomes)),
        key=lambda item: item[0],
    )
    for _order_idx, ok, val in by_order:
        if not ok:
            raise val
    out: list[tuple[datetime, float]] = []
    for _order_idx, _ok, val in by_order:
        out.extend(val)
    return out


# A streak longer than the grid is read further back, 8 weeks at a time, up
# to this many extra windows (about two years).
_STREAK_WINDOWS = 13


def continuity(person: Person, *, now: datetime) -> dict[str, Any]:
    today = now.astimezone(VN).date()
    first = _week_start(today) - timedelta(weeks=WEEKS - 1)

    def start_of(day: date) -> datetime:
        return datetime.combine(day, datetime.min.time(), VN).astimezone(timezone.utc)

    this_week, last_week = _week_start(today), _week_start(today) - timedelta(weeks=1)
    days: set[date] = set()
    seconds = {this_week: 0.0, last_week: 0.0}
    for when, secs in _activity(person, start_of(first), None):
        day = when.astimezone(VN).date()
        if first <= day <= today:
            days.add(day)
        week = _week_start(day)
        if week in seconds:
            seconds[week] += secs

    weeks = []
    for w in range(WEEKS):
        start = first + timedelta(weeks=w)
        weeks.append([None if (start + timedelta(days=d)) > today else (start + timedelta(days=d)) in days
                      for d in range(7)])
    # The streak counts back from today, or from yesterday when today has no
    # activity yet (shared rule with study_day.streak_cursor).
    cursor = study_day.streak_cursor(days, today=today)
    streak = 0
    while cursor in days:
        streak += 1
        cursor -= timedelta(days=1)
    # Reached the start of the grid: the streak may go on before it.
    window_end = first
    for _ in range(_STREAK_WINDOWS):
        if cursor >= window_end:
            break
        window_start = window_end - timedelta(weeks=WEEKS)
        older = {when.astimezone(VN).date()
                 for when, _secs in _activity(person, start_of(window_start), start_of(window_end))}
        while cursor in older:
            streak += 1
            cursor -= timedelta(days=1)
        window_end = window_start
    return {"weeks": weeks, "streak_days": streak,
            "minutes_this_week": int(seconds[this_week] // 60),
            "minutes_last_week": int(seconds[last_week] // 60)}


# ── 4 · Assigned work ──────────────────────────────────────────────────────

def assigned(person: Person, *, now: datetime, work: Any = _UNREAD) -> dict[str, Any]:
    """Class work over :func:`learner_attention.class_work` (the same rows and
    hand-in rule as the attention status). The three counts are over work
    whose deadline has passed; ``open`` is work not yet due and not handed
    in. Read only."""
    on_time = late = missing = undecided = 0
    open_rows: list[dict] = []
    overdue: list[dict] = []
    if person.student_id:
        if work is _UNREAD:
            rows = learner_attention.class_work([person.student_id], now).get(person.student_id, [])
        elif work is None:
            raise RuntimeError("class work unavailable")
        else:
            rows = work.get(person.student_id, [])
    else:
        rows = []
    for it in rows:
        due, submitted = it["due_at"], it["submitted_at"]
        row = {"assignment_id": it["assignment_id"], "title": it["title"], "due_at": _iso(due)}
        if it["unconfirmed"]:
            undecided += 1
            continue
        if due is not None and now > due:
            if not it["handed_in"]:
                # Mục 920 · D-1192: học viên chưa có tài khoản không cộng missing
                # và không liệt kê vào overdue.
                if person.user is not None:
                    missing += 1
                    overdue.append({**row, "days_overdue": (now - due).days, "last_reminded_at": None})
            elif submitted is not None and submitted > due:
                late += 1
            else:
                on_time += 1
        elif not it["handed_in"]:
            open_rows.append(row)
    overdue.sort(key=lambda r: r["days_overdue"], reverse=True)
    open_rows.sort(key=lambda r: r["due_at"] or "~")
    return {"on_time": on_time, "late": late, "missing": missing, "undecided": undecided,
            "open": open_rows, "overdue": overdue}


# ── 5 · Scores over time ───────────────────────────────────────────────────

def scores(person: Person) -> dict[str, Any]:
    grammar: list[dict] = []
    speaking: list[dict] = []
    mock: list[dict] = []
    writing: list[dict] = []
    if person.user:
        uid = str(person.user["id"])
        runs = _paged(lambda: supabase_admin.table("quiz_sessions")
                      .select("id, bank_id, ended_at, ended_by, accuracy, kind").eq("user_id", uid).order("id"))
        # A paused or abandoned run also has ended_at and a partial accuracy
        # (quiz_service): only a finished run is a score.
        runs = [r for r in runs if (r.get("kind") or "run") == "run" and r.get("ended_at")
                and r.get("ended_by") in _FINISHED and r.get("accuracy") is not None]
        bank_ids = list({str(r["bank_id"]) for r in runs if r.get("bank_id")})
        banks: dict[str, dict] = {}
        for offset in range(0, len(bank_ids), _ID_CHUNK):
            chunk = bank_ids[offset:offset + _ID_CHUNK]
            for b in (supabase_admin.table("quiz_banks").select("id, skill_area, lesson_no")
                      .in_("id", chunk).execute().data or []):
                banks[str(b["id"])] = b
        for r in runs:
            bank = banks.get(str(r.get("bank_id")))
            if bank and bank.get("skill_area") == "grammar":
                grammar.append({"at": _iso(r["ended_at"]), "pct": round(float(r["accuracy"]) * 100),
                                "lesson_no": bank.get("lesson_no")})
        from services.speaking_session_links import (
            attempt_complete_band,
            is_full_test_with_attempt,
        )

        spk_rows = _paged(
            lambda: supabase_admin.table("sessions")
            .select("id, started_at, overall_band, part, mode, status, sitting_id, full_test_attempt_id")
            .eq("user_id", uid).eq("status", "completed").not_.is_("overall_band", "null")
            .is_("sitting_id", "null").order("id")
        )
        ft_attempt_ids = sorted({
            str(s["full_test_attempt_id"])
            for s in spk_rows
            if is_full_test_with_attempt(s)
        })
        ft_siblings: dict[str, list[dict[str, Any]]] = {}
        for offset in range(0, len(ft_attempt_ids), _ID_CHUNK):
            chunk = ft_attempt_ids[offset:offset + _ID_CHUNK]
            for sib in _paged(
                lambda c=chunk: supabase_admin.table("sessions")
                .select("id, started_at, part, status, mode, overall_band, sitting_id, full_test_attempt_id")
                .eq("user_id", uid).in_("full_test_attempt_id", c).order("id")
            ):
                att = sib.get("full_test_attempt_id")
                if att:
                    ft_siblings.setdefault(str(att), []).append(sib)
        seen_ft: set[str] = set()
        for s in spk_rows:
            if is_full_test_with_attempt(s):
                att_id = str(s["full_test_attempt_id"])
                if att_id in seen_ft:
                    continue
                seen_ft.add(att_id)
                sibs = ft_siblings.get(att_id, ())
                excluded = {str(x["sitting_id"]) for x in sibs if x.get("sitting_id")}
                avg = attempt_complete_band(sibs, excluded)
                if avg is not None:
                    part1 = next((x for x in sibs if x.get("part") == 1), None)
                    at_ts = part1.get("started_at") if part1 else s.get("started_at")
                    speaking.append({"at": _iso(at_ts), "band": _num(avg)})
                continue
            band = _num(s.get("overall_band"))
            if band is not None:
                speaking.append({"at": _iso(s.get("started_at")), "band": band})
        sittings = _released_sittings(uid)
        for offset in range(0, len(sittings), _ID_CHUNK):
            chunk = sittings[offset:offset + _ID_CHUNK]
            for rv in _paged(lambda c=chunk: supabase_admin.table("mock_exam_reviews")
                             .select("id, sitting_id, final_bands, released_at")
                             .in_("sitting_id", c).eq("status", "released").order("id")):
                band = _num((rv.get("final_bands") or {}).get("overall"))
                if band is not None and rv.get("released_at"):
                    mock.append({"at": _iso(rv["released_at"]), "band": band})
    if person.student_id:
        from services.writing_self_practice import (
            apply_committed_essay_filter,
            filter_committed_essays,
            run_committed_essay_filtered,
        )

        rows = filter_committed_essays(
            run_committed_essay_filtered(
                lambda extra, flt: _paged(
                    lambda: apply_committed_essay_filter(
                        supabase_admin.table("writing_essays")
                        .select(
                            f"id, is_flagged, delivered_at{extra}, "
                            "writing_feedback:writing_feedback_current(overall_band_score)"
                        )
                        .eq("student_id", person.student_id).eq("status", "delivered")
                        .is_("deleted_at", "null").is_("sitting_id", "null"),
                        flt,
                    ).order("id")
                )
            )
        )
        for e in rows:
            if e.get("is_flagged") or not e.get("delivered_at"):
                continue
            fb = e.get("writing_feedback")
            fb = fb[0] if isinstance(fb, list) and fb else fb
            band = _num(fb.get("overall_band_score")) if isinstance(fb, dict) else None
            if band is not None:
                writing.append({"at": _iso(e["delivered_at"]), "band": band})
    for series in (grammar, writing, speaking, mock):
        series.sort(key=lambda p: p["at"] or "")
    # Mid-term and end-of-term markers have no source yet: None, not [].
    return {"grammar": grammar, "writing": writing, "speaking": speaking, "mock": mock, "milestones": None}


def side(due_notes: Optional[list[dict[str, Any]]] = None) -> dict[str, Any]:
    """Right column. ``due_notes`` is the care notes' booked work
    (:func:`services.learner_care_notes.due`; ``None`` when it could not be
    read). The profile page now reads courses and credits directly from G04
    (``GET /admin/users/{id}/access`` and ``GET /admin/users/{id}/credits``,
    mục 136 · D-474); these overview fields stay ``None`` (never 0) for
    backwards compatibility."""
    return {"due_notes": due_notes, "courses": None, "credits_left": None, "credits_carried": None}
