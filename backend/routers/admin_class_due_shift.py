"""routers/admin_class_due_shift.py — bulk due-date shift for a class (Mục 1397 · D-1858).

Two endpoints mounted under ``/admin/cohorts`` without modifying existing routes:
- ``POST /admin/cohorts/{cohort_id}/due-shift/preview``
- ``POST /admin/cohorts/{cohort_id}/due-shift``

Class assignments reuse ``change_assignment_due_at`` verbatim (same conflict,
timed-lock and rewrite-confirmation guards). Writing assignments filter every
update by the exact row IDs of each deadline bucket plus ``cohort_id``, active
``status``, and expected ``deadline`` so shifting a 3/2 student to 10/2 never
double-shifts them when the 10/2 bucket runs.
"""

from __future__ import annotations

import asyncio
import logging
from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Literal, Optional

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, Field

from database import supabase_admin
from routers.admin import require_admin
from services.class_assignment_service import (
    CLASS_TZ,
    DueChangeRefused,
    _ID_CHUNK,
    _at,
    _paged,
    change_assignment_due_at,
    log_class_action,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/cohorts", tags=["admin", "class-assignments"])

MAX_DUE_SHIFT_ITEMS = 20
_MIN_SHIFT_DAYS = 1
_MAX_SHIFT_DAYS = 60
_WRITING_ACTIVE_STATUSES = ("pending", "in_progress")
_NEEDS_CONFIRM_REASON = "Bài vừa quá hạn. Mở Đổi hạn để dời riêng."
_CLOSED_REASON = "Bài đã đóng nên giữ hạn cũ."
_TIMED_LOCKED_REASON = (
    "Không thể đổi hạn của bài kiểm tra có giới hạn thời gian sau khi học viên đã bắt đầu."
)


class DueShiftPreviewRequest(BaseModel):
    shift_days: int = Field(ge=_MIN_SHIFT_DAYS, le=_MAX_SHIFT_DAYS)
    from_date: str
    to_date: str


class WritingShiftRowInput(BaseModel):
    id: str
    previous_due_at: str
    new_due_at: str


class DueShiftItemInput(BaseModel):
    kind: Literal["class", "writing"]
    id: str
    title: Optional[str] = None
    previous_due_at: Optional[str] = None
    new_due_at: Optional[str] = None
    rows: Optional[list[WritingShiftRowInput]] = None


class DueShiftRequest(BaseModel):
    shift_days: int = Field(ge=_MIN_SHIFT_DAYS, le=_MAX_SHIFT_DAYS)
    items: list[DueShiftItemInput] = Field(min_length=1)


def _require_cohort(cohort_id: str) -> dict[str, Any]:
    rows = (
        supabase_admin.table("cohorts")
        .select("id, name")
        .eq("id", cohort_id)
        .limit(1)
        .execute()
        .data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy lớp")
    return rows[0]


def _parse_iso_date(raw: str) -> date:
    try:
        return date.fromisoformat(str(raw).strip())
    except ValueError as exc:
        raise HTTPException(422, "Ngày không hợp lệ (cần dạng YYYY-MM-DD).") from exc


def _shift_iso(raw: str, shift_days: int) -> tuple[datetime, str]:
    dt = _at(raw)
    if dt is None:
        raise ValueError("Mốc hạn không hợp lệ.")
    shifted = dt.astimezone(CLASS_TZ) + timedelta(days=shift_days)
    return shifted, shifted.isoformat()


def _in_date_window(due_raw: Optional[str], start_d: date, end_d: date, now_dt: datetime) -> Optional[datetime]:
    dt = _at(due_raw)
    if dt is None or dt <= now_dt:
        return None
    vn_date = dt.astimezone(CLASS_TZ).date()
    if vn_date < start_d or vn_date > end_d:
        return None
    return dt


def _writing_title(row: dict[str, Any]) -> str:
    name = str(row.get("name") or "").strip()
    if name:
        return name
    prompt = row.get("writing_prompts")
    if isinstance(prompt, dict):
        title = str(prompt.get("title") or "").strip()
        if title:
            return title
    return "Bài Writing"


def _timed_course_opened_ids(db, assignment_ids: list[str]) -> set[str]:
    opened: set[str] = set()
    for i in range(0, len(assignment_ids), _ID_CHUNK):
        chunk = assignment_ids[i : i + _ID_CHUNK]
        for row in _paged(
            db,
            "class_assignment_items",
            "id, assignment_id, opened_at",
            lambda q, ids=chunk: q.in_("assignment_id", ids).not_.is_("opened_at", "null"),
        ):
            aid = row.get("assignment_id")
            if aid:
                opened.add(str(aid))
    return opened


def _preview_due_shift_sync(
    cohort_id: str,
    body: DueShiftPreviewRequest,
    *,
    now: Optional[datetime] = None,
) -> dict[str, Any]:
    _require_cohort(cohort_id)
    start_d = _parse_iso_date(body.from_date)
    end_d = _parse_iso_date(body.to_date)
    if start_d > end_d:
        raise HTTPException(422, "Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.")

    now_dt = now or datetime.now(timezone.utc)
    # Loose UTC query bounds around VN calendar dates (1-day padding either side);
    # exact Vietnam-date filtering happens below with `_in_date_window`.
    utc_start = datetime.combine(start_d - timedelta(days=1), time.min, tzinfo=timezone.utc).isoformat()
    utc_end = datetime.combine(end_d + timedelta(days=1), time.max, tzinfo=timezone.utc).isoformat()

    class_rows = _paged(
        supabase_admin,
        "class_assignments",
        "id, cohort_id, due_at, status, title, skill, recipient_scope, content_config",
        lambda q: (
            q.eq("cohort_id", cohort_id)
            .eq("status", "published")
            .not_.is_("due_at", "null")
            .gte("due_at", utc_start)
            .lte("due_at", utc_end)
        ),
    )

    candidate_class: list[tuple[dict[str, Any], datetime]] = []
    timed_ids: list[str] = []
    for row in class_rows:
        dt = _in_date_window(row.get("due_at"), start_d, end_d, now_dt)
        if dt is None:
            continue
        candidate_class.append((row, dt))
        cfg = row.get("content_config") or {}
        if (
            row.get("skill") == "course"
            and isinstance(cfg, dict)
            and cfg.get("time_limit_minutes") is not None
        ):
            timed_ids.append(str(row["id"]))

    timed_opened = _timed_course_opened_ids(supabase_admin, timed_ids) if timed_ids else set()

    items: list[dict[str, Any]] = []
    for row, dt in candidate_class:
        aid = str(row["id"])
        _, new_iso = _shift_iso(str(row["due_at"]), body.shift_days)
        locked = aid in timed_opened
        items.append({
            "kind": "class",
            "id": aid,
            "title": str(row.get("title") or "Bài giao"),
            "skill": str(row.get("skill") or ""),
            "previous_due_at": str(row["due_at"]),
            "new_due_at": new_iso,
            "min_previous_due_at": str(row["due_at"]),
            "max_previous_due_at": str(row["due_at"]),
            "mixed_deadlines": False,
            "student_count": None,
            "outside_window_count": 0,
            "can_shift": not locked,
            "reason": _TIMED_LOCKED_REASON if locked else None,
            "rows": None,
            "_sort_dt": dt,
        })

    writing_rows = _paged(
        supabase_admin,
        "writing_assignments",
        "id, cohort_id, assignment_group_id, name, status, deadline, writing_prompts(title)",
        lambda q: (
            q.eq("cohort_id", cohort_id)
            .in_("status", list(_WRITING_ACTIVE_STATUSES))
            .not_.is_("deadline", "null")
            .gte("deadline", utc_start)
            .lte("deadline", utc_end)
        ),
    )

    # Group rows with an `assignment_group_id`; rows with NULL group stay separate items.
    grouped_writing: dict[str, list[tuple[dict[str, Any], datetime]]] = defaultdict(list)
    for row in writing_rows:
        dt = _in_date_window(row.get("deadline"), start_d, end_d, now_dt)
        if dt is None:
            continue
        gid = row.get("assignment_group_id")
        key = f"g:{gid}" if gid else f"r:{row['id']}"
        grouped_writing[key].append((row, dt))

    outside_counts: dict[str, int] = defaultdict(int)
    writing_group_ids = [
        key[2:] for key in grouped_writing if key.startswith("g:")
    ]
    for i in range(0, len(writing_group_ids), _ID_CHUNK):
        chunk = writing_group_ids[i : i + _ID_CHUNK]
        all_group_rows = _paged(
            supabase_admin,
            "writing_assignments",
            "id, cohort_id, assignment_group_id, status, deadline",
            lambda q, gids=chunk: (
                q.eq("cohort_id", cohort_id)
                .in_("assignment_group_id", gids)
                .in_("status", list(_WRITING_ACTIVE_STATUSES))
                .not_.is_("deadline", "null")
            ),
        )
        for row in all_group_rows:
            dt = _at(row.get("deadline"))
            if dt is None:
                continue
            vn_date = dt.astimezone(CLASS_TZ).date()
            if vn_date < start_d or vn_date > end_d:
                gid = row.get("assignment_group_id")
                if gid:
                    outside_counts[str(gid)] += 1

    for key, entries in grouped_writing.items():
        first_row = entries[0][0]
        is_group = key.startswith("g:")
        item_id = str(first_row["assignment_group_id"] if is_group else first_row["id"])
        entries.sort(key=lambda pair: (pair[1], str(pair[0]["id"])))
        dts = [pair[1] for pair in entries]
        min_dt = dts[0]
        max_dt = dts[-1]
        distinct_instants = {dt.astimezone(timezone.utc) for dt in dts}
        mixed = len(distinct_instants) > 1
        row_payloads = []
        for row, _ in entries:
            old_raw = str(row["deadline"])
            _, new_iso = _shift_iso(old_raw, body.shift_days)
            row_payloads.append({
                "id": str(row["id"]),
                "previous_due_at": old_raw,
                "new_due_at": new_iso,
            })
        items.append({
            "kind": "writing",
            "id": item_id,
            "title": _writing_title(first_row),
            "skill": "writing",
            "previous_due_at": None if mixed else str(first_row["deadline"]),
            "new_due_at": None if mixed else row_payloads[0]["new_due_at"],
            "min_previous_due_at": min_dt.astimezone(CLASS_TZ).isoformat(),
            "max_previous_due_at": max_dt.astimezone(CLASS_TZ).isoformat(),
            "mixed_deadlines": mixed,
            "student_count": len(entries),
            "outside_window_count": outside_counts.get(item_id, 0) if is_group else 0,
            "can_shift": True,
            "reason": None,
            "rows": row_payloads,
            "_sort_dt": min_dt,
        })

    items.sort(key=lambda entry: (entry["_sort_dt"], entry["title"].lower(), entry["id"]))
    for entry in items:
        entry.pop("_sort_dt", None)

    total_count = len(items)
    return {
        "cohort_id": cohort_id,
        "shift_days": body.shift_days,
        "from_date": start_d.isoformat(),
        "to_date": end_d.isoformat(),
        "items": items,
        "total_count": total_count,
        "max_items": MAX_DUE_SHIFT_ITEMS,
        "too_many": total_count > MAX_DUE_SHIFT_ITEMS,
    }


def _validate_shift_pair(old_raw: Optional[str], new_raw: Optional[str], shift_days: int) -> tuple[datetime, str]:
    old_dt = _at(old_raw)
    new_dt = _at(new_raw)
    if old_dt is None or new_dt is None:
        raise HTTPException(422, "Mốc hạn không hợp lệ.")
    expected_dt = old_dt + timedelta(days=shift_days)
    if new_dt != expected_dt:
        raise HTTPException(
            422,
            "Hạn mới không khớp với hạn cũ cộng số ngày dời.",
        )
    return expected_dt, expected_dt.astimezone(CLASS_TZ).isoformat()


def _read_current_class_due_at(db, cohort_id: str, assignment_id: str) -> Optional[str]:
    rows = (
        db.table("class_assignments")
        .select("due_at")
        .eq("id", assignment_id)
        .eq("cohort_id", cohort_id)
        .limit(1)
        .execute()
        .data
    ) or []
    return rows[0].get("due_at") if rows else None


def _class_item_held_reason(db, cohort_id: str, item: DueShiftItemInput) -> Optional[str]:
    """Why an item that the preview offered must keep its deadline now.

    Between the preview and the click the assignment may have been closed or
    have passed its deadline (a tab left open overnight).
    ``change_assignment_due_at`` checks neither. A row whose deadline already
    differs is left to its conflict check, so a resend still reads "đã dời".
    """
    rows = (
        db.table("class_assignments")
        .select("due_at, status")
        .eq("id", item.id)
        .eq("cohort_id", cohort_id)
        .limit(1)
        .execute()
        .data
    ) or []
    if not rows or _at(rows[0].get("due_at")) != _at(item.previous_due_at):
        return None
    if rows[0].get("status") != "published":
        return _CLOSED_REASON
    if _at(item.previous_due_at) <= datetime.now(timezone.utc):
        return _NEEDS_CONFIRM_REASON
    return None


def _shift_class_item(
    db,
    *,
    cohort_id: str,
    item: DueShiftItemInput,
    shift_days: int,
    actor: dict[str, Any],
) -> dict[str, Any]:
    title = item.title or "Bài giao"
    _, expected_new_iso = _validate_shift_pair(item.previous_due_at, item.new_due_at, shift_days)
    try:
        held_reason = _class_item_held_reason(db, cohort_id, item)
        if held_reason:
            return {
                "kind": "class",
                "id": item.id,
                "title": title,
                "status": "not_shifted",
                "already_shifted": False,
                "previous_due_at": item.previous_due_at,
                "new_due_at": expected_new_iso,
                "reason": held_reason,
                "audit_logged": None,
            }
        out = change_assignment_due_at(
            db,
            assignment_id=item.id,
            cohort_id=cohort_id,
            new_due_at=expected_new_iso,
            expected_due_at=item.previous_due_at,
        )
    except DueChangeRefused as exc:
        payload = exc.payload or {}
        if payload.get("conflict"):
            current_due = payload.get("current_due_at")
            if current_due is None:
                try:
                    current_due = _read_current_class_due_at(db, cohort_id, item.id)
                except Exception:  # noqa: BLE001
                    current_due = None
            if current_due is not None and _at(current_due) == _at(expected_new_iso):
                return {
                    "kind": "class",
                    "id": item.id,
                    "title": title,
                    "status": "shifted",
                    "already_shifted": True,
                    "previous_due_at": item.previous_due_at,
                    "new_due_at": expected_new_iso,
                    "reason": None,
                    "audit_logged": True,
                }
            if current_due is not None:
                return {
                    "kind": "class",
                    "id": item.id,
                    "title": title,
                    "status": "not_shifted",
                    "already_shifted": False,
                    "previous_due_at": item.previous_due_at,
                    "new_due_at": expected_new_iso,
                    "current_due_at": current_due,
                    "reason": "Hạn đã đổi ở nơi khác. Hãy xem trước lại.",
                    "audit_logged": None,
                }
            return {
                "kind": "class",
                "id": item.id,
                "title": title,
                "status": "not_shifted",
                "already_shifted": False,
                "previous_due_at": item.previous_due_at,
                "new_due_at": expected_new_iso,
                "reason": str(exc),
                "audit_logged": None,
            }
        if payload.get("needs_confirm"):
            return {
                "kind": "class",
                "id": item.id,
                "title": title,
                "status": "not_shifted",
                "already_shifted": False,
                "previous_due_at": item.previous_due_at,
                "new_due_at": expected_new_iso,
                "reason": _NEEDS_CONFIRM_REASON,
                "audit_logged": None,
            }
        if payload.get("timed_started"):
            return {
                "kind": "class",
                "id": item.id,
                "title": title,
                "status": "not_shifted",
                "already_shifted": False,
                "previous_due_at": item.previous_due_at,
                "new_due_at": expected_new_iso,
                "reason": _TIMED_LOCKED_REASON,
                "audit_logged": None,
            }
        return {
            "kind": "class",
            "id": item.id,
            "title": title,
            "status": "not_shifted",
            "already_shifted": False,
            "previous_due_at": item.previous_due_at,
            "new_due_at": expected_new_iso,
            "reason": str(exc),
            "audit_logged": None,
        }
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class-due-shift] class item failed cohort=%s id=%s: %s", cohort_id, item.id, exc.__class__.__name__)
        return {
            "kind": "class",
            "id": item.id,
            "title": title,
            "status": "error",
            "already_shifted": False,
            "previous_due_at": item.previous_due_at,
            "new_due_at": expected_new_iso,
            "reason": "Lỗi khi đổi hạn bài này. Vui lòng thử lại.",
            "audit_logged": None,
        }

    resolved_title = str(out.get("assignment_title") or title)
    logged = log_class_action(
        db,
        action="due_change",
        cohort_id=cohort_id,
        actor=actor,
        assignment_id=item.id,
        assignment_title=resolved_title,
        details={
            k: out.get(k)
            for k in ("previous_due_at", "due_at", "flips", "opened_unsubmitted", "submitted_count")
        },
        at=out.get("changed_at"),
    )
    return {
        "kind": "class",
        "id": item.id,
        "title": resolved_title,
        "status": "shifted",
        "already_shifted": False,
        "previous_due_at": out.get("previous_due_at"),
        "new_due_at": out.get("due_at"),
        "reason": None,
        "audit_logged": logged,
    }


def _read_writing_rows_by_ids(db, row_ids: list[str]) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for i in range(0, len(row_ids), _ID_CHUNK):
        chunk = row_ids[i : i + _ID_CHUNK]
        data = (
            db.table("writing_assignments")
            .select("id, cohort_id, assignment_group_id, name, status, deadline, writing_prompts(title)")
            .in_("id", chunk)
            .execute()
            .data
        ) or []
        for row in data:
            found[str(row["id"])] = row
    return found


def _shift_writing_item(
    db,
    *,
    cohort_id: str,
    item: DueShiftItemInput,
    shift_days: int,
    actor: dict[str, Any],
) -> dict[str, Any]:
    title = item.title or "Bài Writing"
    req_rows = item.rows or []
    if not req_rows:
        raise HTTPException(422, "Thiếu danh sách dòng học viên cho bài Writing.")

    expected_by_id: dict[str, tuple[str, str]] = {}
    for row_in in req_rows:
        if row_in.id in expected_by_id:
            raise HTTPException(422, "Trùng dòng học viên trong bài Writing.")
        _, new_iso = _validate_shift_pair(row_in.previous_due_at, row_in.new_due_at, shift_days)
        expected_by_id[row_in.id] = (row_in.previous_due_at, new_iso)

    total_count = len(req_rows)
    try:
        current_rows = _read_writing_rows_by_ids(db, list(expected_by_id))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class-due-shift] writing read failed cohort=%s id=%s: %s", cohort_id, item.id, exc.__class__.__name__)
        return {
            "kind": "writing",
            "id": item.id,
            "title": title,
            "status": "error",
            "already_shifted": False,
            "shifted_count": 0,
            "total_count": total_count,
            "skipped_submitted_count": 0,
            "conflict_count": 0,
            "reason": "Lỗi khi đọc bài Writing. Vui lòng thử lại.",
            "audit_logged": None,
        }

    # Check ownership: reject rows that don't belong to this cohort or group.
    invalid_rows = 0
    resolved_title = title
    group_id: Optional[str] = None
    already_shifted_ids: set[str] = set()
    skipped_submitted_ids: set[str] = set()
    conflict_ids: set[str] = set()
    buckets: dict[tuple[str, str], list[str]] = defaultdict(list)

    for row_id, (old_raw, new_iso) in expected_by_id.items():
        row = current_rows.get(row_id)
        if not row or str(row.get("cohort_id") or "") != cohort_id:
            invalid_rows += 1
            continue
        row_gid = row.get("assignment_group_id")
        if row_gid:
            if str(row_gid) != item.id:
                invalid_rows += 1
                continue
            group_id = str(row_gid)
        else:
            if row_id != item.id:
                invalid_rows += 1
                continue
        if resolved_title == title:
            resolved_title = _writing_title(row)

        cur_deadline = row.get("deadline")
        cur_status = str(row.get("status") or "")
        if cur_deadline is not None and _at(str(cur_deadline)) == _at(new_iso):
            already_shifted_ids.add(row_id)
        elif cur_status not in _WRITING_ACTIVE_STATUSES:
            skipped_submitted_ids.add(row_id)
        elif cur_deadline is None or _at(str(cur_deadline)) != _at(old_raw):
            conflict_ids.add(row_id)
        else:
            # Bucket by the EXACT DB deadline string AND target ISO so each
            # UPDATE matches only the rows belonging to this bucket.
            buckets[(str(cur_deadline), new_iso)].append(row_id)

    if invalid_rows == total_count:
        return {
            "kind": "writing",
            "id": item.id,
            "title": resolved_title,
            "status": "not_shifted",
            "already_shifted": False,
            "shifted_count": 0,
            "total_count": total_count,
            "skipped_submitted_count": 0,
            "conflict_count": invalid_rows,
            "reason": "Không tìm thấy bài Writing của lớp này.",
            "audit_logged": None,
        }

    newly_shifted_ids: set[str] = set()
    update_failed = False
    for (bucket_old_raw, bucket_new_iso), row_ids in buckets.items():
        for i in range(0, len(row_ids), _ID_CHUNK):
            chunk = row_ids[i : i + _ID_CHUNK]
            try:
                res = (
                    db.table("writing_assignments")
                    .update({"deadline": bucket_new_iso})
                    .in_("id", chunk)
                    .eq("cohort_id", cohort_id)
                    .in_("status", list(_WRITING_ACTIVE_STATUSES))
                    .eq("deadline", bucket_old_raw)
                    .execute()
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("[class-due-shift] writing update failed cohort=%s id=%s: %s", cohort_id, item.id, exc.__class__.__name__)
                update_failed = True
                continue
            updated_ids = {str(r["id"]) for r in (res.data or []) if r.get("id")}
            newly_shifted_ids.update(updated_ids)
            missed = [rid for rid in chunk if rid not in updated_ids]
            if missed:
                try:
                    refreshed = _read_writing_rows_by_ids(db, missed)
                except Exception:  # noqa: BLE001
                    conflict_ids.update(missed)
                    continue
                for rid in missed:
                    r = refreshed.get(rid)
                    if not r:
                        conflict_ids.add(rid)
                    elif r.get("deadline") is not None and _at(str(r["deadline"])) == _at(bucket_new_iso):
                        already_shifted_ids.add(rid)
                    elif str(r.get("status") or "") not in _WRITING_ACTIVE_STATUSES:
                        skipped_submitted_ids.add(rid)
                    else:
                        conflict_ids.add(rid)

    shifted_total = len(newly_shifted_ids) + len(already_shifted_ids)
    skipped_submitted = len(skipped_submitted_ids)
    conflict_total = len(conflict_ids) + invalid_rows

    audit_logged: Optional[bool] = True
    if newly_shifted_ids:
        distinct_old = {_at(old_raw) for old_raw, _ in expected_by_id.values()}
        details: dict[str, Any] = {
            "kind": "writing",
            "assignment_group_id": group_id,
            "writing_assignment_id": None if group_id else item.id,
            "student_count": total_count,
            "shifted_count": len(newly_shifted_ids),
            "skipped_submitted_count": skipped_submitted,
            "shift_days": shift_days,
        }
        if len(distinct_old) == 1:
            sample_old, sample_new = next(iter(expected_by_id.values()))
            details["previous_due_at"] = sample_old
            details["due_at"] = sample_new
        audit_logged = log_class_action(
            db,
            action="due_change",
            cohort_id=cohort_id,
            actor=actor,
            assignment_id=None,
            assignment_title=resolved_title,
            details=details,
            at=datetime.now(timezone.utc).isoformat(),
        )

    parts: list[str] = []
    if skipped_submitted:
        parts.append(f"{skipped_submitted} em đã nộp nên giữ hạn cũ")
    if conflict_total:
        parts.append(f"{conflict_total} em vừa đổi hạn ở nơi khác")
    if update_failed:
        parts.append("có nhóm chưa lưu được")

    if shifted_total == total_count and not update_failed:
        status = "shifted"
        reason = None
    elif shifted_total > 0:
        status = "partial"
        suffix = f", {', '.join(parts)}" if parts else ""
        reason = f"Đã dời {shifted_total}/{total_count} em{suffix}."
    elif update_failed:
        status = "error"
        reason = "Lỗi khi đổi hạn bài Writing. Vui lòng thử lại."
    else:
        status = "not_shifted"
        reason = (", ".join(parts).capitalize() + ".") if parts else "Chưa dời được bài Writing này."

    return {
        "kind": "writing",
        "id": item.id,
        "title": resolved_title,
        "status": status,
        "already_shifted": bool(shifted_total and not newly_shifted_ids),
        "shifted_count": shifted_total,
        "total_count": total_count,
        "skipped_submitted_count": skipped_submitted,
        "conflict_count": conflict_total,
        "reason": reason,
        "audit_logged": audit_logged,
    }


def _apply_due_shift_sync(
    cohort_id: str,
    body: DueShiftRequest,
    actor: dict[str, Any],
) -> dict[str, Any]:
    _require_cohort(cohort_id)
    if len(body.items) > MAX_DUE_SHIFT_ITEMS:
        raise HTTPException(
            422,
            f"Tối đa {MAX_DUE_SHIFT_ITEMS} bài mỗi lần. Hãy thu hẹp khoảng ngày.",
        )

    seen_items: set[tuple[str, str]] = set()
    for item in body.items:
        key = (item.kind, item.id)
        if key in seen_items:
            raise HTTPException(422, "Danh sách bài bị trùng.")
        seen_items.add(key)

    # Validate every item's shift arithmetic before writing anything.
    for item in body.items:
        if item.kind == "class":
            _validate_shift_pair(item.previous_due_at, item.new_due_at, body.shift_days)
        else:
            if not item.rows:
                raise HTTPException(422, "Thiếu danh sách dòng học viên cho bài Writing.")
            seen_rows: set[str] = set()
            for r in item.rows:
                if r.id in seen_rows:
                    raise HTTPException(422, "Trùng dòng học viên trong bài Writing.")
                seen_rows.add(r.id)
                _validate_shift_pair(r.previous_due_at, r.new_due_at, body.shift_days)

    results: list[dict[str, Any]] = []
    for item in body.items:
        if item.kind == "class":
            results.append(
                _shift_class_item(
                    supabase_admin,
                    cohort_id=cohort_id,
                    item=item,
                    shift_days=body.shift_days,
                    actor=actor,
                )
            )
        else:
            results.append(
                _shift_writing_item(
                    supabase_admin,
                    cohort_id=cohort_id,
                    item=item,
                    shift_days=body.shift_days,
                    actor=actor,
                )
            )

    shifted_count = sum(1 for r in results if r["status"] == "shifted")
    partial_count = sum(1 for r in results if r["status"] == "partial")
    not_shifted_count = sum(1 for r in results if r["status"] == "not_shifted")
    error_count = sum(1 for r in results if r["status"] == "error")
    audit_failed_count = sum(1 for r in results if r.get("audit_logged") is False)

    return {
        "cohort_id": cohort_id,
        "shift_days": body.shift_days,
        "shifted_count": shifted_count,
        "partial_count": partial_count,
        "not_shifted_count": not_shifted_count,
        "error_count": error_count,
        "audit_failed_count": audit_failed_count,
        "results": results,
    }


@router.post("/{cohort_id}/due-shift/preview")
async def preview_class_due_shift(
    cohort_id: str,
    body: DueShiftPreviewRequest,
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    return await asyncio.to_thread(_preview_due_shift_sync, cohort_id, body)


@router.post("/{cohort_id}/due-shift")
async def apply_class_due_shift(
    cohort_id: str,
    body: DueShiftRequest,
    authorization: str | None = Header(default=None),
):
    actor = await require_admin(authorization)
    return await asyncio.to_thread(_apply_due_shift_sync, cohort_id, body, actor)
