"""Mục 936 · D-1210 (WR-PROMPT-EDIT-IN-USE-1) tests for shared prompt-edit guard."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

from services.writing_prompt_guard import count_in_progress_for_prompt, prompt_content_changed

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_INSTR_AUTH = {"Authorization": "Bearer fake.instr.jwt"}
_INSTR_USER = {"id": "00000000-0000-0000-0000-00000000cccc", "role": "instructor"}
_PROMPT_ID = "00000000-0000-0000-0000-00000000bbbb"


# Columns that exist in the database: a select of any other column fails there.
_COLUMNS = {
    "writing_drafts": {
        "id", "assignment_id", "student_id", "draft_text", "word_count",
        "created_at", "updated_at", "paste_events",
    },
    "writing_self_practice_sessions": {
        "id", "student_id", "user_id", "prompt_id", "status", "draft_text", "word_count",
        "started_at", "submitted_at", "created_at", "updated_at",
    },
}


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.payload: dict | None = None
        self._range: tuple[int, int] | None = None

    def select(self, cols: str):
        known = _COLUMNS.get(self.table)
        unknown = {c.strip() for c in cols.split(",")} - known if known else set()
        if unknown:
            raise RuntimeError(f"column {self.table}.{sorted(unknown)} does not exist")
        self.op = "select"
        return self

    def update(self, payload: dict):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals: list):
        self.filters.append(("in", col, list(vals)))
        return self

    def order(self, _col: str, **_kwargs):
        return self

    def limit(self, n: int):
        self._range = (0, n - 1)
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            if kind == "eq" and str(row.get(col)) != str(val):
                return False
            if kind == "in" and row.get(col) not in val:
                return False
        return True

    def execute(self):
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"DB error on {self.table}")
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "update":
            self.db.updates.append((self.table, dict(self.payload or {})))
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self.payload or {})
                    updated.append(dict(row))
            return SimpleNamespace(data=updated)
        matched = [dict(r) for r in rows if self._matches(r)]
        if self._range is not None:
            start, end = self._range
            matched = matched[start : end + 1]
        return SimpleNamespace(data=matched)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], fail_tables: set[str] | None = None):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.fail_tables = fail_tables or set()
        self.updates: list[tuple[str, dict]] = []
        self.calls: list[str] = []

    def table(self, name: str) -> _FakeQuery:
        self.calls.append(name)
        return _FakeQuery(self, name)


def _client() -> TestClient:
    from main import app
    return TestClient(app)


def _base_prompt(**overrides) -> dict:
    row = {
        "id": _PROMPT_ID,
        "title": "Climate essay",
        "task_type": "task2",
        "prompt_text": "Original prompt text\nline two here.",
        "difficulty": "intermediate",
        "tags": ["environment"],
        "is_active": True,
        "exam_only": False,
        "prompt_image_url": None,
        "prompt_image_public_id": None,
        "prompt_image_analysis_public_id": None,
    }
    row.update(overrides)
    return row


# ── Unit tests for prompt_content_changed & paging ───────────────────


def test_prompt_content_changed_normalizes_crlf_and_image_switch():
    current = _base_prompt(
        task_type="task1_academic",
        prompt_text="Line 1\nLine 2 here.",
        prompt_image_url="https://cdn.example/signed/prompts/a.png?token=old",
        prompt_image_public_id="prompts/a.png",
    )
    assert prompt_content_changed(current, {"prompt_text": "Line 1\r\nLine 2 here."}) is False
    assert prompt_content_changed(current, {"title": "New title only"}) is False
    # The admin form sends the text trimmed.
    assert prompt_content_changed({**current, "prompt_text": "Line 1\nLine 2 here.\n"}, {"prompt_text": "Line 1\nLine 2 here."}) is False
    assert prompt_content_changed(current, {"prompt_text": "Line 1\nChanged line."}) is True
    # Switching task1_academic -> task2 clears image implicitly, counts as changed
    assert prompt_content_changed(current, {"task_type": "task2"}) is True


def test_count_in_progress_pages_past_1000_rows():
    assignments = [
        {"id": f"a-{i}", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-20T01:00:00Z", "updated_at": "2026-12-20T02:00:00Z"}
        for i in range(1005)
    ]
    sp_rows = [
        {"id": f"s-{i}", "prompt_id": _PROMPT_ID, "status": "submitting", "draft_text": "essay words", "updated_at": "2026-12-21T03:00:00Z", "created_at": "2026-12-21T01:00:00Z"}
        for i in range(3)
    ] + [
        {"id": "s-empty", "prompt_id": _PROMPT_ID, "status": "in_progress", "draft_text": "   ", "updated_at": "2026-12-24T03:00:00Z", "created_at": "2026-12-24T01:00:00Z"},
    ]
    db = _FakeDB({
        "writing_assignments": assignments,
        "writing_drafts": [],
        "writing_self_practice_sessions": sp_rows,
    })
    counts = count_in_progress_for_prompt(db, _PROMPT_ID)
    assert counts["assigned"] == 1005
    assert counts["self_practice"] == 3
    assert counts["last_saved_at"] == "2026-12-21T03:00:00Z"


def test_last_saved_at_is_the_draft_clock_not_the_assignment_row():
    db = _FakeDB({
        "writing_assignments": [
            {"id": "a-1", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-20T01:00:00Z", "updated_at": "2026-12-25T02:00:00Z"},
            {"id": "a-2", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-24T01:00:00Z", "updated_at": "2026-12-25T03:00:00Z"},
        ],
        "writing_drafts": [
            {"assignment_id": "a-1", "draft_text": "Some words", "updated_at": "2026-12-20T01:30:00Z"},
        ],
        "writing_self_practice_sessions": [],
    })
    assert count_in_progress_for_prompt(db, _PROMPT_ID) == {
        "assigned": 2, "self_practice": 0, "last_saved_at": "2026-12-20T01:30:00Z",
    }


# ── Admin route (/admin/writing/prompts/{id}) ────────────────────────


def test_admin_edit_text_with_active_draft_returns_409_without_write_or_ai():
    db = _FakeDB({
        "writing_prompts": [_base_prompt()],
        "writing_assignments": [
            {"id": "a-1", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-20T00:00:00Z", "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_drafts": [],
        "writing_self_practice_sessions": [
            {"id": "s-1", "prompt_id": _PROMPT_ID, "status": "in_progress", "draft_text": "My draft essay", "updated_at": "2026-12-23T08:00:00Z", "created_at": "2026-12-23T07:00:00Z"},
            {"id": "s-empty", "prompt_id": _PROMPT_ID, "status": "in_progress", "draft_text": "", "updated_at": "2026-12-24T08:00:00Z", "created_at": "2026-12-24T07:00:00Z"},
            {"id": "s-done", "prompt_id": _PROMPT_ID, "status": "submitted", "draft_text": "Finished essay", "updated_at": "2026-12-24T09:00:00Z", "created_at": "2026-12-24T07:00:00Z"},
        ],
    })
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
        patch("routers.admin_writing_prompts._maybe_trigger_analysis") as trigger_ai,
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Updated prompt text with enough length."},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail["code"] == "prompt_in_use"
    assert detail["assigned"] == 1
    assert detail["self_practice"] == 1
    assert detail["last_saved_at"] == "2026-12-23T08:00:00Z"
    assert db.updates == []
    trigger_ai.assert_not_called()


def test_admin_edit_with_confirm_in_progress_saves_and_strips_field():
    db = _FakeDB({
        "writing_prompts": [_base_prompt()],
        "writing_assignments": [
            {"id": "a-1", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-20T00:00:00Z", "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_drafts": [],
        "writing_self_practice_sessions": [],
    })
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Updated prompt text with enough length.", "confirm_in_progress": True},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert len(db.updates) == 1
    _, written = db.updates[0]
    assert "confirm_in_progress" not in written
    assert written["prompt_text"] == "Updated prompt text with enough length."


def test_admin_edit_same_text_crlf_and_pending_unopened_skip_prompt():
    db = _FakeDB({
        "writing_prompts": [_base_prompt()],
        "writing_assignments": [
            {"id": "a-pending", "prompt_id": _PROMPT_ID, "status": "pending", "started_at": None, "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_drafts": [
            {"assignment_id": "a-pending", "draft_text": "   ", "word_count": 0, "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_self_practice_sessions": [],
    })
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r_same = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Original prompt text\r\nline two here."},
            headers=_ADMIN_AUTH,
        )
        assert r_same.status_code == 200
        assert "writing_assignments" not in db.calls

        r_pending = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Brand new prompt text for unopened pending."},
            headers=_ADMIN_AUTH,
        )
        assert r_pending.status_code == 200


def test_admin_edit_returns_503_when_count_query_fails():
    db = _FakeDB(
        {"writing_prompts": [_base_prompt()]},
        fail_tables={"writing_self_practice_sessions"},
    )
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Updated prompt text with enough length."},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 503
    assert db.updates == []


# ── Instructor route (/instructor/prompts/{id}) ──────────────────────


def test_instructor_not_owned_returns_404_before_counting():
    instr_db = _FakeDB({"writing_prompts": []})
    admin_db = _FakeDB({
        "writing_assignments": [
            {"id": "a-1", "prompt_id": _PROMPT_ID, "status": "in_progress", "started_at": "2026-12-20T00:00:00Z", "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_drafts": [],
        "writing_self_practice_sessions": [],
    })
    with (
        patch("routers.instructor.require_instructor", new=AsyncMock(return_value=_INSTR_USER)),
        patch("routers.instructor.instructor_db", return_value=instr_db),
        patch("routers.instructor.supabase_admin", admin_db),
    ):
        r = _client().patch(
            f"/instructor/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Trying to edit someone else's prompt."},
            headers=_INSTR_AUTH,
        )
    assert r.status_code == 404
    assert r.json()["detail"] == "Không tìm thấy."
    assert admin_db.calls == []


def test_instructor_owned_returns_409_then_200_with_confirm_not_in_whitelist():
    instr_db = _FakeDB({"writing_prompts": [_base_prompt()]})
    admin_db = _FakeDB({
        "writing_assignments": [
            {"id": "a-1", "prompt_id": _PROMPT_ID, "status": "pending", "started_at": None, "updated_at": "2026-12-22T10:00:00Z"},
        ],
        "writing_drafts": [
            {"assignment_id": "a-1", "draft_text": "Draft started", "word_count": 2, "updated_at": "2026-12-23T11:00:00Z"},
        ],
        "writing_self_practice_sessions": [],
    })
    with (
        patch("routers.instructor.require_instructor", new=AsyncMock(return_value=_INSTR_USER)),
        patch("routers.instructor.instructor_db", return_value=instr_db),
        patch("routers.instructor.supabase_admin", admin_db),
    ):
        r_block = _client().patch(
            f"/instructor/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Edited instructor prompt text."},
            headers=_INSTR_AUTH,
        )
        assert r_block.status_code == 409
        assert r_block.json()["detail"]["code"] == "prompt_in_use"
        assert r_block.json()["detail"]["assigned"] == 1
        assert instr_db.updates == []

        # String "false" must NOT bypass the guard
        r_false_str = _client().patch(
            f"/instructor/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Edited instructor prompt text.", "confirm_in_progress": "false"},
            headers=_INSTR_AUTH,
        )
        assert r_false_str.status_code == 409

        r_ok = _client().patch(
            f"/instructor/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Edited instructor prompt text.", "confirm_in_progress": True},
            headers=_INSTR_AUTH,
        )
        assert r_ok.status_code == 200
        assert len(instr_db.updates) == 1
        _, written = instr_db.updates[0]
        assert "confirm_in_progress" not in written
        assert written["prompt_text"] == "Edited instructor prompt text."


def test_936_in_use_check_runs_on_1260_retry_attempt():
    import uuid
    from fastapi import HTTPException
    from routers import admin_writing_prompts as awp
    from services import writing_prompt_guard

    pid = _PROMPT_ID
    state = {"reads": 0, "updates": 0, "guard_calls": 0}

    class _RetryRes:
        def __init__(self, data):
            self.data = data

    class _RetryQ:
        def __init__(self, table):
            self._table = table
            self._op = "select"

        def select(self, *_a):
            self._op = "select"
            return self

        def update(self, _payload):
            self._op = "update"
            return self

        def eq(self, *_a):
            return self

        def is_(self, *_a):
            return self

        def limit(self, *_a):
            return self

        def execute(self):
            if self._table != "writing_prompts":
                return _RetryRes([])
            if self._op == "select":
                state["reads"] += 1
                return _RetryRes([{
                    "id": pid,
                    "task_type": "task2",
                    "prompt_text": "Original text",
                    "prompt_image_url": None,
                    "prompt_image_public_id": None,
                    "prompt_image_analysis_public_id": None,
                    "updated_at": f"2026-12-29T00:00:0{state['reads']}+00:00",
                }])
            state["updates"] += 1
            # Simulate an unrelated concurrent write winning attempt 0.
            return _RetryRes([])

    class _RetryDB:
        def table(self, name):
            return _RetryQ(name)

    def _fake_guard(_db, _pid, _current, _patch, *, confirm_in_progress=False):
        state["guard_calls"] += 1
        assert confirm_in_progress is False
        # Learner starts using the prompt right before the retry attempt.
        if state["guard_calls"] == 2:
            raise HTTPException(409, {"code": "prompt_in_use", "assigned": 1})

    body = awp.PromptUpdate(prompt_text="Edited text", expected_prompt_text="Original text")
    with patch.object(awp, "supabase_admin", _RetryDB()), \
         patch.object(writing_prompt_guard, "check_prompt_edit_in_use", side_effect=_fake_guard):
        with pytest.raises(HTTPException) as exc:
            awp._update_prompt_sync(uuid.UUID(pid), body, {"id": "admin-1"}, [])

    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "prompt_in_use"
    assert state["updates"] == 1
    assert state["guard_calls"] == 2
