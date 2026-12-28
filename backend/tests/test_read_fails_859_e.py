"""Mục 859 Nhánh 2 · Phần E: distinguish DB read failures from genuine 0/false/empty.

Covers:
1. services.access_code_permissions.get_completed_session_counts[_with_status]:
   failed RPC + failed fallback yields failed_uids (never silently 0); genuine
   0-usage users stay absent from failed_uids.
2. GET /admin/access-codes:
   - failed session count -> quota.used=None, quota.remaining=None (genuine 0 stays 0)
   - failed cohorts lookup -> cohort_name=None, cohort_lookup_failed=True
3. /api/flashcards/* endpoints listed in 859-bang-do.md:36-45:
   /due/count, /stacks, /stacks/{stack_id}, /stats, /vocab-topics.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

from routers import admin as admin_module
from routers import flashcards as fc_module
from services import access_code_permissions as acp


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _Exec:
    def __init__(self, data=None, count=None):
        self.data = data
        self.count = count


class _Query:
    def __init__(self, table: str, db):
        self._table = table
        self._db = db

    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def neq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def is_(self, *a, **k): return self
    def lte(self, *a, **k): return self
    def gte(self, *a, **k): return self
    def gt(self, *a, **k): return self
    def range(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self
    @property
    def not_(self): return self

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom {self._table}")
        return _Exec(
            data=list(self._db.tables.get(self._table, [])),
            count=self._db.counts.get(self._table, 0),
        )


class _DB:
    def __init__(self, tables=None, counts=None, fail_tables=None, rpc_exc=None, rpc_data=None):
        self.tables = tables or {}
        self.counts = counts or {}
        self.fail_tables = set(fail_tables or ())
        self.rpc_exc = rpc_exc
        self.rpc_data = rpc_data

    def table(self, name: str):
        return _Query(name, self)

    def rpc(self, _name: str, _params: dict):
        db = self

        class _Rpc:
            def execute(self):
                if db.rpc_exc is not None:
                    raise db.rpc_exc
                return _Exec(data=list(db.rpc_data or []))

        return _Rpc()


# ── 1. access_code_permissions completed-session counts ──────────────────────

def test_completed_counts_with_status_separates_failed_from_genuine_zero(monkeypatch):
    monkeypatch.setattr(acp, "supabase_admin", _DB(rpc_exc=RuntimeError("rpc down")))

    def _per_user(uid: str) -> int:
        if uid == "u_fail":
            raise RuntimeError("count down")
        return 0 if uid == "u_zero" else 3

    monkeypatch.setattr(acp, "get_user_completed_session_count", _per_user)

    counts, failed = acp.get_completed_session_counts_with_status(["u_fail", "u_zero", "u_three"])
    assert counts == {"u_zero": 0, "u_three": 3}
    assert failed == {"u_fail"}

    wrapped = acp.get_completed_session_counts(["u_fail", "u_zero", "u_three"])
    assert isinstance(wrapped, dict)
    assert wrapped == {"u_zero": 0, "u_three": 3}
    assert wrapped.failed_uids == frozenset({"u_fail"})


def test_completed_counts_rpc_success_keeps_absent_user_as_genuine_zero(monkeypatch):
    monkeypatch.setattr(
        acp,
        "supabase_admin",
        _DB(rpc_data=[{"user_id": "u_three", "n": 2}]),
    )
    counts, failed = acp.get_completed_session_counts_with_status(["u_zero", "u_three"])
    assert counts == {"u_three": 2}
    assert failed == set()


# ── 2. GET /admin/access-codes ───────────────────────────────────────────────

def test_list_access_codes_marks_failed_quota_and_cohort_lookup(monkeypatch):
    async def _ok(_authz):
        return {"id": "admin", "role": "admin"}

    tables = {
        "access_codes": [{
            "id": "c1", "code": "AAA-111", "is_used": True, "is_revoked": False,
            "is_active": True, "used_by": None, "used_at": None,
            "created_at": "2026-01-01T00:00:00Z", "permissions": ["all"],
            "session_limit": 5, "expires_at": None, "code_type": "direct",
            "cohort_id": "co1", "notes": None,
        }],
        "user_code_assignments": [
            {"code_id": "c1", "user_id": "u_fail", "is_active": True},
            {"code_id": "c1", "user_id": "u_zero", "is_active": True},
        ],
        "users": [
            {"id": "u_fail", "email": "fail@x.test", "display_name": "Fail"},
            {"id": "u_zero", "email": "zero@x.test", "display_name": "Zero"},
        ],
    }

    monkeypatch.setattr(admin_module, "require_admin", _ok)
    monkeypatch.setattr(admin_module, "supabase_admin", _DB(tables=tables, fail_tables={"cohorts"}))
    monkeypatch.setattr(
        admin_module,
        "get_completed_session_counts",
        lambda _uids: acp._CompletedSessionCounts({}, {"u_fail"}),
    )

    out = _run(admin_module.list_access_codes(authorization="Bearer x"))
    row = out[0]
    assert row["cohort_name"] is None
    assert row["cohort_lookup_failed"] is True

    by_uid = {u["user_id"]: u["quota"] for u in row["assigned_users"]}
    assert by_uid["u_fail"] == {
        "used": None,
        "limit": 5,
        "remaining": None,
        "limit_type": "per_user_via_code",
    }
    assert by_uid["u_zero"] == {
        "used": 0,
        "limit": 5,
        "remaining": 5,
        "limit_type": "per_user_via_code",
    }


def test_list_access_codes_genuine_cohort_and_zero_usage(monkeypatch):
    async def _ok(_authz):
        return {"id": "admin", "role": "admin"}

    tables = {
        "access_codes": [{
            "id": "c1", "code": "BBB-222", "is_used": True, "is_revoked": False,
            "is_active": True, "used_by": None, "used_at": None,
            "created_at": "2026-01-01T00:00:00Z", "permissions": ["all"],
            "session_limit": 5, "expires_at": None, "code_type": "direct",
            "cohort_id": "co1", "notes": None,
        }],
        "user_code_assignments": [{"code_id": "c1", "user_id": "u_zero", "is_active": True}],
        "users": [{"id": "u_zero", "email": "zero@x.test", "display_name": "Zero"}],
        "cohorts": [{"id": "co1", "name": "Lớp A"}],
    }

    monkeypatch.setattr(admin_module, "require_admin", _ok)
    monkeypatch.setattr(admin_module, "supabase_admin", _DB(tables=tables))
    monkeypatch.setattr(
        admin_module,
        "get_completed_session_counts",
        lambda _uids: acp._CompletedSessionCounts({}, set()),
    )

    out = _run(admin_module.list_access_codes(authorization="Bearer x"))
    row = out[0]
    assert row["cohort_name"] == "Lớp A"
    assert not row.get("cohort_lookup_failed")
    assert row["assigned_users"][0]["quota"]["used"] == 0
    assert row["assigned_users"][0]["quota"]["remaining"] == 5


# ── 3. /api/flashcards/* endpoints ───────────────────────────────────────────

def _patch_flashcards(monkeypatch, sb):
    async def _user(_authz):
        return {"id": "u1"}

    monkeypatch.setattr(fc_module, "get_supabase_user", _user)
    monkeypatch.setattr(fc_module, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc_module, "_user_sb", lambda _tok: sb)


def test_flashcards_due_count_returns_none_on_error_and_zero_when_empty(monkeypatch):
    _patch_flashcards(monkeypatch, _DB(fail_tables={"flashcard_reviews"}))
    with pytest.raises(HTTPException) as failure:  # mục 849: a failed count is a 503, never a number
        _run(fc_module.get_due_count(authorization="Bearer t"))
    assert failure.value.status_code == 503

    _patch_flashcards(monkeypatch, _DB())
    assert _run(fc_module.get_due_count(authorization="Bearer t")) == {"count": 0}


def test_flashcards_list_stacks_returns_none_counts_on_error_and_zero_when_empty(monkeypatch):
    tables = {"flashcard_stacks": [{"id": "s1", "name": "Manual 1", "type": "manual", "created_at": "2026-01-01"}]}
    _patch_flashcards(
        monkeypatch,
        _DB(tables=tables, fail_tables={"flashcard_reviews", "user_vocabulary", "flashcard_cards"}),
    )
    out = _run(fc_module.list_stacks(authorization="Bearer t"))
    by_id = {s["id"]: s["card_count"] for s in out["stacks"]}
    assert by_id == {
        "auto:due": None,
        "auto:all_vocab": None,
        "auto:recent": None,
        "auto:needs_review": None,
        "s1": None,
    }

    _patch_flashcards(monkeypatch, _DB(tables=tables))
    out_empty = _run(fc_module.list_stacks(authorization="Bearer t"))
    by_id_empty = {s["id"]: s["card_count"] for s in out_empty["stacks"]}
    assert by_id_empty == {
        "auto:due": 0,
        "auto:all_vocab": 0,
        "auto:recent": 0,
        "auto:needs_review": 0,
        "s1": 0,
    }


def test_flashcards_get_stack_returns_none_on_error_and_zero_when_empty(monkeypatch):
    tables = {"flashcard_stacks": [{"id": "s1", "name": "M1", "type": "manual", "filter_config": None, "created_at": "2026-01-01"}]}
    _patch_flashcards(monkeypatch, _DB(tables=tables, fail_tables={"flashcard_cards"}))
    assert _run(fc_module.get_stack("s1", authorization="Bearer t"))["card_count"] is None

    _patch_flashcards(monkeypatch, _DB(tables=tables))
    assert _run(fc_module.get_stack("s1", authorization="Bearer t"))["card_count"] == 0

    _patch_flashcards(monkeypatch, _DB(fail_tables={"user_vocabulary"}))
    assert _run(fc_module.get_stack("auto:recent", authorization="Bearer t"))["card_count"] is None


def test_flashcards_stats_returns_none_on_error_and_zero_when_empty(monkeypatch):
    _patch_flashcards(monkeypatch, _DB(fail_tables={"user_vocabulary", "flashcard_reviews", "flashcard_stacks"}))
    assert _run(fc_module.get_stats(authorization="Bearer t")) == {
        "total_vocab": None,
        "total_reviewed": None,
        "due_now": None,
        "manual_stacks": None,
        "failures": ["total_vocab", "total_reviewed", "due_now", "manual_stacks"],
    }

    _patch_flashcards(monkeypatch, _DB())
    assert _run(fc_module.get_stats(authorization="Bearer t")) == {
        "total_vocab": 0,
        "total_reviewed": 0,
        "due_now": 0,
        "manual_stacks": 0,
        "failures": [],
    }


def test_flashcards_vocab_topics_returns_none_on_error_and_false_when_empty(monkeypatch):
    _patch_flashcards(monkeypatch, _DB(fail_tables={"user_vocabulary"}))
    assert _run(fc_module.list_vocab_topics(authorization="Bearer t")) == {
        "topics": None,
        "has_uncategorized": None,
    }

    _patch_flashcards(monkeypatch, _DB())
    assert _run(fc_module.list_vocab_topics(authorization="Bearer t")) == {
        "topics": [],
        "has_uncategorized": False,
    }
