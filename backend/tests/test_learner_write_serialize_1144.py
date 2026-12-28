"""Real two-thread concurrency tests for Mục 1144 (D-1480).

Covers all 5 required cases from ``1144.md``:
1. Two concurrent flashcard reviews (distinct ``client_review_id``) on the same
   card serialize so the second computes from the state written by the first.
2. A flashcard review and a D1 attempt on the same word/user serialize on the
   shared ``learner_write_lock(str(user_id))`` registry.
3. Grammar ``article_views``: starting at 5 -> two concurrent calls yield 7;
   starting with no row -> two concurrent calls yield 2.
4. Two different users do not wait for each other (and ``article_view:{user_id}``
   does not block ``{user_id}``).
5. Exception inside ``learner_write_lock`` releases the lock and leaves the
   registry empty.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

import routers.exercises as ex
import routers.flashcards as fc
import routers.grammar as gr
from services import learner_write_lock as lwl

USER_A = "00000000-0000-0000-0000-000000001144"
USER_B = "00000000-0000-0000-0000-000000001145"
VOCAB_1 = "00000000-0000-0000-0000-000000002001"
EX_1 = "00000000-0000-0000-0000-000000003001"
CLIENT_1 = "00000000-0000-0000-0000-000000004001"
CLIENT_2 = "00000000-0000-0000-0000-000000004002"
ATTEMPT_CLIENT_1 = "00000000-0000-0000-0000-000000005001"


class _SharedVocabFakeDB:
    """Thread-safe fake Supabase client for flashcard_reviews + D1 attempts."""

    def __init__(self, *, barrier: threading.Barrier | None = None, initial_review: dict | None = None) -> None:
        self._lock = threading.Lock()
        self.barrier = barrier
        self.review_row: dict | None = dict(initial_review) if initial_review else None
        self.attempts: list[dict] = []
        self.receipts: dict[str, dict] = {}
        self.review_reads_seen: list[int] = []
        self.rpc_intervals: list[int] = []

    def _hit_barrier(self) -> None:
        if self.barrier is None:
            return
        try:
            self.barrier.wait(timeout=0.5)
        except threading.BrokenBarrierError:
            pass

    def table(self, name: str):
        return _SharedVocabQuery(self, name)

    def rpc(self, name: str, params: dict):
        if name == "fn_finalize_d1_attempt_for_user":
            def execute_d1():
                with self._lock:
                    prev_count = (self.review_row or {}).get("review_count", 0)
                    prev_lapse = (self.review_row or {}).get("lapse_count", 0)
                    if params.get("p_vocab_id"):
                        self.review_row = {
                            "vocabulary_id": params["p_vocab_id"],
                            "interval_days": params["p_interval"],
                            "ease_factor": params["p_ease"],
                            "review_count": prev_count + 1,
                            "lapse_count": prev_lapse + params["p_lapse_delta"],
                            "last_reviewed_at": params["p_last_reviewed_at"],
                            "next_review_at": params["p_next_review_at"],
                        }
                    att = next((a for a in self.attempts if a.get("id") == params["p_attempt_id"]), None)
                    assert att is not None
                    att["feedback"] = params["p_feedback"]
                    att["post_processed_at"] = "2026-12-27T00:00:00+00:00"
                    return SimpleNamespace(data=[{"attempt": dict(att), "finalized": True}])

            return SimpleNamespace(execute=execute_d1)

        assert name == "fn_apply_srs_review_idempotent"

        def execute():
            with self._lock:
                cid = params["p_client_review_id"]
                if cid in self.receipts:
                    row = dict(self.receipts[cid])
                    row["replayed"] = True
                    return SimpleNamespace(data=[row])
                prev_count = (self.review_row or {}).get("review_count", 0)
                prev_lapse = (self.review_row or {}).get("lapse_count", 0)
                new_row = {
                    "vocabulary_id": params["p_vocab_id"],
                    "interval_days": params["p_interval"],
                    "ease_factor": params["p_ease"],
                    "review_count": prev_count + 1,
                    "lapse_count": prev_lapse + params["p_lapse_delta"],
                    "last_reviewed_at": params["p_last_reviewed_at"],
                    "next_review_at": params["p_next_review_at"],
                    "replayed": False,
                }
                self.review_row = dict(new_row)
                self.receipts[cid] = dict(new_row)
                self.rpc_intervals.append(params["p_interval"])
                return SimpleNamespace(data=[dict(new_row)])

        return SimpleNamespace(execute=execute)


class _SharedVocabQuery:
    def __init__(self, db: _SharedVocabFakeDB, table: str) -> None:
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: dict[str, object] = {}

    def select(self, *_args, **_kwargs):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def upsert(self, payload, **_kwargs):
        self._op = "upsert"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._filters[col] = val
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        if self._table == "user_vocabulary":
            return SimpleNamespace(data=[{"id": VOCAB_1, "headword": "resilient"}])
        if self._table == "user_d1_questions":
            return SimpleNamespace(
                data=[{
                    "id": EX_1,
                    "vocabulary_id": VOCAB_1,
                    "target_answer": "resilient",
                    "options": ["resilient", "fragile"],
                    "is_active": True,
                }]
            )
        if self._table == "flashcard_reviews":
            if self._op == "select":
                with self._db._lock:
                    snapshot = dict(self._db.review_row) if self._db.review_row else None
                    self._db.review_reads_seen.append(snapshot["review_count"] if snapshot else 0)
                self._db._hit_barrier()
                return SimpleNamespace(data=[snapshot] if snapshot else [])
            if self._op in ("insert", "update", "upsert"):
                with self._db._lock:
                    base = dict(self._db.review_row) if self._db.review_row else {}
                    base.update(self._payload)
                    self._db.review_row = base
                    return SimpleNamespace(data=[dict(base)])
        if self._table == "vocabulary_exercise_attempts":
            with self._db._lock:
                if self._op == "select":
                    if "client_attempt_id" in self._filters:
                        cid = self._filters["client_attempt_id"]
                        found = [dict(a) for a in self._db.attempts if a.get("client_attempt_id") == cid]
                        return SimpleNamespace(data=found)
                    return SimpleNamespace(data=[dict(a) for a in self._db.attempts])
                if self._op == "insert":
                    row = dict(self._payload)
                    row["id"] = f"att-{len(self._db.attempts) + 1}"
                    self._db.attempts.append(row)
                    return SimpleNamespace(data=[dict(row)])
                if self._op == "update":
                    tid = self._filters.get("id")
                    for a in self._db.attempts:
                        if a.get("id") == tid:
                            a.update(self._payload)
                            return SimpleNamespace(data=[dict(a)])
                    return SimpleNamespace(data=[])
        return SimpleNamespace(data=[])


def _patch_flashcard_runtime(monkeypatch, db: _SharedVocabFakeDB) -> None:
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: db)
    monkeypatch.setattr(fc, "_load_review_receipt", lambda _sb, _uid, cid: db.receipts.get(cid))
    monkeypatch.setattr(fc, "enforce_flashcard_rate_limit", lambda **_kw: None)
    monkeypatch.setattr(fc.kp_evidence, "record_srs_review", MagicMock())


def _patch_d1_runtime(monkeypatch, db: _SharedVocabFakeDB) -> None:
    monkeypatch.setattr(ex, "_require_d1_enabled", lambda _uid: None)
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: db)
    monkeypatch.setattr(ex, "_service_sb", lambda: db)
    monkeypatch.setattr(ex.rate_limit, "enforce_exercise_rate_limit", lambda **_kw: None)
    monkeypatch.setattr(ex, "_safe_event", lambda *_a, **_kw: None)
    monkeypatch.setattr(ex, "_load_attempt_by_client_id", lambda _sb, _uid, cid: next(
        (dict(a) for a in db.attempts if a.get("client_attempt_id") == cid), None
    ))


def test_1_two_flashcard_reviews_serialize_and_chain_state(monkeypatch) -> None:
    barrier = threading.Barrier(2)
    db = _SharedVocabFakeDB(
        barrier=barrier,
        initial_review={
            "vocabulary_id": VOCAB_1,
            "interval_days": 1,
            "ease_factor": 2.5,
            "review_count": 1,
            "lapse_count": 0,
            "last_reviewed_at": "2026-12-20T00:00:00+00:00",
            "next_review_at": "2026-12-21T00:00:00+00:00",
        },
    )
    _patch_flashcard_runtime(monkeypatch, db)

    body1 = fc.ReviewRequest(rating="good", client_review_id=CLIENT_1)
    body2 = fc.ReviewRequest(rating="good", client_review_id=CLIENT_2)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(fc._submit_review_sync, USER_A, "tok", VOCAB_1, body1)
        f2 = pool.submit(fc._submit_review_sync, USER_A, "tok", VOCAB_1, body2)
        r1 = f1.result(timeout=5)
        r2 = f2.result(timeout=5)

    assert sorted([r1["review_count"], r2["review_count"]]) == [2, 3]
    # Because the second review reads AFTER the first wrote, both must NOT read review_count=1.
    assert sorted(db.review_reads_seen) == [1, 2]
    assert lwl._learner_write_locks == {}


def test_2_flashcard_review_and_d1_attempt_serialize_on_shared_lock(monkeypatch) -> None:
    barrier = threading.Barrier(2)
    db = _SharedVocabFakeDB(
        barrier=barrier,
        initial_review={
            "vocabulary_id": VOCAB_1,
            "interval_days": 1,
            "ease_factor": 2.5,
            "review_count": 1,
            "lapse_count": 0,
            "last_reviewed_at": "2026-12-20T00:00:00+00:00",
            "next_review_at": "2026-12-21T00:00:00+00:00",
        },
    )
    _patch_flashcard_runtime(monkeypatch, db)
    _patch_d1_runtime(monkeypatch, db)

    review_body = fc.ReviewRequest(rating="good", client_review_id=CLIENT_1)
    attempt_body = ex.D1AttemptRequest(user_answer="resilient", client_attempt_id=ATTEMPT_CLIENT_1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(fc._submit_review_sync, USER_A, "tok", VOCAB_1, review_body)
        f2 = pool.submit(ex._submit_d1_attempt_sync, USER_A, "Bearer tok", EX_1, attempt_body)
        f1.result(timeout=5)
        f2.result(timeout=5)

    # Both touch flashcard_reviews for USER_A + VOCAB_1; serialized reads see [1, 2] (not [1, 1]).
    assert sorted(db.review_reads_seen) == [1, 2]
    assert db.review_row is not None
    assert db.review_row["review_count"] == 3
    assert lwl._learner_write_locks == {}


class _ArticleViewsFakeDB:
    def __init__(self, *, initial_row: dict | None, barrier: threading.Barrier | None = None) -> None:
        self._lock = threading.Lock()
        self.row = dict(initial_row) if initial_row else None
        self.barrier = barrier

    def _hit_barrier(self) -> None:
        if self.barrier is None:
            return
        try:
            self.barrier.wait(timeout=0.5)
        except threading.BrokenBarrierError:
            pass

    def table(self, name: str):
        assert name == "article_views"
        return _ArticleViewsQuery(self)


class _ArticleViewsQuery:
    def __init__(self, db: _ArticleViewsFakeDB) -> None:
        self._db = db
        self._op = "select"
        self._payload = None

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def upsert(self, payload, **_kw):
        self._op = "upsert"
        self._payload = dict(payload)
        return self

    def eq(self, *_a, **_kw):
        return self

    def execute(self):
        if self._op == "select":
            with self._db._lock:
                snap = dict(self._db.row) if self._db.row else None
            self._db._hit_barrier()
            return SimpleNamespace(data=[snap] if snap else [])
        with self._db._lock:
            if self._op == "update":
                assert self._db.row is not None
                self._db.row.update(self._payload)
                return SimpleNamespace(data=[dict(self._db.row)])
            if self._op == "upsert":
                if self._db.row is None:
                    new_row = dict(self._payload)
                    new_row["id"] = "av-1"
                    self._db.row = new_row
                return SimpleNamespace(data=[dict(self._db.row)])
        return SimpleNamespace(data=[])


@pytest.mark.parametrize("start_count,expected", [(5, 7), (None, 2)])
def test_3_grammar_article_views_serialize(monkeypatch, start_count: int | None, expected: int) -> None:
    initial = None if start_count is None else {"id": "av-1", "view_count": start_count}
    db = _ArticleViewsFakeDB(initial_row=initial, barrier=threading.Barrier(2))
    monkeypatch.setattr(gr, "supabase_admin", db)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(gr._track_article_view_sync, USER_A, "tenses", "Tenses", "Core", "wiki", "s1")
        f2 = pool.submit(gr._track_article_view_sync, USER_A, "tenses", "Tenses", "Core", "wiki", "s2")
        f1.result(timeout=5)
        f2.result(timeout=5)

    assert db.row is not None
    assert db.row["view_count"] == expected
    assert lwl._learner_write_locks == {}


def test_4_different_users_and_article_view_do_not_block_each_other() -> None:
    barrier = threading.Barrier(2)

    def hold_and_meet(key: str) -> None:
        with lwl.learner_write_lock(key):
            barrier.wait(timeout=2.0)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(hold_and_meet, USER_A)
        f2 = pool.submit(hold_and_meet, USER_B)
        f1.result(timeout=3)
        f2.result(timeout=3)

    barrier2 = threading.Barrier(2)

    def hold_and_meet_2(key: str) -> None:
        with lwl.learner_write_lock(key):
            barrier2.wait(timeout=2.0)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(hold_and_meet_2, USER_A)
        f2 = pool.submit(hold_and_meet_2, f"article_view:{USER_A}")
        f1.result(timeout=3)
        f2.result(timeout=3)

    assert lwl._learner_write_locks == {}


def test_5_exception_inside_lock_releases_and_cleans_registry() -> None:
    with pytest.raises(RuntimeError, match="boom"):
        with lwl.learner_write_lock("boom-user"):
            raise RuntimeError("boom")

    assert lwl._learner_write_locks == {}
    # Immediate re-acquire succeeds cleanly.
    with lwl.learner_write_lock("boom-user"):
        assert "boom-user" in lwl._learner_write_locks
    assert lwl._learner_write_locks == {}
