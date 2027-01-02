"""Behavioral tests for Mục 1260 Commit 3: text-checked CAS on long text fields.

Covers:
  • PATCH /admin/writing/prompts/{id}  (expected_prompt_text)
  • PATCH /admin/writing/tips/{id}     (expected_body_markdown)

No real DB, network, or source-reading regexes (TESTPOLICY-0057).
"""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_PROMPT_ID = "00000000-0000-0000-0000-00000000bbbb"
_TIP_ID = "00000000-0000-0000-0000-00000000cccc"
_CONFLICT_MSG = (
    "Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới."
)


def _client() -> TestClient:
    from main import app

    return TestClient(app)


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str, mode: str, payload=None):
        self.db = db
        self.table = table
        self.mode = mode
        self.payload = payload
        self.filters: list[tuple[str, str, object]] = []

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        self.db.filter_log.append((self.table, self.mode, "eq", col, val))
        return self

    def is_(self, col: str, val: object):
        self.filters.append(("is", col, val))
        self.db.filter_log.append((self.table, self.mode, "is", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, list(vals)))
        self.db.filter_log.append((self.table, self.mode, "in", col, list(vals)))
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, *_a, **_kw):
        return self

    def limit(self, _n: int):
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "is" and val == "null" and row.get(col) is not None:
                return False
            if op == "in" and row.get(col) not in val:
                return False
        return True

    def execute(self):
        rows = self.db.rows.get(self.table, [])
        if self.mode == "select":
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            return SimpleNamespace(data=matched)
        if self.mode == "update":
            if self.db.before_update is not None:
                self.db.before_update(self.db, self.table, self.filters)
            self.db.update_calls += 1
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(deepcopy(self.payload))
                    # Simulate Postgres update_updated_at_column() trigger.
                    self.db.clock += 1
                    row["updated_at"] = f"2026-12-28T00:00:{self.db.clock:02d}+00:00"
                    updated.append(deepcopy(row))
            return SimpleNamespace(data=updated)
        raise AssertionError(f"Unsupported mode: {self.mode}")


class _FakeTable:
    def __init__(self, db: "_FakeDB", name: str):
        self.db = db
        self.name = name

    def select(self, _cols: str):
        return _FakeQuery(self.db, self.name, "select")

    def update(self, payload: dict):
        return _FakeQuery(self.db, self.name, "update", payload)


class _FakeDB:
    def __init__(self, rows: dict[str, list[dict]], before_update=None):
        self.rows = deepcopy(rows)
        self.before_update = before_update
        self.filter_log: list[tuple[str, str, str, str, object]] = []
        self.update_calls = 0
        self.clock = 10

    def table(self, name: str):
        return _FakeTable(self, name)


def _prompt_row(**overrides) -> dict:
    base = {
        "id": _PROMPT_ID,
        "title": "Climate Essay",
        "task_type": "task2",
        "prompt_text": "Original long prompt text about climate policy and economic trade-offs.",
        "difficulty": "intermediate",
        "tags": ["environment"],
        "prompt_image_url": None,
        "prompt_image_public_id": None,
        "prompt_image_analysis_public_id": None,
        "is_active": True,
        "exam_only": False,
        "updated_at": "2026-12-28T00:00:01+00:00",
    }
    base.update(overrides)
    return base


def _tip_row(**overrides) -> dict:
    base = {
        "id": _TIP_ID,
        "title": "Mở bài Task 2",
        "slug": "mo-bai-task-2",
        "body_markdown": "# Mở bài\n\nNội dung gốc của mẹo viết Task 2.",
        "task_type": "task_2",
        "content_type": "tip",
        "category": "structure",
        "published": False,
        "display_order": 1,
        "type_data": {},
        "updated_at": "2026-12-28T00:00:01+00:00",
    }
    base.update(overrides)
    return base


# ── Writing Prompts CAS ──────────────────────────────────────────────


def test_prompt_cas_rejects_concurrent_text_edit_with_409():
    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text="Edited by someone else.")]})
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_text": "My new prompt text draft.",
                "expected_prompt_text": "Original prompt text when I opened the dialog.",
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.rows["writing_prompts"][0]["prompt_text"] == "Edited by someone else."
    assert db.update_calls == 0
    assert all(col != "prompt_text" for _, _, _, col, _ in db.filter_log)


def test_prompt_cas_retries_when_updated_at_bumped_without_text_change():
    original_text = "Original long prompt text about climate policy and economic trade-offs."

    def bump_timestamp_only(fake_db: _FakeDB, table: str, _filters):
        if fake_db.update_calls == 0:
            # Simulate image analysis completing between SELECT and UPDATE.
            fake_db.rows[table][0]["updated_at"] = "2026-12-28T00:00:09+00:00"

    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text=original_text)]}, before_update=bump_timestamp_only)
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_text": "My updated prompt text after concurrent analysis.",
                "expected_prompt_text": original_text,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.update_calls == 2, "Expected 1st CAS miss on bumped updated_at and 2nd retry success"
    assert db.rows["writing_prompts"][0]["prompt_text"] == "My updated prompt text after concurrent analysis."
    assert ("writing_prompts", "update", "eq", "updated_at", "2026-12-28T00:00:01+00:00") in db.filter_log
    assert ("writing_prompts", "update", "eq", "updated_at", "2026-12-28T00:00:09+00:00") in db.filter_log
    assert all(col != "prompt_text" for _, _, _, col, _ in db.filter_log)


def test_prompt_cas_stops_after_two_zero_row_attempts_with_409():
    original_text = "Original long prompt text about climate policy and economic trade-offs."

    def always_bump(fake_db: _FakeDB, table: str, _filters):
        fake_db.rows[table][0]["updated_at"] = f"2026-12-28T00:01:{fake_db.update_calls:02d}+00:00"

    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text=original_text)]}, before_update=always_bump)
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_text": "Attempted prompt text update.",
                "expected_prompt_text": original_text,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.update_calls == 2
    assert db.rows["writing_prompts"][0]["prompt_text"] == original_text


def test_prompt_cas_allows_legacy_patch_without_expected_prompt_text():
    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text="Existing text.")]})
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "Legacy client update text."},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.update_calls == 1
    assert db.rows["writing_prompts"][0]["prompt_text"] == "Legacy client update text."
    assert all(col != "updated_at" for _, _, _, col, _ in db.filter_log)


def test_prompt_cas_does_not_overwrite_when_concurrent_race_changes_text():
    original_text = "Original long prompt text about climate policy and economic trade-offs."

    def concurrent_text_writer(fake_db: _FakeDB, table: str, _filters):
        if fake_db.update_calls == 0:
            fake_db.rows[table][0]["prompt_text"] = "Concurrent admin text edit."
            fake_db.rows[table][0]["updated_at"] = "2026-12-28T00:00:55+00:00"

    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text=original_text)]}, before_update=concurrent_text_writer)
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_text": "My conflicting prompt text edit.",
                "expected_prompt_text": original_text,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.rows["writing_prompts"][0]["prompt_text"] == "Concurrent admin text edit."
    assert db.update_calls == 1


def test_prompt_cas_ignores_blank_edges_the_admin_page_trims():
    text = "Original long prompt text about climate policy and economic trade-offs."
    db = _FakeDB({"writing_prompts": [_prompt_row(prompt_text=f"\n{text}\n\n")]})
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={"prompt_text": "My new prompt text draft.", "expected_prompt_text": text},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.rows["writing_prompts"][0]["prompt_text"] == "My new prompt text draft."


def test_prompt_retry_never_replaces_a_chart_changed_in_between():
    text = "Original long prompt text about climate policy and economic trade-offs."

    def concurrent_chart(fake_db: _FakeDB, table: str, _filters):
        if fake_db.update_calls == 0:
            fake_db.rows[table][0].update(
                prompt_image_url="writing-prompts/other.png",
                prompt_image_public_id="writing-prompts/other.png",
                updated_at="2026-12-28T00:00:55+00:00",
            )

    row = _prompt_row(
        task_type="task1_academic",
        prompt_text=text,
        prompt_image_url="writing-prompts/old.png",
        prompt_image_public_id="writing-prompts/old.png",
    )
    db = _FakeDB({"writing_prompts": [row]}, before_update=concurrent_chart)
    with (
        patch("routers.admin_writing_prompts.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_prompts.supabase_admin", db),
        patch("routers.admin_writing_prompts._maybe_trigger_analysis"),
    ):
        r = _client().patch(
            f"/admin/writing/prompts/{_PROMPT_ID}",
            json={
                "prompt_text": "My new prompt text draft.",
                "expected_prompt_text": text,
                "prompt_image_url": "writing-prompts/mine.png",
                "prompt_image_public_id": "writing-prompts/mine.png",
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert db.rows["writing_prompts"][0]["prompt_image_public_id"] == "writing-prompts/other.png"
    assert db.rows["writing_prompts"][0]["prompt_text"] == text


# ── Writing Tips CAS ─────────────────────────────────────────────────


def test_tip_cas_rejects_concurrent_body_edit_with_409():
    db = _FakeDB({"writing_tips": [_tip_row(body_markdown="# Đã được sửa ở tab khác")]})
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={
                "body_markdown": "# Bản sửa của tôi",
                "expected_body_markdown": "# Mở bài\n\nNội dung gốc của mẹo viết Task 2.",
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.rows["writing_tips"][0]["body_markdown"] == "# Đã được sửa ở tab khác"
    assert db.update_calls == 0
    assert all(col != "body_markdown" for _, _, _, col, _ in db.filter_log)


def test_tip_cas_retries_when_published_toggle_bumps_updated_at():
    original_md = "# Mở bài\n\nNội dung gốc của mẹo viết Task 2."

    def toggle_published(fake_db: _FakeDB, table: str, _filters):
        if fake_db.update_calls == 0:
            # Simulate publish/unpublish bumping updated_at while body_markdown stays identical.
            fake_db.rows[table][0]["published"] = True
            fake_db.rows[table][0]["updated_at"] = "2026-12-28T00:00:09+00:00"

    db = _FakeDB({"writing_tips": [_tip_row(body_markdown=original_md)]}, before_update=toggle_published)
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={
                "body_markdown": "# Mở bài mới\n\nĐã bổ sung ví dụ.",
                "expected_body_markdown": original_md,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.update_calls == 2, "Expected 1st CAS miss on bumped updated_at and 2nd retry success"
    assert db.rows["writing_tips"][0]["body_markdown"] == "# Mở bài mới\n\nĐã bổ sung ví dụ."
    assert db.rows["writing_tips"][0]["published"] is True
    assert ("writing_tips", "update", "eq", "updated_at", "2026-12-28T00:00:01+00:00") in db.filter_log
    assert ("writing_tips", "update", "eq", "updated_at", "2026-12-28T00:00:09+00:00") in db.filter_log
    assert all(col != "body_markdown" for _, _, _, col, _ in db.filter_log)


def test_tip_cas_stops_after_two_zero_row_attempts_with_409():
    original_md = "# Mở bài\n\nNội dung gốc của mẹo viết Task 2."

    def always_bump(fake_db: _FakeDB, table: str, _filters):
        fake_db.rows[table][0]["updated_at"] = f"2026-12-28T00:02:{fake_db.update_calls:02d}+00:00"

    db = _FakeDB({"writing_tips": [_tip_row(body_markdown=original_md)]}, before_update=always_bump)
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={
                "body_markdown": "# Bản sửa không ghi đè được",
                "expected_body_markdown": original_md,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.update_calls == 2
    assert db.rows["writing_tips"][0]["body_markdown"] == original_md


def test_tip_cas_allows_legacy_patch_without_expected_body_markdown():
    db = _FakeDB({"writing_tips": [_tip_row(body_markdown="# Cũ")]})
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={"body_markdown": "# Legacy update"},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.update_calls == 1
    assert db.rows["writing_tips"][0]["body_markdown"] == "# Legacy update"
    assert all(col != "updated_at" for _, _, _, col, _ in db.filter_log)


def test_tip_cas_does_not_overwrite_when_concurrent_race_changes_body():
    original_md = "# Mở bài\n\nNội dung gốc của mẹo viết Task 2."

    def concurrent_body_writer(fake_db: _FakeDB, table: str, _filters):
        if fake_db.update_calls == 0:
            fake_db.rows[table][0]["body_markdown"] = "# Người khác vừa lưu"
            fake_db.rows[table][0]["updated_at"] = "2026-12-28T00:00:55+00:00"

    db = _FakeDB({"writing_tips": [_tip_row(body_markdown=original_md)]}, before_update=concurrent_body_writer)
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={
                "body_markdown": "# Bản sửa của tôi",
                "expected_body_markdown": original_md,
            },
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 409
    assert r.json()["detail"] == _CONFLICT_MSG
    assert db.rows["writing_tips"][0]["body_markdown"] == "# Người khác vừa lưu"
    assert db.update_calls == 1


def test_tip_cas_ignores_blank_edges_the_admin_page_trims():
    body = "# Mở bài\n\nNội dung gốc của mẹo viết Task 2."
    db = _FakeDB({"writing_tips": [_tip_row(body_markdown=f"\n{body}\n")]})
    with (
        patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_writing_tips.supabase_admin", db),
    ):
        r = _client().patch(
            f"/admin/writing/tips/{_TIP_ID}",
            json={"body_markdown": "# Bản sửa của tôi", "expected_body_markdown": body},
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200
    assert db.rows["writing_tips"][0]["body_markdown"] == "# Bản sửa của tôi"
