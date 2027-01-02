"""Daily exam-room completion & restart monitor (Mục 1267 · D-1662).

Read-only aggregation across Listening, Reading, Speaking, Writing (self-practice
and assignments), plus mock-linked attempts (`sitting_id IS NOT NULL`).

Design invariants:
- Buckets by Vietnam calendar day (Asia/Ho_Chi_Minh, UTC+7).
- Rates are computed ONLY over mature attempts (`now - started_at >= 24h`),
  including submitted ones; immature unsubmitted attempts are reported as `open`.
- Excludes staff (`admin`/`instructor`), test accounts (`@staging-e2e.averlearning.com`),
  and anonymous attempts (`user_id` missing or `anon_id` without account).
- Routes attempts with non-null `sitting_id` into the separate `mock` room.
- Reads 1,000 rows per page, status & timestamp columns only (no learner answers/essays).
- Each room fails independently (`unavailable`, never 500); missing self-practice
  table reports `not_open` ("chưa mở").
- 5-minute in-memory TTL cache keyed by `days`.
"""
from __future__ import annotations

import logging
import statistics
import threading
import time as monotonic_time
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Callable, Optional
from zoneinfo import ZoneInfo

from database import supabase_admin
from services.test_data_visibility import is_test_email

logger = logging.getLogger(__name__)

_PAGE_SIZE = 1000
_CHUNK_SIZE = 200
_CACHE_TTL_SECONDS = 300.0
_MATURITY_DELTA = timedelta(hours=24)
_RESTART_DELTA = timedelta(hours=24)
_LOW_VOLUME_THRESHOLD = 20
_STAFF_ROLES = frozenset({"admin", "instructor"})
# The two `_failed` states are work the learner did hand in; only the grading failed.
_SPEAKING_SUBMITTED = frozenset({"submitted", "completed", "analysis_failed", "grading_failed"})
_DISCLAIMER = (
    "Bảng so hai khoảng thời gian (7 ngày gần nhất cạnh 7 ngày trước), không so "
    "hai phòng vì dữ liệu không ghi lượt nào làm ở phòng nào; một lớp thử đã dùng "
    "phòng mới từ 27/12."
)

try:
    _VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
except Exception:  # pragma: no cover
    _VN_TZ = timezone(timedelta(hours=7))

_cache_lock = threading.Lock()
_cache: dict[int, tuple[float, dict[str, Any]]] = {}


def clear_cache() -> None:
    with _cache_lock:
        _cache.clear()


@dataclass
class _AttemptRecord:
    started_at: datetime
    submitted: bool
    ended_at: Optional[datetime] = None
    restarted: bool = False
    no_answer: Optional[bool] = None
    answered_incomplete: Optional[bool] = None


@dataclass
class _RoomData:
    key: str
    label: str
    group: str
    status: str = "ok"
    note: Optional[str] = None
    unsubmitted_label: str = "Chưa nộp sau 24 giờ"
    median_includes_grading: bool = False
    has_restarted: bool = False
    has_speaking_split: bool = False
    records: list[_AttemptRecord] = field(default_factory=list)


def _parse_ts(value: Any) -> Optional[datetime]:
    if not value:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _paged(build_query: Callable[[], Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    start = 0
    while True:
        batch = build_query().range(start, start + _PAGE_SIZE - 1).execute().data or []
        rows.extend(batch)
        if len(batch) < _PAGE_SIZE:
            break
        start += _PAGE_SIZE
    return rows


def _is_missing_table_error(exc: Exception) -> bool:
    code = str(getattr(exc, "code", "") or "").upper()
    if code in {"42P01", "PGRST205"}:
        return True
    msg = str(exc).lower()
    return (
        "relation" in msg and "does not exist" in msg
        or "could not find the table" in msg
        or "schema cache" in msg and "writing_self_practice_sessions" in msg
    )


def _excluded_user_ids() -> tuple[set[str], bool]:
    """Return `(excluded_ids, failed)` for staff & staging-e2e test accounts."""
    excluded: set[str] = set()
    failed = False
    try:
        staff_rows = _paged(
            lambda: supabase_admin.table("users")
            .select("id")
            .in_("role", list(_STAFF_ROLES))
            .order("id")
        )
        for row in staff_rows:
            if row.get("id"):
                excluded.add(str(row["id"]))
    except Exception:
        logger.exception("exam_rooms_daily: failed reading staff user ids")
        failed = True
    try:
        # Read only email + id via ilike filter so prod user scan stays minimal.
        test_rows = _paged(
            lambda: supabase_admin.table("users")
            .select("id, email")
            .ilike("email", "%@staging-e2e.averlearning.com")
            .order("id")
        )
        for row in test_rows:
            if row.get("id") and is_test_email(row.get("email")):
                excluded.add(str(row["id"]))
    except Exception:
        logger.exception("exam_rooms_daily: failed reading test user ids")
        failed = True
    return excluded, failed


def _fetch_test_types(table: str, test_ids: set[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    ids = sorted(t for t in test_ids if t)
    for i in range(0, len(ids), _CHUNK_SIZE):
        chunk = ids[i:i + _CHUNK_SIZE]
        rows = (
            supabase_admin.table(table)
            .select("id, test_type")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if row.get("id"):
                out[str(row["id"])] = str(row.get("test_type") or "full").strip().lower()
    return out


def _fetch_student_users(student_ids: set[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    ids = sorted(s for s in student_ids if s)
    for i in range(0, len(ids), _CHUNK_SIZE):
        chunk = ids[i:i + _CHUNK_SIZE]
        rows = (
            supabase_admin.table("students")
            .select("id, user_id")
            .in_("id", chunk)
            .execute()
            .data
            or []
        )
        for row in rows:
            if row.get("id") and row.get("user_id"):
                out[str(row["id"])] = str(row["user_id"])
    return out


def _fetch_sessions_with_responses(session_ids: set[str]) -> set[str]:
    has_response: set[str] = set()
    ids = sorted(s for s in session_ids if s)
    for i in range(0, len(ids), _CHUNK_SIZE):
        chunk = ids[i:i + _CHUNK_SIZE]
        rows = _paged(
            lambda c=chunk: supabase_admin.table("responses")
            .select("session_id")
            .in_("session_id", c)
            .order("session_id")
        )
        for row in rows:
            if row.get("session_id"):
                has_response.add(str(row["session_id"]))
    return has_response


def _mark_restarts(rows: list[tuple[str, str, _AttemptRecord, bool]]) -> None:
    """Flag abandoned attempts where the same `(user_id, test_id)` started another
    attempt within 24 hours."""
    by_pair: dict[tuple[str, str], list[tuple[_AttemptRecord, bool]]] = defaultdict(list)
    for uid, tid, rec, abandoned in rows:
        by_pair[(uid, tid)].append((rec, abandoned))
    for group in by_pair.values():
        if len(group) < 2:
            continue
        group.sort(key=lambda item: item[0].started_at)
        for idx, (rec, abandoned) in enumerate(group):
            if not abandoned or rec.submitted:
                continue
            for nxt_rec, _ in group[idx + 1:]:
                delta = nxt_rec.started_at - rec.started_at
                if delta > _RESTART_DELTA:
                    break
                if delta >= timedelta(0):
                    rec.restarted = True
                    break


def _load_lr_room(
    skill: str,
    attempt_table: str,
    test_table: str,
    select_cols: str,
    window_start_iso: str,
    excluded: set[str],
    mock_records: list[_AttemptRecord],
) -> tuple[_RoomData, _RoomData]:
    full_label = f"{skill.title()} · Đề đủ"
    part_label = f"{skill.title()} · Bài lẻ"
    full_room = _RoomData(key=f"{skill}_full", label=full_label, group=skill, has_restarted=True)
    part_room = _RoomData(key=f"{skill}_partial", label=part_label, group=skill, has_restarted=True)
    try:
        raw_rows = _paged(
            lambda: supabase_admin.table(attempt_table)
            .select(select_cols)
            .gte("started_at", window_start_iso)
            .order("started_at")
            .order("id")
        )
        test_types = _fetch_test_types(test_table, {str(r.get("test_id") or "") for r in raw_rows})
        pair_entries_full: list[tuple[str, str, _AttemptRecord, bool]] = []
        pair_entries_part: list[tuple[str, str, _AttemptRecord, bool]] = []
        for row in raw_rows:
            uid = row.get("user_id")
            if not uid:
                continue  # anonymous (including anon_id with no user_id)
            uid_s = str(uid)
            if uid_s in excluded:
                continue
            started_at = _parse_ts(row.get("started_at"))
            if not started_at:
                continue
            submitted_at = _parse_ts(row.get("submitted_at"))
            status = str(row.get("status") or "").lower()
            submitted = status == "submitted" or submitted_at is not None
            abandoned = status == "abandoned"
            rec = _AttemptRecord(started_at=started_at, submitted=submitted, ended_at=submitted_at)
            if row.get("sitting_id"):
                mock_records.append(rec)
                continue
            tid_s = str(row.get("test_id") or "")
            is_full = test_types.get(tid_s, "full") == "full"
            if is_full:
                full_room.records.append(rec)
                pair_entries_full.append((uid_s, tid_s, rec, abandoned))
            else:
                part_room.records.append(rec)
                pair_entries_part.append((uid_s, tid_s, rec, abandoned))
        _mark_restarts(pair_entries_full)
        _mark_restarts(pair_entries_part)
    except Exception:
        logger.exception("exam_rooms_daily: failed loading %s", skill)
        full_room.status = "unavailable"
        part_room.status = "unavailable"
        full_room.note = "Chưa đọc được dữ liệu phòng này."
        part_room.note = "Chưa đọc được dữ liệu phòng này."
    return full_room, part_room


def _load_speaking_rooms(
    window_start_iso: str,
    excluded: set[str],
    mock_records: list[_AttemptRecord],
) -> tuple[_RoomData, _RoomData]:
    full_room = _RoomData(
        key="speaking_full",
        label="Speaking · Full Test",
        group="speaking",
        median_includes_grading=True,
        has_speaking_split=True,
        note="Số phút gồm thời gian chấm.",
    )
    part_room = _RoomData(
        key="speaking_part",
        label="Speaking · Từng part",
        group="speaking",
        has_speaking_split=True,
    )
    try:
        raw_rows = _paged(
            lambda: supabase_admin.table("sessions")
            .select("id, user_id, mode, part, status, started_at, completed_at, full_test_attempt_id, sitting_id")
            .gte("started_at", window_start_iso)
            .order("started_at")
            .order("id")
        )
        full_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        single_rows: list[dict[str, Any]] = []
        mock_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        mock_singles: list[dict[str, Any]] = []

        for row in raw_rows:
            uid = row.get("user_id")
            if not uid:
                continue
            uid_s = str(uid)
            if uid_s in excluded:
                continue
            if not _parse_ts(row.get("started_at")):
                continue
            if row.get("sitting_id"):
                ft_id = row.get("full_test_attempt_id")
                if ft_id:
                    mock_groups[str(ft_id)].append(row)
                else:
                    mock_singles.append(row)
                continue
            mode = str(row.get("mode") or "").lower()
            ft_id = row.get("full_test_attempt_id")
            if mode == "test_full" and ft_id:
                full_groups[str(ft_id)].append(row)
            else:
                single_rows.append(row)

        def _group_to_record(items: list[dict[str, Any]]) -> tuple[_AttemptRecord, list[str]]:
            starts = [t for t in (_parse_ts(r.get("started_at")) for r in items) if t]
            ends = [t for t in (_parse_ts(r.get("completed_at")) for r in items) if t]
            statuses = [str(r.get("status") or "").lower() for r in items]
            submitted = bool(statuses) and all(s in _SPEAKING_SUBMITTED for s in statuses)
            sids = [str(r["id"]) for r in items if r.get("id")]
            return _AttemptRecord(
                started_at=min(starts),
                submitted=submitted,
                ended_at=max(ends) if (submitted and ends) else None,
            ), sids

        pending_full: list[tuple[_AttemptRecord, list[str]]] = []
        for items in full_groups.values():
            rec, sids = _group_to_record(items)
            full_room.records.append(rec)
            if not rec.submitted:
                pending_full.append((rec, sids))

        pending_part: list[tuple[_AttemptRecord, list[str]]] = []
        for row in single_rows:
            started_at = _parse_ts(row.get("started_at"))
            completed_at = _parse_ts(row.get("completed_at"))
            status = str(row.get("status") or "").lower()
            submitted = status in _SPEAKING_SUBMITTED
            rec = _AttemptRecord(
                started_at=started_at,
                submitted=submitted,
                ended_at=completed_at if submitted else None,
            )
            part_room.records.append(rec)
            if not submitted and row.get("id"):
                pending_part.append((rec, [str(row["id"])]))

        for items in mock_groups.values():
            rec, _ = _group_to_record(items)
            mock_records.append(rec)
        for row in mock_singles:
            started_at = _parse_ts(row.get("started_at"))
            completed_at = _parse_ts(row.get("completed_at"))
            status = str(row.get("status") or "").lower()
            submitted = status in _SPEAKING_SUBMITTED
            mock_records.append(_AttemptRecord(
                started_at=started_at,
                submitted=submitted,
                ended_at=completed_at if submitted else None,
            ))

        unsubmitted_sids = {
            sid
            for _, sids in (*pending_full, *pending_part)
            for sid in sids
        }
        responded = _fetch_sessions_with_responses(unsubmitted_sids) if unsubmitted_sids else set()
        for rec, sids in (*pending_full, *pending_part):
            has_any = any(sid in responded for sid in sids)
            rec.no_answer = not has_any
            rec.answered_incomplete = has_any
    except Exception:
        logger.exception("exam_rooms_daily: failed loading speaking")
        full_room.status = "unavailable"
        part_room.status = "unavailable"
        full_room.note = "Chưa đọc được dữ liệu phòng này."
        part_room.note = "Chưa đọc được dữ liệu phòng này."
    return full_room, part_room


def _load_writing_self_practice(window_start_iso: str, excluded: set[str]) -> _RoomData:
    room = _RoomData(
        key="writing_self_practice",
        label="Writing · Tự luyện",
        group="writing",
        unsubmitted_label="Chưa nộp sau 24 giờ",
    )
    try:
        rows = _paged(
            lambda: supabase_admin.table("writing_self_practice_sessions")
            .select("id, user_id, status, started_at, submitted_at")
            .gte("started_at", window_start_iso)
            .order("started_at")
            .order("id")
        )
        for row in rows:
            uid = row.get("user_id")
            if not uid or str(uid) in excluded:
                continue
            started_at = _parse_ts(row.get("started_at"))
            if not started_at:
                continue
            submitted_at = _parse_ts(row.get("submitted_at"))
            status = str(row.get("status") or "").lower()
            submitted = status in {"submitted", "graded", "delivered"} or submitted_at is not None
            room.records.append(_AttemptRecord(started_at=started_at, submitted=submitted, ended_at=submitted_at))
    except Exception as exc:
        if _is_missing_table_error(exc):
            room.status = "not_open"
            room.note = "Chưa mở trên môi trường này."
        else:
            logger.exception("exam_rooms_daily: failed loading writing_self_practice")
            room.status = "unavailable"
            room.note = "Chưa đọc được dữ liệu phòng này."
    return room


def _load_writing_assignments(window_start_iso: str, excluded: set[str]) -> _RoomData:
    room = _RoomData(
        key="writing_assignments",
        label="Writing · Bài giao",
        group="writing",
        unsubmitted_label="Chưa nộp sau 24 giờ",
    )
    try:
        rows = _paged(
            lambda: supabase_admin.table("writing_assignments")
            .select("id, student_id, status, started_at, submitted_at")
            .gte("started_at", window_start_iso)
            .order("started_at")
            .order("id")
        )
        student_users = _fetch_student_users({str(r.get("student_id") or "") for r in rows})
        for row in rows:
            sid = row.get("student_id")
            uid = student_users.get(str(sid)) if sid else None
            if not uid or uid in excluded:
                continue
            started_at = _parse_ts(row.get("started_at"))
            if not started_at:
                continue
            submitted_at = _parse_ts(row.get("submitted_at"))
            status = str(row.get("status") or "").lower()
            submitted = status in {"submitted", "graded", "delivered"} or submitted_at is not None
            room.records.append(_AttemptRecord(started_at=started_at, submitted=submitted, ended_at=submitted_at))
    except Exception:
        logger.exception("exam_rooms_daily: failed loading writing_assignments")
        room.status = "unavailable"
        room.note = "Chưa đọc được dữ liệu phòng này."
    return room


def _summarize(
    records: list[_AttemptRecord],
    now: datetime,
    *,
    has_restarted: bool,
    has_speaking_split: bool,
) -> dict[str, Any]:
    started = len(records)
    mature = 0
    submitted = 0
    submitted_mature = 0
    unsubmitted_after_24h = 0
    open_count = 0
    restarted = 0
    no_answer = 0
    answered_incomplete = 0
    durations: list[float] = []

    for rec in records:
        is_mature = (now - rec.started_at) >= _MATURITY_DELTA
        if is_mature:
            mature += 1
        if rec.submitted:
            submitted += 1
            if is_mature:
                submitted_mature += 1
            if rec.ended_at is not None:
                mins = (rec.ended_at - rec.started_at).total_seconds() / 60.0
                if mins >= 0:
                    durations.append(mins)
        elif rec.restarted:
            # Abandoned for a newer attempt: known at once, and no longer open.
            restarted += 1
        elif is_mature:
            unsubmitted_after_24h += 1
            if has_speaking_split:
                if rec.no_answer:
                    no_answer += 1
                elif rec.answered_incomplete:
                    answered_incomplete += 1
        else:
            open_count += 1

    rate = round(submitted_mature / mature, 4) if mature > 0 else None
    median = round(statistics.median(durations), 1) if durations else None
    return {
        "started": started,
        "mature": mature,
        "submitted": submitted,
        "submitted_mature": submitted_mature,
        "unsubmitted_after_24h": unsubmitted_after_24h,
        "open": open_count,
        "submit_rate": rate,
        "median_minutes": median,
        "low_volume": mature < _LOW_VOLUME_THRESHOLD,
        "restarted": restarted if has_restarted else None,
        "no_answer": no_answer if has_speaking_split else None,
        "answered_incomplete": answered_incomplete if has_speaking_split else None,
    }


def _build_room_out(room: _RoomData, day_keys: list[str], now: datetime) -> dict[str, Any]:
    if room.status != "ok":
        return {
            "key": room.key,
            "label": room.label,
            "group": room.group,
            "status": room.status,
            "note": room.note,
            "unsubmitted_label": room.unsubmitted_label,
            "median_includes_grading": room.median_includes_grading,
            "has_restarted": room.has_restarted,
            "has_speaking_split": room.has_speaking_split,
            "last_7": None,
            "prev_7": None,
            "days": [],
        }

    by_day: dict[str, list[_AttemptRecord]] = defaultdict(list)
    allowed_days = set(day_keys)
    for rec in room.records:
        d = rec.started_at.astimezone(_VN_TZ).date().isoformat()
        if d in allowed_days:
            by_day[d].append(rec)

    days_out = [
        {"date": d, **_summarize(by_day[d], now, has_restarted=room.has_restarted, has_speaking_split=room.has_speaking_split)}
        for d in day_keys
    ]
    last_7_keys = set(day_keys[-7:])
    prev_7_keys = set(day_keys[-14:-7])
    last_7_recs = [rec for d in last_7_keys for rec in by_day[d]]
    prev_7_recs = [rec for d in prev_7_keys for rec in by_day[d]]
    return {
        "key": room.key,
        "label": room.label,
        "group": room.group,
        "status": "ok",
        "note": room.note,
        "unsubmitted_label": room.unsubmitted_label,
        "median_includes_grading": room.median_includes_grading,
        "has_restarted": room.has_restarted,
        "has_speaking_split": room.has_speaking_split,
        "last_7": _summarize(last_7_recs, now, has_restarted=room.has_restarted, has_speaking_split=room.has_speaking_split),
        "prev_7": _summarize(prev_7_recs, now, has_restarted=room.has_restarted, has_speaking_split=room.has_speaking_split) if prev_7_keys else None,
        "days": days_out,
    }


def compute_exam_rooms_daily(
    *,
    days: int = 28,
    now: Optional[datetime] = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    clamped_days = max(1, min(90, int(days)))
    if use_cache:
        with _cache_lock:
            hit = _cache.get(clamped_days)
            if hit and (monotonic_time.monotonic() - hit[0]) < _CACHE_TTL_SECONDS:
                return hit[1]

    current = now if now is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    end_date: date = current.astimezone(_VN_TZ).date()
    start_date: date = end_date - timedelta(days=clamped_days - 1)
    day_keys = [(start_date + timedelta(days=i)).isoformat() for i in range(clamped_days)]
    window_start_iso = datetime.combine(start_date, time.min, tzinfo=_VN_TZ).astimezone(timezone.utc).isoformat()

    excluded, excluded_failed = _excluded_user_ids()
    mock_records: list[_AttemptRecord] = []

    l_full, l_part = _load_lr_room(
        "listening",
        "listening_test_attempts",
        "listening_tests",
        "id, test_id, user_id, status, started_at, submitted_at, sitting_id",
        window_start_iso,
        excluded,
        mock_records,
    )
    r_full, r_part = _load_lr_room(
        "reading",
        "reading_test_attempts",
        "reading_tests",
        "id, test_id, user_id, anon_id, status, started_at, submitted_at, sitting_id",
        window_start_iso,
        excluded,
        mock_records,
    )
    s_full, s_part = _load_speaking_rooms(window_start_iso, excluded, mock_records)
    w_self = _load_writing_self_practice(window_start_iso, excluded)
    w_assign = _load_writing_assignments(window_start_iso, excluded)
    mock_room = _RoomData(
        key="mock",
        label="Thi thử (lượt gắn sitting_id)",
        group="mock",
        records=mock_records,
        note="Tách riêng các lượt Listening, Reading, Speaking thuộc phòng thi thử.",
    )
    if any(room.status == "unavailable" for room in (l_full, r_full, s_full)):
        # A partial count here would read as learners not entering the mock test.
        mock_room.status = "unavailable"
        mock_room.note = "Chưa đọc được đủ ba kỹ năng."

    rooms_raw = [l_full, l_part, r_full, r_part, s_full, s_part, w_self, w_assign, mock_room]
    payload = {
        "days": clamped_days,
        "timezone": "Asia/Ho_Chi_Minh",
        "generated_at": current.isoformat(),
        "window_start": start_date.isoformat(),
        "window_end": end_date.isoformat(),
        "maturity_hours": 24,
        "cache_ttl_seconds": int(_CACHE_TTL_SECONDS),
        "low_volume_threshold": _LOW_VOLUME_THRESHOLD,
        "excluded_accounts_failed": excluded_failed,
        "disclaimer": _DISCLAIMER,
        "rooms": [_build_room_out(room, day_keys, current) for room in rooms_raw],
    }
    complete = not excluded_failed and all(room.status != "unavailable" for room in rooms_raw)
    if use_cache and complete:  # a failed read is retried on the next request
        with _cache_lock:
            _cache[clamped_days] = (monotonic_time.monotonic(), payload)
    return payload
