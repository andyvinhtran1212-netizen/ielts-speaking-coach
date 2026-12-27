"""Tests for 1160 / D-1518 PR 2 Commit 3: deterministic tie-breakers on staff paging.

Reuses `_TieShuffleDB` (fixed seed 1160) so tied timestamps are shuffled on
EVERY query execution, reproducing Postgres nondeterminism across pages.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from routers import admin_vocab, error_logs, listening
from routers.admin import vocab as admin_vocab_v2
from routers.listening import attempts as listening_attempts
from services import essay_service, student_service
from tests.test_page_order_stable_1160 import _TieShuffleDB


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


async def _fake_admin(_auth):
    return {"id": "admin-1", "role": "admin"}


def _tied_rows(prefix: str, n: int, ts_field: str, extra: dict | None = None) -> list[dict]:
    # Two values, so each tie group (30 of 60 rows) straddles a 20-row page.
    # Three groups of 20 would match the pages and hide a missing tie-breaker.
    ts_values = ["2026-12-26T10:00:00+00:00", "2026-12-25T10:00:00+00:00"]
    rows = []
    for i in range(n):
        row = {"id": f"{prefix}-{i:04d}", ts_field: ts_values[i % len(ts_values)]}
        if extra:
            row.update(extra)
        rows.append(row)
    return rows


def test_admin_vocab_list_stable_across_pages(monkeypatch):
    rows = _tied_rows("v", 60, "updated_at", {"headword": "word", "category": "work"})
    db = _TieShuffleDB({"vocab_cards": rows}, seed=1160)
    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_vocab, "supabase_admin", db)

    seen: list[str] = []
    for offset in (0, 20, 40):
        res = _run(admin_vocab.list_vocab(category=None, q=None, limit=20, offset=offset, authorization="Bearer x"))
        assert res["total"] == 60
        seen.extend(w["id"] for w in res["words"])
    assert len(seen) == 60
    assert len(set(seen)) == 60
    assert seen == sorted(seen, key=lambda rid: (next(r["updated_at"] for r in rows if r["id"] == rid), rid), reverse=True)


def test_admin_d1_questions_list_stable_across_pages(monkeypatch):
    rows = _tied_rows("d1", 60, "created_at", {"vocabulary_id": None, "user_id": "u-1"})
    db = _TieShuffleDB({"user_d1_questions": rows}, seed=1160)
    monkeypatch.setattr(admin_vocab_v2, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_vocab_v2, "supabase_admin", db)

    seen: list[str] = []
    for offset in (0, 20, 40):
        res = _run(admin_vocab_v2.admin_list_d1_questions(
            source=None, active=None, user_id=None, offset=offset, limit=20, authorization="Bearer x",
        ))
        assert res["total"] == 60
        seen.extend(item["id"] for item in res["items"])
    assert len(seen) == 60
    assert len(set(seen)) == 60


def test_admin_lemma_overrides_list_stable_across_pages(monkeypatch):
    rows = _tied_rows("lo", 60, "created_at", {"original_word": "running", "lemma": "run"})
    db = _TieShuffleDB({"lemma_overrides": rows}, seed=1160)
    monkeypatch.setattr(admin_vocab_v2, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_vocab_v2, "supabase_admin", db)

    seen: list[str] = []
    for offset in (0, 20, 40):
        res = _run(admin_vocab_v2.admin_list_lemma_overrides(
            search=None, offset=offset, limit=20, authorization="Bearer x",
        ))
        assert res["total"] == 60
        seen.extend(item["id"] for item in res["items"])
    assert len(seen) == 60
    assert len(set(seen)) == 60


def test_error_logs_list_and_backend_5xx_order_with_id_tiebreaker(monkeypatch):
    # Keep all 60 error_logs rows inside the 24h window so the probe query runs too.
    rows = [
        {"id": f"err-{i:04d}", "occurred_at": "2026-12-26T10:00:00+00:00", "source": "backend", "level": "error", "url": "/x", "extra": {}}
        for i in range(60)
    ]
    db = _TieShuffleDB({"error_logs": rows}, seed=1160)
    monkeypatch.setattr(error_logs, "require_admin", _fake_admin)
    monkeypatch.setattr(error_logs, "supabase_admin", db)

    seen: list[str] = []
    for offset in (0, 20, 40):
        res = _run(error_logs.list_error_logs(authorization="Bearer x", limit=20, offset=offset))
        seen.extend(item["id"] for item in res["items"])
    assert len(seen) == 60
    assert len(set(seen)) == 60

    monkeypatch.setattr(error_logs, "_BACKEND_5XX_PAGE_SIZE", 20)
    monkeypatch.setattr(error_logs, "_BACKEND_5XX_MAX_PAGES", 3)
    monkeypatch.setattr(error_logs, "_BACKEND_5XX_MAX_ROWS", 60)
    db.calls.clear()
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    # Add 1 extra row so probe query at range(60, 60) executes too.
    rows.append({"id": "err-0060", "occurred_at": "2026-12-26T10:00:00+00:00", "source": "backend", "level": "error", "url": "/x", "extra": {}})
    stats = error_logs._compute_backend_5xx_24h(now)
    assert stats["truncated"] is True
    for table, orders, _rng in db.calls:
        assert table == "error_logs"
        assert orders[-1] == ("id", True, False)


def test_listening_admin_content_and_attempts_stable_across_pages(monkeypatch):
    content_rows = _tied_rows("lc", 60, "created_at", {"status": "draft", "test_id": "t-1"})
    attempt_rows = _tied_rows("la", 60, "created_at", {"user_id": "u-1", "test_id": "t-1", "status": "submitted"})
    db = _TieShuffleDB({"listening_content": content_rows, "listening_test_attempts": attempt_rows}, seed=1160)
    monkeypatch.setattr(listening, "require_admin", _fake_admin)
    monkeypatch.setattr(listening, "supabase_admin", db)
    monkeypatch.setattr(listening.blackeye, "exclude_tests", lambda _db, q, key="test_id": q)
    monkeypatch.setattr(listening_attempts, "require_admin", _fake_admin)
    monkeypatch.setattr(listening_attempts, "supabase_admin", db)
    monkeypatch.setattr(listening_attempts.blackeye, "exclude_tests", lambda _db, q, key="test_id": q)
    monkeypatch.setattr(listening_attempts, "_rows_by_id", lambda *_a, **_kw: {})

    seen_content: list[str] = []
    for offset in (0, 20, 40):
        res = _run(listening.admin_list_listening_content(
            status="all", limit=20, offset=offset, authorization="Bearer x",
        ))
        assert res["total"] == 60
        seen_content.extend(r["id"] for r in res["items"])
    assert len(seen_content) == 60 and len(set(seen_content)) == 60

    seen_attempts: list[str] = []
    for offset in (0, 20, 40):
        res = _run(listening_attempts.admin_list_listening_attempts(
            user_query=None, test_query=None, test_type=None, status=None,
            limit=20, offset=offset, authorization="Bearer x",
        ))
        assert res["total"] == 60
        seen_attempts.extend(r["id"] for r in res["items"])
    assert len(seen_attempts) == 60 and len(set(seen_attempts)) == 60


def test_student_service_list_and_listening_summary_stable(monkeypatch):
    students = _tied_rows("stu", 60, "created_at", {"archived_at": None})
    # >1000 rows so _fetch_all spans multiple pages with tied created_at.
    attempts = _tied_rows("att", 1050, "created_at", {
        "user_id": "u-1", "test_id": "t-1", "status": "submitted",
        "score": 30, "grading_details": {},
        "started_at": "2026-12-26T09:00:00+00:00",
        "submitted_at": "2026-12-26T10:00:00+00:00",
    })
    dictations = _tied_rows("dic", 1050, "created_at", {
        "user_id": "u-1", "accuracy": 0.8, "completed_at": "2026-12-26T10:00:00+00:00",
    })
    db = _TieShuffleDB({
        "students": students,
        "listening_test_attempts": attempts,
        "dictation_sessions": dictations,
        "users": [{"id": "u-1", "email": "a@example.com"}],
    }, seed=1160)
    monkeypatch.setattr(student_service, "supabase_admin", db)
    monkeypatch.setattr(student_service, "_attach_cohort_memberships", lambda _rows: True)
    import services.listening_blackeye as blackeye
    monkeypatch.setattr(blackeye, "exclude_tests", lambda _db, q, key="test_id": q)

    seen_students: list[str] = []
    for offset in (0, 20, 40):
        page = student_service.list_students(limit=20, offset=offset)
        seen_students.extend(r["id"] for r in page)
    assert len(seen_students) == 60 and len(set(seen_students)) == 60

    db.calls.clear()
    summary = student_service._listening_summary("u-1")
    assert summary is not None
    assert summary["attempts_submitted"] == 1050
    assert summary["dictation_total"] == 1050
    paged_calls = [c for c in db.calls if c[0] in ("listening_test_attempts", "dictation_sessions")]
    assert len(paged_calls) == 4
    for _table, orders, _rng in paged_calls:
        assert orders[-1] == ("id", True, False)


def test_essay_service_list_and_reaper_stable(monkeypatch):
    essays = _tied_rows("es", 60, "created_at", {
        "deleted_at": None, "self_practice_committed": True,
        "is_self_practice": False, "sitting_id": None, "status": "submitted",
    })
    db = _TieShuffleDB({"writing_essays": essays}, seed=1160)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "_enrich_essay_queue_rows", lambda rows: rows)

    seen: list[str] = []
    for offset in (0, 20, 40):
        page = essay_service.list_essays(limit=20, offset=offset)
        seen.extend(r["id"] for r in page)
    assert len(seen) == 60 and len(set(seen)) == 60

    # Fallback path when self_practice columns are missing
    orig_table = db.table
    first_call = {"done": False}

    class _RaiseMissingOnce:
        def __init__(self, q):
            self._q = q

        def __getattr__(self, name):
            attr = getattr(self._q, name)
            if not callable(attr):
                return attr

            def _wrapped(*args, **kwargs):
                res = attr(*args, **kwargs)
                if name == "execute":
                    return res
                return _RaiseMissingOnce(res) if res is self._q else res

            if name == "execute":
                def _exec():
                    if not first_call["done"]:
                        first_call["done"] = True
                        raise Exception('column writing_essays.is_self_practice does not exist')
                    return self._q.execute()
                return _exec
            return _wrapped

    def _fallback_table(name):
        return _RaiseMissingOnce(orig_table(name))

    db.calls.clear()
    monkeypatch.setattr(db, "table", _fallback_table)
    seen_fb: list[str] = []
    for offset in (0, 20, 40):
        first_call["done"] = False
        page = essay_service.list_essays(limit=20, offset=offset)
        seen_fb.extend(r["id"] for r in page)
    assert len(seen_fb) == 60 and len(set(seen_fb)) == 60
    assert all(orders[-1] == ("id", True, False) for _t, orders, _r in db.calls)

    # Reaper path (failed self-practice essays)
    failed = _tied_rows("f", 25, "created_at", {
        "deleted_at": None, "self_practice_committed": True,
        "is_self_practice": True, "status": "failed",
    })
    db2 = _TieShuffleDB({"writing_essays": failed}, seed=1160)
    monkeypatch.setattr(essay_service, "supabase_admin", db2)
    monkeypatch.setattr(essay_service, "_release_failed_self_practice_row", lambda *_a, **_kw: False, raising=False)
    monkeypatch.setattr(
        "services.writing_self_practice.release_self_practice_quota",
        lambda *_a, **_kw: SimpleNamespace(released=False),
        raising=False,
    )
    essay_service._reap_failed_self_practice_quota_sync(page_size=10, max_releases=5)
    essay_calls = [c for c in db2.calls if c[0] == "writing_essays"]
    assert len(essay_calls) >= 2
    for _t, orders, _r in essay_calls:
        assert orders[-1] == ("id", True, False)
