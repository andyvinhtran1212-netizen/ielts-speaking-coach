"""Mục 526 (D-615, WR-HIDE-SCORES-LISTS-1): hide_subbands redaction across 4 student list/summary APIs.

Verifies:
1. routers/writing_student.py list_my_essays: hides overall_band_score (None), keeps
   status='delivered' & has_new_feedback, skips hidden rows in writing_feedback_current
   query, fails closed when hide_subbands is missing/None, preserves sealed mock behavior.
2. routers/class_student.py _visible_writing_gives: hides band (None), keeps
   review_state='returned' & result_path, skips hidden/missing-flag rows in feedback query.
3. services/student_home_aggregator.py _build_writing: latest delivered essay hidden
   or missing flag -> last_band=None (never falls back to an older visible essay).
4. services/student_skill_hub.py _history_for('writing'): hides band (None) with
   pending=False, keeps href, fails closed on missing/None flag.
5. services/essay_service.py get_student_summary (teacher/admin): untouched, still
   returns overall_band_score for hidden essays.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from routers import class_student, writing_student
from services import essay_service, mock_exam_service, student_home_aggregator, student_skill_hub

_USER_ID = "u-526"
_STUDENT_ID = "s-526"
_NOW = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)


class _Q:
    def __init__(self, db, table: str):
        self.db = db
        self.table = table
        self.filters = []
        self.select_cols = "*"
        self.count_mode = None
        self.order_col = None
        self.order_desc = False
        self.limit_n = None
        self.rng = None

    def select(self, cols="*", count=None, **_kw):
        self.select_cols = cols
        self.count_mode = count
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, list(vals or [])))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def or_(self, _expr):
        return self

    def order(self, col, desc=False):
        self.order_col = col
        self.order_desc = desc
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, a, b):
        self.rng = (a, b)
        return self

    @property
    def not_(self):
        outer = self

        class _Not:
            def is_(self, col, val):
                outer.filters.append(("not_is", col, val))
                return outer

        return _Not()

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "is" and val == "null" and row.get(col) is not None:
                return False
            if op == "not_is" and val == "null" and row.get(col) is None:
                return False
        return True

    def execute(self):
        self.db.calls.append({"table": self.table, "select": self.select_cols, "filters": list(self.filters)})
        rows = [dict(r) for r in self.db.tables.get(self.table, []) if self._matches(r)]
        full_count = len(rows) if self.count_mode == "exact" else None
        if self.order_col:
            rows.sort(key=lambda r: str(r.get(self.order_col) or ""), reverse=self.order_desc)
        if self.rng is not None:
            rows = rows[self.rng[0]: self.rng[1] + 1]
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        raw_cols = (self.select_cols or "*").strip()
        if raw_cols and raw_cols != "*" and "(" not in raw_cols:
            cols = [c.strip() for c in raw_cols.split(",") if c.strip()]
            rows = [{c: r[c] for c in cols if c in r} for r in rows]
        return SimpleNamespace(data=rows, count=full_count)


class _DB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.calls: list[dict] = []

    def table(self, name: str) -> _Q:
        return _Q(self, name)


def _student() -> dict:
    return {"id": _STUDENT_ID, "user_id": _USER_ID, "name": "Minh Anh", "email": "m@example.test"}


def test_list_my_essays_hides_band_for_hidden_and_missing_flag_keeps_visible_and_sealed(monkeypatch):
    db = _DB({
        "writing_essays": [
            {
                "id": "e-vis", "student_id": _STUDENT_ID, "task_type": "task2",
                "prompt_text": "Visible", "status": "delivered",
                "created_at": "2026-12-22T05:00:00Z", "delivered_at": "2026-12-22T06:00:00Z",
                "student_first_viewed_at": None, "sitting_id": None,
                "hide_subbands": False, "self_practice_committed": True, "deleted_at": None,
            },
            {
                "id": "e-hid", "student_id": _STUDENT_ID, "task_type": "task2",
                "prompt_text": "Hidden", "status": "delivered",
                "created_at": "2026-12-22T04:00:00Z", "delivered_at": "2026-12-22T05:00:00Z",
                "student_first_viewed_at": None, "sitting_id": None,
                "hide_subbands": True, "self_practice_committed": True, "deleted_at": None,
            },
            {
                "id": "e-null", "student_id": _STUDENT_ID, "task_type": "task2",
                "prompt_text": "Null flag", "status": "delivered",
                "created_at": "2026-12-22T03:00:00Z", "delivered_at": "2026-12-22T04:00:00Z",
                "student_first_viewed_at": None, "sitting_id": None,
                "hide_subbands": None, "self_practice_committed": True, "deleted_at": None,
            },
            {
                "id": "e-miss", "student_id": _STUDENT_ID, "task_type": "task2",
                "prompt_text": "Missing flag", "status": "delivered",
                "created_at": "2026-12-22T02:00:00Z", "delivered_at": "2026-12-22T03:00:00Z",
                "student_first_viewed_at": None, "sitting_id": None,
                "self_practice_committed": True, "deleted_at": None,
            },
            {
                "id": "e-sealed", "student_id": _STUDENT_ID, "task_type": "task2",
                "prompt_text": "Sealed mock", "status": "delivered",
                "created_at": "2026-12-22T01:00:00Z", "delivered_at": "2026-12-22T02:00:00Z",
                "student_first_viewed_at": None, "sitting_id": "sit-1",
                "hide_subbands": False, "self_practice_committed": True, "deleted_at": None,
            },
        ],
        "writing_feedback_current": [
            {"essay_id": "e-vis", "overall_band_score": 7.0},
            {"essay_id": "e-hid", "overall_band_score": 6.5},
            {"essay_id": "e-null", "overall_band_score": 6.0},
            {"essay_id": "e-miss", "overall_band_score": 5.5},
            {"essay_id": "e-sealed", "overall_band_score": 8.0},
        ],
    })
    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "resolve_sealed_sitting_ids_fail_closed", lambda ids, db=None: {"sit-1"})
    monkeypatch.setattr(writing_student.writing_self_practice, "fetch_self_practice_flags_by_essay_ids", lambda ids, db=None: {})

    out = asyncio.run(writing_student.list_my_essays(student=_student()))
    by_id = {e["id"]: e for e in out["essays"]}

    assert by_id["e-vis"]["overall_band_score"] == 7.0
    assert by_id["e-vis"]["has_new_feedback"] is True
    for eid in ("e-hid", "e-null", "e-miss"):
        assert by_id[eid]["overall_band_score"] is None
        assert by_id[eid]["status"] == "delivered"
        assert by_id[eid]["has_new_feedback"] is True
    assert by_id["e-sealed"]["overall_band_score"] is None
    assert by_id["e-sealed"]["has_new_feedback"] is False

    fb_calls = [c for c in db.calls if c["table"] == "writing_feedback_current"]
    assert len(fb_calls) == 1
    assert fb_calls[0]["filters"] == [("in", "essay_id", ["e-vis"])]


def test_class_student_writing_gives_redacts_hidden_and_missing_flag_keeps_returned_state():
    def _wa(wid: str, eid: str) -> dict:
        return {
            "id": wid, "cohort_id": "c1", "student_id": _STUDENT_ID,
            "essay_id": eid, "status": "delivered", "submitted_at": "2026-12-22T01:00:00Z",
            "deadline": None, "instructions": None, "prompt_text": f"Prompt {wid}", "task_type": "task2",
        }

    db = _DB({
        "writing_assignments": [_wa("w-vis", "e-vis"), _wa("w-hid", "e-hid"), _wa("w-null", "e-null"), _wa("w-miss", "e-miss")],
        "writing_essays": [
            {"id": "e-vis", "status": "delivered", "hide_subbands": False, "self_practice_committed": True, "deleted_at": None},
            {"id": "e-hid", "status": "delivered", "hide_subbands": True, "self_practice_committed": True, "deleted_at": None},
            {"id": "e-null", "status": "delivered", "hide_subbands": None, "self_practice_committed": True, "deleted_at": None},
            {"id": "e-miss", "status": "delivered", "self_practice_committed": True, "deleted_at": None},
        ],
        "writing_feedback_current": [
            {"essay_id": "e-vis", "overall_band_score": 6.5},
            {"essay_id": "e-hid", "overall_band_score": 7.0},
            {"essay_id": "e-null", "overall_band_score": 6.0},
            {"essay_id": "e-miss", "overall_band_score": 5.5},
        ],
    })
    with patch.object(class_student, "supabase_admin", db):
        out, stale = class_student._visible_writing_gives(_STUDENT_ID, ["c1"], _NOW)

    assert stale is False
    by_id = {r["item_id"]: r for r in out}
    assert by_id["w-vis"]["review_state"] == "returned"
    assert by_id["w-vis"]["band"] == 6.5
    for wid, eid in (("w-hid", "e-hid"), ("w-null", "e-null"), ("w-miss", "e-miss")):
        assert by_id[wid]["review_state"] == "returned"
        assert by_id[wid]["band"] is None
        assert by_id[wid]["result_path"] == f"/writing/result?essay_id={eid}"

    fb_calls = [c for c in db.calls if c["table"] == "writing_feedback_current"]
    assert len(fb_calls) == 1
    assert fb_calls[0]["filters"] == [("in", "essay_id", ["e-vis"])]


@pytest.mark.parametrize("latest_flag,expected_band", [
    (True, None),
    (None, None),
    ("missing", None),
    (False, 6.0),
])
def test_home_aggregator_latest_hidden_does_not_fall_back_to_older_visible(latest_flag, expected_band):
    latest = {
        "id": "e-new", "student_id": _STUDENT_ID, "status": "delivered",
        "created_at": "2026-12-22T05:00:00Z", "student_first_viewed_at": None,
        "self_practice_committed": True, "deleted_at": None,
    }
    if latest_flag != "missing":
        latest["hide_subbands"] = latest_flag
    older = {
        "id": "e-old", "student_id": _STUDENT_ID, "status": "delivered",
        "created_at": "2026-12-21T05:00:00Z", "student_first_viewed_at": "2026-12-21T06:00:00Z",
        "hide_subbands": False, "self_practice_committed": True, "deleted_at": None,
    }
    db = _DB({
        "students": [{"id": _STUDENT_ID, "user_id": _USER_ID, "archived_at": None, "updated_at": "2026-12-22T00:00:00Z"}],
        "writing_essays": [latest, older],
        "writing_feedback_current": [
            {"essay_id": "e-new", "overall_band_score": 6.0},
            {"essay_id": "e-old", "overall_band_score": 7.5},
        ],
    })
    out = student_home_aggregator._build_writing(db, _USER_ID)
    assert out["last_band"] == expected_band
    assert out["essays_count"] == 2
    assert out["new_feedback_count"] == 1
    if expected_band is None:
        assert not [c for c in db.calls if c["table"] == "writing_feedback_current"]


def test_skill_hub_writing_history_mixed_hidden_missing_and_visible():
    db = _DB({
        "students": [{"id": _STUDENT_ID, "user_id": _USER_ID, "archived_at": None}],
        "writing_essays": [
            {"id": "e-vis", "student_id": _STUDENT_ID, "task_type": "task2", "status": "delivered",
             "review_mode": None, "hide_subbands": False, "self_practice_committed": True,
             "sitting_id": None, "deleted_at": None, "created_at": "2026-12-22T05:00:00Z"},
            {"id": "e-hid", "student_id": _STUDENT_ID, "task_type": "task2", "status": "delivered",
             "review_mode": None, "hide_subbands": True, "self_practice_committed": True,
             "sitting_id": None, "deleted_at": None, "created_at": "2026-12-22T04:00:00Z"},
            {"id": "e-miss", "student_id": _STUDENT_ID, "task_type": "task2", "status": "delivered",
             "review_mode": None, "self_practice_committed": True,
             "sitting_id": None, "deleted_at": None, "created_at": "2026-12-22T03:00:00Z"},
            # Mục 876: held back by a flag (stored `delivered`), and a broken grading run.
            {"id": "e-flag", "student_id": _STUDENT_ID, "task_type": "task2", "status": "delivered",
             "is_flagged": True, "review_mode": None, "self_practice_committed": True,
             "sitting_id": None, "deleted_at": None, "created_at": "2026-12-22T02:00:00Z"},
            {"id": "e-fail", "student_id": _STUDENT_ID, "task_type": "task2", "status": "failed",
             "is_flagged": False, "review_mode": None, "self_practice_committed": True,
             "sitting_id": None, "deleted_at": None, "created_at": "2026-12-22T01:00:00Z"},
        ],
        "writing_feedback_current": [
            {"essay_id": "e-vis", "overall_band_score": 6.5},
            {"essay_id": "e-hid", "overall_band_score": 7.0},
            {"essay_id": "e-miss", "overall_band_score": 5.5},
        ],
    })
    out = student_skill_hub._history_for(db, _USER_ID, "writing")
    assert [(r["href"], r["result"]) for r in out] == [
        ("/writing/result?essay_id=e-vis", {"band": 6.5, "correct": None, "total": None, "pending": False, "state": None}),
        ("/writing/result?essay_id=e-hid", {"band": None, "correct": None, "total": None, "pending": False, "state": None}),
        ("/writing/result?essay_id=e-miss", {"band": None, "correct": None, "total": None, "pending": False, "state": None}),
        ("/writing/result?essay_id=e-flag",
         {"band": None, "correct": None, "total": None, "pending": False, "state": "not_graded"}),
        (None, {"band": None, "correct": None, "total": None, "pending": False, "state": "failed"}),
    ]
    fb_calls = [c for c in db.calls if c["table"] == "writing_feedback_current"]
    assert len(fb_calls) == 1
    assert fb_calls[0]["filters"] == [("in", "essay_id", ["e-vis"])]


def test_teacher_student_summary_still_returns_band_for_hidden_essays(monkeypatch):
    db = _DB({
        "students": [{"id": _STUDENT_ID, "name": "Minh Anh", "cohort_id": None, "target_band": 6.5}],
        "writing_essays": [
            {"id": "e-hid", "student_id": _STUDENT_ID, "task_type": "task2", "status": "delivered",
             "hide_subbands": True, "created_at": "2026-12-22T05:00:00Z", "deleted_at": None,
             "is_flagged": False, "word_count": 250,
             "writing_feedback": {"overall_band_score": 6.5}},
        ],
        "writing_assignments": [],
    })
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    out = essay_service.get_student_summary(_STUDENT_ID)
    assert out["stats"]["average_band_last5"] == 6.5
    assert out["stats"]["valid_band_sample"] == 1
