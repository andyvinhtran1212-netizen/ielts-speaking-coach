"""services/class_assignment_service.py — giao bài cho lớp (GĐ 2).

Giai đoạn 2 của docs/CLASS_MANAGEMENT_PLAN_2026-08-02.md. Writes the ledger
introduced by migration 177: one `class_assignments` row per give, one
`class_assignment_items` row per student on the roster.

NOT the same thing as services/cohort_assignment_service.py, despite the similar
name. That one fans a writing prompt out into `writing_assignments` and feeds the
Writing grading pipeline; this one writes the skill-agnostic ledger that sits
ABOVE the per-skill pipelines. GĐ 2 uses it for Speaking only.

── The two rules this module exists to enforce ──────────────────────────────

**Deadlines are wall-clock time in Vietnam.** The centre's rule is "nộp trước 7h
tối". `compose_due_at` builds that from a date via ZoneInfo("Asia/Ho_Chi_Minh"),
in one place, and every caller goes through it. Splitting a timezone rule across
SQL defaults and Python is how this repo already shipped a day-boundary bug that
CI — which runs at UTC — could not see.

**Lateness is derived, never stored.** There is no `is_late` column and no
`missed` state, on purpose (migration 177 header): a stored flag disagrees with
the timestamps the moment an admin extends a deadline, and "missed" would need a
cron job to stay true. `progress_for_assignments` computes both at read time:

    late   = submitted_at > due_at
    missed = submitted_at IS NULL AND due_at < now()

── Fan-out is a snapshot ────────────────────────────────────────────────────

Items are created eagerly, one per student on the roster at the moment of the
give — the whole point is knowing who has NOT submitted, and a row that does not
exist cannot represent absence. A student who joins next week does not
retroactively owe last week's homework; an admin who wants to catch them up
re-gives the task.

Students with `user_id IS NULL` still get an item (they are on the roster and the
teacher's list must be complete) but they have no account, so nothing is ever
shown to them. The count comes back as `unactivated_count` and the caller is
expected to surface it — assigning into silence without saying so is the exact
failure mode the project rules forbid.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Dict, List, Optional, Set
from uuid import uuid4
from zoneinfo import ZoneInfo

from services.class_membership_service import (
    active_students_for_cohort,
    student_is_active_in_cohort,
)
from services.class_archive_service import (
    archived_cohort_rows,
    cohort_archived_by,
    require_cohort_accepts_work,
)
from services.errors import clip_user_value

logger = logging.getLogger(__name__)

# The centre teaches in Vietnam and the deadline is a wall-clock rule ("7h tối"),
# so this is a property of the business, not of the server's locale.
CLASS_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
DEFAULT_DUE_TIME = time(19, 0)

_PAGE = 1000   # PostgREST's implicit ceiling — see services/class_service.py

# Separate from _PAGE on purpose. _PAGE bounds how many ROWS come back; this
# bounds how many IDS go out in a generated `in.(...)` filter, which lands in the
# URL. A thousand UUIDs is ~37 KB of query string and PostgREST (or a proxy in
# front of it) rejects the request before pagination ever runs. Same split, same
# reason, as _ID_CHUNK in services/mock_exam_service.py.
_ID_CHUNK = 100

# Course assessments may use a per-student elapsed-time limit.  Keep this in
# step with the quiz session duration ceiling so every allowed limit can be
# represented by the evidence ledger.
MAX_COURSE_TIME_LIMIT_MINUTES = 12 * 60


def parse_due_time(raw: Optional[str]) -> time:
    """"HH:MM" → time, hoặc 19:00 khi không truyền.

    Every centre used to get 19:00 because the hour was compiled in; an evening
    class and a morning class need different ones. Parsed here, not in the
    browser: the browser cannot be trusted with the hour any more than with the
    timezone — see compose_due_at.
    """
    if not raw:
        return DEFAULT_DUE_TIME
    try:
        hh, mm = raw.split(":")
        return time(int(hh), int(mm))
    except (ValueError, AttributeError) as exc:
        raise ValueError(
            f"Giờ hạn không hợp lệ: {clip_user_value(raw)!r} (cần dạng HH:MM)"
        ) from exc


SHORT_YEAR_ERROR = "Năm của ngày này chưa đúng. Hãy nhập đủ bốn chữ số, ví dụ 2026."
DUE_YEAR_MIN = 2020


class InvalidDueYearError(ValueError):
    """Raised when a user-supplied due date or deadline year is out of range."""


def check_due_year(year: int, *, today: date | None = None, max_offset: int = 5) -> None:
    """Validate a user-supplied year: 2020 <= year <= current Vietnam year + max_offset.

    Checks the raw parsed calendar year without converting timezones so years
    such as 0001 or 9999 raise InvalidDueYearError instead of OverflowError.
    """
    ref = today if today is not None else datetime.now(CLASS_TZ).date()
    if year < DUE_YEAR_MIN or year > ref.year + max_offset:
        raise InvalidDueYearError(SHORT_YEAR_ERROR)


def compose_due_at(
    due_date: Optional[str | date],
    due_time: time = DEFAULT_DUE_TIME,
    *,
    today: date | None = None,
) -> Optional[str]:
    """`due_date` + giờ hạn (giờ Việt Nam) → an aware ISO-8601 string.

    Returns None for a missing date: an assignment with no deadline is legal and
    is never late and never missed.

    The admin picks the DATE and the TIME; composing them here rather
    than in SQL or in the browser keeps one definition of "7h tối" — the browser
    especially cannot be trusted for it, since an admin travelling abroad would
    otherwise set the deadline in their own timezone.
    """
    if not due_date:
        return None
    d = date.fromisoformat(due_date) if isinstance(due_date, str) else due_date
    check_due_year(d.year, today=today)
    return datetime.combine(d, due_time, tzinfo=CLASS_TZ).isoformat()


def _paged(db, table: str, columns: str, apply_filters) -> List[Dict[str, Any]]:
    """Read every matching row, a page at a time.

    PostgREST caps an un-ranged select at ~1000 rows. Ordered by id because an
    unordered range is not a stable window — two pages could repeat or skip rows.
    """
    from services import listening_blackeye as blackeye

    def scoped_query():
        selected = columns
        if table == "class_assignments" and columns != "*":
            selected += ",skill,content_id,content_config"
        q = db.table(table).select(selected)
        if table == "listening_test_attempts":
            return blackeye.exclude_tests(db, q)
        return q

    rows: List[Dict[str, Any]] = []
    start = 0
    while True:
        page = (
            apply_filters(scoped_query())
            .order("id")
            .range(start, start + _PAGE - 1)
            .execute()
            .data
        ) or []
        rows.extend(blackeye.generic_assignments(db, page) if table == "class_assignments" else page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


def _roster_student_ids(db, cohort_id: str) -> List[Dict[str, Any]]:
    """Every student on the class roster, paged.

    Ordered by id because an unordered range is not a stable window: two pages
    could repeat or skip rows, and here that means a student silently not
    receiving the homework.
    """
    return active_students_for_cohort(db, cohort_id, "id, user_id, full_name")


def create_class_assignment(
    db,
    *,
    cohort_id: str,
    skill: str,
    title: str,
    assigned_by: Optional[str] = None,
    lesson_id: Optional[str] = None,
    content_id: Optional[str] = None,
    content_config: Optional[Dict[str, Any]] = None,
    due_date: Optional[str] = None,
    due_time: Optional[time] = None,
    instructions: Optional[str] = None,
    status: str = "published",
    publish_at: Optional[str] = None,
    kind: str = "daily",
    student_ids: Optional[List[str]] = None,
    exam_scope_kind: Optional[str] = None,
) -> Dict[str, Any]:
    """Create one give and its per-student rows, atomically.

    Goes through fn_create_class_assignment (migration 179), or its scoped exam
    wrapper (migrations 259/260), rather than separate inserts. As multiple
    PostgREST calls, a later failure could leave either a PUBLISHED give with no
    recipients or a warehouse scope with no give — both look canonical after a
    reload even though the requested operation failed.

    Raises EmptyRosterError for a class with no students; the function checks
    that inside the same transaction, so nothing is left behind either way.
    """
    if skill == "listening" and content_id:
        from services import listening_blackeye
        if listening_blackeye.is_blackeye(listening_blackeye.test_identity(db, content_id)):
            listening_blackeye.assignment_seam()
    try:
        params = {
            "p_cohort_id":      cohort_id,
            "p_skill":          skill,
            "p_title":          title,
            "p_lesson_id":      lesson_id,
            "p_content_config": content_config or {},
            "p_content_id":     content_id,
            "p_instructions":   instructions,
            "p_due_at":         compose_due_at(due_date, due_time or DEFAULT_DUE_TIME),
            "p_publish_at":     publish_at,
            "p_status":         status,
            "p_assigned_by":    assigned_by,
            # Loại bài đi CÙNG lệnh tạo, không phải một UPDATE sau (mig 184).
            # Cùng lý do khiến cả hàm này tồn tại: lệnh thứ hai hỏng sẽ để lại
            # một bài ĐÃ PUBLISH mang sai loại — nhìn từ ngoài là một bài hằng
            # ngày hợp lệ, nên không có gì đỏ để báo.
            "p_kind":           kind,
            # None = CẢ LỚP; `[]` = KHÔNG AI (mig 193 raise empty_roster).
            #
            # Phân biệt hai thứ ấy, đừng dùng phép kiểm chân trị: `[]` biến
            # thành NULL nghĩa là một lời giao-cho-vài-em không chọn ai bỗng
            # thành giao CHO CẢ LỚP — 30 em nhận một bài không dành cho họ, và
            # không có gì đỏ để báo (codex PR 945).
            #
            # Danh sách gửi lên được hàm giao với `cohort_id`, nên một id lớp
            # khác lọt vào sẽ bị bỏ chứ không tạo ra bài giao xuyên lớp — chốt
            # ấy nằm trong SQL để nó đúng cả khi có người gọi RPC bằng đường
            # khác.
            "p_student_ids":    None if student_ids is None else list(student_ids),
        }
        if exam_scope_kind:
            # Migration 260 approves an enabled Reading/Listening explanation,
            # inserts the class scope and calls the assignment fan-out inside
            # ONE database transaction. Any later failure rolls all of it back.
            rows = db.rpc("fn_create_scoped_exam_class_assignment", {
                **params,
                "p_scope_kind": exam_scope_kind,
            }).execute().data or []
        else:
            rows = db.rpc("fn_create_class_assignment", params).execute().data or []
    except Exception as exc:
        if "empty_roster" in str(exc):
            raise EmptyRosterError("Lớp này chưa có học viên nào để giao bài.")
        if "course_bank_revision_mismatch" in str(exc):
            raise CourseBankChangedError(
                "Bộ bài tập vừa được cập nhật. Hãy tải lại và giao bản mới nhất."
            ) from exc
        if "web_explanation_paper_requires_q01_q40" in str(exc):
            raise ExplanationApprovalError(
                "Chỉ bật web explanation khi đề có đủ đúng 40 objects từ Q1 đến Q40."
            ) from exc
        if "web_explanation_content_version_unavailable" in str(exc):
            # Lazy: mock_correction_service binds the Supabase client at import.
            from services.mock_correction_service import content_version_unavailable_message
            raise ExplanationApprovalError(
                content_version_unavailable_message(str(exc))
            ) from exc
        if "web_explanation_serving_blocked:" in str(exc):
            object_id = str(exc).split(
                "web_explanation_serving_blocked:", 1,
            )[1].split()[0]
            raise ExplanationApprovalError(
                f"Đề còn item chưa qua matcher/serving gate: {object_id}"
            ) from exc
        raise

    if not rows:
        raise RuntimeError("Không tạo được bài giao")
    row = rows[0]
    return {
        **(row.get("assignment") or {}),
        "student_count":     row.get("student_count") or 0,
        "unactivated_count": row.get("unactivated_count") or 0,
    }


def backfill_assignment_items(
    db,
    *,
    assignment_id: str,
    student_ids: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Thêm người nhận còn thiếu vào một bài ĐÃ GIAO.

    Em vào lớp sau ngày giao không có dòng nào trong `class_assignment_items`,
    nên bài ấy vô hình với em; còn bảng của giáo viên đếm em vào mẫu số mà không
    bao giờ thấy bài nộp.

    `student_ids=None` = mọi em đang trong lớp mà chưa có dòng. Chỉ THÊM, không
    bao giờ xoá, và chạy lại bao nhiêu lần cũng vô hại (mig 193).
    """
    try:
        rows = db.rpc("fn_backfill_assignment_items", {
            "p_assignment_id": assignment_id,
            # Cùng lý do: `[]` là "không ai", không phải "mọi người".
            "p_student_ids":   None if student_ids is None else list(student_ids),
        }).execute().data or []
    except Exception as exc:
        if "assignment_not_found" in str(exc):
            raise AssignmentNotFoundError("Không tìm thấy bài giao này.")
        if "subset_needs_explicit_students" in str(exc):
            raise SubsetNeedsStudentsError(
                "Bài này giao cho một nhóm — hãy chọn đích danh học viên cần thêm.")
        raise
    if not rows:
        raise RuntimeError("Không bù được người nhận")
    return {"added": rows[0].get("added") or 0,
            "student_count": rows[0].get("student_count") or 0}


LATE_JOINER_WRITING_INLINE_CAP = 50
LATE_JOINER_UNDATED_WINDOW = timedelta(days=14)


def _is_late_joiner_class_assignment_eligible(
    row: Dict[str, Any], now_dt: datetime,
) -> bool:
    from services.cohort_assignment_service import parse_deadline

    if (row.get("status") or "") != "published":
        return False
    if (row.get("recipient_scope") or "class") != "class":
        return False

    due_raw = row.get("due_at")
    if due_raw is not None and str(due_raw).strip() != "":
        try:
            due_dt = parse_deadline(due_raw)
        except (TypeError, ValueError):
            return False
        return due_dt is not None and due_dt > now_dt

    anchor_raw = row.get("publish_at") or row.get("created_at")
    if anchor_raw is None or str(anchor_raw).strip() == "":
        return False
    try:
        anchor_dt = parse_deadline(anchor_raw)
    except (TypeError, ValueError):
        return False
    return anchor_dt is not None and anchor_dt >= (now_dt - LATE_JOINER_UNDATED_WINDOW)


def _backfill_error_tag(exc: Exception) -> str:
    detail = getattr(exc, "detail", None)
    if isinstance(detail, dict):
        code = detail.get("code")
        if isinstance(code, str) and code.strip():
            return code.strip()
    return exc.__class__.__name__


def backfill_late_joiner(
    db,
    cohort_id: str,
    student_ids: Any,
    *,
    now: Optional[datetime] = None,
    failure_reasons: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Backfill open Writing gives and open class-ledger assignments for late joiners.

    1a. Writing (`backfill_cohort_writing_assignments` per learner) runs inline only
        when `len(ids) <= 50`; batches `> 50` skip inline Writing and set
        `backfill_partial=True` while still running step 1b for the full batch.
    1b. One `SELECT` on `class_assignments` for `status='published'`,
        `recipient_scope='class'`, and either `due_at > now` or
        `due_at IS NULL AND coalesce(publish_at, created_at) >= now - 14 days`,
        then one `backfill_assignment_items` RPC call per eligible assignment.

    Best-effort: any Writing or RPC failure sets `backfill_failed=True` without
    raising so roster assignment and code activation still succeed.
    """
    from services import cohort_assignment_service

    cohort_str = str(cohort_id)
    ids = list(dict.fromkeys(
        str(sid) for sid in (student_ids or []) if sid is not None and str(sid).strip()
    ))
    if not ids:
        return {"backfilled": 0, "backfill_failed": False, "backfill_partial": False}

    now_dt = cohort_assignment_service.parse_deadline(now) or datetime.now(timezone.utc)
    backfilled = 0
    failed = False
    partial = len(ids) > LATE_JOINER_WRITING_INLINE_CAP

    if not partial:
        for sid in ids:
            try:
                w_out = cohort_assignment_service.backfill_cohort_writing_assignments(
                    db, student_id=sid, cohort_id=cohort_str, now=now_dt,
                )
                backfilled += int((w_out or {}).get("created_count") or 0)
            except Exception as exc:  # noqa: BLE001
                tag = _backfill_error_tag(exc)
                if failure_reasons is not None:
                    failure_reasons.append(tag)
                logger.warning(
                    "[late-joiner] writing backfill failed cohort=%s student=%s: %s",
                    cohort_str, sid, tag,
                )
                failed = True

    try:
        rows = _paged(
            db,
            "class_assignments",
            "id, status, recipient_scope, due_at, publish_at, created_at",
            lambda q: q.eq("cohort_id", cohort_str).eq("status", "published"),
        )
    except Exception as exc:  # noqa: BLE001
        tag = _backfill_error_tag(exc)
        if failure_reasons is not None:
            failure_reasons.append(tag)
        logger.warning(
            "[late-joiner] class_assignments read failed cohort=%s: %s",
            cohort_str, tag,
        )
        return {
            "backfilled": backfilled,
            "backfill_failed": True,
            "backfill_partial": partial,
        }

    for row in rows:
        if not isinstance(row, dict) or not row.get("id"):
            continue
        if not _is_late_joiner_class_assignment_eligible(row, now_dt):
            continue
        try:
            c_out = backfill_assignment_items(
                db, assignment_id=str(row["id"]), student_ids=ids,
            )
            backfilled += int((c_out or {}).get("added") or 0)
        except Exception as exc:  # noqa: BLE001
            tag = _backfill_error_tag(exc)
            if failure_reasons is not None:
                failure_reasons.append(tag)
            logger.warning(
                "[late-joiner] assignment backfill failed cohort=%s assignment=%s: %s",
                cohort_str, row.get("id"), tag,
            )
            failed = True

    return {
        "backfilled": backfilled,
        "backfill_failed": failed,
        "backfill_partial": partial,
    }


async def safe_backfill_late_joiner(db, cohort_id: str, student_ids: list[str]) -> Dict[str, Any]:
    """Async best-effort wrapper around `backfill_late_joiner` shared across routers."""
    try:
        return await asyncio.to_thread(
            backfill_late_joiner, db, cohort_id, student_ids,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "[late-joiner] backfill failed cohort=%s: %s",
            cohort_id, exc.__class__.__name__,
        )
        return {"backfilled": 0, "backfill_failed": True, "backfill_partial": False}


def _items_for_assignments(db, assignment_ids: List[str]) -> List[Dict[str, Any]]:
    """Items of the given assignments — ids chunked, rows paged.

    Both bounds are needed and they are different limits: _PAGE caps rows coming
    back, _ID_CHUNK caps ids going out in the `in.(...)` URL. A class giving one
    task a day accumulates enough assignments that a single unchunked filter
    becomes tens of KB of query string, and the admin list then 500s instead of
    showing any progress at all.
    """
    if not assignment_ids:
        return []
    rows: List[Dict[str, Any]] = []
    for chunk in (assignment_ids[i:i + _ID_CHUNK]
                  for i in range(0, len(assignment_ids), _ID_CHUNK)):
        rows.extend(_paged(
            db, "class_assignment_items",
            "id, assignment_id, student_id, state, submitted_at, score",
            lambda q, c=chunk: q.in_("assignment_id", c),
        ))
    return rows


def progress_for_assignments(
    db,
    assignments: List[Dict[str, Any]],
    *,
    now: Optional[datetime] = None,
    degraded: Optional[List[str]] = None,
) -> Dict[str, Dict[str, int]]:
    """assignment_id → {assigned, submitted, late, missing, no_account, left}.

    `late` and `missing` are computed here from timestamps, never read from a
    column — see the module docstring. `now` is injectable so the boundary
    behaviour is testable without freezing the clock globally.

    HỌC VIÊN CHƯA KÍCH HOẠT TÀI KHOẢN ĐƯỢC ĐẾM RIÊNG, không gộp vào `missing`.
    Em ấy chưa từng THẤY bài — gọi đó là "không nộp" là đổ cho em một việc em
    không có cách nào làm, và giáo viên sẽ đi nhắc nhầm người.

    Học viên ĐÃ RỜI LỚP trước (hoặc đúng) hạn — hay ở bài không có hạn — mà
    chưa nộp thì vào `left` và không cộng vào `assigned` (khớp mẫu số `total`
    của bảng tổng kết từng học viên, D-315). Đọc membership lỗi thì ghi
    `"membership"` vào `degraded` và giữ số như cũ.
    """
    from services.class_membership_service import (
        left_before_due,
        left_memberships_for_cohort,
    )

    now = now or datetime.now(timezone.utc)
    due_by_id: Dict[str, Optional[datetime]] = {}
    cohort_by_id: Dict[str, Optional[str]] = {}
    for a in assignments:
        raw = a.get("due_at")
        due_by_id[a["id"]] = datetime.fromisoformat(raw) if raw else None
        cohort_by_id[a["id"]] = str(a["cohort_id"]) if a.get("cohort_id") else None

    out: Dict[str, Dict[str, int]] = {
        a["id"]: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0,
                  "no_account": 0, "left": 0}
        for a in assignments
    }

    items = _items_for_assignments(db, [a["id"] for a in assignments])
    unactivated = _students_without_account(db, {i["student_id"] for i in items
                                                 if i.get("student_id")})

    sids_by_cohort: Dict[str, set] = {}
    for item in items:
        cid = cohort_by_id.get(item.get("assignment_id"))
        sid = item.get("student_id")
        if cid and sid and not item.get("submitted_at"):
            sids_by_cohort.setdefault(cid, set()).add(str(sid))

    left_by_cohort: Dict[str, Dict[str, str]] = {}
    for cid, c_sids in sids_by_cohort.items():
        try:
            left_by_cohort[cid] = left_memberships_for_cohort(db, cid, c_sids)
        except Exception as exc:
            logger.warning("[class] left membership lookup failed cohort=%s: %s", cid, exc)
            left_by_cohort[cid] = {}
            if degraded is not None and "membership" not in degraded:
                degraded.append("membership")

    for item in items:
        bucket = out.get(item["assignment_id"])
        if bucket is None:
            continue

        due = due_by_id.get(item["assignment_id"])
        submitted_at = item.get("submitted_at")
        cid = cohort_by_id.get(item["assignment_id"])
        sid = item.get("student_id")
        left_at = left_by_cohort.get(cid, {}).get(str(sid)) if (cid and sid) else None
        if submitted_at:
            bucket["assigned"] += 1
            bucket["submitted"] += 1
            if due and datetime.fromisoformat(submitted_at) > due:
                bucket["late"] += 1
        elif left_at and left_before_due(left_at, due):
            # Đã rời/chuyển lớp trước hạn (hoặc bài không có hạn) và chưa nộp:
            # tách khỏi `assigned` và `missing` để khớp bảng từng học viên.
            bucket["left"] += 1
        elif sid in unactivated:
            # Chưa kích hoạt tài khoản: em ấy chưa từng thấy bài. Đếm riêng —
            # xem docstring.
            bucket["assigned"] += 1
            bucket["no_account"] += 1
        elif due and due < now:
            # Past the deadline with nothing submitted. Not a stored state: it
            # becomes true on its own as the clock passes, with no job to run.
            bucket["assigned"] += 1
            bucket["missing"] += 1
        else:
            bucket["assigned"] += 1

    return out


def _students_without_account(db, student_ids) -> set:
    """Học viên chưa kích hoạt tài khoản, trong số các id truyền vào.

    Hỏng thì trả rỗng: khi đó nhóm này rơi về `missing` như hành vi cũ — thà
    đếm rộng hơn còn hơn im lặng đánh rơi khỏi mọi ô đếm và làm tổng không khớp
    sĩ số.
    """
    ids = [s for s in student_ids if s]
    if not ids:
        return set()
    out = set()
    try:
        for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
            for s in _paged(db, "students", "id, user_id",
                            lambda q, c=chunk: q.in_("id", c)):
                if not s.get("user_id"):
                    out.add(s["id"])
    except Exception as exc:
        logger.warning("[class] unactivated lookup failed: %s", exc)
        return set()
    return out


def item_submission_patch(
    *, artifact_kind: str, artifact_id: str, score: Optional[float], now: Optional[datetime],
) -> Dict[str, Any]:
    """Fields common to a ledger write and its read-only projection."""
    patch: Dict[str, Any] = {
        "state":         "graded" if score is not None else "submitted",
        "submitted_at":  (now or datetime.now(timezone.utc)).isoformat(),
        "artifact_kind": artifact_kind,
        "artifact_id":   artifact_id,
    }
    if score is not None:
        patch["score"] = score
    return patch


def mark_item_submitted(
    db,
    *,
    item_id: str,
    artifact_kind: str,
    artifact_id: str,
    score: Optional[float] = None,
    now: Optional[datetime] = None,
    student_id: Optional[str] = None,
) -> bool:
    """Record that the student handed this item in. True when a row was written.

    Idempotent by design: the update only fires while `submitted_at IS NULL`, so
    re-completing a session (or a retry) cannot move the submission time later
    and turn an on-time hand-in into a late one.
    """
    patch = item_submission_patch(
        artifact_kind=artifact_kind, artifact_id=artifact_id, score=score, now=now,
    )

    try:
        query = (db.table("class_assignment_items").update(patch)
                 .eq("id", item_id).is_("submitted_at", "null"))
        if student_id is not None:
            query = query.eq("student_id", student_id)
        r = query.execute()
    except Exception as exc:
        # RAISE, do not return False. Callers that must survive this (a graded
        # session has to complete either way) already catch — and catching is a
        # decision they make explicitly, instead of one made for them by a
        # return value that also means "nothing to do".
        logger.warning("[class] mark_item_submitted failed item=%s: %s", item_id, exc)
        raise LedgerWriteError(str(exc)) from exc
    return bool(r.data)


def log_class_action(
    db,
    *,
    action: str,
    cohort_id: str,
    actor: Optional[Dict[str, Any]] = None,
    assignment_id: Optional[str] = None,
    assignment_title: Optional[str] = None,
    student_id: Optional[str] = None,
    student_name: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
    at: Optional[str] = None,
) -> bool:
    """Ghi một dòng nhật ký thao tác. Trả True khi đã ghi được.

    KHÔNG NÉM. Việc chính đã xảy ra rồi — hạn đã đổi, bài đã trả — nên để lượt
    ghi nhật ký làm đổ lời hồi đáp là báo hỏng cho một việc đã thành công, và
    giáo viên sẽ bấm lại lần nữa.

    Nhưng cũng KHÔNG NUỐT trong im lặng: trả về False để nơi gọi nói ra "đã làm,
    nhưng chưa ghi được vào nhật ký". Một nhật ký thủng lỗ mà không ai biết còn
    tệ hơn không có nhật ký, vì nó được tin.
    """
    row = {
        "action": action,
        "cohort_id": cohort_id,
        "assignment_id": assignment_id,
        # Chép TÊN lúc thao tác, cùng lý do với `actor_email`: hai khoá ngoại
        # trên là ON DELETE SET NULL, nên xoá bài giao (hay học viên) sẽ cắt
        # đường tra tên và dòng nhật ký còn lại chỉ nói "có người đổi cái gì
        # đó" (codex #1010).
        "assignment_title": assignment_title,
        "student_id": student_id,
        "student_name": student_name,
        "actor_user_id": (actor or {}).get("id"),
        "actor_email": (actor or {}).get("email"),
        "details": details or {},
    }
    # Mốc là lúc VIỆC XẢY RA, không phải lúc dòng nhật ký được chèn.
    #
    # Hai lượt ghi chạy song song: A đổi hạn xong rồi khựng trước lúc chèn, B đổi
    # tiếp và chèn trước — để `created_at` mặc định NOW() thì nhật ký kể ngược
    # thứ tự, và màn hình sắp theo chính cột ấy (codex cục bộ 08/08 vòng 3).
    # Nơi gọi nắm mốc của lượt ghi thật, nên nó truyền vào.
    if at:
        row["created_at"] = at
    try:
        db.table("class_action_log").insert(row).execute()
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] KHÔNG ghi được nhật ký %s lớp=%s bài giao=%s: %s",
                       action, cohort_id, assignment_id, exc)
        return False


def read_class_actions(db, *, cohort_id: str, limit: int = 50,
                       before: Optional[str] = None) -> Dict[str, Any]:
    """Nhật ký của một lớp, mới nhất trước. Trả `{actions, has_more, next_before}`.

    Có trần cho MỖI TRANG — màn hình đọc để biết "gần đây ai đụng gì", và đổ
    hàng nghìn dòng vào một khung cuộn thì không ai kéo tới đáy. Nhưng trần
    không được biến thành một bức tường IM LẶNG: một nhật ký cắt cụt mà không
    nói ra thì người đọc tin rằng mình đã thấy hết, đúng lúc họ đang đi tìm một
    thao tác cũ (codex cục bộ 08/08 vòng 5).

    Nên: `before` lật trang lùi theo `created_at`, và `has_more` nói thẳng còn
    dòng cũ hơn. Đọc dư MỘT dòng để biết điều đó mà không phải đếm cả bảng.
    """
    n = max(1, min(int(limit or 50), 200))
    q = (db.table("class_action_log")
         .select("id, action, assignment_id, assignment_title, student_id, "
                 "student_name, actor_email, details, created_at")
         .eq("cohort_id", cohort_id))
    from services import listening_blackeye as blackeye
    q = blackeye.exclude_assignments(db, q, key="assignment_id", cohort_id=cohort_id)
    if before:
        q = q.lt("created_at", before)
    rows = (q.order("created_at", desc=True).limit(n + 1).execute().data) or []
    has_more = len(rows) > n
    rows = rows[:n]
    return {
        "actions": rows,
        "has_more": has_more,
        # Mốc để xin trang kế — chính `created_at` của dòng cuối đang hiện.
        "next_before": (rows[-1]["created_at"] if rows and has_more else None),
    }


class DueChangeRefused(Exception):
    """Đổi hạn KHÔNG làm, và lý do là một dữ kiện đếm được, không phải một lời.

    Mang theo `payload` để tầng router trả nguyên con số ra màn hình: giáo viên
    cần biết đổi hạn này viết lại hồ sơ của BAO NHIÊU em, trước khi quyết.
    """

    def __init__(self, message: str, payload: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.payload = {"message": message, **(payload or {})}


def _flips(submitted: List[str], old_due, new_due) -> Dict[str, int]:
    """Đổi hạn này lật trạng thái của bao nhiêu lượt đã nộp.

    "Nộp trễ" là SUY RA lúc đọc (`submitted_at > due_at`), không lưu — quy tắc
    của migration 177, và nó có mặt trái: dời hạn là VIẾT LẠI hồ sơ đúng-hạn của
    những người đã nộp. Cả hai chiều đều viết lại, và cả hai đều phải nói ra:

      · dời về SAU  → lượt nộp trễ thành đúng hạn (xoá dấu trễ của họ);
      · dời về TRƯỚC → lượt nộp đúng hạn thành trễ (buộc tội ngược thời gian).

    Lượt chưa nộp không tính: hạn đổi thì "chưa nộp" vẫn là "chưa nộp".
    """
    to_ontime = to_late = 0
    for raw in submitted:
        at = _at(raw)
        if at is None:
            continue
        was_late = bool(old_due) and at > old_due
        now_late = bool(new_due) and at > new_due
        if was_late and not now_late:
            to_ontime += 1
        elif now_late and not was_late:
            to_late += 1
    return {"to_ontime": to_ontime, "to_late": to_late}


def _filter_left_opened_unsubmitted(
    db,
    cohort_id: str,
    opened_unsubmitted_sids: List[Optional[str]],
) -> int:
    """Count opened-but-unsubmitted items excluding learners who left the cohort.

    If reading left memberships fails, keeps the raw count (D-1172 / Mục 900 & 918).
    """
    if not opened_unsubmitted_sids:
        return 0
    from services.class_membership_service import left_memberships_for_cohort
    sids = {sid for sid in opened_unsubmitted_sids if sid}
    left_map: Dict[str, str] = {}
    if sids:
        try:
            left_map = left_memberships_for_cohort(db, cohort_id, sids)
        except Exception as exc:
            logger.warning("[class] left membership lookup failed cohort=%s: %s", cohort_id, exc)
            left_map = {}
    return sum(1 for sid in opened_unsubmitted_sids if not sid or sid not in left_map)


def count_opened_unsubmitted(db, cohort_id: str, assignment_id: str) -> int:
    """Shared opened-unsubmitted counter used by due-earlier (900) and close (918)."""
    opened_sids: List[Optional[str]] = []
    for row in _paged(
        db, "class_assignment_items", "id, student_id, submitted_at, opened_at",
        lambda q: q.eq("assignment_id", assignment_id),
    ):
        if row.get("opened_at") and not row.get("submitted_at"):
            sid = row.get("student_id")
            opened_sids.append(str(sid) if sid else None)
    return _filter_left_opened_unsubmitted(db, cohort_id, opened_sids)


def change_assignment_due_at(
    db,
    *,
    assignment_id: str,
    cohort_id: str,
    new_due_at: Optional[str],
    expected_due_at: Optional[str],
    confirm_rewrites: bool = False,
    confirmed_flips: Optional[Dict[str, Any]] = None,
    confirmed_opened_unsubmitted: Optional[int] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Đổi hạn nộp của một bài giao. Ném `DueChangeRefused`.

    Cho tới nay không có đường nào trong sản phẩm làm việc này: ngày 07/08 muốn
    dời hạn Grammar 1 phải viết SQL rồi chạy tay trên máy chủ thật.

    Ba chốt, và cả ba đều học từ các đường ghi thật:

    · SO SÁNH RỒI ĐỔI. Người gọi phải nêu hạn mà MÀN HÌNH ĐANG HIỆN. Lệnh
      `UPDATE` chỉ nêu id thì nó ghi đè bất kể giá trị đang có — và giữa lúc mở
      trang với lúc bấm, một giáo viên khác (hay chính mình ở tab kia) có thể đã
      đổi. Khi ấy lệnh này lặng lẽ thay một giá trị MỚI HƠN bằng cái cũ
      (codex #996).

    · NÓI RA SỐ HỒ SƠ BỊ VIẾT LẠI. Xem `_flips`. Khác 0 thì TỪ CHỐI, kèm con số,
      cho tới khi người gọi xác nhận tường minh. Kịch bản chạy tay hôm 07/08
      cũng có đúng chốt này, và nó xanh vì lớp ấy không có ai nộp trễ — chốt
      đúng không phải vì nó im, mà vì nó đã đếm.

    · ĐỒNG HỒ ĐÃ CHẠY THÌ HẠN ĐỨNG YÊN. Với Course có giới hạn thời gian,
      `due_at` là một nửa của cutoff cá nhân (nửa kia là `opened_at + limit`).
      Đổi nó sau lúc mở bài làm browser và server có thể kết luận khác nhau.
      Migration 272 còn giữ chốt này trong database để lần bắt đầu đồng thời
      với lần đổi hạn không lọt qua khe giữa hai request.
    """
    rows = (db.table("class_assignments")
            .select("id, cohort_id, due_at, status, title, skill, recipient_scope, content_config")
            .eq("id", assignment_id).limit(1).execute().data) or []
    if not rows or rows[0].get("cohort_id") != cohort_id:
        raise DueChangeRefused("Không tìm thấy bài giao của lớp này.")
    asg = rows[0]
    old_raw = asg.get("due_at")

    # So sánh theo THỜI ĐIỂM, không theo chuỗi: cùng một mốc có thể viết bằng
    # nhiều cách ('+07:00' và 'Z'), và so chuỗi sẽ báo tranh chấp giả.
    if _at(old_raw) != _at(expected_due_at):
        raise DueChangeRefused(
            "Hạn đã đổi từ lúc mở trang. Tải lại bảng rồi xem hạn hiện tại "
            "trước khi đổi tiếp.",
            {"current_due_at": old_raw, "conflict": True})

    old_due, new_due = _at(old_raw), _at(new_due_at)
    if old_due == new_due:
        raise DueChangeRefused("Hạn mới giống hệt hạn đang có — không có gì để đổi.")

    submitted: List[str] = []
    opened_count = 0
    opened_unsubmitted_sids: List[Optional[str]] = []
    for chunk in _paged(db, "class_assignment_items", "id, student_id, submitted_at, opened_at",
                        lambda q: q.eq("assignment_id", assignment_id)):
        if chunk.get("submitted_at"):
            submitted.append(chunk["submitted_at"])
        if chunk.get("opened_at"):
            opened_count += 1
            if not chunk.get("submitted_at"):
                sid = chunk.get("student_id")
                opened_unsubmitted_sids.append(str(sid) if sid else None)

    cfg = asg.get("content_config") or {}
    timed_course = bool(
        asg.get("skill") == "course"
        and isinstance(cfg, dict)
        and cfg.get("time_limit_minutes") is not None
    )
    if timed_course and opened_count:
        raise DueChangeRefused(
            "Không thể đổi hạn của bài kiểm tra có giới hạn thời gian sau khi "
            "học viên đã bắt đầu.",
            {"timed_started": True, "opened_count": opened_count,
             "current_due_at": old_raw},
        )

    flips = _flips(submitted, old_due, new_due)
    now_dt = now or datetime.now(timezone.utc)
    old_still_active = old_due is None or old_due > now_dt
    moved_earlier = new_due is not None and (old_due is None or new_due < old_due)
    opened_unsubmitted = 0
    if moved_earlier and old_still_active and opened_unsubmitted_sids:
        opened_unsubmitted = _filter_left_opened_unsubmitted(db, cohort_id, opened_unsubmitted_sids)

    need_flips = bool(flips["to_ontime"] or flips["to_late"])
    need_opened = opened_unsubmitted > 0
    if need_flips or need_opened:
        # XÁC NHẬN LÀ XÁC NHẬN CHO MỘT CON SỐ CỤ THỂ, không phải một cái cờ.
        #
        # Giữa lần bị từ chối và lần bấm lại, danh sách lượt nộp/mở có thể đã
        # khác. `flips` đổi theo bất kỳ chiều nào đều hỏi lại (codex #1005);
        # riêng `opened_unsubmitted` chỉ hỏi lại khi số TĂNG (số giảm do có em
        # nộp hoặc rời lớp thì cho qua — D-1172).
        flips_missing = need_flips and (not confirm_rewrites or confirmed_flips is None)
        opened_missing = need_opened and (not confirm_rewrites or confirmed_opened_unsubmitted is None)
        if flips_missing or opened_missing:
            if need_flips and need_opened:
                msg = (
                    "Đổi hạn này viết lại hồ sơ đúng-hạn của những em đã nộp và "
                    f"ảnh hưởng tới {opened_unsubmitted} em đã mở bài mà chưa nộp."
                )
            elif need_flips:
                msg = "Đổi hạn này viết lại hồ sơ đúng-hạn của những em đã nộp."
            else:
                msg = f"{opened_unsubmitted} em đã mở bài mà chưa nộp. Bài nộp sau hạn mới sẽ không được tính."
            raise DueChangeRefused(
                msg,
                {
                    "needs_confirm": True,
                    "flips": flips,
                    "opened_unsubmitted": opened_unsubmitted,
                    "current_due_at": old_raw,
                },
            )
        seen = (
            {k: int(confirmed_flips.get(k) or 0) for k in ("to_ontime", "to_late")}
            if confirmed_flips is not None
            else {"to_ontime": 0, "to_late": 0}
        )
        seen_opened = int(confirmed_opened_unsubmitted or 0)
        flips_stale = need_flips and seen != flips
        opened_stale = need_opened and opened_unsubmitted > seen_opened
        if flips_stale or opened_stale:
            payload: Dict[str, Any] = {
                "needs_confirm": True,
                "flips": flips,
                "opened_unsubmitted": opened_unsubmitted,
                "confirmed_flips": seen,
                "stale_confirmation": True,
                "current_due_at": old_raw,
            }
            if confirmed_opened_unsubmitted is not None:
                payload["confirmed_opened_unsubmitted"] = seen_opened
            raise DueChangeRefused(
                "Số lượt bị ảnh hưởng vừa đổi (có em nộp hoặc mở xen vào). Đọc lại con "
                "số mới rồi quyết lại.",
                payload,
            )

    changed_at = datetime.now(timezone.utc).isoformat()
    patch = {"due_at": new_due_at, "updated_at": changed_at}
    q = (db.table("class_assignments").update(patch)
         .eq("id", assignment_id).eq("cohort_id", cohort_id))
    # Nêu hạn CŨ trong điều kiện — 0 dòng nghĩa là tiền đề sai, và đúng lúc ấy
    # phải dừng chứ không ghi tiếp.
    q = q.is_("due_at", "null") if old_raw is None else q.eq("due_at", old_raw)
    try:
        res = q.execute()
    except Exception as exc:
        # Preflight phía trên cho thông báo sớm; trigger migration 272 là chốt
        # chống race nếu một em mở bài ngay sau lần đọc ấy.
        if "timed_course_due_locked_after_start" in str(exc):
            raise DueChangeRefused(
                "Không thể đổi hạn của bài kiểm tra có giới hạn thời gian sau "
                "khi học viên đã bắt đầu.",
                {"timed_started": True, "current_due_at": old_raw,
                 "conflict": True},
            ) from exc
        raise
    if not (res.data or []):
        raise DueChangeRefused(
            "Hạn vừa đổi ở nơi khác. Tải lại bảng rồi thử lại.",
            {"conflict": True})

    logger.info("[class] đổi hạn bài giao=%s lớp=%s %s → %s (lật %s, mở chưa nộp %d)",
                assignment_id, cohort_id, old_raw, new_due_at, flips, opened_unsubmitted)
    return {"assignment_id": assignment_id, "due_at": new_due_at,
            "previous_due_at": old_raw, "flips": flips,
            "opened_unsubmitted": opened_unsubmitted,
            # Tên đọc sẵn ở đầu hàm — trả kèm để nơi gọi chép vào nhật ký mà
            # không phải đọc lại bảng lần nữa.
            "assignment_title": asg.get("title"),
            "status": asg.get("status"),
            "recipient_scope": asg.get("recipient_scope"),
            # Mốc lượt ghi THẬT — nhật ký dùng nó thay cho giờ chèn dòng.
            "changed_at": changed_at,
            "submitted_count": len(submitted)}


def count_missing_assignment_students(
    db,
    *,
    assignment_id: str,
    cohort_id: str,
    status: Optional[str],
    recipient_scope: Optional[str],
    due_at: Optional[str],
    now: Optional[datetime] = None,
) -> int:
    """Count learners active in the cohort (the roster ``fn_backfill_assignment_items``
    adds from, unactivated accounts included) who still lack a
    ``class_assignment_items`` row.

    Returns 0 whenever the assignment cannot be backfilled for the whole class
    after the change: non-published, subset scope, archived cohort, or due_at
    already past. Pages all reads so cohorts >1,000 rows remain exact.
    """
    if (status or "") != "published":
        return 0
    if (recipient_scope or "class") != "class":
        return 0
    now_dt = now or datetime.now(timezone.utc)
    if due_at is not None and str(due_at).strip() != "":
        due_dt = _at(due_at)
        if due_dt is None or due_dt <= now_dt:
            return 0

    from services.class_archive_service import is_cohort_archived
    cohort_rows = (
        db.table("cohorts")
        .select("id, is_active, archived_at")
        .eq("id", cohort_id)
        .limit(1)
        .execute()
        .data
    ) or []
    if not cohort_rows or is_cohort_archived(cohort_rows[0]):
        return 0

    # Same roster as fn_backfill_assignment_items (mig 227): active memberships.
    # students.cohort_id misses a learner whose first class is another one.
    from services.class_membership_service import active_student_ids_for_cohort
    cohort_student_ids = set(active_student_ids_for_cohort(db, cohort_id))
    if not cohort_student_ids:
        return 0

    item_rows = _paged(
        db, "class_assignment_items", "id, student_id",
        lambda q: q.eq("assignment_id", assignment_id),
    )
    existing_student_ids = {str(r["student_id"]) for r in item_rows if r.get("student_id")}
    return len(cohort_student_ids - existing_student_ids)


class ReturnNotPossible(Exception):
    """Trả bài KHÔNG làm được, và lý do phải nói ra thành lời.

    Mọi ca ở đây đều là "làm thì hỏng chuyện", không phải "hệ thống lỗi" — nên
    chúng thành 4xx kèm nguyên câu, chứ không phải một 500 nuốt lý do.
    """


# Loại bài nộp mà trả bài GIỮ ĐƯỢC. Danh sách này ngắn có lý do, không phải vì
# chưa làm nốt:
#
# Sổ cái tự vá lại từ bằng chứng bền — `assignment_tally` và
# `reconcile_course_items` (bài theo buổi), `reconcile_ledger_from_sessions`
# (Speaking), `reconcile_test_attempts` (Reading/Listening) đều tìm "mục chưa
# nộp mà đã có bằng chứng" rồi đóng dấu lại. Trả bài mà không gỡ được bằng chứng
# thì lần đầu có người mở trang là mục đóng lại, trong vài giây, không một lời
# báo — một cái nút nói dối.
#
# Bài TỰ LUẬN theo buổi gỡ được: bằng chứng là MỘT dòng, và gỡ nó khỏi mục
# (`class_assignment_item_id` = NULL) vẫn giữ nguyên bài em ấy viết để tra lại.
# Speaking/Reading/Listening thì bằng chứng là chính phiên làm bài; gỡ chúng là
# xoá bài em ấy đã làm khỏi mọi mặt đọc, nên đường ấy cần một thiết kế riêng chứ
# không phải một dòng thêm vào danh sách này.
_RETURNABLE_KINDS = {"course_writing"}


def _seed_draft_from_submission(
    db,
    *,
    item_id: str,
    submission_id: Optional[str],
    attempt_no: int,
    next_attempt_no: int,
) -> int:
    """Chép bài trong lượt nộp N trở lại bản nháp của lượt N+1. Trả về số câu đã chép.

    Lấy dòng tự luận gắn với mục có ``attempt_no`` lớn nhất không quá N và đã
    chấm đủ; không có mới lùi về ``submission_id`` (``artifact_id``), vì đường
    vá sổ có thể đã trỏ ``artifact_id`` vào bài lượt 1 trong khi lượt đạt sau
    không ghi đè (Mục 1226 · D-1595).

    Không có gì để chép (lượt nộp rỗng) thì KHÔNG ghi một dòng rỗng: một bản
    nháp trống và không có bản nháp nào dẫn tới cùng một màn hình, mà dòng rỗng
    thì còn giẫm lên bản nháp cũ — thứ duy nhất còn sót lại của em ấy.
    """
    from services.quiz_service._common import _writing_row_is_broken

    candidates = (db.table("course_writing_submissions")
                  .select("id, user_id, bank_id, items, attempt_no")
                  .eq("class_assignment_item_id", item_id)
                  .execute().data) or []
    eligible = []
    for row in candidates:
        try:
            row_no = int(row.get("attempt_no") or 1)
        except (TypeError, ValueError):
            row_no = 1
        if row_no <= attempt_no and not _writing_row_is_broken(row):
            eligible.append((row_no, row))

    sub: Optional[Dict[str, Any]] = None
    if eligible:
        eligible.sort(key=lambda pair: (pair[0], str(pair[1].get("id") or "")))
        sub = eligible[-1][1]
    elif submission_id:
        rows = (db.table("course_writing_submissions")
                .select("id, user_id, bank_id, items, attempt_no")
                .eq("id", submission_id).limit(1).execute().data) or []
        sub = rows[0] if rows else None

    if not sub:
        raise ReturnNotPossible("Không đọc được bài đã nộp — chưa trả bài.")

    answers = {}
    for it in (sub.get("items") or []):
        if not isinstance(it, dict):
            continue
        qid, text = it.get("qid"), it.get("answer")
        if qid and str(text or "").strip():
            answers[str(qid)] = str(text)
    if not answers:
        return 0
    if not (sub.get("user_id") and sub.get("bank_id")):
        raise ReturnNotPossible(
            "Lượt nộp thiếu thông tin học viên/bộ đề — chưa trả bài.")

    db.table("course_writing_drafts").upsert({
        "class_assignment_item_id": item_id,
        "attempt_no": next_attempt_no,
        "user_id": sub["user_id"],
        "bank_id": sub["bank_id"],
        "answers": answers,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }, on_conflict="class_assignment_item_id,attempt_no").execute()
    return len(answers)


def return_item_to_student(
    db,
    *,
    item_id: str,
    clear_score: bool,
    expected_artifact_kind: Optional[str] = None,
    expected_artifact_id: Optional[str] = None,
    expected_submitted_at: Optional[str] = None,
    assignment: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> dict:
    """Trả một mục bài giao tự luận về cho học viên làm tiếp ở lượt N+1.

    Dùng cơ chế lượt toàn bài đang có (`active_section_attempt_no`,
    `section_attempt_pending`, `section_attempt_started_at`) và ghi thêm
    `returned_attempt_no` = N. Không sửa, không xoá dòng nào trong
    `mastery.attempts` và không gỡ bài cũ khỏi mục (Mục 1226 · D-1595).

    THỨ TỰ CÓ CHỦ Ý: kiểm phạm vi (chỉ bài tự luận, không giới hạn giờ, chưa
    có lượt mới đang mở) → rót nháp lượt N+1 (`on_conflict=
    "class_assignment_item_id,attempt_no"`) → một lệnh cập nhật mục so khớp
    cả `submitted_at` lẫn `updated_at` vừa đọc. Hỏng ở bước rót nháp hay bước
    cập nhật thì mục vẫn "đã nộp", giáo viên bấm lại được.
    """
    from services.quiz_service._common import (
        course_required_sections,
        course_section_attempt_no,
    )

    rows = (db.table("class_assignment_items")
            .select("id, state, submitted_at, artifact_kind, artifact_id, "
                    "opened_at, mastery, updated_at, timed_limit_minutes, "
                    "timed_expires_at")
            .eq("id", item_id).limit(1).execute().data) or []
    if not rows:
        raise ReturnNotPossible("Không tìm thấy mục bài giao này.")
    item = rows[0]

    # Chép ra biến TRƯỚC lượt ghi. Lượt ghi bên dưới xoá chính ba ô này khỏi
    # dòng, và đọc lại chúng từ `item` sau đó là đọc một dòng đã bị dọn.
    was_submitted_at = item.get("submitted_at")
    was_updated_at = item.get("updated_at")
    kind = item.get("artifact_kind")
    artifact_id = item.get("artifact_id")
    mastery = dict(item.get("mastery") or {})

    if not was_submitted_at:
        raise ReturnNotPossible("Em này chưa nộp — không có gì để trả.")
    if (
        (expected_artifact_kind is not None and kind != expected_artifact_kind)
        or (expected_artifact_id is not None and str(artifact_id or "") != str(expected_artifact_id))
        or (expected_submitted_at is not None and str(was_submitted_at) != str(expected_submitted_at))
    ):
        raise ReturnNotPossible(
            "Bài nộp của học viên vừa thay đổi. Tải lại bảng rồi trả bài.")
    if kind not in _RETURNABLE_KINDS:
        raise ReturnNotPossible(
            f"Chưa trả được bài dạng “{kind or 'không rõ'}”. Sổ lớp tự dựng lại "
            "lượt nộp ấy từ chính phiên làm bài, nên trả xong nó sẽ tự đóng lại.")

    if assignment is not None:
        try:
            required = course_required_sections(
                assignment, assignment.get("content_id"))
        except Exception:  # noqa: BLE001
            required = []
        if required != ["writing"]:
            raise ReturnNotPossible(
                "Bài này còn phần khác ngoài tự luận nên chưa trả riêng phần "
                "tự luận được.")
        if assignment_timer_state(item, assignment, now=now).get("is_timed"):
            raise ReturnNotPossible(
                "Bài có giới hạn thời gian nên chưa trả lại được. Bạn giao lại "
                "bài này cho học viên.")

    if mastery.get("section_attempt_pending") is True:
        raise ReturnNotPossible(
            "Em này đang làm lượt mới rồi, không cần trả bài.")

    current_no = course_section_attempt_no(item)
    next_no = current_no + 1

    # ── BƯỚC 2: RÓT BÀI CỦA LƯỢT N VÀO NHÁP LƯỢT N+1 ───────────────────────
    restored = _seed_draft_from_submission(
        db,
        item_id=item_id,
        submission_id=artifact_id,
        attempt_no=current_no,
        next_attempt_no=next_no,
    )

    changed_at = (now or datetime.now(timezone.utc)).isoformat()
    next_mastery = {
        **mastery,
        "active_section_attempt_no": next_no,
        "section_attempt_pending": True,
        "section_attempt_started_at": changed_at,
        "returned_attempt_no": current_no,
    }
    patch: Dict[str, Any] = {
        # 'opened' chứ không 'assigned': em ấy ĐÃ mở bài. Và ràng buộc
        # `class_assignment_items_submitted_at_required` cấm giữ 'graded' khi
        # `submitted_at` trống.
        "state": "opened" if item.get("opened_at") else "assigned",
        "submitted_at": None,
        "artifact_kind": None,
        "artifact_id": None,
        "passed_at": None,
        "mastery": next_mastery,
        "updated_at": changed_at,
    }
    if clear_score or assignment is not None:
        patch["score"] = None

    # ── BƯỚC 3: SO SÁNH RỒI ĐỔI CẢ `submitted_at`, `updated_at` VÀ `artifact` ─
    q = (db.table("class_assignment_items").update(patch)
         .eq("id", item_id).eq("submitted_at", was_submitted_at))
    q = (q.is_("updated_at", "null") if was_updated_at is None
         else q.eq("updated_at", was_updated_at))
    if expected_artifact_kind is not None:
        q = q.eq("artifact_kind", expected_artifact_kind)
    if expected_artifact_id is not None:
        q = q.eq("artifact_id", expected_artifact_id)
    res = q.execute()
    if not (res.data or []):
        raise ReturnNotPossible(
            "Mục này vừa đổi ở nơi khác. Tải lại bảng rồi thử lại.")

    logger.info("[class] trả bài item=%s kind=%s artifact=%s attempt=%s->%s "
                "clear_score=%s nháp=%s câu", item_id, kind, artifact_id,
                current_no, next_no, bool(clear_score or assignment is not None),
                restored)
    return {"item_id": item_id, "artifact_kind": kind,
            "artifact_id": artifact_id,
            "score_cleared": bool(clear_score or assignment is not None),
            "attempt_no": next_no,
            "returned_attempt_no": current_no,
            "changed_at": changed_at,
            # Số câu đã rót lại vào nháp — giáo viên cần biết em ấy mở ra sẽ
            # thấy bài cũ hay một trang trắng.
            "draft_restored": restored}


class SubsetNeedsStudentsError(Exception):
    """Bù người nhận cho một bài giao-theo-nhóm mà không nêu ai — 400, không 500.

    "Bù cả lớp" ở đây là thêm đúng những em cố ý không được chọn.
    """


class AssignmentNotFoundError(Exception):
    """Bài giao không tồn tại — 404, không phải 500."""


class EmptyRosterError(Exception):
    """The class has no students, so the give would reach nobody."""


class CourseBankChangedError(Exception):
    """The Course bank changed between admin preflight and atomic creation."""


class ExplanationApprovalError(Exception):
    """The atomic class give rejected its requested explanation approval."""


class LedgerWriteError(Exception):
    """Ghi sổ cái THẤT BẠI — khác hẳn "không có gì để ghi".

    `mark_item_submitted` returns False for a deliberate no-op: the item was
    already recorded, and refusing to touch it is what stops a retry pushing an
    on-time hand-in past its deadline. A database failure used to return False
    too, so every caller read a lost write as "nothing needed doing" and went on
    to present its counts as canonical — the student saw work they had finished
    still sitting under "Cần nộp", and the teacher saw them as not having done
    it. Same value, opposite meanings.
    """


class ItemNotFoundError(Exception):
    """The item does not exist, or does not belong to this user."""


class TaskMismatchError(Exception):
    """The session does not answer the task that was assigned."""


def is_assignment_open(assignment: Dict[str, Any], *, now: Optional[datetime] = None) -> bool:
    """Published, and past its scheduled reveal.

    `publish_at` is the reveal gate from migration 177. Items are created eagerly
    at give time, so without this check a give scheduled for next Monday is
    visible the moment it is created.
    """
    if (assignment.get("status") or "") != "published":
        return False
    publish_at = assignment.get("publish_at")
    if not publish_at:
        return True
    return datetime.fromisoformat(publish_at) <= (now or datetime.now(timezone.utc))


class DeadlinePassedError(Exception):
    """Hạn nộp đã qua — không nhận bài nữa."""


def is_accepting_submissions(assignment: Dict[str, Any], *,
                             now: Optional[datetime] = None) -> bool:
    """Còn nhận bài không: đã mở, VÀ chưa quá hạn.

    Deliberately NOT folded into `is_assignment_open`. That one also decides what
    the student SEES, and a task must stay on their list after the deadline —
    reported as missed. Merging the two would make yesterday's homework silently
    disappear, which reads as "I never had that" rather than "I missed it".

    The cutoff is absolute, at the admin's chosen time: a hand-in recorded after
    `due_at` is refused, not accepted-and-flagged. That is what lets the summary
    table be final the moment the deadline passes — with the old
    accepted-but-late behaviour it could still change hours afterwards.

    Trade-off, stated plainly: a student who starts at 18:58 and finishes at
    19:02 is refused. Blocking only at start cannot prevent that, because nobody
    knows in advance how long an answer will take; accepting it would mean the
    summary is not actually final. The page therefore shows a live countdown and
    stops offering the task well before it lapses.
    """
    if not is_assignment_open(assignment, now=now):
        return False
    due_at = assignment.get("due_at")
    if not due_at:
        return True          # no deadline set — nothing to miss
    parsed = _at(due_at)
    if parsed is None:
        # An unreadable deadline must not silently become "no deadline": that
        # would quietly reopen the very window this gate exists to close.
        logger.warning("[class] unreadable due_at on assignment=%s",
                       assignment.get("id"))
        return False
    return (now or datetime.now(timezone.utc)) <= parsed


def active_exam_assignment_references(
    db, skill: str, content_id: str, *, now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    """Return class gives that would break if an exam paper were withdrawn."""
    if skill not in ("reading", "listening"):
        raise ValueError("skill must be reading or listening")
    rows = _paged(
        db,
        "class_assignments",
        "id,title,status,publish_at,due_at",
        lambda q: q.eq("skill", skill).eq("content_id", str(content_id)),
    )
    at = now or datetime.now(timezone.utc)
    return [row for row in rows if is_accepting_submissions(row, now=at)]


def validate_class_item_for_session(
    db,
    user_id: str,
    item_id: str,
    *,
    session_mode: Optional[str] = None,
    session_part: Optional[int] = None,
    session_topic: Optional[str] = None,
) -> None:
    """Check the caller may answer this item with these parameters. Raises.

    Runs BEFORE the session is created. Rejecting afterwards (stale params, an
    assignment archived between /start and /sessions) still burned one of the
    student's daily session slots on a session they never asked for and cannot
    hand in.

    Ownership alone is not enough: `class_assignment_item_id` arrives in a
    request body alongside a topic/mode/part the caller also chose, so without a
    match check a student can do an easy Part 1 practice, point it at the Part 3
    homework, and have it recorded as the assigned task. Proving the ASSIGNED
    task was done is the ledger's entire value.
    """
    student = (
        db.table("students").select("id, cohort_id").eq("user_id", user_id)
        .limit(1).execute().data
    ) or []
    if not student:
        raise ItemNotFoundError("Tài khoản này chưa gắn với hồ sơ học viên nào")

    owned = (
        db.table("class_assignment_items").select("id, assignment_id")
        .eq("id", item_id).eq("student_id", student[0]["id"])
        .limit(1).execute().data
    ) or []
    if not owned:
        raise ItemNotFoundError("Bài tập không thuộc về học viên này")

    a_rows = (
        db.table("class_assignments").select("*")
        .eq("id", owned[0]["assignment_id"]).limit(1).execute().data
    ) or []
    if not a_rows:
        raise ItemNotFoundError("Không tìm thấy bài giao")
    assignment = a_rows[0]

    if not is_assignment_open(assignment):
        raise TaskMismatchError("Bài tập chưa mở hoặc đã đóng")

    # Hạn nộp là TUYỆT ĐỐI. Checked here, before the work starts, and again when
    # the hand-in is recorded — because how long an answer takes is not knowable
    # in advance, and a gate only at the start cannot keep the summary final.
    if not is_accepting_submissions(assignment):
        raise DeadlinePassedError("Đã quá hạn nộp — bài tập này không còn nhận bài.")

    if not student_is_active_in_cohort(
        db, student[0]["id"], str(assignment.get("cohort_id") or ""),
        student[0].get("cohort_id"),
    ):
        raise TaskMismatchError("Bạn không còn thuộc lớp đã giao bài này")

    # CLASSARCHIVE-0030 FR-004 (Variant A): an archived class takes no new
    # session or attempt for its items. The 409 is an HTTPException on purpose:
    # every caller maps only this module's errors, so it reaches the client as
    # the learner `cohort_archived` body. A legacy inactive class still accepts.
    require_cohort_accepts_work(db, assignment.get("cohort_id"), learner=True)

    cfg = assignment.get("content_config") or {}
    expected_mode = cfg.get("mode") or "practice"
    expected_part = cfg.get("part") or 1
    expected_topic = (cfg.get("topic") or "").strip().casefold()

    if session_mode != expected_mode or int(session_part or 0) != int(expected_part):
        raise TaskMismatchError(
            f"Phiên này không khớp bài được giao (cần {expected_mode}, part {expected_part})."
        )
    # Topic compared case/whitespace-insensitively: it round-trips through the
    # client, and a stray capital must not block a student from handing in.
    if expected_topic and (session_topic or "").strip().casefold() != expected_topic:
        raise TaskMismatchError("Chủ đề của phiên không khớp bài được giao.")


def validate_class_item_for_test(db, user_id: str, item_id: str,
                                 *, skill: str, test_id: str,
                                 resuming: bool = False) -> dict:
    """Check the caller may hand this paper in as that homework. Raises.

    Runs BEFORE the attempt row is written, because the link it authorises is
    what the ledger later trusts: an unchecked `class_item` in a query string
    would let a student stamp any attempt with any item id and have the class
    record it as done.

    The paper has to MATCH too, not just be owned. Ownership alone would let a
    learner open an easy paper, point it at the hard homework, and have the hard
    one marked complete — proving the ASSIGNED work was done is the ledger's
    whole value. Same rule as validate_class_item_for_session, which checks
    mode/part/topic for Speaking.

    When ``resuming=True`` (caller already proved an active in_progress attempt
    owned by this user for this item that has not expired), skips the open,
    deadline, and cohort-membership checks while still requiring ownership, an
    unarchived cohort (spec 0030 FR-004), matching skill, and matching paper.
    """
    student = (
        db.table("students").select("id, cohort_id").eq("user_id", user_id)
        .limit(1).execute().data
    ) or []
    if not student:
        raise ItemNotFoundError("Tài khoản này chưa gắn với hồ sơ học viên nào")

    owned = (
        db.table("class_assignment_items").select("id, assignment_id")
        .eq("id", item_id).eq("student_id", student[0]["id"])
        .limit(1).execute().data
    ) or []
    if not owned:
        raise ItemNotFoundError("Bài tập không thuộc về học viên này")

    a_rows = (
        db.table("class_assignments").select("*")
        .eq("id", owned[0]["assignment_id"]).limit(1).execute().data
    ) or []
    if not a_rows:
        raise ItemNotFoundError("Không tìm thấy bài giao")
    assignment = a_rows[0]

    if not resuming and not is_assignment_open(assignment):
        raise TaskMismatchError("Bài tập chưa mở hoặc đã đóng")

    # Hạn nộp là TUYỆT ĐỐI. Checked here, before the work starts, and again when
    # the hand-in is recorded — because how long an answer takes is not knowable
    # in advance, and a gate only at the start cannot keep the summary final.
    if not resuming and not is_accepting_submissions(assignment):
        raise DeadlinePassedError("Đã quá hạn nộp — bài tập này không còn nhận bài.")

    if not resuming and not student_is_active_in_cohort(
        db, student[0]["id"], str(assignment.get("cohort_id") or ""),
        student[0].get("cohort_id"),
    ):
        raise TaskMismatchError("Bạn không còn thuộc lớp đã giao bài này")

    # CLASSARCHIVE-0030 FR-004 (Variant A): an archived class takes no new
    # session or attempt for its items. The 409 is an HTTPException on purpose:
    # every caller maps only this module's errors, so it reaches the client as
    # the learner `cohort_archived` body. A legacy inactive class still accepts.
    require_cohort_accepts_work(db, assignment.get("cohort_id"), learner=True)

    if assignment.get("skill") != skill:
        raise TaskMismatchError("Bài tập này không phải bài của kỹ năng đang làm.")

    if str(assignment.get("content_id") or "") != str(test_id):
        raise TaskMismatchError("Đề đang làm không phải đề được giao.")
    return assignment


def attach_session_to_class_item(db, session_id: str, user_id: str, item_id: str) -> bool:
    """Write the link through fn_bind_session_to_class_item (mig 179).

    The Python validation above runs BEFORE the session is created, so a
    rejection never burns a daily slot — but between that check and this write
    the assignment can be archived. The RPC re-reads ownership and open-state
    under a row lock in the same transaction as the UPDATE, so the link cannot be
    written for a task that has already closed.

    False means "not linked" for any reason; the caller removes the session it
    just created rather than returning one that can never be handed in.
    """
    rows = db.rpc("fn_bind_session_to_class_item", {
        "p_session_id": session_id,
        "p_item_id":    item_id,
        "p_user_id":    user_id,
    }).execute().data
    # RPC trả boolean. `bool([False])` là True ⇒ lời từ chối bị đọc thành "đã
    # gắn" (báo cáo săn lỗi #54). Chỉ True thật mới là đã gắn.
    return rows is True or rows == [True]


# Reading/Listening have no completion hook of their own: the student submits on
# the test page, which knows nothing about class assignments. Their hand-in is
# therefore detected here, from the attempt row, the same way a failed Speaking
# write is repaired. Keyed by user_id, so it needs the student→user mapping.
_TEST_ARTIFACTS = {
    "reading":   ("reading_test_attempts",   "reading_attempt"),
    "listening": ("listening_test_attempts", "listening_attempt"),
}


def _at(value: Optional[str]) -> Optional[datetime]:
    """Parse a timestamp into an AWARE instant, or None.

    Naive values are read as UTC rather than left naive: a naive/aware pair
    raises TypeError on comparison, which here would turn one odd row into a
    500 for the whole class page.
    """
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        logger.warning("[class] unparseable timestamp %r", value)
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def assignment_timer_state(
    item: Optional[Dict[str, Any]], assignment: Optional[Dict[str, Any]],
    *, now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Derive a Course timer from the assignment snapshot and ``opened_at``.

    The browser never supplies either boundary: the admin's limit is stored in
    ``content_config`` and the per-student start is the existing ledger fact.
    """
    cfg = (assignment or {}).get("content_config") or {}
    started = _at((item or {}).get("opened_at"))
    snapshot_limit = (item or {}).get("timed_limit_minutes")
    snapshot_expires = _at((item or {}).get("timed_expires_at"))
    # Migration 280 snapshots the duration and effective cutoff in the same
    # row transition that sets opened_at. Prefer those immutable values once
    # the clock has started; the config fallback keeps rolling deploys and
    # pre-migration fixtures readable until the backfill is visible everywhere.
    raw = (snapshot_limit if started is not None and snapshot_limit is not None
           else cfg.get("time_limit_minutes"))
    if raw is None:
        return {
            "is_timed": False, "time_limit_minutes": None,
            "started_at": None, "expires_at": None,
            "time_remaining_seconds": None, "is_expired": False,
        }
    if isinstance(raw, bool):
        limit = 0
    else:
        try:
            limit = int(raw)
        except (TypeError, ValueError):
            limit = 0
    if not 1 <= limit <= MAX_COURSE_TIME_LIMIT_MINUTES:
        current = now or datetime.now(timezone.utc)
        return {
            "is_timed": True, "time_limit_minutes": limit or None,
            "started_at": None, "expires_at": None,
            "time_remaining_seconds": 0, "is_expired": True,
            "sampled_at": current.isoformat(), "invalid": True,
        }

    current = now or datetime.now(timezone.utc)
    if started is None:
        return {
            "is_timed": True, "time_limit_minutes": limit,
            "started_at": None, "expires_at": None,
            "time_remaining_seconds": limit * 60, "is_expired": False,
            "sampled_at": current.isoformat(),
        }
    configured_expires = started + timedelta(minutes=limit)
    # A class deadline is an equally canonical boundary.  When a learner opens
    # a 60-minute assessment ten minutes before ``due_at``, the effective clock
    # is ten minutes — never an hour that silently extends the assignment.
    due = _at((assignment or {}).get("due_at"))
    expires = snapshot_expires or (
        min(configured_expires, due) if due is not None else configured_expires
    )
    return {
        "is_timed": True, "time_limit_minutes": limit,
        "started_at": started.isoformat(), "expires_at": expires.isoformat(),
        "time_remaining_seconds": max(0, int((expires - current).total_seconds())),
        "is_expired": expires <= current, "sampled_at": current.isoformat(),
    }


def _archived_class_by_item(db, assignments: List[Dict[str, Any]],
                            items: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """``{item_id: class row}`` for the pending items whose class is archived.

    The class comes from the assignment rows the caller already holds; an
    assignment row without ``cohort_id`` is read. A DB error propagates: the
    reconcilers' callers log it and the repair waits for the next read, so a
    failed read never credits a hand-in to an archived class.
    """
    cohort_of: Dict[str, Optional[str]] = {
        a["id"]: a.get("cohort_id") for a in assignments if a.get("id")
    }
    unknown = [aid for aid in dict.fromkeys(i.get("assignment_id") for i in items)
               if aid and not cohort_of.get(aid)]
    for chunk in (unknown[i:i + _ID_CHUNK] for i in range(0, len(unknown), _ID_CHUNK)):
        for a in _paged(db, "class_assignments", "id, cohort_id",
                        lambda q, c=chunk: q.in_("id", c)):
            cohort_of[a["id"]] = a.get("cohort_id")
    archived = archived_cohort_rows(db, (cohort_of.get(i.get("assignment_id")) for i in items))
    if not archived:
        return {}
    return {i["id"]: archived[str(cohort_of[i["assignment_id"]])] for i in items
            if str(cohort_of.get(i.get("assignment_id"))) in archived}


def test_attempt_handins(db, assignments: List[Dict[str, Any]],
                         items: Optional[List[Dict[str, Any]]] = None, *,
                         student_id: Optional[str] = None) -> Dict[str, Dict[str, Any]]:
    """The Reading/Listening hand-ins the ledger repair would record, without
    writing: ``{item_id: {attempt, when, artifact_kind}}``. Every rule of the
    repair is here (the attempt's item link, the earliest submitted attempt,
    a Listening Skill Drill's required dictation, the deadline, the class
    archive), so a read-only caller (the learner directory) and the repair
    decide the same way. ``items`` (``{id, assignment_id}`` rows with an empty
    ledger) narrows the read to those items; by default every empty item of
    ``assignments`` is read, optionally scoped to one student. A DB error propagates.
    """
    from services.listening_drill_homework import completed_at, drill_config, evidence_by_item

    drill_by_assignment = {a["id"]: a for a in assignments if drill_config(a) is not None}
    item_ids = []
    seen = set()
    for a in assignments:
        if a.get("skill") in _TEST_ARTIFACTS and a.get("id") not in seen:
            seen.add(a["id"])
            item_ids.append(a["id"])
    if not item_ids:
        return {}

    if items is None:
        def pending_items(query, assignment_ids):
            query = query.in_("assignment_id", assignment_ids).is_("submitted_at", "null")
            if student_id is not None:
                query = query.eq("student_id", student_id)
            return query

        items = []
        for chunk in (item_ids[i:i + _ID_CHUNK]
                      for i in range(0, len(item_ids), _ID_CHUNK)):
            items.extend(_paged(
                db, "class_assignment_items", "id, assignment_id",
                lambda q, c=chunk: pending_items(q, c),
            ))
    else:
        wanted = set(item_ids)
        items = [i for i in items if i.get("assignment_id") in wanted]
    if not items:
        return {}

    drill_by_item = {i["id"]: drill_by_assignment[i["assignment_id"]]
                     for i in items if i["assignment_id"] in drill_by_assignment}
    dictation_by_item = evidence_by_item(db, [
        item_id for item_id, a in drill_by_item.items() if drill_config(a).get("dictation_required")
    ])
    pending = {i["id"] for i in items}
    ids = list(pending)
    due_of_assignment = {a["id"]: _at(a.get("due_at")) for a in assignments}
    due_by_item = {i["id"]: due_of_assignment.get(i["assignment_id"]) for i in items}
    archived_by_item = _archived_class_by_item(db, assignments, items)
    found: Dict[str, Dict[str, Any]] = {}

    for skill, (table, artifact_kind) in _TEST_ARTIFACTS.items():
        attempts: List[Dict[str, Any]] = []
        for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
            attempts.extend(_paged(
                db, table,
                "id, class_assignment_item_id, submitted_at, band_estimate",
                lambda q, c=chunk: q.in_("class_assignment_item_id", c)
                                    .eq("status", "submitted"),
            ))

        # EARLIEST submitted attempt per item. The test pages allow a retake, so
        # one item can carry several — and a retake must not overwrite the
        # hand-in that actually met the deadline.
        best: Dict[str, Dict[str, Any]] = {}
        for at in attempts:
            key = at.get("class_assignment_item_id")
            when = at.get("submitted_at")
            if not key or not when:
                continue
            cur = best.get(key)
            if cur is None or when < cur["submitted_at"]:
                best[key] = at

        for item_id, at in best.items():
            when_value = at["submitted_at"]
            if item_id in drill_by_item:
                when_value = completed_at(drill_by_item[item_id], when_value, dictation_by_item.get(item_id, []))
                if not when_value:
                    continue
            # HẠN NỘP LÀ TUYỆT ĐỐI, KỂ CẢ Ở ĐƯỜNG VÁ SỔ. Nếu không, chốt kia chỉ
            # là một cái cổng mở hé: em ấy bắt đầu trước hạn, nộp sau hạn, và
            # lần đọc tiếp theo của giáo viên sẽ ghi nhận giúp. Bảng tổng kết
            # đứng yên được là nhờ CẢ hai chỗ cùng từ chối.
            due = due_by_item.get(item_id)
            submitted = _at(when_value)
            if due and submitted and submitted > due:
                logger.info("[class] repair skipped, past deadline item=%s", item_id)
                continue
            # CLASSARCHIVE-0030 FR-004: no credit for a hand-in at or after the
            # archive. The submit route refuses it up front; this covers a
            # submit racing the archive (337 guards only INSERT, and this is
            # an UPDATE of the item).
            if cohort_archived_by(archived_by_item.get(item_id), at.get("submitted_at")):
                logger.info("[class] repair skipped, class archived item=%s", item_id)
                continue
            found.setdefault(item_id, {"attempt": at, "when": when_value, "artifact_kind": artifact_kind})
    return found


def reconcile_test_attempts(db, assignments: List[Dict[str, Any]], *,
                            student_id: Optional[str] = None) -> int:
    """Repair Reading/Listening hand-ins whose ledger write failed.

    Reading and Listening have no completion hook of their own the way Speaking
    does — the test page submits, and the write into `class_assignment_items`
    is best-effort. This is the repair pass, and it runs on read.

    WHICH ATTEMPT BELONGS TO WHICH GIVE IS NOT DECIDED HERE. The attempt row
    carries `class_assignment_item_id`, stamped when the student opened the task
    from their class page (mig 181). This function follows that link; it never
    infers ownership from timing, from the paper, or from who the student is.

    That distinction is the whole point. The inference version had to answer
    "when was it given, when was it revealed, was it archived and reopened, has
    the student since changed class, was the same paper given twice, which give
    claims this attempt" — and every answer was another way to be wrong. The
    link answers all of them at once, and answers them at the moment the student
    actually started the work.

    Idempotent: `mark_item_submitted` only writes while `submitted_at IS NULL`.
    """
    fixed = 0
    repair_scope = {"student_id": student_id} if student_id is not None else {}
    for item_id, hit in test_attempt_handins(db, assignments, **repair_scope).items():
        at, when_value, artifact_kind = hit["attempt"], hit["when"], hit["artifact_kind"]
        when = _at(when_value)
        if when is None:
            # Stamp nothing rather than stamping now: "now" would make a
            # hand-in that met the deadline read as late. `now=None` used to
            # fall through to now() inside mark_item_submitted (báo cáo săn lỗi
            # #56); leave the item for a later pass instead.
            logger.warning("[class] unreadable hand-in time item=%s", item_id)
            continue
        if mark_item_submitted(
            db, item_id=item_id, artifact_kind=artifact_kind,
            artifact_id=at["id"], score=at.get("band_estimate"), now=when, **repair_scope,
        ):
            fixed += 1

    if fixed:
        logger.info("[class] recorded %s test hand-in(s) from attempts", fixed)
    return fixed



def speaking_session_handins(
    db,
    assignments: List[Dict[str, Any]],
    pending_items: List[Dict[str, Any]],
) -> Dict[str, Dict[str, Any]]:
    """Read-only evidence lookup for unrecorded Speaking hand-ins (Mục 919 · D-1191).

    Returns ``{item_id: {"session_id": str, "when": datetime | None, "score": Any}}``.
    Queries ``sessions`` ONLY when at least one pending item belongs to an eligible
    Speaking assignment. Preserves all four hand-in rules:
      1. Earliest completed session wins (ties keep first seen).
      2. A session completed after ``due_at`` is ignored.
      3. When ``due_at`` is set and ``completed_at`` is missing/unreadable, ignored.
      4. When the class was archived at or before completion, ignored.
    When ``completed_at`` is missing/unreadable on a no-deadline assignment, returns
    ``when: None`` so the write path can keep its legacy fallback while the learner
    read path skips it (never inventing ``now()`` on reads).
    """
    if not pending_items:
        return {}
    non_speaking_ids = {
        a["id"] for a in assignments if a.get("skill") not in (None, "speaking")
    }
    pending = [
        it for it in pending_items
        if not it.get("submitted_at") and it.get("assignment_id") not in non_speaking_ids
    ]
    if not pending:
        return {}
    speaking_rows = [a for a in assignments if a.get("skill") in (None, "speaking")]
    due_of_assignment = {a["id"]: _at(a.get("due_at")) for a in speaking_rows}

    due_by_item = {it["id"]: due_of_assignment.get(it.get("assignment_id")) for it in pending}
    archived_by_item = _archived_class_by_item(db, speaking_rows, pending)
    pending_ids = [it["id"] for it in pending]
    sessions: List[Dict[str, Any]] = []
    for chunk in (pending_ids[i:i + _ID_CHUNK] for i in range(0, len(pending_ids), _ID_CHUNK)):
        sessions.extend(_paged(
            db, "sessions", "id, class_assignment_item_id, overall_band, status, completed_at",
            lambda q, c=chunk: q.in_("class_assignment_item_id", c).eq("status", "completed"),
        ))

    # One item can have several completed sessions (the start endpoint allows a
    # retry). `_paged` orders by id — a UUID — so keep the earliest completion.
    def _completed_key(row):
        return _at(row.get("completed_at"))

    earliest: Dict[str, Dict[str, Any]] = {}
    for s in sessions:
        item_id = s.get("class_assignment_item_id")
        if not item_id:
            continue
        prev = earliest.get(item_id)
        if prev is None:
            earliest[item_id] = s
            continue
        cur_k, prev_k = _completed_key(s), _completed_key(prev)
        # A row with a real timestamp always beats one without.
        if cur_k is not None and (prev_k is None or cur_k < prev_k):
            earliest[item_id] = s

    out: Dict[str, Dict[str, Any]] = {}
    for item_id, s in earliest.items():
        completed_at = s.get("completed_at")
        # `_at` đọc giờ thiếu múi giờ là UTC: so naive với `due` (aware) từng
        # ném TypeError và làm hỏng cả trang lớp (báo cáo săn lỗi #64).
        submitted_at = _at(completed_at)
        due = due_by_item.get(item_id)
        if due and submitted_at is None:
            # Không biết giờ nộp thì không xét được hạn; ghi "now" có thể biến
            # bài nộp đúng hạn thành trễ. Để lượt sau.
            logger.warning("[class] repair skipped, unreadable completed_at session=%s",
                           s["id"])
            continue
        if due and submitted_at > due:
            logger.info("[class] repair skipped, past deadline item=%s", item_id)
            continue
        # CLASSARCHIVE-0030 FR-004, the rule of `_record_class_submission`: no
        # credit for a session completed at or after the archive.
        if cohort_archived_by(archived_by_item.get(item_id), completed_at):
            logger.info("[class] repair skipped, class archived item=%s", item_id)
            continue
        out[item_id] = {
            "session_id": s["id"],
            "when": submitted_at,
            "score": s.get("overall_band"),
        }
    return out


def reconcile_ledger_from_sessions(db, assignment_ids: List[str]) -> int:
    """Repair hand-ins whose ledger write failed. Returns how many were fixed.

    PATCH /sessions/{id}/complete records the hand-in best-effort, and the
    practice page sends that request once and redirects on 200 — so a transient
    failure there has no retry trigger from the client, and the teacher would see
    completed homework as never submitted, permanently.

    The session itself is the durable evidence: it carries
    `class_assignment_item_id` and status='completed'. Reconciling from it is
    cheaper and more reliable than an outbox, and it runs when the admin opens
    the assignment list — precisely when the wrong number would otherwise be
    read. Uses the same idempotent writer, so an already-recorded hand-in keeps
    its original submitted_at.
    """
    if not assignment_ids:
        return 0

    # BOTH queries page. A class giving one task a day reaches the ~1000-row cap
    # within a couple of months, and past that the un-repaired hand-ins are
    # exactly the ones outside the returned page — silently never fixed, while
    # the admin keeps seeing them as missing. (Codex review round 3: the same cap
    # this module guards against everywhere else, missed in the function written
    # to repair a different bug.)
    items: List[Dict[str, Any]] = []
    for a_chunk in (assignment_ids[i:i + _ID_CHUNK]
                    for i in range(0, len(assignment_ids), _ID_CHUNK)):
        items.extend(_paged(
            db, "class_assignment_items", "id, assignment_id",
            lambda q, c=a_chunk: q.in_("assignment_id", c).is_("submitted_at", "null"),
        ))
    if not items:
        return 0

    assignment_rows: List[Dict[str, Any]] = []
    for a_chunk in (assignment_ids[i:i + _ID_CHUNK]
                    for i in range(0, len(assignment_ids), _ID_CHUNK)):
        assignment_rows.extend(_paged(
            db, "class_assignments", "id, due_at, cohort_id",
            lambda q, c=a_chunk: q.in_("id", c),
        ))

    handins = speaking_session_handins(db, assignment_rows, items)
    fixed = 0
    for item_id, hit in handins.items():
        if mark_item_submitted(
            db,
            item_id=item_id,
            artifact_kind="session",
            artifact_id=hit["session_id"],
            score=hit["score"],
            now=hit["when"],
        ):
            fixed += 1
    if fixed:
        logger.info("[class] reconciled %s hand-in(s) from completed sessions", fixed)
    return fixed


def sync_class_item_score(db, session_id: str) -> bool:
    """Push a session's current band onto its class-assignment item, if it has one.

    `mark_item_submitted` deliberately refuses to touch an item once
    `submitted_at` is set — that guard is what stops a retry from moving the
    hand-in time and turning an on-time submission late. But it also means the
    SCORE freezes at whatever the band was the moment the work was recorded.

    Three paths change `sessions.overall_band` afterwards:
      * update_session_bands() after pronunciation scoring (routers/pronunciation)
      * admin regrade of a single response          (routers/admin)
      * admin regrade of a whole session            (routers/admin)

    None of them went near the ledger, so a student whose band was adjusted saw
    the old number in /api/class/my-assignments indefinitely. This writes ONLY
    the score, leaving submitted_at — and therefore the late/on-time verdict —
    exactly as it was.

    Best-effort: a stale score must never break regrading or pronunciation.
    """
    try:
        rows = (
            db.table("sessions")
            .select("id, class_assignment_item_id, overall_band")
            .eq("id", session_id).limit(1).execute().data
        ) or []
        if not rows:
            return False
        s = rows[0]
        item_id = s.get("class_assignment_item_id")
        if not item_id or s.get("overall_band") is None:
            return False

        r = (
            db.table("class_assignment_items")
            .update({"score": s["overall_band"]})
            .eq("id", item_id)
            # …and ONLY when this session is the recorded attempt.
            #
            # An item can have several linked sessions: /start lets a student try
            # again, and each attempt carries the same item id. Matching on the
            # item alone meant regrading — or pronunciation-scoring — any LATER
            # retry rewrote the ledger score, while artifact_id still pointed at
            # the original submission. The number and the thing it claims to
            # describe would then disagree, which is worse than a stale score.
            .eq("artifact_kind", "session")
            .eq("artifact_id", session_id)
            .not_.is_("submitted_at", "null")   # only an already-recorded hand-in
            .execute()
        )
        return bool(r.data)
    except Exception as exc:
        logger.warning("[class] score sync failed session=%s: %s", session_id, exc)
        return False
