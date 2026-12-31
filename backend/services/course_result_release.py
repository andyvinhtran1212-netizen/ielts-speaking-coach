"""Course test result release gate and state machine (COURSETESTRELEASE-0082, G11-T22).

Canonical source of truth for:
  - `result_gate(...)`: decides whether a learner read must seal score,
    correctness, or answers for a `teacher_release` single-attempt course test.
  - `course_test_state(...)` / `course_test_block(...)`: computes the learner
    state and JSON contract of `plan.md` 5.5.6 without storing a state column.
  - `batch_result_gates(...)` / `batch_gated_session_ids(...)`: batched lookup
    for lists, progress, mistakes, resume, and account export.

Wave-1 boundaries (`plan.md` 5.5.3):
  - `absent`, `late_until`, `late_minutes`, and makeup/retake chains belong to
    deferred tasks T25/T26. Wave 1 never returns `absent`, sets
    `late_until=None`, `late_minutes=None`, `attempt_kind="initial"`, and
    `root_assignment_id=assignment.id`.

Fail-closed contract (`plan.md` 5.5.5):
  - Missing-column / missing-table schema errors (`42703`, `PGRST204`, `42P01`,
    `PGRST205` on the 473/522 objects) return `applies=False` with a warning log
    so pre-473 environments never seal legacy NULL or `mastery` assignments.
  - Every other read error fails closed as `awaiting_release` (`level_rank=0`,
    `answers_open=False`).
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterable

from database import supabase_admin

logger = logging.getLogger(__name__)

RELEASE_MODE_IMMEDIATE = "immediate"
RELEASE_MODE_TEACHER = "teacher_release"
RELEASE_MODES = frozenset({RELEASE_MODE_IMMEDIATE, RELEASE_MODE_TEACHER})

LEVEL_RANK: dict[str, int] = {
    "score": 1,
    "score_correctness": 2,
    "full": 3,
}
RANK_LEVEL: dict[int, str] = {v: k for k, v in LEVEL_RANK.items()}

_MIGRATION_473_COLUMNS = (
    "result_release_mode",
    "release_default_level",
    "release_scheduled_at",
    "release_schedule_level",
    "release_expected_at",
    "release_mode_locked_at",
    "opens_at",
    "late_until",
    "retake_of",
    "retake_kind",
)
_RELEASE_TABLE = "course_result_releases"
# Where `_assignment_item_for` keeps the assignment row it already read.
RELEASE_ASSIGNMENT_KEY = "_release_assignment"

_CHUNK = 100
_MISSING_SCHEMA_TTL_SEC = 30.0
# One remembered client (M6): no repeated 42703 on pre-473 hot paths. It holds
# the client itself, because an `id()` can be reused by a later object.
_missing_schema: tuple[Any, float] | None = None


def reset_missing_schema_cache() -> None:
    global _missing_schema
    _missing_schema = None


def _schema_marked_missing(client: Any) -> bool:
    known = _missing_schema
    return known is not None and known[0] is client and time.monotonic() < known[1]


def _mark_schema_missing(client: Any) -> None:
    global _missing_schema
    _missing_schema = (client, time.monotonic() + _MISSING_SCHEMA_TTL_SEC)


# Fields withheld on learner payloads while score is sealed (FR-063 / FR-093).
SEALED_ATTEMPT_DROP_KEYS = frozenset({
    "pct",
    "correct",
    "right",
    "total",
    "score",
    "passed",
    "passed_at",
    "next_action",
    "retry_reason",
    "section_ceiling",
    "sections",
    "accuracy",
    "total_correct",
    "total_wrong",
    "is_correct",
    "answer",
    "accept",
    "explain",
    "why_wrong",
})


@dataclass(frozen=True)
class ResultGate:
    applies: bool
    state: str
    level_rank: int
    answers_open: bool
    release: dict[str, Any] | None = None
    answers_release_at: str | None = None
    expected_release_at: str | None = None

    @property
    def sealed_score(self) -> bool:
        return self.applies and self.level_rank < 1

    @property
    def sealed_correctness(self) -> bool:
        return self.applies and self.level_rank < 2

    @property
    def sealed_answers(self) -> bool:
        return self.applies and (self.level_rank < 3 or not self.answers_open)


NO_GATE = ResultGate(applies=False, state="released", level_rank=3, answers_open=True)
FAIL_CLOSED_GATE = ResultGate(
    applies=True, state="awaiting_release", level_rank=0, answers_open=False,
)


def _now_utc(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def _parse_ts(value: Any) -> datetime | None:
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


def _chunks(values: list[str], size: int = _CHUNK) -> Iterable[list[str]]:
    for idx in range(0, len(values), size):
        yield values[idx:idx + size]


def _extract_error_code_and_text(exc: Exception) -> tuple[str, str]:
    code = str(getattr(exc, "code", "") or "")
    text = str(exc or "")
    if hasattr(exc, "args") and exc.args and isinstance(exc.args[0], dict):
        payload = exc.args[0]
        code = code or str(payload.get("code") or "")
        text = text or str(payload.get("message") or "")
    return code, text


def is_missing_schema_error(exc: Exception) -> bool:
    """True only when the migration 473 columns do not exist yet.

    The 522 table is read only for a `teacher_release` test, so a "missing
    table" answer there (a stale PostgREST schema cache, a half-applied pair)
    must keep that test sealed, never open it.
    """
    code, text = _extract_error_code_and_text(exc)
    low = text.lower()
    if code in {"42703", "PGRST204"}:
        if any(col in low for col in _MIGRATION_473_COLUMNS):
            return True
    return False


def is_teacher_release(assignment: dict[str, Any] | None) -> bool:
    if not assignment:
        return False
    mode = assignment.get("result_release_mode")
    if mode != RELEASE_MODE_TEACHER:
        return False
    cfg = assignment.get("content_config") or {}
    if isinstance(cfg, dict) and cfg.get("completion_mode") == "single_attempt":
        return True
    # Defensive: DB CHECK enforces single_attempt whenever mode is set.
    return assignment.get("skill") in (None, "course") and (
        not isinstance(cfg, dict) or cfg.get("completion_mode") in (None, "single_attempt")
    )


def _latest_release_row(releases: list[dict[str, Any]] | None) -> dict[str, Any] | None:
    if not releases:
        return None
    valid = [r for r in releases if isinstance(r, dict) and int(r.get("level_rank") or 0) in RANK_LEVEL]
    if not valid:
        return None
    return max(valid, key=lambda r: (int(r.get("level_rank") or 0), str(r.get("created_at") or "")))


def load_releases_for_items(
    item_ids: Iterable[str], *, db: Any = None,
) -> dict[str, list[dict[str, Any]]]:
    """Read `course_result_releases` rows for the given item ids in batches.

    Returns `{}` with a warning log only when the table does not exist yet.
    Raises on any other read error so callers fail closed.
    """
    client = db if db is not None else supabase_admin
    ids = sorted({str(i) for i in item_ids if i})
    out: dict[str, list[dict[str, Any]]] = {}
    if not ids:
        return out
    try:
        for chunk in _chunks(ids):
            rows = (
                client.table(_RELEASE_TABLE)
                .select("id, assignment_id, item_id, student_id, level, level_rank, source, note, released_by, created_at")
                .in_("item_id", chunk)
                .execute().data
            ) or []
            for row in rows:
                iid = str(row.get("item_id") or "")
                if iid:
                    out.setdefault(iid, []).append(row)
    except Exception as exc:  # noqa: BLE001
        if is_missing_schema_error(exc):
            logger.warning("[course-release] table %s missing (migration 522 pending): %s", _RELEASE_TABLE, exc)
            return {}
        raise
    return out


def _read_assignment(assignment_id: str, *, db: Any = None) -> dict[str, Any] | None:
    client = db if db is not None else supabase_admin
    rows = (
        client.table("class_assignments")
        .select(
            "id, cohort_id, skill, content_config, due_at, publish_at, created_at, "
            "result_release_mode, release_default_level, release_scheduled_at, "
            "release_schedule_level, release_expected_at, release_mode_locked_at, "
            "opens_at, late_until, retake_of, retake_kind"
        )
        .eq("id", assignment_id)
        .limit(1)
        .execute().data
    ) or []
    return rows[0] if rows else None


def _read_item(item_id: str, *, db: Any = None) -> dict[str, Any] | None:
    client = db if db is not None else supabase_admin
    rows = (
        client.table("class_assignment_items")
        .select("id, assignment_id, student_id, opened_at, submitted_at, passed_at, score, mastery, timed_limit_minutes, timed_expires_at")
        .eq("id", item_id)
        .limit(1)
        .execute().data
    ) or []
    return rows[0] if rows else None


def _answers_open_for_assignment(
    assignment: dict[str, Any], *, now: datetime,
) -> tuple[bool, str | None]:
    """0046 FR-011 wave-1 answer-release check (due_at passed or no due_at)."""
    due_raw = assignment.get("due_at")
    due = _parse_ts(due_raw)
    if due is None:
        return True, None
    if now >= due:
        return True, None
    return False, due_raw


def course_test_state(
    item: dict[str, Any] | None,
    assignment: dict[str, Any] | None,
    releases: list[dict[str, Any]] | None,
    *,
    now: datetime | None = None,
) -> str:
    """Compute state per `plan.md` 5.5.3 (wave-1: never returns `absent`)."""
    current = _now_utc(now)
    asg = assignment or {}
    it = item or {}

    start_raw = asg.get("opens_at") or asg.get("publish_at") or asg.get("created_at")
    start_at = _parse_ts(start_raw)
    if not it.get("opened_at") and not it.get("submitted_at") and start_at and current < start_at:
        return "not_open"

    if not it.get("submitted_at"):
        if it.get("opened_at"):
            return "in_progress"
        return "open"

    if is_teacher_release(asg):
        latest = _latest_release_row(releases)
        if latest is None:
            return "awaiting_release"
        return "released"

    return "released"


def _counts_from_item(item: dict[str, Any] | None) -> tuple[int | None, int | None]:
    if not item:
        return None, None
    mastery = item.get("mastery") or {}
    attempts = [a for a in (mastery.get("attempts") or []) if isinstance(a, dict)]
    if not attempts:
        return None, None
    latest = attempts[-1]
    answered = latest.get("answered_count")
    blank = latest.get("blank_count")
    return (
        int(answered) if isinstance(answered, (int, float)) else None,
        int(blank) if isinstance(blank, (int, float)) else None,
    )


def _result_from_item(item: dict[str, Any] | None) -> dict[str, int] | None:
    """Extract `{correct, total, pct}` from `mastery.attempts` (plan.md 5.5.6)."""
    if not item:
        return None
    mastery = item.get("mastery") or {}
    attempts = [a for a in (mastery.get("attempts") or []) if isinstance(a, dict)]
    if not attempts:
        return None
    latest = attempts[-1]
    correct = latest.get("correct")
    if correct is None:
        correct = latest.get("right")
    total = latest.get("total")
    if not isinstance(correct, (int, float)) or not isinstance(total, (int, float)):
        return None
    total_i = int(total)
    if total_i <= 0:
        return None
    correct_i = int(correct)
    return {
        "correct": correct_i,
        "total": total_i,
        "pct": round(correct_i * 100 / total_i),
    }


def course_test_block(
    item: dict[str, Any] | None,
    assignment: dict[str, Any] | None,
    releases: list[dict[str, Any]] | None,
    *,
    now: datetime | None = None,
    released_by_name: str | None = None,
) -> dict[str, Any]:
    """Build the exact `course_test` payload of `plan.md` 5.5.6."""
    current = _now_utc(now)
    asg = assignment or {}
    it = item or {}
    cfg = asg.get("content_config") or {}
    teacher_mode = is_teacher_release(asg)
    state = course_test_state(it, asg, releases, now=current)
    latest = _latest_release_row(releases) if teacher_mode else None
    answered_count, blank_count = _counts_from_item(it)
    answers_open, answers_release_at = (
        _answers_open_for_assignment(asg, now=current) if teacher_mode else (True, None)
    )

    level_rank = int(latest["level_rank"]) if latest else (0 if teacher_mode else 3)
    release_payload = None
    if latest:
        release_payload = {
            "level": latest.get("level") or RANK_LEVEL.get(level_rank),
            "released_at": latest.get("created_at"),
            "released_by_name": released_by_name,
            "note": latest.get("note"),
        }

    result_payload = _result_from_item(it) if state == "released" else None
    time_limit = cfg.get("time_limit_minutes") if isinstance(cfg, dict) else None
    if not isinstance(time_limit, int):
        time_limit = it.get("timed_limit_minutes") if isinstance(it.get("timed_limit_minutes"), int) else None

    expected_release_at = None
    if teacher_mode:
        expected_release_at = asg.get("release_scheduled_at") or asg.get("release_expected_at")

    return {
        "release_mode": RELEASE_MODE_TEACHER if teacher_mode else RELEASE_MODE_IMMEDIATE,
        "state": state,
        "attempt_kind": "initial",
        "root_assignment_id": asg.get("id"),
        "opens_at": asg.get("opens_at"),
        "due_at": asg.get("due_at"),
        "late_until": None,
        "time_limit_minutes": time_limit,
        "submitted_at": it.get("submitted_at"),
        "late_minutes": None,
        "answered_count": answered_count,
        "blank_count": blank_count,
        "expected_release_at": expected_release_at,
        "release": release_payload,
        "result": result_payload,
        "answers_release_at": (
            answers_release_at if teacher_mode and level_rank >= 3 and not answers_open else None
        ),
    }


def result_gate(
    item_id: str | None,
    *,
    user_id: str | None = None,
    now: datetime | None = None,
    item: dict[str, Any] | None = None,
    assignment: dict[str, Any] | None = None,
    releases: list[dict[str, Any]] | None = None,
    db: Any = None,
) -> ResultGate:
    """Single canonical gate decision for any learner read path (`plan.md` 5.5.5).

    Zero extra queries for non-`teacher_release` assignments when `assignment`
    already carries `result_release_mode` (or NULL/missing from a pre-473 schema).
    """
    del user_id  # Ownership is enforced by callers; kept for signature contract.
    current = _now_utc(now)
    client = db if db is not None else supabase_admin
    if not item_id and not item:
        return NO_GATE

    try:
        if _schema_marked_missing(client):
            return NO_GATE
        it = item
        if it is None and item_id:
            it = _read_item(str(item_id), db=db)
        elif it is not None and not it.get("assignment_id") and (it.get("id") or item_id):
            # C2: partial item dict missing assignment_id must re-read rather than default to NO_GATE.
            reloaded = _read_item(str(it.get("id") or item_id), db=db)
            if reloaded is not None:
                it = {**it, **reloaded}
        if not it:
            return NO_GATE
        asg = assignment
        carried = it.get(RELEASE_ASSIGNMENT_KEY)
        if (asg is None or "result_release_mode" not in asg) and isinstance(carried, dict):
            asg = {**(asg or {}), **carried}
        # Migration 473's CHECK allows a release mode only on single-attempt
        # work, so any other known shape needs no read (FR-074). It also keeps
        # a failed read from sealing ordinary mastery homework.
        for known in (asg, it):
            cfg = (known or {}).get("content_config")
            if isinstance(cfg, dict) and cfg.get("completion_mode") != "single_attempt":
                return NO_GATE
        if not it.get("assignment_id") and (assignment is None or not assignment.get("id")):
            logger.error("[course-release] gate item=%s missing assignment_id; failing closed", item_id)
            return FAIL_CLOSED_GATE
        if asg is None or "result_release_mode" not in asg:
            asg_id = (asg or {}).get("id") or it.get("assignment_id")
            if asg_id:
                loaded_asg = _read_assignment(str(asg_id), db=db)
                if loaded_asg is not None:
                    asg = {**(asg or {}), **loaded_asg}
        if not asg or not is_teacher_release(asg):
            return NO_GATE

        state = course_test_state(it, asg, releases or [], now=current)
        if not it.get("submitted_at"):
            # Unsubmitted teacher_release test: still never leak grading before release.
            return ResultGate(
                applies=True,
                state=state,
                level_rank=0,
                answers_open=False,
                expected_release_at=asg.get("release_scheduled_at") or asg.get("release_expected_at"),
            )

        item_releases = releases
        if item_releases is None:
            resolved_id = str(it.get("id") or item_id or "")
            item_releases = load_releases_for_items([resolved_id], db=db).get(resolved_id, [])

        latest = _latest_release_row(item_releases)
        level_rank = int(latest["level_rank"]) if latest else 0
        answers_open, answers_release_at = _answers_open_for_assignment(asg, now=current)
        return ResultGate(
            applies=True,
            state="released" if latest else "awaiting_release",
            level_rank=level_rank,
            answers_open=answers_open,
            release=(
                {
                    "level": latest.get("level") or RANK_LEVEL.get(level_rank),
                    "released_at": latest.get("created_at"),
                    "note": latest.get("note"),
                }
                if latest else None
            ),
            answers_release_at=(
                answers_release_at if level_rank >= 3 and not answers_open else None
            ),
            expected_release_at=asg.get("release_scheduled_at") or asg.get("release_expected_at"),
        )
    except Exception as exc:  # noqa: BLE001
        if is_missing_schema_error(exc):
            if not _schema_marked_missing(client):
                logger.warning("[course-release] migration 473/522 not applied yet; gate disabled: %s", exc)
            _mark_schema_missing(client)
            return NO_GATE
        logger.error("[course-release] gate read failed item=%s; failing closed: %s", item_id, exc, exc_info=True)
        return FAIL_CLOSED_GATE


def batch_result_gates(
    item_ids: Iterable[str],
    *,
    now: datetime | None = None,
    db: Any = None,
) -> dict[str, ResultGate]:
    """Batched `result_gate` lookup for analytics, export, and lists."""
    client = db if db is not None else supabase_admin
    if _schema_marked_missing(client):
        return {str(i): NO_GATE for i in item_ids if i}
    current = _now_utc(now)
    ids = sorted({str(i) for i in item_ids if i})
    if not ids:
        return {}
    try:
        items: dict[str, dict[str, Any]] = {}
        for chunk in _chunks(ids):
            rows = (
                client.table("class_assignment_items")
                .select("id, assignment_id, student_id, opened_at, submitted_at, passed_at, score, mastery")
                .in_("id", chunk)
                .execute().data
            ) or []
            for row in rows:
                items[str(row["id"])] = row
        asg_ids = sorted({str(r["assignment_id"]) for r in items.values() if r.get("assignment_id")})
        assignments: dict[str, dict[str, Any]] = {}
        for chunk in _chunks(asg_ids):
            rows = (
                client.table("class_assignments")
                .select(
                    "id, skill, content_config, due_at, publish_at, created_at, "
                    "result_release_mode, release_scheduled_at, release_expected_at, opens_at"
                )
                .in_("id", chunk)
                .execute().data
            ) or []
            for row in rows:
                assignments[str(row["id"])] = row
        teacher_item_ids = [
            iid for iid, it in items.items()
            if is_teacher_release(assignments.get(str(it.get("assignment_id") or "")))
        ]
        if not teacher_item_ids:
            return {iid: NO_GATE for iid in ids}
        releases_map = load_releases_for_items(teacher_item_ids, db=client)
    except Exception as exc:  # noqa: BLE001
        if is_missing_schema_error(exc):
            if not _schema_marked_missing(client):
                logger.warning("[course-release] batch gate skipped (migration 473/522 pending): %s", exc)
            _mark_schema_missing(client)
            return {iid: NO_GATE for iid in ids}
        logger.error("[course-release] batch gate read failed; failing closed: %s", exc, exc_info=True)
        return {iid: FAIL_CLOSED_GATE for iid in ids}

    out: dict[str, ResultGate] = {}
    for iid in ids:
        it = items.get(iid)
        if not it:
            out[iid] = NO_GATE
            continue
        asg = assignments.get(str(it.get("assignment_id") or ""))
        if not is_teacher_release(asg):
            out[iid] = NO_GATE
            continue
        out[iid] = result_gate(
            iid, item=it, assignment=asg, releases=releases_map.get(iid, []),
            now=current, db=client,
        )
    return out


def learner_bank_gates(
    user_id: str, bank_ids: Iterable[str], *, db: Any = None,
) -> dict[str, list[ResultGate]]:
    """Release gates of every teacher_release test this learner was given on these banks.

    For reads that are keyed by bank (word stats, per-bank progress) and so cannot
    name an item. Found from the gives themselves, not from the learner's sessions
    (a capped session list can miss one) and not from ``_assignment_item_for``
    (whose ``None`` also means "could not read", "left the class" or "closed").

    Raises when a read fails: the caller must refuse, never show the numbers.
    """
    client = db if db is not None else supabase_admin
    ids = sorted({str(b) for b in bank_ids if b})
    if not ids or _schema_marked_missing(client):
        return {}
    from services.supabase_paging import fetch_all
    try:
        bank_of: dict[str, str] = {}
        for chunk in _chunks(ids):
            for row in fetch_all(lambda c=chunk: (
                client.table("class_assignments")
                .select("id, content_id")
                .eq("result_release_mode", RELEASE_MODE_TEACHER)
                .in_("content_id", c)
                .order("id")
            ), label="course_release.bank_gives"):
                bank_of[str(row["id"])] = str(row.get("content_id"))
    except Exception as exc:  # noqa: BLE001
        if is_missing_schema_error(exc):
            logger.warning("[course-release] migration 473 not applied yet; bank gate disabled: %s", exc)
            _mark_schema_missing(client)
            return {}
        raise
    if not bank_of:
        return {}
    student_ids = [
        str(r["id"]) for r in (
            client.table("students").select("id").eq("user_id", user_id).execute().data
        ) or []
    ]
    if not student_ids:
        return {}
    bank_of_item: dict[str, str] = {}
    for chunk in _chunks(sorted(bank_of)):
        for row in fetch_all(lambda c=chunk: (
            client.table("class_assignment_items")
            .select("id, assignment_id")
            .in_("assignment_id", c)
            .in_("student_id", student_ids)
            .order("id")
        ), label="course_release.bank_items"):
            bank_of_item[str(row["id"])] = bank_of[str(row["assignment_id"])]
    out: dict[str, list[ResultGate]] = {}
    for item_id, gate in batch_result_gates(bank_of_item, db=client).items():
        out.setdefault(bank_of_item[item_id], []).append(gate)
    return out


def strip_attempt_for_gate(attempt: dict[str, Any]) -> dict[str, Any]:
    """Remove score/pass/action fields from a single attempt dict (FR-084/FR-093)."""
    return {k: v for k, v in attempt.items() if k not in SEALED_ATTEMPT_DROP_KEYS}


def strip_mastery_for_gate(mastery_state: dict[str, Any], gate: ResultGate, *, submitted: bool) -> dict[str, Any]:
    """Apply FR-084 / FR-091 / FR-093 uniformly so pass and fail match byte-for-byte."""
    if not gate.sealed_score:
        return mastery_state
    out = dict(mastery_state)
    out["passed_at"] = None
    out["next_action"] = None
    out["retry_reason"] = None
    out["passed"] = None
    out["near_threshold"] = None
    out["answers_sealed"] = True
    if submitted:
        out["course_action"] = "review"
        out["review_only"] = True
        out["expiry_pending"] = False
    if isinstance(out.get("attempts"), list):
        out["attempts"] = [
            strip_attempt_for_gate(a) if isinstance(a, dict) else a
            for a in out["attempts"]
        ]
    return out


def awaiting_release_verdict_payload(
    *,
    submitted_at: str | None,
    answered_count: int | None,
    blank_count: int | None,
) -> dict[str, Any]:
    """Exact FR-082 verdict payload while `teacher_release` awaits release."""
    return {
        "state": "awaiting_release",
        "submitted_at": submitted_at,
        "answered_count": answered_count,
        "blank_count": blank_count,
    }
