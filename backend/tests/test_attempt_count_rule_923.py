"""Mục 923 (D-1195): số lượt làm bài đếm theo một luật."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import Response

from routers import auth
from services import admin_learner_profile as alp
from services import cohort_progress_aggregator as cpa
from services.admin_learner_directory import Person

BASE_DT = datetime(2026, 12, 20, 10, 0, 0, tzinfo=timezone.utc)
COHORT = "00000000-0000-4000-8000-00000000c001"
USER_1 = "00000000-0000-4000-8000-000000001001"
STU_1 = "00000000-0000-4000-8000-000000002001"
ATT_FULL = "00000000-0000-4000-8000-000000007001"
ATT_FAIL = "00000000-0000-4000-8000-000000007002"
ATT_LEGACY = "00000000-0000-4000-8000-000000007003"
EX_1 = "00000000-0000-4000-8000-000000008001"
EX_2 = "00000000-0000-4000-8000-000000008002"


class _PagedQuery:
    def __init__(self, rows: list[dict], *, table: str, db: "_PagedDB"):
        self._rows = list(rows)
        self._table = table
        self._db = db
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None

    def select(self, *_a, **_kw):
        return self

    def eq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in allowed]
        return self

    def is_(self, col, val):
        if val == "null":
            self._rows = [r for r in self._rows if r.get(col) is None]
        else:
            self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    @property
    def not_(self):
        parent = self

        class _Not:
            def is_(self, col, val):
                if val == "null":
                    parent._rows = [r for r in parent._rows if r.get(col) is not None]
                return parent

        return _Not()

    def order(self, col, *, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self._db.queries.append((self._table, list(self._orders)))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom:{self._table}")
        if self._db.fail_sibling_query and self._table == "sessions" and self._db.session_calls >= 1:
            raise RuntimeError("boom:sessions_sibling")
        if self._table == "sessions":
            self._db.session_calls += 1
        rows = list(self._rows)
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        # Hard 1000-row PostgREST cap.
        if self._range is not None:
            start, end = self._range
            rows = rows[start:min(end + 1, start + 1000)]
        else:
            rows = rows[:1000]
        if self._limit is not None:
            rows = rows[:self._limit]
        return SimpleNamespace(data=rows, count=len(rows))


class _PagedDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None,
                 fail_sibling_query: bool = False):
        self.tables = tables
        self.fail_tables = fail_tables or set()
        self.fail_sibling_query = fail_sibling_query
        self.queries: list[tuple[str, list[tuple[str, bool]]]] = []
        self.session_calls = 0

    def table(self, name: str):
        return _PagedQuery(self.tables.get(name, []), table=name, db=self)


def _mk_ft(sid: str, att_id: str, part: int, band: float | None, *, status: str = "completed",
           offset_min: int = 0, user_id: str = USER_1) -> dict:
    return {
        "id": sid,
        "user_id": user_id,
        "mode": "test_full",
        "part": part,
        "status": status,
        "overall_band": band,
        "started_at": (BASE_DT + timedelta(minutes=offset_min)).isoformat(),
        "sitting_id": None,
        "full_test_attempt_id": att_id,
    }


def _profile_user_row() -> dict:
    return {
        "id": USER_1,
        "email": "hv1@example.test",
        "display_name": "HV 1",
        "role": "user",
        "is_active": True,
        "created_at": BASE_DT.isoformat(),
    }


def test_count_rule_full_test_three_parts_counts_one():
    sessions = [
        _mk_ft("s1", ATT_FULL, 1, 6.0, offset_min=0),
        _mk_ft("s2", ATT_FULL, 2, 7.0, offset_min=5),
        _mk_ft("s3", ATT_FULL, 3, 6.5, offset_min=10),
    ]
    db = _PagedDB({
        "users": [_profile_user_row()],
        "sessions": sessions,
        "writing_essays": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "dictation_sessions": [],
        "listening_attempts": [],
        "quiz_sessions": [],
        "mock_exam_sittings": [],
    })

    # 1. GET /auth/profile
    with (
        patch.object(auth, "supabase_admin", db),
        patch.object(auth, "get_supabase_user", AsyncMock(return_value={"id": USER_1})),
    ):
        prof = asyncio.run(auth.get_profile(Response(), authorization="Bearer x"))
    assert prof["stats"]["total_sessions"] == 1
    assert prof["stats"]["avg_band"] == 6.5

    # 2. cohort_progress
    students = [{"id": STU_1, "student_code": "H1", "full_name": "HV 1", "user_id": USER_1, "target_band": 6.5}]
    with (
        patch.object(cpa, "active_students_for_cohort", return_value=students),
        patch.object(cpa, "_homework_punctuality", return_value={STU_1: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None}}),
        patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
    ):
        cp = cpa.cohort_progress(db, COHORT)
    spk = cp["students"][0]["skills"]["speaking"]
    assert spk["attempts"] == 1
    assert spk["last_band"] == 6.5
    assert spk["recent_bands"] == [6.5]
    assert spk["last_activity"] == (BASE_DT + timedelta(minutes=10)).isoformat()

    # 3. admin_learner_profile.scores (uses Part 1 timestamp)
    person = Person(user=_profile_user_row(), student={"id": STU_1, "full_name": "HV 1"})
    with patch.object(alp, "supabase_admin", db):
        sc = alp.scores(person)
    assert len(sc["speaking"]) == 1
    assert sc["speaking"][0]["band"] == 6.5
    assert sc["speaking"][0]["at"] == BASE_DT.isoformat().replace("+00:00", "Z")


def test_count_rule_full_test_incomplete_and_legacy_single_part():
    sessions = [
        # Incomplete attempt (Part 3 failed)
        _mk_ft("f1", ATT_FAIL, 1, 6.5, offset_min=0),
        _mk_ft("f2", ATT_FAIL, 2, 7.0, offset_min=5),
        _mk_ft("f3", ATT_FAIL, 3, None, status="analysis_failed", offset_min=10),
        # Legacy single-part row with full_test_attempt_id
        _mk_ft("l1", ATT_LEGACY, 1, 6.0, offset_min=20),
    ]
    db = _PagedDB({
        "sessions": sessions,
        "writing_essays": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "dictation_sessions": [],
        "listening_attempts": [],
        "quiz_sessions": [],
        "mock_exam_sittings": [],
    })
    students = [{"id": STU_1, "student_code": "H1", "full_name": "HV 1", "user_id": USER_1, "target_band": 6.5}]
    with (
        patch.object(cpa, "active_students_for_cohort", return_value=students),
        patch.object(cpa, "_homework_punctuality", return_value={STU_1: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None}}),
        patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
    ):
        cp = cpa.cohort_progress(db, COHORT)
    spk = cp["students"][0]["skills"]["speaking"]
    assert spk["attempts"] == 2
    assert spk["last_band"] is None
    assert spk["recent_bands"] == []

    person = Person(user=_profile_user_row(), student={"id": STU_1, "full_name": "HV 1"})
    with patch.object(alp, "supabase_admin", db):
        sc = alp.scores(person)
    assert sc["speaking"] == []


def test_count_rule_profile_independent_error_blocks():
    db_ok = _PagedDB({
        "users": [_profile_user_row()],
        "sessions": [{"id": "s1", "user_id": USER_1, "mode": "practice", "part": 1,
                      "status": "completed", "overall_band": 6.5, "started_at": BASE_DT.isoformat(),
                      "sitting_id": None, "full_test_attempt_id": None}],
    })
    # Count fails -> total_sessions=None (mục 859: the page shows "—"), avg_band still computed.
    with (
        patch.object(auth, "supabase_admin", db_ok),
        patch.object(auth, "get_supabase_user", AsyncMock(return_value={"id": USER_1})),
        patch("services.speaking_session_links.learner_speaking_summary", side_effect=RuntimeError("count down")),
    ):
        prof = asyncio.run(auth.get_profile(Response(), authorization="Bearer x"))
    assert prof["stats"]["total_sessions"] is None
    assert prof["stats"]["stats_unavailable"] is True
    assert prof["stats"]["avg_band"] == 6.5

    # avg_band query fails -> avg_band=None, total_sessions still computed.
    with (
        patch.object(auth, "supabase_admin", db_ok),
        patch.object(auth, "get_supabase_user", AsyncMock(return_value={"id": USER_1})),
        patch.object(auth, "fetch_all", side_effect=RuntimeError("band down")),
        patch("services.speaking_session_links.learner_speaking_summary", return_value={"attempts_count": 4, "latest_band": 6.5}),
    ):
        prof2 = asyncio.run(auth.get_profile(Response(), authorization="Bearer x"))
    assert prof2["stats"]["total_sessions"] == 4
    assert prof2["stats"]["avg_band"] is None


def test_count_rule_profile_paging_over_1000():
    sessions = [
        {"id": f"s-{i:04d}", "user_id": USER_1, "mode": "practice", "part": 1,
         "status": "completed", "overall_band": 6.5, "started_at": BASE_DT.isoformat(),
         "sitting_id": None, "full_test_attempt_id": None}
        for i in range(1005)
    ]
    db = _PagedDB({"users": [_profile_user_row()], "sessions": sessions})
    with (
        patch.object(auth, "supabase_admin", db),
        patch.object(auth, "get_supabase_user", AsyncMock(return_value={"id": USER_1})),
    ):
        prof = asyncio.run(auth.get_profile(Response(), authorization="Bearer x"))
    assert prof["stats"]["total_sessions"] == 1005
    # Pagination order inside learner_speaking_summary includes "id" tie-breaker.
    session_orders = [o for t, o in db.queries if t == "sessions"]
    assert [("started_at", True), ("id", False)] in session_orders


def test_count_rule_cohort_speaking_sibling_error_degrades():
    db = _PagedDB(
        {
            "sessions": [_mk_ft("s1", ATT_FULL, 1, 6.5)],
            "writing_essays": [],
            "reading_test_attempts": [],
            "listening_test_attempts": [],
            "dictation_sessions": [],
            "listening_attempts": [],
        },
        fail_sibling_query=True,
    )
    students = [{"id": STU_1, "student_code": "H1", "full_name": "HV 1", "user_id": USER_1, "target_band": 6.5}]
    with (
        patch.object(cpa, "active_students_for_cohort", return_value=students),
        patch.object(cpa, "_homework_punctuality", return_value={STU_1: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None}}),
        patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
    ):
        cp = cpa.cohort_progress(db, COHORT)
    assert "speaking" in cp["degraded"]
    assert cp["students"][0]["skills"]["speaking"] is None


def test_count_rule_cohort_listening_segment_standalone_and_paging():
    # 1005 segmented dictation rows for ONE exercise -> collapses to 1 attempt.
    seg_rows = [
        {"id": f"seg-{i:04d}", "user_id": USER_1, "exercise_id": EX_1,
         "segment_idx": i % 5, "created_at": (BASE_DT + timedelta(seconds=i)).isoformat()}
        for i in range(1005)
    ]
    # 2 standalone exercise rows -> 2 attempts.
    standalone_rows = [
        {"id": "qa-1", "user_id": USER_1, "exercise_id": EX_2, "segment_idx": None,
         "created_at": (BASE_DT + timedelta(minutes=30)).isoformat()},
        {"id": "qa-2", "user_id": USER_1, "exercise_id": EX_2, "segment_idx": None,
         "created_at": (BASE_DT + timedelta(minutes=35)).isoformat()},
    ]
    db = _PagedDB({
        "sessions": [],
        "writing_essays": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "dictation_sessions": [{"id": "d1", "user_id": USER_1, "completed_at": (BASE_DT + timedelta(minutes=1)).isoformat()}],
        "listening_attempts": seg_rows + standalone_rows,
    })
    students = [{"id": STU_1, "student_code": "H1", "full_name": "HV 1", "user_id": USER_1, "target_band": 6.5}]
    with (
        patch.object(cpa, "active_students_for_cohort", return_value=students),
        patch.object(cpa, "_homework_punctuality", return_value={STU_1: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None}}),
        patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
    ):
        cp = cpa.cohort_progress(db, COHORT)
    ls = cp["students"][0]["skills"]["listening"]
    # 1 (dictation_sessions) + 1 (grouped EX_1) + 2 (standalone qa-1, qa-2) = 4
    assert ls["attempts"] == 4
    assert ls["last_activity"] == (BASE_DT + timedelta(minutes=35)).isoformat()


def test_count_rule_cohort_query_count_1_vs_30_students():
    def _run(n: int) -> int:
        students = [
            {"id": f"st-{i}", "student_code": f"H{i}", "full_name": f"HV {i}", "user_id": f"u-{i}", "target_band": 6.5}
            for i in range(n)
        ]
        sessions = [_mk_ft(f"s-{i}", f"att-{i}", 1, 6.5, user_id=f"u-{i}") for i in range(n)]
        db = _PagedDB({
            "sessions": sessions,
            "writing_essays": [],
            "reading_test_attempts": [],
            "listening_test_attempts": [],
            "dictation_sessions": [],
            "listening_attempts": [],
        })
        with (
            patch.object(cpa, "active_students_for_cohort", return_value=students),
            patch.object(cpa, "_homework_punctuality", return_value={s["id"]: {"assigned": 0, "submitted": 0, "late": 0, "missing": 0, "on_time_pct": None} for s in students}),
            patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
        ):
            cpa.cohort_progress(db, COHORT)
        return len(db.queries)

    assert _run(1) == _run(30)
