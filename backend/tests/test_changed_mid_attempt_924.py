"""Mục 924 (D-1197) — Đợt 1A: Ba chỗ đo trước tiên.

1. Writing giao (live trên StrictFakeDB của 909, không giả RPC):
   - Sửa đề qua admin (`PATCH /admin/writing/prompts/{id}`) và giảng viên
     (`PATCH /instructor/prompts/{id}`) giữa lượt đang mở.
   - Chạy lần lượt lưu (`PATCH /draft`), nộp (`POST /submit`), mở lại
     (`GET /my-assignments/{id}`), xem kết quả (`GET /submission`).
   - Ghi thêm cột màn viết đang hiện đề nào sau tải lại.
2. Writing tự luyện (CHỈ chạy trên Postgres thật tạm qua `TEST_PG_URL`,
   không quay về bộ giả, không giả RPC):
   - Áp migration 515 thật + mở rộng `PgSupabase` (`insert`, `upsert`,
     `delete`, `gte`, `or_`).
   - Nhánh chuẩn (`writing_self_practice.py:1279`) và nhánh gắn cờ (`:890`).
3. Xoá hẳn đề Listening (CHỈ chạy trên Postgres thật tạm qua `TEST_PG_URL`,
   không quay về bộ giả, không giả RPC):
   - `DELETE /admin/listening/tests/{id}/hard` (`listening/admin_import.py:488`)
     với người đang tự luyện.

TESTPOLICY-0057: không đọc tệp mã nguồn để assert bằng regex.
Dữ liệu và đề hoàn toàn bịa; không gọi AI, không ghi âm thật, không dùng sleep.
"""

from __future__ import annotations

import asyncio
import copy
import csv
import io
import json
import os
import sys
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import urlparse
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

from routers import admin_writing_prompts, instructor, writing_student
from routers.listening import _common as listening_common
from routers.listening import admin_import as listening_admin_import
from routers.listening import attempts as listening_attempts
from services import activation_gate, credits, essay_service, writing_self_practice
from services.spam_detector import detect_flags as _real_detect_flags
from tests._fake_db_909 import (
    StrictFakeDB,
    UnsupportedFakeDBError,
    _StrictQuery,
    block_network,
    load_migration_schema,
)
from tests._full_schema_924 import drop_template, full_db

FIXED_NOW = datetime(2026, 12, 25, 9, 0, 0, tzinfo=timezone.utc)
FIXED_NOW_ISO = "2026-12-25T09:00:00+00:00"
LEASE_EXPIRES_ISO = "2026-12-25T10:00:00+00:00"

# Fictional IDs & content
USER_ID = "11111111-1111-4111-8111-111111111101"
STUDENT_ID = "22222222-2222-4222-8222-222222222201"
ADMIN_ID = "33333333-3333-4333-8333-333333333301"
INSTRUCTOR_ID = "44444444-4444-4444-8444-444444444401"
COHORT_ID = "55555555-5555-4555-8555-555555555501"
PROMPT_ID = "66666666-6666-4666-8666-666666666601"
ASSIGNMENT_ID = "77777777-7777-4777-8777-777777777701"
REQUEST_ID = "88888888-8888-4888-8888-888888888801"

PROMPT_V1 = "Fictional Prompt V1: Describe the advantages of walking in a quiet park."
PROMPT_V2 = "Fictional Prompt V2: Compare two fictional cities built underground."
ESSAY_TEXT = (
    "Walking in a quiet park helps people relax after a long day. "
    "Trees provide fresh air and shade, and gentle paths encourage gentle exercise "
    "for learners of every age without costing any money. "
) * 6

OLD_DRAFT = "Nhap cu truoc khi luu."
FLAGGED_ESSAY_TEXT = "asdf " * 40

ALLOWED_LABELS = frozenset({
    "Giữ",
    "Mất công",
    "Chấm sai đề",
    "Kẹt",
    "Nói sai",
    "Cố ý",
    "Chưa đo",
})

TSV_COLUMNS = [
    "phong",
    "su_kien",
    "lenh_goi",
    "ma_http",
    "ma_loi",
    "cau_tra_ve",
    "bang_con_du_lieu",
    "route_lay_lai",
    "cham_theo_de",
    "giao_vien_thay",
    "man_viet_hien_de",
    "spec_quyet_dinh",
    "tep_dong",
    "ket_luan",
]

@pytest.fixture(scope="module", autouse=True)
def _drop_pg_template():
    yield
    drop_template()


TEST_PG_URL = os.environ.get("TEST_PG_URL", "")
MIG_068 = BACKEND_DIR / "migrations" / "068_listening_test_attempts.sql"
MIG_224 = BACKEND_DIR / "migrations" / "224_active_player_resume_ttl.sql"
MIG_306 = BACKEND_DIR / "migrations" / "306_mock_paper_policy_and_admission.sql"
MIG_308 = BACKEND_DIR / "migrations" / "308_activate_mock_paper_admission.sql"
MIG_384 = BACKEND_DIR / "migrations" / "384_credit_ledger_enrollment_rpcs.sql"
MIG_515 = BACKEND_DIR / "migrations" / "515_writing_self_practice.sql"


def _row(
    *,
    phong: str,
    su_kien: str,
    lenh_goi: str,
    ma_http: str,
    ma_loi: str,
    cau_tra_ve: str,
    bang_con_du_lieu: str,
    route_lay_lai: str,
    cham_theo_de: str,
    giao_vien_thay: str,
    man_viet_hien_de: str,
    spec_quyet_dinh: str,
    tep_dong: str,
    ket_luan: str,
) -> dict[str, str]:
    assert ket_luan in ALLOWED_LABELS, f"Invalid label: {ket_luan!r}"
    if ket_luan != "Giữ":
        assert ":" in tep_dong, f"Non-Giữ row missing file:line: {tep_dong!r}"
    return {
        "phong": phong,
        "su_kien": su_kien,
        "lenh_goi": lenh_goi,
        "ma_http": ma_http,
        "ma_loi": ma_loi,
        "cau_tra_ve": cau_tra_ve,
        "bang_con_du_lieu": bang_con_du_lieu,
        "route_lay_lai": route_lay_lai,
        "cham_theo_de": cham_theo_de,
        "giao_vien_thay": giao_vien_thay,
        "man_viet_hien_de": man_viet_hien_de,
        "spec_quyet_dinh": spec_quyet_dinh,
        "tep_dong": tep_dong,
        "ket_luan": ket_luan,
    }


def _extract_error(resp) -> tuple[str, str]:
    try:
        body = resp.json()
    except Exception:
        return "", (resp.text or "")[:120]
    if isinstance(body, dict):
        detail = body.get("detail")
        if isinstance(detail, dict):
            code = str(detail.get("error_code") or detail.get("code") or detail.get("reason") or "")
            msg = str(detail.get("message") or detail.get("detail") or "")
            return code, msg[:120]
        if isinstance(detail, str):
            return str(body.get("error_code") or body.get("code") or ""), detail[:120]
        return (
            str(body.get("error_code") or body.get("code") or body.get("reason") or ""),
            str(body.get("message") or "")[:120],
        )
    return "", str(body)[:120]


class _DefaultedStrictQuery(_StrictQuery):
    """Add SQL column defaults (id/updated_at/word_count) on insert/upsert only.

    Zero fake RPCs: any unsupported RPC still raises UnsupportedFakeDBError.
    """

    def execute(self):
        if self._op in ("insert", "upsert") and self._payload is not None:
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            filled = []
            for item in batch:
                row = copy.deepcopy(item)
                if self._table in ("writing_essays", "writing_jobs", "writing_drafts") and not row.get("id"):
                    row["id"] = str(uuid4())
                if self._table == "writing_drafts":
                    row.setdefault("updated_at", FIXED_NOW_ISO)
                    text = str(row.get("draft_text") or "")
                    row["word_count"] = len(text.split())
                if self._table == "writing_essays":
                    row.setdefault("created_at", FIXED_NOW_ISO)
                if self._table == "writing_jobs":
                    row.setdefault("created_at", FIXED_NOW_ISO)
                filled.append(row)
            self._payload = filled if isinstance(self._payload, list) else filled[0]
        return super().execute()


class _DefaultedStrictFakeDB(StrictFakeDB):
    def table(self, name: str) -> _DefaultedStrictQuery:
        return _DefaultedStrictQuery(self, name)

    def from_(self, name: str) -> _DefaultedStrictQuery:
        return _DefaultedStrictQuery(self, name)

    def clone(self) -> "_DefaultedStrictFakeDB":
        return _DefaultedStrictFakeDB(self.tables, schema=self._schema, rpcs=self._rpcs)


def _writing_schema() -> dict[str, set[str]]:
    base = {k: set(v) for k, v in load_migration_schema().items()}
    # Columns known from early pre-ALTER migrations used by writing_student/essay_service
    extras = {
        "writing_prompts": {
            "id", "title", "prompt_text", "task_type", "difficulty",
            "prompt_image_url", "prompt_image_public_id",
            "prompt_image_analysis", "prompt_image_analysis_reviewed",
            "prompt_image_analysis_public_id", "is_active", "exam_only",
            "created_by", "updated_at", "created_at",
        },
        "writing_assignments": {
            "id", "student_id", "prompt_id", "assigned_by", "cohort_id",
            "assignment_group_id", "name", "status", "deadline", "instructions",
            "created_at", "submitted_at", "delivered_at", "essay_id",
            "allow_soft_check", "analysis_level", "grading_tier",
            "is_timed", "time_limit_minutes", "started_at", "auto_submitted",
            "renderer_affinity", "renderer_affinity_claimed_at",
            "renderer_affinity_expires_at",
            "student_submit_request_id", "student_submit_text_sha256",
        },
        "writing_drafts": {
            "id", "assignment_id", "student_id", "draft_text",
            "word_count", "updated_at", "paste_events",
        },
        "writing_essays": {
            "id", "student_id", "submitted_by_admin", "task_type", "prompt_text",
            "prompt_image_url", "prompt_image_analysis", "essay_text",
            "word_count", "analysis_level", "form_of_address", "selected_model",
            "grading_tier", "instructor_ai_tier", "status", "paste_events",
            "suspicious_paste", "review_mode", "created_at", "delivered_at",
            "is_flagged", "flag_reasons", "flagged_at",
        },
        "writing_jobs": {
            "id", "essay_id", "status", "analysis_level", "selected_model",
            "grading_tier", "created_at", "eta_seconds", "attempts",
        },
        "students": {"id", "user_id", "full_name", "student_code", "archived_at"},
        "cohorts": {"id", "name", "is_active", "archived_at"},
        "users": {"id", "role"},
    }
    for tbl, cols in extras.items():
        base.setdefault(tbl, set()).update(cols)
    return base


def _seed_writing_assigned_db() -> _DefaultedStrictFakeDB:
    tables = {
        "students": [{
            "id": STUDENT_ID,
            "user_id": USER_ID,
            "full_name": "Hoc Vien Bia",
            "student_code": "HV-924",
            "archived_at": None,
        }],
        "cohorts": [{
            "id": COHORT_ID,
            "name": "Lop Bia 924",
            "is_active": True,
            "archived_at": None,
        }],
        "users": [{
            "id": INSTRUCTOR_ID,
            "role": "instructor",
        }, {
            "id": USER_ID,
            "role": "student",
        }],
        "writing_prompts": [{
            "id": PROMPT_ID,
            "title": "De bia 924",
            "prompt_text": PROMPT_V1,
            "task_type": "task2",
            "difficulty": "medium",
            "prompt_image_url": None,
            "prompt_image_public_id": None,
            "prompt_image_analysis": None,
            "prompt_image_analysis_reviewed": False,
            "prompt_image_analysis_public_id": None,
            "is_active": True,
            "exam_only": False,
            "created_by": INSTRUCTOR_ID,
            "updated_at": FIXED_NOW_ISO,
            "created_at": FIXED_NOW_ISO,
        }],
        "writing_assignments": [{
            "id": ASSIGNMENT_ID,
            "student_id": STUDENT_ID,
            "prompt_id": PROMPT_ID,
            "assigned_by": INSTRUCTOR_ID,
            "cohort_id": COHORT_ID,
            "assignment_group_id": None,
            "name": "Bai giao bia 924",
            "status": "in_progress",
            # The edit guard reads the real clock: a past deadline is no longer "in use".
            "deadline": (datetime.now(timezone.utc) + timedelta(days=5)).isoformat(),
            "instructions": "Viet theo de.",
            "created_at": FIXED_NOW_ISO,
            "submitted_at": None,
            "delivered_at": None,
            "essay_id": None,
            "allow_soft_check": False,
            "analysis_level": 3,
            "grading_tier": "instructor",
            "is_timed": False,
            "time_limit_minutes": None,
            "started_at": FIXED_NOW_ISO,
            "auto_submitted": False,
            "renderer_affinity": "legacy",
            "renderer_affinity_claimed_at": FIXED_NOW_ISO,
            "renderer_affinity_expires_at": LEASE_EXPIRES_ISO,
            "student_submit_request_id": None,
            "student_submit_text_sha256": None,
        }],
        "writing_drafts": [{
            "id": str(UUID("99999999-9999-4999-8999-999999999901")),
            "assignment_id": ASSIGNMENT_ID,
            "student_id": STUDENT_ID,
            "draft_text": OLD_DRAFT,
            "word_count": len(OLD_DRAFT.split()),
            "updated_at": FIXED_NOW_ISO,
            "paste_events": [],
        }],
        "writing_essays": [],
        "writing_jobs": [],
    }
    return _DefaultedStrictFakeDB(tables, schema=_writing_schema())


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        if tz is None:
            return FIXED_NOW.replace(tzinfo=None)
        return FIXED_NOW.astimezone(tz)


def _build_writing_assigned_app(db: _DefaultedStrictFakeDB):
    app = FastAPI()
    app.include_router(writing_student.router)
    app.include_router(admin_writing_prompts.router)
    app.include_router(instructor.router)

    student = {
        "id": STUDENT_ID,
        "user_id": USER_ID,
        "full_name": "Hoc Vien Bia",
        "student_code": "HV-924",
    }
    app.dependency_overrides[writing_student.get_current_student] = lambda: student
    app.dependency_overrides[writing_student.require_writing_permission] = lambda: student
    return app


def _run_writing_assigned_edit_case(
    edit_kind: str,
    *,
    monkeypatch,
    essay_text: str = ESSAY_TEXT,
    grade_override=None,
    mutate_on_submit=None,
) -> tuple[list[dict[str, str]], dict]:
    """Run Spot 1 end-to-end against real FastAPI routes and StrictFakeDB."""
    db = _seed_writing_assigned_db()
    grader_calls: list[dict] = []

    async def _fake_bg_grade(essay_id: str, job_id: str):
        hit = next((e for e in db.tables.get("writing_essays", []) if e.get("id") == essay_id), None)
        grader_calls.append({
            "essay_id": essay_id,
            "job_id": job_id,
            "prompt_text": hit.get("prompt_text") if hit else None,
        })

    async def _fake_admin(authorization=None):
        return {"id": ADMIN_ID, "role": "admin"}

    async def _fake_me(authorization=None, request=None):
        return {"id": INSTRUCTOR_ID, "role": "instructor"}

    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(admin_writing_prompts, "supabase_admin", db)
    monkeypatch.setattr(instructor, "instructor_db", lambda me: db)
    monkeypatch.setattr(instructor, "supabase_admin", db)
    monkeypatch.setattr(admin_writing_prompts, "require_admin", AsyncMock(side_effect=_fake_admin))
    monkeypatch.setattr(instructor, "_me", AsyncMock(side_effect=_fake_me))
    monkeypatch.setattr(writing_student, "datetime", _FixedDatetime)
    monkeypatch.setattr(writing_student, "has_writing_permission", lambda perms: True)
    monkeypatch.setattr(writing_student, "get_user_access_code_permissions", lambda uid: {"writing": True})
    monkeypatch.setattr(writing_student, "student_has_writing_assignment", lambda sid: True)
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(admin_writing_prompts, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(instructor, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(activation_gate, "ensure_account_active", lambda uid: None)
    monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
    monkeypatch.setattr(essay_service, "_bg_grade_essay", grade_override or _fake_bg_grade)
    monkeypatch.setattr(writing_student, "_refresh_writing_renderer_lease", lambda aid, sid: None)
    if mutate_on_submit is not None:
        orig_create = essay_service.create_essay_row_only

        def _wrapped_create(*args, **kwargs):
            return mutate_on_submit(db, orig_create, *args, **kwargs)

        monkeypatch.setattr(essay_service, "create_essay_row_only", _wrapped_create)

    import services.rate_limit as rl
    monkeypatch.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

    app = _build_writing_assigned_app(db)
    client = TestClient(app, raise_server_exceptions=False)
    su_kien = f"F. Sửa đề giữa lượt ({edit_kind})"
    rows: list[dict[str, str]] = []

    with block_network():
        # 1) Trigger prompt edit via real admin or instructor route
        if edit_kind == "admin_patch":
            guard_resp = client.patch(
                f"/admin/writing/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2},
                headers={"Authorization": "Bearer fake-admin"},
            )
            edit_resp = client.patch(
                f"/admin/writing/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2, "confirm_in_progress": True},
                headers={"Authorization": "Bearer fake-admin"},
            )
            edit_loc = "backend/routers/admin_writing_prompts.py:436"
        else:
            guard_resp = client.patch(
                f"/instructor/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2},
                headers={"Authorization": "Bearer fake-inst"},
            )
            edit_resp = client.patch(
                f"/instructor/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2, "confirm_in_progress": True},
                headers={"Authorization": "Bearer fake-inst"},
            )
            edit_loc = "backend/routers/instructor.py:173"

        edit_code, edit_msg = _extract_error(edit_resp)
        db_prompt_after_edit = db.tables["writing_prompts"][0]["prompt_text"]
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi=f"sua_de ({edit_kind})",
            ma_http=str(edit_resp.status_code),
            ma_loi=edit_code,
            cau_tra_ve=edit_msg,
            bang_con_du_lieu="writing_prompts (đã ghi đè đề cũ), writing_drafts (còn nháp)",
            route_lay_lai="GET /api/writing/my-assignments/{id}",
            cham_theo_de="mới" if db_prompt_after_edit == PROMPT_V2 else "cũ",
            giao_vien_thay="có (nháp còn, đề hiện tại là V2)",
            man_viet_hien_de="chưa tải lại",
            spec_quyet_dinh="Lần đầu trả 409 prompt_in_use; đây là lần đã xác nhận Vẫn lưu (lỗi chấm sai đề đếm 1 lần ở dòng nop)",
            tep_dong=edit_loc,
            ket_luan="Giữ" if edit_resp.status_code == 200 else "Chưa đo",
        ))

        # 2) Save draft
        save_resp = client.patch(
            f"/api/writing/my-assignments/{ASSIGNMENT_ID}/draft",
            json={"draft_text": essay_text},
        )
        save_code, save_msg = _extract_error(save_resp)
        draft_kept = bool(db.tables["writing_drafts"]) and db.tables["writing_drafts"][0]["draft_text"] == essay_text
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi="luu",
            ma_http=str(save_resp.status_code),
            ma_loi=save_code,
            cau_tra_ve=save_msg,
            bang_con_du_lieu="writing_drafts" if draft_kept else "không có",
            route_lay_lai="GET /api/writing/my-assignments/{id}",
            cham_theo_de="chưa nộp",
            giao_vien_thay="chưa nộp",
            man_viet_hien_de="chưa tải lại",
            spec_quyet_dinh="Nháp chỉ giữ essay text, không chụp prompt",
            tep_dong="backend/routers/writing_student.py:2046" if save_resp.status_code == 200 else "backend/routers/writing_student.py:2095",
            ket_luan="Giữ" if save_resp.status_code == 200 and draft_kept else (
                "Nói sai" if save_resp.status_code == 200 else "Mất công"),
        ))

        # 2b) Reopen BEFORE submit (shows whether student sees new prompt pre-submit)
        pre_reopen_resp = client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")
        pre_re_code, pre_re_msg = _extract_error(pre_reopen_resp)
        pre_reopen_prompt = None
        if pre_reopen_resp.status_code == 200:
            pre_reopen_prompt = ((pre_reopen_resp.json().get("assignment") or {}).get("writing_prompts") or {}).get("prompt_text")
        pre_man_viet = "đề mới (sau reload: writing-behavior.tsx:2581,2608)" if pre_reopen_prompt == PROMPT_V2 else (
            "đề cũ" if pre_reopen_prompt == PROMPT_V1 else "không rõ"
        )
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi="mo_lai_truoc_nop",
            ma_http=str(pre_reopen_resp.status_code),
            ma_loi=pre_re_code,
            cau_tra_ve=pre_re_msg,
            bang_con_du_lieu="writing_drafts" if draft_kept else "không có",
            route_lay_lai="GET /api/writing/my-assignments/{id}",
            cham_theo_de="chưa nộp",
            giao_vien_thay="chưa nộp",
            man_viet_hien_de=pre_man_viet,
            spec_quyet_dinh="FE reload trước khi nộp gán thẳng prompt.prompt_text mới vào DOM (chưa nộp nên không đếm Chấm sai đề)",
            tep_dong="frontend/app/(authed-writing)/writing/dashboard/writing-behavior.tsx:2608",
            ket_luan="Giữ" if pre_reopen_resp.status_code == 200 else "Kẹt",
        ))

        # 3) Submit
        submit_resp = client.post(
            f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit",
            json={"essay_text": essay_text, "request_id": REQUEST_ID},
        )
        sub_code, sub_msg = _extract_error(submit_resp)
        essay_row = db.tables["writing_essays"][0] if db.tables["writing_essays"] else None
        graded_prompt = grader_calls[0]["prompt_text"] if grader_calls else (essay_row.get("prompt_text") if essay_row else None)
        if graded_prompt == PROMPT_V2:
            sub_label = "Chấm sai đề"
            cham_theo = "mới"
        elif graded_prompt == PROMPT_V1:
            sub_label = "Giữ"
            cham_theo = "cũ"
        else:
            sub_label = "Mất công" if not db.tables["writing_drafts"] else "Chưa đo"
            cham_theo = "chưa xác định"
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi="nop",
            ma_http=str(submit_resp.status_code),
            ma_loi=sub_code,
            cau_tra_ve=sub_msg,
            bang_con_du_lieu="writing_essays" if essay_row else ("writing_drafts" if db.tables["writing_drafts"] else "không có"),
            route_lay_lai="GET /api/writing/my-assignments/{id}/submission",
            cham_theo_de=cham_theo,
            giao_vien_thay="có (essay lưu prompt_text mới V2)" if essay_row and essay_row.get("prompt_text") == PROMPT_V2 else "có",
            man_viet_hien_de=pre_man_viet,
            spec_quyet_dinh="submit_my_assignment đọc writing_prompts hiện tại lúc nộp",
            tep_dong="backend/routers/writing_student.py:2262",
            ket_luan=sub_label,
        ))

        # 4) Reopen / reload detail
        reopen_resp = client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")
        re_code, re_msg = _extract_error(reopen_resp)
        reopen_prompt = None
        if reopen_resp.status_code == 200:
            reopen_prompt = ((reopen_resp.json().get("assignment") or {}).get("writing_prompts") or {}).get("prompt_text")
        man_viet_hien = "đề mới (sau reload: writing-behavior.tsx:2581,2608)" if reopen_prompt == PROMPT_V2 else (
            "đề cũ" if reopen_prompt == PROMPT_V1 else "không rõ"
        )
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi="mo_lai",
            ma_http=str(reopen_resp.status_code),
            ma_loi=re_code,
            cau_tra_ve=re_msg,
            bang_con_du_lieu="writing_essays" if essay_row else "writing_drafts",
            route_lay_lai="GET /api/writing/my-assignments/{id}",
            cham_theo_de=cham_theo,
            giao_vien_thay="có",
            man_viet_hien_de=man_viet_hien,
            spec_quyet_dinh="FE reload gán thẳng prompt.prompt_text vào DOM (lỗi chấm sai đề đếm 1 lần ở dòng nop)",
            tep_dong="frontend/app/(authed-writing)/writing/dashboard/writing-behavior.tsx:2608",
            ket_luan="Giữ" if reopen_resp.status_code == 200 else "Kẹt",
        ))

        # 5) Check submission receipt / result
        res_resp = client.get(
            f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submission",
            params={"request_id": REQUEST_ID},
        )
        res_code, res_msg = _extract_error(res_resp)
        rows.append(_row(
            phong="Writing giao",
            su_kien=su_kien,
            lenh_goi="xem_ket_qua",
            ma_http=str(res_resp.status_code),
            ma_loi=res_code,
            cau_tra_ve=res_msg,
            bang_con_du_lieu="writing_essays" if essay_row else "không có",
            route_lay_lai="GET /api/writing/my-assignments/{id}/submission",
            cham_theo_de=cham_theo,
            giao_vien_thay="có",
            man_viet_hien_de=man_viet_hien,
            spec_quyet_dinh="Biên nhận chỉ trả essay_id/status, không kèm đề đã chấm (lỗi chấm sai đề đếm 1 lần ở dòng nop)",
            tep_dong="backend/routers/writing_student.py:2558",
            ket_luan="Giữ" if res_resp.status_code == 200 else "Mất công",
        ))

    evidence = {
        "db": db,
        "grader_calls": grader_calls,
        "guard_resp": guard_resp,
        "edit_resp": edit_resp,
        "save_resp": save_resp,
        "submit_resp": submit_resp,
        "reopen_resp": reopen_resp,
        "res_resp": res_resp,
        "reopen_prompt": reopen_prompt,
        "graded_prompt": graded_prompt,
    }
    return rows, evidence


def _unmeasured_pg_rows() -> list[dict[str, str]]:
    """Placeholder rows for Spot 2 & Spot 3 when local Postgres cannot start (SHMMNI=32).

    Never substitutes a fake DB or hand-written RPC fake.
    """
    reason = "SHMMNI=32: máy đội không khởi chạy được Postgres tạm; đã viết test Postgres thật chờ trạm Soát mã chạy hộ"
    rows = []
    # Spot 2: Writing tự luyện (standard + flagged branches)
    for branch, loc in (
        ("nhánh chuẩn", "backend/services/writing_self_practice.py:1279"),
        ("nhánh gắn cờ", "backend/services/writing_self_practice.py:890"),
    ):
        for cmd, cmd_loc in (
            ("sua_de", "backend/routers/admin_writing_prompts.py:436"),
            ("luu", "backend/routers/writing_student.py:3510"),
            ("nop", loc),
            ("mo_lai", "frontend/app/(authed-writing)/writing/dashboard/writing-self-practice-behavior.ts:282"),
            ("xem_ket_qua", "backend/routers/writing_student.py:3551"),
        ):
            rows.append(_row(
                phong="Writing tự luyện",
                su_kien=f"F. Sửa đề giữa lượt ({branch})",
                lenh_goi=cmd,
                ma_http="chua_do",
                ma_loi="SHMMNI_32",
                cau_tra_ve=reason,
                bang_con_du_lieu="chưa đo trên PG",
                route_lay_lai="GET /api/writing/self-practice/sessions/{id}/submission",
                cham_theo_de="chưa đo trên PG",
                giao_vien_thay="không áp dụng (tự luyện)",
                man_viet_hien_de="đề mới (sau reload gọi POST /sessions rồi gán prompt.prompt_text:282)" if cmd == "mo_lai" else "chưa đo trên PG",
                spec_quyet_dinh="Cần Postgres thật (mig 515), cấm giả RPC",
                tep_dong=cmd_loc,
                ket_luan="Chưa đo",
            ))

    # Spot 3: Listening hard delete during self-practice attempt
    for cmd, cmd_loc in (
        ("xoa_han_de", "backend/routers/listening/admin_import.py:488"),
        ("luu", "backend/routers/listening/attempts.py:1278"),
        ("nop", "backend/routers/listening/attempts.py:1813"),
        ("mo_lai", "backend/routers/listening/attempts.py:2201"),
        ("xem_ket_qua", "backend/routers/listening/attempts.py:2201"),
    ):
        rows.append(_row(
            phong="Listening",
            su_kien="E. Xoá hẳn đề đang tự luyện (DELETE /tests/{id}/hard)",
            lenh_goi=cmd,
            ma_http="chua_do",
            ma_loi="SHMMNI_32",
            cau_tra_ve=reason,
            bang_con_du_lieu="chưa đo trên PG (FK ON DELETE CASCADE ở mig 068)",
            route_lay_lai="không có nếu cascade xoá attempt",
            cham_theo_de="chưa đo trên PG",
            giao_vien_thay="không áp dụng (tự luyện)",
            man_viet_hien_de="không áp dụng",
            spec_quyet_dinh="Cần Postgres thật (mig 068/224/306/308), cấm giả RPC",
            tep_dong=cmd_loc,
            ket_luan="Chưa đo",
        ))
    return rows


# ── Real Postgres fixtures (Spot 2 & Spot 3) ─────────────────────────────────


def _pg_available() -> bool:
    parsed = urlparse(TEST_PG_URL)
    return (
        parsed.scheme in {"postgres", "postgresql"}
        and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        and not parsed.query
    )


# ── Tests: Spot 1 (live on StrictFakeDB) ─────────────────────────────────────


@pytest.mark.parametrize("edit_kind", ["admin_patch", "instructor_patch"])
def test_spot1_writing_assigned_prompt_edit_mid_attempt(monkeypatch, edit_kind):
    rows, ev = _run_writing_assigned_edit_case(edit_kind, monkeypatch=monkeypatch)
    # The first save is refused while a learner is writing; the edit below is the confirmed one.
    assert ev["guard_resp"].status_code == 409
    assert ev["guard_resp"].json()["detail"]["code"] == "prompt_in_use"
    assert ev["edit_resp"].status_code == 200
    assert ev["save_resp"].status_code == 200
    assert ev["submit_resp"].status_code == 200
    assert ev["reopen_resp"].status_code == 200
    assert ev["res_resp"].status_code == 200

    # Record exact truth: submitted essay & reopened editor both carry PROMPT_V2
    assert ev["graded_prompt"] == PROMPT_V2
    assert ev["reopen_prompt"] == PROMPT_V2
    by_cmd = {r["lenh_goi"]: r for r in rows}
    assert by_cmd["nop"]["ket_luan"] == "Chấm sai đề"
    assert by_cmd["mo_lai"]["man_viet_hien_de"].startswith("đề mới")


# ── Tests: Spot 2 (real Postgres via TEST_PG_URL) ────────────────────────────


def _run_self_practice_edit_case(monkeypatch, flagged: bool) -> dict:
    with full_db() as (db, fetchval, execute):
        execute(f"INSERT INTO public.users(id) VALUES ($1)", UUID(USER_ID))
        execute(f"INSERT INTO public.students(id, user_id, student_code, full_name) VALUES ($1, $2, 'STU924', 'Hoc Vien Bia')", UUID(STUDENT_ID), UUID(USER_ID))
        execute(f"INSERT INTO public.writing_prompts(id, prompt_text, title, task_type) VALUES ($1, $2, 'De bia 924', 'task2')", UUID(PROMPT_ID), PROMPT_V1)
        graded: list[str] = []

        async def _fake_grade(essay_id, *_a, **_k):
            graded.append(await asyncio.to_thread(
                fetchval, f"SELECT prompt_text FROM public.writing_essays WHERE id = $1", UUID(str(essay_id))))

        monkeypatch.setattr(writing_self_practice, "supabase_admin", db)
        monkeypatch.setattr(essay_service, "supabase_admin", db)
        monkeypatch.setattr(admin_writing_prompts, "supabase_admin", db)
        monkeypatch.setattr(writing_student, "supabase_admin", db)
        monkeypatch.setattr(writing_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID, "email": "hv924@example.test"}))
        monkeypatch.setattr(writing_student, "ablock_new_work", AsyncMock(return_value=None))
        monkeypatch.setattr(writing_self_practice, "has_writing_permission", lambda perms: True)
        monkeypatch.setattr(writing_self_practice, "get_user_access_code_permissions", lambda uid: {"writing": True})
        monkeypatch.setattr(admin_writing_prompts, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
        monkeypatch.setattr(admin_writing_prompts, "attach_signed_image_urls", lambda rows: None)
        monkeypatch.setattr(writing_self_practice.settings, "WRITING_SELF_PRACTICE_ENABLED", True)
        monkeypatch.setattr(writing_self_practice.settings, "WRITING_PROMPT_BANK_ENABLED", True)
        monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
        monkeypatch.setattr(essay_service, "_bg_grade_essay", _fake_grade)
        if flagged:
            monkeypatch.setattr(writing_self_practice, "detect_flags", lambda _: ["spam"])
        monkeypatch.setattr(activation_gate, "ensure_account_active", lambda uid: None)
        import services.rate_limit as rl
        monkeypatch.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

        app = FastAPI()
        app.include_router(writing_student.router)
        app.include_router(admin_writing_prompts.router)
        client = TestClient(app, raise_server_exceptions=False)
        base = "/api/writing/self-practice/sessions"
        text = FLAGGED_ESSAY_TEXT if flagged else ESSAY_TEXT
        request_id = str(uuid4())

        with block_network():
            start = client.post(base, json={"prompt_id": PROMPT_ID})
            assert start.status_code == 200, start.text
            assert start.json()["prompt"]["prompt_text"] == PROMPT_V1
            sid = start.json()["session_id"]
            edit = client.patch(f"/admin/writing/prompts/{PROMPT_ID}", json={"prompt_text": PROMPT_V2})
            save = client.patch(f"{base}/{sid}/draft", json={"draft_text": text})
            saved = fetchval(f"SELECT draft_text FROM public.writing_self_practice_sessions WHERE id = $1", UUID(sid))
            reopen = client.get(f"{base}/{sid}")
            submit = client.post(f"{base}/{sid}/submit", json={"essay_text": text, "request_id": request_id})
            receipt = client.get(f"{base}/{sid}/submission", params={"request_id": request_id})
        stored = fetchval(f"SELECT prompt_text FROM public.writing_essays LIMIT 1")
        ev = {"edit": edit, "save": save, "saved": saved, "reopen": reopen, "submit": submit,
              "receipt": receipt, "stored": stored, "graded": graded, "text": text}
        return ev


@pytest.mark.parametrize("flagged", [False, True])
def test_spot2_writing_self_practice_prompt_edit_postgres(monkeypatch, flagged):
    ev = _run_self_practice_edit_case(monkeypatch, flagged)
    for name in ("edit", "save", "reopen", "submit", "receipt"):
        assert ev[name].status_code == 200, (name, ev[name].text)
    assert ev["saved"] == ev["text"]
    assert ev["reopen"].json()["prompt"]["prompt_text"] == PROMPT_V2
    assert ev["stored"] == PROMPT_V2
    assert set(ev["graded"]) == (set() if flagged else {PROMPT_V2})


# ── Tests: Spot 3 (real Postgres via TEST_PG_URL) ────────────────────────────


KEY_V1 = [{"q_num": 1, "answer": "alpha"}, {"q_num": 2, "answer": "beta"}]
KEY_V2 = [{"q_num": 1, "answer": "delta"}, {"q_num": 2, "answer": "omega"}]


def _listening_payload(key: list[dict]) -> dict:
    return {
        "template_kind": "form_completion", "variant": "form", "metadata": {},
        "questions": [{"q_num": k["q_num"], "prompt": f"Cau {k['q_num']}"} for k in key], "answers": key,
    }


@contextmanager
def _listening_room(monkeypatch, before_start: str | None = None):
    """Lượt tự luyện Listening mở và lưu hai câu bằng route thật."""
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        test_id, content_id = uuid4(), uuid4()
        execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924@example.test')", UUID(USER_ID))
        execute(
            "INSERT INTO public.listening_tests(id, test_id, title, status, is_public, full_audio_storage_path, "
            "full_audio_duration_seconds) VALUES ($1, 'L-BIA-924', 'Listening Bia 924', 'published', true, 'bia/924.mp3', 60)",
            test_id)
        execute(
            "INSERT INTO public.listening_content(id, test_id, section_num, title, source_type, audio_duration_seconds, "
            "audio_size_bytes, accent_tag, transcript, status) "
            "VALUES ($1, $2, 1, 'S1', 'test_section', 60, 1000, 'uk_rp', 'Loi thoai bia', 'published')", content_id, test_id)
        execute(
            "INSERT INTO public.listening_exercises(content_id, exercise_type, payload, order_num, status) "
            "VALUES ($1, 'mini_test', $2::jsonb, 1, 'published')", content_id, _listening_payload(KEY_V1))
        if before_start:
            execute(before_start)
        import database
        for name, module in list(sys.modules.items()):
            if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
                mp.setattr(module, "supabase_admin", db)
        assert database.supabase_admin is db
        mp.setattr(listening_admin_import, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
        for module in (listening_attempts, listening_common):
            mp.setattr(module, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
        app = FastAPI()
        app.include_router(listening_admin_import.admin_router)
        app.include_router(listening_attempts.user_router)
        client = TestClient(app, raise_server_exceptions=False)
        with block_network():
            start = client.post(f"/api/listening/tests/{test_id}/attempts", json={})
            assert start.status_code == 200, start.text
            attempt_id = start.json().get("attempt_id") or start.json()["id"]
            room = SimpleNamespace(
                db=db, fetchval=fetchval, execute=execute, client=client, test_id=test_id, content_id=content_id,
                attempt_id=attempt_id, one=f"/api/listening/tests/attempts/{attempt_id}",
            )
            for q, text in ((1, "alpha"), (2, "beta")):
                saved = client.patch(f"{room.one}/answers", json={"q_num": q, "user_answer": text})
                assert saved.status_code == 200, saved.text
            stored = json.loads(fetchval("SELECT answers::text FROM public.listening_test_attempts WHERE id = $1", UUID(attempt_id)))
            assert {a["q_num"]: a["user_answer"] for a in stored} == {1: "alpha", 2: "beta"}
            yield room


def _hard_delete(room):
    return room.client.delete(f"/admin/listening/tests/{room.test_id}/hard")


@pytest.mark.parametrize("state", ["dang_lam", "het_han_lam_tiep", "da_nop"])
def test_spot3_listening_hard_delete_keeps_attempt_and_audio(monkeypatch, state):
    """Trigger của migration 306 chặn xoá đề khi còn lượt làm, nên bài của học viên còn nguyên.

    Route chỉ xoá tệp âm thanh sau khi xoá được dòng đề, nên tệp nghe cũng còn.
    """
    with _listening_room(monkeypatch) as room:
        if state == "het_han_lam_tiep":
            room.execute("ALTER TABLE public.listening_test_attempts DISABLE TRIGGER USER")
            room.execute(
                "UPDATE public.listening_test_attempts SET started_at = now() - interval '3 days', "
                "created_at = now() - interval '3 days', resume_expires_at = now() - interval '2 days'")
            room.execute("ALTER TABLE public.listening_test_attempts ENABLE TRIGGER USER")
        if state == "da_nop":
            assert room.client.post(f"{room.one}/submit", json={}).status_code == 200
        deleted = _hard_delete(room)
        assert deleted.status_code >= 400
        assert room.fetchval("SELECT count(*) FROM public.listening_tests") == 1
        assert room.fetchval("SELECT count(*) FROM public.listening_test_attempts") == 1
        assert room.db.storage.removed == []  # đề không bị xoá nên tệp nghe phải còn
        if state == "dang_lam":
            assert room.client.patch(f"{room.one}/answers", json={"q_num": 1, "user_answer": "alpha"}).status_code == 200
            reopened = room.client.get(f"/api/listening/tests/{room.test_id}/attempts/in-progress")
            assert reopened.status_code == 200 and reopened.json()["attempt"]["attempt_id"] == room.attempt_id
            submitted = room.client.post(f"{room.one}/submit", json={})
            assert (submitted.status_code, submitted.json()["score"]) == (200, 2)
            assert room.client.get(room.one).status_code == 200


# ── Four required self-checks (924.md:72) ────────────────────────────────────


def test_self_check_1_delete_saved_on_failed_submit_is_caught(monkeypatch):
    def _delete_draft_then_fail(db, orig_create, *args, **kwargs):
        db.tables["writing_drafts"].clear()
        from fastapi import HTTPException
        raise HTTPException(500, "simulated submit failure after wiping draft")

    rows, _ = _run_writing_assigned_edit_case(
        "admin_patch", monkeypatch=monkeypatch, mutate_on_submit=_delete_draft_then_fail,
    )
    by_cmd = {r["lenh_goi"]: r for r in rows}
    assert by_cmd["nop"]["ket_luan"] == "Mất công"


def test_self_check_2_grade_with_new_prompt_is_caught(monkeypatch):
    rows, ev = _run_writing_assigned_edit_case("admin_patch", monkeypatch=monkeypatch)
    by_cmd = {r["lenh_goi"]: r for r in rows}
    assert ev["graded_prompt"] == PROMPT_V2
    assert by_cmd["nop"]["ket_luan"] == "Chấm sai đề"


def test_self_check_2_reverse_old_prompt_is_kept(monkeypatch):
    """Chiều ngược của tự kiểm 2: nếu máy chủ chấm theo đề cũ (V1) thì nhãn phải là 'Giữ'."""
    def _pin_old_prompt(db, orig_create, *args, **kwargs):
        data = dict(kwargs["data"])
        data["prompt_text"] = PROMPT_V1
        return orig_create(*args, **{**kwargs, "data": data})

    rows, ev = _run_writing_assigned_edit_case(
        "admin_patch", monkeypatch=monkeypatch, mutate_on_submit=_pin_old_prompt,
    )
    by_cmd = {r["lenh_goi"]: r for r in rows}
    assert ev["graded_prompt"] == PROMPT_V1
    assert by_cmd["nop"]["ket_luan"] == "Giữ"


def test_self_check_3_noop_200_is_caught(monkeypatch):
    """Route lưu trả 200 mà không ghi: ô "luu" không được ra "Giữ"."""
    monkeypatch.setattr(_DefaultedStrictQuery, "execute", _skip_draft_writes(_DefaultedStrictQuery.execute))
    rows, ev = _run_writing_assigned_edit_case("admin_patch", monkeypatch=monkeypatch)
    assert ev["save_resp"].status_code == 200
    assert {r["lenh_goi"]: r for r in rows}["luu"]["ket_luan"] == "Nói sai"


def _skip_draft_writes(real_execute):
    def execute(self):
        if self._table == "writing_drafts" and self._op in ("update", "upsert", "insert"):
            payload = self._payload[0] if isinstance(self._payload, list) else self._payload
            return SimpleNamespace(data=[{"updated_at": FIXED_NOW_ISO, "word_count": 1, **payload}], count=None)
        return real_execute(self)
    return execute


def _key_edit_label(submitted) -> str:
    if submitted.status_code != 200:
        return "Kẹt"
    return {2: "Giữ", 0: "Chấm sai đề"}[submitted.json()["score"]]


@pytest.mark.parametrize("snapshot, label", [("co", "Giữ"), ("go_trigger", "Kẹt"), ("luot_cu", "Chấm sai đề")])
def test_self_check_4_snapshot_decides_listening_label(monkeypatch, snapshot, label):
    """Sửa đáp án giữa lượt.

    Có bản chụp: chấm theo đề cũ. Gỡ trigger: máy chủ từ chối nộp vì thiếu bản chụp.
    Lượt mở trước khi có bản chụp (paper_revision trống): chấm theo đề mới.
    """
    drop = ("ALTER TABLE public.listening_test_attempts DISABLE TRIGGER trg_capture_mock_paper_snapshot"
            if snapshot == "go_trigger" else None)
    with _listening_room(monkeypatch, before_start=drop) as room:
        if snapshot == "luot_cu":
            room.execute("ALTER TABLE public.listening_test_attempts DISABLE TRIGGER USER")
            room.execute("UPDATE public.listening_test_attempts SET paper_revision = NULL, policy_revision = NULL")
            room.execute("ALTER TABLE public.listening_test_attempts ENABLE TRIGGER USER")
        room.execute("UPDATE public.listening_exercises SET payload = $1::jsonb", _listening_payload(KEY_V2))
        submitted = room.client.post(f"{room.one}/submit", json={})
        print("KQ", snapshot, submitted.status_code, submitted.text[:160])
        assert _key_edit_label(submitted) == label


@contextmanager
def _reading_room(monkeypatch, before_start: str | None = None):
    """Lượt tự luyện Reading mở và lưu hai câu bằng route thật trên full_db()."""
    from routers import reading_student
    with full_db() as (db, fetchval, execute), pytest.MonkeyPatch.context() as mp:
        test_id, passage_id = uuid4(), uuid4()
        execute("INSERT INTO public.users(id, email) VALUES ($1, 'hv924r@example.test')", UUID(USER_ID))
        execute(
            "INSERT INTO public.reading_tests(id, test_id, title, status, is_public, public_practice_enabled, exam_only, time_limit_minutes, passage_count, total_questions) "
            "VALUES ($1, 'R-BIA-924', 'Reading Bia 924', 'published', true, true, false, 60, 1, 2)",
            test_id,
        )
        execute(
            "INSERT INTO public.reading_passages(id, test_id, passage_order, library, slug, body_markdown, title) "
            "VALUES ($1, $2, 1, 'l3_test', 'p1-bia-924', 'Fictional passage text.', 'Passage 1')",
            passage_id, test_id,
        )
        for qn, ans in ((1, "alpha"), (2, "beta")):
            execute(
                "INSERT INTO public.reading_questions(passage_id, q_num, question_type, prompt, skill_tag, answer) "
                "VALUES ($1, $2, 'short_answer', $3, 'detail', $4::jsonb)",
                passage_id, qn, f"Cau {qn}", {"answer": ans},
            )
        if before_start:
            execute(before_start)
        for name, module in list(sys.modules.items()):
            if name.split(".")[0] in {"routers", "services", "database"} and getattr(module, "supabase_admin", None) is not None:
                mp.setattr(module, "supabase_admin", db)
        mp.setattr(reading_student, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
        mp.setattr(reading_student, "_optional_auth", AsyncMock(return_value={"id": USER_ID}))
        mp.setattr(reading_student, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
        app = FastAPI()
        app.include_router(reading_student.router)
        client = TestClient(app, raise_server_exceptions=False)
        with block_network():
            start = client.post("/api/reading/test/R-BIA-924/attempts", json={})
            assert start.status_code == 200, start.text
            attempt_id = start.json().get("attempt_id") or start.json()["id"]
            room = SimpleNamespace(
                db=db, fetchval=fetchval, execute=execute, client=client, test_id=test_id,
                passage_id=passage_id, attempt_id=attempt_id,
                one=f"/api/reading/test/attempts/{attempt_id}",
            )
            for qn, ans in ((1, "alpha"), (2, "beta")):
                saved = client.patch(f"{room.one}/answers", json={"q_num": qn, "user_answer": ans})
                assert saved.status_code == 200, saved.text
            yield room


@pytest.mark.parametrize("snapshot, label", [("co", "Giữ"), ("go_trigger", "Kẹt"), ("luot_cu", "Chấm sai đề")])
def test_self_check_4_snapshot_decides_reading_label(monkeypatch, snapshot, label):
    """Tự kiểm 4 cho Reading theo đúng mẫu Listening trên full_db()."""
    drop = ("ALTER TABLE public.reading_test_attempts DISABLE TRIGGER trg_capture_mock_paper_snapshot"
            if snapshot == "go_trigger" else None)
    with _reading_room(monkeypatch, before_start=drop) as room:
        if snapshot == "luot_cu":
            room.execute("ALTER TABLE public.reading_test_attempts DISABLE TRIGGER USER")
            room.execute("UPDATE public.reading_test_attempts SET paper_revision = NULL, policy_revision = NULL")
            room.execute("ALTER TABLE public.reading_test_attempts ENABLE TRIGGER USER")
        for qn, ans in ((1, "delta"), (2, "omega")):
            room.execute(
                "UPDATE public.reading_questions SET answer = $1::jsonb WHERE passage_id = $2 AND q_num = $3",
                {"answer": ans}, room.passage_id, qn,
            )
        submitted = room.client.post(f"{room.one}/submit", json={})
        print("KQ_READING", snapshot, submitted.status_code, submitted.text[:160])
        assert _key_edit_label(submitted) == label


def _collect_part1a_tsv() -> str:
    mp = pytest.MonkeyPatch()
    try:
        rows: list[dict[str, str]] = []
        r1, _ = _run_writing_assigned_edit_case("admin_patch", monkeypatch=mp)
        rows.extend(r1)
        mp.undo()
        mp = pytest.MonkeyPatch()
        r2, _ = _run_writing_assigned_edit_case("instructor_patch", monkeypatch=mp)
        rows.extend(r2)
        rows.extend(_unmeasured_pg_rows())
    finally:
        mp.undo()

    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=TSV_COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def test_part1a_tsv_deterministic_two_runs():
    first = _collect_part1a_tsv()
    second = _collect_part1a_tsv()
    assert first == second
    lines = [ln for ln in first.splitlines() if ln.strip()]
    assert len(lines) == 1 + 12 + 10 + 5  # header + Spot1(2*6 incl mo_lai_truoc_nop) + Spot2(2*5) + Spot3(5)


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_part1a_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
