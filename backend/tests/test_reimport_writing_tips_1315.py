"""Mục 1315 PR 1 (REIMPORT-HIDES-LIVE-CONTENT-1, D-1742): writing tips re-import."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_HIDE_WARNING = "Bài này đang mở cho học viên. Lưu tệp này sẽ ẩn bài."
_LOOKUP_WARNING = "Chưa kiểm được bài này đang mở hay ẩn."


def _client() -> TestClient:
    from main import app
    return TestClient(app)


class _FakeTipsQuery:
    def __init__(self, db: "_FakeTipsDB"):
        self._db = db
        self._op = "select"
        self._payload = None
        self._eq: dict[str, object] = {}

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val: object):
        self._eq[col] = val
        return self

    def limit(self, *_a):
        return self

    def execute(self):
        if self._op == "select":
            if self._db.fail_select:
                raise RuntimeError("db read failed")
            rows = [dict(r) for r in self._db.rows if all(r.get(k) == v for k, v in self._eq.items())]
            return SimpleNamespace(data=rows)
        if self._op == "insert":
            self._db.writes.append(("insert", dict(self._payload)))
            row = {"id": "new-tip-id", **self._payload}
            self._db.rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "update":
            self._db.writes.append(("update", dict(self._payload)))
            if self._db.on_before_update is not None:
                self._db.on_before_update(self._db)
            if self._db.update_returns_empty:
                return SimpleNamespace(data=[])
            updated = []
            for r in self._db.rows:
                if all(r.get(k) == v for k, v in self._eq.items()):
                    r.update(self._payload)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)
        raise AssertionError(f"unexpected op {self._op}")


class _FakeTipsDB:
    def __init__(self, rows: list[dict] | None = None):
        self.rows = [dict(r) for r in (rows or [])]
        self.writes: list[tuple[str, dict]] = []
        self.fail_select = False
        self.update_returns_empty = False
        self.on_before_update = None

    def table(self, name: str):
        assert name == "writing_tips"
        return _FakeTipsQuery(self)


def _upload(db: _FakeTipsDB, md: str, *, dry_run: bool):
    files = {"file": ("tip.md", md.encode("utf-8"), "text/markdown")}
    with patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_tips.supabase_admin", db):
        return _client().post(
            f"/admin/writing/content/import?dry_run={'true' if dry_run else 'false'}",
            files=files,
            headers=_ADMIN_AUTH,
        )


def _md(extra_lines: str = "", slug: str = "live-tip") -> str:
    return (
        "---\n"
        "content_type: tip\n"
        "title: Mẹo viết đã cập nhật\n"
        f"slug: {slug}\n"
        "task_type: task_2\n"
        f"{extra_lines}"
        "---\n"
        "Nội dung mới.\n"
    )


def test_reimport_omitting_published_and_order_preserves_live_tip_and_omits_keys():
    db = _FakeTipsDB([{"id": "tip-1", "slug": "live-tip", "published": True, "display_order": 7}])

    dry = _upload(db, _md(), dry_run=True)
    assert dry.status_code == 200
    d_body = dry.json()
    assert d_body["parsed_data"]["published"] is True
    assert d_body["parsed_data"]["display_order"] == 7
    assert d_body["warnings"] == []
    assert db.writes == []

    res = _upload(db, _md(), dry_run=False)
    assert res.status_code == 200
    body = res.json()
    assert body["action"] == "updated"
    assert body["parsed_data"]["published"] is True
    assert body["parsed_data"]["display_order"] == 7
    assert db.writes[0][0] == "update"
    assert "published" not in db.writes[0][1]
    assert "display_order" not in db.writes[0][1]


def test_reimport_omitting_published_keeps_hidden_tip_hidden():
    db = _FakeTipsDB([{"id": "tip-2", "slug": "live-tip", "published": False, "display_order": 3}])
    res = _upload(db, _md(), dry_run=False)
    assert res.status_code == 200
    assert res.json()["parsed_data"]["published"] is False
    assert "published" not in db.writes[0][1]
    assert db.rows[0]["published"] is False


def test_reimport_blank_published_and_order_treated_as_missing():
    db = _FakeTipsDB([{"id": "tip-3", "slug": "live-tip", "published": True, "display_order": 7}])
    res = _upload(db, _md("published:\ndisplay_order:\n"), dry_run=False)
    assert res.status_code == 200
    assert "published" not in db.writes[0][1]
    assert "display_order" not in db.writes[0][1]
    assert res.json()["parsed_data"]["published"] is True
    assert res.json()["parsed_data"]["display_order"] == 7


@pytest.mark.parametrize("blank", ["", '""', "''", '"   "', '"\\t"'])
def test_reimport_blank_order_keeps_the_live_order_in_preview_and_save(blank):
    db = _FakeTipsDB([{"id": "tip-1", "slug": "live-tip", "published": True, "display_order": 7}])
    md = _md(f"display_order: {blank}\n")

    dry = _upload(db, md, dry_run=True).json()
    assert dry["validation_errors"] == []
    assert dry["parsed_data"]["display_order"] == 7

    saved = _upload(db, md, dry_run=False).json()
    assert saved["action"] == "updated"
    assert saved["parsed_data"]["display_order"] == 7
    assert "display_order" not in db.writes[0][1]


@pytest.mark.parametrize("zero", ["0", '"0"'])
def test_reimport_written_zero_still_sets_zero(zero):
    db = _FakeTipsDB([{"id": "tip-1", "slug": "live-tip", "published": True, "display_order": 7}])
    md = _md(f"display_order: {zero}\n")

    assert _upload(db, md, dry_run=True).json()["parsed_data"]["display_order"] == 0
    assert _upload(db, md, dry_run=False).json()["parsed_data"]["display_order"] == 0
    assert db.writes[0][1]["display_order"] == 0


def test_import_blank_order_on_a_new_tip_is_zero():
    db = _FakeTipsDB([])
    saved = _upload(db, _md('display_order: ""\n', slug="new-tip"), dry_run=False).json()
    assert saved["action"] == "created"
    assert db.writes[0][1]["display_order"] == 0


def test_reimport_explicit_true_false_and_zero():
    db = _FakeTipsDB([{"id": "tip-4", "slug": "live-tip", "published": False, "display_order": 7}])
    r_open = _upload(db, _md("published: true\n"), dry_run=False)
    assert r_open.status_code == 200
    assert r_open.json()["parsed_data"]["published"] is True
    assert db.writes[-1][1]["published"] is True

    dry_hide = _upload(db, _md("published: false\ndisplay_order: 0\n"), dry_run=True)
    assert dry_hide.status_code == 200
    assert dry_hide.json()["parsed_data"]["published"] is False
    assert dry_hide.json()["parsed_data"]["display_order"] == 0
    assert _HIDE_WARNING in dry_hide.json()["warnings"]

    r_hide = _upload(db, _md("published: false\ndisplay_order: 0\n"), dry_run=False)
    assert r_hide.status_code == 200
    assert db.writes[-1][1]["published"] is False
    assert db.writes[-1][1]["display_order"] == 0
    assert r_hide.json()["parsed_data"]["published"] is False
    assert r_hide.json()["parsed_data"]["display_order"] == 0


def test_reimport_new_slug_defaults_hidden_and_order_zero():
    db = _FakeTipsDB([])
    res = _upload(db, _md(slug="brand-new-tip"), dry_run=False)
    assert res.status_code == 200
    assert res.json()["action"] == "created"
    assert db.writes[0][0] == "insert"
    assert db.writes[0][1]["published"] is False
    assert db.writes[0][1]["display_order"] == 0


def test_reimport_dry_run_lookup_error_warns_commit_lookup_error_returns_500():
    db = _FakeTipsDB([{"id": "tip-5", "slug": "live-tip", "published": True, "display_order": 7}])
    db.fail_select = True

    dry = _upload(db, _md(), dry_run=True)
    assert dry.status_code == 200
    assert _LOOKUP_WARNING in dry.json()["warnings"]
    assert db.writes == []

    commit = _upload(db, _md(), dry_run=False)
    assert commit.status_code == 500
    assert db.writes == []


def test_reimport_zero_rows_updated_returns_error_not_updated():
    db = _FakeTipsDB([{"id": "tip-6", "slug": "live-tip", "published": True, "display_order": 7}])
    db.update_returns_empty = True
    res = _upload(db, _md(), dry_run=False)
    assert res.status_code == 404


def test_reimport_concurrent_toggle_between_select_and_update_is_not_clobbered():
    db = _FakeTipsDB([{"id": "tip-7", "slug": "live-tip", "published": True, "display_order": 7}])

    def _hide_concurrently(state: _FakeTipsDB):
        state.rows[0]["published"] = False
        state.rows[0]["display_order"] = 12

    db.on_before_update = _hide_concurrently
    res = _upload(db, _md(), dry_run=False)
    assert res.status_code == 200
    assert "published" not in db.writes[0][1]
    assert "display_order" not in db.writes[0][1]
    assert db.rows[0]["published"] is False
    assert db.rows[0]["display_order"] == 12
    assert res.json()["parsed_data"]["published"] is False
    assert res.json()["parsed_data"]["display_order"] == 12
