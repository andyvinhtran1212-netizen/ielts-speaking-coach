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
import io
import logging
import re
from datetime import date
from typing import Optional

from fastapi import HTTPException

from database import supabase_admin
from services.name_search import fold, id_batches, match_folded_rows
from services.errors import clip_user_value
from services.class_membership_service import active_memberships_for_students

logger = logging.getLogger(__name__)


# Required columns for CSV bulk import. Optional cells may be blank.
_CSV_REQUIRED_COLS = ("student_code", "full_name")
_CSV_BAND_COLS = {"target_band": "Band mục tiêu", "current_band_estimate": "Band hiện tại"}
# Excel writes ";" where the comma is the decimal mark (Vietnamese locale).
_CSV_DELIMITERS = (",", ";")
_ISO_DATE_RE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")
_SLASH_DATE_RE = re.compile(r"([0-9]{1,2})/([0-9]{1,2})/([0-9]{2,4})")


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
    """List students; optionally filter by accent-insensitive substring match
    against student_code or full_name. Archived learners are excluded unless
    ``include_archived`` (STUDENTARCHIVE-0029). ``exclude_ids`` (staging test
    data, TASK B2) is applied in SQL so pages stay full.
    """
    needle = fold(search) if search else ""
    if not needle:
        q = (
            supabase_admin.table("students")
            .select("*")
            .order("created_at", desc=True)
            .order("id", desc=True)
        )
        if not include_archived:
            q = q.is_("archived_at", "null")
        if exclude_ids:
            q = q.not_.in_("id", exclude_ids)
        rows = q.range(offset, offset + limit - 1).execute().data or []
    else:
        def _build_search_q():
            sq = supabase_admin.table("students").select("id, student_code, full_name, created_at")
            if not include_archived:
                sq = sq.is_("archived_at", "null")
            if exclude_ids:
                sq = sq.not_.in_("id", exclude_ids)
            return sq

        matched = match_folded_rows(
            _build_search_q,
            columns=("student_code", "full_name"),
            term=search,
        ) or []
        matched.sort(
            key=lambda row: (str(row.get("created_at") or ""), str(row.get("id") or "")),
            reverse=True,
        )
        page_ids = [str(row["id"]) for row in matched[offset:offset + limit] if row.get("id")]
        rows = []
        if page_ids:
            by_id: dict[str, dict] = {}
            for batch in id_batches(page_ids):
                hq = supabase_admin.table("students").select("*").in_("id", batch)
                if not include_archived:
                    hq = hq.is_("archived_at", "null")
                if exclude_ids:
                    hq = hq.not_.in_("id", exclude_ids)
                for row in (hq.execute().data or []):
                    if row.get("id") is not None:
                        by_id[str(row["id"])] = row
            # Keep exact (created_at desc, id desc) order; drop rows deleted mid-read.
            rows = [by_id[sid] for sid in page_ids if sid in by_id]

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
                .order("id", desc=True)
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

class _CsvRowError(ValueError):
    """Why one CSV row is refused, in words for the admin."""


def _read_csv_rows(csv_content: str) -> list[tuple[int, dict[str, str], bool]]:
    """``(row number in Excel, cells by column, has text beyond the header)``.

    Reads the whole file before anything is written, so an unreadable file
    creates nobody. Blank rows are dropped but still counted.
    """
    best: tuple[list[str], list[str], list[tuple[int, list[str]]]] | None = None
    for delimiter in _CSV_DELIMITERS:
        try:
            # newline=None also accepts the CR-only files of Excel for Mac.
            reader = csv.reader(io.StringIO(csv_content, newline=None), delimiter=delimiter)
            rows = [
                (number, [cell.strip() for cell in cells])
                for number, cells in enumerate(reader, start=1)
            ]
        except csv.Error as exc:
            logger.warning("[students] unreadable CSV: %s", exc)
            raise HTTPException(
                400, "Không đọc được tệp. Trong Excel chọn Lưu thành, kiểu CSV UTF-8.") from None
        rows = [(number, cells) for number, cells in rows if any(cells)]
        if not rows:
            raise HTTPException(400, "Tệp trống. Cần có student_code và full_name.")
        header = [name.lower() for name in rows[0][1]]
        missing = [name for name in _CSV_REQUIRED_COLS if name not in header]
        if best is None or len(missing) < len(best[0]):
            best = (missing, header, rows[1:])
        if not missing:
            break

    missing, header, body = best
    if missing:
        raise HTTPException(
            400, f"Tệp thiếu cột: {', '.join(missing)}. Cần có student_code và full_name.")
    return [
        (number, dict(zip(header, cells)), any(cells[len(header):]))
        for number, cells in body
    ]


def _csv_band(label: str, value: str) -> float:
    """Same rule as the add-student form: a number from 0 to 9."""
    try:
        band = float(value.replace(",", "."))
    except ValueError:
        band = None
    if band is None or not 0 <= band <= 9:  # NaN fails the comparison too
        raise _CsvRowError(f"{label} phải là số từ 0 đến 9, đang ghi “{clip_user_value(value)}”.")
    return band


def _csv_exam_date(value: str, *, month_first: bool) -> str:
    """ISO date from ``YYYY-MM-DD`` or day/month/year."""
    shown = clip_user_value(value)
    iso, slash = _ISO_DATE_RE.fullmatch(value), _SLASH_DATE_RE.fullmatch(value)
    if slash and month_first:
        raise _CsvRowError(
            f"Ngày thi “{shown}” chưa rõ ngày hay tháng đứng trước, vì trong tệp có ngày viết "
            "tháng trước. Ghi dạng năm-tháng-ngày, ví dụ 2027-02-03.")
    try:
        if iso:
            return date(*map(int, iso.groups())).isoformat()
        if slash and len(slash[3]) == 4:
            return date(int(slash[3]), int(slash[2]), int(slash[1])).isoformat()
    except ValueError:
        raise _CsvRowError(f"Ngày thi “{shown}” không có trong lịch.") from None
    raise _CsvRowError(
        f"Ngày thi “{shown}” chưa đúng dạng. Ghi 2027-02-03 hoặc 3/2/2027 (ngày trước, tháng sau).")


def _csv_student(row: dict[str, str], *, has_extra: bool, month_first: bool) -> dict:
    """The students payload of one CSV row, or ``_CsvRowError``."""
    if has_extra:
        raise _CsvRowError("Dòng này có nhiều ô hơn dòng tiêu đề. Kiểm tra dấu phân cách trong ô.")
    if not row.get("student_code"):
        raise _CsvRowError("Thiếu mã học viên (student_code).")
    if not row.get("full_name"):
        raise _CsvRowError("Thiếu họ tên (full_name).")
    data: dict = {"student_code": row["student_code"], "full_name": row["full_name"]}
    for column, label in _CSV_BAND_COLS.items():
        if row.get(column):
            data[column] = _csv_band(label, row[column])
    if row.get("target_date"):
        data["target_date"] = _csv_exam_date(row["target_date"], month_first=month_first)
    if row.get("persona_notes"):
        data["persona_notes"] = row["persona_notes"]
    return data


def bulk_import_students(*, csv_content: str, admin_id: str) -> dict:
    """Parse a CSV and insert each valid row. Returns a summary.

    CSV header must include: student_code, full_name (required), separated by
    commas or semicolons. Optional columns: target_band, target_date,
    persona_notes, current_band_estimate.

    Returns:
        {
          "imported": <int — rows inserted>,
          "errors":   [ {"row": <row number in Excel>, "code": "...", "error": "..."} ]
        }
    """
    rows = _read_csv_rows(csv_content)
    # One date such as 2/25/2027 shows the file writes the month first, so none
    # of its slash dates can be read as day/month/year.
    slash_dates = (_SLASH_DATE_RE.fullmatch(row.get("target_date", "")) for _, row, _ in rows)
    month_first = any(found and int(found[2]) > 12 for found in slash_dates)

    imported = 0
    errors: list[dict] = []
    for number, row, has_extra in rows:
        try:
            data = _csv_student(row, has_extra=has_extra, month_first=month_first)
            create_student(data=data, admin_id=admin_id)
            imported += 1
            continue
        except _CsvRowError as exc:
            reason = str(exc)
        except HTTPException as exc:  # create_student has logged the cause
            reason = ("Mã học viên này đã có." if exc.status_code == 409
                      else "Chưa tạo được học viên này. Vui lòng thử lại.")
        except Exception:
            logger.exception("[students] CSV row %s failed", number)
            reason = "Chưa tạo được học viên này. Vui lòng thử lại."
        errors.append({
            "row": number, "code": clip_user_value(row.get("student_code", "")), "error": reason,
        })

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
