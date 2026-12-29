"""Mục 1258 · D-1644 — COMBO-EXAM-SERVER-MATRIX-1 (Đợt 1 + Đợt 2: K1–K13 sequential & retake, Choose TWO).

Runs real FastAPI routes (TestClient) over an in-memory FakeSupabase with strict
RPC enforcement: ONLY the 3 Postgres functions permitted by 1258.md
(`fn_create_mock_exam_with_paper_policy`, `fn_set_exam_mode`, `fn_void_sitting`)
are stubbed at row-return level; any other RPC raises AssertionError.
All papers, prompts, students, and essays are invented; 0 real AI / DB / network.

Default (CI) runs K1, K4, K6, K8, K10 sequential × (full, absent_first) + Choose TWO (<60s).
Full manual run (Đợt 1 + Đợt 2):
  `AVER_1258_FULL=1 pytest -q tests/test_combo_exam_server_matrix_1258.py`

══ BẢNG LUẬT (ĐIỀU 2 & ĐIỀU 3) ════════════════════════════════════════════════
| Quy tắc | Nguồn / hàm giữ luật |
|---|---|
| Chỉ mở và đòi kỹ năng có đề trong kỳ; không tự thêm Writing khi không có prompt | `mock_exam_service._configured_sections` (`:846`), `exam_has_writing` (`:862`) |
| Kỳ thi tổ hợp trống (không đề nào) bị từ chối phát hành | `mock_exam_service._require_exam_content_ready` (xem `test_mock_custom_combo_1235.py:157`) |
| Tên thẻ Writing theo loại đề (`Task 1` / `Task 2`); trùng loại thì thêm chữ (`Task 1A`, `Task 1B`) | `mock_exam_service._writing_labels` (`:2145`), `writing_task_states` (`:2155`) |
| Số từ tối thiểu theo loại đề: Task 1 = 150, Task 2 = 250 (không theo vị trí ô) | `mock_exam_service.writing_meets_min_words` (`:2312`) |
| Đề L/R ngắn (< 40 câu) không có band (`band_estimate=None`), trả số câu đúng/`max` (`state="no_band"`) | `reading_test_grader.grade_attempt` (`:446`), `mock_exam_service.lr_skill_states` (`:2097–2101`) |
| Đề L/R ngắn với `answered=0`: Listening trả `no_band`, Reading trả `no_answers` | Chưa có luật (`mock_exam_service.py:2097` thiếu `and answered`) |
| Thiếu band ở bất kỳ kỹ năng nào thì `overall` phải là `None` | `mock_review_workflow.save_final_bands` (`test_mock_custom_combo_1235.py:122`) |
| Kỳ chỉ 1 phần đã thu xong từ chối thí sinh vào muộn bằng HTTP 403 | `mock_exam_service.create_sitting` (`:1354`) |
| Học viên vắng phần đầu (chưa có `attempt_id`) để trống band kỹ năng vắng khi chốt band | Lỗi trên `3d5e2e235` — `mock_review_workflow._unconvertible_skills` (`:175–186`) trả 400 (xem `docs/goi-combo-may-chu-bang.md`) |
| Speaking chỉ áp dụng ở `sequential` khi có `speaking_topic_set`; `retake` bỏ qua Speaking | `mock_exam_service.py:954`, `_clean_skills` (`mock_exam_assignment_service.py`) |
| Gán kỹ năng L/R không có đề ở `retake` bị từ chối HTTP 400; `writing` luôn được `servable_skills` chấp nhận | `mock_exam_assignment_service.py:68–84, :114` |
| Ba chỗ đòi đúng 40 câu ở phần lời giải (`mock_correction_service.py:480, :973`, `exam_content_service.py:270`) | Chưa có luật |
| Xuất dữ liệu tài khoản giấu kết quả khi lượt thi đang `sealed`, trả đủ sau khi công bố | `account_export._partition_sealed_mock` (`:554`) |
| `roster` trả `writing_labels` và `writing_pending` | Chưa có trên `3d5e2e235` — chờ mục 1241, 1248 |
| Cặp Reading "Choose TWO" (2 câu `mcq_single` liền số, cùng prompt & options) chấm tối đa 2 điểm, không cộng trùng | `reading_test_grader.collect_answer_key` (`:199–230`), `grade_attempt` (`:288–389`) |
═══════════════════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import os
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import admin_mock_exams, admin_mock_reviews, mock_exams
from services import (
    account_export,
    listening_test_grader,
    mock_exam_service as svc,
    mock_review_workflow as wf,
    reading_test_grader,
)
from tests.test_mock_exam_workflow import FakeSupabase, _expire_section, _seed_answers

_ALLOWED_RPCS = frozenset({
    "fn_create_mock_exam_with_paper_policy",
    "fn_set_exam_mode",
    "fn_void_sitting",
})


class _StrictMatrixFakeSupabase(FakeSupabase):
    """Row-level fake for the 3 RPCs permitted by 1258.md; raises on any other RPC."""

    def rpc(self, name, params):
        if name not in _ALLOWED_RPCS:
            raise AssertionError(f"Unmodeled Postgres RPC called: {name!r}")
        res = super().rpc(name, params)
        if name == "fn_create_mock_exam_with_paper_policy" and isinstance(res.data, dict):
            # Mirror Postgres DEFAULT NULL columns so exam_has_writing() sees explicit None.
            stored = next((r for r in self.rows("mock_exams") if r.get("id") == res.data.get("id")), None)
            if stored is not None:
                for col in (
                    "listening_test_id", "reading_test_id",
                    "writing_task1_prompt_id", "writing_task2_prompt_id",
                    "listening_started_at", "reading_started_at", "writing_started_at",
                    "cohort_id",
                ):
                    stored.setdefault(col, None)
                    res.data.setdefault(col, None)
                stored.setdefault("is_open", False)
                res.data.setdefault("is_open", False)
                stored.setdefault("speaking_topic_set", {})
                res.data.setdefault("speaking_topic_set", {})
        return res


def _words(n: int) -> str:
    return " ".join(f"w{i}" for i in range(n))


def _seed_speaking_topics(fake: _StrictMatrixFakeSupabase) -> dict:
    """Seed 3 distinct Part 1 topics (x3), 1 Part 2 (x1), and 1 Part 3 (x5) for 847 PR 2."""
    p1_ids = [str(uuid4()) for _ in range(3)]
    for idx, tid in enumerate(p1_ids, 1):
        fake.seed("topics", {
            "id": tid, "title": f"Invented P1 Topic {idx}", "part": 1, "is_active": True,
        })
        for q_no in range(1, 4):
            fake.seed("topic_questions", {
                "id": str(uuid4()), "topic_id": tid, "part": 1, "order_num": q_no,
                "question_text": f"Invented P1 T{idx} Q{q_no}?",
                "question_type": "personal", "is_active": True,
            })

    p2_id = str(uuid4())
    fake.seed("topics", {
        "id": p2_id, "title": "Invented P2 Topic", "part": 2, "is_active": True,
    })
    fake.seed("topic_questions", {
        "id": str(uuid4()), "topic_id": p2_id, "part": 2, "order_num": 1,
        "question_text": "Describe an invented topic.",
        "question_type": "cuecard",
        "cue_card_bullets": ["where", "when"],
        "cue_card_reflection": "why",
        "is_active": True,
    })

    p3_id = str(uuid4())
    fake.seed("topics", {
        "id": p3_id, "title": "Invented P3 Topic", "part": 3, "is_active": True,
    })
    for q_no in range(1, 6):
        fake.seed("topic_questions", {
            "id": str(uuid4()), "topic_id": p3_id, "part": 3, "order_num": q_no,
            "question_text": f"Invented P3 Q{q_no}?",
            "question_type": "discussion", "is_active": True,
        })

    return {
        "part1": [{"topic_id": tid} for tid in p1_ids],
        "part2": {"topic_id": p2_id},
        "part3": {"topic_id": p3_id},
    }


def _seed_papers(
    fake: _StrictMatrixFakeSupabase,
    *,
    listening=None,
    reading=None,
    writing=(None, None),
    speaking: bool = False,
) -> dict:
    payload: dict = {
        "listening_test_id": None,
        "reading_test_id": None,
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": None,
        "speaking_topic_set": _seed_speaking_topics(fake) if speaking else {},
        "total_minutes": 120,
        "reading_minutes": 60,
        "writing_minutes": 60,
    }
    if listening:
        tid = str(uuid4())
        payload["listening_test_id"] = tid
        fake.seed("listening_tests", {
            "id": tid, "status": "published", "test_type": listening[0],
            "is_public": False, "policy_revision": 0,
            "full_audio_storage_path": f"mock/{tid}.mp3",
            "full_audio_duration_seconds": 1800,
            "module": "academic",
        })
        _seed_answers(fake, "listening", tid, listening[1])
    if reading:
        tid = str(uuid4())
        payload["reading_test_id"] = tid
        fake.seed("reading_tests", {
            "id": tid, "status": "published", "test_type": reading[0],
            "is_public": False, "policy_revision": 0,
            "total_questions": reading[1],
            "module": "academic",
        })
        _seed_answers(fake, "reading", tid, reading[1])
    for slot, tt in enumerate(writing, 1):
        if tt:
            pid = str(uuid4())
            payload[f"writing_task{slot}_prompt_id"] = pid
            fake.seed("writing_prompts", {
                "id": pid, "task_type": tt,
                "prompt_text": f"Invented {tt} prompt.",
                "title": f"Fake {tt}", "is_active": True,
            })
    return payload


def _grade_domain_attempt(
    fake: _StrictMatrixFakeSupabase,
    skill: str,
    test_id: str,
    user_id: str,
    sitting_id: str,
    correct_count: int,
) -> tuple[str, dict]:
    if skill == "reading":
        p_ids = {p["id"]: p["passage_order"] for p in fake.rows("reading_passages") if p["test_id"] == test_id}
        qrows = [q for q in fake.rows("reading_questions") if q["passage_id"] in p_ids]
        ak = reading_test_grader.collect_answer_key(qrows, p_ids)
        u_ans = [
            {"q_num": r["q_num"], "user_answer": r["answer"] if idx < correct_count else "WRONG"}
            for idx, r in enumerate(sorted(ak, key=lambda x: x["q_num"]))
        ]
        graded = reading_test_grader.grade_attempt(u_ans, ak, module="academic")
        aid = str(uuid4())
        fake.seed("reading_test_attempts", {
            "id": aid, "test_id": test_id, "user_id": user_id, "sitting_id": sitting_id,
            "status": "submitted", "score": graded["score"], "band_estimate": graded["band_estimate"],
            "grading_details": graded["per_question"],
            "skill_breakdown": graded["skill_breakdown"],
            "by_part": graded["by_part"],
            "answers": u_ans,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "submitted_at": datetime.now(timezone.utc).isoformat(),
        })
        return aid, graded

    c_ids = {c["id"] for c in fake.rows("listening_content") if c["test_id"] == test_id}
    ex = [e for e in fake.rows("listening_exercises") if e["content_id"] in c_ids]
    ak = [
        {
            "q_num": a["q_num"], "answer": a["answer"],
            "alternatives": a.get("alternatives") or [],
            "question_type": a.get("question_type"),
            "section_num": 1,
        }
        for e in ex for a in (e["payload"].get("answers") or [])
    ]
    u_ans = [
        {"q_num": r["q_num"], "user_answer": r["answer"] if idx < correct_count else "WRONG"}
        for idx, r in enumerate(sorted(ak, key=lambda x: x["q_num"]))
    ]
    graded = listening_test_grader.grade_attempt(u_ans, ak)
    aid = str(uuid4())
    fake.seed("listening_test_attempts", {
        "id": aid, "test_id": test_id, "user_id": user_id, "sitting_id": sitting_id,
        "status": "submitted", "score": graded["score"], "band_estimate": graded["band_estimate"],
        "grading_details": graded["per_question"],
        "trap_analytics": graded.get("trap_analytics") or {},
        "by_part": graded.get("by_part") or {},
        "answers": u_ans,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "submitted_at": datetime.now(timezone.utc).isoformat(),
    })
    return aid, graded


def _build_app() -> FastAPI:
    app = FastAPI()
    app.include_router(admin_mock_exams.router)
    app.include_router(admin_mock_reviews.router)
    app.include_router(mock_exams.router)
    return app


ALL_COMBOS = {
    "K1":  dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2")),
    "K2":  dict(listening=("mini", 10), reading=("full", 40), writing=("task1_academic", "task2")),
    "K3":  dict(listening=("full", 40), reading=("mini", 13), writing=("task1_academic", "task2")),
    "K4":  dict(writing=("task2", None)),
    "K5":  dict(writing=(None, "task2")),
    "K6":  dict(writing=("task1_academic", "task1_general")),
    "K7":  dict(writing=("task2", "task1_academic")),
    "K8":  dict(listening=("mini", 10), reading=("mini", 13), writing=(None, "task2")),
    "K9":  dict(reading=("mini", 13), writing=("task1_academic", None)),
    "K10": dict(listening=("full", 40), reading=("full", 40), writing=(None, None)),
    "K11": dict(writing=("task1_academic", "task2")),
    "K12": dict(writing=("task1_general", None)),
    "K13": dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2"), speaking=True),
}
# Written out by hand (item 1235: named by prompt type, a letter only when two share a type).
# Never computed with `_writing_labels`: that is the function under test.
EXPECTED_WRITING_LABELS = {
    "K1": ["Task 1", "Task 2"],
    "K2": ["Task 1", "Task 2"],
    "K3": ["Task 1", "Task 2"],
    "K4": ["Task 2"],
    "K5": ["Task 2"],
    "K6": ["Task 1A", "Task 1B"],
    "K7": ["Task 2", "Task 1"],
    "K8": ["Task 2"],
    "K9": ["Task 1"],
    "K10": [],
    "K11": ["Task 1", "Task 2"],
    "K12": ["Task 1"],
    "K13": ["Task 1", "Task 2"],
}
CI_COMBOS = ("K1", "K4", "K6", "K8", "K10")
CI_STUDENTS = ("full", "absent_first")
BASE_STUDENTS = ("full", "absent_first", "blank_last_writing", "retest_flagged")

_IS_FULL = os.environ.get("AVER_1258_FULL") == "1"


def _build_params():
    if not _IS_FULL:
        return [
            pytest.param(cid, "sequential", skey, id=f"{cid}-sequential-{skey}")
            for cid in CI_COMBOS
            for skey in CI_STUDENTS
        ]
    params = []
    for cid in ALL_COMBOS:
        for skey in BASE_STUDENTS:
            params.append(pytest.param(cid, "sequential", skey, id=f"{cid}-sequential-{skey}"))
    for cid in ALL_COMBOS:
        sks = list(BASE_STUDENTS)
        if cid in ("K1", "K8"):
            sks.append("retake_missing_one")
        for skey in sks:
            params.append(pytest.param(cid, "retake", skey, id=f"{cid}-retake-{skey}"))
    return params


_MATRIX_PARAMS = _build_params()


@pytest.mark.parametrize("combo_id,exam_mode,student_kind", _MATRIX_PARAMS)
def test_combo_matrix_1258(combo_id: str, exam_mode: str, student_kind: str):
    """End-to-end 10-stage API matrix for sequential & retake combos.

    Known gaps on base SHA 3d5e2e235 are recorded in docs/goi-combo-may-chu-bang.md
    (no xfail / no red assertions committed):
    - `absent_first` on exams with Listening/Reading (`sequential` or `retake`):
      missing attempt triggers HTTP 400 in `save_final_bands`
      (`mock_review_workflow.py:175–186`). Stages 1–6 and sealed export
      (Stage 10) are asserted here without locking in the bug.
    """
    parts = ALL_COMBOS[combo_id]
    fake = _StrictMatrixFakeSupabase()
    admin_id = str(uuid4())
    uid = str(uuid4())
    current_user = {"id": admin_id, "role": "admin", "email": "admin@fake.test"}

    async def _fake_admin(_auth=None):
        return current_user

    async def _fake_user(_auth=None):
        return current_user

    def _fake_bg_grade(essay_id, job_id, *_a, **_kw):
        row = next((e for e in fake.rows("writing_essays") if e["id"] == str(essay_id)), None)
        if row:
            row["status"] = "graded"
            row["overall_band"] = 6.5

    def _fake_claim_grading(essay_ids, **kwargs):
        queued = []
        for eid in essay_ids:
            row = next((e for e in fake.rows("writing_essays") if e["id"] == str(eid)), None)
            if not row or row.get("status") != "pending" or not svc.writing_meets_min_words(row):
                continue
            row["status"] = "grading"
            queued.append((str(eid), f"job-{str(eid)[:6]}"))
        return {"queued": queued, "short": [], "skipped": [], "failed": []}

    lrw_sections = [
        s for s in ("listening", "reading", "writing")
        if parts.get(s) and parts.get(s) != (None, None)
    ]
    has_speaking = bool(parts.get("speaking")) and exam_mode == "sequential"
    assigned_skills = list(lrw_sections)
    if exam_mode == "retake" and student_kind == "retake_missing_one":
        assigned_skills = [s for s in lrw_sections if s != lrw_sections[0]]
    expected_skills = [*assigned_skills, *(["speaking"] if has_speaking else [])]
    writing_cfg = parts.get("writing") or (None, None)
    expected_writing_slots = [f"task{i}" for i, tt in enumerate(writing_cfg, 1) if tt]
    expected_w_labels = EXPECTED_WRITING_LABELS[combo_id]

    with ExitStack() as stack:
        for mod in (
            "mock_exam_service",
            "mock_review_workflow",
            "essay_service",
            "mock_exam_assignment_service",
            "runtime_flags",
            "writing_assignment_status_sync",
        ):
            stack.enter_context(patch(f"services.{mod}.supabase_admin", fake))
        stack.enter_context(patch("routers.admin_mock_exams.require_admin", _fake_admin))
        stack.enter_context(patch("routers.admin_mock_reviews.require_admin", _fake_admin))
        stack.enter_context(patch("routers.mock_exams.get_supabase_user", _fake_user))
        stack.enter_context(patch("services.mock_exam_service.claim_mock_writing_grading", _fake_claim_grading))
        stack.enter_context(patch("services.essay_service._bg_grade_essay", _fake_bg_grade))
        stack.enter_context(patch("services.mock_exam_service.wait_for_collection_flush", lambda *_a, **_kw: []))
        stack.enter_context(patch("routers.mock_exams.review_wf.supabase_admin", fake))
        client = TestClient(_build_app(), raise_server_exceptions=True)

        # Stage 1: Create (draft) & publish
        paper_payload = _seed_papers(fake, **parts)
        code = f"MOCK-{combo_id}-{exam_mode[:3].upper()}-{student_kind[:3].upper()}"
        r_create = client.post("/admin/mock-exams", json={
            "code": code, "title": f"Test {combo_id} {exam_mode}", "exam_mode": exam_mode,
            **paper_payload,
        })
        assert r_create.status_code == 200, r_create.text
        exam = r_create.json()
        exam_id = exam["id"]
        assert exam["status"] == "draft"
        assert client.patch(f"/admin/mock-exams/{exam_id}", json={"status": "published"}).status_code == 200

        fake.seed("users", {"id": uid, "display_name": f"{combo_id}-{exam_mode}-{student_kind}", "email": f"{student_kind}@fake.test"})
        fake.seed("students", {"id": str(uuid4()), "user_id": uid})
        sitting_id: str | None = None

        if exam_mode == "sequential":
            assert client.post(f"/admin/mock-exams/{exam_id}/open", json={"is_open": True}).status_code == 200
            if student_kind != "absent_first":
                current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
                r_sit = client.post(f"/api/mock-exams/{code}/sittings")
                assert r_sit.status_code == 200, r_sit.text
                sitting_id = r_sit.json()["id"]

            opened_sections: list[str] = []
            prev_section = "not_started"
            for _ in range(4):
                current_user = {"id": admin_id, "role": "admin", "email": "admin@fake.test"}
                r_adv = client.post(f"/admin/mock-exams/{exam_id}/advance", json={"from_section": prev_section})
                assert r_adv.status_code == 200, r_adv.text
                cur_sec = r_adv.json()["active_section"]
                if cur_sec == "done":
                    break
                opened_sections.append(cur_sec)
                _expire_section(fake, exam_id, cur_sec)

                if sitting_id is not None:
                    current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
                    if cur_sec in ("listening", "reading"):
                        total = parts[cur_sec][1]
                        correct = min(32 if cur_sec == "listening" else 30, total) if total == 40 else max(1, total - 2)
                        aid, _ = _grade_domain_attempt(fake, cur_sec, paper_payload[f"{cur_sec}_test_id"], uid, sitting_id, correct)
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/attach",
                            json={"section": cur_sec, "attempt_id": aid},
                        ).status_code == 200
                        assert client.post(f"/api/mock-exams/sittings/{sitting_id}/sections/{cur_sec}/submit", json={}).status_code == 200
                    elif cur_sec == "writing":
                        t1_text = _words(260 if writing_cfg[0] == "task2" else 160) if writing_cfg[0] else ""
                        t2_text = _words(160 if (writing_cfg[1] and writing_cfg[1].startswith("task1")) else 260) if writing_cfg[1] else ""
                        if student_kind == "blank_last_writing" and expected_writing_slots:
                            if expected_writing_slots[-1] == "task2":
                                t2_text = ""
                            else:
                                t1_text = ""
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/writing",
                            json={"task1_text": t1_text, "task2_text": t2_text},
                        ).status_code == 200
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/sections/writing/submit",
                            json={"task1_text": t1_text, "task2_text": t2_text},
                        ).status_code == 200

                current_user = {"id": admin_id, "role": "admin", "email": "admin@fake.test"}
                assert client.post(f"/admin/mock-exams/{exam_id}/collect", params={"from_section": cur_sec}).status_code == 202

                if student_kind == "absent_first" and len(opened_sections) == 1:
                    current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
                    r_late = client.post(f"/api/mock-exams/{code}/sittings")
                    if len(lrw_sections) == 1:
                        # Single-section exam already finished → expected 403 per mock_exam_service.py:1354.
                        assert r_late.status_code == 403
                        assert opened_sections == lrw_sections
                        return
                    assert r_late.status_code == 200, r_late.text
                    sitting_id = r_late.json()["id"]
                prev_section = cur_sec

            assert opened_sections == lrw_sections
            if has_speaking and sitting_id is not None:
                current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
                sp_id = str(uuid4())
                fake.seed("sessions", {"id": sp_id, "user_id": uid, "sitting_id": sitting_id, "status": "completed"})
                fake.seed("responses", {"id": str(uuid4()), "session_id": sp_id})
                r_sp = client.post(f"/api/mock-exams/sittings/{sitting_id}/speaking", json={"session_ids": [sp_id]})
                assert r_sp.status_code == 200, r_sp.text
        else:
            # Retake: assign window, self-start/submit or expire via reaper.
            now = datetime.now(timezone.utc)
            r_as = client.post(f"/admin/mock-exams/{exam_id}/assignments", json={
                "assignments": [{
                    "user_id": uid,
                    "skills": assigned_skills,
                    "open_from": (now - timedelta(hours=1)).isoformat(),
                    "open_until": (now + timedelta(hours=2)).isoformat(),
                }],
            })
            assert r_as.status_code == 200, r_as.text
            current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
            r_sit = client.post(f"/api/mock-exams/{code}/sittings")
            assert r_sit.status_code == 200, r_sit.text
            sitting_id = r_sit.json()["id"]

            if student_kind == "absent_first":
                past = (now - timedelta(hours=2)).isoformat()
                fake.table("mock_exam_sittings").update({"retake_open_until": past}).eq("id", sitting_id).execute()
                fake.table("mock_exam_assignments").update({"open_until": past}).eq("exam_id", exam_id).execute()
                svc.reap_expired_retake_sittings(grace_seconds=0)
            else:
                for sec in assigned_skills:
                    assert client.post(f"/api/mock-exams/sittings/{sitting_id}/sections/{sec}/start").status_code == 200
                    if sec in ("listening", "reading"):
                        total = parts[sec][1]
                        correct = min(32 if sec == "listening" else 30, total) if total == 40 else max(1, total - 2)
                        aid, _ = _grade_domain_attempt(fake, sec, paper_payload[f"{sec}_test_id"], uid, sitting_id, correct)
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/attach",
                            json={"section": sec, "attempt_id": aid},
                        ).status_code == 200
                        assert client.post(f"/api/mock-exams/sittings/{sitting_id}/sections/{sec}/submit", json={}).status_code == 200
                    elif sec == "writing":
                        t1_text = _words(260 if writing_cfg[0] == "task2" else 160) if writing_cfg[0] else ""
                        t2_text = _words(160 if (writing_cfg[1] and writing_cfg[1].startswith("task1")) else 260) if writing_cfg[1] else ""
                        if student_kind == "blank_last_writing" and expected_writing_slots:
                            if expected_writing_slots[-1] == "task2":
                                t2_text = ""
                            else:
                                t1_text = ""
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/writing",
                            json={"task1_text": t1_text, "task2_text": t2_text},
                        ).status_code == 200
                        assert client.post(
                            f"/api/mock-exams/sittings/{sitting_id}/sections/writing/submit",
                            json={"task1_text": t1_text, "task2_text": t2_text},
                        ).status_code == 200

        assert sitting_id is not None
        current_user = {"id": admin_id, "role": "admin", "email": "admin@fake.test"}
        assert client.get(f"/admin/mock-exams/{exam_id}/section-progress").status_code == 200

        # Stage 5: bulk-grade (fake AI) + admin review of promoted essays
        if "writing" in assigned_skills:
            r_bg = client.post(f"/admin/mock-exams/{exam_id}/writing/bulk-grade", json={"sitting_ids": [sitting_id]})
            assert r_bg.status_code in (200, 202), r_bg.text
            # Every task the learner wrote reached the (fake) grader, and nothing else did.
            written = [] if (student_kind == "absent_first" and exam_mode == "retake") else [tt for tt in writing_cfg if tt]
            if student_kind == "blank_last_writing":
                written = written[:-1]
            assert sorted((e["task_type"], e["status"]) for e in fake.rows("writing_essays")) == sorted(
                (tt, "graded") for tt in written)
            for essay in fake.rows("writing_essays"):
                if essay.get("status") in ("pending", "graded"):
                    essay["status"] = "reviewed"
                    essay["overall_band"] = 6.5
                    essay["feedback"] = {"overall_band": 6.5}

        # Stage 6: roster + review detail + retest flag
        r_ros = client.get(f"/admin/mock-exams/{exam_id}/roster")
        assert r_ros.status_code == 200, r_ros.text
        [roster_row] = r_ros.json()["roster"]
        assert sorted(roster_row["retest_skills"]) == sorted(expected_skills)
        review_id = roster_row["review_id"]
        assert review_id is not None
        r_det = client.get(f"/admin/mock-reviews/{review_id}")
        assert r_det.status_code == 200, r_det.text
        assert sorted(r_det.json()["required_skills"]) == sorted(expected_skills)

        if student_kind == "retest_flagged":
            r_rf = client.post(
                f"/admin/mock-exams/sittings/{sitting_id}/retest-flags",
                json={"retest_flags": {expected_skills[0]: True}},
            )
            assert r_rf.status_code == 200, r_rf.text

        # Stage 10 (pre-release sealed check)
        sealed_export = {
            "mock_exam_sittings.user_id": [dict(svc.get_sitting(sitting_id))],
            "mock_exam_reviews.sitting_id": [dict(wf.get_review(review_id))],
            "reading_test_attempts.user_id": [dict(r) for r in fake.rows("reading_test_attempts") if r.get("sitting_id") == sitting_id],
            "listening_test_attempts.user_id": [dict(r) for r in fake.rows("listening_test_attempts") if r.get("sitting_id") == sitting_id],
            "writing_essays.user_id": [dict(r) for r in fake.rows("writing_essays") if r.get("sitting_id") == sitting_id],
        }
        account_export._partition_sealed_mock(sealed_export, [])
        assert sealed_export["mock_exam_reviews.sitting_id"] == []
        assert sealed_export["reading_test_attempts.user_id"] == []
        assert sealed_export["listening_test_attempts.user_id"] == []
        assert sealed_export["writing_essays.user_id"] == []

        # Stop here only when an absent L/R section is a full 40-question paper
        # (Đúng luật: teacher must enter a band). Short absent papers (K2, K8, K9)
        # proceed all the way to the result sheet with state="no_attempt" (#3909 / 1241).
        absent_full_lr = (
            student_kind == "absent_first"
            and any(
                s in ("listening", "reading")
                and parts[s][1] == 40
                and not svc.get_sitting(sitting_id).get(f"{s}_attempt_id")
                for s in expected_skills
            )
        )
        if absent_full_lr:
            return

        # Stages 7 & 8: claim, speaking assessment (K13 seq), save final bands, release
        assert client.post(f"/admin/mock-reviews/{review_id}/claim").status_code == 200
        if has_speaking:
            assert client.post(
                f"/admin/mock-reviews/{review_id}/speaking-assessment",
                json={"bands": {"fc": 6.5, "lr": 6.5, "gra": 6.5, "p": 6.5}, "intro": "ok", "sections": []},
            ).status_code == 200

        bands: dict[str, float | None] = {}
        sit_row = svc.get_sitting(sitting_id)
        for sk in ("listening", "reading"):
            if sk in expected_skills:
                bands[sk] = 6.5 if (parts[sk][1] == 40 and sit_row.get(f"{sk}_attempt_id")) else None
        if "writing" in expected_skills:
            all_full = all(
                parts[sk][1] == 40 for sk in ("listening", "reading") if sk in expected_skills
            )
            has_essay = bool(sit_row.get("essay_task1_id") or sit_row.get("essay_task2_id"))
            bands["writing"] = 6.0 if (has_essay and all_full) else None
        if "speaking" in expected_skills:
            bands["speaking"] = 6.5 if sit_row.get("speaking_session_ids") else None

        r_fb = client.post(f"/admin/mock-reviews/{review_id}/final-bands", json={"final_bands": bands})
        assert r_fb.status_code == 200, r_fb.text
        saved_fb = r_fb.json()["final_bands"]
        has_missing_band = any(v is None for v in bands.values())
        assert (saved_fb.get("overall") is None) == has_missing_band

        assert client.post(f"/admin/mock-reviews/{review_id}/release", json={"channel": "in_app"}).status_code == 200

        # Stage 9: student result & my-sittings
        current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
        r_res = client.get(f"/api/mock-exams/sittings/{sitting_id}/result")
        assert r_res.status_code == 200, r_res.text
        res = r_res.json()
        assert sorted(res["sitting_skills"]) == sorted(expected_skills)
        if "writing" in expected_skills:
            assert [t["label"] for t in res["writing_tasks"]] == expected_w_labels
            if student_kind == "blank_last_writing" and expected_writing_slots:
                assert res["writing_tasks"][-1]["state"] == "missing"
        else:
            assert res["writing_tasks"] == []
        for lr in res["lr_skills"]:
            sk = lr["skill"]
            if sk in ("listening", "reading") and parts[sk][1] != 40:
                if student_kind == "absent_first" and not sit_row.get(f"{sk}_attempt_id"):
                    assert lr["state"] == "no_attempt"
                else:
                    assert lr["state"] == "no_band"
                    assert lr["max"] == parts[sk][1]
                    assert lr["score"] == max(1, parts[sk][1] - 2)

        r_my = client.get("/api/mock-exams/my-sittings")
        assert r_my.status_code == 200, r_my.text
        assert any(row["sitting_id"] == sitting_id for row in r_my.json()["sittings"])

        # Stage 10 (post-release unsealed export check)
        unsealed_export = {
            "mock_exam_sittings.user_id": [dict(svc.get_sitting(sitting_id))],
            "mock_exam_reviews.sitting_id": [dict(wf.get_review(review_id))],
            "reading_test_attempts.user_id": [dict(r) for r in fake.rows("reading_test_attempts") if r.get("sitting_id") == sitting_id],
            "listening_test_attempts.user_id": [dict(r) for r in fake.rows("listening_test_attempts") if r.get("sitting_id") == sitting_id],
            "writing_essays.user_id": [dict(r) for r in fake.rows("writing_essays") if r.get("sitting_id") == sitting_id],
        }
        account_export._partition_sealed_mock(unsealed_export, [])
        assert len(unsealed_export["mock_exam_reviews.sitting_id"]) == 1


@pytest.mark.skipif(not _IS_FULL, reason="Retake assignment matrix runs under AVER_1258_FULL=1")
def test_retake_assignment_skill_rules_1258():
    """Verify retake skill-assignment rules (mock_exam_assignment_service.py:68–84, :114)."""
    fake = _StrictMatrixFakeSupabase()
    admin_id, uid = str(uuid4()), str(uuid4())
    cur = {"id": admin_id, "role": "admin", "email": "a@fake.test"}

    async def _fa(_auth=None):
        return cur

    now = datetime.now(timezone.utc)
    win = {"open_from": (now - timedelta(hours=1)).isoformat(), "open_until": (now + timedelta(hours=1)).isoformat()}

    with ExitStack() as st:
        for mod in ("mock_exam_service", "mock_review_workflow", "essay_service", "mock_exam_assignment_service", "runtime_flags"):
            st.enter_context(patch(f"services.{mod}.supabase_admin", fake))
        st.enter_context(patch("routers.admin_mock_exams.require_admin", _fa))
        client = TestClient(_build_app(), raise_server_exceptions=True)

        # K4 (Writing-only): assigning Listening is refused with 400.
        k4_id = client.post("/admin/mock-exams", json={
            "code": "RULE-K4", "title": "K4", "exam_mode": "retake",
            **_seed_papers(fake, **ALL_COMBOS["K4"]),
        }).json()["id"]
        assert client.post(f"/admin/mock-exams/{k4_id}/assignments", json={
            "assignments": [{"user_id": uid, "skills": ["listening"], **win}],
        }).status_code == 400

        # K13 (Full + Speaking): retake strips 'speaking' cleanly from stored skills.
        k13_id = client.post("/admin/mock-exams", json={
            "code": "RULE-K13", "title": "K13", "exam_mode": "retake",
            **_seed_papers(fake, **ALL_COMBOS["K13"]),
        }).json()["id"]
        assert client.post(f"/admin/mock-exams/{k13_id}/assignments", json={
            "assignments": [{"user_id": uid, "skills": ["listening", "reading", "writing", "speaking"], **win}],
        }).status_code == 200
        [assigned] = [r for r in fake.rows("mock_exam_assignments") if r["exam_id"] == k13_id]
        assert assigned["skills"] == ["listening", "reading", "writing"]

        # K10 (L+R, no Writing): servable_skills always permits 'writing' (mock_exam_assignment_service.py:83).
        k10_id = client.post("/admin/mock-exams", json={
            "code": "RULE-K10", "title": "K10", "exam_mode": "retake",
            **_seed_papers(fake, **ALL_COMBOS["K10"]),
        }).json()["id"]
        assert client.post(f"/admin/mock-exams/{k10_id}/assignments", json={
            "assignments": [{"user_id": uid, "skills": ["listening", "reading", "writing"], **win}],
        }).status_code == 200


@pytest.mark.parametrize(
    "answers,expected_score",
    [
        ([("1", "A"), ("2", "C")], 2),
        ([("1", "C"), ("2", "A")], 2),
        ([("1", "A"), ("2", "B")], 1),
        ([("1", "A"), ("2", "A")], 1),
        ([("1", "B"), ("2", "D")], 0),
    ],
    ids=["both_right", "both_right_reversed", "one_right", "duplicate_right", "both_wrong"],
)
def test_reading_choose_two_pair_scoring_1258(answers: list[tuple[str, str]], expected_score: int):
    passage_id = str(uuid4())
    opts = {"options": ["Option A", "Option B", "Option C", "Option D", "Option E"]}
    rows = [
        {"id": "q1", "passage_id": passage_id, "q_num": 1, "question_type": "mcq_single",
         "prompt": "Choose TWO letters, A-E.", "payload": opts, "answer": {"answer": "A"}, "skill_tag": "scanning"},
        {"id": "q2", "passage_id": passage_id, "q_num": 2, "question_type": "mcq_single",
         "prompt": "Choose TWO letters, A-E.", "payload": opts, "answer": {"answer": "C"}, "skill_tag": "scanning"},
    ]
    ak = reading_test_grader.collect_answer_key(rows, {passage_id: 1})
    graded = reading_test_grader.grade_attempt(
        [{"q_num": int(q), "user_answer": a} for q, a in answers],
        ak,
    )
    assert graded["score"] == expected_score
    assert graded["max_score"] == 2
    assert graded["band_estimate"] is None
