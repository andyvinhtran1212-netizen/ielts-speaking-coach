"""Mục 924 (D-1197) — Đợt 3 mẫu (chỉ 1 ca Speaking + 1 ca Thi thử theo `924-soat-dot-3.md`).

Chưa nhân ra toàn bộ 24 ca; gửi head cho trạm chạy trên Postgres thật trước.
Khắc phục đủ 6 điểm của `924-soat-dot-3.md`:
  1. `luu` gọi thật `POST /sessions/{id}/responses` (Speaking) và
     `PATCH /api/reading/test/attempts/{id}/answers` (Thi thử) — không chép `mo_lai`.
  2. Speaking tạo lượt bằng `POST /sessions` với `mode="practice"` và
     `class_assignment_item_id` gắn bài giao thật; `B/C/D` dùng đúng liên kết đó.
  3. Thi thử tạo đề Reading thật (theo khuôn 1B), gắn `mock_exams.reading_test_id`,
     tạo lượt bằng `POST /api/mock-exams/MOCK924/sittings`, `/attach`, rồi lưu câu
     qua route Reading thật (không gõ tay `status='in_progress'`).
  4. Kiểm tra trong DB rằng sự kiện đã đổi đúng dòng TRƯỚC khi đo.
  5. Dùng lại `label()` của 1B và kiểm `reconcile_test_attempts` / điểm / số câu đã lưu.
  6. Bổ sung `band_fc/lr/gra/p` cho `sessions` và `responses` trong `_full_schema_924.py`.

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu và âm thanh hoàn toàn bịa; thay Whisper/Claude bằng hàm giả (0 AI).
"""

from __future__ import annotations

import csv
import io
import json
import sys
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

from routers import auth, grading, mock_exams, reading_student, sessions
from services import activation_gate, credits, maintenance_guard, mock_exam_service
from services.class_assignment_service import reconcile_test_attempts
from tests._fake_db_909 import block_network
from tests._full_schema_924 import drop_template, full_db, pg_ready
from tests.test_changed_mid_attempt_924 import (
    COHORT_ID,
    KEY_V1,
    KEY_V2,
    STUDENT_ID,
    TSV_COLUMNS,
    USER_ID,
    _extract_error,
    _row,
)
from tests.test_changed_mid_attempt_924_1b_pg import CMDS, label

pytestmark = pytest.mark.usefixtures("live_activation_gate")

SAMPLE_SPEAKING_EVENT = "B. Quá hạn nộp của bài giao"
SAMPLE_MOCK_EVENT = "F. Sửa đề giữa lượt (Reading)"
FAKE_WAV = b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _wire_supabase(mp, db):
    for name, module in list(sys.modules.items()):
        if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
            mp.setattr(module, "supabase_admin", db)


def _seed_learner(execute, permissions: list[str]) -> None:
    code_id = uuid4()
    execute("INSERT INTO public.users(id, email, is_active) VALUES ($1, 'hv924d3@example.test', true)", UUID(USER_ID))
    execute("INSERT INTO public.cohorts(id, name, is_active) VALUES ($1, 'Lop Bia 924 D3', true)", UUID(COHORT_ID))
    execute(
        "INSERT INTO public.students(id, user_id, student_code, full_name, cohort_id) "
        "VALUES ($1, $2, 'STU924', 'Hoc Vien Bia', $3)",
        UUID(STUDENT_ID), UUID(USER_ID), UUID(COHORT_ID),
    )
    execute(
        "INSERT INTO public.student_cohort_memberships(student_id, cohort_id, is_active) "
        "VALUES ($1, $2, true) ON CONFLICT DO NOTHING",
        UUID(STUDENT_ID), UUID(COHORT_ID),
    )
    execute(
        "INSERT INTO public.access_codes(id, code, is_used, used_by, used_at, permissions) "
        "VALUES ($1, 'BIA924D3', true, $2, now(), $3)",
        code_id, UUID(USER_ID), permissions,
    )
    execute("INSERT INTO public.user_code_assignments(user_id, code_id) VALUES ($1, $2)", UUID(USER_ID), code_id)


def _fake_save_speaking(client: TestClient, session_id: str, question_id: str):
    return client.post(
        f"/sessions/{session_id}/responses",
        data={"question_id": question_id},
        files={"audio_file": ("sample.wav", FAKE_WAV, "audio/wav")},
    )


def _measure_sample_speaking() -> dict:
    """1 ca mẫu Speaking: tạo bằng POST /sessions (mode=practice + class_assignment_item_id)."""
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        _seed_learner(execute, ["speaking"])
        assignment_id, item_id, topic_id = uuid4(), uuid4(), uuid4()
        execute(
            "INSERT INTO public.topics(id, title, category, part, is_active) "
            "VALUES ($1, 'Topic Bia 924', 'general', 1, true)",
            topic_id,
        )
        execute(
            "INSERT INTO public.class_assignments(id, cohort_id, skill, content_id, title, status, due_at, content_config) "
            "VALUES ($1, $2, 'speaking', $3, 'Bai noi bia', 'published', now() + interval '7 days', $4::jsonb)",
            assignment_id, UUID(COHORT_ID), str(topic_id),
            {"mode": "practice", "part": 1, "topic": "Topic Bia 924"},
        )
        execute(
            "INSERT INTO public.class_assignment_items(id, assignment_id, student_id) VALUES ($1, $2, $3)",
            item_id, assignment_id, UUID(STUDENT_ID),
        )
        _wire_supabase(mp, db)
        user = {"id": USER_ID, "email": "hv924d3@example.test"}
        for mod in (auth, sessions, grading):
            mp.setattr(mod, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(maintenance_guard, "in_maintenance", lambda: False)
        mp.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
        # Replace Whisper & Claude grading with zero-AI fakes
        mp.setattr(grading, "transcribe_from_bytes", AsyncMock(return_value={"transcript": "Fictional spoken answer one about a town and a small park near the river.", "duration_seconds": 20.0, "confidence": 0.95, "segments": [], "words": [], "transcript_model": "whisper-1", "language": "en"}))
        grader = AsyncMock(return_value={
            "overall_band": 6.5, "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5,
            "fc_feedback": "Bia.", "lr_feedback": "Bia.", "gra_feedback": "Bia.", "p_feedback": "Bia.",
            "strengths": [], "improvements": [], "corrections": [],
            "grammar_issues": [], "vocabulary_issues": [], "pronunciation_issues": [],
        })
        mp.setattr(grading.claude_grader, "grade_response", grader)
        # Ba lệnh phụ này cũng gọi ra ngoài nếu để nguyên.
        mp.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=AsyncMock(return_value=None)))
        mp.setattr(grading, "get_grammar_check_service", lambda: SimpleNamespace(check=AsyncMock(return_value=None)))
        mp.setattr(grading.ai_usage_logger, "schedule_usage_log", lambda coro: coro.close())

        app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
        app.include_router(sessions.router)
        app.include_router(grading.router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})

        with block_network():
            created = client.post(
                "/sessions",
                json={
                    "mode": "practice",
                    "part": 1,
                    "topic": "Topic Bia 924",
                    "class_assignment_item_id": str(item_id),
                },
            )
            assert created.status_code == 200, created.text
            session_id = created.json()["session_id"]
            assert fetchval("SELECT class_assignment_item_id FROM public.sessions WHERE id = $1", UUID(session_id)) == str(item_id)

            q_id = uuid4()
            execute(
                "INSERT INTO public.questions(id, session_id, question_text, order_num, part) "
                "VALUES ($1, $2, 'Cau hoi bia V1?', 1, 1)",
                q_id, UUID(session_id),
            )
            # Baseline save before event
            first_save = _fake_save_speaking(client, session_id, str(q_id))
            assert first_save.status_code == 200, first_save.text
            assert fetchval("SELECT count(*) FROM public.responses WHERE session_id = $1", UUID(session_id)) == 1

            # Trigger event B AND assert DB really changed before measuring
            execute("UPDATE public.class_assignments SET due_at = now() - interval '1 minute' WHERE id = $1", assignment_id)
            assert fetchval("SELECT due_at < now() FROM public.class_assignments WHERE id = $1", assignment_id) is True

            # Measure in order: luu -> mo_lai -> nop -> xem_ket_qua
            save_r = _fake_save_speaking(client, session_id, str(q_id))
            reopen_r = client.get(f"/sessions/{session_id}")
            resumed = reopen_r.status_code == 200 and reopen_r.json().get("id") == session_id
            nop_r = client.patch(f"/sessions/{session_id}/complete", json={})
            result_r = client.get(f"/sessions/{session_id}")
            resp_count = fetchval("SELECT count(*) FROM public.responses WHERE session_id = $1", UUID(session_id))
            rows_ca = db.table("class_assignments").select("*").execute().data
            reconcile_test_attempts(db, rows_ca)
            done = fetchval("SELECT submitted_at IS NOT NULL FROM public.class_assignment_items WHERE id = $1", item_id)
            teacher = "có (sổ lớp ghi đã nộp)" if done else "không (sổ lớp vẫn ghi chưa nộp)"
            # "Chấm theo đề nào": câu hỏi mà máy chấm nhận được ở cả hai lần lưu.
            asked = {call.kwargs["question"] for call in grader.await_args_list}
            score = None if nop_r.status_code != 200 else (2 if asked == {"Cau hoi bia V1?"} else 0)
            return {
                "resp": {"luu": save_r, "mo_lai": reopen_r, "nop": nop_r, "xem_ket_qua": result_r},
                "kept": resp_count >= 1,
                "resumed": resumed,
                "score": score,
                "teacher": teacher,
                "restart": None,
            }


def _measure_sample_mock_exam() -> dict:
    """1 ca mẫu Thi thử: tạo sitting bằng route thật, gắn lượt Reading thật, lưu 2 câu, sửa đáp án Reading."""
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        _seed_learner(execute, ["all"])
        r_test_id, passage_id, exam_id = uuid4(), uuid4(), uuid4()
        execute(
            "INSERT INTO public.reading_tests(id, test_id, title, status, is_public, exam_only, public_practice_enabled, "
            "time_limit_minutes, passage_count, total_questions) "
            "VALUES ($1, 'R-MOCK-924', 'Reading Mock 924', 'published', false, true, false, 60, 1, 2)",
            r_test_id,
        )
        execute(
            "INSERT INTO public.reading_passages(id, test_id, passage_order, library, title, slug, body_markdown, status) "
            "VALUES ($1, $2, 1, 'l3_test', 'P1', 'p1-mock-924', 'Doan van thi thu bia', 'published')",
            passage_id, r_test_id,
        )
        for k in KEY_V1:
            execute(
                "INSERT INTO public.reading_questions(passage_id, q_num, question_type, prompt, skill_tag, answer) "
                "VALUES ($1, $2, 'short_answer', $3, 'detail', $4::jsonb)",
                passage_id, k["q_num"], f"Cau {k['q_num']}", {"answer": k["answer"]},
            )
        execute(
            "INSERT INTO public.mock_exams(id, code, title, status, is_open, exam_mode, active_section, "
            "reading_test_id, reading_minutes, writing_minutes, total_minutes, cohort_id) "
            "VALUES ($1, 'MOCK924', 'Mock Bia 924', 'published', true, 'sequential', 'not_started', $2, 60, 60, 150, $3)",
            exam_id, r_test_id, UUID(COHORT_ID),
        )
        execute(
            "INSERT INTO public.mock_exam_assignments(exam_id, user_id, skills) "
            "VALUES ($1, $2, ARRAY['reading'])",
            exam_id, UUID(USER_ID),
        )
        _wire_supabase(mp, db)
        user = {"id": USER_ID, "email": "hv924d3@example.test"}
        for mod in (auth, mock_exams, reading_student):
            mp.setattr(mod, "get_supabase_user", AsyncMock(return_value=user))
        mp.setattr(reading_student, "_require_auth", AsyncMock(return_value=user))
        mp.setattr(reading_student, "_optional_auth", AsyncMock(return_value=user))
        mp.setattr(maintenance_guard, "in_maintenance", lambda: False)

        app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
        app.include_router(mock_exams.router)
        app.include_router(reading_student.router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})

        with block_network():
            sit = client.post("/api/mock-exams/MOCK924/sittings", json={})
            assert sit.status_code == 200, sit.text
            sitting_id = sit.json().get("sitting_id") or sit.json()["id"]
            # Thi lần lượt: giám thị mở phần cho cả phòng (đồng hồ chung), học viên không tự bắt đầu.
            opened = mock_exam_service.advance_section(str(exam_id), USER_ID, expected_section="not_started")
            assert fetchval("SELECT reading_started_at IS NOT NULL FROM public.mock_exams WHERE id = $1", exam_id), opened

            start_r = client.post("/api/reading/test/R-MOCK-924/attempts", json={"mock_sitting_id": sitting_id})
            assert start_r.status_code == 200, start_r.text
            attempt_id = start_r.json()["attempt_id"]

            attach = client.post(
                f"/api/mock-exams/sittings/{sitting_id}/attach",
                json={"section": "reading", "attempt_id": attempt_id},
            )
            assert attach.status_code == 200, attach.text
            for k in KEY_V1:
                sv = client.patch(
                    f"/api/reading/test/attempts/{attempt_id}/answers",
                    json={"q_num": k["q_num"], "user_answer": k["answer"]},
                )
                assert sv.status_code == 200, sv.text
            assert fetchval(
                "SELECT count(*) FROM public.reading_attempt_answers WHERE attempt_id = $1", UUID(attempt_id),
            ) == 2

            # Trigger event F AND assert DB really changed before measuring
            for k in KEY_V2:
                execute(
                    "UPDATE public.reading_questions SET answer = $1::jsonb WHERE passage_id = $2 AND q_num = $3",
                    {"answer": k["answer"]}, passage_id, k["q_num"],
                )
            raw_q1 = json.loads(fetchval(
                "SELECT answer::text FROM public.reading_questions WHERE passage_id = $1 AND q_num = 1", passage_id,
            ))
            assert raw_q1["answer"] == KEY_V2[0]["answer"]

            # Measure in order: luu -> mo_lai -> nop -> xem_ket_qua
            save_r = client.patch(
                f"/api/reading/test/attempts/{attempt_id}/answers",
                json={"q_num": 1, "user_answer": "alpha"},
            )
            reopen_r = client.get(f"/api/mock-exams/sittings/{sitting_id}")
            resumed = reopen_r.status_code == 200 and reopen_r.json()["sitting"]["reading_attempt_id"] == attempt_id
            # Phòng thi chỉ nộp khi hết giờ của phần, nên cho đồng hồ chung chạy hết.
            execute("UPDATE public.mock_exams SET reading_started_at = now() - interval '61 minutes' WHERE id = $1", exam_id)
            # Trang thi nộp bài Reading trước, rồi mới báo phần thi đã xong.
            paper_r = client.post(f"/api/reading/test/attempts/{attempt_id}/submit", json={})
            assert paper_r.status_code == 200, paper_r.text
            nop_r = client.post(
                f"/api/mock-exams/sittings/{sitting_id}/sections/reading/submit",
                json={},
            )
            result_r = client.get(f"/api/mock-exams/sittings/{sitting_id}/result")
            kept_n = fetchval(
                "SELECT count(*) FROM public.reading_attempt_answers WHERE attempt_id = $1", UUID(attempt_id),
            )
            score = fetchval("SELECT score FROM public.reading_test_attempts WHERE id = $1", UUID(attempt_id))
            return {
                "resp": {"luu": save_r, "mo_lai": reopen_r, "nop": nop_r, "xem_ket_qua": result_r},
                "kept": kept_n == 2,
                "resumed": resumed,
                "score": score,
                "teacher": "không áp dụng (thi thử)",
                "restart": None,
            }


def _label(cmd: str, m: dict, event: str) -> str:
    """``label`` của 1B, thêm một luật của phòng thi: kết quả chờ giám khảo duyệt thì chưa cho xem."""
    resp = m["resp"][cmd]
    if cmd == "xem_ket_qua" and resp.status_code == 403 and "chờ giám khảo duyệt" in resp.text:
        return "Cố ý"
    return label(cmd, m, event)


def _measured(m: dict, event: str) -> dict:
    return {cmd: (m["resp"][cmd].status_code, _label(cmd, m, event)) for cmd in CMDS}


def test_sample_speaking_dot3_past_due_postgres():
    m = _measure_sample_speaking()
    assert m["kept"] and m["resumed"] and m["score"] == 2
    assert m["teacher"].startswith("không (")  # quá hạn: phiên vẫn chấm, sổ lớp không ghi
    assert _measured(m, SAMPLE_SPEAKING_EVENT) == {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Nói sai"), "xem_ket_qua": (200, "Giữ"),
    }


def test_sample_mock_exam_dot3_reading_edit_postgres():
    m = _measure_sample_mock_exam()
    assert m["kept"] and m["resumed"]
    assert m["score"] == 2  # Snapshot keeps V1 answer key
    assert _measured(m, SAMPLE_MOCK_EVENT) == {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Giữ"), "xem_ket_qua": (403, "Cố ý"),
    }


def _collect_dot3_sample_tsv() -> str:
    rows: list[dict[str, str]] = []
    if pg_ready():
        for phong, event, m, locs in (
            (
                "Speaking", SAMPLE_SPEAKING_EVENT, _measure_sample_speaking(),
                {"luu": "backend/routers/grading.py:631", "mo_lai": "backend/routers/sessions.py:1284",
                 "nop": "backend/routers/sessions.py:2384", "xem_ket_qua": "backend/routers/sessions.py:1284"},
            ),
            (
                "Thi thử", SAMPLE_MOCK_EVENT, _measure_sample_mock_exam(),
                {"luu": "backend/routers/reading_student.py:2474", "mo_lai": "backend/routers/mock_exams.py:172",
                 "nop": "backend/routers/mock_exams.py:327", "xem_ket_qua": "backend/routers/mock_exams.py:432"},
            ),
        ):
            for cmd in CMDS:
                resp = m["resp"][cmd]
                code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
                rows.append(_row(
                    phong=phong, su_kien=event, lenh_goi=cmd, ma_http=str(resp.status_code),
                    ma_loi=code, cau_tra_ve=msg,
                    bang_con_du_lieu="responses" if phong == "Speaking" else "reading_attempt_answers",
                    route_lay_lai="GET /sessions/{id}" if phong == "Speaking" else "GET /api/mock-exams/sittings/{id}",
                    cham_theo_de={2: "cũ", None: "chưa nộp"}.get(m["score"], f"mới (điểm {m['score']}/2)"),
                    giao_vien_thay=m["teacher"], man_viet_hien_de="không áp dụng",
                    spec_quyet_dinh="mẫu Đợt 3 đo thật trên full_db() + TEST_PG_URL",
                    tep_dong=locs[cmd], ket_luan=_label(cmd, m, event),
                ))
    else:
        reason = "SHMMNI=32: máy đội không có TEST_PG_URL; bản mẫu 1 Speaking + 1 Thi thử chờ trạm chạy trên Postgres thật"
        for phong, event, locs in (
            (
                "Speaking", SAMPLE_SPEAKING_EVENT,
                {"luu": "backend/routers/grading.py:631", "mo_lai": "backend/routers/sessions.py:1284",
                 "nop": "backend/routers/sessions.py:2384", "xem_ket_qua": "backend/routers/sessions.py:1284"},
            ),
            (
                "Thi thử", SAMPLE_MOCK_EVENT,
                {"luu": "backend/routers/reading_student.py:2474", "mo_lai": "backend/routers/mock_exams.py:172",
                 "nop": "backend/routers/mock_exams.py:327", "xem_ket_qua": "backend/routers/mock_exams.py:432"},
            ),
        ):
            for cmd in CMDS:
                rows.append(_row(
                    phong=phong, su_kien=event, lenh_goi=cmd, ma_http="chua_do", ma_loi="SHMMNI_32",
                    cau_tra_ve=reason, bang_con_du_lieu="chưa đo trên PG",
                    route_lay_lai="GET /sessions/{id}" if phong == "Speaking" else "GET /api/mock-exams/sittings/{id}",
                    cham_theo_de="chưa đo trên PG", giao_vien_thay="chưa đo trên PG",
                    man_viet_hien_de="không áp dụng", spec_quyet_dinh="không điền dự đoán; chờ TEST_PG_URL",
                    tep_dong=locs[cmd], ket_luan="Chưa đo",
                ))
    buf = io.StringIO()
    buf.write("# Mục 924 (D-1197) — Đợt 3 MẪU (1 ca Speaking + 1 ca Thi thử; chưa nhân ra hết)\n")
    buf.write("# Chạy với TEST_PG_URL rồi kiểm lại trước khi nhân ra đủ 24 ca.\n")
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_dot3_sample_tsv_deterministic_two_runs():
    first = _collect_dot3_sample_tsv()
    second = _collect_dot3_sample_tsv()
    assert first == second
    lines = [ln for ln in first.splitlines() if ln.strip() and not ln.startswith("#")]
    assert len(lines) == 1 + 8  # header + 2 sample cells * 4 cmds


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_dot3_sample_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
