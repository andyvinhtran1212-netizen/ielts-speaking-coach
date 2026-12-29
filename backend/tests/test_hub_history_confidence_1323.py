"""Mục 1323 PR 1 (D-1751) — skill hub history & home aggregator wait for confidence capture."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from services import student_home_aggregator as home
from services import student_skill_hub as hub

SKILLS = ("reading", "listening")
NOW = datetime(2026, 12, 29, 10, 0, tzinfo=timezone.utc)


class _NotProxy:
    def __init__(self, q: "_Query"):
        self._q = q

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._q._not_null.append(col)
        return self._q


class _Query:
    POSTGREST_CAP = 1000

    def __init__(self, db: "_CappedDB", table: str):
        self._db = db
        self._table = table
        self._cols = ""
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set]] = []
        self._is_null: list[str] = []
        self._not_null: list[str] = []
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._count: str | None = None

    def select(self, cols="*", count=None, **_kw):
        self._cols = str(cols)
        self._count = count
        return self

    def eq(self, col: str, val: object):
        self._eq.append((col, val))
        return self

    def in_(self, col: str, vals):
        # Reject empty/None IDs inside in_() like real PostgREST rejects malformed UUID lists.
        for v in vals:
            if v is None or str(v).strip() == "":
                raise ValueError(f"invalid empty id in {self._table}.in_({col})")
        self._in.append((col, {str(v) for v in vals}))
        return self

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._is_null.append(col)
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        return self

    def execute(self):
        self._db.queries.append((self._table, self._cols))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"simulated failure on {self._table}")
        selected = {c.strip() for c in self._cols.split(",") if c.strip()} if self._cols and self._cols != "*" else None
        rows = list(self._db.tables.get(self._table, []))
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, vals in self._in:
            rows = [r for r in rows if str(r.get(col)) in vals]
        for col in self._is_null:
            rows = [r for r in rows if r.get(col) is None]
        for col in self._not_null:
            rows = [r for r in rows if r.get(col) is not None]
        total = len(rows) if self._count == "exact" else None
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            s, e = self._range
            rows = rows[s : e + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        rows = rows[: self.POSTGREST_CAP]
        if selected is not None:
            rows = [{k: v for k, v in r.items() if k in selected} for r in rows]
        return SimpleNamespace(data=rows, count=total)


class _CappedDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables=()):
        self.tables = tables
        self.fail_tables = set(fail_tables)
        self.queries: list[tuple[str, str]] = []

    def table(self, name: str):
        return _Query(self, name)


def _keys(skill: str):
    if skill == "reading":
        return "reading_test_attempts", "reading_tests", "reading_test_id", "reading_attempt_id"
    return "listening_test_attempts", "listening_tests", "listening_test_id", "listening_attempt_id"


def _attempt(
    aid: str,
    tid: str | None,
    *,
    score: int = 30,
    band: float | None = 7.0,
    total: int = 40,
    submitted_at: str = "2026-12-20T10:00:00Z",
    class_assignment_item_id: str | None = None,
):
    return {
        "id": aid,
        "test_id": tid,
        "user_id": "u-1",
        "status": "submitted",
        "score": score,
        "band_estimate": band,
        "grading_details": [{"q_num": i + 1, "correct": i < score} for i in range(total)],
        "submitted_at": submitted_at,
        "sitting_id": None,
        "scoring_policy": "diagnostic",
        "class_assignment_item_id": class_assignment_item_id,
    }


@pytest.mark.parametrize("skill", SKILLS)
def test_history_hides_score_and_band_until_captured_and_keeps_link(skill):
    att_t, test_t, exp_col, cap_col = _keys(skill)
    tables = {
        att_t: [
            _attempt("a-pending-full", "t-req", score=32, band=7.5, total=40, submitted_at="2026-12-22T10:00:00Z"),
            _attempt("a-pending-mini", "t-req-mini", score=8, band=None, total=10, submitted_at="2026-12-21T10:00:00Z"),
            _attempt("a-open", "t-off", score=30, band=7.0, total=40, submitted_at="2026-12-20T10:00:00Z"),
        ],
        test_t: [
            {"id": "t-req", "title": "Req Full", "test_type": "full", "web_explanation_mode": "required"},
            {"id": "t-req-mini", "title": "Req Mini", "test_type": "mini", "web_explanation_mode": "required"},
            {"id": "t-off", "title": "Off Full", "test_type": "full", "web_explanation_mode": "disabled"},
        ],
        "web_explanation_objects": [
            {"id": "e-1", exp_col: "t-req", "is_current": True},
            {"id": "e-2", exp_col: "t-req-mini", "is_current": True},
            {"id": "e-3", exp_col: "t-off", "is_current": True},
        ],
        "mock_post_test_captures": [],
    }
    db = _CappedDB(tables)
    rows = hub._history_for(db, "u-1", skill)
    assert rows[0]["title"] == "Req Full"
    assert rows[0]["result"] == {"band": None, "correct": None, "total": None, "pending": False, "state": None}
    assert rows[0]["href"]

    assert rows[1]["title"] == "Req Mini"
    assert rows[1]["result"] == {"band": None, "correct": None, "total": None, "pending": False, "state": None}
    assert rows[1]["href"]

    assert rows[2]["title"] == "Off Full"
    assert rows[2]["result"]["band"] == 7.0

    # Once captured, both band and score appear.
    tables["mock_post_test_captures"] = [{cap_col: "a-pending-full"}, {cap_col: "a-pending-mini"}]
    rows2 = hub._history_for(_CappedDB(tables), "u-1", skill)
    assert rows2[0]["result"]["band"] == 7.5
    assert rows2[1]["result"]["correct"] == 8
    assert rows2[1]["result"]["total"] == 10


@pytest.mark.parametrize("skill", SKILLS)
def test_history_class_overrides_and_captures_failure(skill):
    att_t, test_t, exp_col, _cap_col = _keys(skill)
    tables = {
        att_t: [
            _attempt("a-cls-off", "t-req", score=30, band=7.0, class_assignment_item_id="ci-off", submitted_at="2026-12-23T10:00:00Z"),
            _attempt("a-cls-on", "t-off", score=28, band=6.5, class_assignment_item_id="ci-on", submitted_at="2026-12-22T10:00:00Z"),
            _attempt("a-req", "t-req", score=31, band=7.0, submitted_at="2026-12-21T10:00:00Z"),
            _attempt("a-off", "t-off", score=29, band=6.5, submitted_at="2026-12-20T10:00:00Z"),
        ],
        test_t: [
            {"id": "t-req", "title": "Base Req", "test_type": "full", "web_explanation_mode": "required"},
            {"id": "t-off", "title": "Base Off", "test_type": "full", "web_explanation_mode": "disabled"},
        ],
        "class_assignment_items": [
            {"id": "ci-off", "assignment_id": "asg-off"},
            {"id": "ci-on", "assignment_id": "asg-on"},
        ],
        "class_assignments": [
            {"id": "asg-off", "content_config": {"correction_policy": {"web_explanation_mode": "required", "post_test_capture_required": False}}},
            {"id": "asg-on", "content_config": {"correction_policy": {"web_explanation_mode": "required", "post_test_capture_required": True}}},
        ],
        "web_explanation_objects": [
            {"id": "e-1", exp_col: "t-req", "is_current": True},
            {"id": "e-2", exp_col: "t-off", "is_current": True},
        ],
        "mock_post_test_captures": [],
    }
    rows = hub._history_for(_CappedDB(tables, fail_tables={"mock_post_test_captures"}), "u-1", skill)
    by_href = {r["href"]: r for r in rows}
    # Class disables capture while base test requires -> score/band visible.
    assert by_href[next(k for k in by_href if "a-cls-off" in k)]["result"]["band"] == 7.0
    # Class requires capture while base test disables -> hidden.
    assert by_href[next(k for k in by_href if "a-cls-on" in k)]["result"]["band"] is None
    # Captures table failure blocks base-required but preserves base-disabled.
    assert by_href[next(k for k in by_href if "a-req" in k)]["result"]["band"] is None
    assert by_href[next(k for k in by_href if "a-off" in k)]["result"]["band"] == 6.5


@pytest.mark.parametrize("skill", SKILLS)
def test_history_blank_test_id_does_not_break_other_rows_and_query_count_is_constant(skill):
    att_t, test_t, exp_col, _cap_col = _keys(skill)
    tables = {
        att_t: [
            _attempt("a-blank", None, score=10, band=None, total=15, submitted_at="2026-12-23T10:00:00Z"),
            _attempt("a-good", "t-off", score=30, band=7.0, total=40, submitted_at="2026-12-22T10:00:00Z"),
        ],
        test_t: [{"id": "t-off", "title": "Off", "test_type": "full", "web_explanation_mode": "disabled"}],
        "web_explanation_objects": [{"id": "e-1", exp_col: "t-off", "is_current": True}],
        "mock_post_test_captures": [],
    }
    rows = hub._history_for(_CappedDB(tables), "u-1", skill)
    assert rows[0]["result"]["correct"] == 10
    assert rows[0]["result"]["total"] == 15
    assert rows[1]["result"]["band"] == 7.0

    def _query_count(n: int) -> int:
        db = _CappedDB({
            att_t: [
                _attempt(f"a-{i}", "t-req", submitted_at=f"2026-12-{10 + i:02d}T10:00:00Z")
                for i in range(n)
            ],
            test_t: [{"id": "t-req", "title": "Req", "test_type": "full", "web_explanation_mode": "required"}],
            "web_explanation_objects": [{"id": "e-1", exp_col: "t-req", "is_current": True}],
            "mock_post_test_captures": [],
        })
        hub._history_for(db, "u-1", skill)
        return len(db.queries)

    assert _query_count(2) == _query_count(9)


def test_history_visibility_exception_marks_history_degraded(monkeypatch):
    def _boom(*_a, **_k):
        raise RuntimeError("visibility service boom")

    monkeypatch.setattr("services.library_attempt_visibility.select_reviewable_attempt_ids", _boom)
    monkeypatch.setattr(hub, "_starter_values", lambda: asyncio.sleep(0))
    db = _CappedDB({
        "reading_test_attempts": [_attempt("a-1", "t-1")],
        "reading_tests": [{"id": "t-1", "title": "R1", "test_type": "full"}],
    })
    out = hub.assemble_skill_hub(
        {
            "credits": (None, False),
            "resume": [],
            "assigned": (False, [], False),
            "groups": [],
            "attempts": [],
            "history": RuntimeError("visibility service boom"),
        },
        user_id="u-1",
        skill="reading",
        now=NOW,
    )
    assert "history" in out["degraded"]
    assert out["history"] == []
    with pytest.raises(RuntimeError, match="visibility service boom"):
        hub._history_for(db, "u-1", "reading")


def test_listening_practice_type_is_not_hidden_by_required_mode():
    tables = {
        "listening_test_attempts": [
            _attempt("a-prac", "t-prac", score=8, band=None, total=10),
        ],
        "listening_tests": [
            {"id": "t-prac", "title": "Practice", "test_type": "practice", "web_explanation_mode": "required"},
        ],
        "web_explanation_objects": [{"id": "e-1", "listening_test_id": "t-prac", "is_current": True}],
        "mock_post_test_captures": [],
    }
    rows = hub._history_for(_CappedDB(tables), "u-1", "listening")
    assert rows[0]["result"]["correct"] == 8
    assert rows[0]["result"]["total"] == 10


@pytest.mark.parametrize("skill", SKILLS)
def test_home_aggregator_hides_latest_band_without_falling_back(skill):
    att_t, test_t, exp_col, cap_col = _keys(skill)
    tables = {
        att_t: [
            _attempt("a-old", "t-off", score=30, band=6.5, submitted_at="2026-12-20T10:00:00Z"),
            _attempt("a-new", "t-req", score=35, band=8.0, submitted_at="2026-12-22T10:00:00Z"),
        ],
        test_t: [
            {"id": "t-off", "title": "Off", "test_type": "full", "web_explanation_mode": "disabled"},
            {"id": "t-req", "title": "Req", "test_type": "full", "web_explanation_mode": "required"},
        ],
        "web_explanation_objects": [
            {"id": "e-1", exp_col: "t-off", "is_current": True},
            {"id": "e-2", exp_col: "t-req", "is_current": True},
        ],
        "mock_post_test_captures": [],
        "listening_attempts": [],
    }
    builder = home._build_reading if skill == "reading" else home._build_listening
    card = builder(_CappedDB(tables), "u-1")
    assert card["last_band"] is None
    assert card["attempts_count"] == 2

    tables["mock_post_test_captures"] = [{cap_col: "a-new"}]
    card2 = builder(_CappedDB(tables), "u-1")
    assert card2["last_band"] == 8.0
    assert card2["attempts_count"] == 2


@pytest.mark.parametrize("skill", SKILLS)
@pytest.mark.parametrize("class_requires,shown", [(False, 7.0), (True, None)])
def test_home_latest_band_follows_the_class_policy_not_the_test_policy(skill, class_requires, shown):
    att_t, test_t, exp_col, _cap_col = _keys(skill)
    tables = {
        att_t: [_attempt("a-cls", "t-1", band=7.0, class_assignment_item_id="ci-1")],
        test_t: [{"id": "t-1", "title": "T", "test_type": "full",
                  "web_explanation_mode": "disabled" if class_requires else "required"}],
        "class_assignment_items": [{"id": "ci-1", "assignment_id": "asg-1"}],
        "class_assignments": [{"id": "asg-1", "content_config": {"correction_policy": {
            "web_explanation_mode": "required", "post_test_capture_required": class_requires}}}],
        "web_explanation_objects": [{"id": "e-1", exp_col: "t-1", "is_current": True}],
        "mock_post_test_captures": [],
        "listening_attempts": [],
    }
    builder = home._build_reading if skill == "reading" else home._build_listening
    assert builder(_CappedDB(tables), "u-1")["last_band"] == shown
