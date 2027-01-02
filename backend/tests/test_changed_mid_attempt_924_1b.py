"""Mục 924 (D-1197) — Đợt 1B: Reading, Listening, Writing giao với B, C, D, E, F.

- Writing giao (B, C, D, E, F): chạy LIVE trên StrictFakeDB của 909 (0 giả RPC).
- Reading & Listening (B, C, D, E, F): viết chuẩn Postgres thật (`TEST_PG_URL` +
  `PgSupabase` mở rộng + migration 068/224/306/308), KHÔNG quay về bộ giả.
- Giữ nguyên 27 dòng Đợt 1A từ `test_changed_mid_attempt_924.py`, nối tiếp dòng 1B.

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu và đề hoàn toàn bịa; không gọi AI, không ghi âm thật, không dùng sleep.
"""

from __future__ import annotations

import csv
import io
import sys
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

TESTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = TESTS_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from routers import instructor, writing_student
from services import activation_gate, credits, essay_service
import services.rate_limit as rl
from tests.test_changed_mid_attempt_924 import (
    ASSIGNMENT_ID,
    COHORT_ID,
    ESSAY_TEXT,
    FIXED_NOW,
    FIXED_NOW_ISO,
    INSTRUCTOR_ID,
    REQUEST_ID,
    STUDENT_ID,
    TSV_COLUMNS,
    _FixedDatetime,
    _build_writing_assigned_app,
    _collect_part1a_tsv,
    _extract_error,
    _row,
    _seed_writing_assigned_db,
)
from tests._fake_db_909 import block_network

KEY_V1 = {"facts": ["fictional chart trend A rising from 10 to 20"]}
KEY_V2 = {"facts": ["fictional chart trend B falling from 90 to 10"]}


def _seed_writing_db_1b(variant: str):
    db = _seed_writing_assigned_db()
    # Ensure student_cohort_memberships exists in schema & seed
    db._schema.setdefault("student_cohort_memberships", set()).update({
        "id", "student_id", "cohort_id", "is_active", "joined_at", "left_at",
    })
    db.tables["student_cohort_memberships"] = [{
        "id": str(UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01")),
        "student_id": STUDENT_ID,
        "cohort_id": COHORT_ID,
        "is_active": True,
        "joined_at": FIXED_NOW_ISO,
        "left_at": None,
    }]

    if variant == "B_qua_han_nop":
        db.tables["writing_assignments"][0]["deadline"] = (FIXED_NOW - timedelta(days=1)).isoformat()
    elif variant == "C_go_bai_giao":
        pass  # xoá bằng route thật trong _run_writing_1b_case
    elif variant == "D_roi_lop":
        db.tables["student_cohort_memberships"][0]["is_active"] = False
        db.tables["student_cohort_memberships"][0]["left_at"] = FIXED_NOW_ISO
    elif variant == "D_lop_bi_cat":
        db.tables["cohorts"][0]["is_active"] = False
        db.tables["cohorts"][0]["archived_at"] = FIXED_NOW_ISO
    elif variant == "E_de_bi_an":
        db.tables["writing_prompts"][0]["is_active"] = False
    elif variant == "E_de_exam_only":
        db.tables["writing_prompts"][0]["exam_only"] = True
    elif variant == "F_doi_dap_an_task1":
        db.tables["writing_prompts"][0]["task_type"] = "task1_academic"
        db.tables["writing_prompts"][0]["prompt_image_url"] = "charts/fictional-924.png"
        db.tables["writing_prompts"][0]["prompt_image_analysis"] = KEY_V2
        db.tables["writing_prompts"][0]["prompt_image_analysis_reviewed"] = True
    elif variant == "F_doi_thoi_gian":
        db.tables["writing_assignments"][0]["is_timed"] = True
        db.tables["writing_assignments"][0]["started_at"] = (FIXED_NOW - timedelta(minutes=10)).isoformat()
        db.tables["writing_assignments"][0]["time_limit_minutes"] = 5
    else:
        raise ValueError(f"Unknown variant: {variant}")
    return db


_WRITING_VARIANT_META = {
    "B_qua_han_nop": ("B. Quá hạn nộp của bài giao", "Không kiểm deadline trong draft/submit", "backend/routers/writing_student.py:2160"),
    "C_go_bai_giao": ("C. Giáo viên gỡ bài giao", "Không gỡ được bài đã bắt đầu: 409 (A-08, khoá ngoại migration 324)", "backend/services/writing_assignment_delete_guard.py:60"),
    "D_roi_lop": ("D. Học viên rời lớp", "writing_student không kiểm membership khi lưu/nộp", "backend/routers/writing_student.py:2066"),
    "D_lop_bi_cat": ("D. Lớp bị cất", "Cố ý — spec 0030; bài Writing đọc được, không nộp được (spec 0068 / spec 0027 FR-004)", "backend/routers/writing_student.py:1738"),
    "E_de_bi_an": ("E. Đề bị ẩn (is_active=false)", "writing_student không lọc is_active của bài đã giao", "backend/routers/writing_student.py:1773"),
    "E_de_exam_only": ("E. Đề đặt exam_only=true", "writing_student không lọc exam_only trên bài đã giao", "backend/routers/writing_student.py:1773"),
    "F_doi_dap_an_task1": ("F. Sửa dữ kiện Task 1 giữa lượt, ảnh không đổi", "Chấm theo dữ kiện đã sửa của cùng một ảnh", "backend/routers/writing_student.py:2275"),
    "F_doi_thoi_gian": ("F. Rút ngắn time_limit_minutes giữa lượt", "save trả 410, submit vẫn nhận auto_submitted=true", "backend/routers/writing_student.py:2090"),
}


def _classify_writing_1b(variant: str, cmd: str, resp, db, grader_calls: list[dict]):
    code = resp.status_code
    err_code, err_msg = _extract_error(resp)
    has_draft = bool(db.tables["writing_drafts"])
    essay_row = db.tables["writing_essays"][0] if db.tables["writing_essays"] else None
    bang_con = (
        "writing_essays" if essay_row else ("writing_drafts" if has_draft else "không có")
    )
    route_lay_lai = "GET /api/writing/my-assignments/{id}"
    cham_theo = "cũ" if essay_row else "chưa nộp"
    man_viet = "chưa tải lại"
    gv_thay = "có (writing_essays)" if essay_row else ("có (writing_drafts)" if has_draft else "không")
    su_kien, spec, base_loc = _WRITING_VARIANT_META[variant]
    loc = base_loc
    label = "Giữ"

    if variant == "D_lop_bi_cat":
        spec = "Spec 0030; spec 0068 / spec 0027 FR-004 (đọc được, không nộp được)"
        if cmd in ("luu", "nop") and code == 409 and err_code == "cohort_archived":
            label = "Cố ý"
            loc = "backend/routers/writing_student.py:1742"
        elif cmd == "mo_lai" and code == 200 and resp.json().get("assignment", {}).get("class_archived") is True:
            label = "Cố ý"
            loc = "backend/routers/writing_student.py:1925"
        elif cmd == "xem_ket_qua" and code == 404:
            label = "Cố ý"
            loc = "backend/routers/writing_student.py:2567"
    elif variant == "F_doi_dap_an_task1":
        if essay_row and essay_row.get("prompt_image_analysis") == KEY_V2:
            cham_theo = "cũ (cùng đề, cùng ảnh; dữ kiện đã sửa)"
    elif variant == "F_doi_thoi_gian":
        if cmd == "luu" and code == 410:
            label = "Giữ"
            loc = "backend/routers/writing_student.py:2091"
        elif cmd == "nop" and code == 200 and essay_row:
            assign = db.tables["writing_assignments"][0]
            cham_theo = "cũ"
            spec = f"auto_submitted={assign.get('auto_submitted')}"
            label = "Giữ"
            loc = "backend/routers/writing_student.py:2326"
    elif cmd == "nop" and code == 200 and essay_row:
        cham_theo = "cũ"
        route_lay_lai = "GET /api/writing/my-assignments/{id}/submission"
        label = "Giữ"
    elif cmd == "xem_ket_qua" and code == 200 and essay_row:
        cham_theo = "cũ"
        route_lay_lai = "GET /api/writing/my-assignments/{id}/submission"
        label = "Giữ"
    elif code >= 400 and variant not in ("D_lop_bi_cat",):
        label = "Kẹt"

    return _row(
        phong="Writing giao",
        su_kien=su_kien,
        lenh_goi=cmd,
        ma_http=str(code),
        ma_loi=err_code,
        cau_tra_ve=err_msg,
        bang_con_du_lieu=bang_con,
        route_lay_lai=route_lay_lai,
        cham_theo_de=cham_theo,
        giao_vien_thay=gv_thay,
        man_viet_hien_de=man_viet,
        spec_quyet_dinh=spec,
        tep_dong=loc,
        ket_luan=label,
    )


def _run_writing_1b_case(variant: str, *, monkeypatch) -> tuple[list[dict[str, str]], dict]:
    db = _seed_writing_db_1b(variant)
    grader_calls: list[dict] = []

    async def _fake_bg_grade(essay_id: str, job_id: str):
        hit = next((e for e in db.tables.get("writing_essays", []) if e.get("id") == essay_id), None)
        grader_calls.append({"essay_id": essay_id, "job_id": job_id, "essay": hit})

    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(writing_student, "datetime", _FixedDatetime)
    monkeypatch.setattr(writing_student, "has_writing_permission", lambda perms: True)
    monkeypatch.setattr(writing_student, "get_user_access_code_permissions", lambda uid: {"writing": True})
    monkeypatch.setattr(writing_student, "student_has_writing_assignment", lambda sid: True)
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(activation_gate, "ensure_account_active", lambda uid: None)
    monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
    monkeypatch.setattr(essay_service, "_bg_grade_essay", _fake_bg_grade)
    monkeypatch.setattr(writing_student, "_refresh_writing_renderer_lease", lambda aid, sid: None)
    monkeypatch.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

    monkeypatch.setattr(instructor, "supabase_admin", db)
    monkeypatch.setattr(instructor, "instructor_db", lambda me: db)
    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value={"id": INSTRUCTOR_ID, "role": "instructor"}))
    app = _build_writing_assigned_app(db)
    client = TestClient(app, raise_server_exceptions=False)
    rows: list[dict[str, str]] = []
    responses: dict = {}

    with block_network():
        if variant == "C_go_bai_giao":
            responses["go"] = client.delete(f"/instructor/assignments/{ASSIGNMENT_ID}")
        for cmd, call in (
            ("luu", lambda: client.patch(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/draft", json={"draft_text": ESSAY_TEXT})),
            ("nop", lambda: client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit", json={"essay_text": ESSAY_TEXT, "request_id": REQUEST_ID})),
            ("mo_lai", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")),
            ("xem_ket_qua", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submission", params={"request_id": REQUEST_ID})),
        ):
            resp = call()
            responses[cmd] = resp
            rows.append(_classify_writing_1b(variant, cmd, resp, db, grader_calls))

    return rows, {"db": db, "responses": responses, "grader_calls": grader_calls}


# ── Live Writing giao tests (B, C, D, E, F) ─────────────────────────────────


@pytest.mark.parametrize("variant", list(_WRITING_VARIANT_META.keys()))
def test_writing_assigned_1b_mid_attempt(monkeypatch, variant):
    rows, ev = _run_writing_1b_case(variant, monkeypatch=monkeypatch)
    by_cmd = {r["lenh_goi"]: r for r in rows}
    resps = ev["responses"]

    if variant == "B_qua_han_nop":
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
        assert resps["mo_lai"].status_code == 200
        assert resps["xem_ket_qua"].status_code == 200
    elif variant == "C_go_bai_giao":
        assert resps["go"].status_code == 409
        assert [resps[c].status_code for c in ("luu", "nop", "mo_lai", "xem_ket_qua")] == [200] * 4
    elif variant == "D_roi_lop":
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
    elif variant == "D_lop_bi_cat":
        assert resps["luu"].status_code == 409
        assert resps["nop"].status_code == 409
        assert resps["mo_lai"].status_code == 200
        assert resps["mo_lai"].json()["assignment"]["class_archived"] is True
        assert by_cmd["nop"]["ket_luan"] == "Cố ý"
    elif variant in ("E_de_bi_an", "E_de_exam_only"):
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
    elif variant == "F_doi_dap_an_task1":
        assert resps["nop"].status_code == 200
        assert ev["db"].tables["writing_essays"][0]["prompt_image_analysis"] == KEY_V2
        assert by_cmd["nop"]["ket_luan"] == "Giữ"
    elif variant == "F_doi_thoi_gian":
        assert resps["luu"].status_code == 410
        assert resps["nop"].status_code == 200
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is True


def _reading_listening_1b_rows() -> list[dict[str, str]]:
    """Đo thật khi có ``TEST_PG_URL``; không có thì bỏ trống, không điền sẵn nhãn."""
    from tests._full_schema_924 import pg_ready
    from tests.test_changed_mid_attempt_924_1b_pg import measured_rows

    return measured_rows() if pg_ready() else []


def _collect_part1a_and_1b_tsv() -> str:
    part1a_tsv = _collect_part1a_tsv()
    reader = csv.DictReader(io.StringIO(part1a_tsv), delimiter="\t")
    rows = list(reader)

    for variant in _WRITING_VARIANT_META:
        mp = pytest.MonkeyPatch()
        try:
            v_rows, _ = _run_writing_1b_case(variant, monkeypatch=mp)
            rows.extend(v_rows)
        finally:
            mp.undo()

    rows.extend(_reading_listening_1b_rows())

    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_part1a_plus_1b_tsv_deterministic_two_runs():
    first = _collect_part1a_and_1b_tsv()
    second = _collect_part1a_and_1b_tsv()
    assert first == second


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_part1a_and_1b_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
