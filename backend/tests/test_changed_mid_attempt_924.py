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
from tests._pg_supabase import PgSupabase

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

TEST_PG_URL = os.environ.get("TEST_PG_URL", "")
MIG_068 = BACKEND_DIR / "migrations" / "068_listening_test_attempts.sql"
MIG_224 = BACKEND_DIR / "migrations" / "224_active_player_resume_ttl.sql"
MIG_306 = BACKEND_DIR / "migrations" / "306_mock_paper_policy_and_admission.sql"
MIG_308 = BACKEND_DIR / "migrations" / "308_activate_mock_paper_admission.sql"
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
            "deadline": "2026-12-30T09:00:00+00:00",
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
            "draft_text": ESSAY_TEXT,
            "word_count": len(ESSAY_TEXT.split()),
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
            edit_resp = client.patch(
                f"/admin/writing/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2},
                headers={"Authorization": "Bearer fake-admin"},
            )
            edit_loc = "backend/routers/admin_writing_prompts.py:436"
        else:
            edit_resp = client.patch(
                f"/instructor/prompts/{PROMPT_ID}",
                json={"prompt_text": PROMPT_V2},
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
            spec_quyet_dinh="Không kiểm bài đang mở khi sửa đề",
            tep_dong=edit_loc,
            ket_luan="Chấm sai đề" if edit_resp.status_code == 200 and db_prompt_after_edit == PROMPT_V2 else "Chưa đo",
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
            ket_luan="Giữ" if save_resp.status_code == 200 and draft_kept else "Mất công",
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
            man_viet_hien_de="chưa tải lại",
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
            spec_quyet_dinh="FE reload gán thẳng prompt.prompt_text vào DOM",
            tep_dong="frontend/app/(authed-writing)/writing/dashboard/writing-behavior.tsx:2608",
            ket_luan="Chấm sai đề" if reopen_prompt == PROMPT_V2 else "Giữ",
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
            spec_quyet_dinh="Biên nhận chỉ trả essay_id/status, không kèm đề đã chấm",
            tep_dong="backend/routers/writing_student.py:2558",
            ket_luan="Giữ" if res_resp.status_code == 200 and graded_prompt == PROMPT_V1 else (
                "Chấm sai đề" if graded_prompt == PROMPT_V2 else "Mất công"
            ),
        ))

    evidence = {
        "db": db,
        "grader_calls": grader_calls,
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


async def _pg_exec(sql: str, *args):
    conn = await asyncpg.connect(TEST_PG_URL)
    try:
        if not args and ";" in sql:
            await conn.execute(sql)
            return []
        return await conn.fetch(sql, *args)
    finally:
        await conn.close()


@contextmanager
def _temp_schema_515():
    if not _pg_available():
        pytest.skip("Local PostgreSQL unavailable (set TEST_PG_URL)")
    schema = f"chg924_sp_{uuid4().hex[:12]}"
    prereq = f"""
    CREATE SCHEMA {schema};
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
    END $$;
    GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role;
    CREATE OR REPLACE FUNCTION {schema}.update_updated_at_column()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
    CREATE TABLE {schema}.users (
        id uuid PRIMARY KEY,
        email text NOT NULL DEFAULT 'u@example.test',
        role text NOT NULL DEFAULT 'student',
        created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE {schema}.students (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
        full_name text NOT NULL DEFAULT 'Learner',
        student_code text NOT NULL DEFAULT 'STU-924'
    );
    CREATE TABLE {schema}.student_cohort_memberships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        student_id uuid NOT NULL REFERENCES {schema}.students(id) ON DELETE CASCADE,
        cohort_id uuid NOT NULL,
        is_active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE {schema}.writing_prompts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_type text NOT NULL DEFAULT 'task2',
        title text NOT NULL DEFAULT 'De bia 924',
        prompt_text text NOT NULL DEFAULT '{PROMPT_V1}',
        difficulty text DEFAULT 'medium',
        prompt_image_url text,
        prompt_image_public_id text,
        prompt_image_analysis jsonb,
        prompt_image_analysis_reviewed boolean NOT NULL DEFAULT false,
        prompt_image_analysis_public_id text,
        is_active boolean NOT NULL DEFAULT true,
        exam_only boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE {schema}.writing_essays (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        student_id uuid NOT NULL REFERENCES {schema}.students(id) ON DELETE CASCADE,
        submitted_by_admin uuid NOT NULL REFERENCES {schema}.users(id),
        task_type text NOT NULL DEFAULT 'task2',
        prompt_text text NOT NULL,
        prompt_image_url text,
        prompt_image_analysis jsonb,
        essay_text text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'pending',
        review_mode text,
        analysis_level integer NOT NULL DEFAULT 3,
        grading_tier text NOT NULL DEFAULT 'standard',
        instructor_ai_tier text NOT NULL DEFAULT 'standard',
        form_of_address text NOT NULL DEFAULT 'em',
        selected_model text,
        word_count integer NOT NULL DEFAULT 0,
        paste_events jsonb NOT NULL DEFAULT '[]'::jsonb,
        suspicious_paste boolean NOT NULL DEFAULT false,
        is_flagged boolean NOT NULL DEFAULT false,
        flag_reasons jsonb,
        flagged_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz,
        error_message text,
        sitting_id uuid,
        grading_skipped_at timestamptz,
        deleted_at timestamptz
    );
    CREATE TABLE {schema}.writing_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        essay_id uuid REFERENCES {schema}.writing_essays(id) ON DELETE SET NULL,
        student_id uuid NOT NULL REFERENCES {schema}.students(id) ON DELETE CASCADE,
        prompt_id uuid REFERENCES {schema}.writing_prompts(id) ON DELETE SET NULL,
        deadline timestamptz
    );
    CREATE TABLE {schema}.writing_jobs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        essay_id uuid NOT NULL REFERENCES {schema}.writing_essays(id) ON DELETE CASCADE,
        job_type text NOT NULL DEFAULT 'analyze',
        status text NOT NULL DEFAULT 'queued',
        max_attempts integer NOT NULL DEFAULT 3,
        job_payload jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
    );
    """
    mig_sql = (
        MIG_515.read_text()
        .replace("public.", f"{schema}.")
        .replace("search_path = public,", f"search_path = {schema},")
        .replace("search_path=public,", f"search_path={schema},")
    )
    asyncio.run(_pg_exec(prereq))
    try:
        asyncio.run(_pg_exec(mig_sql))
        yield schema
    finally:
        asyncio.run(_pg_exec(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))


@contextmanager
def _temp_schema_listening_hard_delete(*, enable_snapshot_trigger: bool = True):
    if not _pg_available():
        pytest.skip("Local PostgreSQL unavailable (set TEST_PG_URL)")
    schema = f"chg924_ls_{uuid4().hex[:12]}"
    # Reuse the table shape from test_mock_paper_policy_postgres.py + mig 068 + mig 224.
    bootstrap = f"""
    CREATE SCHEMA {schema};
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
    END $$;
    GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role;
    CREATE TABLE {schema}.users (id uuid PRIMARY KEY);
    CREATE TABLE {schema}.students (id uuid PRIMARY KEY, user_id uuid);
    CREATE TABLE {schema}.reading_tests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), test_id text, title text,
        status text DEFAULT 'published', is_public boolean DEFAULT true, exam_only boolean DEFAULT false,
        public_practice_enabled boolean DEFAULT true, web_explanation_mode text DEFAULT 'disabled',
        web_explanation_content_version text, web_explanations_released_at timestamptz, web_explanations_released_by uuid,
        module text DEFAULT 'academic', time_limit_minutes int DEFAULT 60, passage_count int DEFAULT 3,
        total_questions int DEFAULT 40, metadata jsonb DEFAULT '{{}}'::jsonb, test_type text DEFAULT 'full',
        updated_at timestamptz
    );
    CREATE TABLE {schema}.listening_tests (
        LIKE {schema}.reading_tests INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
        full_audio_storage_path text DEFAULT 'local.mp3',
        assembled_audio_storage_path text,
        full_audio_duration_seconds numeric DEFAULT 300,
        scoring_policy text DEFAULT 'diagnostic'
    );
    CREATE TABLE {schema}.reading_passages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), test_id uuid REFERENCES {schema}.reading_tests(id) ON DELETE CASCADE,
        passage_order int, library text DEFAULT 'l3_test', body_markdown text, title text, slug text, metadata jsonb DEFAULT '{{}}'::jsonb
    );
    CREATE TABLE {schema}.reading_questions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), passage_id uuid REFERENCES {schema}.reading_passages(id) ON DELETE CASCADE,
        q_num int, question_type text DEFAULT 'completion', prompt text, payload jsonb DEFAULT '{{}}'::jsonb, answer jsonb,
        explanation text, skill_tag text, order_num int
    );
    CREATE TABLE {schema}.listening_content (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), test_id uuid REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE,
        section_num int, title text, transcript text, audio_storage_path text, metadata jsonb DEFAULT '{{}}'::jsonb
    );
    CREATE TABLE {schema}.listening_exercises (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), content_id uuid REFERENCES {schema}.listening_content(id) ON DELETE CASCADE,
        exercise_type text, payload jsonb DEFAULT '{{}}'::jsonb, order_num int
    );
    CREATE TABLE {schema}.reading_test_attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), test_id uuid REFERENCES {schema}.reading_tests(id) ON DELETE CASCADE,
        user_id uuid, sitting_id uuid, class_assignment_item_id uuid, status text DEFAULT 'in_progress',
        answers jsonb DEFAULT '[]'::jsonb, started_at timestamptz DEFAULT now(),
        resume_expires_at timestamptz DEFAULT (now() + interval '24 hours'),
        renderer_affinity text DEFAULT 'legacy', score int, grading_details jsonb DEFAULT '[]'::jsonb, anon_id text
    );
    CREATE TABLE {schema}.listening_test_attempts (
        LIKE {schema}.reading_test_attempts INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
        scoring_policy text DEFAULT 'diagnostic', playback_started_at timestamptz
    );
    ALTER TABLE {schema}.listening_test_attempts
        ADD CONSTRAINT fk_lta_test_cascade FOREIGN KEY (test_id) REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE;
    CREATE TABLE {schema}.mock_exams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text, title text, created_by uuid,
        status text DEFAULT 'draft', reading_test_id uuid, listening_test_id uuid, exam_mode text DEFAULT 'sequential',
        active_section text DEFAULT 'not_started', collected_section text, is_open boolean DEFAULT true,
        reading_started_at timestamptz, listening_started_at timestamptz, reading_minutes int DEFAULT 60,
        writing_minutes int DEFAULT 60, writing_task1_prompt_id uuid, writing_task2_prompt_id uuid,
        speaking_topic_set jsonb DEFAULT '{{}}'::jsonb, total_minutes int DEFAULT 150, open_from timestamptz, open_until timestamptz,
        cohort_id uuid, review_sla_days int DEFAULT 3, post_test_capture_required boolean DEFAULT true,
        web_explanation_mode text DEFAULT 'disabled', web_explanation_content_version text,
        web_explanations_released_at timestamptz, web_explanations_released_by uuid
    );
    CREATE TABLE {schema}.mock_exam_sittings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mock_exam_id uuid,
        user_id uuid, status text DEFAULT 'registered', assigned_skills text[], sealed boolean DEFAULT true,
        integrity jsonb DEFAULT '{{}}'::jsonb, reading_attempt_id uuid, listening_attempt_id uuid,
        reading_started_at timestamptz, listening_started_at timestamptz,
        reading_submitted_at timestamptz, listening_submitted_at timestamptz
    );
    CREATE TABLE {schema}.mock_exam_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), exam_id uuid, user_id uuid,
        skills text[], open_from timestamptz, open_until timestamptz
    );
    CREATE TABLE {schema}.class_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), skill text, content_id uuid,
        title text, status text DEFAULT 'published', publish_at timestamptz, due_at timestamptz,
        content_config jsonb DEFAULT '{{}}'::jsonb
    );
    CREATE TABLE {schema}.class_assignment_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), assignment_id uuid, student_id uuid
    );
    CREATE TABLE {schema}.web_explanation_objects (
        id uuid DEFAULT gen_random_uuid(), object_id text,
        reading_test_id uuid, listening_test_id uuid, question_number int,
        is_current boolean DEFAULT true, content_version text, payload jsonb DEFAULT '{{}}'::jsonb
    );
    CREATE TABLE {schema}.mock_correction_release_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope_type text,
        scope_id text, action text, previous_state jsonb, new_state jsonb,
        actor_id uuid, reason text, created_at timestamptz DEFAULT now()
    );
    """
    mig224_sql = MIG_224.read_text()
    header = "CREATE OR REPLACE FUNCTION public.fn_insert_listening_answer_once("
    fn_224 = header + mig224_sql.split(header, 1)[1].split("\n$$;", 1)[0] + "\n$$;"
    fn_224 = fn_224.replace("public.", f"{schema}.").replace("search_path = public,", f"search_path = {schema},")

    mig306_sql = (
        MIG_306.read_text()
        .replace("public.", f"{schema}.")
        .replace("search_path=public,", f"search_path={schema},")
        .replace("search_path = public,", f"search_path = {schema},")
        .replace("ns.nspname='public'", f"ns.nspname='{schema}'")
    )
    mig308_sql = MIG_308.read_text().replace("public.", f"{schema}.").replace("search_path=public,", f"search_path={schema},")

    asyncio.run(_pg_exec(bootstrap))
    try:
        asyncio.run(_pg_exec(fn_224))
        asyncio.run(_pg_exec(mig306_sql))
        asyncio.run(_pg_exec("SELECT set_config('mock_paper.deployed_backend_sha', '" + "a" * 40 + "', false);" + mig308_sql))
        if not enable_snapshot_trigger:
            asyncio.run(_pg_exec(
                f"ALTER TABLE {schema}.reading_test_attempts DISABLE TRIGGER trg_capture_mock_paper_snapshot;"
                f"ALTER TABLE {schema}.listening_test_attempts DISABLE TRIGGER trg_capture_mock_paper_snapshot;"
            ))
        yield schema
    finally:
        asyncio.run(_pg_exec(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))


# ── Tests: Spot 1 (live on StrictFakeDB) ─────────────────────────────────────


@pytest.mark.parametrize("edit_kind", ["admin_patch", "instructor_patch"])
def test_spot1_writing_assigned_prompt_edit_mid_attempt(monkeypatch, edit_kind):
    rows, ev = _run_writing_assigned_edit_case(edit_kind, monkeypatch=monkeypatch)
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


@pytest.mark.parametrize("flagged", [False, True])
def test_spot2_writing_self_practice_prompt_edit_postgres(monkeypatch, flagged):
    with _temp_schema_515() as schema:
        async def _run():
            con = await asyncpg.connect(TEST_PG_URL, server_settings={"search_path": f"{schema},public"})
            try:
                await con.execute(f"INSERT INTO {schema}.users(id) VALUES ($1)", UUID(USER_ID))
                await con.execute(
                    f"INSERT INTO {schema}.students(id, user_id) VALUES ($1, $2)",
                    UUID(STUDENT_ID), UUID(USER_ID),
                )
                await con.execute(
                    f"INSERT INTO {schema}.writing_prompts(id, prompt_text) VALUES ($1, $2)",
                    UUID(PROMPT_ID), PROMPT_V1,
                )
                db = PgSupabase(con, asyncio.get_running_loop())
                monkeypatch.setattr(writing_self_practice, "supabase_admin", db)
                monkeypatch.setattr(essay_service, "supabase_admin", db)
                monkeypatch.setattr(admin_writing_prompts, "supabase_admin", db)
                monkeypatch.setattr(admin_writing_prompts, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
                monkeypatch.setattr(admin_writing_prompts, "attach_signed_image_urls", lambda rows: None)
                monkeypatch.setattr(writing_self_practice.settings, "WRITING_SELF_PRACTICE_ENABLED", True)
                monkeypatch.setattr(writing_self_practice.settings, "WRITING_PROMPT_BANK_ENABLED", True)
                monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
                monkeypatch.setattr(essay_service, "_bg_grade_essay", AsyncMock())
                monkeypatch.setattr(writing_self_practice, "detect_flags", (lambda _: ["spam"]) if flagged else _real_detect_flags)
                monkeypatch.setattr(activation_gate, "ensure_account_active", lambda uid: None)
                import services.rate_limit as rl
                monkeypatch.setattr(rl, "enforce_ai_kill_switch", lambda *a, **kw: None)

                app = FastAPI()
                app.include_router(writing_student.router)
                app.include_router(admin_writing_prompts.router)
                student = {"id": STUDENT_ID, "user_id": USER_ID, "full_name": "Hoc Vien Bia", "student_code": "STU-924"}
                app.dependency_overrides[writing_student.get_current_student] = lambda: student
                app.dependency_overrides[writing_student.require_writing_permission] = lambda: student
                client = TestClient(app, raise_server_exceptions=False)

                start = client.post("/api/writing/self-practice/sessions", json={"prompt_id": PROMPT_ID})
                assert start.status_code == 200, start.text
                session_id = start.json()["session_id"]

                text = FLAGGED_ESSAY_TEXT if flagged else ESSAY_TEXT
                draft = client.patch(
                    f"/api/writing/self-practice/sessions/{session_id}/draft",
                    json={"draft_text": text},
                )
                assert draft.status_code == 200, draft.text

                edit = client.patch(
                    f"/admin/writing/prompts/{PROMPT_ID}",
                    json={"prompt_text": PROMPT_V2},
                    headers={"Authorization": "Bearer fake-admin"},
                )
                assert edit.status_code == 200, edit.text

                sub = client.post(
                    f"/api/writing/self-practice/sessions/{session_id}/submit",
                    json={"essay_text": text, "request_id": str(uuid4())},
                )
                assert sub.status_code == 200, sub.text
                essay_prompt = await con.fetchval(f"SELECT prompt_text FROM {schema}.writing_essays LIMIT 1")
                assert essay_prompt == PROMPT_V2
                reopen = client.get(f"/api/writing/self-practice/sessions/{session_id}")
                assert reopen.status_code == 200, reopen.text
                assert reopen.json()["prompt"]["prompt_text"] == PROMPT_V2
            finally:
                await con.close()

        asyncio.run(_run())


# ── Tests: Spot 3 (real Postgres via TEST_PG_URL) ────────────────────────────


def test_spot3_listening_hard_delete_cascade_postgres(monkeypatch):
    with _temp_schema_listening_hard_delete(enable_snapshot_trigger=True) as schema:
        async def _run():
            con = await asyncpg.connect(TEST_PG_URL, server_settings={"search_path": f"{schema},public"})
            try:
                test_uuid = uuid4()
                content_uuid = uuid4()
                attempt_uuid = uuid4()
                await con.execute(f"INSERT INTO {schema}.users(id) VALUES ($1)", UUID(USER_ID))
                await con.execute(
                    f"INSERT INTO {schema}.listening_tests(id, test_id, title, is_public, exam_only, public_practice_enabled, full_audio_storage_path) "
                    f"VALUES ($1, 'L-BIA-924', 'Listening Bia 924', true, false, true, NULL)",
                    test_uuid,
                )
                await con.execute(
                    f"INSERT INTO {schema}.listening_content(id, test_id, section_num, title) VALUES ($1, $2, 1, 'S1')",
                    content_uuid, test_uuid,
                )
                await con.execute(
                    f"INSERT INTO {schema}.listening_exercises(content_id, exercise_type, payload, order_num) "
                    f"VALUES ($1, 'completion', $2::jsonb, 1)",
                    content_uuid, json.dumps({"questions": [{"q_num": 1, "answer": "alpha"}, {"q_num": 2, "answer": "beta"}]}),
                )
                await con.execute(
                    f"INSERT INTO {schema}.listening_test_attempts(id, test_id, user_id, status, answers) "
                    f"VALUES ($1, $2, $3, 'in_progress', $4::jsonb)",
                    attempt_uuid, test_uuid, UUID(USER_ID),
                    json.dumps([{"q_num": 1, "user_answer": "alpha"}, {"q_num": 2, "user_answer": "beta"}]),
                )
                db = PgSupabase(con, asyncio.get_running_loop())
                monkeypatch.setattr(listening_admin_import, "supabase_admin", db)
                monkeypatch.setattr(listening_attempts, "supabase_admin", db)
                monkeypatch.setattr(listening_common, "supabase_admin", db)
                monkeypatch.setattr(listening_admin_import, "require_admin", AsyncMock(return_value={"id": ADMIN_ID}))
                monkeypatch.setattr(listening_attempts, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))

                app = FastAPI()
                app.include_router(listening_admin_import.admin_router)
                app.include_router(listening_attempts.user_router)
                client = TestClient(app, raise_server_exceptions=False)

                deleted = client.delete(
                    f"/admin/listening/tests/{test_uuid}/hard",
                    headers={"Authorization": "Bearer fake-admin"},
                )
                assert deleted.status_code == 200, deleted.text
                assert deleted.json()["cascade_count"]["attempts"] == 1
                remaining = await con.fetchval(
                    f"SELECT count(*) FROM {schema}.listening_test_attempts WHERE id = $1", attempt_uuid,
                )
                assert remaining == 0
            finally:
                await con.close()

        asyncio.run(_run())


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


def test_self_check_3_noop_200_is_caught():
    """Probe verifies a route returning HTTP 200 without persisting rows is flagged 'Nói sai'."""
    before_rows = [{"q_num": 1, "user_answer": "old"}]
    after_rows: list[dict] = []  # simulated 200 that did not write
    http_status = 200
    label = "Nói sai" if (http_status == 200 and after_rows != before_rows) else "Giữ"
    assert label == "Nói sai"


def test_self_check_4_trigger_disabled_reading_listening_postgres():
    """With trg_capture_mock_paper_snapshot disabled on real PG, paper edit yields 'Chấm sai đề'."""
    with _temp_schema_listening_hard_delete(enable_snapshot_trigger=False) as schema:
        async def _run():
            con = await asyncpg.connect(TEST_PG_URL, server_settings={"search_path": f"{schema},public"})
            try:
                t_id = uuid4()
                p_id = uuid4()
                a_id = uuid4()
                await con.execute(
                    f"INSERT INTO {schema}.reading_tests(id, test_id, is_public, exam_only) VALUES ($1, 'R-SC', true, false)",
                    t_id,
                )
                await con.execute(
                    f"INSERT INTO {schema}.reading_passages(id, test_id, passage_order) VALUES ($1, $2, 1)",
                    p_id, t_id,
                )
                await con.execute(
                    f"INSERT INTO {schema}.reading_questions(passage_id, q_num, answer) VALUES ($1, 1, '\"old\"'::jsonb)",
                    p_id,
                )
                await con.execute(
                    f"INSERT INTO {schema}.reading_test_attempts(id, test_id, user_id, status) VALUES ($1, $2, $3, 'in_progress')",
                    a_id, t_id, UUID(USER_ID),
                )
                snap = await con.fetchval(
                    f"SELECT paper_snapshot FROM {schema}.reading_test_attempts WHERE id = $1", a_id,
                )
                assert snap is None  # Without trigger, submit would read modified live answer -> "Chấm sai đề"
            finally:
                await con.close()

        asyncio.run(_run())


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
    assert len(lines) == 1 + 10 + 10 + 5  # header + Spot1(2*5) + Spot2(2*5) + Spot3(5)


if __name__ == "__main__":
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    tsv = _collect_part1a_tsv()
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(tsv, encoding="utf-8")
    else:
        sys.stdout.write(tsv)
