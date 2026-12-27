#!/usr/bin/env python3
"""Mục 1210 · D-1576 (STAFF-WRITE-FAILS-2) — staff write-failure cases & runner.

Reuses the deterministic fake DB and fault injector of Mục 1054 verbatim from
commit ``5030b4ba0`` (``backend/scripts/measure_write_fails_1054.py`` and
``backend/scripts/run_1054_batch_a.py``). Never modifies product code, never
touches staging/prod, never calls real AI or external network, never adds rows
to ``sync_in_async_allowlist.tsv``.

Scope (Điều kiện của Phản biện 13:09 27/12, winning over body):
  - Column ``#`` 46..77 (32 routes) and 193..244 (52 routes) of
    ``1164-bang-nhat-ky.md`` = 84 routes total.
  - Dispositions:
      * ``not_needed``: #48, #61, #77, #202, #227, #235
      * ``measure_no_fix_other_item``: #50, #52, #53, #60, #62, #67..#70, #75,
        #216, #222, #225, #234
      * ``measure_no_auto_fix_auth``: #54..#57, #195, #226
      * ``ai_mock``: #242
      * ``measure``: remaining 57 routes
"""

from __future__ import annotations

import argparse
import asyncio
import copy
import csv
import hashlib
import json
import re
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import httpx

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from scripts import measure_write_fails_1054 as m1054  # noqa: E402
from scripts import run_1054_batch_a as r1054  # noqa: E402

SOURCE_1054_COMMIT = "5030b4ba0"

ADMIN_ID = "00000000-0000-4000-8000-00000000a001"
INSTRUCTOR_ID = "00000000-0000-4000-8000-00000000b001"
LEARNER_ID = r1054.FIXED_USER_ID
LEARNER_2_ID = "00000000-0000-4000-8000-00000000c002"
LEARNER_3_ID = "00000000-0000-4000-8000-00000000c003"
STUDENT_ID = "00000000-0000-4000-8000-00000000d001"
STUDENT_2_ID = "00000000-0000-4000-8000-00000000d002"
STUDENT_3_ID = "00000000-0000-4000-8000-00000000d003"
COHORT_ID = "00000000-0000-4000-8000-00000000e001"
LESSON_ID = "00000000-0000-4000-8000-00000000e101"
CODE_ID = "00000000-0000-4000-8000-00000000f001"
PROMPT_ID = "00000000-0000-4000-8000-000000010001"
PROMPT_2_ID = "00000000-0000-4000-8000-000000010002"
ESSAY_ID = "00000000-0000-4000-8000-000000011001"
ESSAY_DELIVERED_ID = "00000000-0000-4000-8000-000000011002"
REVIEW_ID = "00000000-0000-4000-8000-000000012001"
REVIEW_QUEUED_ID = "00000000-0000-4000-8000-000000012002"
ASSIGNMENT_ID = "00000000-0000-4000-8000-000000013001"
CLASS_ASSIGNMENT_ID = "00000000-0000-4000-8000-000000013002"
MOCK_EXAM_ID = "00000000-0000-4000-8000-000000014001"
MOCK_SITTING_ID = "00000000-0000-4000-8000-000000014101"
MOCK_REVIEW_ID = "00000000-0000-4000-8000-000000014201"
SESSION_ID = "00000000-0000-4000-8000-000000015001"
RESPONSE_ID = "00000000-0000-4000-8000-000000015101"
CARE_NOTE_ID = "00000000-0000-4000-8000-000000016001"
ERROR_LOG_ID = "00000000-0000-4000-8000-000000017001"
INCIDENT_GROUP_ID = "00000000-0000-4000-8000-000000018001"
REGRADE_REQ_ID = "00000000-0000-4000-8000-000000019001"
FEEDBACK_ID = "00000000-0000-4000-8000-00000001a001"
LISTENING_TEST_ID = "00000000-0000-4000-8000-00000001b001"
READING_TEST_ID = "00000000-0000-4000-8000-00000001c001"
FIXED_NOW = r1054.FIXED_NOW
FIXED_FUTURE = r1054.FIXED_FUTURE

LABEL_OK = "Đạt"
LABEL_SINGLE_WRITE = "một lệnh, không đo"
LABEL_NOT_NEEDED = "Không cần"
LABEL_NEEDS_PG = "Cần Postgres"
LABEL_UNMEASURED = "Chưa đo"
LABEL_FALSE_OK = "Ghi sai mà báo xong"
LABEL_ERR_AFTER_SAVE = "Báo lỗi mà đã lưu"
LABEL_PARTIAL_RETRY_OK = "Báo lỗi nhưng để lại nửa chừng, bấm lại thì xong"
LABEL_PARTIAL_RETRY_BAD = "Để lại nửa chừng, bấm lại không xong"
LABEL_DOUBLE_ON_RETRY = "Bấm lại thành hai"

NOISE_TABLES = frozenset({
    "error_logs",
    "ai_usage_logs",
    "analytics_events",
    "incident_groups",
    "owner_alert_outbox",
})


@dataclass(frozen=True)
class StaffCaseSpec:
    row_num: int
    method: str
    path: str
    role: str  # "admin" | "instructor"
    disposition: str  # measure | measure_no_fix_other_item | measure_no_auto_fix_auth | not_needed | ai_mock
    note: str = ""
    path_params: Mapping[str, str] = field(default_factory=dict)
    json_body: Mapping[str, Any] | None = None
    query_params: Mapping[str, Any] = field(default_factory=dict)
    files: Mapping[str, tuple[str, bytes, str]] | None = None
    form_data: Mapping[str, str] | None = None
    seed_override: Callable[[dict[str, list[dict[str, Any]]]], None] | None = None


def _o_assign_student(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["students"][0]["archived_at"] = None


def _o_restore_student(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["students"][0]["archived_at"] = FIXED_NOW


def _o_claim_instructor(tables: dict[str, list[dict[str, Any]]]) -> None:
    for r in tables["instructor_reviews"]:
        r["status"] = "queued"
        r["claimed_by"] = None
        r["claimed_at"] = None


def _o_mock_release_claim(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["mock_exam_reviews"][0]["status"] = "claimed"
    tables["mock_exam_reviews"][0]["claimed_by"] = ADMIN_ID


def _o_error_log_dismissed(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["error_logs"][0]["dismissed_at"] = FIXED_NOW
    tables["error_logs"][0]["dismissed_by"] = ADMIN_ID


def _o_writing_deliver(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "graded"
    tables["instructor_reviews"][0]["status"] = "claimed"
    tables["instructor_reviews"][0]["claimed_by"] = ADMIN_ID


def _o_instructor_deliver(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "graded"
    tables["instructor_reviews"][0]["status"] = "claimed"
    tables["instructor_reviews"][0]["claimed_by"] = INSTRUCTOR_ID


def _o_instructor_release(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["instructor_reviews"][0]["status"] = "claimed"
    tables["instructor_reviews"][0]["claimed_by"] = INSTRUCTOR_ID


def _o_writing_revoke(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "delivered"
    tables["writing_essays"][0]["delivered_at"] = FIXED_NOW


def _o_essay_review_start(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "graded"
    tables["writing_essays"][0]["delivered_at"] = None


def _o_cohort_member_remove(tables: dict[str, list[dict[str, Any]]]) -> None:
    cohort_code_id = "00000000-0000-4000-8000-00000000f003"
    tables["access_codes"].append({
        "id": cohort_code_id,
        "code": "BIA-1210-COH",
        "code_type": "direct",
        "permissions": ["all"],
        "is_used": True,
        "is_revoked": False,
        "cohort_id": COHORT_ID,
        "used_by": LEARNER_ID,
        "created_by": ADMIN_ID,
        "created_at": FIXED_NOW,
        "expires_at": FIXED_FUTURE,
    })
    tables["user_code_assignments"].append({
        "id": "00000000-0000-4000-8000-000000021099",
        "user_id": LEARNER_ID,
        "code_id": cohort_code_id,
        "is_active": True,
        "assigned_at": FIXED_NOW,
    })


def _o_code_user_active(tables: dict[str, list[dict[str, Any]]]) -> None:
    if not any(r.get("user_id") == LEARNER_ID for r in tables["user_code_assignments"]):
        tables["user_code_assignments"].append({
            "id": "00000000-0000-4000-8000-000000021001",
            "user_id": LEARNER_ID,
            "code_id": CODE_ID,
            "is_active": True,
            "assigned_at": FIXED_NOW,
        })
    else:
        for r in tables["user_code_assignments"]:
            if r.get("user_id") == LEARNER_ID:
                r["is_active"] = True


def _o_mock_assignment_delete(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["mock_exam_assignments"] = [{
        "id": "00000000-0000-4000-8000-000000022001",
        "exam_id": MOCK_EXAM_ID,
        "mock_exam_id": MOCK_EXAM_ID,
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "purpose": "retake",
        "assigned_skills": ["listening", "reading", "writing"],
        "created_by": ADMIN_ID,
        "created_at": FIXED_NOW,
    }]


def _o_care_note_fresh(tables: dict[str, list[dict[str, Any]]]) -> None:
    import datetime as _dt
    tables["learner_care_notes"][0]["created_at"] = _dt.datetime.now(_dt.timezone.utc).isoformat()
    tables["learner_care_notes"][0]["created_by"] = ADMIN_ID
    tables["learner_care_notes"][0]["author_id"] = ADMIN_ID
    tables["learner_care_notes"][0]["is_initial"] = False


def _o_mock_skip_grading(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "pending"
    tables["writing_essays"][0]["sitting_id"] = MOCK_SITTING_ID
    tables["writing_essays"][0]["essay_text"] = "Too short draft."
    tables["writing_essays"][0]["word_count"] = 3


def _o_mock_record_speaking(tables: dict[str, list[dict[str, Any]]]) -> None:
    sess_id = "00000000-0000-4000-8000-000000015099"
    tables["sessions"].append({
        "id": sess_id,
        "user_id": LEARNER_ID,
        "sitting_id": MOCK_SITTING_ID,
        "part": 1,
        "mode": "test_full",
        "status": "completed",
        "overall_band": 6.5,
        "completed_at": FIXED_NOW,
        "created_at": FIXED_NOW,
    })
    tables["responses"].append({
        "id": "00000000-0000-4000-8000-000000015199",
        "session_id": sess_id,
        "question_id": "00000000-0000-4000-8000-000000015201",
        "user_id": LEARNER_ID,
        "question_text": "Describe a book you like.",
        "transcript": "I enjoyed reading a science book.",
        "audio_storage_path": "speaking/mock.webm",
        "created_at": FIXED_NOW,
    })


def _o_mock_schedule(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["mock_exams"][0]["starts_at"] = FIXED_FUTURE
    tables["listening_tests"][0]["test_type"] = "full"
    tables["listening_tests"][0]["full_audio_storage_path"] = "listening/fake.mp3"
    tables["listening_tests"][0]["full_audio_duration_seconds"] = 1800
    tables["reading_tests"][0]["test_type"] = "full"
    tables["mock_exam_audiences"] = [{
        "id": "00000000-0000-4000-8000-000000022101",
        "exam_id": MOCK_EXAM_ID,
        "mock_exam_id": MOCK_EXAM_ID,
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "purpose": "main",
        "source_kind": "cohort",
        "source_id": COHORT_ID,
        "assigned_skills": ["listening", "reading"],
        "skills": ["listening", "reading"],
        "selected": True,
        "open_from": FIXED_NOW,
        "open_until": FIXED_FUTURE,
        "created_at": FIXED_NOW,
    }]


def _o_rebuild_summary(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["responses"][0]["grading_status"] = "graded"
    tables["responses"][0]["band_fc"] = 6.5
    tables["responses"][0]["band_lr"] = 6.0
    tables["responses"][0]["band_gra"] = 6.0
    tables["responses"][0]["band_p"] = 6.5
    tables["responses"][0]["overall_band"] = 6.0


def _o_mock_promote(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["mock_exams"][0]["writing_task1_prompt_id"] = PROMPT_ID
    tables["mock_exam_sittings"][0]["status"] = "all_submitted"
    tables["mock_exam_sittings"][0]["essay_task1_id"] = None
    tables["mock_exam_sittings"][0]["writing_submission"] = {
        "task1": {"prompt_id": PROMPT_ID, "text": "Some essay text for mock exam promotion. " * 15}
    }


def _o_regrade_request(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_regrade_requests"] = [{
        "id": REGRADE_REQ_ID,
        "essay_id": ESSAY_ID,
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "reason": "Xin xem lại điểm",
        "status": "pending",
        "created_at": FIXED_NOW,
    }]


def _o_essay_graded(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_essays"][0]["status"] = "graded"
    tables["writing_essays"][0]["overall_band"] = 6.5
    tables["writing_feedback"] = [{
        "id": "00000000-0000-4000-8000-000000011901",
        "essay_id": ESSAY_ID,
        "version": 1,
        "model_used": "fake-model",
        "overall_band": 6.5,
        "feedback_json": {"overall_band": 6.5},
        "created_at": FIXED_NOW,
    }]
    tables["writing_feedback_current"] = [{
        "id": "00000000-0000-4000-8000-000000011901",
        "essay_id": ESSAY_ID,
        "version": 1,
        "model_used": "fake-model",
        "overall_band": 6.5,
        "feedback_json": {"overall_band": 6.5},
        "created_at": FIXED_NOW,
    }]


def _o_prompt_owned(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_prompts"][0]["created_by"] = INSTRUCTOR_ID
    tables["writing_prompts"][0]["is_active"] = True


def _o_assignment_owned(tables: dict[str, list[dict[str, Any]]]) -> None:
    tables["writing_assignments"][0]["assigned_by"] = INSTRUCTOR_ID
    tables["writing_assignments"][0]["cohort_id"] = COHORT_ID


def _build_cases() -> tuple[StaffCaseSpec, ...]:
    C = StaffCaseSpec
    return (
        # ── #46..#77 (Tài khoản — 32 routes) ──────────────────────────────
        C(46, "DELETE", "/admin/access-codes/{code_id}/users/{user_id}", "admin", "measure",
          path_params={"code_id": CODE_ID, "user_id": LEARNER_ID}, seed_override=_o_code_user_active),
        C(47, "DELETE", "/admin/cohorts/{cohort_id}/members/{user_id}", "admin", "measure",
          path_params={"cohort_id": COHORT_ID, "user_id": LEARNER_ID}, seed_override=_o_cohort_member_remove),
        C(48, "DELETE", "/admin/e2e/sessions/{session_id}", "admin", "not_needed",
          note="đường của bộ thử E2E (Phản biện #4)"),
        C(49, "POST", "/admin/instructor/reviews/{review_id}/claim", "admin", "measure",
          path_params={"review_id": REVIEW_QUEUED_ID}, seed_override=_o_claim_instructor),
        C(50, "POST", "/admin/instructor/reviews/{review_id}/deliver", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"review_id": REVIEW_ID}, json_body={"instructor_note": "Nhận xét bịa"}, seed_override=_o_writing_deliver),
        C(51, "POST", "/admin/instructor/reviews/{review_id}/release", "admin", "measure",
          path_params={"review_id": REVIEW_ID}, seed_override=_o_writing_deliver),
        C(52, "POST", "/admin/sessions/{session_id}/rebuild-summary", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 688/753/1013",
          path_params={"session_id": SESSION_ID}, seed_override=_o_rebuild_summary),
        C(53, "POST", "/admin/sessions/{session_id}/regrade", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 688/753/1013",
          path_params={"session_id": SESSION_ID}),
        C(54, "PATCH", "/admin/users/{user_id}/active", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — đổi quyền/tài khoản",
          path_params={"user_id": INSTRUCTOR_ID}, json_body={"is_active": False, "reason": "Khóa thử bịa"}),
        C(55, "POST", "/admin/users/{user_id}/learner-v2-flag", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — đổi cờ/cấu hình",
          path_params={"user_id": LEARNER_ID}, json_body={"enabled": True}),
        C(56, "POST", "/admin/users/{user_id}/revoke-sessions", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — đổi quyền/phiên",
          path_params={"user_id": INSTRUCTOR_ID}, json_body={"reason": "Thu hồi thử bịa"}),
        C(57, "PATCH", "/admin/users/{user_id}/role", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — đổi quyền",
          path_params={"user_id": LEARNER_ID}, json_body={"role": "instructor"}),
        C(58, "POST", "/admin/users/{user_id}/vocab-flag", "admin", "measure",
          path_params={"user_id": LEARNER_ID}, json_body={"enabled": True}),
        C(59, "POST", "/admin/vocabulary/pilot-cohort/{user_id}", "admin", "measure",
          path_params={"user_id": LEARNER_ID}, json_body={"enabled": True}),
        C(60, "POST", "/instructor/assignments", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 901/912/923",
          json_body={"request_id": "00000000-0000-4000-8000-0000000a0060", "prompt_id": PROMPT_ID, "student_id": STUDENT_ID}, seed_override=_o_prompt_owned),
        C(61, "POST", "/instructor/assignments/duplicates-preview", "instructor", "not_needed",
          note="chỉ đọc / xem trước (Phản biện #4)"),
        C(62, "POST", "/instructor/assignments/fan-out", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 901/912/923",
          json_body={"request_id": "00000000-0000-4000-8000-0000000a0062", "prompt_ids": [PROMPT_ID], "cohort_id": COHORT_ID}, seed_override=_o_prompt_owned),
        C(63, "DELETE", "/instructor/assignments/{assignment_id}", "instructor", "measure",
          path_params={"assignment_id": ASSIGNMENT_ID}, seed_override=_o_assignment_owned),
        C(64, "PATCH", "/instructor/assignments/{assignment_id}", "instructor", "measure",
          path_params={"assignment_id": ASSIGNMENT_ID}, json_body={"name": "Bài giao mới", "instructions": "Ghi chú mới"},
          seed_override=_o_assignment_owned),
        C(65, "POST", "/instructor/codes", "instructor", "measure",
          json_body={"cohort_id": COHORT_ID, "count": 1, "code_type": "direct", "permissions": ["all"]}),
        C(66, "POST", "/instructor/cohorts", "instructor", "measure",
          json_body={"name": "Lớp bịa mới"}),
        C(67, "PATCH", "/instructor/essays/{essay_id}/feedback", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"essay_id": ESSAY_ID}, json_body={"overall_band": 6.5, "instructor_note": "Sửa bịa"}, seed_override=_o_essay_graded),
        C(68, "PATCH", "/instructor/essays/{essay_id}/instructor-note", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"essay_id": ESSAY_ID}, json_body={"instructor_note": "Lời nhắn bịa"}, seed_override=_o_essay_graded),
        C(69, "POST", "/instructor/essays/{essay_id}/regrade", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"essay_id": ESSAY_ID}, json_body={"reason": "Chấm lại thử"}, seed_override=_o_essay_graded),
        C(70, "POST", "/instructor/essays/{essay_id}/revoke-delivery", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"essay_id": ESSAY_ID}, json_body={"reason": "Thu hồi thử"}, seed_override=_o_writing_revoke),
        C(71, "POST", "/instructor/prompts", "instructor", "measure",
          json_body={"title": "Đề bịa", "task_type": "task2", "prompt_text": "Nội dung đề bịa để kiểm thử."}),
        C(72, "DELETE", "/instructor/prompts/{prompt_id}", "instructor", "measure",
          path_params={"prompt_id": PROMPT_2_ID}, seed_override=_o_prompt_owned),
        C(73, "PATCH", "/instructor/prompts/{prompt_id}", "instructor", "measure",
          path_params={"prompt_id": PROMPT_ID}, json_body={"title": "Tên đề mới"}, seed_override=_o_prompt_owned),
        C(74, "POST", "/instructor/reviews/{review_id}/claim", "instructor", "measure",
          path_params={"review_id": REVIEW_QUEUED_ID}, seed_override=_o_claim_instructor),
        C(75, "POST", "/instructor/reviews/{review_id}/deliver", "instructor", "measure_no_fix_other_item",
          note="đo không sửa — mục 1111/885",
          path_params={"review_id": REVIEW_ID}, json_body={"essay_id": ESSAY_ID, "instructor_note": "Lời nhắn bịa"},
          seed_override=_o_instructor_deliver),
        C(76, "POST", "/instructor/reviews/{review_id}/release", "instructor", "measure",
          path_params={"review_id": REVIEW_ID}, seed_override=_o_instructor_release),
        C(77, "POST", "/instructor/search", "instructor", "not_needed",
          note="chỉ đọc / tìm kiếm (Phản biện #4)"),
        # ── #193..#244 (Còn lại — 52 routes) ──────────────────────────────
        C(193, "DELETE", "/admin/access-codes/{code_id}", "admin", "measure",
          path_params={"code_id": "00000000-0000-4000-8000-00000000f002"}),
        C(194, "PATCH", "/admin/access-codes/{code_id}", "admin", "measure",
          path_params={"code_id": CODE_ID}, json_body={"notes": "Ghi chú mới", "session_limit": 9}),
        C(195, "PATCH", "/admin/ai/models/{feature}", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — cấu hình AI",
          path_params={"feature": "writing_grading"}, json_body={"preferred_provider": "gemini"}),
        C(196, "DELETE", "/admin/care-notes/{note_id}", "admin", "measure",
          path_params={"note_id": CARE_NOTE_ID}, seed_override=_o_care_note_fresh),
        C(197, "PATCH", "/admin/care-notes/{note_id}", "admin", "measure",
          path_params={"note_id": CARE_NOTE_ID}, json_body={"done": True}),
        C(198, "POST", "/admin/cohorts", "admin", "measure",
          json_body={"name": "Lớp admin bịa mới"}),
        C(199, "PATCH", "/admin/cohorts/{cohort_id}", "admin", "measure",
          path_params={"cohort_id": COHORT_ID}, json_body={"name": "Tên lớp mới"}),
        C(200, "PATCH", "/admin/cohorts/{cohort_id}/assignments/{assignment_id}", "admin", "measure",
          path_params={"cohort_id": COHORT_ID, "assignment_id": CLASS_ASSIGNMENT_ID}, json_body={"status": "archived"}),
        C(201, "POST", "/admin/cohorts/{cohort_id}/members", "admin", "measure",
          path_params={"cohort_id": COHORT_ID}, json_body={"user_id": LEARNER_2_ID}),
        C(202, "POST", "/admin/error-logs/test", "admin", "not_needed",
          note="đường gửi thử nhật ký lỗi (Phản biện #4)"),
        C(203, "POST", "/admin/error-logs/{log_id}/dismiss", "admin", "measure",
          path_params={"log_id": ERROR_LOG_ID}),
        C(204, "POST", "/admin/error-logs/{log_id}/undismiss", "admin", "measure",
          path_params={"log_id": ERROR_LOG_ID}, seed_override=_o_error_log_dismissed),
        C(205, "POST", "/admin/exams/import", "admin", "measure",
          query_params={"dry_run": "false"},
          files={"file": ("exam.md", (
              "---\n"
              "exam_source: toeic_rc\n"
              "code: AVR-TOEIC-1210\n"
              "title: De bia 1210\n"
              "status: draft\n"
              "questions:\n"
              "  - q_num: 1\n"
              "    question_type: mcq_single\n"
              "    prompt: Choose the best word.\n"
              "    options:\n"
              "      - label: A\n"
              "        text: go\n"
              "      - label: B\n"
              "        text: goes\n"
              "    answer: B\n"
              "---\n"
          ).encode("utf-8"), "text/markdown")}),
        C(206, "POST", "/admin/incidents/groups/bulk", "admin", "measure",
          json_body={"groups": [{"source": "errors", "fingerprint": "1e2b3e9d0f7a48699d8b7efbc180a1a8cecec4ea", "expected_count": 1}], "action": "claim", "note": "Thử bịa"}),
        C(207, "POST", "/admin/learners/{ref}/care-notes", "admin", "measure",
          path_params={"ref": f"s-{STUDENT_ID}"}, json_body={"body": "Ghi chú chăm sóc bịa"}),
        C(208, "POST", "/admin/learners/{ref}/goal/resolve", "admin", "measure",
          path_params={"ref": f"s-{STUDENT_ID}"},
          json_body={"use": "admin", "seen": {"admin": {"target_band": 7.0, "target_date": None}, "learner": {"target_band": 6.5, "exam_date": None}}}),
        C(209, "PATCH", "/admin/mock-corrections/class-assignments/{assignment_id}", "admin", "measure",
          path_params={"assignment_id": CLASS_ASSIGNMENT_ID}, json_body={"enabled": True}),
        C(210, "PATCH", "/admin/mock-corrections/mock-exams/{exam_id}", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID}, json_body={"enabled": True}),
        C(211, "PATCH", "/admin/mock-corrections/public-tests/{skill}/{test_id}", "admin", "measure",
          path_params={"skill": "listening", "test_id": LISTENING_TEST_ID}, json_body={"enabled": True}),
        C(212, "POST", "/admin/mock-exams", "admin", "measure",
          json_body={"code": "KT-1210", "title": "Kỳ thi bịa 1210", "skills": ["listening", "reading"]}),
        C(213, "POST", "/admin/mock-exams/sittings/{sitting_id}/record-speaking", "admin", "measure",
          path_params={"sitting_id": MOCK_SITTING_ID}, json_body={"band": 6.5}, seed_override=_o_mock_record_speaking),
        C(214, "POST", "/admin/mock-exams/sittings/{sitting_id}/retest-flags", "admin", "measure",
          path_params={"sitting_id": MOCK_SITTING_ID}, json_body={"flags": {"listening": True}}),
        C(215, "POST", "/admin/mock-exams/sittings/{sitting_id}/writing-not-applicable", "admin", "measure",
          path_params={"sitting_id": MOCK_SITTING_ID}, json_body={"not_applicable": True, "reason": "Miễn thử bịa"}),
        C(216, "POST", "/admin/mock-exams/writing/essays/{essay_id}/skip-grading", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 856",
          path_params={"essay_id": ESSAY_ID}, json_body={"reason": "Bỏ qua thử"}, seed_override=_o_mock_skip_grading),
        C(217, "PATCH", "/admin/mock-exams/{exam_id}", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID}, json_body={"title": "Kỳ thi mới"}),
        C(218, "POST", "/admin/mock-exams/{exam_id}/assignments", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID},
          json_body={"assignments": [{"user_id": LEARNER_ID, "skills": ["listening"], "open_until": FIXED_FUTURE}]}),
        C(219, "DELETE", "/admin/mock-exams/{exam_id}/assignments/{student_id}", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID, "student_id": LEARNER_ID}, seed_override=_o_mock_assignment_delete),
        C(220, "PATCH", "/admin/mock-exams/{exam_id}/audience", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID}, json_body={"add_cohort_ids": [COHORT_ID]}),
        C(221, "POST", "/admin/mock-exams/{exam_id}/schedule", "admin", "measure",
          path_params={"exam_id": MOCK_EXAM_ID}, json_body={}, seed_override=_o_mock_schedule),
        C(222, "POST", "/admin/mock-exams/{exam_id}/writing/promote", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 856",
          path_params={"exam_id": MOCK_EXAM_ID}, json_body={}, seed_override=_o_mock_promote),
        C(223, "POST", "/admin/mock-reviews/{review_id}/release-claim", "admin", "measure",
          path_params={"review_id": MOCK_REVIEW_ID}, seed_override=_o_mock_release_claim),
        C(224, "POST", "/admin/mock-reviews/{review_id}/speaking-assessment", "admin", "measure",
          path_params={"review_id": MOCK_REVIEW_ID},
          json_body={"bands": {"fc": 6.5, "lr": 6.5, "gra": 6.5, "p": 6.5}}),
        C(225, "POST", "/admin/responses/{response_id}/regrade", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 688/753/1013",
          path_params={"response_id": RESPONSE_ID}),
        C(226, "PATCH", "/admin/runtime-flags/{key}", "admin", "measure_no_auto_fix_auth",
          note="đo không tự sửa — đổi cờ hệ thống",
          path_params={"key": "maintenance_mode"}, json_body={"enabled": False, "reason": "Thử bịa"}),
        C(227, "POST", "/admin/search", "admin", "not_needed",
          note="chỉ đọc / tìm kiếm (Phản biện #4)"),
        C(228, "PATCH", "/admin/settings/learner-starters", "admin", "measure",
          json_body={"changes": [{"skill": "reading", "value": {"test_uuid": READING_TEST_ID}}], "reason": "Thử bịa"}),
        C(229, "PATCH", "/admin/settings/thresholds", "admin", "measure",
          json_body={"changes": [{"key": "order_confirm_hours", "value": 24}], "reason": "Thử bịa"}),
        C(230, "POST", "/admin/students/import", "admin", "measure",
          form_data={"cohort_id": COHORT_ID},
          files={"file": ("students.csv", b"student_code,full_name,email\nHV-IMP-1,HV Nhap 1,imp1@test.local\nHV-IMP-2,HV Nhap 2,imp2@test.local\nHV-IMP-3,HV Nhap 3,imp3@test.local\n", "text/csv")}),
        C(231, "DELETE", "/admin/students/{student_id}", "admin", "measure",
          path_params={"student_id": STUDENT_ID}, seed_override=_o_assign_student),
        C(232, "PATCH", "/admin/students/{student_id}", "admin", "measure",
          path_params={"student_id": STUDENT_ID}, json_body={"full_name": "Tên học viên mới"}),
        C(233, "POST", "/admin/students/{student_id}/restore", "admin", "measure",
          path_params={"student_id": STUDENT_ID}, seed_override=_o_restore_student),
        C(234, "POST", "/admin/writing/assignments", "admin", "measure_no_fix_other_item",
          note="đo không sửa — mục 901/912/923",
          json_body={"request_id": "00000000-0000-4000-8000-0000000a0234", "prompt_id": PROMPT_ID, "student_ids": [STUDENT_ID, STUDENT_2_ID, STUDENT_3_ID]}),
        C(235, "POST", "/admin/writing/assignments/duplicates-preview", "admin", "not_needed",
          note="chỉ đọc / xem trước (Phản biện #4)"),
        C(236, "DELETE", "/admin/writing/assignments/{assignment_id}", "admin", "measure",
          path_params={"assignment_id": ASSIGNMENT_ID}),
        C(237, "PATCH", "/admin/writing/assignments/{assignment_id}", "admin", "measure",
          path_params={"assignment_id": ASSIGNMENT_ID}, json_body={"name": "Bài giao admin mới", "instructions": "Ghi chú mới"}),
        C(238, "POST", "/admin/writing/essays", "admin", "measure",
          json_body={
              "task_type": "task2",
              "student_id": STUDENT_ID,
              "analysis_level": 1,
              "prompt_text": "Đề bịa thử admin",
              "essay_text": "Some people think that cities are good places to live and work. " * 15,
          }),
        C(239, "DELETE", "/admin/writing/essays/{essay_id}", "admin", "measure",
          path_params={"essay_id": ESSAY_DELIVERED_ID}),
        C(240, "POST", "/admin/writing/essays/{essay_id}/grade-rating", "admin", "measure",
          path_params={"essay_id": ESSAY_ID}, json_body={"rating": 5, "note": "Chấm ổn"}, seed_override=_o_essay_graded),
        C(241, "POST", "/admin/writing/essays/{essay_id}/review-start", "admin", "measure",
          path_params={"essay_id": ESSAY_ID}, seed_override=_o_essay_review_start),
        C(242, "POST", "/admin/writing/extract-text", "admin", "ai_mock",
          note="gọi AI — dùng bộ giả (Phản biện #5)",
          files={"file": ("essay.png", b"\x89PNG\r\n\x1a\nfake", "image/png")}),
        C(243, "PATCH", "/admin/writing/regrade-requests/{request_id}", "admin", "measure",
          path_params={"request_id": REGRADE_REQ_ID},
          json_body={"action": "reject", "response": "Lý do bịa từ chối yêu cầu chấm lại, đủ dài hơn bốn mươi ký tự theo đúng quy định."},
          seed_override=_o_regrade_request),
        C(244, "PATCH", "/api/admin/feedback/{feedback_id}", "admin", "measure",
          path_params={"feedback_id": FEEDBACK_ID}, json_body={"status": "resolved", "admin_note": "Đã xem bịa"}),
    )


STAFF_PEOPLE_CASES_84: tuple[StaffCaseSpec, ...] = _build_cases()


def build_people_seed() -> dict[str, list[dict[str, Any]]]:
    """Deterministic fake seed for all 84 people/account/exam/admin routes."""
    tables = r1054.build_base_seed()
    tables.setdefault("users", [])
    tables["users"].extend([
        {
            "id": ADMIN_ID,
            "email": "admin@test.local",
            "display_name": "Admin Bịa",
            "role": "admin",
            "is_active": True,
            "created_at": FIXED_NOW,
        },
        {
            "id": INSTRUCTOR_ID,
            "email": "instructor@test.local",
            "display_name": "GV Bịa",
            "role": "instructor",
            "is_active": True,
            "created_at": FIXED_NOW,
        },
        {
            "id": LEARNER_2_ID,
            "email": "learner2@test.local",
            "display_name": "HV Bịa 2",
            "role": "student",
            "is_active": True,
            "created_at": FIXED_NOW,
        },
        {
            "id": LEARNER_3_ID,
            "email": "learner3@test.local",
            "display_name": "HV Bịa 3",
            "role": "student",
            "is_active": True,
            "created_at": FIXED_NOW,
        },
    ])
    tables["cohorts"] = [{
        "id": COHORT_ID,
        "name": "Lớp Bịa 1210",
        "code": "LOP-1210",
        "instructor_id": INSTRUCTOR_ID,
        "created_by": INSTRUCTOR_ID,
        "is_active": True,
        "archived_at": None,
        "created_at": FIXED_NOW,
    }]
    tables["cohort_members"] = [
        {
            "id": "00000000-0000-4000-8000-000000020001",
            "cohort_id": COHORT_ID,
            "user_id": LEARNER_ID,
            "assigned_by": ADMIN_ID,
            "created_at": FIXED_NOW,
        }
    ]
    tables["students"] = [
        {
            "id": STUDENT_ID,
            "user_id": LEARNER_ID,
            "cohort_id": COHORT_ID,
            "instructor_id": INSTRUCTOR_ID,
            "student_code": "HV-001",
            "full_name": "HV Bịa 1",
            "email": "learner@test.local",
            "is_active": True,
            "archived_at": None,
            "created_at": FIXED_NOW,
        },
        {
            "id": STUDENT_2_ID,
            "user_id": LEARNER_2_ID,
            "cohort_id": COHORT_ID,
            "instructor_id": INSTRUCTOR_ID,
            "student_code": "HV-002",
            "full_name": "HV Bịa 2",
            "email": "learner2@test.local",
            "is_active": True,
            "archived_at": None,
            "created_at": FIXED_NOW,
        },
        {
            "id": STUDENT_3_ID,
            "user_id": LEARNER_3_ID,
            "cohort_id": COHORT_ID,
            "instructor_id": INSTRUCTOR_ID,
            "student_code": "HV-003",
            "full_name": "HV Bịa 3",
            "email": "learner3@test.local",
            "is_active": True,
            "archived_at": None,
            "created_at": FIXED_NOW,
        },
    ]
    tables["access_codes"] = [
        {
            "id": CODE_ID,
            "code": "BIA-1210-A",
            "code_type": "mass",
            "permissions": ["all"],
            "is_used": True,
            "is_revoked": False,
            "session_limit": 20,
            "sessions_used": 0,
            "cohort_id": None,
            "created_by": ADMIN_ID,
            "created_at": FIXED_NOW,
            "expires_at": FIXED_FUTURE,
        },
        {
            "id": "00000000-0000-4000-8000-00000000f002",
            "code": "BIA-1210-UNUSED",
            "code_type": "mass",
            "permissions": ["all"],
            "is_used": False,
            "is_revoked": False,
            "session_limit": 10,
            "sessions_used": 0,
            "cohort_id": None,
            "created_by": ADMIN_ID,
            "created_at": FIXED_NOW,
            "expires_at": FIXED_FUTURE,
        },
    ]
    tables["user_code_assignments"] = [{
        "id": "00000000-0000-4000-8000-000000021001",
        "user_id": LEARNER_ID,
        "code_id": CODE_ID,
        "is_active": True,
        "assigned_at": FIXED_NOW,
    }]
    tables["access_code_audit"] = []
    tables["staff_security_audit"] = []
    tables["governance_audit"] = []
    tables["student_lifecycle_audit"] = []
    tables["admin_settings_log"] = []
    tables["vocab_curated_cohort_events"] = []
    tables["ai_model_override_audit"] = []
    tables["ai_model_overrides"] = [{
        "feature": "writing_grading",
        "preferred_provider": "claude",
        "updated_at": FIXED_NOW,
        "updated_by": ADMIN_ID,
    }]
    tables["runtime_flags"] = [{
        "key": "maintenance_mode",
        "enabled": False,
        "updated_at": FIXED_NOW,
        "updated_by": ADMIN_ID,
    }]
    tables["learner_care_notes"] = [{
        "id": CARE_NOTE_ID,
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "body": "Ghi chú ban đầu",
        "done": False,
        "created_by": ADMIN_ID,
        "created_at": FIXED_NOW,
    }]
    tables["learner_goals"] = [{
        "id": "00000000-0000-4000-8000-000000016101",
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "target_band": 7.0,
        "status": "pending_review",
        "created_at": FIXED_NOW,
    }]
    tables["error_logs"] = [{
        "id": ERROR_LOG_ID,
        "message": "Synthetic error log",
        "level": "error",
        "path": "/api/test",
        "status_code": 500,
        "dismissed_at": None,
        "dismissed_by": None,
        "created_at": FIXED_NOW,
    }]
    tables["incident_groups"] = [{
        "id": INCIDENT_GROUP_ID,
        "fingerprint": "fp-1210",
        "status": "open",
        "count": 1,
        "created_at": FIXED_NOW,
    }]
    tables["user_feedback"] = [{
        "id": FEEDBACK_ID,
        "user_id": LEARNER_ID,
        "category": "bug",
        "message": "Phản hồi bịa",
        "status": "open",
        "admin_note": None,
        "resolved_by": None,
        "created_at": FIXED_NOW,
    }]
    tables["writing_prompts"] = [
        {
            "id": PROMPT_ID,
            "title": "Đề Task 2 bịa",
            "task_type": "task2",
            "prompt_text": "Nội dung đề Task 2 bịa.",
            "created_by": INSTRUCTOR_ID,
            "is_active": True,
            "created_at": FIXED_NOW,
        },
        {
            "id": PROMPT_2_ID,
            "title": "Đề xoá bịa",
            "task_type": "task2",
            "prompt_text": "Nội dung đề xoá bịa.",
            "created_by": INSTRUCTOR_ID,
            "is_active": True,
            "created_at": FIXED_NOW,
        },
    ]
    tables["writing_essays"] = [
        {
            "id": ESSAY_ID,
            "student_id": STUDENT_ID,
            "user_id": LEARNER_ID,
            "prompt_id": PROMPT_ID,
            "task_type": "task2",
            "prompt_text": "Đề bịa",
            "essay_text": "Some people think that cities are good places. " * 20,
            "status": "graded",
            "overall_band": 6.5,
            "feedback": {"overall_band": 6.5},
            "delivered_at": None,
            "created_at": FIXED_NOW,
        },
        {
            "id": ESSAY_DELIVERED_ID,
            "student_id": STUDENT_ID,
            "user_id": LEARNER_ID,
            "prompt_id": PROMPT_ID,
            "task_type": "task2",
            "prompt_text": "Đề bịa 2",
            "essay_text": "Cities offer many opportunities for work and study. " * 20,
            "status": "graded",
            "overall_band": 6.0,
            "delivered_at": None,
            "created_at": FIXED_NOW,
        },
    ]
    tables["writing_assignments"] = [{
        "id": ASSIGNMENT_ID,
        "prompt_id": PROMPT_ID,
        "student_id": STUDENT_ID,
        "cohort_id": COHORT_ID,
        "assigned_by": INSTRUCTOR_ID,
        "name": "Bài giao bịa",
        "status": "pending",
        "essay_id": None,
        "created_at": FIXED_NOW,
    }]
    tables["writing_jobs"] = []
    tables["writing_grade_ratings"] = []
    tables["writing_regrade_requests"] = []
    tables["instructor_reviews"] = [
        {
            "id": REVIEW_ID,
            "essay_id": ESSAY_ID,
            "student_id": STUDENT_ID,
            "status": "claimed",
            "claimed_by": INSTRUCTOR_ID,
            "claimed_at": FIXED_NOW,
            "created_at": FIXED_NOW,
        },
        {
            "id": REVIEW_QUEUED_ID,
            "essay_id": ESSAY_DELIVERED_ID,
            "student_id": STUDENT_ID,
            "status": "queued",
            "claimed_by": None,
            "claimed_at": None,
            "created_at": FIXED_NOW,
        },
    ]
    tables["class_assignments"] = [{
        "id": CLASS_ASSIGNMENT_ID,
        "cohort_id": COHORT_ID,
        "skill": "reading",
        "title": "Bài lớp bịa",
        "status": "published",
        "due_at": FIXED_FUTURE,
        "created_at": FIXED_NOW,
    }]
    tables["mock_exams"] = [{
        "id": MOCK_EXAM_ID,
        "code": "KT-SEED",
        "title": "Kỳ thi bịa gốc",
        "status": "draft",
        "skills": ["listening", "reading"],
        "listening_test_id": LISTENING_TEST_ID,
        "reading_test_id": READING_TEST_ID,
        "exam_mode": "sequential",
        "active_section": "not_started",
        "created_by": ADMIN_ID,
        "created_at": FIXED_NOW,
    }]
    tables["mock_exam_sittings"] = [{
        "id": MOCK_SITTING_ID,
        "mock_exam_id": MOCK_EXAM_ID,
        "student_id": STUDENT_ID,
        "user_id": LEARNER_ID,
        "status": "all_submitted",
        "assigned_skills": ["listening", "reading", "writing", "speaking"],
        "retest_flags": {},
        "integrity": {},
        "created_at": FIXED_NOW,
    }]
    tables["mock_exam_reviews"] = [{
        "id": MOCK_REVIEW_ID,
        "sitting_id": MOCK_SITTING_ID,
        "mock_exam_id": MOCK_EXAM_ID,
        "status": "claimed",
        "claimed_by": ADMIN_ID,
        "final_bands": {},
        "created_at": FIXED_NOW,
    }]
    tables["mock_exam_assignments"] = []
    tables["listening_tests"] = [{
        "id": LISTENING_TEST_ID,
        "title": "Listening Test Bịa",
        "status": "published",
        "is_public": True,
        "created_at": FIXED_NOW,
    }]
    tables["reading_tests"] = [{
        "id": READING_TEST_ID,
        "test_id": "RD-1210",
        "title": "Reading Test Bịa",
        "status": "published",
        "exam_only": False,
        "is_public": True,
        "public_practice_enabled": True,
        "created_at": FIXED_NOW,
    }]
    tables["reading_public_practice_catalog"] = [{
        "id": READING_TEST_ID,
        "test_id": "RD-1210",
        "title": "Reading Test Bịa",
        "status": "published",
        "exam_only": False,
        "is_public": True,
        "public_practice_enabled": True,
        "created_at": FIXED_NOW,
    }]
    tables["sessions"] = [{
        "id": SESSION_ID,
        "user_id": LEARNER_ID,
        "part": 1,
        "mode": "practice",
        "status": "completed",
        "overall_band": 6.0,
        "created_at": FIXED_NOW,
    }]
    tables["responses"] = [{
        "id": RESPONSE_ID,
        "session_id": SESSION_ID,
        "question_id": "00000000-0000-4000-8000-000000015201",
        "user_id": LEARNER_ID,
        "question_text": "Tell me about your hometown.",
        "transcript": "I live in a small town.",
        "audio_storage_path": "speaking/fake.webm",
        "created_at": FIXED_NOW,
    }]
    tables["student_cohort_memberships"] = [{
        "id": "00000000-0000-4000-8000-000000020101",
        "cohort_id": COHORT_ID,
        "student_id": STUDENT_ID,
        "is_active": True,
        "created_at": FIXED_NOW,
    }]
    tables["questions"] = [{
        "id": "00000000-0000-4000-8000-000000015201",
        "session_id": SESSION_ID,
        "question_text": "Tell me about your hometown.",
        "part": 1,
        "order_num": 1,
        "created_at": FIXED_NOW,
    }]
    tables["writing_feedback"] = []
    tables["writing_feedback_current"] = []
    tables["learner_starters"] = []
    tables["ops_thresholds"] = []
    return tables


def _table_delta(
    before: Mapping[str, list[dict[str, Any]]],
    after: Mapping[str, list[dict[str, Any]]],
    *,
    ignore_tables: frozenset[str] = NOISE_TABLES,
) -> list[str]:
    changed: list[str] = []
    all_keys = sorted((set(before) | set(after)) - ignore_tables)
    for k in all_keys:
        if json.dumps(before.get(k, []), sort_keys=True, default=str) != json.dumps(after.get(k, []), sort_keys=True, default=str):
            changed.append(k)
    return changed


def _install_staff_patches(fake_db: r1054.DeterministicFakeDB, role: str) -> tuple[list[tuple[Any, str, Any]], r1054.FakeSupabaseClient]:
    saved, fake_sb = r1054._install_global_patches(fake_db)
    actor_id = ADMIN_ID if role == "admin" else INSTRUCTOR_ID
    actor_email = "admin@test.local" if role == "admin" else "instructor@test.local"
    actor = {
        "id": actor_id,
        "email": actor_email,
        "role": role,
        "is_active": True,
        "aal": "aal2",
        "user_metadata": {"full_name": "Staff Bịa"},
    }

    async def _fake_get_user(*_a: Any, **_kw: Any) -> dict[str, Any]:
        return {
            "id": actor_id,
            "email": actor_email,
            "role": "authenticated",
            "aal": "aal2",
            "user_metadata": {"full_name": "Staff Bịa"},
        }

    async def _fake_require_admin(*_a: Any, **_kw: Any) -> dict[str, Any]:
        return dict(actor)

    async def _fake_require_instructor(*_a: Any, **_kw: Any) -> dict[str, Any]:
        return dict(actor)

    for mod_name, mod in list(sys.modules.items()):
        if mod is None or not (mod_name in ("main", "database") or mod_name.startswith(("routers.", "services."))):
            continue
        if hasattr(mod, "get_supabase_user"):
            saved.append((mod, "get_supabase_user", getattr(mod, "get_supabase_user")))
            setattr(mod, "get_supabase_user", _fake_get_user)
        if hasattr(mod, "require_admin"):
            saved.append((mod, "require_admin", getattr(mod, "require_admin")))
            setattr(mod, "require_admin", _fake_require_admin)
        if hasattr(mod, "require_instructor"):
            saved.append((mod, "require_instructor", getattr(mod, "require_instructor")))
            setattr(mod, "require_instructor", _fake_require_instructor)
        if hasattr(mod, "require_staff"):
            saved.append((mod, "require_staff", getattr(mod, "require_staff")))
            setattr(mod, "require_staff", _fake_require_admin if role == "admin" else _fake_require_instructor)
        if hasattr(mod, "_require_445_flag"):
            saved.append((mod, "_require_445_flag", getattr(mod, "_require_445_flag")))
            setattr(mod, "_require_445_flag", lambda *_a, **_kw: None)
    return saved, fake_sb


def _render_path(case: StaffCaseSpec) -> str:
    path = case.path
    for k, v in case.path_params.items():
        path = path.replace("{" + k + "}", str(v))
    return path


async def _send_case(client: httpx.AsyncClient, case: StaffCaseSpec) -> httpx.Response:
    url = _render_path(case)
    headers = {"Authorization": "Bearer fake-staff-token"}
    return await client.request(
        case.method,
        url,
        headers=headers,
        params=dict(case.query_params) if case.query_params else None,
        json=dict(case.json_body) if case.json_body is not None else None,
        files=dict(case.files) if case.files is not None else None,
        data=dict(case.form_data) if case.form_data is not None else None,
    )


def _fresh_db(case: StaffCaseSpec, injector: m1054.FaultInjector | None = None) -> r1054.DeterministicFakeDB:
    seed = build_people_seed()
    if case.seed_override is not None:
        case.seed_override(seed)
    db = r1054.DeterministicFakeDB(seed)
    db.injector = injector
    return db


def classify_fault_outcome(
    *,
    clean_changed: Sequence[str],
    unmodeled_rpcs: Sequence[str],
    fault_mode: str,
    fault_status: int,
    fault_changed: Sequence[str],
    retry_status: int,
    retry_changed_matches_clean: bool,
    retry_duplicated: bool = False,
) -> str:
    """Pure evaluator for one injected fault + retry outcome."""
    if unmodeled_rpcs:
        return LABEL_NEEDS_PG
    if not clean_changed:
        return LABEL_UNMEASURED
    if fault_mode == m1054.FAULT_DB_ERROR_57014:
        if 200 <= fault_status < 300:
            return LABEL_FALSE_OK
        if not fault_changed:
            return LABEL_OK
        if retry_duplicated:
            return LABEL_DOUBLE_ON_RETRY
        return LABEL_PARTIAL_RETRY_OK if retry_changed_matches_clean else LABEL_PARTIAL_RETRY_BAD
    if fault_mode == m1054.FAULT_TIMEOUT_AFTER_WRITE:
        if retry_duplicated:
            return LABEL_DOUBLE_ON_RETRY
        if fault_changed and not (200 <= fault_status < 300):
            return LABEL_OK if retry_changed_matches_clean else LABEL_ERR_AFTER_SAVE
        return LABEL_OK if retry_changed_matches_clean else LABEL_PARTIAL_RETRY_BAD
    if fault_mode == m1054.FAULT_UPDATE_ZERO_ROWS:
        if 200 <= fault_status < 300 and not fault_changed:
            return LABEL_FALSE_OK
        if not fault_changed:
            return LABEL_OK
        return LABEL_PARTIAL_RETRY_OK if retry_changed_matches_clean else LABEL_PARTIAL_RETRY_BAD
    return LABEL_UNMEASURED


@dataclass(frozen=True)
class CaseResult:
    row_num: int
    route: str
    disposition: str
    clean_status: int | None
    write_count: int
    changed_tables: tuple[str, ...]
    unmodeled_rpcs: tuple[str, ...]
    label: str
    detail: str


async def _run_one_case_async(app: Any, case: StaffCaseSpec) -> CaseResult:
    route_label = f"{case.method} {case.path}"
    if case.disposition == "not_needed":
        return CaseResult(case.row_num, route_label, case.disposition, None, 0, (), (), LABEL_NOT_NEEDED, case.note)
    if case.disposition == "ai_mock":
        return CaseResult(case.row_num, route_label, case.disposition, None, 0, (), (), LABEL_UNMEASURED, "gọi AI chưa nối bộ giả OCR trong lượt đo đầu (Phản biện #5)")

    ignore_tables = NOISE_TABLES - ({"error_logs"} if case.row_num in (203, 204) else set())
    inj = m1054.FaultInjector(target_seq=None, fault_mode=None)
    db = _fresh_db(case, injector=inj)
    before = copy.deepcopy(db.tables)
    saved, _ = _install_staff_patches(db, case.role)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as client:
            resp = await _send_case(client, case)
        status = resp.status_code
        unmodeled = tuple(sorted(db.unmodeled_rpcs))
        changed = tuple(_table_delta(before, db.tables, ignore_tables=ignore_tables))
        writes = [e for e in inj.events if e.table not in ignore_tables]
        if unmodeled:
            return CaseResult(
                case.row_num, route_label, case.disposition, status, len(writes), changed, unmodeled,
                LABEL_NEEDS_PG, f"unmodeled_rpcs={','.join(unmodeled)}",
            )
        if not (200 <= status < 300):
            short = (resp.text or "").replace("\n", " ").replace("\t", " ")
            short = re.sub(r'"ref":"[0-9a-f-]+"', '"ref":"<ref>"', short)[:120]
            return CaseResult(
                case.row_num, route_label, case.disposition, status, len(writes), changed, (),
                LABEL_UNMEASURED, f"clean HTTP {status}: {short}",
            )
        if not changed:
            return CaseResult(
                case.row_num, route_label, case.disposition, status, len(writes), changed, (),
                LABEL_UNMEASURED, "lượt sạch 2xx nhưng không đổi bảng chính nào",
            )
        if len(writes) < 2:
            return CaseResult(
                case.row_num, route_label, case.disposition, status, len(writes), changed, (),
                LABEL_SINGLE_WRITE, case.note or "1 lệnh ghi",
            )
        # Multi-write fault injection: every write step × 3 fault modes.
        worst_label = LABEL_OK
        notes: list[str] = []
        severity = {
            LABEL_OK: 0,
            LABEL_PARTIAL_RETRY_OK: 1,
            LABEL_ERR_AFTER_SAVE: 2,
            LABEL_PARTIAL_RETRY_BAD: 3,
            LABEL_DOUBLE_ON_RETRY: 4,
            LABEL_FALSE_OK: 5,
            LABEL_NEEDS_PG: 6,
        }
        clean_after = copy.deepcopy(db.tables)
        clean_delta_set = set(changed)
        for target_seq in range(1, len(writes) + 1):
            for mode in m1054.ALL_FAULT_MODES:
                f_inj = m1054.FaultInjector(target_seq=target_seq, fault_mode=mode)
                f_db = _fresh_db(case, injector=f_inj)
                f_before = copy.deepcopy(f_db.tables)
                f_saved, _ = _install_staff_patches(f_db, case.role)
                try:
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as client:
                        f_resp = await _send_case(client, case)
                        f_changed = tuple(_table_delta(f_before, f_db.tables, ignore_tables=ignore_tables))
                        if f_db.unmodeled_rpcs:
                            lbl = LABEL_NEEDS_PG
                            notes.append(f"w{target_seq}/{mode}:rpc={','.join(sorted(f_db.unmodeled_rpcs))}")
                        else:
                            # Retry mode 1: same body with faults cleared.
                            f_db.injector = None
                            r_resp = await _send_case(client, case)
                            r_changed = set(_table_delta(f_before, f_db.tables, ignore_tables=ignore_tables))
                            duplicated = any(
                                len(f_db.tables.get(t, [])) > len(clean_after.get(t, []))
                                for t in clean_delta_set
                            )
                            lbl = classify_fault_outcome(
                                clean_changed=changed,
                                unmodeled_rpcs=(),
                                fault_mode=mode,
                                fault_status=f_resp.status_code,
                                fault_changed=f_changed,
                                retry_status=r_resp.status_code,
                                retry_changed_matches_clean=r_changed == clean_delta_set,
                                retry_duplicated=duplicated,
                            )
                            if lbl != LABEL_OK:
                                notes.append(f"w{target_seq}/{mode}:st={f_resp.status_code},r={r_resp.status_code}->{lbl}")
                        if severity.get(lbl, 0) > severity.get(worst_label, 0):
                            worst_label = lbl
                finally:
                    r1054._restore_patches(f_saved)
        return CaseResult(
            case.row_num, route_label, case.disposition, status, len(writes), changed, (),
            worst_label, "; ".join(notes[:4]) or case.note,
        )
    finally:
        r1054._restore_patches(saved)


def run_all_cases(app: Any, cases: Sequence[StaffCaseSpec] = STAFF_PEOPLE_CASES_84) -> list[CaseResult]:
    async def _go() -> list[CaseResult]:
        return [await _run_one_case_async(app, c) for c in cases]

    return asyncio.run(_go())


def run_self_tests() -> list[tuple[str, bool, str]]:
    """Mandatory self-tests (1210.md line 18 + 1209.md #3)."""
    checks: list[tuple[str, bool, str]] = []
    # Seed 1: swallowed write error returning 200 MUST be flagged "Ghi sai mà báo xong".
    lbl1 = classify_fault_outcome(
        clean_changed=("cohorts",),
        unmodeled_rpcs=(),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=200,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=False,
    )
    checks.append(("seed1_swallowed_write_200", lbl1 == LABEL_FALSE_OK, f"got={lbl1}"))

    # Seed 2: dropped write (clean run changes 0 tables) MUST be "Chưa đo", never "Đạt".
    lbl2 = classify_fault_outcome(
        clean_changed=(),
        unmodeled_rpcs=(),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=200,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=False,
    )
    checks.append(("seed2_dropped_write_never_ok", lbl2 == LABEL_UNMEASURED, f"got={lbl2}"))

    # Seed 3: unmodeled RPC MUST be "Cần Postgres", never "Đạt".
    lbl3 = classify_fault_outcome(
        clean_changed=("students",),
        unmodeled_rpcs=("fn_archive_student",),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=500,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=True,
    )
    checks.append(("seed3_unmodeled_rpc_needs_pg", lbl3 == LABEL_NEEDS_PG, f"got={lbl3}"))
    return checks


def write_outputs(results: Sequence[CaseResult], out_tsv: Path, out_md: Path) -> None:
    out_tsv.parent.mkdir(parents=True, exist_ok=True)
    with out_tsv.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, delimiter="\t")
        w.writerow(["#", "route", "disposition", "clean_status", "write_count", "changed_tables", "unmodeled_rpcs", "nhan", "chi_tiet"])
        for r in results:
            w.writerow([
                r.row_num, r.route, r.disposition, "" if r.clean_status is None else r.clean_status,
                r.write_count, ",".join(r.changed_tables), ",".join(r.unmodeled_rpcs), r.label, r.detail,
            ])

    counts: dict[str, int] = {}
    for r in results:
        counts[r.label] = counts.get(r.label, 0) + 1
    lines = [
        "# Bảng đo mục 1210 (`D-1576`, `STAFF-WRITE-FAILS-2`)",
        "",
        f"Nguồn DB giả & máy chèn lỗi: `1054` @ `{SOURCE_1054_COMMIT}` (chưa ở `staging`).",
        f"Tổng số đường: **{len(results)}** (cột `#` `46–77` và `193–244` của `1164-bang-nhat-ky.md`).",
        "",
        "## Tổng hợp nhãn",
        "",
        "| Nhãn | Số đường |",
        "|---|---:|",
    ]
    for lbl in sorted(counts):
        lines.append(f"| {lbl} | {counts[lbl]} |")
    lines.extend([
        "",
        "## Chi tiết 84 đường",
        "",
        "| # | Đường | Phân loại | HTTP sạch | Số lệnh ghi | Bảng đổi | Nhãn | Chi tiết |",
        "|---:|---|---|---:|---:|---|---|---|",
    ])
    for r in results:
        lines.append(
            f"| {r.row_num} | `{r.route}` | {r.disposition} | "
            f"{'' if r.clean_status is None else r.clean_status} | {r.write_count} | "
            f"{', '.join(r.changed_tables) or '—'} | **{r.label}** | {r.detail or '—'} |"
        )
    out_md.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Mục 1210 staff write-failure measurement.")
    parser.add_argument("--self-test", action="store_true", help="Run mandatory self-tests only.")
    parser.add_argument("--out-tsv", type=Path, default=Path("/tmp/1210-bang.tsv"))
    parser.add_argument("--out-md", type=Path, default=Path("/tmp/1210-bang.md"))
    args = parser.parse_args(list(argv) if argv is not None else None)

    checks = run_self_tests()
    for name, ok, info in checks:
        print(f"SELF-TEST {name}: {'PASS' if ok else 'FAIL'} ({info})")
    if not all(ok for _, ok, _ in checks):
        return 1
    if args.self_test:
        return 0

    import tests.conftest  # noqa: F401, PLC0415
    import main as app_main  # noqa: PLC0415

    results = run_all_cases(app_main.app)
    write_outputs(results, args.out_tsv, args.out_md)
    digest = hashlib.sha256(args.out_tsv.read_bytes()).hexdigest()[:12]
    counts: dict[str, int] = {}
    for r in results:
        counts[r.label] = counts.get(r.label, 0) + 1
    print(f"TOTAL={len(results)} TSV_SHA={digest} COUNTS={json.dumps(counts, ensure_ascii=False, sort_keys=True)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
