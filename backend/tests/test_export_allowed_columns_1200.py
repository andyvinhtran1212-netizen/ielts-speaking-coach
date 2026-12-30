"""Tests for 1200 (D-1561): gói tải dữ liệu: danh sách cột theo spec 0100."""
from __future__ import annotations

import asyncio
import io
import json
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from services import account_export as exp  # noqa: E402


NOW = datetime(2026, 12, 27, 4, 0, 0, tzinfo=timezone.utc)


def _sample_data() -> dict[str, list[dict]]:
    return {
        "users.id": [
            {
                "id": "u1",
                "email": "learner@example.test",
                "role": "student",
                "display_name": "Learner One",
                "avatar_url": "https://example.test/avatar.png",
                "is_active": True,
                "target_band": 7.0,
                "exam_date": "2027-03-01",
                "self_level": "intermediate",
                "preferred_topics": ["education"],
                "weekly_goal": 5,
                "timezone": "Asia/Ho_Chi_Minh",
                "notification_email": True,
                "onboarding_completed": True,
                "joined_at": "2026-09-01T00:00:00Z",
                "created_at": "2026-09-01T00:00:00Z",
                "first_activated_at": "2026-09-02T00:00:00Z",
                "extra_unlisted_user_col": "SENTINEL_USER_A",
                "synthetic_future_col": "SENTINEL_USER_B",
            }
        ],
        "mock_exam_sittings.user_id": [
            {
                "id": "sit-rel",
                "mock_exam_id": "exam-1",
                "user_id": "u1",
                "status": "released",
                "sealed": False,
                "lrw_started_at": "2026-12-01T01:00:00Z",
                "listening_started_at": "2026-12-01T01:00:00Z",
                "listening_submitted_at": "2026-12-01T01:35:00Z",
                "reading_started_at": "2026-12-01T01:40:00Z",
                "reading_submitted_at": "2026-12-01T02:40:00Z",
                "writing_started_at": "2026-12-01T02:45:00Z",
                "writing_submitted_at": "2026-12-01T03:45:00Z",
                "speaking_completed_at": "2026-12-01T04:00:00Z",
                "listening_attempt_id": "la-1",
                "reading_attempt_id": "ra-1",
                "essay_task1_id": "e1",
                "essay_task2_id": "e2",
                "speaking_session_ids": ["sp-1"],
                "assigned_skills": ["listening", "reading", "writing", "speaking"],
                "retake_open_from": None,
                "retake_open_until": None,
                "writing_not_applicable_at": None,
                "writing_submission": {
                    "task1": {
                        "text": "Chart summary.",
                        "word_count": 165,
                        "submitted_at": "2026-12-01T03:10:00Z",
                        "extra_task1_key": "SENTINEL_SUB_1",
                    },
                    "task2": {
                        "text": "Essay body.",
                        "word_count": 265,
                        "submitted_at": "2026-12-01T03:45:00Z",
                        "extra_task2_key": "SENTINEL_SUB_2",
                    },
                    "extra_task_key": "SENTINEL_SUB_3",
                },
                "created_at": "2026-12-01T00:50:00Z",
                "updated_at": "2026-12-02T00:00:00Z",
                "extra_unlisted_sitting_col": "SENTINEL_SIT_A",
            }
        ],
        "writing_self_practice_sessions.user_id": [
            {
                "id": "ws-1",
                "student_id": "stu-1",
                "user_id": "u1",
                "prompt_id": "p-1",
                "status": "submitted",
                "draft_text": "My draft essay.",
                "word_count": 250,
                "elapsed_seconds": 1800,
                "started_at": "2026-12-10T01:00:00Z",
                "submitted_at": "2026-12-10T01:30:00Z",
                "essay_id": "e-10",
                "created_at": "2026-12-10T01:00:00Z",
                "updated_at": "2026-12-10T01:30:00Z",
                "extra_unlisted_ws_col": "SENTINEL_WS_A",
            }
        ],
    }


def _zip_text(blob: bytes) -> str:
    parts: list[str] = []
    with zipfile.ZipFile(io.BytesIO(blob), "r") as zf:
        for name in zf.namelist():
            if name.endswith(".json") or name.endswith(".txt"):
                parts.append(zf.read(name).decode("utf-8", errors="ignore"))
    return "\n".join(parts)


def test_allowed_columns_strip_unlisted_and_keep_allowed_in_zip():
    data = _sample_data()
    left_out = exp.filter_allowed_columns_for_export(data)

    assert left_out == [
        {"part": "profile", "reason": "internal_notes"},
        {"part": "mock_exam", "reason": "internal_notes"},
        {"part": "writing", "reason": "internal_notes"},
    ]

    blob = exp.build_zip(data, {}, {}, left_out, now=NOW, max_bytes=10 * 1024 * 1024)
    text = _zip_text(blob)
    for sentinel in (
        "SENTINEL_USER_A",
        "SENTINEL_USER_B",
        "SENTINEL_SIT_A",
        "SENTINEL_SUB_1",
        "SENTINEL_SUB_2",
        "SENTINEL_SUB_3",
        "SENTINEL_WS_A",
    ):
        assert sentinel not in text

    # Allowed values preserved verbatim.
    u = data["users.id"][0]
    assert u["avatar_url"] == "https://example.test/avatar.png"
    assert u["is_active"] is True
    assert u["display_name"] == "Learner One"

    s = data["mock_exam_sittings.user_id"][0]
    assert s["lrw_started_at"] == "2026-12-01T01:00:00Z"
    assert s["writing_submission"] == {
        "task1": {
            "text": "Chart summary.",
            "word_count": 165,
            "submitted_at": "2026-12-01T03:10:00Z",
        },
        "task2": {
            "text": "Essay body.",
            "word_count": 265,
            "submitted_at": "2026-12-01T03:45:00Z",
        },
    }

    w = data["writing_self_practice_sessions.user_id"][0]
    assert w["draft_text"] == "My draft essay."
    assert w["word_count"] == 250

    # Manifest must not leak column names.
    with zipfile.ZipFile(io.BytesIO(blob), "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
    manifest_str = json.dumps(manifest)
    assert "extra_unlisted_user_col" not in manifest_str
    assert "extra_unlisted_sitting_col" not in manifest_str
    assert "extra_unlisted_ws_col" not in manifest_str


def test_writing_submission_null_or_non_dict_and_missing_tables():
    data = {
        "mock_exam_sittings.user_id": [
            {"id": "s1", "status": "released", "writing_submission": None},
            {"id": "s2", "status": "released", "writing_submission": "not-a-dict"},
        ]
    }
    left_out = exp.filter_allowed_columns_for_export(data)
    assert data["mock_exam_sittings.user_id"][0]["writing_submission"] is None
    assert data["mock_exam_sittings.user_id"][1]["writing_submission"] is None
    assert left_out == [{"part": "mock_exam", "reason": "internal_notes"}]

    # Empty / absent tables must not error.
    assert exp.filter_allowed_columns_for_export({}) == []


def test_users_missing_optional_columns_do_not_error():
    data = {"users.id": [{"id": "u2", "email": "a@example.test"}]}
    assert exp.filter_allowed_columns_for_export(data) == []
    assert data["users.id"][0] == {"id": "u2", "email": "a@example.test"}


def test_run_one_filters_after_partition_and_keeps_released_sitting_and_void_label():
    data = _sample_data()
    data["mock_exam_sittings.user_id"].append({
        "id": "sit-void",
        "mock_exam_id": "exam-1",
        "user_id": "u1",
        "status": "void",
        "sealed": False,
        "extra_unlisted_sitting_col": "SENTINEL_VOID",
    })
    uploaded: dict[str, bytes] = {}

    class _Storage:
        def list_prefix(self, _bucket, _prefix):
            return []

        def upload(self, _bucket, path, blob, _ct):
            uploaded[path] = blob

        def remove(self, _bucket, _paths):
            pass

    claim = SimpleNamespace(
        id="exp-1",
        user_id="u1",
        path="exports/u1/exp-1.zip",
    )

    async def _claim(*_a, **_k):
        return claim

    async def _collect_rows(*_a, **_k):
        return data, []

    async def _speaking_pdfs(*_a, **_k):
        return {}, []

    async def _collect_recordings(*_a, **_k):
        return {}, []

    async def _renew(*_a, **_k):
        return True

    async def _complete(*_a, **_k):
        return NOW

    async def _send_letter(*_a, **_k):
        return None

    with patch.object(exp, "claim_next", _claim), \
         patch.object(exp, "collect_rows", _collect_rows), \
         patch.object(exp, "speaking_pdfs", _speaking_pdfs), \
         patch.object(exp, "collect_recordings", _collect_recordings), \
         patch.object(exp, "renew", _renew), \
         patch.object(exp, "complete", _complete), \
         patch.object(exp, "_send_ready_letter", _send_letter):
        state = asyncio.run(
            exp.run_one(
                object(),
                owner="w1",
                storage=_Storage(),
                lease_seconds=60,
                max_bytes=10 * 1024 * 1024,
                link_days=7,
                now=NOW,
            )
        )

    assert state == "ready"
    blob = uploaded["exports/u1/exp-1.zip"]
    text = _zip_text(blob)
    # Released sitting remains in ZIP.
    assert "sit-rel" in text
    assert "Chart summary." in text
    # Void sitting keeps its void label/entry.
    assert "sit-void" in text
    # Unlisted columns do not appear anywhere in the ZIP.
    for sentinel in ("SENTINEL_USER_A", "SENTINEL_SIT_A", "SENTINEL_SUB_1", "SENTINEL_WS_A", "SENTINEL_VOID"):
        assert sentinel not in text
