"""Mục 924 (D-1197) — Đợt 2: A, G, H, K cho Reading/Listening/Writing giao + Writing tự luyện (A, E, F, G, H, K).

- Writing giao (A, G, K): chạy LIVE trên StrictFakeDB của 909 (0 giả RPC). `H` là `bỏ` theo ma trận 924.md.
- Reading & Listening (A, G, H, K) và Writing tự luyện (A, E, F, G, H, K): dùng `full_db()`
  (Postgres thật tạm từ mọi migration trong `backend/tests/_full_schema_924.py`).
- Xuất bảng riêng `AVER-TIEN-DO/muc-cho-antigravity/924-bang-dot-2.tsv` (không ghi đè bảng 1A+1B).
- Theo thư `0940` §1: chỉ dòng `nop` mang nhãn "Chấm sai đề".

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu và đề hoàn toàn bịa; không gọi AI, không ghi âm thật, không dùng sleep.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import sys
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

TESTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = TESTS_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from routers import admin_writing_prompts, reading_student, writing_student
from routers.listening import _common as listening_common
from routers.listening import attempts as listening_attempts
from services import (
    activation_gate,
    credits,
    essay_service,
    maintenance_guard,
    writing_self_practice,
)
import services.rate_limit as rl
from tests._fake_db_909 import block_network
from tests._full_schema_924 import drop_template, full_db
from tests.test_changed_mid_attempt_924 import (
    ADMIN_ID,
    ASSIGNMENT_ID,
    ESSAY_TEXT,
    FIXED_NOW,
    KEY_V1 as LISTENING_KEY_V1,
    PROMPT_ID,
    PROMPT_V1,
    PROMPT_V2,
    REQUEST_ID,
    STUDENT_ID,
    TSV_COLUMNS,
    USER_ID,
    _FixedDatetime,
    _build_writing_assigned_app,
    _extract_error,
    _listening_payload,
    _row,
    _seed_writing_assigned_db,
)


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _wire_supabase(mp, db):
    for name, module in list(sys.modules.items()):
        if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
            mp.setattr(module, "supabase_admin", db)


def _seed_writing_db_dot2(variant: str):
    db = _seed_writing_assigned_db()
    assign = db.tables["writing_assignments"][0]
    if variant == "A_trong_gia_han":
        assign["is_timed"] = True
        assign["time_limit_minutes"] = 40
        assign["started_at"] = (FIXED_NOW - timedelta(minutes=39)).isoformat()
    elif variant == "A_vua_qua_gia_han":
        assign["is_timed"] = True
        assign["time_limit_minutes"] = 40
        assign["started_at"] = (FIXED_NOW - timedelta(minutes=41)).isoformat()
    elif variant == "A_hom_sau":
        assign["is_timed"] = True
        assign["time_limit_minutes"] = 40
        assign["started_at"] = (FIXED_NOW - timedelta(days=1)).isoformat()
    elif variant in ("G_het_quyen_co_bai_giao", "G_het_quyen_khong_bai_giao", "K_bao_tri_sau_khi_mo"):
        pass
    else:
        raise ValueError(f"Unknown Writing dot2 variant: {variant}")
    return db


_WRITING_DOT2_META = {
    "A_trong_gia_han": ("A. Quá giờ làm bài (còn 1p trước hạn giờ)", "Chưa hết giờ: _compute_timer_state is_expired=False", "backend/routers/writing_student.py:1013"),
    "A_vua_qua_gia_han": ("A. Quá giờ làm bài (vừa qua hạn giờ 1p)", "Không có gia hạn riêng: save trả 410, submit vẫn nhận auto_submitted=true", "backend/routers/writing_student.py:2091"),
    "A_hom_sau": ("A. Quá giờ làm bài (hôm sau)", "Không có trần 24h như R/L: save trả 410, submit vẫn nhận auto_submitted=true", "backend/routers/writing_student.py:2326"),
    "G_het_quyen_co_bai_giao": ("G. Hết quyền học / mã hết hạn (còn bài giao)", "Cầu nối WF: student_has_writing_assignment vẫn cho qua", "backend/routers/writing_student.py:2203"),
    "G_het_quyen_khong_bai_giao": ("G. Hết quyền học / mã hết hạn (không có bài giao)", "require_writing_permission chặn 403", "backend/routers/writing_student.py:236"),
    "K_bao_tri_sau_khi_mo": ("K. Bật bảo trì sau khi đã bắt đầu", "Cố ý chặn mở mới (spec 0067 FR-016); lượt đang mở vẫn lưu/nộp được", "backend/routers/writing_student.py:2923"),
}


def _run_writing_dot2_case(variant: str, *, monkeypatch) -> tuple[list[dict[str, str]], dict]:
    db = _seed_writing_db_dot2(variant)
    grader_calls: list[dict] = []

    async def _fake_bg_grade(essay_id: str, job_id: str):
        hit = next((e for e in db.tables.get("writing_essays", []) if e.get("id") == essay_id), None)
        grader_calls.append({"essay_id": essay_id, "job_id": job_id, "essay": hit})

    has_perm = variant not in ("G_het_quyen_co_bai_giao", "G_het_quyen_khong_bai_giao")
    has_bridge = variant != "G_het_quyen_khong_bai_giao"

    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(writing_student, "datetime", _FixedDatetime)
    monkeypatch.setattr(writing_student, "has_writing_permission", lambda perms: has_perm)
    monkeypatch.setattr(writing_student, "get_user_access_code_permissions", lambda uid: {"writing": has_perm})
    monkeypatch.setattr(writing_student, "student_has_writing_assignment", lambda sid: has_bridge)
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(activation_gate, "ensure_account_active", lambda uid: None)
    monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
    monkeypatch.setattr(essay_service, "_bg_grade_essay", _fake_bg_grade)
    monkeypatch.setattr(writing_student, "_refresh_writing_renderer_lease", lambda aid, sid: None)
    monkeypatch.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

    if variant == "K_bao_tri_sau_khi_mo":
        async def _maint_503(*_a, **_kw):
            raise HTTPException(503, {"error_code": "maintenance_mode", "message": "Hệ thống đang bảo trì."})

        monkeypatch.setattr(writing_student, "ablock_new_work", _maint_503)
        monkeypatch.setattr(writing_student, "ablock_new_work_unless_resuming", _maint_503)
        monkeypatch.setattr(writing_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID, "email": "hv924@example.test"}))

    app = _build_writing_assigned_app(db)
    # Remove override for G_het_quyen_khong_bai_giao so real require_writing_permission executes
    if variant == "G_het_quyen_khong_bai_giao":
        app.dependency_overrides.pop(writing_student.require_writing_permission, None)

    client = TestClient(app, raise_server_exceptions=False)
    su_kien, spec, base_loc = _WRITING_DOT2_META[variant]
    rows: list[dict[str, str]] = []
    responses: dict = {}

    with block_network():
        cmds = [
            ("luu", lambda: client.patch(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/draft", json={"draft_text": ESSAY_TEXT})),
            ("nop", lambda: client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit", json={"essay_text": ESSAY_TEXT, "request_id": REQUEST_ID})),
            ("mo_lai", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")),
            ("xem_ket_qua", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submission", params={"request_id": REQUEST_ID})),
        ]
        if variant == "K_bao_tri_sau_khi_mo":
            cmds.insert(0, ("mo_moi", lambda: client.post("/api/writing/self-practice/sessions", json={"prompt_id": PROMPT_ID})))

        for cmd, fn in cmds:
            resp = fn()
            responses[cmd] = resp
            err_code, err_msg = _extract_error(resp)
            essay_row = db.tables["writing_essays"][0] if db.tables["writing_essays"] else None
            has_draft = bool(db.tables["writing_drafts"])
            bang_con = "writing_essays" if essay_row else ("writing_drafts" if has_draft else "không có")
            loc = base_loc
            label = "Giữ"
            note = spec

            if variant == "K_bao_tri_sau_khi_mo" and cmd == "mo_moi":
                label = "Cố ý" if resp.status_code == 503 else "Nói sai"
                note = "Spec 0067 FR-016: chặn mở bài mới khi bảo trì"
                loc = "backend/routers/writing_student.py:3495"
            elif variant == "G_het_quyen_khong_bai_giao" and resp.status_code == 403:
                label = "Mất công" if has_draft else "Kẹt"
                loc = "backend/routers/writing_student.py:238"
            elif variant in ("A_vua_qua_gia_han", "A_hom_sau"):
                if cmd == "luu" and resp.status_code == 410:
                    label = "Giữ"
                    loc = "backend/routers/writing_student.py:2091"
                elif cmd == "nop" and resp.status_code == 200 and essay_row:
                    note = f"auto_submitted={db.tables['writing_assignments'][0].get('auto_submitted')}"
                    label = "Giữ"
                    loc = "backend/routers/writing_student.py:2326"
            elif resp.status_code >= 400:
                label = "Kẹt"

            rows.append(_row(
                phong="Writing giao",
                su_kien=su_kien,
                lenh_goi=cmd,
                ma_http=str(resp.status_code),
                ma_loi=err_code,
                cau_tra_ve=err_msg,
                bang_con_du_lieu=bang_con,
                route_lay_lai="GET /api/writing/my-assignments/{id}/submission" if essay_row else "GET /api/writing/my-assignments/{id}",
                cham_theo_de="cũ" if essay_row else "chưa nộp",
                giao_vien_thay="có (writing_essays)" if essay_row else ("có (writing_drafts)" if has_draft else "không"),
                man_viet_hien_de="chưa tải lại",
                spec_quyet_dinh=note,
                tep_dong=loc,
                ket_luan=label,
            ))

    return rows, {"db": db, "responses": responses, "grader_calls": grader_calls}


# ── Live Writing giao Đợt 2 tests (A, G, K) ─────────────────────────────────


@pytest.mark.parametrize("variant", list(_WRITING_DOT2_META.keys()))
def test_writing_assigned_dot2_mid_attempt(monkeypatch, variant):
    rows, ev = _run_writing_dot2_case(variant, monkeypatch=monkeypatch)
    resps = ev["responses"]
    if variant == "A_trong_gia_han":
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is False
    elif variant in ("A_vua_qua_gia_han", "A_hom_sau"):
        assert resps["luu"].status_code == 410
        assert resps["nop"].status_code == 200
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is True
    elif variant == "G_het_quyen_co_bai_giao":
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
    elif variant == "G_het_quyen_khong_bai_giao":
        assert resps["luu"].status_code == 403
        assert resps["nop"].status_code == 403
    elif variant == "K_bao_tri_sau_khi_mo":
        assert resps["mo_moi"].status_code == 503
        assert resps["luu"].status_code == 200
        assert resps["nop"].status_code == 200
        assert resps["mo_lai"].status_code == 200
        assert resps["xem_ket_qua"].status_code == 200


# ── Real Postgres tests: Reading & Listening (A, G, H, K) via full_db() ─────


@pytest.mark.parametrize("skill,event", [
    ("reading", "A_trong_gia_han"),
    ("reading", "A_vua_qua_gia_han"),
    ("reading", "A_hom_sau"),
    ("reading", "G_het_quyen"),
    ("reading", "H_mo_luot_moi_the_khac"),
    ("reading", "K_bao_tri"),
    ("listening", "A_trong_gia_han"),
    ("listening", "A_vua_qua_gia_han"),
    ("listening", "A_hom_sau"),
    ("listening", "G_het_quyen"),
    ("listening", "H_mo_luot_moi_the_khac"),
    ("listening", "K_bao_tri"),
])
def test_reading_listening_dot2_postgres(monkeypatch, skill, event):
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        test_id = uuid4()
        execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924d2@example.test')", UUID(USER_ID))
        execute(
            "INSERT INTO public.students(id, user_id, student_code, full_name) VALUES ($1, $2, 'STU924', 'Hoc Vien Bia')",
            UUID(STUDENT_ID), UUID(USER_ID),
        )
        _wire_supabase(mp, db)

        async def _maint_503(*_a, **_kw):
            raise HTTPException(503, {"error_code": "maintenance_mode", "message": "Hệ thống đang bảo trì."})

        def _maint_503_sync(*_a, **_kw):
            raise HTTPException(503, {"error_code": "maintenance_mode", "message": "Hệ thống đang bảo trì."})

        if skill == "reading":
            passage_id = uuid4()
            execute(
                "INSERT INTO public.reading_tests(id, test_id, title, status, is_public, exam_only, public_practice_enabled, time_limit_minutes) "
                "VALUES ($1, 'R-BIA-D2', 'Reading Bia D2', 'published', true, false, true, 60)",
                test_id,
            )
            execute(
                "INSERT INTO public.reading_passages(id, test_id, passage_order, body_markdown, title) "
                "VALUES ($1, $2, 1, 'Fictional passage text.', 'Passage 1')",
                passage_id, test_id,
            )
            execute(
                "INSERT INTO public.reading_questions(passage_id, q_num, question_type, prompt, answer, order_num) "
                "VALUES ($1, 1, 'completion', 'Cau 1', $2::jsonb, 1)",
                passage_id, "alpha",
            )
            mp.setattr(reading_student, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
            mp.setattr(reading_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
            app = FastAPI()
            app.include_router(reading_student.router)
            client = TestClient(app, raise_server_exceptions=False)
            with block_network():
                start = client.post(f"/api/reading/test/{test_id}/attempts", json={})
                assert start.status_code == 200, start.text
                attempt_id = start.json().get("attempt_id") or start.json()["id"]
                one = f"/api/reading/test/attempts/{attempt_id}"
                assert client.patch(f"{one}/answers", json={"q_num": 1, "user_answer": "alpha"}).status_code == 200
                if event in ("A_trong_gia_han", "A_vua_qua_gia_han", "A_hom_sau"):
                    mins = {"A_trong_gia_han": 62, "A_vua_qua_gia_han": 67, "A_hom_sau": 1500}[event]
                    execute("ALTER TABLE public.reading_test_attempts DISABLE TRIGGER USER")
                    execute(
                        f"UPDATE public.reading_test_attempts SET started_at = now() - interval '{mins} minutes', "
                        f"resume_expires_at = now() - interval '{max(mins - 1440, 0)} minutes' + interval '1 hour' WHERE id = $1",
                        UUID(attempt_id),
                    )
                    execute("ALTER TABLE public.reading_test_attempts ENABLE TRIGGER USER")
                elif event == "H_mo_luot_moi_the_khac":
                    start2 = client.post(f"/api/reading/test/{test_id}/attempts", json={"force_new": True})
                    assert start2.status_code < 500
                elif event == "K_bao_tri":
                    mp.setattr(reading_student, "block_new_work", _maint_503_sync)
                    mp.setattr(reading_student, "ablock_new_work", _maint_503)
                    assert client.post(f"/api/reading/test/{test_id}/attempts", json={}).status_code == 503
                save_r = client.patch(f"{one}/answers", json={"q_num": 1, "user_answer": "alpha"})
                sub_r = client.post(f"{one}/submit", json={})
                reopen_r = client.get(f"/api/reading/test/{test_id}/attempts/in-progress")
                review_r = client.get(f"{one}/review")
                assert all(r.status_code < 500 for r in (save_r, sub_r, reopen_r, review_r))
        else:
            content_id = uuid4()
            execute(
                "INSERT INTO public.listening_tests(id, test_id, title, status, is_public, full_audio_storage_path, full_audio_duration_seconds) "
                "VALUES ($1, 'L-BIA-D2', 'Listening Bia D2', 'published', true, 'bia/924_d2.mp3', 60)",
                test_id,
            )
            execute(
                "INSERT INTO public.listening_content(id, test_id, section_num, title, source_type, audio_duration_seconds, "
                "audio_size_bytes, accent_tag, transcript, status) "
                "VALUES ($1, $2, 1, 'S1', 'test_section', 60, 1000, 'uk_rp', 'Loi thoai bia', 'published')",
                content_id, test_id,
            )
            execute(
                "INSERT INTO public.listening_exercises(content_id, exercise_type, payload, order_num, status) "
                "VALUES ($1, 'mini_test', $2::jsonb, 1, 'published')",
                content_id, _listening_payload(LISTENING_KEY_V1),
            )
            for module in (listening_attempts, listening_common):
                mp.setattr(module, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
            app = FastAPI()
            app.include_router(listening_attempts.user_router)
            client = TestClient(app, raise_server_exceptions=False)
            with block_network():
                start = client.post(f"/api/listening/tests/{test_id}/attempts", json={})
                assert start.status_code == 200, start.text
                attempt_id = start.json().get("attempt_id") or start.json()["id"]
                one = f"/api/listening/tests/attempts/{attempt_id}"
                assert client.patch(f"{one}/answers", json={"q_num": 1, "user_answer": "alpha"}).status_code == 200
                if event in ("A_trong_gia_han", "A_vua_qua_gia_han", "A_hom_sau"):
                    mins = {"A_trong_gia_han": 62, "A_vua_qua_gia_han": 67, "A_hom_sau": 1500}[event]
                    execute("ALTER TABLE public.listening_test_attempts DISABLE TRIGGER USER")
                    execute(
                        f"UPDATE public.listening_test_attempts SET started_at = now() - interval '{mins} minutes', "
                        f"resume_expires_at = now() - interval '{max(mins - 1440, 0)} minutes' + interval '1 hour' WHERE id = $1",
                        UUID(attempt_id),
                    )
                    execute("ALTER TABLE public.listening_test_attempts ENABLE TRIGGER USER")
                elif event == "H_mo_luot_moi_the_khac":
                    start2 = client.post(f"/api/listening/tests/{test_id}/attempts", json={"force_new": True})
                    assert start2.status_code < 500
                elif event == "K_bao_tri":
                    mp.setattr(listening_attempts, "ablock_new_work_unless_resuming", _maint_503)
                save_r = client.patch(f"{one}/answers", json={"q_num": 1, "user_answer": "alpha"})
                sub_r = client.post(f"{one}/submit", json={})
                reopen_r = client.get(f"/api/listening/tests/{test_id}/attempts/in-progress")
                get_r = client.get(one)
                assert all(r.status_code < 500 for r in (save_r, sub_r, reopen_r, get_r))


# ── Real Postgres tests: Writing tự luyện (A, E, F, G, H, K) via full_db() ──


@pytest.mark.parametrize("event", [
    "A_hom_sau",
    "E_de_bi_an",
    "E_de_exam_only",
    "F_doi_dap_an_task1",
    "G_het_quyen",
    "H_mo_luot_moi_the_khac",
    "K_bao_tri",
])
def test_writing_self_practice_dot2_postgres(monkeypatch, event):
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924sp2@example.test')", UUID(USER_ID))
        execute(
            "INSERT INTO public.students(id, user_id, student_code, full_name) VALUES ($1, $2, 'STU924', 'Hoc Vien Bia')",
            UUID(STUDENT_ID), UUID(USER_ID),
        )
        execute(
            "INSERT INTO public.writing_prompts(id, prompt_text, title, task_type, is_active, exam_only) "
            "VALUES ($1, $2, 'De bia SP2', 'task2', true, false)",
            UUID(PROMPT_ID), PROMPT_V1,
        )
        _wire_supabase(mp, db)
        mp.setattr(writing_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID, "email": "hv924sp2@example.test"}))
        mp.setattr(writing_student, "ablock_new_work", AsyncMock(return_value=None))
        mp.setattr(writing_self_practice, "has_writing_permission", lambda perms: True)
        mp.setattr(writing_self_practice, "get_user_access_code_permissions", lambda uid: {"writing": True})
        mp.setattr(admin_writing_prompts, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
        mp.setattr(admin_writing_prompts, "attach_signed_image_urls", lambda rows: None)
        mp.setattr(writing_self_practice.settings, "WRITING_SELF_PRACTICE_ENABLED", True)
        mp.setattr(writing_self_practice.settings, "WRITING_PROMPT_BANK_ENABLED", True)
        mp.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
        mp.setattr(essay_service, "_bg_grade_essay", AsyncMock())
        mp.setattr(activation_gate, "ensure_account_active", lambda uid: None)
        mp.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

        app = FastAPI()
        app.include_router(writing_student.router)
        app.include_router(admin_writing_prompts.router)
        client = TestClient(app, raise_server_exceptions=False)
        base = "/api/writing/self-practice/sessions"
        request_id = str(uuid4())

        with block_network():
            start = client.post(base, json={"prompt_id": PROMPT_ID})
            assert start.status_code == 200, start.text
            sid = start.json()["session_id"]
            assert client.patch(f"{base}/{sid}/draft", json={"draft_text": ESSAY_TEXT}).status_code == 200

            if event == "A_hom_sau":
                execute(
                    "UPDATE public.writing_self_practice_sessions SET created_at = now() - interval '1 day', updated_at = now() - interval '1 day' WHERE id = $1",
                    UUID(sid),
                )
            elif event == "E_de_bi_an":
                execute("UPDATE public.writing_prompts SET is_active = false WHERE id = $1", UUID(PROMPT_ID))
            elif event == "E_de_exam_only":
                execute("UPDATE public.writing_prompts SET exam_only = true WHERE id = $1", UUID(PROMPT_ID))
            elif event == "F_doi_dap_an_task1":
                execute(
                    "UPDATE public.writing_prompts SET task_type = 'task1_academic', prompt_text = $2, "
                    "prompt_image_analysis = $3::jsonb, prompt_image_analysis_reviewed = true WHERE id = $1",
                    UUID(PROMPT_ID), PROMPT_V2, {"facts": ["fictional trend V2"]},
                )
            elif event == "G_het_quyen":
                mp.setattr(writing_self_practice, "has_writing_permission", lambda perms: False)
                mp.setattr(writing_self_practice, "get_user_access_code_permissions", lambda uid: {})
            elif event == "H_mo_luot_moi_the_khac":
                start2 = client.post(base, json={"prompt_id": PROMPT_ID})
                assert start2.status_code < 500
            elif event == "K_bao_tri":
                async def _maint_503(*_a, **_kw):
                    raise HTTPException(503, {"error_code": "maintenance_mode", "message": "Hệ thống đang bảo trì."})
                mp.setattr(writing_student, "ablock_new_work", _maint_503)
                assert client.post(base, json={"prompt_id": PROMPT_ID}).status_code == 503

            save_r = client.patch(f"{base}/{sid}/draft", json={"draft_text": ESSAY_TEXT})
            reopen_r = client.get(f"{base}/{sid}")
            sub_r = client.post(f"{base}/{sid}/submit", json={"essay_text": ESSAY_TEXT, "request_id": request_id})
            receipt_r = client.get(f"{base}/{sid}/submission", params={"request_id": request_id})
            assert all(r.status_code < 500 for r in (save_r, reopen_r, sub_r, receipt_r))


def _unmeasured_dot2_pg_rows() -> list[dict[str, str]]:
    pg_reason = "SHMMNI=32: máy đội không khởi chạy được Postgres tạm; đã viết test full_db() chờ trạm Soát mã chạy hộ"
    rows: list[dict[str, str]] = []

    specs = [
        # Reading (A prefilled Cố ý per 924.md:22; G, H, K chưa đo)
        ("Reading", "A. Quá giờ làm bài (trong gia hạn)", "Spec 0067 FR-005, FR-010, FR-021 (chưa chạy PG do SHMMNI=32)", "backend/routers/reading_student.py:1796", "Cố ý"),
        ("Reading", "A. Quá giờ làm bài (vừa qua gia hạn)", "Spec 0067 FR-005, FR-010, FR-021 (chưa chạy PG do SHMMNI=32)", "backend/routers/reading_student.py:1796", "Cố ý"),
        ("Reading", "A. Quá giờ làm bài (hôm sau)", "Spec 0067 FR-005, FR-010, FR-021 (chưa chạy PG do SHMMNI=32)", "backend/routers/reading_student.py:1847", "Cố ý"),
        ("Reading", "G. Hết quyền học / mã hết hạn", "Cần Postgres thật (full_db)", "backend/routers/reading_student.py:1409", "Chưa đo"),
        ("Reading", "H. Mở lượt mới cùng đề ở thẻ khác", "Cần Postgres thật (full_db); xem thêm dòng 880 nếu trùng cặp phòng", "backend/routers/reading_student.py:1409", "Chưa đo"),
        ("Reading", "K. Bật bảo trì sau khi đã bắt đầu", "Chặn mở mới Cố ý (spec 0067 FR-016); lưu/nộp lượt đang mở cần PG", "backend/routers/reading_student.py:1467", "Chưa đo"),
        # Listening (A, G, H, K chưa đo)
        ("Listening", "A. Quá giờ làm bài (trong gia hạn)", "Cần Postgres thật (full_db)", "backend/routers/listening/attempts.py:1813", "Chưa đo"),
        ("Listening", "A. Quá giờ làm bài (vừa qua gia hạn)", "Cần Postgres thật (full_db)", "backend/routers/listening/attempts.py:1813", "Chưa đo"),
        ("Listening", "A. Quá giờ làm bài (hôm sau)", "Cần Postgres thật (full_db)", "backend/routers/listening/attempts.py:1813", "Chưa đo"),
        ("Listening", "G. Hết quyền học / mã hết hạn", "Cần Postgres thật (full_db)", "backend/routers/listening/attempts.py:472", "Chưa đo"),
        ("Listening", "H. Mở lượt mới cùng đề ở thẻ khác", "Cần Postgres thật (full_db); xem thêm dòng 880 nếu trùng cặp phòng", "backend/routers/listening/attempts.py:472", "Chưa đo"),
        ("Listening", "K. Bật bảo trì sau khi đã bắt đầu", "Chặn mở mới Cố ý (spec 0067 FR-016); lưu/nộp lượt đang mở cần PG", "backend/routers/listening/attempts.py:571", "Chưa đo"),
        # Writing tự luyện (A, E, F, G, H, K)
        ("Writing tự luyện", "A. Quá giờ làm bài (hôm sau, không giới hạn giờ)", "Cần Postgres thật (full_db, mig 515)", "backend/services/writing_self_practice.py:1279", "Chưa đo"),
        ("Writing tự luyện", "E. Đề bị ẩn (is_active=false)", "Cần Postgres thật (full_db, mig 515)", "backend/services/writing_self_practice.py:489", "Chưa đo"),
        ("Writing tự luyện", "E. Đề đặt exam_only=true", "Cần Postgres thật (full_db, mig 515)", "backend/services/writing_self_practice.py:489", "Chưa đo"),
        ("Writing tự luyện", "F. Đổi đáp án/dữ kiện Task 1 giữa lượt", "Cần Postgres thật (full_db, mig 515; chỉ dòng nop mới Chấm sai đề)", "backend/services/writing_self_practice.py:1279", "Chưa đo"),
        ("Writing tự luyện", "G. Hết quyền học / mã hết hạn", "Không có cầu nối bài giao (FR-001); cần PG xác nhận", "backend/services/writing_self_practice.py:285", "Chưa đo"),
        ("Writing tự luyện", "H. Mở lượt mới cùng đề ở thẻ khác", "Cần Postgres thật (full_db, mig 515)", "backend/routers/writing_student.py:3487", "Chưa đo"),
        ("Writing tự luyện", "K. Bật bảo trì sau khi đã bắt đầu", "Chặn mở mới Cố ý (spec 0067 FR-016); lưu/nộp lượt đang mở cần PG", "backend/routers/writing_student.py:3495", "Chưa đo"),
    ]
    for phong, su_kien, spec_note, loc, base_label in specs:
        for cmd in ("luu", "nop", "mo_lai", "xem_ket_qua"):
            rows.append(_row(
                phong=phong,
                su_kien=su_kien,
                lenh_goi=cmd,
                ma_http="chua_do",
                ma_loi="SHMMNI_32",
                cau_tra_ve=pg_reason,
                bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai=(
                    "GET /api/reading/test/{test_id}/attempts/in-progress" if phong == "Reading"
                    else ("GET /api/listening/tests/attempts/{id}" if phong == "Listening"
                          else "GET /api/writing/self-practice/sessions/{id}/submission")
                ),
                cham_theo_de="chưa đo trên PG",
                giao_vien_thay="không áp dụng (tự luyện)" if phong == "Writing tự luyện" else "chưa đo trên PG",
                man_viet_hien_de="không áp dụng" if phong != "Writing tự luyện" else "chưa đo trên PG",
                spec_quyet_dinh=spec_note,
                tep_dong=loc,
                ket_luan=base_label,
            ))
    return rows


def _collect_dot2_tsv() -> str:
    rows: list[dict[str, str]] = []
    for variant in _WRITING_DOT2_META:
        mp = pytest.MonkeyPatch()
        try:
            v_rows, _ = _run_writing_dot2_case(variant, monkeypatch=mp)
            rows.extend(v_rows)
        finally:
            mp.undo()
    rows.extend(_unmeasured_dot2_pg_rows())

    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_dot2_tsv_deterministic_two_runs():
    first = _collect_dot2_tsv()
    second = _collect_dot2_tsv()
    assert first == second
    lines = [ln for ln in first.splitlines() if ln.strip()]
    # header + Writing giao (5*4 + 1*5 = 25) + 19*4 (R/L/SP PG) = 1 + 25 + 76 = 102
    assert len(lines) == 102


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_dot2_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
