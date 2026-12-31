"""Mục 924 (D-1197) — Đợt 3: đủ 11 ca Speaking + 13 ca Thi thử (24 ô, 96 dòng).

Nhân ra từ bản mẫu đã qua soát (`924-soat-dot-3-mau.md`, tree `c599d3afcc563ed1547512f284514976d38ebdbf`):
  1. Bắt log warning/error chứa `"failed"` trong mọi ca (bài học 1: không tin số đo khi có lỗi ngầm).
  2. Dùng `full_db()` và `_pg_supabase.py` đã vá (`!inner`, `not_.in_`, `upload`, `create_signed_urls`, `recorded_at`).
  3. Speaking: tạo lượt bằng `POST /sessions` (`mode="practice"`, gắn `class_assignment_item_id` cho B/C/D),
     lưu bằng `POST /sessions/{id}/responses` (Whisper/Claude/judge/grammar/usage log thay bằng hàm giả, 0 AI).
  4. Thi thử: tạo lượt bằng `POST /api/mock-exams/MOCK924/sittings`, mở phần bằng `advance_section`,
     gắn lượt Reading thật, lưu câu bằng `PATCH /api/reading/test/attempts/{id}/answers`.
  5. Mọi sự kiện đều kiểm DB đã đổi đúng dòng TRƯỚC khi đo.
  6. Phòng thi chỉ nhận nộp khi hết giờ: lùi `reading_started_at` 61 phút ở các ca không phải A,
     nộp bài Reading trước rồi mới nộp phần thi.
  7. Cột `cham_theo_de` của Speaking đọc từ tập câu hỏi máy chấm thực sự nhận được.
  8. Ghim đúng `(ma_http, nhan)` của cả 4 lệnh (`luu`, `mo_lai`, `nop`, `xem_ket_qua`) cho toàn bộ 24 ô.
     Cả 24 ô đã đo trên Postgres dựng từ mọi migration, 25/12/2026.
Dữ liệu và âm thanh hoàn toàn bịa; 0 AI thật.
"""

from __future__ import annotations

import csv
import io
import json
import logging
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

import main
from routers import auth, grading, mock_exams, reading_student, sessions
from services import activation_gate, credits, maintenance_guard, mock_exam_service
from services.class_assignment_service import reconcile_ledger_from_sessions, reconcile_test_attempts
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
from tests.test_changed_mid_attempt_924_dot2 import _end_access

pytestmark = pytest.mark.usefixtures("live_activation_gate")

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
    "F. Sửa đề giữa lượt (Reading)",
    "G. Mã hết hạn hoặc bị thu hồi",
    "G. Tài khoản bị khoá",
    "H. Mở lượt mới cùng đề ở thẻ khác",
    "I. Giám thị thu bài (collected_section)",
    "I. Giám thị huỷ lượt (fn_void_sitting)",
    "K. Bật bảo trì sau khi đã bắt đầu",
]

SPEAKING_HOMEWORK_EVENTS = {
    "B. Quá hạn nộp của bài giao",
    "C. Gỡ bài giao: lưu trữ",
    "C. Gỡ bài giao: xoá",
    "D. Học viên rời lớp",
    "D. Lớp bị cất",
}

SPEAKING_LOCS = {
    "luu": "backend/routers/grading.py:631",
    "mo_lai": "backend/routers/sessions.py:1284",
    "nop": "backend/routers/sessions.py:2384",
    "xem_ket_qua": "backend/routers/sessions.py:1284",
}

MOCK_LOCS = {
    "luu": "backend/routers/reading_student.py:2474",
    "mo_lai": "backend/routers/mock_exams.py:172",
    "nop": "backend/routers/mock_exams.py:327",
    "xem_ket_qua": "backend/routers/mock_exams.py:432",
}

# (mã HTTP, nhãn) của từng lệnh, đo trên Postgres 25/12/2026. Đổi số ở đây nghĩa là
# hành vi của sản phẩm đã đổi.
_SPK_KEEP = {"luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Giữ"), "xem_ket_qua": (200, "Giữ")}
_MOCK_KEEP = {"luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Giữ"), "xem_ket_qua": (403, "Cố ý")}

SPEAKING_EXPECTED: dict[str, dict[str, tuple[int, str]]] = {
    "B. Quá hạn nộp của bài giao": {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Nói sai"), "xem_ket_qua": (200, "Giữ"),
    },
    "C. Gỡ bài giao: lưu trữ": {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Giữ"), "xem_ket_qua": (200, "Giữ"),
    },
    "C. Gỡ bài giao: xoá": {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Nói sai"), "xem_ket_qua": (200, "Giữ"),
    },
    "D. Học viên rời lớp": dict(_SPK_KEEP),
    "D. Lớp bị cất": {
        "luu": (409, "Cố ý"), "mo_lai": (200, "Cố ý"), "nop": (409, "Cố ý"), "xem_ket_qua": (200, "Cố ý"),
    },
    "E. Đề bị ẩn (topics.is_active=false)": dict(_SPK_KEEP),
    "F. Sửa đề giữa lượt (đổi chữ câu hỏi)": {
        "luu": (200, "Giữ"), "mo_lai": (200, "Giữ"), "nop": (200, "Chấm sai đề"), "xem_ket_qua": (200, "Giữ"),
    },
    "G. Mã hết hạn hoặc bị thu hồi": {
        "luu": (403, "Kẹt"), "mo_lai": (200, "Giữ"), "nop": (200, "Giữ"), "xem_ket_qua": (200, "Giữ"),
    },
    "G. Tài khoản bị khoá": {
        "luu": (403, "Cố ý"), "mo_lai": (403, "Cố ý"), "nop": (403, "Cố ý"), "xem_ket_qua": (403, "Cố ý"),
    },
    "H. Mở lượt mới cùng đề ở thẻ khác": dict(_SPK_KEEP),
    "K. Bật bảo trì sau khi đã bắt đầu": dict(_SPK_KEEP),
}

MOCK_EXPECTED: dict[str, dict[str, tuple[int, str]]] = {
    "A. Quá giờ làm bài (trong gia hạn)": {**_MOCK_KEEP, "luu": (409, "Cố ý")},
    "A. Quá giờ làm bài (vừa qua gia hạn)": {**_MOCK_KEEP, "luu": (409, "Cố ý")},
    "A. Quá giờ làm bài (hôm sau)": {**_MOCK_KEEP, "luu": (409, "Cố ý")},
    "D. Học viên rời lớp": dict(_MOCK_KEEP),
    "D. Lớp bị cất": dict(_MOCK_KEEP),
    "E. Kỳ thi thử bị ẩn (status='draft', is_open=false)": dict(_MOCK_KEEP),
    "F. Sửa đề giữa lượt (Reading)": dict(_MOCK_KEEP),
    "G. Mã hết hạn hoặc bị thu hồi": dict(_MOCK_KEEP),
    # Lưu và nộp bài Reading nằm trong ACTIVATION_EXEMPT_ROUTES; nộp phần thi thì không.
    "G. Tài khoản bị khoá": {**_MOCK_KEEP, "mo_lai": (403, "Cố ý"), "nop": (403, "Cố ý")},
    "H. Mở lượt mới cùng đề ở thẻ khác": dict(_MOCK_KEEP),
    "I. Giám thị thu bài (collected_section)": {**_MOCK_KEEP, "luu": (422, "Cố ý")},
    "I. Giám thị huỷ lượt (fn_void_sitting)": {**_MOCK_KEEP, "luu": (422, "Cố ý"), "nop": (409, "Cố ý")},
    "K. Bật bảo trì sau khi đã bắt đầu": dict(_MOCK_KEEP),
}

FAKE_WAV = b"RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"
_WATCHED_LOGGERS = (
    "services.class_assignment_service",
    "services.mock_exam_service",
    "routers.grading",
    "routers.sessions",
    "routers.mock_exams",
    "tests._pg_supabase",
)


class _FailedLogCatcher(logging.Handler):
    """Capture warning/error logs containing 'failed' so silent DB errors cannot slip by."""

    def __init__(self) -> None:
        super().__init__(level=logging.WARNING)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        msg = record.getMessage()
        if "failed" in msg.lower():
            self.messages.append(f"{record.name}: {msg}")


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _real_error_answers(app: FastAPI) -> None:
    """Cùng bộ dịch lỗi với main.py: trigger từ chối thì học viên nhận 409, không phải 500."""
    for kind, handler in main.app.exception_handlers.items():
        app.add_exception_handler(kind, handler)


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


def _measure_speaking(event: str) -> dict:
    """Measure one Speaking event on full_db() with zero-AI fakes."""
    homework = event in SPEAKING_HOMEWORK_EVENTS
    catcher = _FailedLogCatcher()
    attached = [logging.getLogger(name) for name in _WATCHED_LOGGERS]
    for lg in attached:
        lg.addHandler(catcher)
    try:
        with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
            _seed_learner(execute, ["practice_single", "practice_part", "practice_full"])
            assignment_id, item_id, topic_id = uuid4(), uuid4(), uuid4()
            execute(
                "INSERT INTO public.topics(id, title, category, part, is_active) "
                "VALUES ($1, 'Topic Bia 924', 'general', 1, true)",
                topic_id,
            )
            if homework:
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
            mp.setattr(grading, "transcribe_from_bytes", AsyncMock(return_value={
                "transcript": "Fictional spoken answer one about a town and a small park near the river.",
                "duration_seconds": 20.0,
                "confidence": 0.95,
                "segments": [],
                "words": [],
                "transcript_model": "whisper-1",
                "language": "en",
            }))
            grader = AsyncMock(return_value={
                "overall_band": 6.5, "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5,
                "fc_feedback": "Bia.", "lr_feedback": "Bia.", "gra_feedback": "Bia.", "p_feedback": "Bia.",
                "strengths": [], "improvements": [], "corrections": [],
                "grammar_issues": [], "vocabulary_issues": [], "pronunciation_issues": [],
            })
            mp.setattr(grading.claude_grader, "grade_response", grader)
            mp.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=AsyncMock(return_value=None)))
            mp.setattr(grading, "get_grammar_check_service", lambda: SimpleNamespace(check=AsyncMock(return_value=None)))
            mp.setattr(grading.ai_usage_logger, "schedule_usage_log", lambda coro: coro.close())

            app = FastAPI(dependencies=[Depends(activation_gate.require_active_learner)])
            app.include_router(sessions.router)
            app.include_router(grading.router)
            _real_error_answers(app)
            client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})

            with block_network():
                create_body = {"mode": "practice", "part": 1, "topic": "Topic Bia 924"}
                if homework:
                    create_body["class_assignment_item_id"] = str(item_id)
                created = client.post("/sessions", json=create_body)
                assert created.status_code == 200, created.text
                session_id = created.json()["session_id"]
                if homework:
                    assert fetchval(
                        "SELECT class_assignment_item_id FROM public.sessions WHERE id = $1", UUID(session_id)
                    ) == str(item_id)

                q_id = uuid4()
                execute(
                    "INSERT INTO public.questions(id, session_id, question_text, order_num, part) "
                    "VALUES ($1, $2, 'Cau hoi bia V1?', 1, 1)",
                    q_id, UUID(session_id),
                )
                first_save = _fake_save_speaking(client, session_id, str(q_id))
                assert first_save.status_code == 200, first_save.text
                assert fetchval("SELECT count(*) FROM public.responses WHERE session_id = $1", UUID(session_id)) == 1

                # Trigger event AND assert DB changed before measuring.
                restart = None
                deleted_assignment = False
                if event == "B. Quá hạn nộp của bài giao":
                    execute("UPDATE public.class_assignments SET due_at = now() - interval '1 minute' WHERE id = $1", assignment_id)
                    assert fetchval("SELECT due_at < now() FROM public.class_assignments WHERE id = $1", assignment_id) is True
                elif event == "C. Gỡ bài giao: lưu trữ":
                    execute("UPDATE public.class_assignments SET status = 'archived' WHERE id = $1", assignment_id)
                    assert fetchval("SELECT status FROM public.class_assignments WHERE id = $1", assignment_id) == "archived"
                elif event == "C. Gỡ bài giao: xoá":
                    execute(
                        "SELECT public.fn_delete_class_assignment_if_unsubmitted(id, cohort_id) "
                        "FROM public.class_assignments WHERE id = $1",
                        assignment_id,
                    )
                    deleted_assignment = fetchval(
                        "SELECT count(*) = 0 FROM public.class_assignments WHERE id = $1", assignment_id
                    ) is True
                    assert deleted_assignment is True
                elif event == "D. Học viên rời lớp":
                    execute(
                        "UPDATE public.student_cohort_memberships SET is_active = false, left_at = now() WHERE student_id = $1",
                        UUID(STUDENT_ID),
                    )
                    execute("UPDATE public.students SET cohort_id = NULL WHERE id = $1", UUID(STUDENT_ID))
                    assert fetchval("SELECT cohort_id FROM public.students WHERE id = $1", UUID(STUDENT_ID)) is None
                elif event == "D. Lớp bị cất":
                    execute("UPDATE public.cohorts SET is_active = false, archived_at = now() WHERE id = $1", UUID(COHORT_ID))
                    assert fetchval("SELECT is_active FROM public.cohorts WHERE id = $1", UUID(COHORT_ID)) is False
                elif event == "E. Đề bị ẩn (topics.is_active=false)":
                    execute("UPDATE public.topics SET is_active = false WHERE id = $1", topic_id)
                    assert fetchval("SELECT is_active FROM public.topics WHERE id = $1", topic_id) is False
                elif event == "F. Sửa đề giữa lượt (đổi chữ câu hỏi)":
                    execute("UPDATE public.questions SET question_text = 'Cau hoi bia V2?' WHERE id = $1", q_id)
                    assert fetchval("SELECT question_text FROM public.questions WHERE id = $1", q_id) == "Cau hoi bia V2?"
                elif event == "G. Mã hết hạn hoặc bị thu hồi":
                    _end_access(execute, event)
                    assert fetchval("SELECT bool_and(is_revoked) FROM public.access_codes") is True
                elif event == "G. Tài khoản bị khoá":
                    execute("UPDATE public.users SET is_active = false WHERE id = $1", UUID(USER_ID))
                    assert fetchval("SELECT is_active FROM public.users WHERE id = $1", UUID(USER_ID)) is False
                elif event == "H. Mở lượt mới cùng đề ở thẻ khác":
                    restart = client.post("/sessions", json={"mode": "practice", "part": 1, "topic": "Topic Bia 924"})
                    assert restart.status_code == 200 and restart.json()["session_id"] != session_id
                elif event == "K. Bật bảo trì sau khi đã bắt đầu":
                    mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
                    assert maintenance_guard.in_maintenance() is True
                else:
                    raise ValueError(f"Unknown Speaking event: {event}")

                # Measure in order: luu -> mo_lai -> nop -> xem_ket_qua
                save_r = _fake_save_speaking(client, session_id, str(q_id))
                reopen_r = client.get(f"/sessions/{session_id}")
                resumed = reopen_r.status_code == 200 and reopen_r.json().get("id") == session_id
                nop_r = client.patch(f"/sessions/{session_id}/complete", json={})
                result_r = client.get(f"/sessions/{session_id}")
                resp_count = fetchval("SELECT count(*) FROM public.responses WHERE session_id = $1", UUID(session_id))

                if not homework:
                    teacher = "không áp dụng (tự luyện)"
                elif deleted_assignment:
                    teacher = "không (dòng bài giao đã xoá)"
                else:
                    rows_ca = db.table("class_assignments").select("*").execute().data
                    # Hai lệnh vá sổ mà trang bài giao của giáo viên chạy mỗi lần mở.
                    reconcile_ledger_from_sessions(db, [r["id"] for r in rows_ca])
                    reconcile_test_attempts(db, rows_ca)
                    done = fetchval("SELECT submitted_at IS NOT NULL FROM public.class_assignment_items WHERE id = $1", item_id)
                    teacher = "có (sổ lớp ghi đã nộp)" if done else "không (sổ lớp vẫn ghi chưa nộp)"

                asked = {call.kwargs["question"] for call in grader.await_args_list}
                if nop_r.status_code != 200:
                    score = None
                elif asked == {"Cau hoi bia V1?"}:
                    score = 2
                else:
                    score = 0

                return {
                    "resp": {"luu": save_r, "mo_lai": reopen_r, "nop": nop_r, "xem_ket_qua": result_r},
                    "kept": resp_count >= 1,
                    "resumed": resumed,
                    "score": score,
                    "teacher": teacher,
                    "restart": restart,
                    "asked": sorted(asked),
                    "failed_logs": list(catcher.messages),
                }
    finally:
        for lg in attached:
            lg.removeHandler(catcher)


def _measure_mock(event: str, last_second: str | None = None) -> dict:
    """Measure one Thi thử event on full_db() using real sitting + Reading routes."""
    catcher = _FailedLogCatcher()
    attached = [logging.getLogger(name) for name in _WATCHED_LOGGERS]
    for lg in attached:
        lg.addHandler(catcher)
    try:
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
            _real_error_answers(app)
            client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})

            with block_network():
                sit = client.post("/api/mock-exams/MOCK924/sittings", json={})
                assert sit.status_code == 200, sit.text
                sitting_id = sit.json().get("sitting_id") or sit.json()["id"]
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

                # Trigger event AND assert DB changed before measuring.
                restart = None
                is_clock_event = event.startswith("A. ")
                if event == "A. Quá giờ làm bài (trong gia hạn)":
                    execute("UPDATE public.mock_exams SET reading_started_at = now() - interval '60 minutes 30 seconds' WHERE id = $1", exam_id)
                    assert fetchval("SELECT reading_started_at < now() - interval '60 minutes' FROM public.mock_exams WHERE id = $1", exam_id) is True
                elif event == "A. Quá giờ làm bài (vừa qua gia hạn)":
                    execute("UPDATE public.mock_exams SET reading_started_at = now() - interval '65 minutes' WHERE id = $1", exam_id)
                    assert fetchval("SELECT reading_started_at < now() - interval '64 minutes' FROM public.mock_exams WHERE id = $1", exam_id) is True
                elif event == "A. Quá giờ làm bài (hôm sau)":
                    execute("UPDATE public.mock_exams SET reading_started_at = now() - interval '25 hours' WHERE id = $1", exam_id)
                    assert fetchval("SELECT reading_started_at < now() - interval '24 hours' FROM public.mock_exams WHERE id = $1", exam_id) is True
                elif event == "D. Học viên rời lớp":
                    execute(
                        "UPDATE public.student_cohort_memberships SET is_active = false, left_at = now() WHERE student_id = $1",
                        UUID(STUDENT_ID),
                    )
                    execute("UPDATE public.students SET cohort_id = NULL WHERE id = $1", UUID(STUDENT_ID))
                    assert fetchval("SELECT cohort_id FROM public.students WHERE id = $1", UUID(STUDENT_ID)) is None
                elif event == "D. Lớp bị cất":
                    execute("UPDATE public.cohorts SET is_active = false, archived_at = now() WHERE id = $1", UUID(COHORT_ID))
                    assert fetchval("SELECT is_active FROM public.cohorts WHERE id = $1", UUID(COHORT_ID)) is False
                elif event == "E. Kỳ thi thử bị ẩn (status='draft', is_open=false)":
                    with pytest.raises(mock_exam_service.SittingConflictError):
                        mock_exam_service.admin_update_exam(
                            str(exam_id), {"status": "draft", "is_open": False}, USER_ID,
                        )
                    assert fetchval("SELECT status FROM public.mock_exams WHERE id = $1", exam_id) == "published"
                    assert fetchval("SELECT is_open FROM public.mock_exams WHERE id = $1", exam_id) is True
                elif event == "F. Sửa đề giữa lượt (Reading)":
                    for k in KEY_V2:
                        execute(
                            "UPDATE public.reading_questions SET answer = $1::jsonb WHERE passage_id = $2 AND q_num = $3",
                            {"answer": k["answer"]}, passage_id, k["q_num"],
                        )
                    raw_q1 = json.loads(fetchval(
                        "SELECT answer::text FROM public.reading_questions WHERE passage_id = $1 AND q_num = 1", passage_id,
                    ))
                    assert raw_q1["answer"] == KEY_V2[0]["answer"]
                elif event == "G. Mã hết hạn hoặc bị thu hồi":
                    _end_access(execute, event)
                    assert fetchval("SELECT bool_and(is_revoked) FROM public.access_codes") is True
                elif event == "G. Tài khoản bị khoá":
                    execute("UPDATE public.users SET is_active = false WHERE id = $1", UUID(USER_ID))
                    assert fetchval("SELECT is_active FROM public.users WHERE id = $1", UUID(USER_ID)) is False
                elif event == "H. Mở lượt mới cùng đề ở thẻ khác":
                    restart = client.post("/api/mock-exams/MOCK924/sittings", json={})
                elif event == "I. Giám thị thu bài (collected_section)":
                    mock_exam_service.collect_section(str(exam_id), USER_ID, "reading")
                    assert fetchval("SELECT collected_section FROM public.mock_exams WHERE id = $1", exam_id) == "reading"
                elif event == "I. Giám thị huỷ lượt (fn_void_sitting)":
                    mock_exam_service.void_sitting(sitting_id, USER_ID, "huy thu 924")
                    assert fetchval("SELECT status FROM public.mock_exam_sittings WHERE id = $1", UUID(sitting_id)) == "void"
                elif event == "K. Bật bảo trì sau khi đã bắt đầu":
                    mp.setattr(maintenance_guard, "in_maintenance", lambda: True)
                    assert maintenance_guard.in_maintenance() is True
                else:
                    raise ValueError(f"Unknown Mock event: {event}")

                # Measure in order: luu -> mo_lai -> nop -> xem_ket_qua
                save_r = client.patch(
                    f"/api/reading/test/attempts/{attempt_id}/answers",
                    json={"q_num": 1, "user_answer": "alpha"},
                )
                reopen_r = client.get(f"/api/mock-exams/sittings/{sitting_id}")
                resumed = reopen_r.status_code == 200 and reopen_r.json()["sitting"]["reading_attempt_id"] == attempt_id
                if not is_clock_event:
                    execute(
                        "UPDATE public.mock_exams SET reading_started_at = now() - interval '61 minutes' WHERE id = $1",
                        exam_id,
                    )
                # Trang gửi mọi câu đang có trên màn kèm lệnh nộp (reading-exam.js, submitAttempt).
                on_screen = [{"q_num": k["q_num"], "user_answer": k["answer"]} for k in KEY_V1]
                if last_second is not None:
                    on_screen[-1]["user_answer"] = last_second
                client.post(f"/api/reading/test/attempts/{attempt_id}/submit", json={"answers": on_screen})
                nop_r = client.post(f"/api/mock-exams/sittings/{sitting_id}/sections/reading/submit", json={})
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
                    "restart": restart,
                    "failed_logs": list(catcher.messages),
                }
    finally:
        for lg in attached:
            lg.removeHandler(catcher)


GATE = ("chú thích đầu services/activation_gate.py (W-03)", "backend/services/activation_gate.py:334")
SECTION = ("migration 306 fn_mock_section_valid: hết giờ thì khoá ô; câu cuối đi kèm lệnh nộp",
           "backend/migrations/306_mock_paper_policy_and_admission.sql:401")
COLLECT = ("bài đã được giám thị thu", "backend/routers/reading_student.py:2482")
VOID = ("lượt đã huỷ thì ngừng nhận bài", "backend/services/mock_exam_service.py:2300")
SEALED = ("kết quả chờ giám khảo duyệt", "backend/routers/mock_exams.py:432")
CLASS_CLOSED = ("spec 0030 FR-004", "")
# (phòng, đầu tên sự kiện, lệnh, mã) đã có chỗ quyết định: từ chối là cố ý.
INTENDED = {
    ("Thi thử", "A.", "luu", 409): SECTION,
    ("Thi thử", "I. Giám thị thu bài", "luu", 422): COLLECT,
    ("Thi thử", "I. Giám thị huỷ lượt", "luu", 422): VOID,
    ("Thi thử", "I. Giám thị huỷ lượt", "nop", 409): VOID,
}


def _decision(phong: str, cmd: str, m: dict, event: str) -> tuple[str, str]:
    """(chỗ quyết định, tệp:dòng) khi máy chủ từ chối có chủ ý; ("", "") khi không."""
    code = m["resp"][cmd].status_code
    if event == "G. Tài khoản bị khoá" and code == 403:
        return GATE
    if phong == "Thi thử" and cmd == "xem_ket_qua" and code == 403:
        return SEALED
    if phong == "Speaking" and event == "D. Lớp bị cất" and label(cmd, m, event) == "Cố ý":
        return CLASS_CLOSED
    return next((why for (p, e, c, k), why in INTENDED.items()
                 if (p, c, k) == (phong, cmd, code) and event.startswith(e)), ("", ""))


def _label(phong: str, cmd: str, m: dict, event: str) -> str:
    if _decision(phong, cmd, m, event)[0]:
        return "Cố ý"
    # spec 0030 FR-004 chỉ chặn mở lượt thi thử MỚI khi lớp đóng; lượt đang thi đi tiếp như thường.
    return label(cmd, m, "" if phong == "Thi thử" else event)


def _measured(phong: str, m: dict, event: str) -> dict[str, tuple[int, str]]:
    return {cmd: (m["resp"][cmd].status_code, _label(phong, cmd, m, event)) for cmd in CMDS}


@pytest.mark.parametrize("event", SPEAKING_EVENTS)
def test_speaking_dot3_postgres(event: str):
    m = _measure_speaking(event)
    assert not m["failed_logs"], m["failed_logs"]
    assert m["kept"]
    assert _measured("Speaking", m, event) == SPEAKING_EXPECTED[event]


@pytest.mark.parametrize("event", MOCK_EVENTS)
def test_mock_exam_dot3_postgres(event: str):
    m = _measure_mock(event)
    assert not m["failed_logs"], m["failed_logs"]
    assert m["kept"]
    assert _measured("Thi thử", m, event) == MOCK_EXPECTED[event]


def test_answer_typed_in_the_last_second_travels_with_the_submit():
    """Hết giờ thì lệnh lưu bị 409, nhưng câu gõ giây cuối đi kèm lệnh nộp và được chấm."""
    m = _measure_mock("A. Quá giờ làm bài (trong gia hạn)", last_second="sai")
    assert m["resp"]["luu"].status_code == 409
    assert m["resp"]["nop"].status_code == 200
    assert m["score"] == 1


def _collect_dot3_tsv() -> str:
    rows: list[dict[str, str]] = []
    if pg_ready():
        for event in SPEAKING_EVENTS:
            m = _measure_speaking(event)
            for cmd in CMDS:
                resp = m["resp"][cmd]
                spec, where = _decision("Speaking", cmd, m, event)
                code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
                rows.append(_row(
                    phong="Speaking", su_kien=event, lenh_goi=cmd, ma_http=str(resp.status_code),
                    ma_loi=code, cau_tra_ve=msg,
                    bang_con_du_lieu="responses",
                    route_lay_lai="GET /sessions/{id}",
                    cham_theo_de={2: "cũ", None: "chưa nộp"}.get(m["score"], f"mới ({m['asked']})"),
                    giao_vien_thay=m["teacher"], man_viet_hien_de="không áp dụng",
                    spec_quyet_dinh=spec,
                    tep_dong=where or SPEAKING_LOCS[cmd], ket_luan=_label("Speaking", cmd, m, event),
                ))
        for event in MOCK_EVENTS:
            m = _measure_mock(event)
            for cmd in CMDS:
                resp = m["resp"][cmd]
                spec, where = _decision("Thi thử", cmd, m, event)
                code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
                rows.append(_row(
                    phong="Thi thử", su_kien=event, lenh_goi=cmd, ma_http=str(resp.status_code),
                    ma_loi=code, cau_tra_ve=msg,
                    bang_con_du_lieu="reading_attempt_answers",
                    route_lay_lai="GET /api/mock-exams/sittings/{id}",
                    cham_theo_de={2: "cũ", None: "chưa nộp"}.get(m["score"], f"mới (điểm {m['score']}/2)"),
                    giao_vien_thay=m["teacher"], man_viet_hien_de="không áp dụng",
                    spec_quyet_dinh=spec,
                    tep_dong=where or MOCK_LOCS[cmd], ket_luan=_label("Thi thử", cmd, m, event),
                ))
    else:
        reason = "SHMMNI=32: máy đội không có TEST_PG_URL; chờ trạm chạy trên Postgres thật"
        for phong, events, locs in (
            ("Speaking", SPEAKING_EVENTS, SPEAKING_LOCS),
            ("Thi thử", MOCK_EVENTS, MOCK_LOCS),
        ):
            for event in events:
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
    buf.write("# Mục 924 (D-1197) — Đợt 3 đầy đủ (11 ca Speaking + 13 ca Thi thử = 24 ô, 96 dòng)\n")
    buf.write("# Chạy với TEST_PG_URL để đo thật trên Postgres.\n")
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_dot3_tsv_deterministic_two_runs():
    first = _collect_dot3_tsv()
    second = _collect_dot3_tsv()
    assert first == second
    lines = [ln for ln in first.splitlines() if ln.strip() and not ln.startswith("#")]
    assert len(lines) == 1 + (len(SPEAKING_EVENTS) + len(MOCK_EVENTS)) * len(CMDS)


def test_dot3_expected_tables_cover_every_cell():
    assert set(SPEAKING_EXPECTED) == set(SPEAKING_EVENTS)
    assert set(MOCK_EXPECTED) == set(MOCK_EVENTS)
    for table in (SPEAKING_EXPECTED, MOCK_EXPECTED):
        for event, cmds in table.items():
            assert set(cmds) == set(CMDS), event
            for cmd, (code, lbl) in cmds.items():
                assert isinstance(code, int) and 200 <= code < 600, (event, cmd, code)
                assert lbl in {"Giữ", "Cố ý", "Nói sai", "Chấm sai đề", "Mất công", "Kẹt"}, (event, cmd, lbl)


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_dot3_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
