"""Behavioral tests for mục 849 Nhánh 2 (D-1079 · READ-FAILS-VISIBLE-1, admin):
Each site has BOTH:
  - a DB-failure case proving failure surfaces as null/flag (never fake 0 or blank), and
  - a genuinely-empty case proving real empty DB still returns 0 / clean flags.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers.admin import access_code_admin, sessions as admin_sessions, users_stats, vocab as admin_vocab


class _FakeQuery:
    def __init__(self, db: "_FakeDb", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple] = []
        self._count = None
        self._update = None
        self._limit = None
        self.not_ = SimpleNamespace(is_=lambda col, val: self._add_filter("not_is", col, val))

    def _add_filter(self, kind, col, val):
        self._filters.append((kind, col, val))
        return self

    def or_(self, expr):
        return self._add_filter("or_", None, expr)

    def is_(self, col, val):
        return self._add_filter("is_", col, val)

    def select(self, cols: str = "*", count=None):
        self._count = count
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    def lte(self, col, val):
        self._filters.append(("lte", col, val))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in_", col, set(vals)))
        return self

    def contains(self, col, val):
        self._filters.append(("contains", col, val))
        return self

    def order(self, col, desc=False):
        return self

    def range(self, start, end):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def update(self, payload):
        self._update = payload
        return self

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"Injected failure on {self._table}")
        if self._table in self._db.fail_on_select and self._update is None:
            raise RuntimeError(f"Injected select failure on {self._table}")
        if self._db.fail_fn and self._db.fail_fn(self._table, self._filters, self._update):
            raise RuntimeError(f"Injected conditional failure on {self._table}")
        rows = list(self._db.tables.get(self._table, []))
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "neq":
                rows = [r for r in rows if r.get(col) != val]
            elif kind == "in_":
                rows = [r for r in rows if r.get(col) in val]
            elif kind == "contains":
                rows = [
                    r for r in rows
                    if isinstance(r.get(col), dict) and all(r[col].get(k) == v for k, v in val.items())
                ]
            elif kind == "is_":
                rows = [r for r in rows if (r.get(col) is None if val == "null" else r.get(col) is val)]
            elif kind == "not_is":
                rows = [r for r in rows if (r.get(col) is not None if val == "null" else r.get(col) is not val)]
            elif kind == "or_":
                def _matches_or(row, expr):
                    for part in expr.split(","):
                        part = part.strip()
                        if part.endswith(".not.is.null"):
                            field = part[: -len(".not.is.null")]
                            if row.get(field) is not None:
                                return True
                        elif ".eq." in part:
                            field, target = part.split(".eq.", 1)
                            if str(row.get(field)) == target:
                                return True
                    return False

                rows = [r for r in rows if _matches_or(r, val)]
        if self._update is not None:
            for r in rows:
                r.update(self._update)
            return SimpleNamespace(data=rows, count=len(rows))
        total = len(rows)
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows, count=total if self._count == "exact" else None)


class _FakeDb:
    def __init__(self, tables, *, fail_tables=None, fail_on_select=None, fail_fn=None):
        self.tables = tables
        self.fail_tables = set(fail_tables or ())
        self.fail_on_select = set(fail_on_select or ())
        self.fail_fn = fail_fn

    def table(self, name):
        return _FakeQuery(self, name)


def test_list_users_sessions_today_failure_vs_real_zero(monkeypatch):
    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "email": "admin@example.com", "role": "admin"}

    monkeypatch.setattr(users_stats, "require_admin", _fake_admin)
    monkeypatch.setattr(users_stats, "get_users_code_summary", lambda _ids: {})
    monkeypatch.setattr(users_stats, "active_memberships_for_students", lambda *_a: [])

    base_users = [{"id": "u1", "email": "u1@example.com", "display_name": "An", "role": "student", "is_active": True}]
    db_fail = _FakeDb({"users": base_users, "sessions": [], "students": []}, fail_tables={"sessions"})
    monkeypatch.setattr(users_stats, "supabase_admin", db_fail)
    rows_fail = asyncio.run(users_stats.list_users(authorization="Bearer fake"))
    assert rows_fail[0]["sessions_today"] is None
    assert rows_fail[0]["sessions_today_lookup_failed"] is True

    db_empty = _FakeDb({"users": base_users, "sessions": [], "students": []})
    monkeypatch.setattr(users_stats, "supabase_admin", db_empty)
    rows_empty = asyncio.run(users_stats.list_users(authorization="Bearer fake"))
    assert rows_empty[0]["sessions_today"] == 0
    assert rows_empty[0]["sessions_today_lookup_failed"] is False


def test_admin_vocab_stats_partial_failure_contains_and_real_zero(monkeypatch):
    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "role": "admin"}

    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)

    # Empty DB -> real zeros and empty failures.
    db_empty = _FakeDb({"analytics_events": [], "user_vocabulary": [], "users": []})
    monkeypatch.setattr(admin_vocab, "supabase_admin", db_empty)
    res_empty = asyncio.run(admin_vocab.admin_vocab_stats(authorization="Bearer fake"))
    assert res_empty == {
        "fp_reports_total": 0,
        "vocab_bank_total": 0,
        "fp_rate_percent": 0.0,
        "users_with_vocab_enabled": 0,
        "failures": [],
    }

    # Only analytics_events fails -> fp_reports_total and fp_rate_percent are None, others succeed.
    db_partial = _FakeDb(
        {
            "analytics_events": [],
            "user_vocabulary": [{"id": "v1", "is_archived": False}, {"id": "v2", "is_archived": False}],
            "users": [
                {"id": "u1", "feature_flags": {"vocab_enabled": True}},
                {"id": "u2", "feature_flags": {"vocab_enabled": False}},
            ],
        },
        fail_tables={"analytics_events"},
    )
    monkeypatch.setattr(admin_vocab, "supabase_admin", db_partial)
    res_partial = asyncio.run(admin_vocab.admin_vocab_stats(authorization="Bearer fake"))
    assert res_partial["fp_reports_total"] is None
    assert res_partial["fp_rate_percent"] is None
    assert res_partial["vocab_bank_total"] == 2
    assert res_partial["users_with_vocab_enabled"] == 1
    assert res_partial["failures"] == ["fp_reports_total"]


def test_vocab_headword_lookup_failure_flags_top_words_and_d1(monkeypatch):
    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "role": "admin"}

    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)

    db_fail = _FakeDb(
        {
            "flashcard_review_log": [
                {"vocabulary_id": "v1", "user_id": "u1", "reviewed_at": "2026-12-24T01:00:00+00:00"},
            ],
            "user_d1_questions": [
                {"id": "q1", "vocabulary_id": "v1", "context_sentence": "S", "target_answer": "a"},
            ],
        },
        fail_tables={"user_vocabulary"},
    )
    monkeypatch.setattr(admin_vocab, "supabase_admin", db_fail)

    eng = admin_vocab._fc_compute_all("2026-12-01T00:00:00+00:00", 30)["stats"]["engagement"]
    assert eng["headword_lookup_failed"] is True
    assert eng["top_reviewed_words"][0]["headword"] is None
    assert eng["top_reviewed_words"][0]["headword_lookup_failed"] is True

    d1 = asyncio.run(
        admin_vocab.admin_list_d1_questions(
            source=None, active=None, user_id=None, offset=0, limit=50, authorization="Bearer fake",
        )
    )
    assert d1["headword_lookup_failed"] is True
    assert d1["items"][0]["headword"] is None
    assert d1["items"][0]["headword_lookup_failed"] is True

    # Success case: real headword returned and lookup_failed is False on both endpoints.
    db_ok = _FakeDb(
        {
            "flashcard_review_log": [
                {"vocabulary_id": "v1", "user_id": "u1", "reviewed_at": "2026-12-24T01:00:00+00:00"},
            ],
            "user_d1_questions": [
                {"id": "q1", "vocabulary_id": "v1", "context_sentence": "S", "target_answer": "a"},
            ],
            "user_vocabulary": [{"id": "v1", "headword": "abandon"}],
        }
    )
    monkeypatch.setattr(admin_vocab, "supabase_admin", db_ok)

    eng_ok = admin_vocab._fc_compute_all("2026-12-01T00:00:00+00:00", 30)["stats"]["engagement"]
    assert eng_ok["headword_lookup_failed"] is False
    assert eng_ok["top_reviewed_words"][0]["headword"] == "abandon"
    assert eng_ok["top_reviewed_words"][0]["headword_lookup_failed"] is False

    d1_ok = asyncio.run(
        admin_vocab.admin_list_d1_questions(
            source=None, active=None, user_id=None, offset=0, limit=50, authorization="Bearer fake",
        )
    )
    assert d1_ok["headword_lookup_failed"] is False
    assert d1_ok["items"][0]["headword"] == "abandon"
    assert d1_ok["items"][0]["headword_lookup_failed"] is False


def test_admin_get_alerts_sets_user_lookup_failed(monkeypatch):
    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "role": "admin"}

    monkeypatch.setattr(admin_sessions, "require_admin", _fake_admin)

    base_tables = {
        "sessions": [
            {"id": "s1", "user_id": "u1", "status": "error", "error_code": "ERR_BOOM"},
            {"id": "s2", "user_id": "u2", "status": "completed"},
        ],
        "responses": [{"id": "r1", "session_id": "s2", "grading_status": "failed"}],
        "users": [
            {"id": "u1", "email": "u1@example.com"},
            {"id": "u2", "email": "u2@example.com"},
        ],
    }

    # Failure on users email lookup (second except).
    db_fail_users = _FakeDb(base_tables, fail_tables={"users"})
    monkeypatch.setattr(admin_sessions, "supabase_admin", db_fail_users)
    res_users_fail = asyncio.run(admin_sessions.admin_get_alerts(authorization="Bearer fake"))
    assert res_users_fail["session_errors"][0]["user_lookup_failed"] is True
    assert res_users_fail["grading_failures"][0]["user_lookup_failed"] is True

    # Failure on grading-session lookup (first except, sessions.py:358-360) while users lookup succeeds.
    db_fail_gs = _FakeDb(
        base_tables,
        fail_fn=lambda table, filters, _update: table == "sessions" and any(k == "in_" for k, _, _ in filters),
    )
    monkeypatch.setattr(admin_sessions, "supabase_admin", db_fail_gs)
    res_gs_fail = asyncio.run(admin_sessions.admin_get_alerts(authorization="Bearer fake"))
    assert res_gs_fail["session_errors"][0]["user_lookup_failed"] is True
    assert res_gs_fail["session_errors"][0]["user_email"] == "u1@example.com"
    assert res_gs_fail["grading_failures"][0]["user_lookup_failed"] is True
    assert res_gs_fail["grading_failures"][0]["user_email"] == ""

    # Success case: both lookups succeed and emails are populated cleanly.
    db_ok = _FakeDb(base_tables)
    monkeypatch.setattr(admin_sessions, "supabase_admin", db_ok)
    res_ok = asyncio.run(admin_sessions.admin_get_alerts(authorization="Bearer fake"))
    assert res_ok["session_errors"][0]["user_lookup_failed"] is False
    assert res_ok["session_errors"][0]["user_email"] == "u1@example.com"
    assert res_ok["grading_failures"][0]["user_lookup_failed"] is False
    assert res_ok["grading_failures"][0]["user_email"] == "u2@example.com"


def test_access_code_update_marks_before_unavailable_without_blocking(monkeypatch):
    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "role": "admin"}

    audits = []
    monkeypatch.setattr(access_code_admin, "require_admin", _fake_admin)
    monkeypatch.setattr(
        access_code_admin,
        "_audit_entitlement",
        lambda actor, action, code_id, **kw: audits.append({"actor": actor, "action": action, "code_id": code_id, **kw}),
    )

    db = _FakeDb(
        {"access_codes": [{"id": "c1", "is_active": True, "note": "old"}]},
        fail_on_select={"access_codes"},
    )
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    payload = access_code_admin.PatchCodeRequest(is_active=False)
    updated = asyncio.run(access_code_admin.patch_access_code("c1", payload, authorization="Bearer fake"))
    assert updated["is_active"] is False
    assert audits[0]["before"] == {"before_unavailable": True}

    # Success case: real previous snapshot of changed fields is recorded in audit log.
    audits.clear()
    db_ok = _FakeDb({"access_codes": [{"id": "c1", "is_active": True, "note": "old"}]})
    monkeypatch.setattr(access_code_admin, "supabase_admin", db_ok)
    updated_ok = asyncio.run(access_code_admin.patch_access_code("c1", payload, authorization="Bearer fake"))
    assert updated_ok["is_active"] is False
    assert audits[0]["before"] == {"is_active": True}
    assert "before_unavailable" not in audits[0]["before"]
