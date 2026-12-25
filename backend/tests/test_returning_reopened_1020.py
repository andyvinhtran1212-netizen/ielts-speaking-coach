"""Item 1020: the "you have been away" card reads the latest study instant of a table,
not the first-view or completion column that the week count added."""
from datetime import datetime, timedelta, timezone

import pytest

from services import student_today

NOW = datetime(2026, 12, 24, 5, 0, tzinfo=timezone.utc)
YESTERDAY = (NOW - timedelta(days=1)).isoformat()
LONG_AGO = (NOW - timedelta(days=20)).isoformat()


class _Query:
    def __init__(self, rows):
        self.rows, self.col = rows, None

    def select(self, *_a, **_k):
        return self

    def eq(self, *_a):
        return self

    def gte(self, col, value):
        self.rows = [r for r in self.rows if r.get(col) and r[col] >= value]
        return self

    def order(self, col, desc=False):
        self.rows = sorted(self.rows, key=lambda r: r[col], reverse=desc)
        return self

    def limit(self, n):
        self.rows = self.rows[:n]
        return self

    def execute(self):
        return type("Res", (), {"data": self.rows})()


class _Db:
    def __init__(self, **tables):
        self.tables = tables

    def table(self, name):
        return _Query(list(self.tables.get(name, [])))


@pytest.mark.parametrize("table, row", [
    ("article_views", {"created_at": LONG_AGO, "last_viewed_at": YESTERDAY}),
    ("course_lesson_progress", {"completed_at": LONG_AGO, "opened_at": YESTERDAY}),
])
def test_reopened_yesterday_is_not_away(table, row):
    assert student_today.build_returning(_Db(**{table: [row]}), "u1", NOW) is None


def test_a_lesson_opened_but_never_finished_still_counts():
    db = _Db(course_lesson_progress=[{"completed_at": None, "opened_at": LONG_AGO}])
    assert student_today.build_returning(db, "u1", NOW)["days_away"] == 20
