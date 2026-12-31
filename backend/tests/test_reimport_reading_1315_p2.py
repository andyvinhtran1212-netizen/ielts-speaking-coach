"""Mục 1315 PR 2 (D-1742): L1/L2 Reading status preservation, metadata merge CAS, and display_order check."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient

from services.content_import_service import (
    parse_markdown_with_frontmatter,
    validate_content,
)


_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_HIDE_WARNING = "Bài này đang mở cho học viên. Lưu tệp này sẽ ẩn bài."
_ARCHIVED_MSG = "Mã này là bài đã cất. Hãy dùng mã khác."
_CAS_MSG = "Bài này vừa được sửa ở nơi khác. Xem trước lại rồi lưu."


def _client() -> TestClient:
    from main import app
    return TestClient(app)


class _FakeReadingQuery:
    def __init__(self, db: "_FakeReadingDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._eq: dict[str, object] = {}
        self._is_null: list[str] = []

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col: str, val: object):
        self._eq[col] = val
        return self

    def in_(self, col: str, vals):
        return self

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._is_null.append(col)
        return self

    def limit(self, *_a):
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, start: int, end: int):
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self._eq.items():
            if row.get(col) != val:
                return False
        for col in self._is_null:
            if row.get(col) is not None:
                return False
        return True

    def execute(self):
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            return SimpleNamespace(data=[dict(r) for r in rows if self._matches(r)])
        if self._op == "insert":
            self._db.writes.append((self._table, "insert", self._payload))
            if isinstance(self._payload, list):
                out = []
                for item in self._payload:
                    row = {"id": f"new-{len(rows) + 1}", **item}
                    rows.append(row)
                    out.append(dict(row))
                return SimpleNamespace(data=out)
            row = {"id": f"new-{len(rows) + 1}", "updated_at": "2026-12-29T01:00:00Z", **self._payload}
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "update":
            if self._table == "reading_passages" and self._db.on_before_update is not None:
                self._db.on_before_update(self._db)
            self._db.writes.append((self._table, "update", dict(self._payload), dict(self._eq)))
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    r["updated_at"] = "2026-12-29T02:00:00Z"
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)
        if self._op == "delete":
            self._db.writes.append((self._table, "delete", dict(self._eq)))
            kept = [r for r in rows if not self._matches(r)]
            self._db.tables[self._table] = kept
            return SimpleNamespace(data=[])
        raise AssertionError(f"unexpected op {self._op}")


class _FakeReadingDB:
    def __init__(self, passages: list[dict] | None = None):
        self.tables: dict[str, list[dict]] = {
            "reading_passages": [dict(p) for p in (passages or [])],
            "reading_tests": [],
            "reading_questions": [],
        }
        self.writes: list[tuple] = []
        self.on_before_update = None

    def table(self, name: str):
        return _FakeReadingQuery(self, name)


def _passage_md(content_type: str = "reading_passage_l1", extra: str = "", slug: str = "p-1315") -> str:
    skill = "skill_focus: skimming\n" if content_type == "reading_skill_exercise" else ""
    return (
        "---\n"
        f"content_type: {content_type}\n"
        "title: Sample Reading Passage\n"
        f"slug: {slug}\n"
        f"{skill}"
        f"{extra}"
        "---\n"
        "This is a sample passage body for testing re-import.\n"
    )


def _upload(db: _FakeReadingDB, md: str, *, dry_run: bool):
    files = {"file": ("passage.md", md.encode("utf-8"), "text/markdown")}
    with patch("routers.admin_reading.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_reading.supabase_admin", db):
        return _client().post(
            f"/admin/reading/content/import?dry_run={'true' if dry_run else 'false'}",
            files=files,
            headers=_ADMIN_AUTH,
        )


@pytest.mark.parametrize("content_type", ["reading_passage_l1", "reading_skill_exercise"])
def test_l1_l2_omitted_and_blank_published_preserve_live_status(content_type):
    db = _FakeReadingDB([{
        "id": "p-1", "slug": "p-1315", "test_id": None, "status": "published",
        "title": "Old", "body_markdown": "Old body", "metadata": {"custom": 1},
        "updated_at": "2026-12-29T00:00:00Z",
    }])

    # dry-run preserves live published=True and existing dup warning with zero writes
    dry = _upload(db, _passage_md(content_type), dry_run=True)
    assert dry.status_code == 200
    d_body = dry.json()
    assert d_body["parsed_data"]["published"] is True
    assert any("đã có (status=published), nhập sẽ ghi đè bài này." in w for w in d_body["warnings"])
    assert db.writes == []

    # commit omits status from UPDATE payload so DB stays published
    res = _upload(db, _passage_md(content_type), dry_run=False)
    assert res.status_code == 200
    assert res.json()["action"] == "updated"
    assert res.json()["parsed_data"]["published"] is True
    upd = next(w for w in db.writes if w[0] == "reading_passages" and w[1] == "update")
    assert "status" not in upd[2]
    assert "metadata" not in upd[2]
    assert db.tables["reading_passages"][0]["status"] == "published"

    # blank published: behaves identically to omitted
    db.writes.clear()
    res_blank = _upload(db, _passage_md(content_type, "published:\n"), dry_run=False)
    assert res_blank.status_code == 200
    upd_blank = next(w for w in db.writes if w[0] == "reading_passages" and w[1] == "update")
    assert "status" not in upd_blank[2]
    assert db.tables["reading_passages"][0]["status"] == "published"


@pytest.mark.parametrize("content_type", ["reading_passage_l1", "reading_skill_exercise"])
def test_l1_l2_explicit_false_warns_and_hides_and_new_defaults_draft(content_type):
    db = _FakeReadingDB([{
        "id": "p-1", "slug": "p-1315", "test_id": None, "status": "published",
        "title": "Old", "body_markdown": "Old body", "metadata": None,
        "updated_at": "2026-12-29T00:00:00Z",
    }])
    dry = _upload(db, _passage_md(content_type, "published: false\n"), dry_run=True)
    assert dry.status_code == 200
    assert dry.json()["parsed_data"]["published"] is False
    assert _HIDE_WARNING in dry.json()["warnings"]

    commit = _upload(db, _passage_md(content_type, "published: false\n"), dry_run=False)
    assert commit.status_code == 200
    assert commit.json()["parsed_data"]["published"] is False
    assert db.tables["reading_passages"][0]["status"] == "draft"

    # new passage omitting published defaults to draft
    new_res = _upload(db, _passage_md(content_type, slug="brand-new-p"), dry_run=False)
    assert new_res.status_code == 200
    assert new_res.json()["action"] == "created"
    assert new_res.json()["parsed_data"]["published"] is False
    created = next(p for p in db.tables["reading_passages"] if p["slug"] == "brand-new-p")
    assert created["status"] == "draft"


def test_archived_passage_with_missing_published_returns_409_no_write():
    db = _FakeReadingDB([{
        "id": "p-arch", "slug": "p-1315", "test_id": None, "status": "archived",
        "title": "Archived", "body_markdown": "Old", "metadata": {"k": "v"},
        "updated_at": "2026-12-29T00:00:00Z",
    }])
    res = _upload(db, _passage_md(), dry_run=False)
    assert res.status_code == 409
    assert res.json()["detail"] == _ARCHIVED_MSG
    assert db.writes == []


def test_metadata_merge_preserves_other_section_and_custom_keys():
    grammar = [{"point": "Present perfect", "example": "I have lived here."}]
    db = _FakeReadingDB([{
        "id": "p-1", "slug": "p-1315", "test_id": None, "status": "published",
        "title": "Old", "body_markdown": "Old body",
        "metadata": {"grammar_focus": grammar, "keep_me": "yes"},
        "updated_at": "2026-12-29T00:00:00Z",
    }])

    # File carries translation_vi only -> grammar_focus & keep_me preserved
    r1 = _upload(db, _passage_md(extra='translation_vi: "Bản dịch tiếng Việt"\n'), dry_run=False)
    assert r1.status_code == 200
    meta1 = db.tables["reading_passages"][0]["metadata"]
    assert meta1 == {"translation_vi": "Bản dịch tiếng Việt", "grammar_focus": grammar, "keep_me": "yes"}

    # File carries grammar_focus only -> translation_vi & keep_me preserved
    new_grammar = [{"point": "Passive", "example": "It was built."}]
    r2 = _upload(
        db,
        _passage_md(extra='grammar_focus:\n  - point: Passive\n    example: It was built.\n'),
        dry_run=False,
    )
    assert r2.status_code == 200
    meta2 = db.tables["reading_passages"][0]["metadata"]
    assert meta2 == {"translation_vi": "Bản dịch tiếng Việt", "grammar_focus": new_grammar, "keep_me": "yes"}

    # Passage with metadata=None imports cleanly
    db_none = _FakeReadingDB([{
        "id": "p-none", "slug": "p-none", "test_id": None, "status": "draft",
        "title": "Old", "body_markdown": "Old", "metadata": None,
        "updated_at": "2026-12-29T00:00:00Z",
    }])
    r3 = _upload(db_none, _passage_md(extra='translation_vi: "Xin chào"\n', slug="p-none"), dry_run=False)
    assert r3.status_code == 200
    assert db_none.tables["reading_passages"][0]["metadata"] == {"translation_vi": "Xin chào"}


def test_metadata_concurrent_edit_returns_409_and_does_not_touch_questions():
    db = _FakeReadingDB([{
        "id": "p-1", "slug": "p-1315", "test_id": None, "status": "published",
        "title": "Old", "body_markdown": "Old",
        "metadata": {"grammar_focus": [{"point": "Old", "example": "e"}]},
        "updated_at": "2026-12-29T00:00:00Z",
    }])

    def _concurrent_grammar_edit(state: _FakeReadingDB):
        state.tables["reading_passages"][0]["metadata"] = {"grammar_focus": [{"point": "New", "example": "e2"}]}
        state.tables["reading_passages"][0]["updated_at"] = "2026-12-29T00:05:00Z"

    db.on_before_update = _concurrent_grammar_edit
    res = _upload(db, _passage_md(extra='translation_vi: "Bản dịch"\n'), dry_run=False)
    assert res.status_code == 409
    assert res.json()["detail"] == _CAS_MSG
    assert db.tables["reading_passages"][0]["metadata"] == {"grammar_focus": [{"point": "New", "example": "e2"}]}
    assert all(w[0] != "reading_questions" for w in db.writes)


def test_display_order_validation_rejects_non_int_and_accepts_blank_int_and_numeric_str():
    base = "---\ncontent_type: tip\ntitle: Test tip\ntask_type: task_2\n{extra}---\nBody.\n"

    bad = validate_content(parse_markdown_with_frontmatter(base.format(extra="display_order: abc\n")))
    assert bad == [{"field": "display_order", "message": "display_order phải là số nguyên; nhận 'abc'."}]

    bad_bool = validate_content(parse_markdown_with_frontmatter(base.format(extra="display_order: true\n")))
    assert bad_bool and bad_bool[0]["field"] == "display_order"

    bad_float = validate_content(parse_markdown_with_frontmatter(base.format(extra="display_order: 1.5\n")))
    assert bad_float and bad_float[0]["field"] == "display_order"

    for ok in ("", "display_order:\n", "display_order: 0\n", "display_order: 7\n", 'display_order: "7"\n'):
        assert validate_content(parse_markdown_with_frontmatter(base.format(extra=ok))) == []

    parsed_str = parse_markdown_with_frontmatter(base.format(extra='display_order: "7"\n'))
    assert parsed_str.display_order == 7

    # Writing tips route rejects display_order: abc on BOTH preview and commit with 0 writes
    db_tips = SimpleNamespace(writes=[])

    class _TipTbl:
        def select(self, *_a): return self
        def eq(self, *_a): return self
        def limit(self, *_a): return self
        def insert(self, p): db_tips.writes.append(p); return self
        def update(self, p): db_tips.writes.append(p); return self
        def execute(self): return SimpleNamespace(data=[])

    db_tips.table = lambda _n: _TipTbl()
    md_bad = base.format(extra="display_order: abc\n")
    with patch("routers.admin_writing_tips.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing_tips.supabase_admin", db_tips):
        for dry in ("true", "false"):
            r = _client().post(
                f"/admin/writing/content/import?dry_run={dry}",
                files={"file": ("t.md", md_bad.encode("utf-8"), "text/markdown")},
                headers=_ADMIN_AUTH,
            )
            assert r.status_code == 200
            assert r.json()["committed_id"] is None
            assert r.json()["validation_errors"] == [
                {"field": "display_order", "message": "display_order phải là số nguyên; nhận 'abc'."}
            ]
    assert db_tips.writes == []
