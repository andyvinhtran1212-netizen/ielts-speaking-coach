"""Mục 924 đợt 1B: Reading và Listening, sự kiện B–F, trên Postgres dựng từ migration thật.

Mỗi ô: mở lượt bằng route thật, lưu hai câu, cho sự kiện xảy ra, rồi gọi lưu,
mở lại, nộp, xem kết quả. Nhãn tính từ kết quả đo, không viết sẵn.
Bài giao mở bằng ``class_item`` như trang lớp; E và F là lượt tự luyện.
"""
from __future__ import annotations

import json
import sys
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from routers import auth, reading_student
from routers.listening import _common as listening_common
from routers.listening import attempts as listening_attempts
from routers.listening import student_fulltest as listening_player
from services.activation_gate import require_active_learner
from services.class_assignment_service import reconcile_test_attempts
from tests._fake_db_909 import block_network
from tests._full_schema_924 import drop_template, full_db
from tests.test_changed_mid_attempt_924 import (
    COHORT_ID, KEY_V1, KEY_V2, STUDENT_ID, USER_ID, _extract_error, _listening_payload, _row,
)

PASSWORD = "mat-khau-bia"
CMDS = ("luu", "mo_lai", "nop", "xem_ket_qua")

HOMEWORK = {
    "B. Quá hạn nộp của bài giao": "UPDATE public.class_assignments SET due_at = now() - interval '1 minute'",
    "C. Gỡ bài giao: lưu trữ": "UPDATE public.class_assignments SET status = 'archived'",
    "C. Gỡ bài giao: xoá": "SELECT public.fn_delete_class_assignment_if_unsubmitted(id, cohort_id) FROM public.class_assignments",
    "D. Học viên rời lớp": (
        "UPDATE public.student_cohort_memberships SET is_active = false, left_at = now();"
        "UPDATE public.students SET cohort_id = NULL"),
    "D. Lớp bị cất": "UPDATE public.cohorts SET is_active = false, archived_at = now()",
}


def _practice_events(skill: str) -> dict[str, str]:
    t = f"public.{skill}_tests"
    if skill == "reading":
        first, second = (json.dumps({"answer": k["answer"]}) for k in KEY_V2)
        key = f"UPDATE public.reading_questions SET answer = CASE q_num WHEN 1 THEN '{first}'::jsonb ELSE '{second}'::jsonb END"
        text = "UPDATE public.reading_questions SET prompt = 'De moi ' || q_num"
        fewer = "DELETE FROM public.reading_questions WHERE q_num = 2"
    else:
        def put(payload):
            return "UPDATE public.listening_exercises SET payload = '" + json.dumps(payload) + "'::jsonb"
        renamed = _listening_payload(KEY_V1)
        for q in renamed["questions"]:
            q["prompt"] = f"De moi {q['q_num']}"
        key, text, fewer = put(_listening_payload(KEY_V2)), put(renamed), put(_listening_payload(KEY_V1[:1]))
    events = {
        "E. Đề bị ẩn": f"UPDATE {t} SET is_public = false",
        "F. Sửa đề: đổi đáp án": key,
        "F. Sửa đề: đổi chữ": text,
        "F. Sửa đề: bớt câu": fewer,
    }
    if skill == "reading":
        lock = json.dumps({"access": {"locked": True, "password": PASSWORD}})
        events["E. Đề bị đặt mật khẩu"] = f"UPDATE {t} SET metadata = '{lock}'::jsonb"
        events["F. Sửa đề: rút thời gian"] = (
            f"UPDATE {t} SET time_limit_minutes = 1;"
            "ALTER TABLE public.reading_test_attempts DISABLE TRIGGER USER;"
            "UPDATE public.reading_test_attempts SET started_at = started_at - interval '30 minutes', resume_expires_at = resume_expires_at - interval '30 minutes';"
            "ALTER TABLE public.reading_test_attempts ENABLE TRIGGER USER")
    return events


CELLS = [(skill, event, True) for skill in ("reading", "listening") for event in HOMEWORK]
CELLS += [(skill, event, False) for skill in ("reading", "listening") for event in _practice_events(skill)]


@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


def _seed_paper(skill, execute, test_id):
    if skill == "reading":
        execute("INSERT INTO public.reading_tests(id, test_id, title, status, is_public, public_practice_enabled, "
                "time_limit_minutes, passage_count, total_questions) "
                "VALUES ($1, 'R-BIA-924', 'Reading Bia 924', 'published', true, true, 60, 1, 2)", test_id)
        passage = uuid4()
        execute("INSERT INTO public.reading_passages(id, test_id, passage_order, library, title, slug, body_markdown, status) "
                "VALUES ($1, $2, 1, 'l3_test', 'P1', 'p1-bia-924', 'Doan van bia', 'published')", passage, test_id)
        for k in KEY_V1:
            execute("INSERT INTO public.reading_questions(passage_id, q_num, question_type, prompt, skill_tag, answer) "
                    "VALUES ($1, $2, 'short_answer', $3, 'detail', $4::jsonb)", passage, k["q_num"], f"Cau {k['q_num']}", {"answer": k["answer"]})
        return
    execute("INSERT INTO public.listening_tests(id, test_id, title, status, is_public, full_audio_storage_path, "
            "full_audio_duration_seconds) VALUES ($1, 'L-BIA-924', 'Listening Bia 924', 'published', true, 'bia/924.mp3', 60)", test_id)
    content = uuid4()
    execute("INSERT INTO public.listening_content(id, test_id, section_num, title, source_type, audio_duration_seconds, "
            "audio_size_bytes, accent_tag, transcript, status) "
            "VALUES ($1, $2, 1, 'S1', 'test_section', 60, 1000, 'uk_rp', 'Loi thoai bia', 'published')", content, test_id)
    execute("INSERT INTO public.listening_exercises(content_id, exercise_type, payload, order_num, status) "
            "VALUES ($1, 'mini_test', $2::jsonb, 1, 'published')", content, _listening_payload(KEY_V1))


@contextmanager
def _room(skill: str, homework: bool, before_start: str | None = None):
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        test_id, item_id = uuid4(), None
        execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924@example.test')", UUID(USER_ID))
        execute("INSERT INTO public.cohorts(id, name) VALUES ($1, 'Lop Bia 924')", UUID(COHORT_ID))
        execute("INSERT INTO public.students(id, user_id, student_code, full_name, cohort_id) "
                "VALUES ($1, $2, 'STU924', 'Hoc Vien Bia', $3)", UUID(STUDENT_ID), UUID(USER_ID), UUID(COHORT_ID))
        execute("INSERT INTO public.student_cohort_memberships(student_id, cohort_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                UUID(STUDENT_ID), UUID(COHORT_ID))
        _seed_paper(skill, execute, test_id)
        if homework:
            assignment, item_id = uuid4(), uuid4()
            execute("INSERT INTO public.class_assignments(id, cohort_id, skill, content_id, title, status, due_at, content_config) "
                    "VALUES ($1, $2, $3, $4, 'Bai giao bia', 'published', now() + interval '7 days', "
                    "'{\"delivery_mode\": \"assigned_practice\"}'::jsonb)",
                    assignment, UUID(COHORT_ID), skill, str(test_id))
            execute("INSERT INTO public.class_assignment_items(id, assignment_id, student_id) VALUES ($1, $2, $3)",
                    item_id, assignment, UUID(STUDENT_ID))
        if before_start:
            execute(before_start)
        for name, module in list(sys.modules.items()):
            if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
                mp.setattr(module, "supabase_admin", db)
        user = {"id": USER_ID, "email": "hv924@example.test"}
        for module in (reading_student, listening_attempts, listening_common, listening_player):
            if hasattr(module, "_require_auth"):
                mp.setattr(module, "_require_auth", AsyncMock(return_value=user))
            if hasattr(module, "_is_admin"):
                mp.setattr(module, "_is_admin", AsyncMock(return_value=False))
        mp.setattr(reading_student, "_optional_auth", AsyncMock(return_value=user))
        # Cửa kiểm tài khoản gắn ở main.py, không nằm trong route: thiếu nó thì
        # ca "tài khoản bị khoá" luôn xanh mà không đo gì.
        mp.setattr(auth, "get_supabase_user", AsyncMock(return_value=user))
        app = FastAPI(dependencies=[Depends(require_active_learner)])
        app.include_router(reading_student.router)
        app.include_router(listening_attempts.user_router)
        app.include_router(listening_player.user_router)
        client = TestClient(app, raise_server_exceptions=False, headers={"Authorization": "Bearer bia"})
        q = {"class_item": str(item_id)} if item_id else {}
        paper = "R-BIA-924" if skill == "reading" else str(test_id)
        root = "/api/reading/test" if skill == "reading" else "/api/listening/tests"
        with block_network():
            start = client.post(f"{root}/{paper}/attempts", json={}, params=q)
            assert start.status_code == 200, start.text
            attempt = start.json()["attempt_id"]
            room = SimpleNamespace(db=db, fetchval=fetchval, execute=execute, client=client, skill=skill, item=item_id,
                                   attempt=attempt, one=f"{root}/attempts/{attempt}", root=root, paper=paper, q=q)
            for k in KEY_V1:
                assert save(room, k["q_num"], k["answer"]).status_code == 200
            assert stored(room) == {1: "alpha", 2: "beta"}
            yield room


def save(room, q_num, text):
    return room.client.patch(f"{room.one}/answers", json={"q_num": q_num, "user_answer": text})


def stored(room) -> dict[int, str]:
    if room.skill == "reading":
        raw = room.fetchval("SELECT coalesce(jsonb_agg(jsonb_build_object('q_num', q_num, 'user_answer', user_answer)), '[]')::text "
                            "FROM public.reading_attempt_answers WHERE attempt_id = $1", UUID(room.attempt))
    else:
        raw = room.fetchval("SELECT answers::text FROM public.listening_test_attempts WHERE id = $1", UUID(room.attempt))
    return {a["q_num"]: a["user_answer"] for a in json.loads(raw or "[]")}


def reopen(room):
    """Hai lệnh trang gọi khi tải lại: lấy đề, rồi lấy lượt đang mở (Reading gộp thành /boot)."""
    if room.skill == "reading":
        boot = room.client.get(f"{room.root}/{room.paper}/boot", params=room.q)
        got = boot.json().get("in_progress") if boot.status_code == 200 else None
        return boot, bool(got and got["attempt_id"] == room.attempt and len(got["answers"]) == 2)
    lookup = room.client.get(f"{room.root}/{room.paper}/attempts/in-progress", params=room.q)
    got = lookup.json().get("attempt") if lookup.status_code == 200 else None
    found = bool(got and got["attempt_id"] == room.attempt and len(got["answers"]) == 2)
    page = room.client.get(f"{room.root}/{room.paper}", params={**room.q, **({"attempt_id": room.attempt} if found else {})})
    return (page if lookup.status_code == 200 else lookup), found and page.status_code == 200


def teacher_sees(room) -> str:
    if not room.item:
        return "không áp dụng (tự luyện)"
    rows = room.db.table("class_assignments").select("*").execute().data
    reconcile_test_attempts(room.db, rows)
    if room.fetchval("SELECT count(*) FROM public.class_assignment_items") == 0:
        return "không (dòng bài giao đã xoá)"
    done = room.fetchval("SELECT submitted_at IS NOT NULL FROM public.class_assignment_items WHERE id = $1", room.item)
    return "có (sổ lớp ghi đã nộp)" if done else "không (sổ lớp vẫn ghi chưa nộp)"


def measure(skill: str, event: str, homework: bool, before_start=None) -> dict:
    with _room(skill, homework, before_start) as room:
        room.execute((HOMEWORK if homework else _practice_events(skill))[event])
        out = {}
        out["luu"] = save(room, 1, "alpha")
        kept = stored(room)
        out["mo_lai"], resumed = reopen(room)
        # Tải lại không được thì học viên còn mở lượt mới được không?
        can_restart = None
        out["nop"] = room.client.post(f"{room.one}/submit", json={"answers": []} if skill == "reading" else {})
        out["xem_ket_qua"] = room.client.get(f"{room.one}/review")
        if out["nop"].status_code != 200 or not resumed:
            can_restart = room.client.post(f"{room.root}/{room.paper}/attempts", json={}, params=room.q)
        score = out["nop"].json().get("score") if out["nop"].status_code == 200 else None
        return {"resp": out, "kept": kept == {1: "alpha", 2: "beta"}, "resumed": resumed, "score": score,
                "teacher": teacher_sees(room), "restart": can_restart}


def label(cmd: str, m: dict, event: str) -> str:
    resp = m["resp"][cmd]
    submitted = m["resp"]["nop"].status_code == 200
    if event == "D. Lớp bị cất":  # spec 0030 FR-004
        refused = _extract_error(resp)[0] == "cohort_archived"
        readable = cmd == "mo_lai" and m["resumed"]
        return "Cố ý" if refused or readable or (cmd == "xem_ket_qua" and not submitted) else "Nói sai"
    if cmd == "nop" and submitted:
        if m["score"] != 2:
            return "Chấm sai đề"
        # 200 kèm điểm, không câu nào nói bài không được tính cho bài giao.
        return "Nói sai" if m["teacher"].startswith("không (") else "Giữ"
    if resp.status_code < 400 and (cmd != "mo_lai" or m["resumed"]):
        return "Giữ"
    return "Mất công" if m["restart"] is not None and m["restart"].status_code == 200 else "Kẹt"


LOC = {
    ("reading", "luu"): "backend/routers/reading_student.py:2474", ("reading", "mo_lai"): "backend/routers/reading_student.py:1197",
    ("reading", "nop"): "backend/routers/reading_student.py:1715", ("reading", "xem_ket_qua"): "backend/routers/reading_student.py:2142",
    ("listening", "luu"): "backend/routers/listening/attempts.py:1282", ("listening", "mo_lai"): "backend/routers/listening/attempts.py:269",
    ("listening", "nop"): "backend/routers/listening/attempts.py:1815", ("listening", "xem_ket_qua"): "backend/routers/listening/attempts.py:2318",
}


def rows_for(skill: str, event: str, homework: bool, m: dict) -> list[dict]:
    out = []
    for cmd in CMDS:
        resp = m["resp"][cmd]
        code, msg = _extract_error(resp) if resp.status_code >= 400 else ("", "")
        restart = m["restart"]
        out.append(_row(
            phong=skill.capitalize(), su_kien=event, lenh_goi=cmd, ma_http=str(resp.status_code), ma_loi=code, cau_tra_ve=msg,
            bang_con_du_lieu=f"{skill}_attempt_answers" if skill == "reading" else "listening_test_attempts.answers",
            route_lay_lai=("tải lại thấy đủ hai câu" if m["resumed"] else
                           f"tải lại không thấy lượt cũ; mở lượt mới: {restart.status_code if restart is not None else 'không thử'}"),
            cham_theo_de={2: "cũ", None: "chưa nộp"}.get(m["score"], f"mới (điểm {m['score']}/2)"),
            giao_vien_thay=m["teacher"], man_viet_hien_de="không áp dụng",
            spec_quyet_dinh="spec 0030 FR-004" if event == "D. Lớp bị cất" else "", tep_dong=LOC[(skill, cmd)],
            ket_luan=label(cmd, m, event)))
    return out


NOT_COUNTED = "không (sổ lớp vẫn ghi chưa nộp)"
COUNTED = "có (sổ lớp ghi đã nộp)"
DELETED = "không (dòng bài giao đã xoá)"
KEPT = (200, True, 200, 2, "không áp dụng (tự luyện)")
# (mã lưu, tải lại thấy bài, mã nộp, điểm, sổ lớp) đo trên Postgres 25/12/2026.
# Đổi số ở đây nghĩa là hành vi của sản phẩm đã đổi.
EXPECTED = {
    ("reading", "B. Quá hạn nộp của bài giao"): (200, True, 200, 2, NOT_COUNTED),
    ("reading", "C. Gỡ bài giao: lưu trữ"): (200, True, 200, 2, COUNTED),
    ("reading", "C. Gỡ bài giao: xoá"): (200, False, 200, 2, DELETED),
    ("reading", "D. Học viên rời lớp"): (200, True, 200, 2, COUNTED),
    ("reading", "D. Lớp bị cất"): (409, True, 409, None, NOT_COUNTED),
    ("reading", "E. Đề bị đặt mật khẩu"): (200, False, 200, 2, KEPT[4]),
    ("listening", "B. Quá hạn nộp của bài giao"): (200, False, 200, 2, NOT_COUNTED),  # 926 sửa ô tải lại
    ("listening", "C. Gỡ bài giao: lưu trữ"): (200, False, 200, 2, COUNTED),
    ("listening", "C. Gỡ bài giao: xoá"): (200, False, 200, 2, DELETED),
    ("listening", "D. Học viên rời lớp"): (200, False, 200, 2, COUNTED),
    ("listening", "D. Lớp bị cất"): (409, False, 409, None, NOT_COUNTED),
}


def measured_rows() -> list[dict]:
    """Mọi dòng Reading và Listening của bảng 1B (cần ``TEST_PG_URL``)."""
    return [row for cell in CELLS for row in rows_for(*cell, measure(*cell))]


@pytest.mark.parametrize("skill,event,homework", CELLS)
def test_cell(skill, event, homework):
    m = measure(skill, event, homework)
    assert m["kept"]
    got = (m["resp"]["luu"].status_code, m["resumed"], m["resp"]["nop"].status_code, m["score"], m["teacher"])
    assert got == EXPECTED.get((skill, event), KEPT)


@pytest.mark.parametrize("skill", ["reading", "listening"])
def test_paper_cannot_be_archived_while_an_attempt_is_open(skill):
    """Ô "đề bị cất" không xảy ra được: trigger của migration 306 chặn cả khi chỉ có lượt tự luyện."""
    with _room(skill, homework=False) as room:
        with pytest.raises(Exception, match="protected_dependency"):
            room.execute(f"UPDATE public.{skill}_tests SET status = 'archived'")


@pytest.mark.parametrize("trigger_on,want", [(True, "Giữ"), (False, "Mất công")])
def test_self_check_reading_snapshot_decides_label(trigger_on, want):
    """Tự kiểm 4 cho Reading: gỡ trigger chụp đề thì nộp hỏng, phải làm lại từ đầu."""
    event = "F. Sửa đề: đổi đáp án"
    off = None if trigger_on else "ALTER TABLE public.reading_test_attempts DISABLE TRIGGER trg_capture_mock_paper_snapshot"
    assert label("nop", measure("reading", event, False, off), event) == want
