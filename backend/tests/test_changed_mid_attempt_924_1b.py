"""Mục 924 (D-1197) — Đợt 1B: Reading, Listening, Writing giao với B, C, D, E, F.

- Writing giao (B, C, D, E, F): chạy LIVE trên StrictFakeDB của 909 (0 giả RPC).
- Reading & Listening (B, C, D, E, F): viết chuẩn Postgres thật (`TEST_PG_URL` +
  `PgSupabase` mở rộng + migration 068/224/306/308), KHÔNG quay về bộ giả.
- Giữ nguyên 25 dòng Đợt 1A từ `test_changed_mid_attempt_924.py`, nối tiếp dòng 1B.

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu và đề hoàn toàn bịa; không gọi AI, không ghi âm thật, không dùng sleep.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import asyncpg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

TESTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = TESTS_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from routers import reading_student, writing_student
from routers.listening import _common as listening_common
from routers.listening import attempts as listening_attempts
from services import activation_gate, credits, essay_service
import services.rate_limit as rl
from tests._pg_supabase import PgSupabase
from tests.test_changed_mid_attempt_924 import (
    ASSIGNMENT_ID,
    COHORT_ID,
    ESSAY_TEXT,
    FIXED_NOW,
    FIXED_NOW_ISO,
    INSTRUCTOR_ID,
    PROMPT_ID,
    PROMPT_V1,
    REQUEST_ID,
    STUDENT_ID,
    TEST_PG_URL,
    TSV_COLUMNS,
    USER_ID,
    _FixedDatetime,
    _build_writing_assigned_app,
    _collect_part1a_tsv,
    _extract_error,
    _row,
    _seed_writing_assigned_db,
    _temp_schema_listening_hard_delete,
    _writing_schema,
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
        db.tables["writing_assignments"].clear()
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
    "C_go_bai_giao": ("C. Giáo viên gỡ bài giao", "404 đối xứng khi bài giao đã bị gỡ", "backend/routers/writing_student.py:1773"),
    "D_roi_lop": ("D. Học viên rời lớp", "writing_student không kiểm membership khi lưu/nộp", "backend/routers/writing_student.py:2066"),
    "D_lop_bi_cat": ("D. Lớp bị cất", "Cố ý — spec 0030; bài Writing đọc được, không nộp được (spec 0068 / spec 0027 FR-004)", "backend/routers/writing_student.py:1738"),
    "E_de_bi_an": ("E. Đề bị ẩn (is_active=false)", "writing_student không lọc is_active của bài đã giao", "backend/routers/writing_student.py:1773"),
    "E_de_exam_only": ("E. Đề đặt exam_only=true", "writing_student không lọc exam_only trên bài đã giao", "backend/routers/writing_student.py:1773"),
    "F_doi_dap_an_task1": ("F. Sửa đáp án/dữ kiện Task 1 giữa lượt", "submit_my_assignment chụp prompt_image_analysis tại lúc nộp", "backend/routers/writing_student.py:2275"),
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

    if variant == "C_go_bai_giao":
        route_lay_lai = "không có (assignment đã xoá)"
        gv_thay = "không (assignment bị xoá; draft mồ côi nếu còn)"
        if code == 404:
            label = "Mất công" if has_draft else "Kẹt"
            loc = "backend/routers/writing_student.py:1797"
    elif variant == "D_lop_bi_cat":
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
        if cmd == "nop" and essay_row and essay_row.get("prompt_image_analysis") == KEY_V2:
            cham_theo = "mới (prompt_image_analysis V2)"
            label = "Chấm sai đề"
            loc = "backend/routers/writing_student.py:2275"
        elif cmd in ("mo_lai", "xem_ket_qua") and essay_row and essay_row.get("prompt_image_analysis") == KEY_V2:
            cham_theo = "mới (prompt_image_analysis V2)"
            man_viet = "dữ kiện mới (GET my-assignments trả prompt_image_analysis V2)"
            label = "Chấm sai đề"
            loc = "backend/routers/writing_student.py:1788"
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

    app = _build_writing_assigned_app(db)
    client = TestClient(app, raise_server_exceptions=False)
    rows: list[dict[str, str]] = []
    responses: dict = {}

    with block_network():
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
        assert resps["luu"].status_code == 404
        assert resps["nop"].status_code == 404
        assert resps["mo_lai"].status_code == 404
        assert by_cmd["nop"]["ket_luan"] == "Mất công"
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
        assert by_cmd["nop"]["ket_luan"] == "Chấm sai đề"
    elif variant == "F_doi_thoi_gian":
        assert resps["luu"].status_code == 410
        assert resps["nop"].status_code == 200
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is True


# ── Real Postgres tests for Reading & Listening (B..F) ──────────────────────


@pytest.mark.parametrize("skill,event", [
    ("reading", "B_qua_han_nop"),
    ("reading", "C_go_bai_giao"),
    ("reading", "D_roi_lop"),
    ("reading", "D_lop_bi_cat"),
    ("reading", "E_de_bi_an"),
    ("reading", "E_de_dat_mat_khau"),
    ("reading", "F_sua_de"),
    ("listening", "B_qua_han_nop"),
    ("listening", "C_go_bai_giao"),
    ("listening", "D_roi_lop"),
    ("listening", "D_lop_bi_cat"),
    ("listening", "E_de_bi_an"),
    ("listening", "F_sua_de"),
])
def test_reading_listening_1b_postgres(monkeypatch, skill, event):
    """Real PG harness for Reading/Listening B..F (runs when TEST_PG_URL is set)."""
    with _temp_schema_listening_hard_delete(enable_snapshot_trigger=True) as schema:
        async def _run():
            con = await asyncpg.connect(TEST_PG_URL, server_settings={"search_path": f"{schema},public"})
            try:
                test_id = uuid4()
                attempt_id = uuid4()
                await con.execute(f"INSERT INTO {schema}.users(id) VALUES ($1)", UUID(USER_ID))
                await con.execute(
                    f"INSERT INTO {schema}.students(id, user_id) VALUES ($1, $2)",
                    UUID(STUDENT_ID), UUID(USER_ID),
                )
                if skill == "reading":
                    await con.execute(
                        f"INSERT INTO {schema}.reading_tests(id, test_id, title, is_public, exam_only, public_practice_enabled) "
                        f"VALUES ($1, 'R-BIA-1B', 'Reading Bia 1B', true, false, true)",
                        test_id,
                    )
                    passage_id = uuid4()
                    await con.execute(
                        f"INSERT INTO {schema}.reading_passages(id, test_id, passage_order) VALUES ($1, $2, 1)",
                        passage_id, test_id,
                    )
                    await con.execute(
                        f"INSERT INTO {schema}.reading_questions(passage_id, q_num, answer) VALUES ($1, 1, '\"alpha\"'::jsonb)",
                        passage_id,
                    )
                    class_item_id = None
                    if event in ("B_qua_han_nop", "C_go_bai_giao", "D_roi_lop", "D_lop_bi_cat"):
                        cohort_id = uuid4()
                        ca_id = uuid4()
                        class_item_id = uuid4()
                        due_sql = "now() - interval '1 day'" if event == "B_qua_han_nop" else "now() + interval '7 days'"
                        await con.execute(
                            f"INSERT INTO {schema}.class_assignments(id, skill, content_id, title, status, due_at) "
                            f"VALUES ($1, 'reading', $2, 'Homework Bia 1B', 'published', {due_sql})",
                            ca_id, test_id,
                        )
                        if event != "C_go_bai_giao":
                            await con.execute(
                                f"INSERT INTO {schema}.class_assignment_items(id, assignment_id, student_id) "
                                f"VALUES ($1, $2, $3)",
                                class_item_id, ca_id, UUID(STUDENT_ID),
                            )
                    await con.execute(
                        f"INSERT INTO {schema}.reading_test_attempts(id, test_id, user_id, class_assignment_item_id, status, answers) "
                        f"VALUES ($1, $2, $3, $4, 'in_progress', $5::jsonb)",
                        attempt_id, test_id, UUID(USER_ID), class_item_id,
                        json.dumps([{"q_num": 1, "user_answer": "alpha"}]),
                    )
                    if event == "F_sua_de":
                        await con.execute(
                            f"UPDATE {schema}.reading_questions SET answer = '\"beta\"'::jsonb WHERE passage_id = $1 AND q_num = 1",
                            passage_id,
                        )
                        snap = await con.fetchval(
                            f"SELECT paper_snapshot FROM {schema}.reading_test_attempts WHERE id = $1", attempt_id,
                        )
                        assert snap is not None
                    elif event == "E_de_bi_an":
                        await con.execute(
                            f"UPDATE {schema}.reading_tests SET is_public = false, status = 'draft' WHERE id = $1",
                            test_id,
                        )
                    elif event == "E_de_dat_mat_khau":
                        await con.execute(
                            f"UPDATE {schema}.reading_tests SET metadata = $2::jsonb WHERE id = $1",
                            test_id, json.dumps({"access": {"password": "secret-fictional"}}),
                        )
                    db = PgSupabase(con, asyncio.get_running_loop())
                    monkeypatch.setattr(reading_student, "supabase_admin", db)
                    monkeypatch.setattr(reading_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
                    app = FastAPI()
                    app.include_router(reading_student.router)
                    client = TestClient(app, raise_server_exceptions=False)
                    save_r = client.patch(
                        f"/api/reading/test/attempts/{attempt_id}/answers",
                        json={"answers": [{"q_num": 1, "user_answer": "alpha"}]},
                    )
                    sub = client.post(
                        f"/api/reading/test/attempts/{attempt_id}/submit",
                        json={"answers": [{"q_num": 1, "user_answer": "alpha"}]},
                    )
                    reopen_r = client.get(f"/api/reading/test/{test_id}/attempts/in-progress")
                    review_r = client.get(f"/api/reading/test/attempts/{attempt_id}/review")
                    assert all(r.status_code < 500 for r in (save_r, sub, reopen_r, review_r))
                    if event == "F_sua_de":
                        assert sub.status_code == 200, sub.text
                        assert sub.json()["score"] == 1
                else:
                    await con.execute(
                        f"INSERT INTO {schema}.listening_tests(id, test_id, title, is_public, exam_only, public_practice_enabled, full_audio_storage_path) "
                        f"VALUES ($1, 'L-BIA-1B', 'Listening Bia 1B', true, false, true, NULL)",
                        test_id,
                    )
                    content_id = uuid4()
                    await con.execute(
                        f"INSERT INTO {schema}.listening_content(id, test_id, section_num, title) VALUES ($1, $2, 1, 'S1')",
                        content_id, test_id,
                    )
                    await con.execute(
                        f"INSERT INTO {schema}.listening_exercises(content_id, exercise_type, payload, order_num) "
                        f"VALUES ($1, 'completion', $2::jsonb, 1)",
                        content_id, json.dumps({"questions": [{"q_num": 1, "answer": "alpha"}]}),
                    )
                    class_item_id = None
                    if event in ("B_qua_han_nop", "C_go_bai_giao", "D_roi_lop", "D_lop_bi_cat"):
                        ca_id = uuid4()
                        class_item_id = uuid4()
                        due_sql = "now() - interval '1 day'" if event == "B_qua_han_nop" else "now() + interval '7 days'"
                        await con.execute(
                            f"INSERT INTO {schema}.class_assignments(id, skill, content_id, title, status, due_at) "
                            f"VALUES ($1, 'listening', $2, 'Homework Bia 1B', 'published', {due_sql})",
                            ca_id, test_id,
                        )
                        if event != "C_go_bai_giao":
                            await con.execute(
                                f"INSERT INTO {schema}.class_assignment_items(id, assignment_id, student_id) "
                                f"VALUES ($1, $2, $3)",
                                class_item_id, ca_id, UUID(STUDENT_ID),
                            )
                    await con.execute(
                        f"INSERT INTO {schema}.listening_test_attempts(id, test_id, user_id, class_assignment_item_id, status, answers) "
                        f"VALUES ($1, $2, $3, $4, 'in_progress', $5::jsonb)",
                        attempt_id, test_id, UUID(USER_ID), class_item_id,
                        json.dumps([{"q_num": 1, "user_answer": "alpha"}]),
                    )
                    if event == "F_sua_de":
                        await con.execute(
                            f"UPDATE {schema}.listening_exercises SET payload = $2::jsonb WHERE content_id = $1",
                            content_id, json.dumps({"questions": [{"q_num": 1, "answer": "beta"}]}),
                        )
                        snap = await con.fetchval(
                            f"SELECT paper_snapshot FROM {schema}.listening_test_attempts WHERE id = $1", attempt_id,
                        )
                        assert snap is not None
                    elif event == "E_de_bi_an":
                        await con.execute(
                            f"UPDATE {schema}.listening_tests SET is_public = false, status = 'draft' WHERE id = $1",
                            test_id,
                        )
                    db = PgSupabase(con, asyncio.get_running_loop())
                    monkeypatch.setattr(listening_attempts, "supabase_admin", db)
                    monkeypatch.setattr(listening_common, "supabase_admin", db)
                    monkeypatch.setattr(listening_attempts, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
                    app = FastAPI()
                    app.include_router(listening_attempts.user_router)
                    client = TestClient(app, raise_server_exceptions=False)
                    save_r = client.patch(
                        f"/api/listening/tests/attempts/{attempt_id}/answers",
                        json={"q_num": 1, "user_answer": "alpha"},
                    )
                    sub = client.post(
                        f"/api/listening/tests/attempts/{attempt_id}/submit",
                        json={"answers": [{"q_num": 1, "user_answer": "alpha"}]},
                    )
                    get_r = client.get(f"/api/listening/tests/attempts/{attempt_id}")
                    assert all(r.status_code < 500 for r in (save_r, sub, get_r))
                    if event == "F_sua_de":
                        assert sub.status_code == 200, sub.text
                        assert sub.json()["score"] == 1
            finally:
                await con.close()

        asyncio.run(_run())


def _reading_listening_1b_rows() -> list[dict[str, str]]:
    pg_reason = "SHMMNI=32: máy đội không khởi chạy được Postgres tạm; đã viết test Postgres thật chờ trạm Soát mã chạy hộ"
    rows: list[dict[str, str]] = []

    rl_specs = [
        # (phong, su_kien, cmds, spec_note, tep_dong, prefilled_label)
        ("Reading", "B. Quá hạn nộp của bài giao", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (validate_class_item_for_test kiểm is_accepting_submissions)", "backend/services/class_assignment_service.py:1345", "Chưa đo"),
        ("Listening", "B. Quá hạn nộp của bài giao", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (xem thêm mục 926 D-1199)", "backend/services/class_assignment_service.py:1345", "Chưa đo"),
        ("Reading", "C. Giáo viên gỡ bài giao", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (kiểm class_assignments/items)", "backend/services/class_assignment_service.py:1328", "Chưa đo"),
        ("Listening", "C. Giáo viên gỡ bài giao", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (kiểm class_assignments/items)", "backend/services/class_assignment_service.py:1328", "Chưa đo"),
        ("Reading", "D. Học viên rời lớp", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (student_is_active_in_cohort)", "backend/services/class_assignment_service.py:1348", "Chưa đo"),
        ("Listening", "D. Học viên rời lớp", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (student_is_active_in_cohort)", "backend/services/class_assignment_service.py:1348", "Chưa đo"),
        ("Reading", "D. Lớp bị cất", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn theo spec 0030 (chưa chạy PG do SHMMNI=32)", "backend/services/class_assignment_service.py:1358", "Cố ý"),
        ("Listening", "D. Lớp bị cất", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn theo spec 0030 (chưa chạy PG do SHMMNI=32)", "backend/services/class_assignment_service.py:1358", "Cố ý"),
        ("Reading", "E. Đề bị ẩn (lượt tự luyện đang mở)", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn theo chú thích migration 306 (chưa chạy PG do SHMMNI=32)", "backend/migrations/306_mock_paper_policy_and_admission.sql", "Giữ"),
        ("Listening", "E. Đề bị ẩn (lượt tự luyện đang mở)", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn theo chú thích migration 306 (chưa chạy PG do SHMMNI=32)", "backend/migrations/306_mock_paper_policy_and_admission.sql", "Giữ"),
        ("Reading", "E. Đề bị đặt mật khẩu giữa lượt", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Cần Postgres thật (_require_test_unlocked F1 đọc metadata.access.password)", "backend/routers/reading_student.py:824", "Chưa đo"),
        ("Reading", "F. Sửa đề giữa lượt (đổi đáp án/chữ/bớt câu/giờ)", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn: trigger trg_capture_mock_paper_snapshot (mig 306, bật 308); chưa chạy PG do SHMMNI=32", "backend/migrations/306_mock_paper_policy_and_admission.sql:1", "Giữ"),
        ("Listening", "F. Sửa đề giữa lượt (đổi đáp án/chữ/bớt câu/giờ)", ("luu", "nop", "mo_lai", "xem_ket_qua"),
         "Điền sẵn: trigger trg_capture_mock_paper_snapshot (mig 306, bật 308); chưa chạy PG do SHMMNI=32", "backend/migrations/306_mock_paper_policy_and_admission.sql:1", "Giữ"),
    ]
    for phong, su_kien, cmds, spec_note, base_loc, label in rl_specs:
        for cmd in cmds:
            if phong == "Reading":
                cmd_loc = {
                    "luu": "backend/routers/reading_student.py:2442",
                    "nop": "backend/routers/reading_student.py:1621",
                    "mo_lai": "backend/routers/reading_student.py:2416",
                    "xem_ket_qua": "backend/routers/reading_student.py:2142",
                }[cmd]
                route_lay_lai = "GET /api/reading/test/{test_id}/attempts/in-progress"
            else:
                cmd_loc = {
                    "luu": "backend/routers/listening/attempts.py:1278",
                    "nop": "backend/routers/listening/attempts.py:1813",
                    "mo_lai": "backend/routers/listening/attempts.py:2201",
                    "xem_ket_qua": "backend/routers/listening/attempts.py:2201",
                }[cmd]
                route_lay_lai = "GET /api/listening/tests/attempts/{id}"
            loc = base_loc if label in ("Cố ý", "Giữ") else cmd_loc
            rows.append(_row(
                phong=phong,
                su_kien=su_kien,
                lenh_goi=cmd,
                ma_http="chua_do",
                ma_loi="SHMMNI_32",
                cau_tra_ve=pg_reason,
                bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai=route_lay_lai,
                cham_theo_de="cũ (bản chụp trigger mig 306/308)" if su_kien.startswith("F.") else "chưa đo trên PG",
                giao_vien_thay="chưa đo trên PG",
                man_viet_hien_de="không áp dụng",
                spec_quyet_dinh=spec_note,
                tep_dong=loc,
                ket_luan=label,
            ))
    return rows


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
    lines = [ln for ln in first.splitlines() if ln.strip()]
    # header + 25 (Part 1A) + 8*4 (Writing giao 1B) + 13*4 (Reading/Listening 1B) = 1 + 25 + 32 + 52 = 110
    assert len(lines) == 110


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_part1a_and_1b_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
