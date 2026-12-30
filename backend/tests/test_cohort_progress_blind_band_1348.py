"""Tests for mục 1348 · D-1794: hide blind-graded mock Writing bands in cohort progress."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

from services import cohort_progress_aggregator as agg
from services import essay_service


class _MissingSelfPracticeError(RuntimeError):
    code = "42703"


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self._db = db
        self._table = table
        self._cols: str = ""
        self._filters: list[tuple[str, str, Any]] = []

    def select(self, columns: str) -> "_FakeQuery":
        self._cols = columns
        return self

    def eq(self, col: str, val: Any) -> "_FakeQuery":
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals: list[Any]) -> "_FakeQuery":
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val: Any) -> "_FakeQuery":
        self._filters.append(("is", col, val))
        return self

    def order(self, col: str, desc: bool = False) -> "_FakeQuery":
        self._order = (col, desc)
        return self

    def range(self, start: int, end: int) -> "_FakeQuery":
        self._range = (start, end)
        return self

    @property
    def not_(self) -> "_NotProxy":
        return _NotProxy(self)

    def execute(self) -> SimpleNamespace:
        self._db.selects.append((self._table, self._cols))
        if (
            self._table == "writing_essays"
            and self._db.missing_self_practice
            and "is_self_practice" in self._cols
        ):
            raise _MissingSelfPracticeError("column writing_essays.is_self_practice does not exist")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for op, col, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
            elif op == "is" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif op == "not_is" and val == "null":
                rows = [r for r in rows if r.get(col) is not None]
        if hasattr(self, "_order") and self._order is not None:
            col, desc = self._order
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if hasattr(self, "_range") and self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        return SimpleNamespace(data=rows)


class _NotProxy:
    def __init__(self, query: _FakeQuery) -> None:
        self._query = query

    def is_(self, col: str, val: Any) -> _FakeQuery:
        self._query._filters.append(("not_is", col, val))
        return self._query


class _FakeDB:
    def __init__(
        self,
        essays: list[dict[str, Any]],
        bands: dict[str, float],
        *,
        missing_self_practice: bool = False,
    ) -> None:
        self.missing_self_practice = missing_self_practice
        self.selects: list[tuple[str, str]] = []
        self.tables: dict[str, list[dict[str, Any]]] = {
            "students": [
                {"id": "stu-1", "user_id": "usr-1", "display_name": "Hoc Vien 1", "cohort_id": "coh-1"},
            ],
            "writing_essays": essays,
            "writing_feedback_current": [
                {"id": f"fb-{idx}", "essay_id": eid, "overall_band_score": score}
                for idx, (eid, score) in enumerate(bands.items())
            ],
        }

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _sample_essays() -> tuple[list[dict[str, Any]], dict[str, float]]:
    essays = [
        {
            "id": "e-regular",
            "student_id": "stu-1",
            "created_at": "2026-12-20T10:00:00+00:00",
            "status": "graded",
            "is_self_practice": False,
            "sitting_id": None,
            "deleted_at": None,
        },
        {
            "id": "e-mock-delivered",
            "student_id": "stu-1",
            "created_at": "2026-12-22T10:00:00+00:00",
            "status": "delivered",
            "is_self_practice": False,
            "sitting_id": "sit-1",
            "deleted_at": None,
        },
        {
            "id": "e-mock-graded",
            "student_id": "stu-1",
            "created_at": "2026-12-29T10:00:00+00:00",
            "status": "graded",
            "is_self_practice": False,
            "sitting_id": "sit-2",
            "deleted_at": None,
        },
    ]
    bands = {"e-regular": 6.0, "e-mock-delivered": 6.5, "e-mock-graded": 7.5}
    return essays, bands


def _patch_common(monkeypatch, db: _FakeDB) -> None:
    monkeypatch.setattr(agg, "_homework_punctuality", lambda *_a, **_k: {})


def _writing_cell(db: _FakeDB) -> tuple[dict[str, Any], list[str]]:
    res = agg.cohort_progress(db, "coh-1")
    row = res["students"][0]
    return row["skills"]["writing"], res["degraded"]


def test_blind_trial_on_hides_only_graded_mock_band_and_keeps_counts(monkeypatch):
    essays, bands = _sample_essays()
    db = _FakeDB(essays, bands)
    _patch_common(monkeypatch, db)
    calls = 0

    def _flag():
        nonlocal calls
        calls += 1
        return True

    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", _flag)

    cell, degraded = _writing_cell(db)

    assert calls == 1
    assert "writing" not in degraded
    assert cell["attempts"] == 3
    assert cell["last_activity"] == "2026-12-29T10:00:00+00:00"
    assert cell["last_band"] == 6.5
    assert 7.5 not in cell["recent_bands"]
    assert 6.5 in cell["recent_bands"]
    assert 6.0 in cell["recent_bands"]


def test_blind_trial_off_keeps_graded_mock_band(monkeypatch):
    essays, bands = _sample_essays()
    db = _FakeDB(essays, bands)
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)

    cell, _degraded = _writing_cell(db)

    assert cell["attempts"] == 3
    assert cell["last_band"] == 7.5
    assert 7.5 in cell["recent_bands"]


def test_no_graded_mock_essay_does_not_check_flag(monkeypatch):
    essays, bands = _sample_essays()
    essays = [e for e in essays if e["id"] != "e-mock-graded"]
    db = _FakeDB(essays, bands)
    _patch_common(monkeypatch, db)

    def _should_not_run():
        raise AssertionError("flag must not be queried when there is no graded mock essay")

    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", _should_not_run)

    cell, _degraded = _writing_cell(db)

    assert cell["attempts"] == 2
    assert cell["last_band"] == 6.5


def test_flag_lookup_raising_fails_closed_and_keeps_table(monkeypatch):
    essays, bands = _sample_essays()
    db = _FakeDB(essays, bands)
    _patch_common(monkeypatch, db)

    def _boom():
        raise RuntimeError("runtime_flags unreachable")

    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", _boom)

    cell, degraded = _writing_cell(db)

    assert "writing" not in degraded
    assert cell["attempts"] == 3
    assert cell["last_band"] == 6.5
    assert 7.5 not in cell["recent_bands"]


def test_missing_is_self_practice_fallback_still_selects_sitting_id_and_hides_band(monkeypatch):
    essays, bands = _sample_essays()
    db = _FakeDB(essays, bands, missing_self_practice=True)
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: True)

    cell, degraded = _writing_cell(db)

    assert "writing" not in degraded
    assert cell["attempts"] == 3
    assert cell["last_band"] == 6.5
    assert 7.5 not in cell["recent_bands"]
    essay_selects = [cols for table, cols in db.selects if table == "writing_essays"]
    assert len(essay_selects) == 2
    assert all("sitting_id" in cols for cols in essay_selects)
