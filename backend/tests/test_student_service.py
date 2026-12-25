"""Tests for services.student_service (Sprint W2 Phase 1).

Service-level coverage for CSV parsing logic + helpers — supabase_admin
is mocked so no DB IO. Router-level wiring is covered separately in
test_admin_students.py.
"""

from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from services import student_service


_ADMIN_ID = "00000000-0000-0000-0000-00000000aaaa"


def _stub_chain(insert_data: list | None = None,
                insert_raises: Exception | None = None) -> MagicMock:
    """Build a chainable mock that mimics supabase_admin.table(...).insert(...).execute()."""
    table = MagicMock()
    insert = MagicMock()
    execute = MagicMock()
    if insert_raises:
        execute.side_effect = insert_raises
    else:
        execute.return_value = MagicMock(data=insert_data or [])
    insert.execute = execute
    table.insert = MagicMock(return_value=insert)
    return MagicMock(return_value=table)


# ── _is_duplicate_code_error ─────────────────────────────────────────

@pytest.mark.parametrize("msg", [
    "duplicate key value violates unique constraint",
    "Postgres error 23505: ...",
    "violates UNIQUE CONSTRAINT students_student_code_key",
])
def test_duplicate_detector_matches_known_signals(msg):
    assert student_service._is_duplicate_code_error(Exception(msg)) is True


def test_duplicate_detector_negative():
    assert student_service._is_duplicate_code_error(Exception("connection refused")) is False


# ── bulk_import_students — pure parsing logic ────────────────────────

def test_bulk_import_rejects_empty_csv():
    with pytest.raises(HTTPException) as exc:
        student_service.bulk_import_students(csv_content="", admin_id=_ADMIN_ID)
    assert exc.value.status_code == 400


def test_bulk_import_rejects_missing_required_columns():
    with pytest.raises(HTTPException) as exc:
        student_service.bulk_import_students(
            csv_content="student_code,age\nS001,21\n",
            admin_id=_ADMIN_ID,
        )
    assert exc.value.status_code == 400
    assert "full_name" in str(exc.value.detail)


def test_bulk_import_happy_path_inserts_each_row():
    csv = (
        "student_code,full_name,target_band\n"
        "S001,Nguyen A,7\n"
        "S002,Tran B,6.5\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv, admin_id=_ADMIN_ID)

    assert result == {"imported": 2, "errors": []}
    assert mock_create.call_count == 2
    first = mock_create.call_args_list[0].kwargs
    assert first["data"]["student_code"] == "S001"
    assert first["data"]["target_band"] == 7.0
    assert first["admin_id"] == _ADMIN_ID


def test_bulk_import_skips_blank_required_fields():
    csv = (
        "student_code,full_name\n"
        ",missing-code\n"
        "S010,\n"
        "S011,Valid Row\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv, admin_id=_ADMIN_ID)

    assert result["imported"] == 1
    assert len(result["errors"]) == 2
    assert result["errors"][0]["row"] == 2
    assert result["errors"][1]["row"] == 3
    assert mock_create.call_count == 1


def test_bulk_import_flags_non_numeric_target_band():
    csv = (
        "student_code,full_name,target_band\n"
        "S001,A,seven\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv, admin_id=_ADMIN_ID)

    assert result["imported"] == 0
    assert "target_band không phải số hợp lệ" in result["errors"][0]["error"]
    mock_create.assert_not_called()


@pytest.mark.parametrize("csv_content", [
    "\ufeffstudent_code,full_name,target_band\r\nS001,Test One,6.5\r\n",
    "student_code;full_name;target_band\r\nS001;Test One;6,5\r\n",
    "\ufeffstudent_code;full_name;target_band\r\nS001;Test One;6,5\r\n",
])
def test_bulk_import_accepts_excel_bom_and_semicolon(csv_content):
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result == {"imported": 1, "errors": []}
    assert mock_create.call_args.kwargs["data"]["student_code"] == "S001"
    assert mock_create.call_args.kwargs["data"]["target_band"] == 6.5


def test_bulk_import_missing_columns_vietnamese_for_semicolon():
    with pytest.raises(HTTPException) as exc:
        student_service.bulk_import_students(
            csv_content="\ufeffstudent_code;age\r\nS001;20\r\n",
            admin_id=_ADMIN_ID,
        )
    assert exc.value.status_code == 400
    assert exc.value.detail == "Tệp thiếu cột: full_name. Cần có student_code và full_name."


def test_bulk_import_skips_blank_lines_and_keeps_excel_row_numbers():
    csv_content = (
        "student_code;full_name;target_band\n"
        "\n"
        ";;;\n"
        "S001;Test One;6,5\n"
        "   \n"
        "S002;Test Two;65\n"
        ";;\n"
        "S003;Test Three;7\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 2
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 6
    assert result["errors"][0]["code"] == "S002"
    assert mock_create.call_count == 2


def test_bulk_import_extra_columns_non_empty_errors_blank_ignored():
    csv_content = (
        "student_code,full_name\n"
        "S001,Test One,   \n"
        "S002,Test Two,unexpected\n"
        "S003,Test Three\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 2
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 3
    assert result["errors"][0]["code"] == "S002"
    assert "thừa cột" in result["errors"][0]["error"]
    assert [c.kwargs["data"]["student_code"] for c in mock_create.call_args_list] == ["S001", "S003"]


@pytest.mark.parametrize("raw_band,expected", [
    ("0", 0.0),
    ("6,5", 6.5),
    ("9", 9.0),
    ("9,0", 9.0),
])
def test_bulk_import_accepts_valid_decimal_comma_bands(raw_band, expected):
    csv_content = (
        f"student_code;full_name;target_band;current_band_estimate\n"
        f"S001;Test One;{raw_band};{raw_band}\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result == {"imported": 1, "errors": []}
    data = mock_create.call_args.kwargs["data"]
    assert data["target_band"] == expected
    assert data["current_band_estimate"] == expected


@pytest.mark.parametrize("bad_band", ["65", "9,5", "-1", "nan", "inf", "-inf", "6_5", "6,5,1"])
def test_bulk_import_rejects_invalid_or_out_of_range_band(bad_band):
    csv_content = (
        f"student_code;full_name;target_band\n"
        f"S001;Test One;{bad_band}\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 0
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 2
    mock_create.assert_not_called()


def test_bulk_import_dates_day_first_single_digit_and_iso():
    csv_content = (
        "student_code;full_name;target_date\n"
        "S001;Test One;03/02/2027\n"
        "S002;Test Two;3/2/2027\n"
        "S003;Test Three;2027-04-15\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result == {"imported": 3, "errors": []}
    dates = [c.kwargs["data"]["target_date"] for c in mock_create.call_args_list]
    assert dates == ["2027-02-03", "2027-02-03", "2027-04-15"]


def test_bulk_import_us_date_signal_blocks_all_slash_dates_before_first_insert():
    csv_content = (
        "student_code;full_name;target_date\n"
        "S001;Test One;03/02/2027\n"
        "S002;Test Two;03/25/2027\n"
        "S003;Test Three;2027-05-01\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 1
    assert [c.kwargs["data"]["student_code"] for c in mock_create.call_args_list] == ["S003"]
    assert [e["row"] for e in result["errors"]] == [2, 3]
    assert all("YYYY-MM-DD" in e["error"] for e in result["errors"])


@pytest.mark.parametrize("bad_date", ["2027-02-30", "32/01/2027", "2027/02/03", "03-02-2027"])
def test_bulk_import_rejects_invalid_dates(bad_date):
    csv_content = (
        f"student_code;full_name;target_date\n"
        f"S001;Test One;{bad_date}\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 0
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 2
    mock_create.assert_not_called()


def test_bulk_import_masks_unexpected_exception_and_clips_user_values():
    long_val = "x" * 200 + "\x07"
    csv_content = (
        "student_code,full_name,target_band\n"
        f"S001,Test One,{long_val}\n"
        "S002,Test Two,6.5\n"
    )
    with patch.object(
        student_service,
        "create_student",
        side_effect=RuntimeError("internal-db-secret-xyz"),
    ):
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 0
    assert len(result["errors"]) == 2
    assert "…" in result["errors"][0]["error"]
    assert "\x07" not in result["errors"][0]["error"]
    assert len(result["errors"][0]["error"]) < 180
    assert "internal-db-secret-xyz" not in result["errors"][1]["error"]
    assert "lỗi hệ thống" in result["errors"][1]["error"]


def test_bulk_import_collects_duplicate_code_errors_without_aborting():
    """One row succeeds; another duplicates — second is logged, loop continues."""
    csv = (
        "student_code,full_name\n"
        "S001,A\n"
        "S001,B-duplicate\n"
        "S002,C\n"
    )

    def fake_create(*, data, admin_id):
        if data["student_code"] == "S001" and data["full_name"] == "B-duplicate":
            raise HTTPException(409, f"student_code already exists: {data['student_code']!r}")
        return {"id": "x", **data}

    with patch.object(student_service, "create_student", side_effect=fake_create):
        result = student_service.bulk_import_students(csv_content=csv, admin_id=_ADMIN_ID)

    assert result["imported"] == 2
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 3
    assert result["errors"][0]["error"] == "Mã học viên này đã có trong hệ thống."


def test_bulk_import_other_http_exception_uses_generic_vietnamese():
    csv_content = (
        "student_code,full_name\n"
        "S001,Test One\n"
    )
    with patch.object(
        student_service,
        "create_student",
        side_effect=HTTPException(500, "internal English error detail"),
    ):
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 0
    assert result["errors"][0]["error"] == "Không thể lưu học viên này do lỗi hệ thống."
    assert "internal English" not in result["errors"][0]["error"]


def test_bulk_import_multiline_cell_keeps_excel_row_number():
    csv_content = (
        'student_code,full_name,persona_notes,target_band\n'
        'S001,Test One,"Line 1\nLine 2\nLine 3",6.5\n'
        'S002,Test Two,Normal,65\n'
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 1
    assert len(result["errors"]) == 1
    assert result["errors"][0]["row"] == 3
    assert result["errors"][0]["code"] == "S002"
    assert mock_create.call_args.kwargs["data"]["persona_notes"] == "Line 1\nLine 2\nLine 3"


def test_bulk_import_us_date_in_extra_column_row_blocks_later_slash_dates():
    csv_content = (
        "student_code,full_name,target_date\n"
        "S001,Test One,12/25/2027,extra\n"
        "S002,Test Two,03/02/2027\n"
        "S003,Test Three,2027-05-01\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv_content, admin_id=_ADMIN_ID)

    assert result["imported"] == 1
    assert [c.kwargs["data"]["student_code"] for c in mock_create.call_args_list] == ["S003"]
    assert [e["row"] for e in result["errors"]] == [2, 3]
    assert "thừa cột" in result["errors"][0]["error"]
    assert "YYYY-MM-DD" in result["errors"][1]["error"]


def test_bulk_import_catches_csv_error_with_vietnamese_utf8_hint():
    mac_cr_csv = "student_code,full_name\rS001,Test One\r"
    with pytest.raises(HTTPException) as exc:
        student_service.bulk_import_students(csv_content=mac_cr_csv, admin_id=_ADMIN_ID)
    assert exc.value.status_code == 400
    assert "CSV UTF-8" in exc.value.detail


def test_bulk_import_normalizes_header_case_and_whitespace():
    csv = (
        " Student_Code , Full_Name \n"
        "S001,Test\n"
    )
    with patch.object(student_service, "create_student") as mock_create:
        result = student_service.bulk_import_students(csv_content=csv, admin_id=_ADMIN_ID)
    assert result["imported"] == 1
    assert mock_create.call_args.kwargs["data"]["student_code"] == "S001"


# ── create_student error mapping ─────────────────────────────────────

def test_create_student_raises_409_on_duplicate():
    duplicate = Exception("duplicate key value violates unique constraint")
    with patch.object(
        student_service, "supabase_admin",
        MagicMock(table=_stub_chain(insert_raises=duplicate)),
    ):
        with pytest.raises(HTTPException) as exc:
            student_service.create_student(
                data={"student_code": "S001", "full_name": "A"},
                admin_id=_ADMIN_ID,
            )
    assert exc.value.status_code == 409


def test_create_student_returns_inserted_row():
    inserted = {"id": "x", "student_code": "S001", "full_name": "A"}
    with patch.object(
        student_service, "supabase_admin",
        MagicMock(table=_stub_chain(insert_data=[inserted])),
    ):
        row = student_service.create_student(
            data={"student_code": "S001", "full_name": "A"},
            admin_id=_ADMIN_ID,
        )
    assert row == inserted


# ── _listening_summary (audit 2026-07-17 đợt 3) ──────────────────────

class _LisQ:
    def __init__(self, rows): self._rows = rows; self._range = None
    def or_(self, expression):
        from blackeye_query_double import matches_blackeye_filter
        self._rows = [r for r in self._rows if matches_blackeye_filter(r, expression)]
        return self

    def select(self, *_a, **_k): return self
    def eq(self, *_a): return self
    def order(self, *_a, **_k): return self
    def limit(self, *_a): return self
    def range(self, s, e): self._range = (s, e); return self
    def execute(self):
        rows = self._rows
        if self._range:
            s, e = self._range
            rows = rows[s:e + 1]
        return MagicMock(data=rows)


class _LisFake:
    def __init__(self, tables): self.tables = tables
    def table(self, name): return _LisQ(self.tables.get(name, []))


def _lis_att(test_id, status, score, total, created, dur=None):
    row = {"test_id": test_id, "status": status,
           "score": score if status == "submitted" else None,
           "grading_details": ([{"q": i} for i in range(total)]
                               if status == "submitted" else []),
           "created_at": created, "started_at": None, "submitted_at": None}
    if dur is not None:
        row["started_at"] = "2026-07-17T10:00:00+00:00"
        row["submitted_at"] = f"2026-07-17T10:{dur:02d}:00+00:00"
    return row


def test_listening_summary_aggregates_first_submitted_rule():
    tables = {
        "listening_test_attempts": [   # newest-first như query thật
            _lis_att("t1", "submitted", 9, 10, "2026-07-17T12:00:00+00:00", dur=10),  # retry
            _lis_att("t1", "submitted", 5, 10, "2026-07-16T12:00:00+00:00", dur=20),  # lượt nộp ĐẦU → 0.5
            _lis_att("t2", "abandoned", None, 0, "2026-07-15T12:00:00+00:00"),
        ],
        "dictation_sessions": [
            {"accuracy": 0.9, "completed_at": "2026-07-16T17:00:00+00:00",
             "created_at": "2026-07-16T17:00:00+00:00"},
        ],
        "users": [{"email": "hv@ex.com"}],
    }
    with patch.object(student_service, "supabase_admin", _LisFake(tables)):
        out = student_service._listening_summary("u1")
    assert out["attempts_total"] == 3
    assert out["attempts_submitted"] == 2
    assert out["attempts_abandoned"] == 1
    assert out["avg_accuracy"] == 0.5          # lượt NỘP đầu của t1, retry không tính
    assert out["avg_duration_seconds"] == 900  # (10p + 20p)/2
    assert out["last_attempt_at"] == "2026-07-17T12:00:00+00:00"
    assert out["dictation_total"] == 1
    assert out["dictation_avg_accuracy"] == 0.9
    assert out["user_email"] == "hv@ex.com"


@pytest.mark.parametrize("all_self_check", [False, True])
def test_listening_summary_excludes_self_check_from_accuracy_but_counts_completion(all_self_check):
    from services.listening_test_grader import grade_attempt
    graded = grade_attempt([{"q_num": 2, "user_answer": "blue"}], [
        {"q_num": 1, "answer": "reference", "scoring": "self_check"},
        {"q_num": 2, "answer": "blue", **({"scoring": "self_check"} if all_self_check else {})},
    ])
    row = _lis_att("synthetic-test", "submitted", graded["score"], 2, "2026-08-01")
    row["grading_details"] = graded["per_question"]
    with patch.object(student_service, "supabase_admin", _LisFake({"listening_test_attempts": [row]})):
        out = student_service._listening_summary("u1")
    assert out["attempts_submitted"] == 1
    assert out["avg_accuracy"] == (None if all_self_check else 1.0)


def test_listening_summary_paginates_past_1000_rows():
    """Cap newest-N từng cắt lịch sử >N (sai tổng + chọn nhầm retry làm lượt
    nộp đầu) — giờ phân trang đủ (review P2, PR #810)."""
    rows = [_lis_att(f"t{i}", "submitted", 5, 10,
                     f"2026-07-{17 - (i // 100):02d}T{i % 24:02d}:00:00+00:00")
            for i in range(1200)]
    tables = {"listening_test_attempts": rows, "dictation_sessions": [],
              "users": [{"email": "hv@ex.com"}]}
    with patch.object(student_service, "supabase_admin", _LisFake(tables)):
        out = student_service._listening_summary("u1")
    assert out["attempts_total"] == 1200          # không bị cắt ở 1000
    assert out["attempts_submitted"] == 1200


def test_choose_linked_student_prefers_the_account_name():
    andy = {"id": "andy", "full_name": "Andy (Test)", "cohort_id": "class-1",
            "updated_at": "2026-02-01T00:00:00Z"}
    vinh = {"id": "vinh", "full_name": "Vinh Tran", "cohort_id": None,
            "updated_at": "2026-01-01T00:00:00Z"}
    chosen = student_service.choose_linked_student([andy, vinh], "Vinh Tran")
    assert chosen["id"] == "vinh"
    fallback = student_service.choose_linked_student([andy, vinh], "")
    assert fallback["id"] == "andy"


def test_account_display_name_ignores_the_email_local_part():
    assert student_service.account_display_name({
        "email": "vinh@example.com",
        "user_metadata": {"full_name": "Vinh Tran"},
    }) == "Vinh Tran"
    assert student_service.account_display_name({
        "email": "vinh@example.com", "user_metadata": {},
    }) == ""


def test_listening_summary_none_without_account_or_on_error():
    assert student_service._listening_summary(None) is None

    class _Boom:
        def table(self, name): raise RuntimeError("db down")
    with patch.object(student_service, "supabase_admin", _Boom()):
        assert student_service._listening_summary("u1") is None
