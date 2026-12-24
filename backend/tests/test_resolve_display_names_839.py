"""Tests for Mục 839 Nhánh 1 (D-1065): chunked resolve_display_names."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from services import mock_review_workflow as wf


class _FakeUsersDB:
    def __init__(self, rows: dict[str, dict], *, fail_on_call: int | None = None):
        self._rows = rows
        self._fail_on_call = fail_on_call
        self.chunk_sizes: list[int] = []

    def table(self, name: str):
        assert name == "users"
        db = self

        class _Query:
            def __init__(self):
                self._ids: list[str] = []

            def select(self, _cols: str):
                return self

            def in_(self, col: str, vals):
                assert col == "id"
                self._ids = list(vals)
                return self

            def execute(self):
                db.chunk_sizes.append(len(self._ids))
                if db._fail_on_call == len(db.chunk_sizes):
                    raise RuntimeError("simulated users chunk read error")
                return SimpleNamespace(
                    data=[db._rows[uid] for uid in self._ids if uid in db._rows],
                )

        return _Query()


def test_250_users_chunked_at_100_returns_all_names_and_fallbacks(monkeypatch):
    rows: dict[str, dict] = {}
    for i in range(250):
        uid = f"u-{i:03d}"
        if i == 0:
            rows[uid] = {"id": uid, "display_name": None, "email": "u000@example.test"}
        elif i == 1:
            rows[uid] = {"id": uid, "display_name": "", "email": None}
        elif i == 249:
            # Missing from users table -> omitted, same as before.
            continue
        else:
            rows[uid] = {"id": uid, "display_name": f"Thí sinh {i:03d}", "email": f"u{i}@example.test"}

    db = _FakeUsersDB(rows)
    monkeypatch.setattr(wf, "supabase_admin", db)

    # Include duplicates and falsy entries to verify dedup & ordering.
    input_ids = [None, "", "u-000", "u-000"] + [f"u-{i:03d}" for i in range(1, 250)]
    names = wf.resolve_display_names(input_ids)

    assert db.chunk_sizes == [100, 100, 50]
    assert all(size <= 100 for size in db.chunk_sizes)
    assert len(names) == 249
    assert names["u-000"] == "u000@example.test"
    assert names["u-001"] == "—"
    assert names["u-248"] == "Thí sinh 248"
    assert "u-249" not in names
    assert list(names.keys()) == [f"u-{i:03d}" for i in range(249)]


def test_empty_input_skips_db_query(monkeypatch):
    db = _FakeUsersDB({})
    monkeypatch.setattr(wf, "supabase_admin", db)
    assert wf.resolve_display_names([None, ""]) == {}
    assert db.chunk_sizes == []


def test_chunk_failure_propagates_like_single_query(monkeypatch):
    rows = {f"u-{i:03d}": {"id": f"u-{i:03d}", "display_name": f"S{i}", "email": None} for i in range(150)}
    db = _FakeUsersDB(rows, fail_on_call=2)
    monkeypatch.setattr(wf, "supabase_admin", db)
    with pytest.raises(RuntimeError, match="simulated users chunk read error"):
        wf.resolve_display_names(rows.keys())
    assert db.chunk_sizes == [100, 50]
