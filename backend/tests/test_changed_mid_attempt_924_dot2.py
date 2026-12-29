"""Mục 924 (D-1197) — Đợt 2: A, G, H, K cho Reading/Listening/Writing giao + Writing tự luyện (A, E, F, G, H, K).

Theo `924-soat-1b-2.md` §"Đợt 2":
- Dùng lại `_room`, `save`, `stored`, `reopen`, `teacher_sees`, `label`, `rows_for`
  từ `test_changed_mid_attempt_924_1b_pg.py` (mọi số đo và nhãn tính từ kết quả route thật,
  KHÔNG viết sẵn nhãn dự đoán!).
- Gọi `mo_lai` TRƯỚC `nop` ở mọi phòng.
- Ca `G` tách làm hai: mã hết hạn hoặc bị thu hồi, và tài khoản bị khoá. Cả hai đổi dữ liệu
  thật; app thử gắn `require_active_learner` như `main.py`.
- Ca `K` (bảo trì) bật cờ `in_maintenance`, giữ nguyên cửa chặn thật, và kiểm mở bài mới bị `503`.
- Chạy không có `TEST_PG_URL`: chỉ Writing giao chạy live trên `StrictFakeDB`, mọi ô PG
  đều ghi `"Chưa đo"` (KHÔNG điền dự đoán `"Cố ý"` hay `"Giữ"`).

Cách sinh bảng đầy đủ (khi có `TEST_PG_URL`):
  TEST_PG_URL=postgresql://... SUPABASE_URL=https://example.supabase.co \\
  SUPABASE_ANON_KEY=test SUPABASE_SERVICE_KEY=test \\
  python tests/test_changed_mid_attempt_924_dot2.py /tmp/924-bang-dot-2.tsv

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
from uuid import UUID, uuid4

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

TESTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = TESTS_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from routers import admin_writing_prompts, auth, writing_student
from services import activation_gate, credits, essay_service, maintenance_guard, writing_self_practice
import services.rate_limit as rl
from tests._fake_db_909 import block_network
from tests._full_schema_924 import drop_template, full_db, pg_ready
from tests.test_changed_mid_attempt_924 import (
    ADMIN_ID,
    ASSIGNMENT_ID,
    ESSAY_TEXT,
    FIXED_NOW,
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
    _row,
    _seed_writing_assigned_db,
)
from tests.test_changed_mid_attempt_924_1b_pg import (
    CMDS,
    _room,
    reopen,
    rows_for,
    save,
    stored,
    teacher_sees,
)

# conftest mặc định coi mọi tài khoản là đang hoạt động; tệp này đo đúng cửa đó.
pytestmark = pytest.mark.usefixtures("live_activation_gate")

HOW_TO_RUN_HEADER = [
    "# Mục 924 (D-1197) — Bảng Đợt 2: A, G, H, K (Reading/Listening/Writing giao) + A, E, F, G, H, K (Writing tự luyện)",
    "# Cách sinh bảng đầy đủ: đặt TEST_PG_URL (Postgres tạm dùng chung), SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY (giá trị giả)",
    "# rồi chạy: python tests/test_changed_mid_attempt_924_dot2.py <duong-dan-ra.tsv>",
    "# Luật: mọi nhãn đều tính từ kết quả route thật; ô chưa chạy được trên PG ghi 'Chưa đo' (không điền dự đoán).",
]


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _wire_supabase(mp, db):
    for name, module in list(sys.modules.items()):
        if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
            mp.setattr(module, "supabase_admin", db)


# ── Writing giao Đợt 2 (live trên StrictFakeDB, 0 giả RPC) ──────────────────


SECOND_ASSIGNMENT_ID = "92400000-0000-4000-8000-0000000000a2"

_WRITING_DOT2_META = {
    "A_trong_gia_han": ("A. Quá giờ làm bài (còn 1p trước hạn giờ)", "backend/routers/writing_student.py:1013"),
    "A_vua_qua_gia_han": ("A. Quá giờ làm bài (vừa qua hạn giờ 1p)", "backend/routers/writing_student.py:2091"),
    "A_hom_sau": ("A. Quá giờ làm bài (hôm sau)", "backend/routers/writing_student.py:2326"),
    "G_het_quyen_co_bai_giao": ("G. Hết quyền học / mã hết hạn (còn bài giao)", "backend/routers/writing_student.py:2203"),
    "G_het_quyen_khong_bai_giao": ("G. Hết quyền học / mã hết hạn (không có bài giao)", "backend/routers/writing_student.py:238"),
    "K_bao_tri_sau_khi_mo": ("K. Bật bảo trì sau khi đã bắt đầu", "backend/routers/writing_student.py:2923"),
}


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
    return db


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
        monkeypatch.setattr(maintenance_guard, "in_maintenance", lambda: True)
        db.tables["writing_assignments"].append({
            **db.tables["writing_assignments"][0], "id": SECOND_ASSIGNMENT_ID,
            "status": "pending", "started_at": None,
        })

    app = _build_writing_assigned_app(db)
    if variant == "G_het_quyen_khong_bai_giao":
        app.dependency_overrides.pop(writing_student.require_writing_permission, None)

    client = TestClient(app, raise_server_exceptions=False)
    su_kien, base_loc = _WRITING_DOT2_META[variant]
    rows: list[dict[str, str]] = []
    responses: dict = {}

    with block_network():
        # Order: (mo_moi if K) -> luu -> mo_lai -> nop -> xem_ket_qua
        cmds = []
        if variant == "K_bao_tri_sau_khi_mo":
            cmds.append(("mo_moi", lambda: client.post(f"/api/writing/my-assignments/{SECOND_ASSIGNMENT_ID}/start")))
        cmds.extend([
            ("luu", lambda: client.patch(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/draft", json={"draft_text": ESSAY_TEXT})),
            ("mo_lai", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")),
            ("nop", lambda: client.post(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit", json={"essay_text": ESSAY_TEXT, "request_id": REQUEST_ID})),
            ("xem_ket_qua", lambda: client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submission", params={"request_id": REQUEST_ID})),
        ])

        for cmd, fn in cmds:
            resp = fn()
            responses[cmd] = resp
            err_code, err_msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
            essay_row = db.tables["writing_essays"][0] if db.tables["writing_essays"] else None
            has_draft = bool(db.tables["writing_drafts"])
            bang_con = "writing_essays" if essay_row else ("writing_drafts" if has_draft else "không có")
            loc = base_loc
            note = ""

            if variant == "K_bao_tri_sau_khi_mo" and cmd == "mo_moi":
                lbl = "Cố ý" if resp.status_code == 503 else "Nói sai"
                note = "spec 0059 FR-016"
                loc = "backend/routers/writing_student.py:2923"
            elif cmd == "luu" and variant in ("A_vua_qua_gia_han", "A_hom_sau") and resp.status_code == 410:
                lbl = "Giữ" if responses.get("nop") is None else "Giữ"
                note = "hết giờ: lưu trả 410, chờ nộp tự động"
            elif cmd == "nop" and resp.status_code == 200 and essay_row:
                lbl = "Giữ"
                if variant in ("A_vua_qua_gia_han", "A_hom_sau"):
                    note = f"auto_submitted={db.tables['writing_assignments'][0].get('auto_submitted')}"
            elif resp.status_code < 400:
                lbl = "Giữ"
            else:
                lbl = "Mất công" if (has_draft and variant == "G_het_quyen_khong_bai_giao") else "Kẹt"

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
                ket_luan=lbl,
            ))

    return rows, {"db": db, "responses": responses, "grader_calls": grader_calls}


@pytest.mark.parametrize("variant", list(_WRITING_DOT2_META.keys()))
def test_writing_assigned_dot2_mid_attempt(monkeypatch, variant):
    rows, ev = _run_writing_dot2_case(variant, monkeypatch=monkeypatch)
    resps = ev["responses"]
    if variant == "A_trong_gia_han":
        assert [resps[c].status_code for c in CMDS] == [200, 200, 200, 200]
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is False
    elif variant in ("A_vua_qua_gia_han", "A_hom_sau"):
        assert [resps[c].status_code for c in CMDS] == [410, 200, 200, 200]
        assert ev["db"].tables["writing_assignments"][0]["auto_submitted"] is True
    elif variant == "G_het_quyen_co_bai_giao":
        assert [resps[c].status_code for c in CMDS] == [200, 200, 200, 200]
    elif variant == "G_het_quyen_khong_bai_giao":
        assert [resps[c].status_code for c in CMDS] == [403, 403, 403, 403]
    elif variant == "K_bao_tri_sau_khi_mo":
        assert resps["mo_moi"].status_code == 503
        assert [resps[c].status_code for c in CMDS] == [200, 200, 200, 200]


# ── Reading & Listening Đợt 2 trên Postgres thật (_room/measure/label từ 1B) ──


RL_DOT2_EVENTS = [
    (skill, event)
    for skill in ("reading", "listening")
    for event in (
        "A. Quá giờ làm bài (quá 2 phút)",
        "A. Quá giờ làm bài (quá 7 phút)",
        "A. Quá giờ làm bài (hôm sau)",
        "G. Mã hết hạn hoặc bị thu hồi",
        "G. Tài khoản bị khoá",
        "H. Mở lượt mới cùng đề ở thẻ khác",
        "K. Bật bảo trì sau khi đã bắt đầu",
    )
]


def _seed_code(execute, permissions: list[str]) -> None:
    code = uuid4()
    execute("INSERT INTO public.access_codes(id, code, is_used, used_by, used_at, permissions) "
            "VALUES ($1, 'BIA924', true, $2, now(), $3)", code, UUID(USER_ID), permissions)
    execute("INSERT INTO public.user_code_assignments(user_id, code_id) VALUES ($1, $2)", UUID(USER_ID), code)


def _end_access(execute, event: str) -> None:
    if event == "G. Tài khoản bị khoá":
        execute("UPDATE public.users SET is_active = false WHERE id = $1", UUID(USER_ID))
        return
    execute("UPDATE public.access_codes SET is_revoked = true, is_active = false, expires_at = now() - interval '1 day'")
    execute("UPDATE public.user_code_assignments SET is_active = false, revoked_at = now()")


def _measure_rl_dot2(skill: str, event: str) -> dict:
    """Chạy thật trên _room của 1B; gọi mo_lai TRƯỚC nop; nhãn tính từ kết quả thật."""
    with _room(skill, homework=False) as room, pytest.MonkeyPatch.context() as mp:
        _seed_code(room.execute, ["all"])
        new_work_blocked = None

        if event.startswith("A. Quá giờ"):
            tbl = f"public.{skill}_test_attempts"
            mins = {
                "A. Quá giờ làm bài (quá 2 phút)": 62,
                "A. Quá giờ làm bài (quá 7 phút)": 67,
                "A. Quá giờ làm bài (hôm sau)": 1500,
            }[event]
            room.execute(f"ALTER TABLE {tbl} DISABLE TRIGGER USER")
            room.execute(
                f"UPDATE {tbl} SET started_at = now() - interval '{mins} minutes', "
                f"resume_expires_at = now() - interval '{mins} minutes' + interval '24 hours' "
                f"WHERE id = $1",
                UUID(room.attempt),
            )
            room.execute(f"ALTER TABLE {tbl} ENABLE TRIGGER USER")
        elif event.startswith("G."):
            _end_access(room.execute, event)
        elif event == "H. Mở lượt mới cùng đề ở thẻ khác":
            assert reopen(room)[1]  # thẻ khác mở đề thì thấy đúng lượt này; mất chỉ khi bấm làm lượt mới
            tab2 = room.client.post(f"{room.root}/{room.paper}/attempts", json={})
            assert tab2.status_code == 200, tab2.text
        elif event == "K. Bật bảo trì sau khi đã bắt đầu":
            mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
            new_work_blocked = room.client.post(f"{room.root}/{room.paper}/attempts", json={})

        out = {}
        out["luu"] = save(room, 1, "alpha")
        kept = stored(room)
        out["mo_lai"], resumed = reopen(room)  # GỌI TRƯỚC KHI NỘP
        out["nop"] = room.client.post(f"{room.one}/submit", json={"answers": []} if skill == "reading" else {})
        out["xem_ket_qua"] = room.client.get(f"{room.one}/review")
        can_restart = None
        if out["nop"].status_code != 200 or not resumed:
            can_restart = room.client.post(f"{room.root}/{room.paper}/attempts", json={}, params=room.q)
        score = out["nop"].json().get("score") if out["nop"].status_code == 200 else None
        return {
            "resp": out,
            "kept": kept == {1: "alpha", 2: "beta"},
            "resumed": resumed,
            "score": score,
            "teacher": teacher_sees(room),
            "restart": can_restart,
            "new_work_blocked": new_work_blocked,
        }


def _rl_rows(skill: str, event: str, m: dict) -> list[dict[str, str]]:
    """Dòng của 1B, thêm căn cứ cho ca đã được chốt là cố ý."""
    rows = rows_for(skill, event, False, m)
    for row in rows:
        if row["ket_luan"] == "Giữ":
            continue
        if skill == "reading" and event.startswith("A."):
            row.update(ket_luan="Cố ý", spec_quyet_dinh="spec 0067 FR-010, FR-021")
        elif event == "G. Tài khoản bị khoá" and row["ma_http"] == "403":
            row.update(ket_luan="Cố ý", spec_quyet_dinh="chú thích đầu services/activation_gate.py (W-03)",
                       tep_dong="backend/services/activation_gate.py:334")
        elif event.startswith("H."):
            row["spec_quyet_dinh"] = "chỉ khi bấm làm lượt mới; thẻ khác mở đề vẫn thấy lượt cũ"
    return rows


# (mã lưu, tải lại thấy bài, mã nộp, điểm) đo trên Postgres 25/12/2026.
# Ô không có ở đây chỉ được kiểm là phần đã lưu còn nguyên.
RL_KEPT = (200, True, 200, 2)
RL_EXPECTED = {
    ("reading", "A. Quá giờ làm bài (quá 2 phút)"): RL_KEPT,
    ("reading", "A. Quá giờ làm bài (quá 7 phút)"): (200, True, 422, None),
    ("reading", "A. Quá giờ làm bài (hôm sau)"): (410, False, 410, None),
    ("listening", "A. Quá giờ làm bài (hôm sau)"): (410, False, 410, None),
    # Lưu và nộp của Reading nằm trong ACTIVATION_EXEMPT_ROUTES (dùng chung với đường chia sẻ).
    ("reading", "G. Tài khoản bị khoá"): (200, False, 200, 2),
    ("listening", "G. Tài khoản bị khoá"): (403, False, 403, None),
}
for _skill in ("reading", "listening"):
    RL_EXPECTED |= {
        (_skill, "G. Mã hết hạn hoặc bị thu hồi"): RL_KEPT,
        (_skill, "H. Mở lượt mới cùng đề ở thẻ khác"): (422, False, 422, None),
        (_skill, "K. Bật bảo trì sau khi đã bắt đầu"): RL_KEPT,
    }


@pytest.mark.parametrize("skill,event", RL_DOT2_EVENTS)
def test_reading_listening_dot2_postgres(skill, event):
    m = _measure_rl_dot2(skill, event)
    assert m["kept"]
    if event == "K. Bật bảo trì sau khi đã bắt đầu":
        # Kiểm mở bài mới bị chặn 503 ở cả Reading và Listening
        assert m["new_work_blocked"] is not None and m["new_work_blocked"].status_code == 503
    if (skill, event) in RL_EXPECTED:
        got = (m["resp"]["luu"].status_code, m["resumed"], m["resp"]["nop"].status_code, m["score"])
        assert got == RL_EXPECTED[(skill, event)]


# ── Writing tự luyện Đợt 2 trên Postgres thật (full_db) ─────────────────────


SP_DOT2_EVENTS = [
    "A. Quá giờ làm bài (hôm sau, không giới hạn giờ)",
    "E. Đề bị ẩn (is_active=false)",
    "E. Đề đặt exam_only=true",
    "F. Đổi đáp án/dữ kiện Task 1 giữa lượt",
    "G. Mã hết hạn hoặc bị thu hồi",
    "G. Tài khoản bị khoá",
    "H. Mở lượt mới cùng đề ở thẻ khác",
    "K. Bật bảo trì sau khi đã bắt đầu",
]


def _measure_sp_dot2(event: str) -> dict:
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
        _seed_code(execute, ["writing"])
        user = AsyncMock(return_value={"id": USER_ID, "email": "hv924sp2@example.test"})
        mp.setattr(writing_student, "get_supabase_user", user)
        mp.setattr(auth, "get_supabase_user", user)
        mp.setattr(maintenance_guard, "in_maintenance", lambda: False)
        mp.setattr(admin_writing_prompts, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
        mp.setattr(admin_writing_prompts, "attach_signed_image_urls", lambda rows: None)
        mp.setattr(writing_self_practice.settings, "WRITING_SELF_PRACTICE_ENABLED", True)
        mp.setattr(writing_self_practice.settings, "WRITING_PROMPT_BANK_ENABLED", True)
        mp.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
        mp.setattr(essay_service, "_bg_grade_essay", AsyncMock())
        mp.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

        app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
        app.include_router(writing_student.router)
        app.include_router(admin_writing_prompts.router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})
        base = "/api/writing/self-practice/sessions"
        request_id = str(uuid4())
        new_work_blocked = None

        with block_network():
            start = client.post(base, json={"prompt_id": PROMPT_ID})
            assert start.status_code == 200, start.text
            sid = start.json()["session_id"]
            assert client.patch(f"{base}/{sid}/draft", json={"draft_text": ESSAY_TEXT}).status_code == 200

            if event == "A. Quá giờ làm bài (hôm sau, không giới hạn giờ)":
                execute(
                    "UPDATE public.writing_self_practice_sessions "
                    "SET created_at = now() - interval '1 day', updated_at = now() - interval '1 day' WHERE id = $1",
                    UUID(sid),
                )
            elif event == "E. Đề bị ẩn (is_active=false)":
                execute("UPDATE public.writing_prompts SET is_active = false WHERE id = $1", UUID(PROMPT_ID))
            elif event == "E. Đề đặt exam_only=true":
                execute("UPDATE public.writing_prompts SET exam_only = true WHERE id = $1", UUID(PROMPT_ID))
            elif event == "F. Đổi đáp án/dữ kiện Task 1 giữa lượt":
                execute(
                    "UPDATE public.writing_prompts SET task_type = 'task1_academic', prompt_text = $2, "
                    "prompt_image_analysis = $3::jsonb, prompt_image_analysis_reviewed = true WHERE id = $1",
                    UUID(PROMPT_ID), PROMPT_V2, {"facts": ["fictional trend V2"]},
                )
            elif event.startswith("G."):
                _end_access(execute, event)
            elif event == "H. Mở lượt mới cùng đề ở thẻ khác":
                tab2 = client.post(base, json={"prompt_id": PROMPT_ID})
                assert tab2.status_code == 200, tab2.text
            elif event == "K. Bật bảo trì sau khi đã bắt đầu":
                mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
                other = uuid4()
                execute("INSERT INTO public.writing_prompts(id, prompt_text, title, task_type, is_active, exam_only) "
                        "VALUES ($1, 'De bia khac', 'De bia khac', 'task2', true, false)", other)
                new_work_blocked = client.post(base, json={"prompt_id": str(other)})

            # Order: luu -> mo_lai (BEFORE submit!) -> nop -> xem_ket_qua
            save_r = client.patch(f"{base}/{sid}/draft", json={"draft_text": ESSAY_TEXT})
            kept = fetchval("SELECT draft_text FROM public.writing_self_practice_sessions WHERE id = $1", UUID(sid))
            # Trang tự luyện chỉ mở lại bài bằng lệnh này (writing-self-practice-behavior.ts), không gọi GET /{id}.
            reopen_r = client.post(base, json={"prompt_id": PROMPT_ID})
            resumed = reopen_r.status_code == 200 and reopen_r.json().get("draft_text") == ESSAY_TEXT
            sub_r = client.post(f"{base}/{sid}/submit", json={"essay_text": ESSAY_TEXT, "request_id": request_id})
            receipt_r = client.get(f"{base}/{sid}/submission", params={"request_id": request_id})
            stored_prompt = fetchval("SELECT prompt_text FROM public.writing_essays LIMIT 1")
            return {
                "resp": {"luu": save_r, "mo_lai": reopen_r, "nop": sub_r, "xem_ket_qua": receipt_r},
                "kept": kept == ESSAY_TEXT,
                "resumed": resumed,
                "stored_prompt": stored_prompt,
                "new_work_blocked": new_work_blocked,
            }


def _sp_rows(event: str, m: dict) -> list[dict[str, str]]:
    out = []
    submitted = m["resp"]["nop"].status_code == 200
    for cmd in CMDS:
        resp = m["resp"][cmd]
        code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
        if cmd == "nop" and submitted and event.startswith("F.") and m["stored_prompt"] == PROMPT_V2:
            lbl = "Chấm sai đề"
        elif resp.status_code < 400 and (cmd != "mo_lai" or m["resumed"]):
            lbl = "Giữ"
        elif cmd == "nop" and not submitted and m["resp"]["luu"].status_code == 200:
            lbl = "Kẹt"
        elif event == "G. Tài khoản bị khoá" and resp.status_code == 403:
            lbl = "Cố ý"
        else:
            lbl = "Mất công" if not m["kept"] else "Kẹt"
        out.append(_row(
            phong="Writing tự luyện",
            su_kien=event,
            lenh_goi=cmd,
            ma_http=str(resp.status_code),
            ma_loi=code,
            cau_tra_ve=msg,
            bang_con_du_lieu="writing_essays" if submitted else ("writing_self_practice_sessions" if m["kept"] else "không có"),
            route_lay_lai="POST /api/writing/self-practice/sessions" if m["resumed"] else "không có",
            cham_theo_de=("mới" if m["stored_prompt"] == PROMPT_V2 else "cũ") if m["stored_prompt"] else "chưa nộp",
            giao_vien_thay="không áp dụng (tự luyện)",
            man_viet_hien_de=("đề mới" if m["resp"]["mo_lai"].status_code == 200 and (m["resp"]["mo_lai"].json().get("prompt") or {}).get("prompt_text") == PROMPT_V2 else "không rõ"),
            spec_quyet_dinh="chú thích đầu services/activation_gate.py (W-03)" if lbl == "Cố ý" else "",
            tep_dong={
                "luu": "backend/routers/writing_student.py:3510",
                "mo_lai": "backend/routers/writing_student.py:3487",
                "nop": "backend/services/writing_self_practice.py:1279",
                "xem_ket_qua": "backend/routers/writing_student.py:3551",
            }[cmd],
            ket_luan=lbl,
        ))
    return out


# (mã lưu, mã mở lại, mã nộp) đo trên Postgres 25/12/2026; ô không có ở đây là (200, 200, 200).
SP_EXPECTED = {
    "E. Đề bị ẩn (is_active=false)": (200, 409, 409),
    "E. Đề đặt exam_only=true": (200, 409, 409),
    "G. Mã hết hạn hoặc bị thu hồi": (403, 403, 403),
    "G. Tài khoản bị khoá": (403, 403, 403),
    "K. Bật bảo trì sau khi đã bắt đầu": (200, 503, 200),
}


@pytest.mark.parametrize("event", SP_DOT2_EVENTS)
def test_writing_self_practice_dot2_postgres(event):
    m = _measure_sp_dot2(event)
    assert m["kept"]
    assert tuple(m["resp"][c].status_code for c in ("luu", "mo_lai", "nop")) == SP_EXPECTED.get(event, (200, 200, 200))
    if event == "K. Bật bảo trì sau khi đã bắt đầu":
        assert m["new_work_blocked"] is not None and m["new_work_blocked"].status_code == 503
    rows = _sp_rows(event, m)
    assert len(rows) == 4


def _unmeasured_pg_rows() -> list[dict[str, str]]:
    """Mọi ô PG chưa chạy được đều ghi 'Chưa đo' — KHÔNG điền dự đoán."""
    reason = "SHMMNI=32: máy đội không khởi chạy được Postgres tạm; đã viết test full_db() dùng _room/measure/label chờ chạy với TEST_PG_URL"
    rows: list[dict[str, str]] = []
    for skill, event in RL_DOT2_EVENTS:
        phong = skill.capitalize()
        for cmd in CMDS:
            loc = {
                ("reading", "luu"): "backend/routers/reading_student.py:2474",
                ("reading", "mo_lai"): "backend/routers/reading_student.py:1197",
                ("reading", "nop"): "backend/routers/reading_student.py:1715",
                ("reading", "xem_ket_qua"): "backend/routers/reading_student.py:2142",
                ("listening", "luu"): "backend/routers/listening/attempts.py:1282",
                ("listening", "mo_lai"): "backend/routers/listening/attempts.py:269",
                ("listening", "nop"): "backend/routers/listening/attempts.py:1815",
                ("listening", "xem_ket_qua"): "backend/routers/listening/attempts.py:2318",
            }[(skill, cmd)]
            rows.append(_row(
                phong=phong, su_kien=event, lenh_goi=cmd, ma_http="chua_do", ma_loi="SHMMNI_32",
                cau_tra_ve=reason, bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai="GET /api/reading/test/{test_id}/boot" if skill == "reading" else "GET /api/listening/tests/{id}/attempts/in-progress",
                cham_theo_de="chưa đo trên PG", giao_vien_thay="không áp dụng (tự luyện)",
                man_viet_hien_de="không áp dụng", spec_quyet_dinh="không điền dự đoán; chờ TEST_PG_URL",
                tep_dong=loc, ket_luan="Chưa đo",
            ))
    for event in SP_DOT2_EVENTS:
        for cmd in CMDS:
            loc = {
                "luu": "backend/routers/writing_student.py:3510",
                "mo_lai": "backend/routers/writing_student.py:3499",
                "nop": "backend/services/writing_self_practice.py:1279",
                "xem_ket_qua": "backend/routers/writing_student.py:3551",
            }[cmd]
            rows.append(_row(
                phong="Writing tự luyện", su_kien=event, lenh_goi=cmd, ma_http="chua_do", ma_loi="SHMMNI_32",
                cau_tra_ve=reason, bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai="GET /api/writing/self-practice/sessions/{id}",
                cham_theo_de="chưa đo trên PG", giao_vien_thay="không áp dụng (tự luyện)",
                man_viet_hien_de="chưa đo trên PG", spec_quyet_dinh="không điền dự đoán; chờ TEST_PG_URL",
                tep_dong=loc, ket_luan="Chưa đo",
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

    if pg_ready():
        for skill, event in RL_DOT2_EVENTS:
            rows.extend(_rl_rows(skill, event, _measure_rl_dot2(skill, event)))
        for event in SP_DOT2_EVENTS:
            rows.extend(_sp_rows(event, _measure_sp_dot2(event)))
    else:
        rows.extend(_unmeasured_pg_rows())

    buf = io.StringIO()
    for line in HOW_TO_RUN_HEADER:
        buf.write(line + "\n")
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_dot2_tsv_deterministic_two_runs():
    first = _collect_dot2_tsv()
    second = _collect_dot2_tsv()
    assert first == second
    data_lines = [ln for ln in first.splitlines() if ln.strip() and not ln.startswith("#")]
    # header + Writing giao (5*4 + 1*5 = 25) + 14*4 (R/L) + 8*4 (Writing tự luyện) = 1 + 25 + 56 + 32 = 114
    assert len(data_lines) == 114


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_dot2_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
