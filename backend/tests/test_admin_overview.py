"""Tests for routers/admin_overview.py (Sprint 12.4 — DEBT-ADMIN-IA-REFACTOR 4/8).

Surfaces under test:

  1. Auth gate — non-admin → 403.
  2. Empty DB returns zero counts (not null, not 500).
  3. Cache-Control: max-age=300 header set on success.
  4. Students bucketed by cohort with synthetic "Đại trà" for NULL.
  5. Active 7d / 30d union of writing + listening + speaking signals.
  6. Speaking avg_band filters to completed sessions only.
  7. Listening avg_score uses first-attempt-only rule (Sprint 11.5.1).
  8. Reading metrics use canonical attempts and first-attempt accuracy.
  9. Pending writing essays counted by delivered_at IS NULL.
  10. Access codes counted by code_type, excluding revoked.
  11. Error log counts (undismissed / 24h / 7d).
  12. Recent activity sorted DESC by timestamp, capped at 20.
  13. Email enrichment for user_ids present in activity feed.
  14. Speaking reads sessions.started_at (the table has no created_at, PC-J155).
  15. A failed read is logged at ERROR and listed in `partial_failures`.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4
from unittest.mock import AsyncMock, patch
from pathlib import Path
import re

import logging

import pytest
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError


_ROUTER_SOURCE = (Path(__file__).parents[1] / "routers" / "admin_overview.py").read_text()


# ── In-memory Supabase fake (reused pattern from test_error_logs.py) ──


# public.sessions columns as read from the STAGING catalog (read-only
# information_schema.columns, 2026-10-29, PC-J155; matches Web Manager's
# 20261029-1545 note): there is NO created_at. The fake rejects any other
# column in select/filters with PostgREST's 42703 error, like the real API.
SESSIONS_COLUMNS = frozenset({
    "id", "user_id", "mode", "part", "topic", "status", "overall_band",
    "band_fc", "band_lr", "band_gra", "band_p", "audio_url", "pdf_url",
    "tokens_used", "started_at", "completed_at", "error_code",
    "error_message", "failed_step", "last_error_at", "pdf_status",
    "last_regraded_at", "last_regraded_by", "regrade_count",
    "last_accessed_at", "audio_purged_at", "content_purged_at",
    "estimated_cost_usd", "sitting_id", "class_assignment_item_id",
    "full_test_attempt_id", "renderer_affinity", "resume_expires_at",
})
_TABLE_COLUMNS = {"sessions": SESSIONS_COLUMNS}
# Columns that no longer exist: PostgREST answers 42703 for them (migration 055
# dropped user_vocabulary.mastery_status; mastery is derived from flashcard_reviews).
_DROPPED_COLUMNS = {"user_vocabulary": frozenset({"mastery_status"})}


def _undefined_column(table, column):
    return APIError({"message": f"column {table}.{column} does not exist",
                     "code": "42703", "hint": None, "details": None})


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        # PostgREST exposes exact row count on .count when the query used
        # count="exact"; None otherwise.
        self.count = count


class _IsNot:
    def __init__(self, parent):
        self._parent = parent

    def is_(self, field, value):
        if value == "null":
            self._parent.filters.append((field, "not_null", None))
        else:
            self._parent.filters.append((field, "ne", value))
        return self._parent


class _TableQuery:
    def __init__(self, fake, table_name):
        self.fake = fake
        self.table_name = table_name
        self._mode = "select"
        self._payload = None
        self.filters: list[tuple[str, str, object]] = []
        self.in_filter: tuple[str, list] | None = None
        self.limit_n = None
        self._count_mode = None
        self._head = False
        self.order_fields: list[tuple[str, bool]] = []
        self.cursor_after: tuple[str, str] | None = None

    @property
    def not_(self):
        return _IsNot(self)

    def select(self, *_args, **_kw):
        self._mode = "select"
        self.selected = [c.strip() for c in (_args[0] if _args else "*").split(",")]
        self._count_mode = _kw.get("count")
        self._head = bool(_kw.get("head", False))
        return self

    def eq(self, field, value):
        self.filters.append((field, "eq", value))
        return self

    def gte(self, field, value):
        self.filters.append((field, "gte", value))
        return self

    def lte(self, field, value):
        self.filters.append((field, "lte", value))
        return self

    def or_(self, expression):
        if expression == "is_self_practice.is.false,self_practice_committed.is.true":
            self.filters.append(("self_practice_committed", "ne", False))
            return self
        if expression.startswith(("programme_id.eq.blackeye", "test_id.is.null,", "assignment_id.is.null,")):
            self.blackeye_filters = getattr(self, "blackeye_filters", []) + [expression]
            return self
        match = re.fullmatch(
            r"(created_at|started_at)\.gt\.(.*),and\(\1\.eq\.(.*),id\.gt\.(.*)\)",
            expression,
        )
        if not match or match.group(2) != match.group(3):
            raise AssertionError(f"unsupported fake cursor expression: {expression}")
        self.cursor_after = (match.group(1), match.group(2), match.group(4))
        return self

    def is_(self, field, value):
        if value == "null":
            self.filters.append((field, "is_null", None))
        else:
            self.filters.append((field, "eq", value))
        return self

    def in_(self, field, values):
        self.in_filter = (field, list(values))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def range(self, start, end):
        self.page_range = (start, end)
        return self

    def order(self, field, **kwargs):
        self.order_fields.append((field, bool(kwargs.get("desc", False))))
        return self

    def execute(self):
        if self.table_name in self.fake.failing:
            raise self.fake.failing[self.table_name]
        known = _TABLE_COLUMNS.get(self.table_name)
        if known is not None:
            used = [c for c in getattr(self, "selected", []) if c != "*"]
            used += [field for field, _op, _value in self.filters]
            for column in used:
                if column not in known:
                    raise _undefined_column(self.table_name, column)
        dropped = _DROPPED_COLUMNS.get(self.table_name, frozenset())
        for column in [c for c in getattr(self, "selected", []) if c != "*"] + [
            field for field, _op, _value in self.filters
        ]:
            if column in dropped:
                raise _undefined_column(self.table_name, column)
        rows = self.fake.tables.get(self.table_name, [])
        from blackeye_query_double import matches_blackeye_filter
        for expression in getattr(self, "blackeye_filters", []):
            if expression.startswith("assignment_id.is.null,assignment_id.not.in.(") and expression.endswith(")"):
                excluded = {
                    tok.strip()
                    for tok in expression[len("assignment_id.is.null,assignment_id.not.in.("):-1].split(",")
                    if tok.strip()
                }
                rows = [r for r in rows if r.get("assignment_id") is None or str(r.get("assignment_id")) not in excluded]
            else:
                rows = [r for r in rows if matches_blackeye_filter(r, expression)]
        matched = [r for r in rows if self._matches(r)]
        if self.cursor_after:
            cursor_col, cursor_ts, cursor_id = self.cursor_after
            matched = [
                row for row in matched
                if (str(row.get(cursor_col) or ""), str(row.get("id") or "")) > (cursor_ts, cursor_id)
            ]
        for field, desc in reversed(self.order_fields):
            matched.sort(key=lambda row: str(row.get(field) or ""), reverse=desc)
        # Exact count reflects ALL filter-matched rows, before limit paging.
        count = len(matched) if self._count_mode else None
        if self.limit_n is not None:
            matched = matched[: self.limit_n]
        if hasattr(self, "page_range"):
            start, end = self.page_range
            matched = matched[start:end + 1]
        if self.fake.response_cap is not None:
            matched = matched[: self.fake.response_cap]
        self.fake.executions.append((self.table_name, self._head, len(matched)))
        data = [] if self._head else matched
        return _Resp(data, count)

    def _matches(self, row):
        for field, op, value in self.filters:
            if "." in field:
                # Embedded-resource filter (`user_vocabulary.is_archived` on
                # flashcard_reviews, `!inner` join through vocabulary_id).
                sub_table, column = field.split(".", 1)
                parent = next(
                    (r for r in self.fake.tables.get(sub_table, [])
                     if r.get("id") == row.get("vocabulary_id")),
                    None,
                )
                row_val = None if parent is None else parent.get(column)
            else:
                row_val = row.get(field)
            if op == "eq" and row_val != value:
                return False
            if op == "ne" and row_val == value:
                return False
            if op == "gte" and (row_val is None or row_val < value):
                return False
            if op == "lte" and (row_val is None or row_val > value):
                return False
            if op == "is_null" and row_val is not None:
                return False
            if op == "not_null" and row_val is None:
                return False
        if self.in_filter:
            field, values = self.in_filter
            if row.get(field) not in values:
                return False
        return True


class _FakeSupabase:
    def __init__(self):
        self.response_cap: int | None = None
        self.failing: dict[str, Exception] = {}
        self.executions: list[tuple[str, bool, int]] = []
        self.tables: dict[str, list[dict]] = {
            "students":      [],
            "cohorts":       [],
            "sessions":      [],
            "writing_essays": [],
            "listening_test_attempts": [],
            "reading_test_attempts": [],
            "dictation_sessions": [],
            "listening_content":  [],
            "user_vocabulary":    [],
            "flashcard_reviews":  [],
            "grammar_recommendations": [],
            "error_logs":    [],
            "access_codes":  [],
            "users":         [],
        }

    def table(self, name: str):
        return _TableQuery(self, name)


# ── Fixtures ──────────────────────────────────────────────────────────


_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}


@pytest.fixture
def fake_db(monkeypatch):
    fake = _FakeSupabase()
    monkeypatch.setattr("routers.admin_overview.supabase_admin", fake)
    monkeypatch.setattr("routers.admin.supabase_admin", fake)
    return fake


@pytest.fixture
def client(fake_db):
    from main import app
    with patch("routers.admin_overview.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        with TestClient(app) as c:
            yield c


def _iso(delta_days: float = 0) -> str:
    """ISO timestamp shifted by `delta_days` from now (negative = past)."""
    return (datetime.now(timezone.utc) + timedelta(days=delta_days)).isoformat()


# ── Auth gate ────────────────────────────────────────────────────────


class TestAuth:
    def test_non_admin_blocked(self, fake_db):
        # Patch require_admin to raise like a non-admin request.
        from fastapi import HTTPException
        from main import app

        async def deny(_):
            raise HTTPException(403, "không có quyền")

        with patch("routers.admin_overview.require_admin", new=deny):
            with TestClient(app) as c:
                r = c.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.status_code == 403


# ── Empty DB returns zero counts ─────────────────────────────────────


class TestEmpty:
    def test_zero_counts_no_errors(self, client):
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["students"]["total"] == 0
        assert body["students"]["active_7d"] == 0
        assert body["students"]["by_cohort"] == []
        assert body["skills"]["speaking"]["sessions_total"] == 0
        assert body["skills"]["speaking"]["avg_band_7d"] is None
        assert body["skills"]["writing"]["essays_total"] == 0
        assert body["skills"]["writing"]["feedback_pending"] == 0
        assert body["skills"]["listening"]["attempts_total"] == 0
        assert body["skills"]["listening"]["avg_score_7d"] is None
        assert body["skills"]["reading"]["attempts_total"] == 0
        assert body["skills"]["reading"]["avg_score_7d"] is None
        assert body["errors"]["undismissed"] == 0
        assert body["access_codes"]["active"] == 0
        assert body["recent_activity"] == []
        assert "generated_at" in body


# ── Vocab learning count (migration 055 dropped mastery_status) ──────


class TestVocabLearning:
    def _seed(self, fake_db):
        fake_db.tables["user_vocabulary"] = [
            {"id": "v-new", "is_archived": False},        # no review yet → learning
            {"id": "v-mastered", "is_archived": False},   # meets the rule → mastered
            {"id": "v-archived", "is_archived": True},    # archived, never counted
            {"id": "v-lapsed", "is_archived": False},     # lapse_count 1 → learning
            {"id": "v-short", "is_archived": False},      # interval 20 → learning
        ]
        fake_db.tables["flashcard_reviews"] = [
            {"id": "r1", "vocabulary_id": "v-mastered",
             "interval_days": 21, "lapse_count": 0, "review_count": 3},
            {"id": "r2", "vocabulary_id": "v-archived",
             "interval_days": 40, "lapse_count": 0, "review_count": 9},
            {"id": "r3", "vocabulary_id": "v-lapsed",
             "interval_days": 30, "lapse_count": 1, "review_count": 5},
            {"id": "r4", "vocabulary_id": "v-short",
             "interval_days": 20, "lapse_count": 0, "review_count": 4},
        ]

    def test_learning_count_is_active_words_minus_mastered(self, client, fake_db):
        self._seed(fake_db)
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["skills"]["vocab"]["words_total"] == 5
        # 4 non-archived words, 1 of them mastered.
        assert body["skills"]["vocab"]["due_review_today"] == 3
        assert "vocab_learning" not in body["partial_failures"]

    def test_never_filters_the_dropped_mastery_status_column(self, client, fake_db):
        # The fake answers 42703 for user_vocabulary.mastery_status exactly like
        # PostgREST after migration 055; the old query turned that into a
        # partial failure and a 0 on the admin tile.
        self._seed(fake_db)
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []

    def test_dropped_column_guard_rejects_the_old_query(self, fake_db):
        with pytest.raises(APIError) as excinfo:
            fake_db.table("user_vocabulary").select(
                "id", count="exact", head=True
            ).eq("mastery_status", "learning").execute()
        assert excinfo.value.code == "42703"

    def test_failed_mastered_count_reports_the_block_once(self, client, fake_db):
        self._seed(fake_db)
        fake_db.failing["flashcard_reviews"] = APIError({
            "message": "canceling statement due to statement timeout",
            "code": "57014", "hint": None, "details": None,
        })
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == ["vocab_learning"]
        assert body["skills"]["vocab"]["due_review_today"] == 0


# ── Cache-Control header ─────────────────────────────────────────────


class TestCacheControl:
    def test_cache_control_header_set(self, client):
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.status_code == 200
        assert r.headers.get("cache-control") == "max-age=300"


# ── Student counts + cohort buckets ──────────────────────────────────


class TestStudents:
    def test_total_students_counted(self, client, fake_db):
        fake_db.tables["students"] = [
            {"id": f"s{i}", "user_id": f"u{i}", "cohort_id": None,
             "created_at": _iso(-1)} for i in range(5)
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["students"]["total"] == 5

    def test_cohort_buckets_with_synthetic_dai_tra(self, client, fake_db):
        fake_db.tables["cohorts"] = [
            {"id": "c1", "name": "Lớp A", "is_active": True},
            {"id": "c2", "name": "Lớp B", "is_active": True},
        ]
        fake_db.tables["students"] = [
            {"id": "s1", "user_id": "u1", "cohort_id": "c1", "created_at": _iso(-1)},
            {"id": "s2", "user_id": "u2", "cohort_id": "c1", "created_at": _iso(-1)},
            {"id": "s3", "user_id": "u3", "cohort_id": "c2", "created_at": _iso(-1)},
            {"id": "s4", "user_id": "u4", "cohort_id": None, "created_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        buckets = {b["cohort_name"]: b["count"] for b in r.json()["students"]["by_cohort"]}
        assert buckets["Lớp A"] == 2
        assert buckets["Lớp B"] == 1
        assert buckets["Chưa vào lớp"] == 1

    def test_archived_cohorts_grouped_once_after_active_and_before_none(self):
        from routers.admin_overview import _bucket_students_by_cohort

        students = [
            {"id": "s-active", "cohort_id": None},
            {"id": "s-both", "cohort_id": None},
            {"id": "s-arch-two", "cohort_id": None},
            {"id": "s-none", "cohort_id": None},
        ]
        memberships = [
            {"student_id": "s-active", "cohort_id": "c-active"},
            {"student_id": "s-both", "cohort_id": "c-active"},
            {"student_id": "s-both", "cohort_id": "c-arch-1"},
            {"student_id": "s-arch-two", "cohort_id": "c-arch-1"},
            {"student_id": "s-arch-two", "cohort_id": "c-arch-2"},
        ]
        out = _bucket_students_by_cohort(
            students, {"c-active": "Lớp Đang Học"}, memberships, cohorts_ok=True
        )
        assert out == [
            {"cohort_id": "c-active", "cohort_name": "Lớp Đang Học", "count": 2},
            {"cohort_id": None, "cohort_name": "Lớp đã lưu trữ", "count": 1},
            {"cohort_id": None, "cohort_name": "Chưa vào lớp", "count": 1},
        ]

    def test_archived_cohorts_fallback_without_memberships(self):
        from routers.admin_overview import _bucket_students_by_cohort

        students = [
            {"id": "s1", "cohort_id": "c-active"},
            {"id": "s2", "cohort_id": "c-arch"},
            {"id": "s3", "cohort_id": None},
        ]
        out = _bucket_students_by_cohort(
            students, {"c-active": "Lớp A"}, None, cohorts_ok=True
        )
        assert out == [
            {"cohort_id": "c-active", "cohort_name": "Lớp A", "count": 1},
            {"cohort_id": None, "cohort_name": "Lớp đã lưu trữ", "count": 1},
            {"cohort_id": None, "cohort_name": "Chưa vào lớp", "count": 1},
        ]

    def test_zero_active_cohorts_vs_failed_cohorts_read(self):
        from routers.admin_overview import _bucket_students_by_cohort

        students = [
            {"id": "s1", "cohort_id": "c-arch-1"},
            {"id": "s2", "cohort_id": "c-arch-2"},
            {"id": "s3", "cohort_id": None},
        ]
        # Cohorts query succeeded with zero active cohorts: archived rows collapse.
        ok_empty = _bucket_students_by_cohort(students, {}, None, cohorts_ok=True)
        assert ok_empty == [
            {"cohort_id": None, "cohort_name": "Lớp đã lưu trữ", "count": 2},
            {"cohort_id": None, "cohort_name": "Chưa vào lớp", "count": 1},
        ]
        # Cohorts query failed ("cohorts" in partial_failures): never mislabel as archived.
        failed = _bucket_students_by_cohort(students, {}, None, cohorts_ok=False)
        assert all(r["cohort_name"] != "Lớp đã lưu trữ" for r in failed)
        assert failed[-1] == {"cohort_id": None, "cohort_name": "Chưa vào lớp", "count": 1}


# ── Active 7d / 30d signals ──────────────────────────────────────────


class TestActiveUsers:
    def test_active_7d_unions_reading_listening_sessions_writing(self, client, fake_db):
        # Four different users, each touching one surface in the last 7d.
        fake_db.tables["students"] = [
            {"id": "stu1", "user_id": "u-writer", "cohort_id": None, "created_at": _iso(-10)},
        ]
        fake_db.tables["sessions"] = [
            {"id": "sess1", "user_id": "u-speaker", "overall_band": 6.5,
             "status": "completed", "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        fake_db.tables["listening_test_attempts"] = [
            {"id": "att1", "user_id": "u-listener", "test_id": "t1",
             "status": "in_progress", "score": None, "grading_details": [],
             "created_at": _iso(-2), "submitted_at": None},
        ]
        fake_db.tables["reading_test_attempts"] = [
            {"id": "read1", "user_id": "u-reader", "test_id": "rt1",
             "status": "in_progress", "score": None, "grading_details": [],
             "created_at": _iso(-2), "submitted_at": None},
        ]
        fake_db.tables["writing_essays"] = [
            {"id": "ess1", "student_id": "stu1", "status": "delivered",
             "delivered_at": _iso(-1), "created_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["students"]["active_7d"] == 4

    def test_active_7d_excludes_older_activity(self, client, fake_db):
        fake_db.tables["sessions"] = [
            {"id": "old", "user_id": "u-old", "overall_band": 6.0,
             "status": "completed", "started_at": _iso(-20), "completed_at": _iso(-20)},
            {"id": "new", "user_id": "u-new", "overall_band": 6.0,
             "status": "completed", "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        body = r.json()
        assert body["students"]["active_7d"] == 1
        assert body["students"]["active_30d"] == 2


# ── Skill-specific metrics ───────────────────────────────────────────


class TestSpeakingMetrics:
    def test_avg_band_filters_completed_only(self, client, fake_db):
        # 1 completed, 1 in_progress (band=None) — only completed counted.
        fake_db.tables["sessions"] = [
            {"id": "s1", "user_id": "u1", "overall_band": 7.0,
             "status": "completed", "started_at": _iso(-1), "completed_at": _iso(-1)},
            {"id": "s2", "user_id": "u1", "overall_band": None,
             "status": "in_progress", "started_at": _iso(-1), "completed_at": None},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["skills"]["speaking"]["avg_band_7d"] == 7.0

    def test_avg_band_null_when_no_completed(self, client, fake_db):
        fake_db.tables["sessions"] = [
            {"id": "s1", "user_id": "u1", "overall_band": None,
             "status": "in_progress", "started_at": _iso(-1), "completed_at": None},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["skills"]["speaking"]["avg_band_7d"] is None


class TestListeningFirstAttempt:
    @pytest.mark.parametrize("mixed", [False, True])
    def test_self_check_is_activity_but_not_scored_evidence(self, client, fake_db, mixed):
        self_check = {"q_num": 2, "self_check": True, "correct": None}
        rows = [{"id": "self", "user_id": "u1", "test_id": "self-test",
                 "status": "submitted", "score": 0, "grading_details": [self_check],
                 "created_at": _iso(-1), "submitted_at": _iso(-1)}]
        if mixed:
            rows.append({**rows[0], "id": "mixed", "test_id": "mixed-test", "score": 1,
                         "grading_details": [{"q_num": 1, "correct": True}, self_check]})
        fake_db.tables["listening_test_attempts"] = rows
        response = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert response.status_code == 200
        body = response.json()
        assert body["skills"]["listening"]["avg_score_7d"] == (1.0 if mixed else None)
        assert body["skills"]["listening"]["attempts_7d"] == len(rows)
        feed = [r for r in body["recent_activity"] if r["skill"] == "listening"]
        assert len(feed) == len(rows)
        assert sorted(r["score"] or "" for r in feed) == (["", "1/1"] if mixed else [""])

    def test_avg_accuracy_uses_first_attempt_per_user_test(self, client, fake_db):
        # Audit 2026-07-17: nguồn = listening_test_attempts; avg = % đúng
        # (score/số câu) của lượt ĐẦU per (user, test) — retry không tính.
        def _att(i, score, days_ago):
            return {"id": f"a{i}", "user_id": "u1", "test_id": "t1",
                    "status": "submitted", "score": score,
                    "grading_details": [{"q_num": q + 1} for q in range(10)],
                    "created_at": _iso(-days_ago), "submitted_at": _iso(-days_ago)}
        fake_db.tables["listening_test_attempts"] = [
            _att(1, 5, 1),      # first attempt: 5/10 = 0.5
            _att(2, 9, 0.5),    # retry — ignored for avg
            _att(3, 10, 0.25),  # retry — ignored for avg
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["skills"]["listening"]["avg_score_7d"] == 0.5
        # But raw attempts_7d counts all 3 (engagement signal).
        assert r.json()["skills"]["listening"]["attempts_7d"] == 3

    def test_dictation_counts_surface(self, client, fake_db):
        fake_db.tables["dictation_sessions"] = [
            {"id": "d1", "user_id": "u9", "accuracy": 0.9,
             "section_title": "Section 1", "test_id_external": "ILR-LIS-LSN-L01",
             "completed_at": _iso(-1), "created_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        body = r.json()
        assert body["skills"]["listening"]["dictation_total"] == 1
        assert body["skills"]["listening"]["dictation_7d"] == 1
        # phiên chép chính tả cũng tính active user
        assert body["students"]["active_7d"] == 1
        # và vào feed hoạt động với accuracy %
        feed = [r2 for r2 in body["recent_activity"] if "chép chính tả" in r2["action"]]
        assert feed and feed[0]["score"] == "90%"


class TestReadingFirstAttempt:
    def test_only_reading_query_requests_anonymous_source_column(self, client, fake_db):
        selected_by_table: dict[str, list[list[str]]] = {}
        orig_table = fake_db.table

        def _spy_table(name: str):
            q = orig_table(name)
            orig_select = q.select

            def _spy_select(*args, **kwargs):
                res = orig_select(*args, **kwargs)
                selected_by_table.setdefault(name, []).append(list(getattr(q, "selected", [])))
                return res

            q.select = _spy_select
            return q

        fake_db.table = _spy_table
        resp = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert resp.status_code == 200
        tables_with_anon_src = {
            table for table, calls in selected_by_table.items()
            if any("anon_src" in cols for cols in calls)
        }
        assert tables_with_anon_src == {"reading_test_attempts"}

    def test_avg_accuracy_uses_first_attempt_per_user_test(self, client, fake_db):
        def _att(i, score, days_ago):
            return {"id": f"r{i}", "user_id": "u-reader", "test_id": "rt1",
                    "status": "submitted", "score": score,
                    "grading_details": [{"q_num": q + 1} for q in range(20)],
                    "created_at": _iso(-days_ago), "submitted_at": _iso(-days_ago)}

        fake_db.tables["reading_test_attempts"] = [
            _att(1, 12, 1),     # canonical first attempt: 60%
            _att(2, 18, 0.5),   # retry must not inflate the average
        ]
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["skills"]["reading"] == {
            "attempts_total": 2,
            "attempts_7d": 2,
            "avg_score_7d": 0.6,
        }
        row = next(item for item in body["recent_activity"] if item["skill"] == "reading")
        assert row["link"] == "/admin/dashboard/reading-attempts"
        assert row["score"] in {"12/20", "18/20"}

    def test_anonymous_sources_are_deduped_without_collapsing_unknown_owners(self, client, fake_db):
        def _anon(row_id, source, score, hours):
            return {"id": row_id, "user_id": None, "anon_src": source, "test_id": "rt1",
                    "status": "submitted", "score": score,
                    "grading_details": [{"q_num": q + 1} for q in range(10)],
                    "created_at": _iso(-hours / 24), "submitted_at": _iso(-hours / 24)}

        fake_db.tables["reading_test_attempts"] = [
            _anon("same-first", "hash-a", 4, 8),
            _anon("same-retry", "hash-a", 10, 4),
            _anon("other-source", "hash-b", 8, 3),
            _anon("unknown-a", None, 6, 2),
            _anon("unknown-b", None, 10, 1),
        ]
        reading = client.get("/admin/overview", headers=_ADMIN_AUTH).json()["skills"]["reading"]
        # hash-a contributes 40% once; hash-b 80%; two unknown owners remain
        # separate (60%, 100%) instead of collapsing into one NULL identity.
        assert reading["avg_score_7d"] == 0.7

    def test_reads_every_page_across_server_cap_and_seven_day_boundary(self, client, fake_db):
        fake_db.response_cap = 1000
        old = [
            {"id": f"old-{i:04d}", "user_id": f"old-user-{i}", "anon_src": None,
             "test_id": "rt-old", "status": "submitted", "score": 0,
             "grading_details": [{"q_num": q + 1} for q in range(20)],
             "created_at": _iso(-10 - i / 10000), "submitted_at": _iso(-10 - i / 10000)}
            for i in range(100)
        ]
        recent = [
            {"id": f"new-{i:04d}", "user_id": f"new-user-{i}", "anon_src": None,
             "test_id": "rt-new", "status": "submitted", "score": 20,
             "grading_details": [{"q_num": q + 1} for q in range(20)],
             "created_at": _iso(-1 - i / 10000), "submitted_at": _iso(-1 - i / 10000)}
            for i in range(1005)
        ]
        # Deliberately reverse physical storage order: correctness must come
        # from the stable query order + cursor, not fixture insertion order.
        fake_db.tables["reading_test_attempts"] = list(reversed(old + recent))

        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["skills"]["reading"] == {
            "attempts_total": 1105,
            "attempts_7d": 1005,
            "avg_score_7d": 1.0,
        }
        data_pages = [
            item for item in fake_db.executions
            if item[0] == "reading_test_attempts" and not item[1]
        ]
        assert [page[2] for page in data_pages] == [1000, 105]
        assert body["students"]["active_7d"] == 1005


class TestWritingPending:
    def test_pending_counts_undelivered(self, client, fake_db):
        fake_db.tables["writing_essays"] = [
            {"id": "e1", "student_id": "s1", "status": "pending",
             "delivered_at": None, "created_at": _iso(-1)},
            {"id": "e2", "student_id": "s1", "status": "graded",
             "delivered_at": None, "created_at": _iso(-1)},
            {"id": "e3", "student_id": "s1", "status": "delivered",
             "delivered_at": _iso(-1), "created_at": _iso(-2)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.json()["skills"]["writing"]["feedback_pending"] == 2


# ── Access codes by type ─────────────────────────────────────────────


class TestAccessCodes:
    def test_counted_by_type_excludes_revoked(self, client, fake_db):
        fake_db.tables["access_codes"] = [
            {"id": "ac1", "code_type": "mass",   "is_active": True,  "is_revoked": False},
            {"id": "ac2", "code_type": "mass",   "is_active": True,  "is_revoked": False},
            {"id": "ac3", "code_type": "direct", "is_active": True,  "is_revoked": False},
            {"id": "ac4", "code_type": "staff",  "is_active": True,  "is_revoked": False},
            {"id": "ac5", "code_type": "mass",   "is_active": False, "is_revoked": False},
            {"id": "ac6", "code_type": "mass",   "is_active": True,  "is_revoked": True},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        ac = r.json()["access_codes"]
        assert ac["active"] == 4
        assert ac["by_type"] == {"mass": 2, "direct": 1, "staff": 1}


# ── Error log counts ─────────────────────────────────────────────────


class TestErrorCounts:
    def test_undismissed_24h_7d(self, client, fake_db):
        fake_db.tables["error_logs"] = [
            {"id": "e1", "level": "error", "occurred_at": _iso(-0.5),  "dismissed_at": None},
            {"id": "e2", "level": "error", "occurred_at": _iso(-2),    "dismissed_at": None},
            {"id": "e3", "level": "error", "occurred_at": _iso(-10),   "dismissed_at": None},
            {"id": "e4", "level": "error", "occurred_at": _iso(-0.5),  "dismissed_at": _iso(-0.1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        e = r.json()["errors"]
        assert e["undismissed"] == 3
        assert e["last_24h"] == 2  # e1 (-0.5d) and e4 (-0.5d) within 24h
        assert e["last_7d"] == 3   # e1 + e2 + e4


# ── Recent activity feed ─────────────────────────────────────────────


class TestRecentActivity:
    def test_sorted_desc_by_timestamp(self, client, fake_db):
        fake_db.tables["sessions"] = [
            {"id": "old", "user_id": "u1", "overall_band": 6.5, "status": "completed",
             "started_at": _iso(-3), "completed_at": _iso(-3)},
            {"id": "new", "user_id": "u1", "overall_band": 7.0, "status": "completed",
             "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        feed = r.json()["recent_activity"]
        assert len(feed) == 2
        assert feed[0]["timestamp"] > feed[1]["timestamp"]

    def test_capped_at_20_rows(self, client, fake_db):
        # 30 attempts in last 30d.
        fake_db.tables["listening_test_attempts"] = [
            {"id": f"a{i}", "user_id": "u1", "test_id": f"t{i}",
             "status": "submitted", "score": 8,
             "grading_details": [{"q_num": q + 1} for q in range(10)],
             "created_at": _iso(-(i / 10)), "submitted_at": _iso(-(i / 10))}
            for i in range(30)
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert len(r.json()["recent_activity"]) == 20

    def test_email_enrichment(self, client, fake_db):
        fake_db.tables["users"] = [
            {"id": "u1", "email": "user1@x"},
        ]
        fake_db.tables["sessions"] = [
            {"id": "s1", "user_id": "u1", "overall_band": 6.5, "status": "completed",
             "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        feed = r.json()["recent_activity"]
        assert feed[0]["user_email"] == "user1@x"

    def test_links_populated_for_speaking_and_writing(self, client, fake_db):
        fake_db.tables["students"] = [
            {"id": "stu1", "user_id": "u1", "cohort_id": None, "created_at": _iso(-10)},
        ]
        fake_db.tables["sessions"] = [
            {"id": "s1", "user_id": "u1", "overall_band": 6.5, "status": "completed",
             "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        fake_db.tables["writing_essays"] = [
            {"id": "e1", "student_id": "stu1", "status": "graded",
             "delivered_at": None, "created_at": _iso(-2)},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        feed = r.json()["recent_activity"]
        speaking_row = next(a for a in feed if a["skill"] == "speaking")
        writing_row = next(a for a in feed if a["skill"] == "writing")
        assert speaking_row["link"] == "/result?session_id=s1"
        assert writing_row["link"] == "/admin/writing/grade?essay_id=e1"


# ── PC-J155: sessions.started_at + partial failures ──────────────────


class TestSessionsStartedAt:
    def test_speaking_metrics_read_started_at(self, client, fake_db):
        # Rows shaped like staging public.sessions: started_at, no created_at.
        fake_db.tables["sessions"] = [
            {"id": "sp1", "user_id": "u-speak", "overall_band": 6.0,
             "status": "completed", "started_at": _iso(-2), "completed_at": _iso(-2)},
            {"id": "sp2", "user_id": "u-speak", "overall_band": 7.0,
             "status": "completed", "started_at": _iso(-1), "completed_at": _iso(-1)},
            {"id": "sp3", "user_id": "u-old", "overall_band": 5.0,
             "status": "completed", "started_at": _iso(-12), "completed_at": _iso(-12)},
            {"id": "sp4", "user_id": "u-pending", "overall_band": None,
             "status": "in_progress", "started_at": _iso(-0.5), "completed_at": None},
        ]
        r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["skills"]["speaking"]["sessions_total"] == 4
        assert body["skills"]["speaking"]["sessions_7d"] == 3
        assert body["skills"]["speaking"]["avg_band_7d"] == 6.5
        assert body["students"]["active_7d"] == 2      # u-speak, u-pending
        assert body["students"]["active_30d"] == 3     # + u-old
        speaking = [a for a in body["recent_activity"] if a["skill"] == "speaking"]
        assert [a["link"] for a in speaking] == [
            "/result?session_id=sp2", "/result?session_id=sp1", "/result?session_id=sp3"]
        assert all(a["action"] == "Hoàn thành buổi Speaking" for a in speaking)
        assert body["partial_failures"] == []

    def test_fake_rejects_sessions_created_at_like_postgrest(self, fake_db):
        # Guard on the guard: the fake must fail the pre-fix query exactly
        # as staging did, or the test above could pass vacuously.
        q = (fake_db.table("sessions")
             .select("id, user_id, overall_band, created_at, completed_at, status")
             .gte("created_at", _iso(-30)))
        with pytest.raises(APIError) as excinfo:
            q.execute()
        assert excinfo.value.code == "42703"


class TestPartialFailures:
    def test_failed_read_is_reported_and_logged_at_error(self, client, fake_db, caplog):
        fake_db.failing["listening_test_attempts"] = APIError({
            "message": "canceling statement due to statement timeout",
            "code": "57014", "hint": None, "details": None})
        fake_db.tables["sessions"] = [
            {"id": "s1", "user_id": "u1", "overall_band": 7.0, "status": "completed",
             "started_at": _iso(-1), "completed_at": _iso(-1)},
        ]
        with caplog.at_level(logging.WARNING, logger="routers.admin_overview"):
            r = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert r.status_code == 200, r.text
        body = r.json()
        # Both listening reads (recent rows + head count) hit the table.
        assert body["partial_failures"] == ["listening_recent", "listening_total"]
        # Unaffected blocks still carry their real numbers.
        assert body["skills"]["speaking"]["avg_band_7d"] == 7.0
        records = [rec for rec in caplog.records if "partial fetch failed" in rec.getMessage()]
        assert [rec.levelno for rec in records] == [logging.ERROR, logging.ERROR]
        assert "block=listening_recent code=57014 schema_error=False" in records[0].getMessage()

    def test_schema_error_flagged_in_log(self, client, fake_db, caplog):
        fake_db.failing["sessions"] = _undefined_column("sessions", "created_at")
        with caplog.at_level(logging.WARNING, logger="routers.admin_overview"):
            body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == ["sessions_recent", "sessions_total"]
        messages = [rec.getMessage() for rec in caplog.records
                    if rec.levelno == logging.ERROR]
        assert any("block=sessions_recent code=42703 schema_error=True" in m for m in messages)

    def test_reading_window_failure_reported(self, client, fake_db):
        fake_db.failing["reading_test_attempts"] = RuntimeError("connection reset")
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == ["reading_recent", "reading_total"]

    def test_all_reads_ok_reports_no_partial_failures(self, client):
        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []


def test_blackeye_lookup_failure_is_partial_and_never_reads_attempts(client, fake_db, caplog):
    fake_db.failing["listening_tests"] = RuntimeError("connection reset")
    fake_db.tables["listening_test_attempts"] = [
        {"id": "private-attempt", "user_id": "private-learner", "test_id": "be",
         "status": "submitted", "score": 1, "grading_details": [{"q_num": 1}],
         "created_at": _iso(-1), "submitted_at": _iso(-1)},
        {"id": "ordinary-attempt", "user_id": "ordinary-learner", "test_id": "plain",
         "status": "submitted", "created_at": _iso(-2), "submitted_at": _iso(-2)},
    ]
    fake_db.tables["users"] = [
        {"id": "private-learner", "email": "private@example.invalid"},
    ]
    fake_db.tables["sessions"] = [
        {"id": "speaking-session", "user_id": "speaker", "overall_band": 7.0,
         "status": "completed", "started_at": _iso(-1), "completed_at": _iso(-1)},
    ]
    fake_db.tables["writing_essays"] = [
        {"id": "essay", "student_id": "writer", "status": "pending", "created_at": _iso(-1)},
    ]

    with caplog.at_level(logging.ERROR, logger="routers.admin_overview"):
        response = client.get("/admin/overview", headers=_ADMIN_AUTH)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["partial_failures"] == ["listening_recent", "listening_total", "study_sources"]
    assert body["skills"]["speaking"]["sessions_total"] == 1
    assert body["skills"]["speaking"]["avg_band_7d"] == 7.0
    assert body["skills"]["writing"]["essays_total"] == 1
    assert body["skills"]["listening"]["attempts_total"] == 0
    assert body["skills"]["listening"]["attempts_7d"] == 0
    assert body["skills"]["listening"]["avg_score_7d"] is None
    assert body["students"]["active_7d"] == 1
    assert body["students"]["active_30d"] == 1
    assert not any(table == "listening_test_attempts" for table, _, _ in fake_db.executions)
    for sentinel in ("private-attempt", "private-learner", "private@example.invalid",
                     "ordinary-attempt", "ordinary-learner"):
        assert sentinel not in response.text
    for block in ("listening_recent", "listening_total", "study_sources"):
        assert any(f"block={block}" in record.getMessage() for record in caplog.records
                   if record.levelno == logging.ERROR)


def test_blackeye_admin_overview_excludes_activity_counts_and_identity(client, fake_db):
    fake_db.tables["listening_tests"] = [
        {"id": "be", "programme_id": "blackeye-v5-upper-listening", "metadata": {}},
        {"id": "plain", "programme_id": "ielts", "metadata": {}},
    ]
    fake_db.tables["users"] = [{"id": "private-learner", "email": "private@example.invalid"}]
    fake_db.tables["listening_test_attempts"] = [
        {"id": "private-attempt", "user_id": "private-learner", "test_id": "be", "status": "submitted", "created_at": _iso(-1)},
        {"id": "ordinary-attempt", "user_id": "ordinary-learner", "test_id": "plain", "status": "in_progress", "created_at": _iso(-2)},
    ]
    r = client.get("/admin/overview", headers=_ADMIN_AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["skills"]["listening"]["attempts_total"] == 1
    assert r.json()["skills"]["listening"]["attempts_7d"] == 1
    for sentinel in ("private-attempt", "private-learner", "private@example.invalid"):
        assert sentinel not in r.text


def test_get_admin_overview_runs_db_reads_off_event_loop(fake_db):
    import asyncio
    import json
    import threading
    from routers import admin_overview

    loop_thread_id: list[int] = []
    read_thread_ids: list[int] = []
    orig_table = fake_db.table

    def _recording_table(name):
        read_thread_ids.append(threading.get_ident())
        return orig_table(name)

    fake_db.table = _recording_table
    fake_db.failing["error_logs"] = RuntimeError("db timeout")

    async def _call():
        loop_thread_id.append(threading.get_ident())
        return await admin_overview.get_admin_overview(authorization="Bearer test")

    with patch.object(admin_overview, "require_admin", AsyncMock(return_value={"id": "admin-1"})):
        response = asyncio.run(_call())

    assert response.status_code == 200
    assert response.headers["cache-control"] == "max-age=300"
    assert loop_thread_id
    assert read_thread_ids
    assert all(tid != loop_thread_id[0] for tid in read_thread_ids)
    # Bounded shared 4-worker pool (1386 / D-1843): reads run off event loop across <= 4 threads.
    assert 1 <= len(set(read_thread_ids)) <= 4
    body = json.loads(response.body)
    assert "errors_undismissed" in body["partial_failures"]


class TestOverviewWindowPagination655:
    def test_1311_speaking_sessions_counted_completely_past_1000_cap(self, client, fake_db):
        # 1,004 older sessions (8..29d ago) + 307 recent sessions (<=6d ago) across 35 users
        now = datetime.now(timezone.utc)
        rows = []
        for i in range(1004):
            ts = (now - timedelta(days=29) + timedelta(minutes=i * 25)).isoformat()
            rows.append({
                "id": f"old-{i:04d}",
                "user_id": f"u-{i % 35:02d}",
                "overall_band": 6.0,
                "status": "completed",
                "started_at": ts,
                "completed_at": ts,
            })
        for i in range(307):
            ts = (now - timedelta(days=6) + timedelta(minutes=i * 25)).isoformat()
            rows.append({
                "id": f"new-{i:04d}",
                "user_id": f"u-{i % 35:02d}",
                "overall_band": 7.0,
                "status": "completed",
                "started_at": ts,
                "completed_at": ts,
            })
        fake_db.tables["sessions"] = rows
        fake_db.response_cap = 1000

        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []
        assert body["skills"]["speaking"]["sessions_7d"] == 307
        assert body["skills"]["speaking"]["avg_band_7d"] == 7.0
        assert body["students"]["active_7d"] == 35
        assert body["students"]["active_30d"] == 35
        assert body["recent_activity"][0]["link"] == "/result?session_id=new-0306"

    def test_tied_timestamps_at_page_boundary_neither_drop_nor_duplicate(self, client, fake_db):
        now = datetime.now(timezone.utc)
        same_ts = (now - timedelta(hours=2)).isoformat()
        fake_db.tables["sessions"] = [
            {
                "id": f"tie-{i:04d}",
                "user_id": f"tu-{i:04d}",
                "overall_band": 7.0,
                "status": "completed",
                "started_at": same_ts,
                "completed_at": same_ts,
            }
            for i in range(1005)
        ]
        fake_db.response_cap = 1000

        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []
        assert body["skills"]["speaking"]["sessions_7d"] == 1005
        assert body["students"]["active_7d"] == 1005

    def test_under_1000_rows_reads_single_page_only(self, client, fake_db):
        fake_db.tables["sessions"] = [
            {
                "id": f"s-{i:03d}",
                "user_id": "u-1",
                "overall_band": 6.5,
                "status": "completed",
                "started_at": _iso(-1),
                "completed_at": _iso(-1),
            }
            for i in range(5)
        ]
        fake_db.response_cap = 1000

        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []
        # 1 paginated window read + 1 total exact count
        sess_execs = [e for e in fake_db.executions if e[0] == "sessions"]
        assert len(sess_execs) == 2

    def test_second_page_failure_discards_partial_rows_and_records_block(self, client, fake_db):
        from routers import admin_overview

        now = datetime.now(timezone.utc)
        fake_db.tables["sessions"] = [
            {
                "id": f"s-{i:04d}",
                "user_id": f"u-{i:04d}",
                "overall_band": 7.0,
                "status": "completed",
                "started_at": (now - timedelta(days=1) + timedelta(seconds=i)).isoformat(),
                "completed_at": (now - timedelta(days=1) + timedelta(seconds=i)).isoformat(),
            }
            for i in range(1005)
        ]
        fake_db.response_cap = 1000
        orig_table = fake_db.table
        calls = {"n": 0}

        def _fail_second_page(name):
            q = orig_table(name)
            if name == "sessions":
                orig_exec = q.execute

                def _exec():
                    if not getattr(q, "_head", False):
                        calls["n"] += 1
                        if calls["n"] == 2:
                            raise RuntimeError("page 2 boom")
                    return orig_exec()

                q.execute = _exec
            return q

        with patch.object(admin_overview.supabase_admin, "table", side_effect=_fail_second_page):
            body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()

        assert calls["n"] == 2
        assert "sessions_recent" in body["partial_failures"]
        assert body["skills"]["speaking"]["sessions_7d"] == 0
        assert body["skills"]["speaking"]["avg_band_7d"] is None
        assert body["students"]["active_7d"] == 0

    def test_listening_blackeye_hidden_ids_fetched_once_across_multiple_pages(self, client, fake_db):
        from routers import admin_overview

        now = datetime.now(timezone.utc)
        fake_db.tables["listening_tests"] = [
            {"id": "be-1", "programme_id": "blackeye-v5-upper-listening", "metadata": {}},
        ]
        fake_db.tables["listening_test_attempts"] = [
            {
                "id": f"la-{i:04d}",
                "user_id": "lu-1",
                "test_id": "plain",
                "status": "submitted",
                "score": 1,
                "grading_details": [{"q_num": 1}],
                "created_at": (now - timedelta(days=2) + timedelta(seconds=i)).isoformat(),
                "submitted_at": (now - timedelta(days=2) + timedelta(seconds=i)).isoformat(),
            }
            for i in range(1005)
        ]
        fake_db.response_cap = 1000
        with patch.object(
            admin_overview.blackeye,
            "hidden_test_ids",
            wraps=admin_overview.blackeye.hidden_test_ids,
        ) as spy:
            body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()

        assert spy.call_count == 1
        assert body["partial_failures"] == []
        assert body["skills"]["listening"]["attempts_7d"] == 1005

    def test_real_postgrest_query_preserves_both_filter_and_cursor_or_params(self):
        from postgrest import SyncPostgrestClient
        from routers import admin_overview
        from services.writing_self_practice import apply_committed_essay_filter

        pg = SyncPostgrestClient("https://example.supabase.co/rest/v1")
        q_listening = admin_overview._apply_hidden_tests(
            pg.from_("listening_test_attempts").select("id,test_id,created_at"),
            ["be-1"],
        ).or_("created_at.gt.2026-12-01T00:00:00+00:00,and(created_at.eq.2026-12-01T00:00:00+00:00,id.gt.x1)")
        listening_ors = [v for k, v in q_listening.request.params.multi_items() if k == "or"]
        assert len(listening_ors) == 2
        assert any("test_id.not.in.(be-1)" in expr for expr in listening_ors)
        assert any("and(created_at.eq." in expr for expr in listening_ors)

        q_writing = apply_committed_essay_filter(
            pg.from_("writing_essays").select("id,created_at")
        ).or_("created_at.gt.2026-12-01T00:00:00+00:00,and(created_at.eq.2026-12-01T00:00:00+00:00,id.gt.w1)")
        writing_ors = [v for k, v in q_writing.request.params.multi_items() if k == "or"]
        assert len(writing_ors) == 2
        assert any("self_practice_committed" in expr for expr in writing_ors)
        assert any("and(created_at.eq." in expr for expr in writing_ors)


class TestAccessCodesPagination655:
    def test_1200_access_codes_counted_past_1000_cap(self, client, fake_db):
        rows = []
        for i in range(1200):
            code_type = "mass" if i < 600 else ("direct" if i < 1000 else "staff")
            revoked = i % 10 == 0
            rows.append({
                "id": f"ac-{i:04d}",
                "code_type": code_type,
                "is_active": True,
                "is_revoked": revoked,
            })
        fake_db.tables["access_codes"] = rows
        fake_db.response_cap = 1000

        body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()
        assert body["partial_failures"] == []
        # 10% revoked across each slice -> active = 540 + 360 + 180 = 1080
        assert body["access_codes"]["active"] == 1080
        assert body["access_codes"]["by_type"] == {"mass": 540, "direct": 360, "staff": 180}

    def test_access_codes_cap_hit_records_partial_failure(self, client, fake_db):
        from routers import admin_overview

        fake_cap = [
            {"id": f"ac-{i:05d}", "code_type": "mass", "is_active": True, "is_revoked": False}
            for i in range(20_000)
        ]
        with patch.object(admin_overview.supabase_paging, "fetch_all", return_value=fake_cap):
            body = client.get("/admin/overview", headers=_ADMIN_AUTH).json()

        assert "access_codes" in body["partial_failures"]
        assert body["access_codes"]["active"] == 0
        assert body["access_codes"]["by_type"] == {"mass": 0, "direct": 0, "staff": 0}


class TestPartialFailuresContract655:
    """Behavioral replacement for the regex scraper in admin-overview-next-behavior.test.mjs."""

    EXPECTED_BLOCKS = (
        "access_codes",
        "activity_emails",
        "cohorts",
        "dictation_recent",
        "dictation_total",
        "errors_24h",
        "errors_7d",
        "errors_undismissed",
        "essays_pending",
        "essays_recent",
        "essays_total",
        "grammar_recent",
        "listening_content_count",
        "listening_recent",
        "listening_total",
        "reading_recent",
        "reading_total",
        "sessions_recent",
        "sessions_total",
        "students",
        "study_sources",
        "vocab_learning",
        "vocab_total",
    )

    @pytest.mark.parametrize(
        "table,expected",
        [
            ("students", {"students"}),
            ("cohorts", {"cohorts"}),
            ("sessions", {"sessions_recent", "sessions_total"}),
            ("writing_essays", {"essays_recent", "essays_total", "essays_pending"}),
            ("listening_test_attempts", {"listening_recent", "listening_total"}),
            ("reading_test_attempts", {"reading_recent", "reading_total"}),
            ("dictation_sessions", {"dictation_recent", "dictation_total"}),
            ("listening_content", {"listening_content_count"}),
            ("user_vocabulary", {"vocab_total", "vocab_learning", "study_sources"}),
            ("flashcard_reviews", {"vocab_learning"}),
            ("grammar_recommendations", {"grammar_recent"}),
            ("error_logs", {"errors_undismissed", "errors_24h", "errors_7d"}),
            ("access_codes", {"access_codes"}),
            ("users", {"activity_emails"}),
            ("quiz_sessions", {"study_sources"}),
        ],
    )
    def test_each_failed_table_reports_exact_partial_failure_blocks(
        self, client, fake_db, table, expected
    ):
        now = datetime.now(timezone.utc)
        if table == "users":
            fake_db.tables["sessions"] = [
                {
                    "id": "sess-1",
                    "user_id": "u-activity-1",
                    "overall_band": 7.0,
                    "started_at": (now - timedelta(hours=2)).isoformat(),
                    "completed_at": (now - timedelta(hours=1)).isoformat(),
                    "status": "completed",
                }
            ]
        fake_db.failing[table] = RuntimeError(f"boom:{table}")
        res = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert res.status_code == 200
        reported = set(res.json()["partial_failures"])
        assert reported == expected

    def test_union_of_table_failures_matches_known_contract_blocks(self, client, fake_db):
        now = datetime.now(timezone.utc)
        observed: set[str] = set()
        tables = (
            "students",
            "cohorts",
            "sessions",
            "writing_essays",
            "listening_test_attempts",
            "reading_test_attempts",
            "dictation_sessions",
            "listening_content",
            "user_vocabulary",
            "flashcard_reviews",
            "grammar_recommendations",
            "error_logs",
            "access_codes",
            "users",
            "quiz_sessions",
        )
        for table in tables:
            fake_db.failing.clear()
            fake_db.tables.clear()
            if table == "users":
                fake_db.tables["sessions"] = [
                    {
                        "id": "sess-1",
                        "user_id": "u-activity-1",
                        "overall_band": 7.0,
                        "started_at": (now - timedelta(hours=2)).isoformat(),
                        "completed_at": (now - timedelta(hours=1)).isoformat(),
                        "status": "completed",
                    }
                ]
            fake_db.failing[table] = RuntimeError(f"boom:{table}")
            res = client.get("/admin/overview", headers=_ADMIN_AUTH)
            assert res.status_code == 200
            observed.update(res.json()["partial_failures"])
        assert sorted(observed) == list(self.EXPECTED_BLOCKS)


class TestStudySources783:
    """Mục 783 · D-977: active learner counts include non-exam study sources."""

    def test_exercise_only_learners_count(self, client, fake_db):
        iso = lambda d: (datetime.now(timezone.utc) - timedelta(days=d)).isoformat()
        fake_db.tables["students"] = [{"id": "s1", "user_id": "u-item", "cohort_id": None}]
        fake_db.tables["quiz_sessions"] = [
            {"id": "q1", "user_id": "u-quiz", "started_at": iso(2)},
            {"id": "q2", "user_id": "u-quiz20", "started_at": iso(20)},
            {"id": "q3", "user_id": "u-old", "started_at": iso(40)},
        ]
        fake_db.tables["flashcard_review_log"] = [
            {"id": "f1", "user_id": "u-card", "reviewed_at": iso(1)},
            {"id": "f2", "user_id": "u-quiz", "reviewed_at": iso(1)},
        ]
        fake_db.tables["course_lesson_progress"] = [
            {"lesson_id": "l1", "user_id": "u-lesson", "opened_at": iso(3)},
        ]
        fake_db.tables["class_assignment_items"] = [
            {"id": "i1", "student_id": "s1", "assignment_id": "a-normal", "submitted_at": iso(3)},
        ]
        res = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["students"]["active_7d"] == 4
        assert data["students"]["active_30d"] == 5
        assert "study_sources" not in data["partial_failures"]

    def test_blackeye_class_assignment_items_excluded(self, client, fake_db):
        iso = lambda d: (datetime.now(timezone.utc) - timedelta(days=d)).isoformat()
        fake_db.tables["students"] = [
            {"id": "s-be", "user_id": "u-blackeye", "cohort_id": None},
            {"id": "s-ok", "user_id": "u-normal", "cohort_id": None},
        ]
        fake_db.tables["class_assignments"] = [
            {"id": "a-be", "skill": "listening", "content_id": "t-1", "content_config": {"programme_id": "blackeye-v5-upper-listening"}},
            {"id": "a-ok", "skill": "listening", "content_id": "t-2", "content_config": {}},
        ]
        fake_db.tables["class_assignment_items"] = [
            {"id": "i-be", "student_id": "s-be", "assignment_id": "a-be", "submitted_at": iso(1)},
            {"id": "i-ok", "student_id": "s-ok", "assignment_id": "a-ok", "submitted_at": iso(1)},
        ]
        res = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["students"]["active_7d"] == 1
        assert data["students"]["active_30d"] == 1
        assert "study_sources" not in data["partial_failures"]

    def test_blackeye_exclusion_lookup_failure_reports_study_sources(self, client, fake_db, monkeypatch):
        from routers import admin_overview

        def _boom(*_args, **_kwargs):
            raise RuntimeError("blackeye list unavailable")

        monkeypatch.setattr(admin_overview.blackeye, "exclude_assignments", _boom)
        res = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert res.status_code == 200, res.text
        data = res.json()
        assert "study_sources" in data["partial_failures"]

    def test_course_lesson_progress_tiebreaks_same_opened_at_by_user_id(self, client, fake_db, monkeypatch):
        from types import SimpleNamespace
        from routers import admin_overview

        same_ts = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        all_rows = [
            {"lesson_id": "l-1", "user_id": f"u-{i:04d}", "opened_at": same_ts}
            for i in range(5)
        ]

        class _CompositeQuery:
            def __init__(self, rows):
                self._rows = list(rows)
                self._orders = []
                self._limit = 1000
                self._cursor = None

            def select(self, *_a, **_kw):
                return self

            def gte(self, col, val):
                self._rows = [r for r in self._rows if r[col] >= val]
                return self

            def lte(self, col, val):
                self._rows = [r for r in self._rows if r[col] <= val]
                return self

            def or_(self, expr):
                m = re.fullmatch(
                    r"opened_at\.gt\.([^,]+),and\(opened_at\.eq\.([^,]+),lesson_id\.gt\.([^,]+)\),and\(opened_at\.eq\.([^,]+),lesson_id\.eq\.([^,]+),user_id\.gt\.([^)]+)\)",
                    expr,
                )
                assert m and m.group(1) == m.group(2) == m.group(4) and m.group(3) == m.group(5), expr
                self._cursor = (m.group(1), m.group(3), m.group(6))
                return self

            def order(self, col):
                self._orders.append(col)
                return self

            def limit(self, n):
                self._limit = n
                return self

            def execute(self):
                rows = self._rows
                if self._cursor is not None:
                    ct, ck, cu = self._cursor
                    rows = [r for r in rows if (r["opened_at"], r["lesson_id"], r["user_id"]) > (ct, ck, cu)]
                rows = sorted(rows, key=lambda r: tuple(r[c] for c in self._orders))
                return SimpleNamespace(data=rows[:self._limit])

        orig_table = fake_db.table
        monkeypatch.setattr(admin_overview, "_READING_ATTEMPT_PAGE", 2)
        monkeypatch.setattr(
            fake_db,
            "table",
            lambda name: _CompositeQuery(all_rows) if name == "course_lesson_progress" else orig_table(name),
        )
        res = client.get("/admin/overview", headers=_ADMIN_AUTH)
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["students"]["active_7d"] == 5
        assert data["students"]["active_30d"] == 5
        assert "study_sources" not in data["partial_failures"]
