"""Mục 734 (D-878, STUDENT-CSV-IMPORT-EXCEL-1): files saved by Excel import through the route."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from routers import admin_students
from services import student_service

BOM = b"\xef\xbb\xbf"
HEADER = "student_code,full_name,target_band,target_date"


class _Students:
    """students table: unique student_code, optional database failure."""

    def __init__(self):
        self.rows: list[dict] = []
        self.fail_codes: set[str] = set()

    def table(self, name):
        assert name == "students"
        return self

    def insert(self, payload):
        self._payload = payload
        return self

    def execute(self):
        code = self._payload["student_code"]
        if code in self.fail_codes:
            raise RuntimeError("relation secret_table is broken")
        if any(row["student_code"] == code for row in self.rows):
            raise RuntimeError('23505 duplicate key value violates "students_student_code_key"')
        self.rows.append(self._payload)
        return SimpleNamespace(data=[self._payload])


@pytest.fixture
def db(monkeypatch):
    fake = _Students()
    monkeypatch.setattr(student_service, "supabase_admin", fake)
    monkeypatch.setattr(admin_students, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    return fake


def _post(content: bytes | str):
    from main import app

    raw = content.encode("utf-8") if isinstance(content, str) else content
    return TestClient(app).post(
        "/admin/students/import", files={"file": ("hv.csv", raw, "text/csv")},
        headers={"Authorization": "Bearer test"})


def _import(content: bytes | str) -> dict:
    response = _post(content)
    assert response.status_code == 200, response.text
    return response.json()


def _one(cells: str) -> dict:
    return _import(f"{HEADER}\nHV001,Lan Thử,{cells}\n")


COMMA = "student_code,full_name\r\nHV001,Lan Thử\r\nHV002,Minh Thử\r\n".encode()


@pytest.mark.parametrize("content", [
    COMMA, BOM + COMMA, COMMA.replace(b",", b";"), BOM + COMMA.replace(b",", b";"),
    COMMA.replace(b"\r\n", b"\r"),
], ids=["plain", "bom", "semicolon", "bom-semicolon", "mac-cr"])
def test_every_way_excel_saves_the_file_imports(db, content):
    assert _import(content) == {"imported": 2, "errors": []}
    assert [(r["student_code"], r["full_name"], r["created_by"]) for r in db.rows] == [
        ("HV001", "Lan Thử", "admin-1"), ("HV002", "Minh Thử", "admin-1")]


def test_extra_cell_with_text_is_a_row_error_and_the_rest_imports(db):
    out = _import("student_code,full_name\nHV001,Lan\nHV002,Minh,Thử\nHV003,Hoa\n")
    assert out["imported"] == 2
    assert [(e["row"], e["code"]) for e in out["errors"]] == [(3, "HV002")]
    assert "nhiều ô hơn" in out["errors"][0]["error"]
    assert [r["student_code"] for r in db.rows] == ["HV001", "HV003"]


def test_extra_empty_cells_and_short_rows_import(db):
    assert _import(f"{HEADER}\nHV001,Lan,7,,,\nHV002,Minh\n") == {"imported": 2, "errors": []}


def test_row_numbers_match_excel_past_blank_rows_and_a_line_break_in_a_cell(db):
    out = _import('student_code;full_name\n\nHV001;"Lan\nThử"\n;\n   \n;Không mã\nHV002;\n')
    assert out["imported"] == 1
    assert [(e["row"], e["code"], e["error"]) for e in out["errors"]] == [
        (6, "", "Thiếu mã học viên (student_code)."),
        (7, "HV002", "Thiếu họ tên (full_name)."),
    ]


@pytest.mark.parametrize("cell,band", [('"6,5"', 6.5), ("6.5", 6.5), ("0", 0.0), ("9", 9.0)])
def test_band_accepts_a_decimal_comma(db, cell, band):
    assert _one(f"{cell},")["imported"] == 1
    assert db.rows[0]["target_band"] == band


@pytest.mark.parametrize("cell", ["65", "nan", "inf", "-1", "bảy", '"1,000,5"'])
def test_band_outside_0_to_9_is_a_row_error(db, cell):
    out = _one(f"{cell},")
    assert out["imported"] == 0 and db.rows == []
    assert out["errors"][0]["row"] == 2
    assert out["errors"][0]["error"].startswith("Band mục tiêu phải là số từ 0 đến 9")


def test_current_band_follows_the_same_rule(db):
    out = _import('student_code,full_name,current_band_estimate\nHV001,Lan,"5,5"\nHV002,Minh,55\n')
    assert db.rows[0]["current_band_estimate"] == 5.5
    assert out["errors"][0]["error"].startswith("Band hiện tại")


@pytest.mark.parametrize("cell,stored", [
    ("03/02/2027", "2027-02-03"), ("3/2/2027", "2027-02-03"), ("2027-02-03", "2027-02-03"),
    ("25/12/2027", "2027-12-25"),
])
def test_exam_date_is_stored_as_iso(db, cell, stored):
    assert _one(f",{cell}")["imported"] == 1
    assert db.rows[0]["target_date"] == stored


@pytest.mark.parametrize("cell", ["2027-02-30", "30/2/2027", "3/2/27", "tháng 2", "2027-2-3"])
def test_unreadable_exam_date_is_a_row_error(db, cell):
    out = _one(f",{cell}")
    assert out["imported"] == 0 and db.rows == []
    assert out["errors"][0]["error"].startswith("Ngày thi")


def test_a_month_first_file_refuses_every_slash_date(db):
    out = _import(
        f"{HEADER}\nHV001,Lan,,3/2/2027\nHV002,Minh,,2027-02-03\nHV003,Hoa,,2/25/2027\nHV004,Nam,,\n")
    assert out["imported"] == 2
    assert [r["student_code"] for r in db.rows] == ["HV002", "HV004"]
    assert [e["row"] for e in out["errors"]] == [2, 4]
    assert all("năm-tháng-ngày" in e["error"] for e in out["errors"])


@pytest.mark.parametrize("content", [
    "student_code,full_name\nHV001,Lê Thử\n".encode("cp1258", errors="replace").replace(b"?", b"\xea"),
    "student_code,full_name\nHV001,Lan\n".encode("utf-16"),
], ids=["ansi", "utf-16"])
def test_a_file_in_another_encoding_is_refused(db, content):
    response = _post(content)
    assert response.status_code == 400
    assert response.json()["detail"] == (
        "Tệp chưa đúng bảng mã. Trong Excel chọn Lưu thành, kiểu CSV UTF-8.")


@pytest.mark.parametrize("header,missing", [
    ("student_code,age", "full_name"), ("full_name;age", "student_code"),
    ("ma,ten", "student_code, full_name"),
])
def test_missing_columns_are_named(db, header, missing):
    response = _post(f"{header}\nHV001,Lan\n")
    assert response.status_code == 400
    assert response.json()["detail"] == (
        f"Tệp thiếu cột: {missing}. Cần có student_code và full_name.")


def test_an_oversized_cell_creates_nobody(db):
    response = _post("student_code,full_name\nHV001,Lan\nHV002," + "x" * 140_000 + "\n")
    assert response.status_code == 400
    assert db.rows == []


def test_database_errors_are_not_shown_and_the_import_goes_on(db):
    db.fail_codes = {"HV002"}
    out = _import("student_code,full_name\nHV001,Lan\nHV001,Lan\nHV002,Minh\nHV003,Hoa\n")
    assert out == {"imported": 2, "errors": [
        {"row": 3, "code": "HV001", "error": "Mã học viên này đã có."},
        {"row": 4, "code": "HV002", "error": "Chưa tạo được học viên này. Vui lòng thử lại."},
    ]}


def test_values_from_the_file_are_clipped_in_errors(db):
    out = _import(f"{HEADER}\n{'M' * 200},Lan,{'9' * 200},\n")
    error = out["errors"][0]
    assert len(error["code"]) <= 65
    assert "9" * 65 not in error["error"]
