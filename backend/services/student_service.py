"""services/student_service.py — Student CRUD for Writing Coach (Sprint W2 Phase 1).

Phase 1 admin-only: all callers come from `/admin/students/*` routes which
already gate with `require_admin`. Uses service-role `supabase_admin` (matches
existing convention in `services/ai_usage_logger.py`, `services/pdf_generator.py`).

STUDENTARCHIVE-0029: there is no hard delete here. `archive_student()` and
`restore_student()` call the service-role-only RPCs of migration 326, which end
or restore class memberships and write an append-only audit row; learner work is
never deleted. Archived rows are hidden from the default list and from
`fetch_linked_student` (Writing/class access).
"""

from __future__ import annotations

import csv
from datetime import date
import io
import logging
import math
import re
from typing import Optional

from fastapi import HTTPException

from database import supabase_admin
from services.pg_search import ilike_or_filter
from services.errors import clip_user_value
from services.class_membership_service import active_memberships_for_students

logger = logging.getLogger(__name__)


# Required columns for CSV bulk import. Optional cells may be blank.
_CSV_REQUIRED_COLS = {"student_code", "full_name"}
_CSV_OPTIONAL_COLS = {"target_band", "target_date", "persona_notes", "current_band_estimate"}
_CSV_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_CSV_SLASH_DATE_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")


def _is_duplicate_code_error(exc: Exception) -> bool:
    """Detect Postgres unique-violation on students.student_code."""
    s = str(exc).lower()
    return "23505" in s or "duplicate key" in s or "unique constraint" in s


# ── Single-record CRUD ────────────────────────────────────────────────

def create_student(*, data: dict, admin_id: str) -> dict:
    """Insert one row into students. Returns the inserted row.

    Raises HTTPException(409) when student_code already exists, or (Sprint 18.1
    convert path) when the given user_id already has a student row.
    """
    # Sprint 18.1 — convert guard: one student row per user (idempotency = 409).
    user_id = data.get("user_id")
    if user_id:
        try:
            existing = (
                supabase_admin.table("students")
                .select("id, student_code, full_name")
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
        except Exception as exc:
            logger.error("[students] user_id pre-check failed: %s", exc)
            raise HTTPException(500, "Không đọc được dữ liệu học viên. Vui lòng thử lại.") from None
        if existing.data:
            row = existing.data[0]
            raise HTTPException(
                status_code=409,
                detail={"message": "Người dùng này đã là học viên.",
                        "student": {"id": row["id"], "student_code": row.get("student_code"),
                                    "full_name": row.get("full_name")}},
            )

    payload = {**data, "created_by": admin_id}
    try:
        r = supabase_admin.table("students").insert(payload).execute()
    except Exception as exc:
        if _is_duplicate_code_error(exc):
            raise HTTPException(
                status_code=409,
                detail=f"student_code already exists: {clip_user_value(data.get('student_code'))!r}",
            )
        logger.error("[students] insert failed: %s", exc)
        raise HTTPException(500, "Không tạo được học viên. Vui lòng thử lại.") from None

    rows = r.data or []
    if not rows:
        raise HTTPException(500, "Insert returned no rows")
    return rows[0]


def list_students(
    *,
    search: Optional[str] = None,
    limit: int = 50,
    offset: int = 0,
    include_archived: bool = False,
    exclude_ids: Optional[list[str]] = None,
) -> list[dict]:
    """List students; optionally filter by case-insensitive substring match
    against student_code or full_name. Archived learners are excluded unless
    ``include_archived`` (STUDENTARCHIVE-0029). ``exclude_ids`` (staging test
    data, TASK B2) is applied in SQL so pages stay full.
    """
    q = supabase_admin.table("students").select("*").order("created_at", desc=True)
    if not include_archived:
        q = q.is_("archived_at", "null")
    if exclude_ids:
        q = q.not_.in_("id", exclude_ids)
    if search:
        # F2 — PostgREST-safe or_(): the value is double-quoted so commas/parens
        # in the term don't break the logic tree, and LIKE wildcards are escaped.
        q = q.or_(ilike_or_filter(["student_code", "full_name"], search))
    r = q.range(offset, offset + limit - 1).execute()
    rows = r.data or []

    cohort_lookup_failed = not _attach_cohort_memberships(rows)
    for row in rows:
        row["cohort_lookup_failed"] = cohort_lookup_failed
    return rows


def _attach_cohort_memberships(rows: list[dict]) -> bool:
    """Attach every active class, while retaining primary legacy fields."""
    try:
        memberships = active_memberships_for_students(
            supabase_admin, [row.get("id") for row in rows])
    except Exception:
        memberships = []
        membership_lookup_ok = False
    else:
        membership_lookup_ok = True

    cohort_ids = list({m.get("cohort_id") for m in memberships if m.get("cohort_id")})
    if not membership_lookup_ok:
        cohort_ids.extend(r.get("cohort_id") for r in rows if r.get("cohort_id"))
        cohort_ids = list(set(cohort_ids))
    names: dict[str, str] = {}
    if cohort_ids:
        try:
            cr = (
                supabase_admin.table("cohorts")
                .select("id, name")
                .in_("id", cohort_ids)
                .execute()
            )
            names = {c["id"]: (c.get("name") or "") for c in (cr.data or [])}
        except Exception:
            names = {}
            lookup_ok = False
        else:
            lookup_ok = True
    else:
        lookup_ok = True
    by_student: dict[str, list[dict]] = {}
    for membership in memberships:
        by_student.setdefault(membership["student_id"], []).append(membership)
    for r in rows:
        attached = sorted(
            ({"id": m["cohort_id"], "name": names.get(m["cohort_id"]),
              "is_primary": m["cohort_id"] == r.get("cohort_id")}
             for m in by_student.get(r["id"], [])),
            key=lambda value: (not value["is_primary"], value["name"] or "", value["id"]),
        )
        # During a failed membership read, expose the legacy pointer as unknown
        # rather than turning a real association into "unassigned".
        if not membership_lookup_ok and r.get("cohort_id"):
            attached = [{"id": r["cohort_id"], "name": names.get(r["cohort_id"]),
                         "is_primary": True}]
        r["cohorts"] = attached
        r["cohort_name"] = names.get(r.get("cohort_id"))
        r["membership_lookup_failed"] = not membership_lookup_ok
    return membership_lookup_ok and lookup_ok


def _iso_to_dt(s):
    from datetime import datetime
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


def _listening_summary(user_id: str | None) -> dict | None:
    """Hoạt động Listening của học viên cho hồ sơ admin (audit 2026-07-17 đợt 3).

    Nguồn: listening_test_attempts + dictation_sessions (canonical). Best-effort:
    lỗi đọc → None (drawer hiện "không tải được"), không 500 cả trang detail.
    avg_accuracy dùng quy tắc lượt-NỘP-đầu per test — nhất quán với dashboard
    admin và thống kê học viên (đợt 2)."""
    if not user_id:
        return None

    from services import listening_blackeye as blackeye

    def _fetch_all(table: str, cols: str) -> list[dict]:
        """Phân trang đủ TOÀN BỘ lịch sử (lô 1000 = PostgREST cap) — hồ sơ ghi
        "tổng lượt"/"% đúng" nên không được cắt ở newest-N: cắt vừa sai tổng
        vừa có thể chọn nhầm retry làm "lượt nộp đầu" (review P2, PR #810).
        Trần an toàn 20 lô (20k lượt/học viên) — vượt xa thực tế."""
        out: list[dict] = []
        page = 1000
        for i in range(20):
            res = (
                (blackeye.exclude_tests(supabase_admin, supabase_admin.table(table).select(cols))
                 if table == "listening_test_attempts" else supabase_admin.table(table).select(cols))
                .eq("user_id", user_id)
                .order("created_at", desc=True)
                .range(i * page, (i + 1) * page - 1)
                .execute()
            ).data or []
            out.extend(res)
            if len(res) < page:
                break
        return out

    try:
        rows = _fetch_all(
            "listening_test_attempts",
            "test_id,status,score,grading_details,started_at,submitted_at,created_at",
        )
        d_rows = _fetch_all("dictation_sessions", "accuracy,completed_at,created_at")
        u_rows = (
            supabase_admin.table("users").select("email")
            .eq("id", user_id).limit(1).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[students] listening summary read failed: %s", exc)
        return None

    abandoned = sum(1 for r in rows if r.get("status") == "abandoned")
    submitted = [r for r in rows if r.get("status") == "submitted"]

    first_acc_by_test: dict[str, float] = {}
    from services.listening_test_grader import scored_question_count
    for r in reversed(rows):                       # rows đang newest-first
        gd = r.get("grading_details") or []
        scored_count = scored_question_count(gd)
        tid = r.get("test_id")
        if (tid and tid not in first_acc_by_test and r.get("status") == "submitted"
                and r.get("score") is not None and scored_count):
            first_acc_by_test[tid] = r["score"] / scored_count
    accs = list(first_acc_by_test.values())

    durations = []
    for r in submitted:
        a, b = _iso_to_dt(r.get("started_at")), _iso_to_dt(r.get("submitted_at"))
        if a and b:
            durations.append(max(0, int((b - a).total_seconds())))

    d_accs = [float(r["accuracy"]) for r in d_rows if r.get("accuracy") is not None]
    return {
        "user_email":         (u_rows[0].get("email") if u_rows else None),
        "attempts_total":     len(rows),
        "attempts_submitted": len(submitted),
        "attempts_abandoned": abandoned,
        "avg_accuracy":       round(sum(accs) / len(accs), 4) if accs else None,
        "avg_duration_seconds": (int(sum(durations) / len(durations))
                                 if durations else None),
        "last_attempt_at":    rows[0]["created_at"] if rows else None,
        "dictation_total":    len(d_rows),
        "dictation_avg_accuracy": (round(sum(d_accs) / len(d_accs), 4)
                                   if d_accs else None),
        "dictation_last_at":  ((d_rows[0].get("completed_at")
                                or d_rows[0].get("created_at")) if d_rows else None),
    }


def get_student_with_history(student_id: str) -> dict:
    """Return one student row + recent essay history (up to 50 essays)."""
    sr = (
        supabase_admin.table("students")
        .select("*")
        .eq("id", student_id)
        .limit(1)
        .execute()
    )
    if not sr.data:
        raise HTTPException(404, "Student not found")

    student = dict(sr.data[0])
    lookup_ok = _attach_cohort_memberships([student])
    student["cohort_lookup_failed"] = not lookup_ok

    from services.writing_self_practice import (
        apply_committed_essay_filter,
        filter_committed_essays,
        run_committed_essay_filtered,
    )

    er = run_committed_essay_filtered(
        lambda extra, flt: (
            apply_committed_essay_filter(
                supabase_admin.table("writing_essays")
                .select(f"id, task_type, status, analysis_level, created_at, delivered_at{extra}")
                .eq("student_id", student_id)
                .is_("deleted_at", "null"),          # exclude soft-deleted from student history
                flt,
            )
            .order("created_at", desc=True)
            .limit(50)
            .execute()
        )
    )
    student["essay_history"] = filter_committed_essays(er.data or [])[:50]
    # Audit 2026-07-17 đợt 3 — hoạt động Listening trong hồ sơ học viên
    # (None khi chưa kích hoạt tài khoản hoặc đọc lỗi — drawer nêu rõ).
    student["listening"] = _listening_summary(student.get("user_id"))
    return student


def update_student(*, student_id: str, data: dict) -> dict:
    """Update student row. Raises 400 when no fields supplied, 404 when not found."""
    if not data:
        raise HTTPException(400, "No fields to update")

    try:
        r = (
            supabase_admin.table("students")
            .update(data)
            .eq("id", student_id)
            .execute()
        )
    except Exception as exc:
        logger.error("[students] update failed: %s", exc)
        raise HTTPException(500, "Không cập nhật được học viên. Vui lòng thử lại.") from None

    if not r.data:
        raise HTTPException(404, "Student not found")
    return r.data[0]


def archive_student(
    *,
    student_id: str,
    actor_id: str,
    reason: Optional[str] = None,
    deactivate_account: bool = False,
) -> dict:
    """Archive a learner through ``fn_archive_student`` (migration 326).

    Deletes nothing: the RPC ends every active class membership, clears the
    legacy ``cohort_id`` pointer, optionally sets ``users.is_active = false``
    and writes one audit row, in one locked transaction. A repeat call returns
    ``already_archived`` and writes no audit row. Unknown id → 404.
    """
    try:
        r = supabase_admin.rpc("fn_archive_student", {
            "p_student_id": student_id,
            "p_actor": actor_id,
            "p_reason": reason,
            "p_deactivate_account": deactivate_account,
        }).execute()
    except Exception as exc:
        logger.error("[students] archive failed student=%s: %s", student_id, exc)
        raise HTTPException(500, "Không lưu trữ được học viên. Vui lòng thử lại.") from None
    result = r.data
    if result is None:
        raise HTTPException(404, "Student not found")
    if not isinstance(result, dict) or result.get("status") not in ("archived", "already_archived"):
        raise HTTPException(500, "Archive receipt is malformed")
    return result


def restore_student(
    *,
    student_id: str,
    actor_id: str,
    reason: Optional[str] = None,
    reactivate_account: bool = False,
) -> dict:
    """Restore an archived learner through ``fn_restore_student``.

    Re-activates the memberships the latest archive ended (classes deleted in
    the meantime are skipped) and writes a restore audit row. Unknown id → 404;
    a learner who is not archived → 409 ``not_archived``.
    """
    try:
        r = supabase_admin.rpc("fn_restore_student", {
            "p_student_id": student_id,
            "p_actor": actor_id,
            "p_reason": reason,
            "p_restore_cohorts": True,
            "p_reactivate_account": reactivate_account,
        }).execute()
    except Exception as exc:
        logger.error("[students] restore failed student=%s: %s", student_id, exc)
        raise HTTPException(500, "Không khôi phục được học viên. Vui lòng thử lại.") from None
    result = r.data
    if result is None:
        raise HTTPException(404, "Student not found")
    if isinstance(result, dict) and result.get("status") == "not_archived":
        raise HTTPException(409, {"code": "not_archived",
                                  "message": "Học viên này chưa được lưu trữ."})
    if not isinstance(result, dict) or result.get("status") != "restored":
        raise HTTPException(500, "Restore receipt is malformed")
    return result


STUDENT_ARCHIVED_MESSAGE = "Học viên đã được lưu trữ — khôi phục hồ sơ trước khi thao tác."


def student_archived_error(student_ids: Optional[list[str]] = None) -> HTTPException:
    """The one 409 shape for an action refused because a learner is archived."""
    detail: dict = {"code": "student_archived", "message": STUDENT_ARCHIVED_MESSAGE}
    if student_ids:
        detail["student_ids"] = sorted(set(student_ids))
    return HTTPException(409, detail)


def is_student_archived_error(exc: Exception) -> bool:
    """True for the ``student_archived`` raise of the migration-326 guards."""
    return "student_archived" in str(exc)


def raise_if_student_archived(db, exc: Exception,
                              candidate_ids: Optional[list[str]] = None) -> None:
    """Re-raise a ``student_archived`` DB refusal as the 0029 409.

    Migration 331 (GIVEARCHIVE-0031) refuses a Writing give whose learner was
    archived after the route's pre-check; its DETAIL is the student id (the 326
    bulk guard sends a comma list). Without a DETAIL the archived ids are re-read
    from ``candidate_ids``. A no-op for every other error, so the caller
    re-raises it unchanged.
    """
    if isinstance(exc, HTTPException) or not is_student_archived_error(exc):
        return
    details = getattr(exc, "details", None)
    ids = [part.strip() for part in details.split(",") if part.strip()] \
        if isinstance(details, str) else []
    if not ids and candidate_ids:
        try:
            ids = archived_student_ids(db, candidate_ids)
        except Exception:
            ids = []
    raise student_archived_error(ids or None) from exc


def archived_student_ids(db, student_ids: list[str]) -> list[str]:
    """Ids among ``student_ids`` whose roster row is archived."""
    ids = sorted({str(s) for s in student_ids if s})
    if not ids:
        return []
    rows = (
        db.table("students")
        .select("id")
        .in_("id", ids)
        .not_.is_("archived_at", "null")
        .execute()
    ).data or []
    return sorted({row["id"] for row in rows if row.get("id")})


# ── CSV bulk import ──────────────────────────────────────────────────

def _detect_csv_delimiter(text: str) -> tuple[str, list[str]]:
    """Pick ',' or ';' strictly from the header row (no csv.Sniffer)."""
    candidates: list[tuple[str, list[str], set[str]]] = []
    for delim in (",", ";"):
        raw_header = next(csv.reader(io.StringIO(text), delimiter=delim), [])
        norm_header = [cell.strip().lower() for cell in raw_header]
        missing = _CSV_REQUIRED_COLS - set(norm_header)
        if not missing:
            return delim, norm_header
        candidates.append((delim, norm_header, missing))

    first_line = text.splitlines()[0] if text else ""
    preferred = ";" if first_line.count(";") > first_line.count(",") else ","
    chosen_delim, chosen_header, _ = min(
        candidates,
        key=lambda item: (len(item[2]), 0 if item[0] == preferred else 1),
    )
    return chosen_delim, chosen_header


def _parse_csv_band(raw: str, *, field_label: str) -> float:
    """Parse IELTS band supporting decimal comma ('6,5') in finite [0, 9]."""
    cleaned = raw.strip()
    if "_" in cleaned:
        raise ValueError(
            f"{field_label} không phải số hợp lệ: {clip_user_value(cleaned)!r}. Nhập số từ 0 đến 9."
        )
    normalized = cleaned.replace(",", ".", 1) if cleaned.count(",") == 1 and "." not in cleaned else cleaned
    try:
        value = float(normalized)
    except ValueError:
        raise ValueError(
            f"{field_label} không phải số hợp lệ: {clip_user_value(cleaned)!r}. Nhập số từ 0 đến 9."
        )
    if not math.isfinite(value) or value < 0.0 or value > 9.0:
        raise ValueError(
            f"{field_label} phải từ 0 đến 9 (nhận {clip_user_value(cleaned)!r})."
        )
    return value


def _parse_csv_target_date(raw: str, *, us_date_detected: bool) -> str:
    """Parse YYYY-MM-DD, DD/MM/YYYY or D/M/YYYY to ISO YYYY-MM-DD.

    When any slash date in the file has second component > 12 (MM/DD/YYYY
    signal), every slash date in the file is rejected and asked for ISO format.
    """
    cleaned = raw.strip()
    iso_match = _CSV_ISO_DATE_RE.match(cleaned)
    if iso_match:
        year, month, day = (int(part) for part in iso_match.groups())
        try:
            return date(year, month, day).isoformat()
        except ValueError:
            raise ValueError(
                f"target_date không hợp lệ: {clip_user_value(cleaned)!r}. Hãy ghi theo YYYY-MM-DD."
            )

    slash_match = _CSV_SLASH_DATE_RE.match(cleaned)
    if slash_match:
        if us_date_detected:
            raise ValueError(
                f"target_date {clip_user_value(cleaned)!r} chưa rõ ngày/tháng vì trong tệp có ngày kiểu Mỹ (MM/DD/YYYY). Hãy ghi theo YYYY-MM-DD."
            )
        day, month, year = (int(part) for part in slash_match.groups())
        try:
            return date(year, month, day).isoformat()
        except ValueError:
            raise ValueError(
                f"target_date không hợp lệ: {clip_user_value(cleaned)!r}. Hãy ghi theo YYYY-MM-DD hoặc DD/MM/YYYY."
            )

    raise ValueError(
        f"target_date không đúng định dạng: {clip_user_value(cleaned)!r}. Chỉ nhận YYYY-MM-DD hoặc DD/MM/YYYY."
    )


def bulk_import_students(*, csv_content: str, admin_id: str) -> dict:
    """Parse a UTF-8 CSV (Excel BOM / ',' or ';') and insert each valid row.

    CSV header must include: student_code, full_name (required).
    Optional columns: target_band, target_date, persona_notes, current_band_estimate.

    Returns:
        {
          "imported": <int — rows inserted>,
          "errors":   [ {"row": <Excel line number>, "code": "...", "error": "..."} ]
        }
    """
    text = csv_content.lstrip("\ufeff")
    if not text.strip():
        raise HTTPException(
            400,
            "Tệp CSV trống hoặc thiếu dòng tiêu đề. Cần có student_code và full_name.",
        )

    try:
        delimiter, header = _detect_csv_delimiter(text)
    except csv.Error:
        raise HTTPException(
            400,
            "Tệp CSV không đọc được. Trong Excel chọn Lưu thành, kiểu CSV UTF-8.",
        )
    if not header:
        raise HTTPException(
            400,
            "Tệp CSV trống hoặc thiếu dòng tiêu đề. Cần có student_code và full_name.",
        )

    missing = _CSV_REQUIRED_COLS - set(header)
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Tệp thiếu cột: {', '.join(sorted(missing))}. Cần có student_code và full_name.",
        )

    col_index: dict[str, int] = {}
    for idx, col in enumerate(header):
        if col and col not in col_index:
            col_index[col] = idx

    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    try:
        next(reader, None)  # consume header line (line 1)
        raw_rows = list(enumerate(reader, start=2))
    except csv.Error:
        raise HTTPException(
            400,
            "Tệp CSV không đọc được. Trong Excel chọn Lưu thành, kiểu CSV UTF-8.",
        )

    imported = 0
    errors: list[dict] = []
    parsed_rows: list[tuple[int, dict[str, str]]] = []
    us_date_detected = False
    date_idx = col_index.get("target_date")

    for line_no, vals in raw_rows:
        # Skip completely blank lines (including ';;;' or ',,,') while preserving Excel row numbers.
        if all(cell.strip() == "" for cell in vals):
            continue

        # Detect US-style slash dates on EVERY non-blank row (even rows with extra columns)
        # before continuing or inserting any student.
        if date_idx is not None and date_idx < len(vals):
            date_candidates = vals[date_idx:] if len(vals) > len(header) else (vals[date_idx],)
            for candidate in date_candidates:
                slash_match = _CSV_SLASH_DATE_RE.match(candidate.strip())
                if slash_match and int(slash_match.group(2)) > 12:
                    us_date_detected = True
                    break

        if len(vals) > len(header):
            extra = vals[len(header):]
            if any(cell.strip() != "" for cell in extra):
                code_idx = col_index.get("student_code")
                raw_code = vals[code_idx].strip() if code_idx is not None and code_idx < len(vals) else ""
                errors.append({
                    "row": line_no,
                    "code": raw_code,
                    "error": "Dòng thừa cột so với tiêu đề.",
                })
                continue
            vals = vals[:len(header)]

        row = {
            col: (vals[idx].strip() if idx < len(vals) else "")
            for col, idx in col_index.items()
        }
        parsed_rows.append((line_no, row))

    for line_no, row in parsed_rows:
        code = row.get("student_code", "")
        if not code or not row.get("full_name"):
            errors.append({
                "row": line_no,
                "code": code,
                "error": "Thiếu student_code hoặc full_name.",
            })
            continue

        data: dict = {
            "student_code": code,
            "full_name": row["full_name"],
        }
        if row.get("target_band"):
            try:
                data["target_band"] = _parse_csv_band(
                    row["target_band"], field_label="target_band"
                )
            except ValueError as ve:
                errors.append({"row": line_no, "code": code, "error": str(ve)})
                continue
        if row.get("current_band_estimate"):
            try:
                data["current_band_estimate"] = _parse_csv_band(
                    row["current_band_estimate"], field_label="current_band_estimate"
                )
            except ValueError as ve:
                errors.append({"row": line_no, "code": code, "error": str(ve)})
                continue
        if row.get("target_date"):
            try:
                data["target_date"] = _parse_csv_target_date(
                    row["target_date"], us_date_detected=us_date_detected
                )
            except ValueError as ve:
                errors.append({"row": line_no, "code": code, "error": str(ve)})
                continue
        if row.get("persona_notes"):
            data["persona_notes"] = row["persona_notes"]

        try:
            create_student(data=data, admin_id=admin_id)
            imported += 1
        except HTTPException as he:
            if he.status_code == 409:
                errors.append({
                    "row": line_no,
                    "code": code,
                    "error": "Mã học viên này đã có trong hệ thống.",
                })
            else:
                logger.warning("bulk_import_students HTTP %s on row %s", he.status_code, line_no)
                errors.append({
                    "row": line_no,
                    "code": code,
                    "error": "Không thể lưu học viên này do lỗi hệ thống.",
                })
        except Exception:
            logger.exception("bulk_import_students failed on row %s", line_no)
            errors.append({
                "row": line_no,
                "code": code,
                "error": "Không thể lưu học viên này do lỗi hệ thống.",
            })

    errors.sort(key=lambda item: item["row"])
    return {"imported": imported, "errors": errors}


_LINKED_STUDENT_COLUMNS = (
    "id, user_id, student_code, full_name, target_band, cohort_id, updated_at"
)


def account_display_name(auth_user: Optional[dict]) -> str:
    """Name already shown in the header and on /home.

    JWT user_metadata only. The email local-part is a greeting fallback, not a
    roster identity — it must not outrank ``students.full_name``.
    """
    metadata = (auth_user or {}).get("user_metadata") or {}
    for key in ("display_name", "full_name", "name"):
        value = metadata.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def choose_linked_student(rows: list, account_name: str = "") -> Optional[dict]:
    """Pick one ``students`` row when several share a ``user_id``.

    ``students.user_id`` is indexed, not unique. An unordered ``limit(1)`` can
    therefore greet the learner as a different roster row than the account they
    signed in with. Prefer the row whose name matches the account, then a row
    that belongs to a class, then the most recently updated row.
    """
    candidates = [row for row in (rows or []) if isinstance(row, dict) and row.get("id")]
    if not candidates:
        return None
    wanted = (account_name or "").strip().casefold()

    def rank(row: dict):
        full_name = (row.get("full_name") or "").strip().casefold()
        return (
            1 if wanted and full_name == wanted else 0,
            1 if row.get("cohort_id") else 0,
            row.get("updated_at") or "",
        )

    return max(candidates, key=rank)


def _linked_student_query(user_id):
    return lambda db: (
        db.table("students")
        .select(_LINKED_STUDENT_COLUMNS)
        .eq("user_id", str(user_id))
        # An archived profile is not an active link (STUDENTARCHIVE-0029).
        # Writing distinguishes this absence from a never-linked profile.
        .is_("archived_at", "null")
        .order("updated_at", desc=True)
        .limit(20)
    )


def fetch_linked_student(db, user_id, account_name: str = "") -> Optional[dict]:
    """Load the active (not archived) students row linked to this auth user."""
    if not user_id or db is None:
        return None
    result = _linked_student_query(user_id)(db).execute()
    return choose_linked_student(getattr(result, "data", None) or [], account_name)


async def afetch_linked_student(user_id, account_name: str = "") -> Optional[dict]:
    """:func:`fetch_linked_student` on the async-DB facade (PC-J05 D1a)."""
    if not user_id:
        return None
    from services.db_async import aexecute  # local — keeps this module import-light
    result = await aexecute(_linked_student_query(user_id))
    return choose_linked_student(getattr(result, "data", None) or [], account_name)
