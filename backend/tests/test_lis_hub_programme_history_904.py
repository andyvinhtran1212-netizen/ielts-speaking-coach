"""Mục 904 (D-1176, LIS-HUB-PROGRAMME-HISTORY-1): programme result links in history & returning."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace

from services import student_skill_hub as hub
from services import student_today as st

NOW = datetime(2026, 12, 25, 8, 0, tzinfo=timezone.utc)
USER_ID = "u-904"


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._cols = ""
        self._filters: list[tuple] = []

    def select(self, cols: str):
        self._cols = cols
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col: str, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, {str(v) for v in vals}))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        self._db.reads.append((self._table, self._cols))
        if self._table in self._db.fail:
            raise RuntimeError(f"boom:{self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if str(r.get(col)) == str(val)]
            elif kind == "is" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif kind == "in":
                rows = [r for r in rows if str(r.get(col) or "") in val]
        return SimpleNamespace(data=rows)


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail: set[str] | None = None):
        self.tables = tables
        self.fail = set(fail or ())
        self.reads: list[tuple[str, str]] = []

    def table(self, name: str):
        return _Query(self, name)


def _tables() -> dict[str, list[dict]]:
    return {
        "listening_tests": [
            {"id": "lt-prog", "title": "Programme 1", "test_type": "practice", "programme_id": "ielts-80-days-listening"},
            {"id": "lt-blackeye", "title": "Black Eye 1", "test_type": "full", "programme_id": None},
            {"id": "lt-diag", "title": "Full Test 1", "test_type": "full", "programme_id": None},
        ],
        "listening_test_attempts": [
            {
                "id": "att-prog", "user_id": USER_ID, "test_id": "lt-prog", "status": "submitted",
                "sitting_id": None, "scoring_policy": "report_only", "class_assignment_item_id": None,
                "score": 12, "band_estimate": None, "grading_details": [{"is_correct": True}] * 15,
                "submitted_at": "2026-12-20T08:00:00+00:00",
            },
            {
                "id": "att-blackeye", "user_id": USER_ID, "test_id": "lt-blackeye", "status": "submitted",
                "sitting_id": None, "scoring_policy": "report_only", "class_assignment_item_id": None,
                "score": 25, "band_estimate": 6.5, "grading_details": [{"is_correct": True}] * 40,
                "submitted_at": "2026-12-19T08:00:00+00:00",
            },
            {
                "id": "att-class", "user_id": USER_ID, "test_id": "lt-prog", "status": "submitted",
                "sitting_id": None, "scoring_policy": "report_only", "class_assignment_item_id": "item-1",
                "score": 10, "band_estimate": None, "grading_details": [{"is_correct": True}] * 15,
                "submitted_at": "2026-12-18T08:00:00+00:00",
            },
            {
                "id": "att-diag", "user_id": USER_ID, "test_id": "lt-diag", "status": "submitted",
                "sitting_id": None, "scoring_policy": "diagnostic", "class_assignment_item_id": None,
                "score": 30, "band_estimate": 7.0, "grading_details": [{"is_correct": True}] * 40,
                "submitted_at": "2026-12-17T08:00:00+00:00",
            },
        ],
        "reading_tests": [
            {"id": "rt-1", "title": "Reading 1", "test_type": "full"},
        ],
        "reading_test_attempts": [
            {
                "id": "r-1", "user_id": USER_ID, "test_id": "rt-1", "status": "submitted",
                "sitting_id": None, "score": 30, "band_estimate": 7.0,
                "grading_details": [{"is_correct": True}] * 40,
                "submitted_at": "2026-12-20T08:00:00+00:00",
            },
        ],
    }


def test_history_for_listening_routes_only_standalone_programme_to_programme_result():
    db = _DB(_tables())
    rows = hub._history_for(db, USER_ID, "listening")
    by_title = {r["title"]: r for r in rows}

    # Standalone programme form: programme result link, kind "Tự đối chiếu", blank result.
    prog = next(r for r in rows if r["href"] == "/listening/programmes/result/att-prog")
    assert prog["kind"] == "Tự đối chiếu"
    assert prog["result"] == {"band": None, "correct": None, "total": None, "pending": False, "state": None}

    # Black Eye paper (report_only without programme_id): stays on /listening/review.
    black_eye = by_title["Black Eye 1"]
    assert black_eye["href"] == "/listening/review?attempt_id=att-blackeye&from=full"
    assert black_eye["kind"] == "Full test"
    assert black_eye["result"]["correct"] == 25

    # Class homework attempt on programme test: stays on /listening/review.
    cls_row = next(r for r in rows if "att-class" in r["href"])
    assert cls_row["href"] == "/listening/review?attempt_id=att-class&from=practice"
    assert cls_row["kind"] == "Bài luyện"

    # Normal diagnostic full test: unchanged.
    diag = by_title["Full Test 1"]
    assert diag["href"] == "/listening/review?attempt_id=att-diag&from=full"
    assert diag["result"]["band"] == 7.0


def test_history_and_returning_reading_select_no_new_columns():
    db = _DB(_tables())
    rows = hub._history_for(db, USER_ID, "reading")
    assert rows[0]["href"] == "/reading/review?attempt_id=r-1&from=full"
    attempt_cols = dict(db.reads)["reading_test_attempts"]
    test_cols = dict(db.reads)["reading_tests"]
    assert "scoring_policy" not in attempt_cols
    # Mục 1023 reads class_assignment_item_id for both Reading and Listening
    # to gate score visibility via select_reviewable_attempt_ids.
    assert "class_assignment_item_id" in attempt_cols
    assert "programme_id" not in test_cols

    ret_cols = st._returning_select_cols("reading_test_attempts", "submitted_at")
    assert "scoring_policy" not in ret_cols
    assert "scoring_policy" in st._returning_select_cols("listening_test_attempts", "submitted_at")


def test_returning_last_listening_uses_shared_helper_and_omits_href_on_lookup_error(monkeypatch):
    monkeypatch.setattr(st, "_capture_pending", lambda *_a: False)
    attempts = {r["id"]: r for r in _tables()["listening_test_attempts"]}

    # Standalone programme -> /listening/programmes/result/{id}.
    prog = st._returning_last("listening_test_attempts", attempts["att-prog"], sb=_DB(_tables()))
    assert prog["review_href"] == "/listening/programmes/result/att-prog"

    # Black Eye -> /listening/review.
    be = st._returning_last("listening_test_attempts", attempts["att-blackeye"], sb=_DB(_tables()))
    assert be["review_href"] == "/listening/review?attempt_id=att-blackeye"

    # Class homework -> /listening/review without reading listening_tests.
    cls_db = _DB(_tables())
    cls_out = st._returning_last("listening_test_attempts", attempts["att-class"], sb=cls_db)
    assert cls_out["review_href"] == "/listening/review?attempt_id=att-class"
    assert cls_db.reads == []

    # Lookup error on listening_tests -> omit review_href (never link wrong).
    err_out = st._returning_last("listening_test_attempts", attempts["att-prog"], sb=_DB(_tables(), fail={"listening_tests"}))
    assert err_out["review_href"] is None
