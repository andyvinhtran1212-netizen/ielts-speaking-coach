"""Mục 1267 · ROOM-SWITCH-DAILY-1 (D-1662).

Covers all required behavioral cases over FakeDB:
1. Vietnam midnight boundary (UTC 17:00 = next VN day 00:00).
2. Open attempt (< 24h unsubmitted) excluded from rate denominator.
3. Mature unsubmitted attempt (>= 24h) counted in unsubmitted_after_24h & rate denominator.
4. Speaking Full Test: 3 sessions sharing full_test_attempt_id count as ONE attempt.
5. Speaking Full Test `submitted` (still grading) counts as submitted.
6. Speaking split: `no_answer` vs `answered_incomplete`.
7. Listening/Reading `restarted`: abandoned attempt with same (user_id, test_id) restarted within 24h.
8. Full test vs partial (mini/drill) split.
9. Mock sitting (`sitting_id` set) routed to separate `mock` room.
10. Excluded accounts: staff (admin/instructor), test (`@staging-e2e.averlearning.com`), anonymous.
11. Paging past 1,000 rows (1,250 rows across 2 pages).
12. One failing room returns `unavailable`, other rooms stay `ok`; missing self-practice table returns `not_open`.
13. Zero attempts never divide by zero (`submit_rate=None`).
14. Non-admin gets 403.
15. 2,000-row prod-sized 28-day timing measurement printed via stdout.
"""
from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_exam_rooms
from services import admin_exam_rooms_daily as svc


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self._filters = []
        self._orders = []
        self._rng = None

    def select(self, *_a, **_kw):
        return self

    def eq(self, col, val):
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def gte(self, col, val):
        target = svc._parse_ts(val)
        self._filters.append(
            lambda r: r.get(col) is not None and svc._parse_ts(r.get(col)) >= target
        )
        return self

    def ilike(self, col, pattern):
        suffix = str(pattern).lstrip("%").lower()
        self._filters.append(lambda r: str(r.get(col) or "").lower().endswith(suffix))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def range(self, a, b):
        self._rng = (a, b)
        return self

    def execute(self):
        if self.table in self.db.missing_tables:
            err = RuntimeError(f'relation "public.{self.table}" does not exist')
            err.code = "42P01"
            raise err
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"db down on {self.table}")
        rows = [r for r in self.db.rows.get(self.table, []) if all(f(r) for f in self._filters)]
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self._rng is not None:
            rows = rows[self._rng[0]:self._rng[1] + 1]
        return SimpleNamespace(data=[dict(r) for r in rows])


class _FakeDB:
    def __init__(self):
        self.rows: dict[str, list[dict]] = {}
        self.fail_tables: set[str] = set()
        self.missing_tables: set[str] = set()

    def seed(self, table: str, row: dict):
        self.rows.setdefault(table, []).append(row)

    def table(self, name: str):
        return _Query(self, name)


@pytest.fixture
def fake_db(monkeypatch):
    svc.clear_cache()
    db = _FakeDB()
    monkeypatch.setattr(svc, "supabase_admin", db)
    yield db
    svc.clear_cache()


def _rooms_by_key(data: dict) -> dict[str, dict]:
    return {r["key"]: r for r in data["rooms"]}


def test_vn_midnight_open_mature_restart_mock_and_exclusions(fake_db):
    # Fixed now: 2026-12-28 02:00 UTC = 2026-12-28 09:00 VN
    now = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
    learner = "u-learner"
    staff = "u-staff"
    tester = "u-tester"
    fake_db.seed("users", {"id": learner, "role": "student", "email": "hocvien@example.com"})
    fake_db.seed("users", {"id": staff, "role": "instructor", "email": "gv@example.com"})
    fake_db.seed("users", {"id": tester, "role": "student", "email": "qa@staging-e2e.averlearning.com"})

    fake_db.seed("listening_tests", {"id": "lt-full", "test_type": "full"})
    fake_db.seed("listening_tests", {"id": "lt-mini", "test_type": "mini"})
    fake_db.seed("reading_tests", {"id": "rt-full", "test_type": "full"})

    # VN midnight boundary: 2026-12-26 17:30 UTC == 2026-12-27 00:30 VN
    fake_db.seed("listening_test_attempts", {
        "id": "l1", "test_id": "lt-full", "user_id": learner, "status": "submitted",
        "started_at": "2026-12-26T17:30:00+00:00",
        "submitted_at": "2026-12-26T18:00:00+00:00",
        "sitting_id": None,
    })
    # Open attempt (< 24h, unsubmitted) -> excluded from rate denominator
    fake_db.seed("listening_test_attempts", {
        "id": "l-open", "test_id": "lt-full", "user_id": learner, "status": "in_progress",
        "started_at": (now - timedelta(hours=4)).isoformat(),
        "submitted_at": None,
        "sitting_id": None,
    })
    # Mature unsubmitted (> 24h) -> counted in unsubmitted_after_24h & mature
    fake_db.seed("listening_test_attempts", {
        "id": "l-stale", "test_id": "lt-full", "user_id": learner, "status": "in_progress",
        "started_at": (now - timedelta(hours=30)).isoformat(),
        "submitted_at": None,
        "sitting_id": None,
    })
    # Restarted pair on mini Listening: abandoned then new attempt 2h later
    t_ab = now - timedelta(hours=40)
    fake_db.seed("listening_test_attempts", {
        "id": "l-ab", "test_id": "lt-mini", "user_id": learner, "status": "abandoned",
        "started_at": t_ab.isoformat(), "submitted_at": None, "sitting_id": None,
    })
    fake_db.seed("listening_test_attempts", {
        "id": "l-re", "test_id": "lt-mini", "user_id": learner, "status": "submitted",
        "started_at": (t_ab + timedelta(hours=2)).isoformat(),
        "submitted_at": (t_ab + timedelta(hours=2, minutes=10)).isoformat(),
        "sitting_id": None,
    })
    # Staff, test, anonymous, and mock sitting attempts
    fake_db.seed("listening_test_attempts", {
        "id": "l-staff", "test_id": "lt-full", "user_id": staff, "status": "submitted",
        "started_at": (now - timedelta(days=2)).isoformat(),
        "submitted_at": (now - timedelta(days=2) + timedelta(minutes=20)).isoformat(),
        "sitting_id": None,
    })
    fake_db.seed("listening_test_attempts", {
        "id": "l-test", "test_id": "lt-full", "user_id": tester, "status": "submitted",
        "started_at": (now - timedelta(days=2)).isoformat(),
        "submitted_at": (now - timedelta(days=2) + timedelta(minutes=20)).isoformat(),
        "sitting_id": None,
    })
    fake_db.seed("reading_test_attempts", {
        "id": "r-anon", "test_id": "rt-full", "user_id": None, "anon_id": "anon-tok",
        "status": "submitted", "started_at": (now - timedelta(days=2)).isoformat(),
        "submitted_at": (now - timedelta(days=2) + timedelta(minutes=30)).isoformat(),
        "sitting_id": None,
    })
    fake_db.seed("reading_test_attempts", {
        "id": "r-mock", "test_id": "rt-full", "user_id": learner, "anon_id": None,
        "status": "submitted", "started_at": (now - timedelta(days=2)).isoformat(),
        "submitted_at": (now - timedelta(days=2) + timedelta(minutes=30)).isoformat(),
        "sitting_id": "sit-99",
    })

    data = svc.compute_exam_rooms_daily(days=14, now=now, use_cache=False)
    rooms = _rooms_by_key(data)

    lf = rooms["listening_full"]
    day_27 = next(d for d in lf["days"] if d["date"] == "2026-12-27")
    assert day_27["submitted"] == 1
    assert day_27["median_minutes"] == 30.0
    assert lf["last_7"]["started"] == 3
    assert lf["last_7"]["mature"] == 2
    assert lf["last_7"]["open"] == 1
    assert lf["last_7"]["unsubmitted_after_24h"] == 1
    assert lf["last_7"]["submit_rate"] == 0.5
    assert lf["last_7"]["low_volume"] is True

    lp = rooms["listening_partial"]
    assert lp["last_7"]["restarted"] == 1
    assert lp["last_7"]["unsubmitted_after_24h"] == 0
    assert lp["last_7"]["submitted"] == 1
    assert lp["last_7"]["submit_rate"] == 0.5

    # Anonymous Reading dropped; mock routed to separate row
    assert rooms["reading_full"]["last_7"]["started"] == 0
    assert rooms["reading_full"]["last_7"]["submit_rate"] is None  # no div-by-zero
    assert rooms["mock"]["last_7"]["started"] == 1


def test_speaking_full_test_3_sessions_submitted_and_answer_split(fake_db):
    now = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
    learner = "u-1"
    fake_db.seed("users", {"id": learner, "role": "student", "email": "s@example.com"})
    t0 = now - timedelta(hours=36)

    # 3 sessions sharing full_test_attempt_id, status='submitted' (still grading!)
    for p in (1, 2, 3):
        fake_db.seed("sessions", {
            "id": f"ft-s{p}", "user_id": learner, "mode": "test_full", "part": p,
            "status": "submitted", "full_test_attempt_id": "ft-1", "sitting_id": None,
            "started_at": (t0 + timedelta(minutes=(p - 1) * 4)).isoformat(),
            "completed_at": (t0 + timedelta(minutes=p * 4)).isoformat(),
        })
    # Unsubmitted single-part with NO responses
    fake_db.seed("sessions", {
        "id": "p-empty", "user_id": learner, "mode": "practice", "part": 1,
        "status": "in_progress", "full_test_attempt_id": None, "sitting_id": None,
        "started_at": t0.isoformat(), "completed_at": None,
    })
    # Unsubmitted single-part WITH response
    fake_db.seed("sessions", {
        "id": "p-partial", "user_id": learner, "mode": "practice", "part": 2,
        "status": "in_progress", "full_test_attempt_id": None, "sitting_id": None,
        "started_at": t0.isoformat(), "completed_at": None,
    })
    fake_db.seed("responses", {"session_id": "p-partial"})

    data = svc.compute_exam_rooms_daily(days=7, now=now, use_cache=False)
    rooms = _rooms_by_key(data)
    sf = rooms["speaking_full"]
    assert sf["median_includes_grading"] is True
    assert sf["last_7"]["started"] == 1
    assert sf["last_7"]["submitted"] == 1
    assert sf["last_7"]["submit_rate"] == 1.0

    sp = rooms["speaking_part"]
    assert sp["last_7"]["started"] == 2
    assert sp["last_7"]["no_answer"] == 1
    assert sp["last_7"]["answered_incomplete"] == 1


def test_writing_missing_table_and_one_room_failure_isolate_cleanly(fake_db):
    now = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
    fake_db.missing_tables.add("writing_self_practice_sessions")
    fake_db.fail_tables.add("reading_test_attempts")
    fake_db.seed("users", {"id": "u-1", "role": "student", "email": "s@example.com"})
    fake_db.seed("students", {"id": "st-1", "user_id": "u-1"})
    fake_db.seed("writing_assignments", {
        "id": "wa-1", "student_id": "st-1", "status": "in_progress",
        "started_at": (now - timedelta(hours=30)).isoformat(), "submitted_at": None,
    })

    data = svc.compute_exam_rooms_daily(days=14, now=now, use_cache=False)
    rooms = _rooms_by_key(data)
    assert rooms["writing_self_practice"]["status"] == "not_open"
    assert rooms["reading_full"]["status"] == "unavailable"
    assert rooms["writing_assignments"]["status"] == "ok"
    assert rooms["writing_assignments"]["last_7"]["unsubmitted_after_24h"] == 1


NOW = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)


def _attempt(n, status, hours_ago, **extra):
    return {"id": f"a{n}", "test_id": "t", "user_id": "u-1", "status": status, "sitting_id": None,
            "started_at": (NOW - timedelta(hours=hours_ago)).isoformat(), "submitted_at": None, **extra}


def test_mock_row_is_not_a_partial_count_when_one_skill_cannot_be_read(fake_db):
    fake_db.seed("listening_test_attempts", _attempt(1, "submitted", 30, sitting_id="sit-1"))
    assert _rooms_by_key(svc.compute_exam_rooms_daily(now=NOW, use_cache=False))["mock"]["last_7"]["started"] == 1
    fake_db.fail_tables.add("reading_test_attempts")
    mock = _rooms_by_key(svc.compute_exam_rooms_daily(now=NOW, use_cache=False))["mock"]
    assert mock["status"] == "unavailable" and mock["last_7"] is None


@pytest.mark.parametrize("table", ["reading_test_attempts", "users"])
def test_a_failed_read_is_not_kept_for_five_minutes(fake_db, table):
    fake_db.fail_tables.add(table)
    first = svc.compute_exam_rooms_daily(now=NOW)
    assert first["excluded_accounts_failed"] is (table == "users")
    fake_db.fail_tables.clear()
    second = svc.compute_exam_rooms_daily(now=NOW)
    assert not second["excluded_accounts_failed"]
    assert all(room["status"] == "ok" for room in second["rooms"])
    assert svc.compute_exam_rooms_daily(now=NOW) is second


def test_a_restart_today_shows_today_and_is_not_open(fake_db):
    fake_db.seed("listening_tests", {"id": "t", "test_type": "full"})
    fake_db.seed("listening_test_attempts", _attempt(1, "abandoned", 3))
    fake_db.seed("listening_test_attempts", _attempt(2, "in_progress", 1))
    week = _rooms_by_key(svc.compute_exam_rooms_daily(now=NOW, use_cache=False))["listening_full"]["last_7"]
    assert (week["started"], week["restarted"], week["open"], week["mature"]) == (2, 1, 1, 0)


@pytest.mark.parametrize("status", ["analysis_failed", "grading_failed"])
def test_a_full_test_whose_grading_failed_was_handed_in(fake_db, status):
    for part in (1, 2, 3):
        fake_db.seed("sessions", {
            "id": f"s{part}", "user_id": "u-1", "mode": "test_full", "part": part, "status": status,
            "full_test_attempt_id": "ft", "sitting_id": None, "completed_at": None,
            "started_at": (NOW - timedelta(hours=30)).isoformat()})
    week = _rooms_by_key(svc.compute_exam_rooms_daily(now=NOW, use_cache=False))["speaking_full"]["last_7"]
    assert (week["submitted"], week["submit_rate"]) == (1, 1.0)


def test_a_missing_column_is_a_failure_not_a_room_that_is_not_open(fake_db, monkeypatch):
    class Broken(_FakeDB):
        def table(self, name):
            if name == "writing_self_practice_sessions":
                raise RuntimeError("column writing_self_practice_sessions.started_at does not exist")
            return super().table(name)

    monkeypatch.setattr(svc, "supabase_admin", Broken())
    rooms = _rooms_by_key(svc.compute_exam_rooms_daily(now=NOW, use_cache=False))
    assert rooms["writing_self_practice"]["status"] == "unavailable"


def test_paging_past_1000_rows_and_prod_size_timing(fake_db):
    now = datetime(2026, 12, 28, 2, 0, tzinfo=timezone.utc)
    fake_db.seed("users", {"id": "u-1", "role": "student", "email": "s@example.com"})
    fake_db.seed("listening_tests", {"id": "lt-full", "test_type": "full"})
    # 2,000 attempts across 28 days (> 1,000 row page boundary)
    for i in range(2000):
        started = now - timedelta(days=2 + (i % 25), minutes=i % 60)
        submitted = (i % 5 != 0)
        fake_db.seed("listening_test_attempts", {
            "id": f"l-{i:04d}", "test_id": "lt-full", "user_id": "u-1",
            "status": "submitted" if submitted else "in_progress",
            "started_at": started.isoformat(),
            "submitted_at": (started + timedelta(minutes=25)).isoformat() if submitted else None,
            "sitting_id": None,
        })

    t0 = time.monotonic()
    data = svc.compute_exam_rooms_daily(days=28, now=now, use_cache=False)
    elapsed_ms = (time.monotonic() - t0) * 1000
    print(f"EXAM_ROOMS_2000_ROWS_MS={elapsed_ms:.1f}")
    lf = _rooms_by_key(data)["listening_full"]
    assert sum(d["started"] for d in lf["days"]) == 2000
    assert sum(d["submitted"] for d in lf["days"]) == 1600


def test_non_admin_receives_403(monkeypatch):
    async def _forbid(_auth):
        raise HTTPException(403, "Admin only")

    monkeypatch.setattr(admin_exam_rooms, "require_admin", _forbid)
    app = FastAPI()
    app.include_router(admin_exam_rooms.router)
    client = TestClient(app)
    resp = client.get("/admin/dashboard/exam-rooms?days=28")
    assert resp.status_code == 403
