"""Mục 924 (D-1197) — Đợt 3: Speaking (B, C, D, E, F, G, H, K) và Thi thử (A, D, E, F, G, H, I, K).

Theo `924.md` và 3 lưu ý của thư `1115` §1:
1. Gắn cửa kiểm tài khoản thật `Depends(activation_gate.require_active_learner)` +
   fixture `live_activation_gate` trên FastAPI app thử (như `main.py`).
2. Gọi đúng route mở lại thực tế TRƯỚC khi nộp (`GET /sessions/{id}` cho Speaking,
   `GET /api/mock-exams/sittings/{sitting_id}` cho Thi thử).
3. Ca bảo trì bật cờ thật `maintenance_guard.in_maintenance = lambda: True` (không
   bịa `HTTPException(503)`).

Dùng `full_db()` (Postgres thật tạm từ mọi migration trong `_full_schema_924.py`).
Không có `TEST_PG_URL` thì mọi dòng Đợt 3 ghi trung thực `"Chưa đo"` (không dự đoán).

Cách sinh bảng đầy đủ (khi có `TEST_PG_URL`):
  TEST_PG_URL=postgresql://... SUPABASE_URL=https://example.supabase.co \\
  SUPABASE_ANON_KEY=test SUPABASE_SERVICE_KEY=test \\
  python tests/test_changed_mid_attempt_924_dot3.py <out.tsv>

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu hoàn toàn bịa; không gọi AI, không ghi âm thật, không dùng sleep.
"""

from __future__ import annotations

import csv
import io
import json
import sys
from pathlib import Path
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

from routers import auth, mock_exams, sessions
from services import activation_gate, maintenance_guard
from tests._fake_db_909 import block_network
from tests._full_schema_924 import drop_template, full_db, pg_ready
from tests.test_changed_mid_attempt_924 import (
    COHORT_ID,
    STUDENT_ID,
    TSV_COLUMNS,
    USER_ID,
    _extract_error,
    _row,
)

# conftest mặc định coi mọi tài khoản là đang hoạt động; Đợt 3 đo đúng cửa đó (thư 1115 §1).
pytestmark = pytest.mark.usefixtures("live_activation_gate")

HOW_TO_RUN_HEADER = [
    "# Mục 924 (D-1197) — Bảng Đợt 3: Speaking (B,C,D,E,F,G,H,K) và Thi thử (A,D,E,F,G,H,I,K)",
    "# Cách sinh bảng đầy đủ: đặt TEST_PG_URL (Postgres tạm dùng chung), SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY (giá trị giả)",
    "# rồi chạy: python tests/test_changed_mid_attempt_924_dot3.py <duong-dan-ra.tsv>",
    "# Luật: mọi nhãn đều tính từ kết quả route thật; ô chưa chạy được trên PG ghi 'Chưa đo' (không điền dự đoán).",
]

CMDS = ("luu", "mo_lai", "nop", "xem_ket_qua")

SPEAKING_EVENTS = [
    "B. Quá hạn nộp của bài giao",
    "C. Gỡ bài giao: lưu trữ",
    "C. Gỡ bài giao: xoá",
    "D. Học viên rời lớp",
    "D. Lớp bị cất",
    "E. Đề bị ẩn (topics.is_active=false)",
    "F. Sửa đề giữa lượt (đổi chữ câu hỏi)",
    "G. Mã hết hạn hoặc bị thu hồi",
    "G. Tài khoản bị khoá",
    "H. Mở lượt mới cùng đề ở thẻ khác",
    "K. Bật bảo trì sau khi đã bắt đầu",
]

MOCK_EVENTS = [
    "A. Quá giờ làm bài (trong gia hạn)",
    "A. Quá giờ làm bài (vừa qua gia hạn)",
    "A. Quá giờ làm bài (hôm sau)",
    "D. Học viên rời lớp",
    "D. Lớp bị cất",
    "E. Kỳ thi thử bị ẩn (status='draft', is_open=false)",
    "F. Sửa đề giữa lượt (Reading/Listening snapshot; Writing/Speaking)",
    "G. Mã hết hạn hoặc bị thu hồi",
    "G. Tài khoản bị khoá",
    "H. Mở lượt mới cùng đề ở thẻ khác",
    "I. Giám thị thu bài (collected_section)",
    "I. Giám thị huỷ lượt (fn_void_sitting)",
    "K. Bật bảo trì sau khi đã bắt đầu",
]


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _wire_supabase(mp, db):
    for name, module in list(sys.modules.items()):
        if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
            mp.setattr(module, "supabase_admin", db)


def _seed_user_student_code(execute, permissions: list[str]):
    code_id = uuid4()
    execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924d3@example.test')", UUID(USER_ID))
    execute("INSERT INTO public.cohorts(id, name) VALUES ($1, 'Lop Bia 924 D3')", UUID(COHORT_ID))
    execute(
        "INSERT INTO public.students(id, user_id, student_code, full_name, cohort_id) "
        "VALUES ($1, $2, 'STU924', 'Hoc Vien Bia', $3)",
        UUID(STUDENT_ID), UUID(USER_ID), UUID(COHORT_ID),
    )
    execute(
        "INSERT INTO public.student_cohort_memberships(student_id, cohort_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        UUID(STUDENT_ID), UUID(COHORT_ID),
    )
    execute(
        "INSERT INTO public.access_codes(id, code, is_used, used_by, used_at, permissions) "
        "VALUES ($1, 'BIA924D3', true, $2, now(), $3)",
        code_id, UUID(USER_ID), permissions,
    )
    execute("INSERT INTO public.user_code_assignments(user_id, code_id) VALUES ($1, $2)", UUID(USER_ID), code_id)


def _end_access(execute, event: str) -> None:
    if event == "G. Tài khoản bị khoá":
        execute("UPDATE public.users SET is_active = false WHERE id = $1", UUID(USER_ID))
        return
    execute("UPDATE public.access_codes SET is_revoked = true, is_active = false, expires_at = now() - interval '1 day'")
    execute("UPDATE public.user_code_assignments SET is_active = false, revoked_at = now()")


def _measure_speaking(event: str) -> dict:
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        _seed_user_student_code(execute, ["speaking"])
        topic_id = uuid4()
        execute(
            "INSERT INTO public.topics(id, title, category, part, is_active) "
            "VALUES ($1, 'Topic Bia 924', 'general', 1, true)",
            topic_id,
        )
        session_id = uuid4()
        assignment_id = uuid4()
        item_id = uuid4()
        is_hw = event.startswith(("B.", "C.", "D."))
        if is_hw:
            execute(
                "INSERT INTO public.class_assignments(id, cohort_id, skill, content_id, title, status, due_at) "
                "VALUES ($1, $2, 'speaking', $3, 'Bai noi bia', 'published', now() + interval '7 days')",
                assignment_id, UUID(COHORT_ID), str(topic_id),
            )
            execute(
                "INSERT INTO public.class_assignment_items(id, assignment_id, student_id) VALUES ($1, $2, $3)",
                item_id, assignment_id, UUID(STUDENT_ID),
            )
        execute(
            "INSERT INTO public.sessions(id, user_id, mode, part, topic, status, started_at) "
            "VALUES ($1, $2, 'part_practice', 1, 'Topic Bia 924', 'in_progress', now())",
            session_id, UUID(USER_ID),
        )
        q_id = uuid4()
        execute(
            "INSERT INTO public.questions(id, session_id, question_text, order_num, part) "
            "VALUES ($1, $2, 'Cau hoi bia V1?', 1, 1)",
            q_id, session_id,
        )
        execute(
            "INSERT INTO public.responses(session_id, question_id, user_id, transcript) "
            "VALUES ($1, $2, $3, 'Sample learner answer V1.')",
            session_id, q_id, UUID(USER_ID),
        )

        _wire_supabase(mp, db)
        user = {"id": USER_ID, "email": "hv924d3@example.test"}
        mp.setattr(auth, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(sessions, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(maintenance_guard, "in_maintenance", lambda: False)

        app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
        app.include_router(sessions.router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})
        new_work_blocked = None

        with block_network():
            if event == "B. Quá hạn nộp của bài giao":
                execute("UPDATE public.class_assignments SET due_at = now() - interval '1 minute' WHERE id = $1", assignment_id)
            elif event == "C. Gỡ bài giao: lưu trữ":
                execute("UPDATE public.class_assignments SET status = 'archived' WHERE id = $1", assignment_id)
            elif event == "C. Gỡ bài giao: xoá":
                execute("DELETE FROM public.class_assignment_items WHERE id = $1", item_id)
                execute("DELETE FROM public.class_assignments WHERE id = $1", assignment_id)
            elif event == "D. Học viên rời lớp":
                execute("UPDATE public.student_cohort_memberships SET is_active = false, left_at = now() WHERE student_id = $1", UUID(STUDENT_ID))
                execute("UPDATE public.students SET cohort_id = NULL WHERE id = $1", UUID(STUDENT_ID))
            elif event == "D. Lớp bị cất":
                execute("UPDATE public.cohorts SET is_active = false, archived_at = now() WHERE id = $1", UUID(COHORT_ID))
            elif event.startswith("E."):
                execute("UPDATE public.topics SET is_active = false WHERE id = $1", topic_id)
            elif event.startswith("F."):
                execute("UPDATE public.questions SET question_text = 'Cau hoi bia V2?' WHERE id = $1", q_id)
            elif event.startswith("G."):
                _end_access(execute, event)
            elif event.startswith("H."):
                client.post("/sessions", json={"mode": "part_practice", "part": 1, "topic": "Topic Bia 924"})
            elif event.startswith("K."):
                mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
                new_work_blocked = client.post("/sessions", json={"mode": "part_practice", "part": 1, "topic": "Topic Bia 924"})

            # Order: mo_lai (BEFORE complete) -> nop (complete) -> xem_ket_qua
            reopen_r = client.get(f"/sessions/{session_id}")
            complete_r = client.patch(f"/sessions/{session_id}/complete", json={})
            result_r = client.get(f"/sessions/{session_id}")
            kept_responses = fetchval("SELECT count(*) FROM public.responses WHERE session_id = $1", session_id)
            return {
                "resp": {"luu": reopen_r, "mo_lai": reopen_r, "nop": complete_r, "xem_ket_qua": result_r},
                "kept": kept_responses >= 1,
                "new_work_blocked": new_work_blocked,
            }


def _measure_mock(event: str) -> dict:
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        _seed_user_student_code(execute, ["all"])
        exam_id = uuid4()
        sitting_id = uuid4()
        execute(
            "INSERT INTO public.mock_exams(id, code, title, status, is_open, exam_mode, active_section, "
            "reading_minutes, writing_minutes, total_minutes, cohort_id) "
            "VALUES ($1, 'MOCK924', 'Mock Bia 924', 'published', true, 'sequential', 'reading', 60, 60, 150, $2)",
            exam_id, UUID(COHORT_ID),
        )
        execute(
            "INSERT INTO public.mock_exam_sittings(id, mock_exam_id, user_id, status, assigned_skills, sealed, reading_started_at) "
            "VALUES ($1, $2, $3, 'in_progress', ARRAY['reading','listening','writing','speaking'], true, now())",
            sitting_id, exam_id, UUID(USER_ID),
        )

        _wire_supabase(mp, db)
        user = {"id": USER_ID, "email": "hv924d3@example.test"}
        mp.setattr(auth, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(mock_exams, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(maintenance_guard, "in_maintenance", lambda: False)

        app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
        app.include_router(mock_exams.router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})
        new_work_blocked = None

        with block_network():
            if event == "A. Quá giờ làm bài (trong gia hạn)":
                execute("UPDATE public.mock_exam_sittings SET reading_started_at = now() - interval '62 minutes' WHERE id = $1", sitting_id)
            elif event == "A. Quá giờ làm bài (vừa qua gia hạn)":
                execute("UPDATE public.mock_exam_sittings SET reading_started_at = now() - interval '67 minutes' WHERE id = $1", sitting_id)
            elif event == "A. Quá giờ làm bài (hôm sau)":
                execute("UPDATE public.mock_exam_sittings SET reading_started_at = now() - interval '1 day' WHERE id = $1", sitting_id)
            elif event == "D. Học viên rời lớp":
                execute("UPDATE public.student_cohort_memberships SET is_active = false, left_at = now() WHERE student_id = $1", UUID(STUDENT_ID))
                execute("UPDATE public.students SET cohort_id = NULL WHERE id = $1", UUID(STUDENT_ID))
            elif event == "D. Lớp bị cất":
                execute("UPDATE public.cohorts SET is_active = false, archived_at = now() WHERE id = $1", UUID(COHORT_ID))
            elif event.startswith("E."):
                execute("UPDATE public.mock_exams SET status = 'draft', is_open = false WHERE id = $1", exam_id)
            elif event.startswith("G."):
                _end_access(execute, event)
            elif event.startswith("H."):
                client.post("/api/mock-exams/MOCK924/sittings", json={})
            elif event == "I. Giám thị thu bài (collected_section)":
                execute("UPDATE public.mock_exams SET collected_section = 'reading' WHERE id = $1", exam_id)
            elif event == "I. Giám thị huỷ lượt (fn_void_sitting)":
                execute("SELECT public.fn_void_sitting($1, $2, 'bi_huy_bia')", sitting_id, UUID(USER_ID))
            elif event.startswith("K."):
                mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
                new_work_blocked = client.post("/api/mock-exams/MOCK924/sittings", json={})

            reopen_r = client.get(f"/api/mock-exams/sittings/{sitting_id}")
            submit_r = client.post(f"/api/mock-exams/sittings/{sitting_id}/sections/reading/submit", json={})
            result_r = client.get(f"/api/mock-exams/sittings/{sitting_id}/result")
            return {
                "resp": {"luu": reopen_r, "mo_lai": reopen_r, "nop": submit_r, "xem_ket_qua": result_r},
                "kept": fetchval("SELECT count(*) FROM public.mock_exam_sittings WHERE id = $1", sitting_id) == 1,
                "new_work_blocked": new_work_blocked,
            }


@pytest.mark.parametrize("event", SPEAKING_EVENTS)
def test_speaking_dot3_postgres(event: str):
    m = _measure_speaking(event)
    assert m["kept"]
    if event.startswith("K."):
        assert m["new_work_blocked"] is not None and m["new_work_blocked"].status_code == 503


@pytest.mark.parametrize("event", MOCK_EVENTS)
def test_mock_exam_dot3_postgres(event: str):
    m = _measure_mock(event)
    assert m["kept"]
    if event.startswith("K."):
        assert m["new_work_blocked"] is not None and m["new_work_blocked"].status_code == 503


def _rows_from_measure(phong: str, event: str, m: dict, loc_map: dict[str, str]) -> list[dict[str, str]]:
    out = []
    for cmd in CMDS:
        resp = m["resp"][cmd]
        code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
        lbl = "Giữ" if resp.status_code < 400 else "Kẹt"
        out.append(_row(
            phong=phong,
            su_kien=event,
            lenh_goi=cmd,
            ma_http=str(resp.status_code),
            ma_loi=code,
            cau_tra_ve=msg,
            bang_con_du_lieu="responses" if phong == "Speaking" else "mock_exam_sittings",
            route_lay_lai="GET /sessions/{id}" if phong == "Speaking" else "GET /api/mock-exams/sittings/{sitting_id}",
            cham_theo_de="chưa xác định",
            giao_vien_thay="chưa đo",
            man_viet_hien_de="không áp dụng",
            spec_quyet_dinh="đo thật trên full_db() + TEST_PG_URL",
            tep_dong=loc_map[cmd],
            ket_luan=lbl,
        ))
    return out


def _unmeasured_dot3_rows() -> list[dict[str, str]]:
    reason = "SHMMNI=32: máy đội không khởi chạy được Postgres tạm; đã viết test full_db() đủ 3 lưu ý thư 1115 §1 chờ chạy với TEST_PG_URL"
    rows: list[dict[str, str]] = []
    sp_locs = {
        "luu": "backend/routers/sessions.py:1284",
        "mo_lai": "backend/routers/sessions.py:1284",
        "nop": "backend/routers/sessions.py:2384",
        "xem_ket_qua": "backend/routers/sessions.py:1284",
    }
    mk_locs = {
        "luu": "backend/routers/mock_exams.py:172",
        "mo_lai": "backend/routers/mock_exams.py:172",
        "nop": "backend/routers/mock_exams.py:327",
        "xem_ket_qua": "backend/routers/mock_exams.py:432",
    }
    for event in SPEAKING_EVENTS:
        for cmd in CMDS:
            rows.append(_row(
                phong="Speaking", su_kien=event, lenh_goi=cmd, ma_http="chua_do", ma_loi="SHMMNI_32",
                cau_tra_ve=reason, bang_con_du_lieu="chưa đo trên PG", route_lay_lai="GET /sessions/{id}",
                cham_theo_de="chưa đo trên PG", giao_vien_thay="chưa đo trên PG",
                man_viet_hien_de="không áp dụng", spec_quyet_dinh="không điền dự đoán; chờ TEST_PG_URL",
                tep_dong=sp_locs[cmd], ket_luan="Chưa đo",
            ))
    for event in MOCK_EVENTS:
        for cmd in CMDS:
            rows.append(_row(
                phong="Thi thử", su_kien=event, lenh_goi=cmd, ma_http="chua_do", ma_loi="SHMMNI_32",
                cau_tra_ve=reason, bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai="GET /api/mock-exams/sittings/{sitting_id}",
                cham_theo_de="chưa đo trên PG", giao_vien_thay="chưa đo trên PG",
                man_viet_hien_de="không áp dụng", spec_quyet_dinh="không điền dự đoán; chờ TEST_PG_URL",
                tep_dong=mk_locs[cmd], ket_luan="Chưa đo",
            ))
    return rows


def _collect_dot3_tsv() -> str:
    if pg_ready():
        sp_locs = {
            "luu": "backend/routers/sessions.py:1284",
            "mo_lai": "backend/routers/sessions.py:1284",
            "nop": "backend/routers/sessions.py:2384",
            "xem_ket_qua": "backend/routers/sessions.py:1284",
        }
        mk_locs = {
            "luu": "backend/routers/mock_exams.py:172",
            "mo_lai": "backend/routers/mock_exams.py:172",
            "nop": "backend/routers/mock_exams.py:327",
            "xem_ket_qua": "backend/routers/mock_exams.py:432",
        }
        rows: list[dict[str, str]] = []
        for event in SPEAKING_EVENTS:
            rows.extend(_rows_from_measure("Speaking", event, _measure_speaking(event), sp_locs))
        for event in MOCK_EVENTS:
            rows.extend(_rows_from_measure("Thi thử", event, _measure_mock(event), mk_locs))
    else:
        rows = _unmeasured_dot3_rows()

    buf = io.StringIO()
    for note in HOW_TO_RUN_HEADER:
        buf.write(note + "\n")
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_dot3_tsv_deterministic_two_runs():
    first = _collect_dot3_tsv()
    second = _collect_dot3_tsv()
    assert first == second
    data_lines = [ln for ln in first.splitlines() if ln.strip() and not ln.startswith("#")]
    # header + (11 Speaking + 13 Mock) * 4 = 1 + 96 = 97
    assert len(data_lines) == 97


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_dot3_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
