"""Mục 981 · D-1261 (LEARNER-V2-PAGE-LATENCY-1): Stage 1 timing + 2A + Điều kiện 1 batching tests."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from typing import Any

import pytest

from routers import class_student
from services import server_timing, student_today as st
from services.quiz_service import _common as qc, read_play as rp

NOW = datetime(2026, 12, 25, 6, 0, 0, tzinfo=timezone.utc)
U = "11111111-1111-1111-1111-111111111111"
S = "22222222-2222-2222-2222-222222222222"
C = "33333333-3333-3333-3333-333333333333"
_u = lambda p, i: f"{p:08d}-0000-4000-8000-{i:012d}"


class _Res:
    def __init__(self, data: list[dict[str, Any]], count: int | None = None) -> None:
        self.data = data
        self.count = len(data) if count is None else count


class _Query:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self._db = db
        self._table = table
        self._filters: list[tuple[str, str, Any]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None

    def select(self, *_a: Any, **_k: Any) -> "_Query":
        return self

    def eq(self, col: str, val: Any) -> "_Query":
        self._filters.append((col, "eq", val))
        return self

    def in_(self, col: str, vals: Any) -> "_Query":
        self._filters.append((col, "in", set(vals)))
        return self

    def is_(self, col: str, val: Any) -> "_Query":
        self._filters.append((col, "is", val))
        return self

    @property
    def not_(self) -> "_Query":
        return self

    def neq(self, *_a: Any, **_k: Any) -> "_Query":
        return self

    def order(self, *_a: Any, **_k: Any) -> "_Query":
        return self

    def limit(self, n: int) -> "_Query":
        self._limit = n
        return self

    def range(self, start: int, end: int) -> "_Query":
        self._range = (start, end)
        return self

    def execute(self) -> _Res:
        self._db.calls.append((self._table, list(self._filters), self._range))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom:{self._table}")
        rows = list(self._db.rows.get(self._table, []))
        for col, op, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
            elif op == "is" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
        total = len(rows)
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return _Res(rows, count=total)


class _FakeDB:
    def __init__(
        self,
        rows: dict[str, list[dict[str, Any]]],
        *,
        fail_tables: set[str] | None = None,
    ) -> None:
        self.rows = rows
        self.fail_tables = set(fail_tables or ())
        self.calls: list[tuple[str, list[tuple[str, str, Any]], tuple[int, int] | None]] = []

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def count(self, table: str) -> int:
        return sum(1 for t, _, _ in self.calls if t == table)


def test_prefetch_banks_have_writing_batches_and_paginates():
    # 1005 writing rows so the last bank sits beyond the first 1000-row page.
    q_rows = [{"bank_id": "bank-0", "type": "writing"} for _ in range(1001)]
    q_rows.append({"bank_id": "bank-14", "type": "writing"})
    db = _FakeDB({"quiz_questions": q_rows})

    bank_ids = [f"bank-{i}" for i in range(15)]
    memo: dict[str, bool | None] = {}
    qc.prefetch_banks_have_writing(bank_ids, memo, db=db)

    assert db.count("quiz_questions") == 2  # 2 pages, NOT 15 per-bank calls
    assert memo["bank-0"] is True
    assert memo["bank-14"] is True
    assert memo["bank-7"] is False
    assert len(memo) == 15


class _UnstableQuery(_Query):
    """Like Postgres: without ORDER BY two pages may come back in different orders."""

    _ordered = False

    def order(self, *_a: Any, **_k: Any) -> "_Query":
        self._ordered = True
        return self

    def execute(self) -> _Res:
        if not self._ordered and self._range and self._range[0] > 0:
            rows = self._db.rows[self._table]
            self._db.rows = {**self._db.rows, self._table: rows[::-1]}
        return super().execute()


def test_prefetch_pages_are_ordered_so_no_bank_or_session_is_skipped():
    class _DB(_FakeDB):
        def table(self, name: str) -> _Query:
            return _UnstableQuery(self, name)

    questions = [{"bank_id": "bank-0", "type": "writing"} for _ in range(1001)]
    questions.append({"bank_id": "bank-14", "type": "writing"})
    memo: dict[str, bool | None] = {}
    qc.prefetch_banks_have_writing(["bank-0", "bank-14"], memo, db=_DB({"quiz_questions": questions}))
    assert memo == {"bank-0": True, "bank-14": True}

    sessions = [{"id": f"s{i}", "class_assignment_item_id": "i-1"} for i in range(1001)]
    sessions.append({"id": "last", "class_assignment_item_id": "i-2"})
    grouped = rp.prefetch_expired_course_sessions(["i-1", "i-2"], db=_DB({"quiz_sessions": sessions}))
    assert [row["id"] for row in grouped["i-2"]] == ["last"]


def test_prefetch_banks_have_writing_failure_fills_nothing(monkeypatch: pytest.MonkeyPatch):
    db_fail = _FakeDB({"quiz_questions": []}, fail_tables={"quiz_questions"})
    memo: dict[str, bool | None] = {}
    qc.prefetch_banks_have_writing(["b-1", "b-2"], memo, db=db_fail)
    assert memo == {}

    # Calling bank_has_writing afterwards falls back to per-bank read and returns None (unknown).
    monkeypatch.setattr(qc, "supabase_admin", db_fail)
    assert qc.bank_has_writing("b-1", memo=memo) is None
    assert memo["b-1"] is None


def test_prefetch_expired_course_sessions_batches_and_isolates_user_and_bank():
    item_ids = [_u(1, i) for i in range(15)]
    sessions = [
        {
            "id": "sess-new",
            "class_assignment_item_id": item_ids[0],
            "bank_id": _u(3, 0),
            "user_id": U,
            "kind": "run",
            "created_at": "2026-12-15T00:00:00+00:00",
            "ended_at": None,
            "ended_by": None,
        },
        {
            "id": "sess-other-user",
            "class_assignment_item_id": item_ids[1],
            "bank_id": _u(3, 1),
            "user_id": "other-user",
            "kind": "run",
            "created_at": "2026-12-15T00:00:00+00:00",
            "ended_at": None,
            "ended_by": None,
        },
    ]
    db = _FakeDB({"quiz_sessions": sessions})
    memo = rp.prefetch_expired_course_sessions(item_ids, db=db)

    assert db.count("quiz_sessions") == 1  # 1 batch call, NOT 15 per-item calls
    assert len(memo) == 15

    mas = {"attempts": [{"at": "2026-12-01T00:00:00+00:00", "pct": 40, "completed": True, "action": "retry_full", "next": "retry_full", "sessions": []}]}
    item0 = {"id": item_ids[0], "mastery": mas}
    item1 = {"id": item_ids[1], "mastery": mas}
    asg0 = {"id": _u(2, 0), "skill": "course", "content_config": {}}
    asg1 = {"id": _u(2, 1), "skill": "course", "content_config": {}}

    # Item 0 has a newer unrecorded run for U -> pending True (zero extra DB calls).
    assert rp._expired_course_session_is_pending(item0, asg0, bank_id=_u(3, 0), user_id=U, db=db, session_memo=memo) is True
    # Item 1 only has another user's session -> pending False (zero bleed).
    assert rp._expired_course_session_is_pending(item1, asg1, bank_id=_u(3, 1), user_id=U, db=db, session_memo=memo) is False
    assert db.count("quiz_sessions") == 1


def test_prefetch_expired_course_sessions_failure_falls_back_pending():
    db_fail = _FakeDB({}, fail_tables={"quiz_sessions"})
    memo = rp.prefetch_expired_course_sessions(["i-1"], db=db_fail)
    assert memo == {}

    mas = {"attempts": [{"at": "2026-12-01T00:00:00+00:00", "pct": 40, "completed": True, "action": "retry_full", "next": "retry_full", "sessions": []}]}
    # Fallback per-item query also fails -> conservatively True (pending).
    assert rp._expired_course_session_is_pending(
        {"id": "i-1", "mastery": mas},
        {"id": "a-1", "skill": "course", "content_config": {}},
        bank_id="b-1",
        user_id=U,
        db=db_fail,
        session_memo=memo,
    ) is True


def test_visible_assignments_decorate_does_not_scale_with_bank_count(monkeypatch: pytest.MonkeyPatch):
    def _run_for(n: int) -> tuple[int, int, str]:
        items = [
            {
                "id": _u(1, i),
                "assignment_id": _u(2, i),
                "student_id": S,
                "state": "assigned",
                "submitted_at": None,
                "score": None,
                "mastery": None,
                "passed_at": None,
            }
            for i in range(n)
        ]
        asgs = [
            {
                "id": _u(2, i),
                "content_id": _u(3, i),
                "skill": "course",
                "status": "published",
                "publish_at": None,
                "due_at": "2027-01-20T00:00:00+00:00",
                "cohort_id": C,
                "title": f"Lesson {i}",
                "content_config": {},
            }
            for i in range(n)
        ]
        db = _FakeDB({
            "students": [{"id": S, "user_id": U, "full_name": "x", "student_code": "x", "cohort_id": C}],
            "student_cohort_memberships": [{"cohort_id": C, "student_id": S, "is_active": True}],
            "cohorts": [{"id": C, "name": "Lớp A", "archived_at": None}],
            "class_assignment_items": items,
            "class_assignments": asgs,
            "quiz_questions": [{"bank_id": _u(3, 0), "type": "writing"}],
        })
        import database
        monkeypatch.setattr(database, "supabase_admin", db)
        monkeypatch.setattr(class_student, "supabase_admin", db)
        monkeypatch.setattr(qc, "supabase_admin", db)
        monkeypatch.setattr(rp, "supabase_admin", db)
        has_cls, rows, stale = st._visible_assignments_for(U, "x", NOW, read_only=True)
        assert has_cls is True
        assert stale is False
        assert len(rows) == n
        # Only bank 0 has writing.
        writing_flags = {r["assignment"]["title"]: r["writing_expected"] for r in rows}
        assert writing_flags["Lesson 0"] is True
        assert all(v is False for k, v in writing_flags.items() if k != "Lesson 0")
        return db.count("quiz_questions"), db.count("quiz_sessions"), json.dumps(rows, sort_keys=True)

    q2, s2, _ = _run_for(2)
    q15, s15, _ = _run_for(15)
    # 1 batch call inside _decorate (plus 1 inside reconcile_course_items -> identical for 2 and 15!).
    assert q2 == q15
    assert s2 == s15


def test_server_timing_details_noop_when_disabled_and_safe_in_threads():
    # Disabled outside start_request -> no-op.
    server_timing.record_detail("today_goal", 12.3)

    tok = server_timing.start_request()
    try:
        async def _run():
            import contextvars

            def _work(name: str):
                server_timing.record_detail(name, 1.5)

            await asyncio.gather(
                asyncio.to_thread(contextvars.copy_context().run, _work, "today_a"),
                asyncio.to_thread(contextvars.copy_context().run, _work, "today_b"),
            )

        asyncio.run(_run())
        hdr = server_timing.format_header(5.0)
        assert "today_a;dur=1.50" in hdr
        assert "today_b;dur=1.50" in hdr
        assert U not in hdr
    finally:
        server_timing.reset_request(tok)
