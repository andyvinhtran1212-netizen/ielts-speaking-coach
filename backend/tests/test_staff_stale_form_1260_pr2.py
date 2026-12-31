"""1260 PR 2 Commit 3 · STAFF-STALE-FORM-1 (D-1652) — class lesson CAS tests.

Covers ``body_md`` and ``attachments`` text-checked CAS in
``backend/routers/admin_class_lessons.py`` without Postgres.
"""

from __future__ import annotations

import asyncio
import copy
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin_class_lessons as mod


_CONFLICT = "Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới."


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.payload = None
        self.filters: list[tuple[str, object]] = []
        self.limit_n: int | None = None

    def select(self, *_args):
        return self

    def update(self, payload: dict):
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val: object):
        self.filters.append((col, val))
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        rows = self.db.tables[self.table]
        matched = [
            r for r in rows
            if all(r.get(col) == val for col, val in self.filters)
        ]
        if self.payload is not None:
            self.db.updates.append({
                "table": self.table,
                "payload": dict(self.payload),
                "filters": list(self.filters),
            })
            if self.db.on_update_hook is not None:
                hook = self.db.on_update_hook
                self.db.on_update_hook = None
                hook(self.db)
                matched = [
                    r for r in rows
                    if all(r.get(col) == val for col, val in self.filters)
                ]
            if not matched:
                return _Resp([])
            out = []
            for row in matched:
                row.update(self.payload)
                out.append(copy.deepcopy(row))
            return _Resp(out)
        if self.limit_n is not None:
            matched = matched[: self.limit_n]
        return _Resp([copy.deepcopy(r) for r in matched])


class _FakeDB:
    def __init__(self, lesson: dict, *, on_update_hook=None):
        self.tables = {
            "cohorts": [{"id": "c-1", "archived_at": None, "is_active": True}],
            "class_lessons": [copy.deepcopy(lesson)],
        }
        self.updates: list[dict] = []
        self.on_update_hook = on_update_hook

    def table(self, name: str):
        return _Query(self, name)


def _lesson(**over):
    row = {
        "id": "l-1",
        "cohort_id": "c-1",
        "title": "Buổi 1",
        "body_md": "Bản gốc",
        "attachments": [{"label": "Slide", "url": "https://example.com/a.pdf"}],
        "is_published": True,
        "updated_at": "2026-12-28T01:00:00+00:00",
    }
    row.update(over)
    return row


def _patch(monkeypatch, db: _FakeDB, body: dict):
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    return asyncio.run(
        mod.update_lesson("c-1", "l-1", mod.LessonPatch(**body), authorization="Bearer x")
    )


def test_body_md_matching_baseline_saves_with_server_updated_at_cas(monkeypatch):
    db = _FakeDB(_lesson())
    out = _patch(monkeypatch, db, {
        "body_md": "Bản mới",
        "expected_body_md": "  Bản gốc  ",
    })
    assert out["body_md"] == "Bản mới"
    assert len(db.updates) == 1
    assert ("updated_at", "2026-12-28T01:00:00+00:00") in db.updates[0]["filters"]
    assert "expected_body_md" not in db.updates[0]["payload"]


def test_body_md_modified_elsewhere_returns_409_without_update(monkeypatch):
    db = _FakeDB(_lesson(body_md="Bản của người khác"))
    with pytest.raises(HTTPException) as exc:
        _patch(monkeypatch, db, {
            "body_md": "Bản của thẻ cũ",
            "expected_body_md": "Bản gốc",
        })
    assert exc.value.status_code == 409
    assert exc.value.detail == _CONFLICT
    assert db.updates == []
    assert db.tables["class_lessons"][0]["body_md"] == "Bản của người khác"


def test_empty_body_md_filled_elsewhere_returns_409(monkeypatch):
    db = _FakeDB(_lesson(body_md="Nội dung vừa thêm"))
    with pytest.raises(HTTPException) as exc:
        _patch(monkeypatch, db, {
            "body_md": "Nội dung thẻ cũ",
            "expected_body_md": None,
        })
    assert exc.value.status_code == 409
    assert exc.value.detail == _CONFLICT
    assert db.updates == []


def test_body_md_without_expected_field_still_saves_legacy_style(monkeypatch):
    db = _FakeDB(_lesson(body_md="Bản cũ bất kỳ"))
    out = _patch(monkeypatch, db, {"body_md": "Ghi từ script"})
    assert out["body_md"] == "Ghi từ script"
    assert len(db.updates) == 1
    assert not any(col == "updated_at" for col, _ in db.updates[0]["filters"])


def test_publish_toggle_race_retries_once_and_succeeds_when_body_unchanged(monkeypatch):
    def _flip_publish(d: _FakeDB):
        d.tables["class_lessons"][0]["is_published"] = False
        d.tables["class_lessons"][0]["updated_at"] = "2026-12-28T01:00:05+00:00"

    db = _FakeDB(_lesson(), on_update_hook=_flip_publish)
    out = _patch(monkeypatch, db, {
        "body_md": "Bản mới",
        "expected_body_md": "Bản gốc",
    })
    assert out["body_md"] == "Bản mới"
    assert out["is_published"] is False
    assert len(db.updates) == 2
    assert ("updated_at", "2026-12-28T01:00:00+00:00") in db.updates[0]["filters"]
    assert ("updated_at", "2026-12-28T01:00:05+00:00") in db.updates[1]["filters"]


def test_second_concurrent_body_change_during_retry_returns_409(monkeypatch):
    def _other_edits_body(d: _FakeDB):
        d.tables["class_lessons"][0]["body_md"] = "Người khác vừa lưu"
        d.tables["class_lessons"][0]["updated_at"] = "2026-12-28T01:00:05+00:00"

    db = _FakeDB(_lesson(), on_update_hook=_other_edits_body)
    with pytest.raises(HTTPException) as exc:
        _patch(monkeypatch, db, {
            "body_md": "Thẻ cũ lưu",
            "expected_body_md": "Bản gốc",
        })
    assert exc.value.status_code == 409
    assert exc.value.detail == _CONFLICT
    assert db.tables["class_lessons"][0]["body_md"] == "Người khác vừa lưu"


def test_attachments_conflict_returns_409_and_keeps_other_attachment(monkeypatch):
    other_list = [
        {"label": "Slide", "url": "https://example.com/a.pdf"},
        {"label": "Bản của nơi khác", "url": "https://example.com/other.pdf"},
    ]
    db = _FakeDB(_lesson(attachments=other_list))
    with pytest.raises(HTTPException) as exc:
        _patch(monkeypatch, db, {
            "attachments": [
                {"label": "Slide", "url": "https://example.com/a.pdf"},
                {"label": "Bản của thẻ cũ", "url": "https://example.com/stale.pdf"},
            ],
            "expected_attachments": [
                {"label": "Slide", "url": "https://example.com/a.pdf"},
            ],
        })
    assert exc.value.status_code == 409
    assert exc.value.detail == _CONFLICT
    assert db.updates == []
    assert db.tables["class_lessons"][0]["attachments"] == other_list


def test_attachments_matching_baseline_saves_with_cas(monkeypatch):
    db = _FakeDB(_lesson())
    next_list = [
        {"label": "Slide", "url": "https://example.com/a.pdf"},
        {"label": "Handout", "url": "https://example.com/b.pdf"},
    ]
    out = _patch(monkeypatch, db, {
        "attachments": next_list,
        "expected_attachments": [{"label": " Slide ", "url": " https://example.com/a.pdf "}],
    })
    assert out["attachments"] == next_list
    assert len(db.updates) == 1
    assert ("updated_at", "2026-12-28T01:00:00+00:00") in db.updates[0]["filters"]


def test_only_expected_fields_without_updates_returns_400(monkeypatch):
    db = _FakeDB(_lesson())
    with pytest.raises(HTTPException) as exc:
        _patch(monkeypatch, db, {"expected_body_md": "Bản gốc"})
    assert exc.value.status_code == 400
    assert db.updates == []


def _patch_http(monkeypatch, db: _FakeDB, body: dict):
    """Through the real route, so request validation runs too."""
    from fastapi.testclient import TestClient
    import main

    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    return TestClient(main.app).patch(
        "/admin/cohorts/c-1/lessons/l-1", json=body, headers={"Authorization": "Bearer x"},
    )


@pytest.mark.parametrize("old_url", ["www.example.com/old", "ftp://example.com/old", "https://example.com/" + "a" * 2100])
def test_old_attachment_that_fails_todays_rules_can_still_be_removed(monkeypatch, old_url):
    old = [{"label": "Bản cũ", "url": old_url}, {"label": "Slide", "url": "https://example.com/a.pdf"}]
    db = _FakeDB(_lesson(attachments=old))
    res = _patch_http(monkeypatch, db, {"attachments": old[1:], "expected_attachments": old})
    assert res.status_code == 200, res.text
    assert db.tables["class_lessons"][0]["attachments"] == old[1:]


def test_new_attachment_still_must_be_a_web_link(monkeypatch):
    db = _FakeDB(_lesson())
    res = _patch_http(monkeypatch, db, {
        "attachments": [{"label": "Xấu", "url": "www.example.com"}], "expected_attachments": [],
    })
    assert res.status_code == 422
    assert db.updates == []


def test_very_long_lesson_body_can_still_be_edited(monkeypatch):
    long_body = "a" * 100_001
    db = _FakeDB(_lesson(body_md=long_body))
    res = _patch_http(monkeypatch, db, {"body_md": "Ngắn lại", "expected_body_md": long_body})
    assert res.status_code == 200, res.text
    assert db.tables["class_lessons"][0]["body_md"] == "Ngắn lại"
