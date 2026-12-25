"""Mục 941 · D-1215 (ADMIN-IMAGE-UNLINK-ONLY-1): DELETE map/diagram image only unlinks metadata."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_EX_ID = "00000000-0000-0000-0000-00000000e111"
_Q_ID = "00000000-0000-0000-0000-00000000d222"


class _FakeStorageBucket:
    def __init__(self, log: list[tuple[str, list[str]]], name: str):
        self._log = log
        self._name = name

    def remove(self, paths: list[str]):
        self._log.append((self._name, list(paths)))
        raise AssertionError("DELETE image route must NOT call storage.remove()")


class _FakeStorage:
    def __init__(self):
        self.removed: list[tuple[str, list[str]]] = []

    def from_(self, bucket: str) -> _FakeStorageBucket:
        return _FakeStorageBucket(self.removed, bucket)


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload: dict | None = None
        self.eq_id: str | None = None

    def select(self, _cols: str):
        self.op = "select"
        return self

    def update(self, payload: dict):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val: str):
        if col == "id":
            self.eq_id = str(val)
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        if self.op == "update":
            if self.db.fail_update:
                raise RuntimeError("immutable content package trigger (mig 295)")
            if self.db.update_returns_empty:
                return SimpleNamespace(data=[])
            row = self.db.rows.get(self.eq_id)
            if not row:
                return SimpleNamespace(data=[])
            row.update(self.payload or {})
            return SimpleNamespace(data=[dict(row)])
        row = self.db.rows.get(self.eq_id)
        return SimpleNamespace(data=[dict(row)] if row else [])


class _FakeDB:
    def __init__(self, rows: dict[str, dict], *, fail_update: bool = False, update_returns_empty: bool = False):
        self.rows = {k: dict(v) for k, v in rows.items()}
        self.fail_update = fail_update
        self.update_returns_empty = update_returns_empty
        self.storage = _FakeStorage()

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _client() -> TestClient:
    from main import app
    return TestClient(app, raise_server_exceptions=False)


# ── Listening: DELETE /admin/listening/exercises/{id}/map-image ──────


def test_listening_delete_map_image_unlinks_only_and_keeps_other_fields():
    db = _FakeDB({
        _EX_ID: {
            "id": _EX_ID,
            "payload": {
                "title": "Park map",
                "map_image_storage_path": "tests/t1/maps/ex1.png",
                "map_image_size_bytes": 1234,
                "map_image_model": "img-model",
                "map_image_prompt": "draw map",
                "map_image_prompt_source": "manual",
                "map_image_generated_at": "2026-12-01T00:00:00Z",
                "map_image_source": "manual_upload",
                "map_image_uploaded_at": "2026-12-01T00:00:00Z",
                "map_image_uploaded_by": _ADMIN_USER["id"],
            },
        }
    })
    with (
        patch("routers.listening.admin_audit.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.listening.admin_audit.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/listening/exercises/{_EX_ID}/map-image", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert r.json() == {"deleted": True, "had_image": True}
    assert db.storage.removed == []
    assert db.rows[_EX_ID]["payload"] == {"title": "Park map"}


def test_listening_delete_map_image_update_error_keeps_path():
    orig_payload = {
        "title": "Park map",
        "map_image_storage_path": "tests/t1/maps/ex1.png",
    }
    db = _FakeDB({_EX_ID: {"id": _EX_ID, "payload": dict(orig_payload)}}, fail_update=True)
    with (
        patch("routers.listening.admin_audit.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.listening.admin_audit.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/listening/exercises/{_EX_ID}/map-image", headers=_ADMIN_AUTH)
    assert r.status_code == 500
    assert db.storage.removed == []
    assert db.rows[_EX_ID]["payload"] == orig_payload


def test_listening_delete_map_image_update_empty_returns_404():
    db = _FakeDB(
        {_EX_ID: {"id": _EX_ID, "payload": {"map_image_storage_path": "tests/t1/maps/ex1.png"}}},
        update_returns_empty=True,
    )
    with (
        patch("routers.listening.admin_audit.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.listening.admin_audit.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/listening/exercises/{_EX_ID}/map-image", headers=_ADMIN_AUTH)
    assert r.status_code == 404
    assert db.storage.removed == []


def test_listening_delete_map_image_when_no_image_present():
    db = _FakeDB({_EX_ID: {"id": _EX_ID, "payload": {"title": "No map yet"}}})
    with (
        patch("routers.listening.admin_audit.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.listening.admin_audit.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/listening/exercises/{_EX_ID}/map-image", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert r.json() == {"deleted": True, "had_image": False}
    assert db.storage.removed == []


# ── Reading: DELETE /admin/reading/questions/{id}/diagram-image ──────


def test_reading_delete_diagram_image_unlinks_only_and_keeps_template_fields():
    db = _FakeDB({
        _Q_ID: {
            "id": _Q_ID,
            "question_type": "diagram_label_completion",
            "payload": {
                "stem": "Label the diagram.",
                "template": {
                    "summary_text": "Keep me intact",
                    "image_storage_path": "tests/r1/diagrams/q1.png",
                    "image_size_bytes": 4567,
                    "image_format": "png",
                    "image_source": "manual_upload",
                    "image_uploaded_at": "2026-12-01T00:00:00Z",
                    "image_uploaded_by": _ADMIN_USER["id"],
                },
            },
        }
    })
    with (
        patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_reading.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/reading/questions/{_Q_ID}/diagram-image", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert r.json() == {"question_id": _Q_ID, "deleted": True}
    assert db.storage.removed == []
    assert db.rows[_Q_ID]["payload"] == {
        "stem": "Label the diagram.",
        "template": {"summary_text": "Keep me intact"},
    }


def test_reading_delete_diagram_image_update_error_keeps_path():
    orig_payload = {
        "template": {
            "summary_text": "Keep me",
            "image_storage_path": "tests/r1/diagrams/q1.png",
        }
    }
    db = _FakeDB(
        {_Q_ID: {"id": _Q_ID, "question_type": "diagram_label_completion", "payload": {"template": dict(orig_payload["template"])}}},
        fail_update=True,
    )
    with (
        patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_reading.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/reading/questions/{_Q_ID}/diagram-image", headers=_ADMIN_AUTH)
    assert r.status_code == 500
    assert db.storage.removed == []
    assert db.rows[_Q_ID]["payload"] == orig_payload


def test_reading_delete_diagram_image_update_empty_returns_404():
    db = _FakeDB(
        {_Q_ID: {"id": _Q_ID, "question_type": "diagram_label_completion", "payload": {"template": {"image_storage_path": "tests/r1/diagrams/q1.png"}}}},
        update_returns_empty=True,
    )
    with (
        patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_reading.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/reading/questions/{_Q_ID}/diagram-image", headers=_ADMIN_AUTH)
    assert r.status_code == 404
    assert db.storage.removed == []


def test_reading_delete_diagram_image_when_no_image_present():
    db = _FakeDB({
        _Q_ID: {"id": _Q_ID, "question_type": "diagram_label_completion", "payload": {"template": {"summary_text": "Only text"}}},
    })
    with (
        patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)),
        patch("routers.admin_reading.supabase_admin", db),
    ):
        r = _client().delete(f"/admin/reading/questions/{_Q_ID}/diagram-image", headers=_ADMIN_AUTH)
    assert r.status_code == 200
    assert r.json() == {"question_id": _Q_ID, "deleted": False}
    assert db.storage.removed == []
