"""Mục 1258 · D-1644 — COMBO-EXAM-SERVER-MATRIX-1 (Đợt 1: K1–K8 + K10 sequential, Choose TWO).

Runs real FastAPI routes (TestClient) over an in-memory FakeSupabase with strict
RPC enforcement: ONLY the 3 Postgres functions permitted by 1258.md
(`fn_create_mock_exam_with_paper_policy`, `fn_set_exam_mode`, `fn_void_sitting`)
are stubbed at row-return level; any other RPC raises AssertionError.
All papers, prompts, students, and essays are invented; 0 real AI / DB / network.

Default (CI) runs K1, K4, K6, K8, K10 × (full, absent_first) + Choose TWO (<60s).
Full Đợt 1 manual run: `AVER_1258_FULL=1 pytest -q tests/test_combo_exam_server_matrix_1258.py`.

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
| Ba chỗ đòi đúng 40 câu ở phần lời giải (`mock_correction_service.py:480, :973`, `exam_content_service.py:270`) | Chưa có luật |
| Xuất dữ liệu tài khoản giấu kết quả khi lượt thi đang `sealed`, trả đủ sau khi công bố | `account_export._partition_sealed_mock` (`:554`) |
| `roster` trả `writing_labels` và `writing_pending` | Chưa có trên `3d5e2e235` — chờ mục 1241, 1248 |
| Cặp Reading "Choose TWO" (2 câu `mcq_single` liền số, cùng prompt & options) chấm tối đa 2 điểm, không cộng trùng | `reading_test_grader.collect_answer_key` (`:199–230`), `grade_attempt` (`:288–389`) |
═══════════════════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import os
from contextlib import ExitStack
from datetime import datetime, timezone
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


def _seed_papers(fake: _StrictMatrixFakeSupabase, *, listening=None, reading=None, writing=(None, None)) -> dict:
    payload: dict = {
        "listening_test_id": None,
        "reading_test_id": None,
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": None,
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


ALL_DOT1_COMBOS = {
    "K1":  dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2")),
    "K2":  dict(listening=("mini", 10), reading=("full", 40), writing=("task1_academic", "task2")),
    "K3":  dict(listening=("full", 40), reading=("mini", 13), writing=("task1_academic", "task2")),
    "K4":  dict(writing=("task2", None)),
    "K5":  dict(writing=(None, "task2")),
    "K6":  dict(writing=("task1_academic", "task1_general")),
    "K7":  dict(writing=("task2", "task1_academic")),
    "K8":  dict(listening=("mini", 10), reading=("mini", 13), writing=(None, "task2")),
    "K10": dict(listening=("full", 40), reading=("full", 40), writing=(None, None)),
}
CI_COMBOS = ("K1", "K4", "K6", "K8", "K10")
CI_STUDENTS = ("full", "absent_first")
FULL_STUDENTS = ("full", "absent_first", "blank_last_writing", "retest_flagged")

_IS_FULL = os.environ.get("AVER_1258_FULL") == "1"
_SELECTED_COMBOS = list(ALL_DOT1_COMBOS.keys()) if _IS_FULL else list(CI_COMBOS)
_SELECTED_STUDENTS = FULL_STUDENTS if _IS_FULL else CI_STUDENTS
_MATRIX_PARAMS = [
    pytest.param(cid, skey, id=f"{cid}-sequential-{skey}")
    for cid in _SELECTED_COMBOS
    for skey in _SELECTED_STUDENTS
]


@pytest.mark.parametrize("combo_id,student_kind", _MATRIX_PARAMS)
def test_sequential_combo_matrix_1258(combo_id: str, student_kind: str):
    """End-to-end 10-stage API matrix for Đợt 1 sequential combos.

    Known gaps on base SHA 3d5e2e235 are recorded in docs/goi-combo-may-chu-bang.md
    (no xfail / no red assertions committed):
    - `absent_first` on multi-section exams (K1/K2/K3/K8/K10): missing first skill
      triggers HTTP 400 in `save_final_bands` (`mock_review_workflow.py:175–186`).
      Stages 1–6 and sealed export (Stage 10) are asserted here without locking in
      the bug.
    """
    parts = ALL_DOT1_COMBOS[combo_id]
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

    expected_sections = [
        s for s in ("listening", "reading", "writing")
        if parts.get(s) and parts.get(s) != (None, None)
    ]
    writing_cfg = parts.get("writing") or (None, None)
    expected_writing_slots = [f"task{i}" for i, tt in enumerate(writing_cfg, 1) if tt]
    expected_labels = svc._writing_labels({
        f"task{i}": ("task1" if tt.startswith("task1") else "task2")
        for i, tt in enumerate(writing_cfg, 1) if tt
    })
    expected_w_labels = [expected_labels[slot] for slot in expected_writing_slots]

    with ExitStack() as stack:
        stack.enter_context(patch("services.mock_exam_service.supabase_admin", fake))
        stack.enter_context(patch("services.mock_review_workflow.supabase_admin", fake))
        stack.enter_context(patch("services.essay_service.supabase_admin", fake))
        stack.enter_context(patch("services.mock_exam_assignment_service.supabase_admin", fake))
        stack.enter_context(patch("services.runtime_flags.supabase_admin", fake))
        stack.enter_context(patch("services.writing_assignment_status_sync.supabase_admin", fake))
        stack.enter_context(patch("routers.admin_mock_exams.require_admin", _fake_admin))
        stack.enter_context(patch("routers.admin_mock_reviews.require_admin", _fake_admin))
        stack.enter_context(patch("routers.mock_exams.get_supabase_user", _fake_user))
        stack.enter_context(patch("services.mock_exam_service.claim_mock_writing_grading", _fake_claim_grading))
        stack.enter_context(patch("services.essay_service._bg_grade_essay", _fake_bg_grade))
        stack.enter_context(patch("services.mock_exam_service.wait_for_collection_flush", lambda *_a, **_kw: []))
        stack.enter_context(patch("routers.mock_exams.review_wf.supabase_admin", fake))
        client = TestClient(
            _build_app(),
            raise_server_exceptions=True,
        )

        # Stage 1: Create (draft), publish, open
        paper_payload = _seed_papers(fake, **parts)
        code = f"MOCK-{combo_id}-{student_kind[:3].upper()}"
        r_create = client.post("/admin/mock-exams", json={
            "code": code, "title": f"Test {combo_id}", "exam_mode": "sequential",
            **paper_payload,
        })
        assert r_create.status_code == 200, r_create.text
        exam = r_create.json()
        exam_id = exam["id"]
        assert exam["status"] == "draft"
        assert client.patch(f"/admin/mock-exams/{exam_id}", json={"status": "published"}).status_code == 200
        assert client.post(f"/admin/mock-exams/{exam_id}/open", json={"is_open": True}).status_code == 200

        # Stage 2: Pre-enter (unless absent_first)
        fake.seed("users", {"id": uid, "display_name": f"{combo_id}-{student_kind}", "email": f"{student_kind}@fake.test"})
        fake.seed("students", {"id": str(uuid4()), "user_id": uid})
        sitting_id: str | None = None
        if student_kind != "absent_first":
            current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
            r_sit = client.post(f"/api/mock-exams/{code}/sittings")
            assert r_sit.status_code == 200, r_sit.text
            sitting_id = r_sit.json()["id"]

        # Stages 3 & 4: Advance, submit, collect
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
            r_col = client.post(f"/admin/mock-exams/{exam_id}/collect", params={"from_section": cur_sec})
            assert r_col.status_code == 202, r_col.text

            if student_kind == "absent_first" and len(opened_sections) == 1:
                current_user = {"id": uid, "role": "student", "email": f"{student_kind}@fake.test"}
                r_late = client.post(f"/api/mock-exams/{code}/sittings")
                if len(expected_sections) == 1:
                    # Single-section exam already finished → expected 403 per mock_exam_service.py:1354.
                    assert r_late.status_code == 403
                    assert opened_sections == expected_sections
                    return
                assert r_late.status_code == 200, r_late.text
                sitting_id = r_late.json()["id"]
            prev_section = cur_sec

        assert opened_sections == expected_sections
        assert sitting_id is not None

        current_user = {"id": admin_id, "role": "admin", "email": "admin@fake.test"}
        assert client.get(f"/admin/mock-exams/{exam_id}/section-progress").status_code == 200

        # Stage 5: bulk-grade (fake AI) + admin review of promoted essays
        if "writing" in expected_sections:
            r_bg = client.post(f"/admin/mock-exams/{exam_id}/writing/bulk-grade", json={"sitting_ids": [sitting_id]})
            assert r_bg.status_code in (200, 202), r_bg.text
            for essay in fake.rows("writing_essays"):
                if essay.get("status") in ("pending", "graded"):
                    essay["status"] = "reviewed"
                    essay["overall_band"] = 6.5
                    essay["feedback"] = {"overall_band": 6.5}

        # Stage 6: roster + review detail + retest flag
        r_ros = client.get(f"/admin/mock-exams/{exam_id}/roster")
        assert r_ros.status_code == 200, r_ros.text
        [roster_row] = r_ros.json()["roster"]
        assert [s for s in ("listening", "reading", "writing") if s in roster_row["retest_skills"]] == expected_sections
        review_id = roster_row["review_id"]
        assert review_id is not None
        r_det = client.get(f"/admin/mock-reviews/{review_id}")
        assert r_det.status_code == 200, r_det.text
        assert r_det.json()["required_skills"] == expected_sections

        if student_kind == "retest_flagged":
            r_rf = client.post(
                f"/admin/mock-exams/sittings/{sitting_id}/retest-flags",
                json={"retest_flags": {expected_sections[0]: True}},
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

        # Stop here for absent_first on multi-section exams (documented as Lỗi in docs/goi-combo-may-chu-bang.md).
        if student_kind == "absent_first":
            return

        # Stages 7 & 8: claim, save final bands, release
        assert client.post(f"/admin/mock-reviews/{review_id}/claim").status_code == 200
        bands: dict[str, float | None] = {}
        sit_row = svc.get_sitting(sitting_id)
        for sk in ("listening", "reading"):
            if sk in expected_sections:
                bands[sk] = 6.5 if parts[sk][1] == 40 else None
        if "writing" in expected_sections:
            all_full = all(
                parts[sk][1] == 40 for sk in ("listening", "reading") if sk in expected_sections
            )
            has_essay = bool(sit_row.get("essay_task1_id") or sit_row.get("essay_task2_id"))
            bands["writing"] = 6.0 if (has_essay and all_full) else None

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
        assert res["sitting_skills"] == expected_sections
        assert [t["label"] for t in res["writing_tasks"]] == expected_w_labels
        if student_kind == "blank_last_writing" and expected_writing_slots:
            assert res["writing_tasks"][-1]["state"] == "missing"
        for lr in res["lr_skills"]:
            sk = lr["skill"]
            if sk in ("listening", "reading") and parts[sk][1] != 40:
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
