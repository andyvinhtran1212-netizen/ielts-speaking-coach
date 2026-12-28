"""Behavioral tests for Mục 843 (D-1069) Commit 1:
- GET /sessions/{id} returns full_test_parts off the event loop for test_full with full_test_attempt_id
- _find_replayable_full_test_part stops comparing topic while keeping all other invariants
"""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import BackgroundTasks, HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from models.session_contracts import SessionDetailResponse  # noqa: E402
from routers import sessions as sessions_router  # noqa: E402


def _iso(hours: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=hours)).isoformat()


class _FakeTableQuery:
    def __init__(self, rows=None, exc=None, log=None, table_name=""):
        self._rows = rows
        self._exc = exc
        self._log = log
        self._table_name = table_name
        self._filters = []
        self._select = None

    def select(self, cols, *args, **kwargs):
        self._select = cols
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def order(self, *args, **kwargs):
        return self

    def limit(self, *args, **kwargs):
        return self

    def execute(self):
        if self._log is not None:
            self._log.append((self._table_name, self._select, list(self._filters)))
        if self._exc is not None:
            raise self._exc
        return SimpleNamespace(data=list(self._rows or []))


class _FakeSupabase:
    def __init__(self, tables: dict[str, list[_FakeTableQuery]]):
        self._tables = {k: list(v) for k, v in tables.items()}
        self.calls: list[tuple] = []

    def table(self, name: str):
        queue = self._tables.get(name, [])
        if not queue:
            raise AssertionError(f"Unexpected query on table {name}")
        q = queue.pop(0)
        q._log = self.calls
        q._table_name = name
        return q


def _base_session(**overrides):
    row = {
        "id": "s-p2",
        "user_id": "u-1",
        "mode": "test_full",
        "part": 2,
        "topic": "Describe a memorable trip",
        "status": "in_progress",
        "started_at": _iso(-2),
        "resume_expires_at": _iso(22),
        "full_test_attempt_id": "att-123",
        "overall_band": None,
        "sitting_id": None,
    }
    row.update(overrides)
    return row


def _call_get_session(fake_sb, session_id="s-p2", *, sealed=False):
    async def _run():
        bg = BackgroundTasks()
        with (
            patch.object(sessions_router, "supabase_admin", fake_sb),
            patch.object(
                sessions_router,
                "get_supabase_user",
                AsyncMock(return_value={"id": "u-1"}),
            ),
            patch.object(sessions_router, "attach_playback_urls", AsyncMock()),
            patch.object(
                sessions_router.retention_policy,
                "content_window",
                return_value=sessions_router.retention_policy.DEFAULT_WINDOW,
            ),
            patch("services.mock_exam_service.is_sealed", return_value=sealed),
            patch("services.mock_exam_service.redact_sealed_session_rows"),
            patch.object(sessions_router, "_class_task_state", return_value=None),
        ):
            return await sessions_router.get_session(
                session_id=session_id,
                background_tasks=bg,
                authorization="Bearer test-token",
            )

    return asyncio.run(_run())


def test_get_session_returns_all_full_test_parts_without_status_or_expiry_filter():
    raw_parts = [
        {
            "id": "s-p3",
            "part": 3,
            "status": "completed",
            "resume_expires_at": _iso(20),
            "topic": "SHOULD_NOT_LEAK",
            "overall_band": 7.5,
        },
        {
            "id": "s-p1",
            "part": 1,
            "status": "in_progress",
            "resume_expires_at": _iso(-1),  # expired! must still be returned
            "topic": "A|||B|||C",
            "overall_band": 6.0,
        },
        {
            "id": "s-p2",
            "part": 2,
            "status": "in_progress",
            "resume_expires_at": _iso(22),
            "topic": "Trip",
            "overall_band": None,
        },
    ]
    fake_sb = _FakeSupabase(
        {
            "sessions": [
                _FakeTableQuery(rows=[_base_session()]),
                _FakeTableQuery(rows=raw_parts),
            ],
            "questions": [_FakeTableQuery(rows=[])],
            "responses": [_FakeTableQuery(rows=[])],
        }
    )

    out = _call_get_session(fake_sb)
    validated = SessionDetailResponse.model_validate(out)

    assert validated.full_test_parts_lookup_failed is False
    assert [p.id for p in validated.full_test_parts] == ["s-p1", "s-p2", "s-p3"]
    assert [p.part for p in validated.full_test_parts] == [1, 2, 3]
    assert [p.status for p in validated.full_test_parts] == [
        "in_progress",
        "in_progress",
        "completed",
    ]
    assert validated.full_test_parts[0].resume_expires_at == raw_parts[1]["resume_expires_at"]
    for part_dict in (p.model_dump() for p in validated.full_test_parts):
        assert set(part_dict.keys()) == {"id", "part", "status", "resume_expires_at"}

    # Verify the second sessions query did NOT filter by status or resume_expires_at
    part_query = [c for c in fake_sb.calls if c[0] == "sessions"][1]
    assert part_query[1] == "id, part, status, resume_expires_at"
    assert part_query[2] == [
        ("eq", "user_id", "u-1"),
        ("eq", "full_test_attempt_id", "att-123"),
        ("eq", "mode", "test_full"),
    ]


def test_get_session_sealed_mock_keeps_safe_full_test_parts():
    raw_parts = [
        {"id": "m-p1", "part": 1, "status": "in_progress", "resume_expires_at": _iso(21)},
        {"id": "m-p2", "part": 2, "status": "in_progress", "resume_expires_at": _iso(22)},
    ]
    fake_sb = _FakeSupabase(
        {
            "sessions": [
                _FakeTableQuery(rows=[_base_session(id="m-p2", sitting_id="sit-1")]),
                _FakeTableQuery(rows=raw_parts),
            ],
            "questions": [_FakeTableQuery(rows=[])],
            "responses": [
                _FakeTableQuery(
                    rows=[
                        {
                            "id": "r-1",
                            "question_id": "q-1",
                            "transcript": "secret",
                            "band_fc": 7.0,
                        }
                    ]
                )
            ],
        }
    )

    out = _call_get_session(fake_sb, session_id="m-p2", sealed=True)
    assert out["results_sealed"] is True
    assert out["responses"] == []
    assert [p["id"] for p in out["full_test_parts"]] == ["m-p1", "m-p2"]
    for p in out["full_test_parts"]:
        assert set(p.keys()) == {"id", "part", "status", "resume_expires_at"}


def test_get_session_sets_lookup_failed_flag_on_db_error():
    fake_sb = _FakeSupabase(
        {
            "sessions": [
                _FakeTableQuery(rows=[_base_session()]),
                _FakeTableQuery(exc=RuntimeError("db down")),
            ],
            "questions": [_FakeTableQuery(rows=[])],
            "responses": [_FakeTableQuery(rows=[])],
        }
    )

    out = _call_get_session(fake_sb)
    validated = SessionDetailResponse.model_validate(out)
    assert validated.full_test_parts_lookup_failed is True
    assert validated.full_test_parts is None


@pytest.mark.parametrize(
    "overrides",
    [
        {"full_test_attempt_id": None},
        {"mode": "practice", "full_test_attempt_id": "att-123"},
        {"mode": "test_part", "full_test_attempt_id": "att-123"},
    ],
)
def test_get_session_skips_full_test_parts_query_when_not_applicable(overrides):
    fake_sb = _FakeSupabase(
        {
            "sessions": [_FakeTableQuery(rows=[_base_session(**overrides)])],
            "questions": [_FakeTableQuery(rows=[])],
            "responses": [_FakeTableQuery(rows=[])],
        }
    )

    out = _call_get_session(fake_sb)
    assert out["full_test_parts"] is None
    assert out["full_test_parts_lookup_failed"] is False
    assert len([c for c in fake_sb.calls if c[0] == "sessions"]) == 1


def test_get_session_loads_full_test_parts_via_asyncio_to_thread():
    called_via_thread = []
    real_to_thread = asyncio.to_thread

    async def spy_to_thread(fn, *args, **kwargs):
        called_via_thread.append(getattr(fn, "__name__", str(fn)))
        return await real_to_thread(fn, *args, **kwargs)

    fake_sb = _FakeSupabase(
        {
            "sessions": [
                _FakeTableQuery(rows=[_base_session()]),
                _FakeTableQuery(
                    rows=[
                        {
                            "id": "s-p1",
                            "part": 1,
                            "status": "in_progress",
                            "resume_expires_at": _iso(21),
                        }
                    ]
                ),
            ],
            "questions": [_FakeTableQuery(rows=[])],
            "responses": [_FakeTableQuery(rows=[])],
        }
    )

    async def _run():
        with (
            patch.object(sessions_router, "supabase_admin", fake_sb),
            patch.object(
                sessions_router,
                "get_supabase_user",
                AsyncMock(return_value={"id": "u-1"}),
            ),
            patch.object(sessions_router, "attach_playback_urls", AsyncMock()),
            patch.object(
                sessions_router.retention_policy,
                "content_window",
                return_value=sessions_router.retention_policy.DEFAULT_WINDOW,
            ),
            patch.object(sessions_router, "_class_task_state", return_value=None),
            patch.object(sessions_router.asyncio, "to_thread", side_effect=spy_to_thread),
        ):
            return await sessions_router.get_session(
                session_id="s-p2",
                background_tasks=BackgroundTasks(),
                authorization="Bearer test-token",
            )

    asyncio.run(_run())
    assert "_load_full_test_parts_sync" in called_via_thread


def _make_replay_body(**overrides):
    data = {
        "mode": "test_full",
        "part": 2,
        "topic": "Completely different topic",
        "sitting_id": None,
        "class_assignment_item_id": None,
    }
    data.update(overrides)
    return SimpleNamespace(**data)


def test_find_replayable_full_test_part_ignores_topic_mismatch():
    existing = _base_session(topic="Original saved Part 2 topic")
    fake_sb = _FakeSupabase({"sessions": [_FakeTableQuery(rows=[existing])]})
    with patch.object(sessions_router, "supabase_admin", fake_sb):
        found = sessions_router._find_replayable_full_test_part(
            "u-1", "att-123", _make_replay_body(topic="Work|||Study|||Hometown")
        )
    assert found is not None
    assert found["id"] == "s-p2"
    assert found["topic"] == "Original saved Part 2 topic"


@pytest.mark.parametrize(
    "existing_overrides,body_overrides,expected_status",
    [
        ({"status": "completed"}, {}, 410),
        ({"sitting_id": "sit-other"}, {"sitting_id": "sit-1"}, 409),
        (
            {"class_assignment_item_id": "item-1"},
            {"class_assignment_item_id": "item-2"},
            409,
        ),
        ({"resume_expires_at": _iso(-1)}, {}, 410),
    ],
)
def test_find_replayable_full_test_part_still_enforces_non_topic_guards(
    existing_overrides, body_overrides, expected_status
):
    existing = _base_session(**existing_overrides)
    fake_sb = _FakeSupabase({"sessions": [_FakeTableQuery(rows=[existing])]})
    with patch.object(sessions_router, "supabase_admin", fake_sb):
        with pytest.raises(HTTPException) as exc:
            sessions_router._find_replayable_full_test_part(
                "u-1", "att-123", _make_replay_body(**body_overrides)
            )
    assert exc.value.status_code == expected_status
