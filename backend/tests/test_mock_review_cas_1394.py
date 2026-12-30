"""Mục 1394 (D-1855) Commit 1: updated_at CAS on mock_exam_reviews JSON columns.

Verifies shared read-merge-write CAS behavior for:
  - save_speaking_assessment (per_skill_notes.speaking + ai_draft.speaking)
  - _merge_review_ai_draft (ai_draft.writing)
  - record_writing_review_timing (per_skill_notes.writing_timing)
"""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
import pytest

from services import mock_review_workflow as wf


class _CasQuery:
    def __init__(self, db: "_CasDB", table: str):
        self.db = db
        self.table = table
        self.op = None
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []
        self.limit_n = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload: dict):
        self.op = "update"
        self.payload = deepcopy(payload)
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self.filters.append(("neq", col, val))
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "neq" and row.get(col) == val:
                return False
        return True

    def execute(self):
        if self.db.before_execute:
            self.db.before_execute(self)
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return SimpleNamespace(data=matched)
        if self.op == "update":
            self.db.update_filters.append(list(self.filters))
            changed = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    r["updated_at"] = self.db.next_ts()
                    changed.append(deepcopy(r))
            return SimpleNamespace(data=changed)
        raise AssertionError(f"Unsupported op {self.op!r}")


class _CasDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.tick = 100
        self.update_filters: list[list[tuple[str, str, object]]] = []
        self.before_execute = None

    def next_ts(self) -> str:
        self.tick += 1
        return f"2026-12-30T10:00:00.{self.tick:06d}+00:00"

    def table(self, name: str) -> _CasQuery:
        return _CasQuery(self, name)


RAW_TS = "2026-12-30T10:00:00.000123+00:00"


def _seed_db(*, status: str = "claimed", ai_draft=None, per_skill_notes=None) -> _CasDB:
    return _CasDB({
        "mock_exam_reviews": [{
            "id": "rev-1",
            "sitting_id": "sit-1",
            "status": status,
            "claimed_by": "admin-1",
            "ai_draft": deepcopy(ai_draft) if ai_draft is not None else {"listening": {"band": 6.0}},
            "per_skill_notes": deepcopy(per_skill_notes) if per_skill_notes is not None else {},
            "updated_at": RAW_TS,
        }],
        "writing_essays": [{
            "id": "essay-t1",
            "sitting_id": "sit-1",
        }],
        "mock_exam_sittings": [{
            "id": "sit-1",
            "essay_task1_id": "essay-t1",
            "essay_task2_id": None,
        }],
    })


def test_speaking_save_passes_exact_raw_updated_at(monkeypatch):
    db = _seed_db()
    monkeypatch.setattr(wf, "supabase_admin", db)

    out = wf.save_speaking_assessment(
        "rev-1",
        "admin-1",
        {"bands": {"fc": 6.0, "lr": 6.5, "gra": 6.0, "p": 6.5}, "intro": "Good"},
    )
    assert out == {"review_id": "rev-1", "overall": 6.5}
    assert ("eq", "updated_at", RAW_TS) in db.update_filters[0]
    row = db.tables["mock_exam_reviews"][0]
    assert row["ai_draft"]["speaking"] == {"band": 6.5}
    assert row["ai_draft"]["listening"] == {"band": 6.0}
    assert row["per_skill_notes"]["speaking"]["intro"] == "Good"


def test_draft_sync_racing_speaking_save_preserves_both(monkeypatch):
    db = _seed_db()
    monkeypatch.setattr(wf, "supabase_admin", db)
    injected = {"done": False}

    def interleave(q: _CasQuery):
        if (
            not injected["done"]
            and q.table == "mock_exam_reviews"
            and q.op == "update"
            and "per_skill_notes" in (q.payload or {})
        ):
            injected["done"] = True
            wf._merge_review_ai_draft("sit-1", {"writing": {"band": 6.5, "task1_band": 6.0, "task2_band": 7.0}})

    db.before_execute = interleave
    wf.save_speaking_assessment(
        "rev-1",
        "admin-1",
        {"bands": {"fc": 6.0, "lr": 6.0, "gra": 6.0, "p": 6.0}, "intro": "Clear"},
    )

    row = db.tables["mock_exam_reviews"][0]
    assert row["ai_draft"]["writing"]["band"] == 6.5
    assert row["ai_draft"]["speaking"] == {"band": 6.0}
    assert row["per_skill_notes"]["speaking"]["intro"] == "Clear"
    assert len(db.update_filters) == 3  # writing draft + failed speaking + retried speaking


def test_writing_timing_racing_speaking_save_preserves_both(monkeypatch):
    db = _seed_db()
    monkeypatch.setattr(wf, "supabase_admin", db)
    injected = {"done": False}

    def interleave(q: _CasQuery):
        if (
            not injected["done"]
            and q.table == "mock_exam_reviews"
            and q.op == "update"
            and "per_skill_notes" in (q.payload or {})
            and "speaking" in ((q.payload or {}).get("per_skill_notes") or {})
        ):
            injected["done"] = True
            wf.record_writing_review_timing("essay-t1", active_seconds=180, admin_id="admin-2")

    db.before_execute = interleave
    wf.save_speaking_assessment(
        "rev-1",
        "admin-1",
        {"bands": {"fc": 7.0, "lr": 7.0, "gra": 7.0, "p": 7.0}, "intro": "Fluent"},
    )

    row = db.tables["mock_exam_reviews"][0]
    assert row["per_skill_notes"]["writing_timing"]["task1"]["active_seconds"] == 180
    assert row["per_skill_notes"]["speaking"]["intro"] == "Fluent"
    assert row["ai_draft"]["speaking"] == {"band": 7.0}


def test_cas_exhausted_speaking_raises_409_while_draft_and_timing_only_log(monkeypatch, caplog):
    db = _seed_db()
    monkeypatch.setattr(wf, "supabase_admin", db)

    # Every UPDATE collides with another writer changing updated_at.
    def always_bump(q: _CasQuery):
        if q.table == "mock_exam_reviews" and q.op == "update":
            db.tables["mock_exam_reviews"][0]["updated_at"] = db.next_ts()

    db.before_execute = always_bump

    with pytest.raises(wf.ConflictError):
        wf.save_speaking_assessment(
            "rev-1",
            "admin-1",
            {"bands": {"fc": 6.0, "lr": 6.0, "gra": 6.0, "p": 6.0}, "intro": "Test"},
        )
    assert len(db.update_filters) == 3

    db.update_filters.clear()
    wf._merge_review_ai_draft("sit-1", {"writing": {"band": 6.5}})
    assert len(db.update_filters) == 3

    db.update_filters.clear()
    wf.record_writing_review_timing("essay-t1", active_seconds=120, admin_id="admin-1")
    assert len(db.update_filters) == 3
    assert "CAS exhausted" in caplog.text


def test_speaking_save_refused_after_release_race(monkeypatch):
    db = _seed_db()
    monkeypatch.setattr(wf, "supabase_admin", db)

    def release_before_update(q: _CasQuery):
        if q.table == "mock_exam_reviews" and q.op == "update":
            row = db.tables["mock_exam_reviews"][0]
            row["status"] = "released"
            row["updated_at"] = db.next_ts()

    db.before_execute = release_before_update
    with pytest.raises(wf.ConflictError, match="Đã công bố"):
        wf.save_speaking_assessment(
            "rev-1",
            "admin-1",
            {"bands": {"fc": 8.0, "lr": 8.0, "gra": 8.0, "p": 8.0}, "intro": "Late"},
        )
    assert "speaking" not in db.tables["mock_exam_reviews"][0]["per_skill_notes"]
    assert len(db.update_filters) == 1
