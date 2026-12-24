"""
Tests for the D1 session lifecycle:

  POST /api/exercises/d1/sessions          (start_d1_session)
  GET  /api/exercises/d1/sessions/{id}     (get_d1_session)
  POST /api/exercises/d1/sessions/{id}/complete  (complete_d1_session)
  POST /admin/exercises/{id}/unpublish     (admin_unpublish_exercise)
  POST /api/exercises/d1/{id}/attempt      (session_id link)

Stub the user-scoped Supabase client + auth + feature flag at the module
level so the tests run without DB or live auth. Live cross-user RLS
verification lives in test_exercise_rls.py and auto-skips without env.

Run: pytest backend/tests/test_d1_session.py -v
"""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest


# ── Fake Supabase client ──────────────────────────────────────────────────────
#
# Mimics the chain of .table().select().eq().not_.in_().order().limit().execute()
# the router uses. Stores rows in dicts keyed by table name.

class _FakeRes:
    def __init__(self, data): self.data = data


class _FakeQuery:
    def __init__(self, table_name: str, store: dict[str, list[dict]]):
        self.table_name = table_name
        self.store = store
        self._select: str | None = None
        self._eq: list[tuple[str, Any]] = []
        self._in: tuple[str, list] | None = None
        self._not_in: tuple[str, list] | None = None
        self._order_col: str | None = None
        self._order_desc: bool = False
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._update: dict | None = None
        self._insert: list[dict] | None = None
        self.not_ = self  # so .not_.in_(...) chains back to this query

    def select(self, cols):                 self._select = cols; return self
    def eq(self, col, val):                 self._eq.append((col, val)); return self
    def in_(self, col, values):
        # Distinguish positive in_ vs not.in_: when called via .not_.in_(...)
        # the chain re-enters this method on the same instance — track by
        # whether _select is None (positive in_ on a fresh query) vs already-set.
        # In our usage, both router paths set select first, so we need a flag.
        # Simpler: if there's already an _in for this query, this must be the
        # not.in_ call (Supabase chains .not_.in_ AFTER an existing .eq).
        if self._in is None and self._not_in is None and not self._eq_after_select():
            self._in = (col, list(values))
        else:
            # Heuristic: caller used `.not_.in_(...)`.  The fake's not_ alias
            # routes here; flag as not_in.
            self._not_in = (col, list(values))
        return self
    def _eq_after_select(self):
        return bool(self._eq) and self._select is not None
    def order(self, col, desc=False):       self._order_col = col; self._order_desc = desc; return self
    def range(self, start, end):            self._range = (start, end); return self
    def limit(self, n):                     self._limit = n; return self
    def update(self, payload):              self._update = payload; return self
    def insert(self, rows):
        self._insert = list(rows) if isinstance(rows, list) else [rows]
        return self

    def execute(self):
        rows = list(self.store.get(self.table_name, []))
        # INSERT path: append to store and return the inserted rows.
        if self._insert is not None:
            inserted = []
            for r in self._insert:
                # Generate id if missing.
                if "id" not in r or r["id"] is None:
                    r = {**r, "id": f"gen-{len(self.store[self.table_name])}"}
                self.store.setdefault(self.table_name, []).append(r)
                inserted.append(r)
            return _FakeRes(inserted)

        # SELECT/UPDATE filters
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        if self._in:
            col, values = self._in
            rows = [r for r in rows if r.get(col) in values]
        if self._not_in:
            col, values = self._not_in
            rows = [r for r in rows if r.get(col) not in values]

        if self._order_col:
            rows.sort(
                key=lambda r: (r.get(self._order_col) is not None, r.get(self._order_col)),
                reverse=self._order_desc,
            )
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]

        if self._update is not None:
            for r in rows:
                r.update(self._update)
        return _FakeRes(rows)


class _FakeClient:
    def __init__(self, store: dict[str, list[dict]]):
        self.store = store

    def table(self, name):
        self.store.setdefault(name, [])
        return _FakeQuery(name, self.store)

    def rpc(self, name, params):
        # Migration 320: the seal runs as service_role with an explicit owner.
        assert name == "fn_finalize_d1_attempt_for_user"
        assert params["p_user_id"]
        store = self.store

        class _Rpc:
            def execute(self_inner):
                rows = [
                    row for row in store.setdefault("vocabulary_exercise_attempts", [])
                    if row.get("id") == params["p_attempt_id"]
                ]
                if not rows:
                    return _FakeRes(None)
                attempt = rows[0]
                finalized = not attempt.get("post_processed_at")
                if not attempt.get("post_processed_at"):
                    vocab_id = params.get("p_vocab_id")
                    if vocab_id:
                        reviews = store.setdefault("flashcard_reviews", [])
                        existing = next(
                            (r for r in reviews if r.get("vocabulary_id") == vocab_id), None,
                        )
                        if existing:
                            existing["review_count"] = int(existing.get("review_count", 0)) + 1
                            existing["lapse_count"] = int(existing.get("lapse_count", 0)) + int(params.get("p_lapse_delta") or 0)
                            existing["interval_days"] = params["p_interval"]
                            existing["ease_factor"] = params["p_ease"]
                        else:
                            reviews.append({
                                "user_id": USER_ID,
                                "vocabulary_id": vocab_id,
                                "review_count": 1,
                                "lapse_count": int(params.get("p_lapse_delta") or 0),
                                "interval_days": params["p_interval"],
                                "ease_factor": params["p_ease"],
                            })
                    attempt["feedback"] = params["p_feedback"]
                    attempt["post_processed_at"] = "2026-08-16T00:00:00+00:00"
                return _FakeRes({"attempt": attempt, "finalized": finalized})

        return _Rpc()


# ── Helpers ───────────────────────────────────────────────────────────────────


USER_ID = "user-aaa"
OTHER_USER_ID = "user-zzz"


def _exercise(idx: int, status: str = "published") -> dict:
    return {
        "id": f"ex-{idx}",
        "exercise_type": "D1",
        "status": status,
        "content_payload": {
            "sentence":    f"This is sentence {idx} with ___ in it.",
            "answer":      f"answer{idx}",
            "distractors": [f"a{idx}", f"b{idx}", f"c{idx}"],
        },
    }


def _patch_user_route(monkeypatch, store: dict, user_id: str = USER_ID):
    from routers import exercises as exr

    async def _fake_auth(_authorization):
        return {"id": user_id}

    fake = _FakeClient(store)
    monkeypatch.setattr("routers.auth.get_supabase_user", _fake_auth)
    monkeypatch.setattr(exr, "get_supabase_user", _fake_auth)
    monkeypatch.setattr(exr, "is_d1_enabled", lambda *_a, **_k: True)
    monkeypatch.setattr(exr, "_user_sb", lambda _token: fake)
    # Server-computed attempt/session writes use the service client (mig 320).
    monkeypatch.setattr(exr, "_service_sb", lambda: fake)
    monkeypatch.setattr(exr, "_bearer_token", lambda _h: "fake-token")
    return fake


def _patch_admin(monkeypatch, store: dict):
    from routers import exercises as exr

    async def _fake_admin(_authorization):
        return {"id": "admin-1", "email": "admin@example.com"}

    monkeypatch.setattr(exr, "require_admin", _fake_admin)
    monkeypatch.setattr(exr, "supabase_admin", _FakeClient(store))


@pytest.fixture(autouse=True)
def _bypass_d1_rate_limit(monkeypatch):
    """Session tests exercise persistence contracts, not daily quota math."""
    from services import rate_limit

    monkeypatch.setattr(rate_limit, "enforce_exercise_rate_limit", lambda **_k: None)
    monkeypatch.setattr(rate_limit, "enforce_exercise_session_capacity", lambda **_k: None)


class _AttemptInsertFailureQuery(_FakeQuery):
    def execute(self):
        if self.table_name == "vocabulary_exercise_attempts" and self._insert is not None:
            raise RuntimeError("attempt insert unavailable")
        return super().execute()


class _LostAckQuery(_FakeQuery):
    def execute(self):
        if self.table_name == "vocabulary_exercise_attempts" and self._insert is not None:
            super().execute()
            raise RuntimeError("connection lost after commit")
        return super().execute()


class _AttemptReadFailureQuery(_FakeQuery):
    def execute(self):
        if (
            self.table_name == "vocabulary_exercise_attempts"
            and self._select
            and "user_answer" in self._select
            and any(col == "session_id" for col, _ in self._eq)
        ):
            raise RuntimeError("attempt read unavailable")
        return super().execute()


class _SessionUpdateFailureQuery(_FakeQuery):
    def execute(self):
        if self.table_name == "d1_sessions" and self._update is not None:
            raise RuntimeError("session update unavailable")
        return super().execute()


class _QueryClient(_FakeClient):
    query_type = _FakeQuery

    def table(self, name):
        self.store.setdefault(name, [])
        return self.query_type(name, self.store)


def _replace_user_client(monkeypatch, store: dict, query_type: type[_FakeQuery]):
    from routers import exercises as exr

    client_type = type("_SpecialClient", (_QueryClient,), {"query_type": query_type})
    monkeypatch.setattr(exr, "_user_sb", lambda _token: client_type(store))
    monkeypatch.setattr(exr, "_service_sb", lambda: client_type(store))


# ── start_d1_session ──────────────────────────────────────────────────────────


def test_start_session_creates_record(monkeypatch):
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(15)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=10), authorization="Bearer x",
    ))

    assert "session_id" in out and out["session_id"]
    assert out["total"] == 10
    assert len(out["exercises"]) == 10
    # Exactly one row was inserted into d1_sessions.
    assert len(store["d1_sessions"]) == 1
    saved = store["d1_sessions"][0]
    assert saved["user_id"]      == USER_ID
    assert saved["total_count"]  == 10
    assert len(saved["exercise_ids"]) == 10
    assert saved["exercise_snapshot"] == out["exercises"]


def test_start_session_checks_quota_against_actual_thin_pool(monkeypatch):
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest
    from services import rate_limit

    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(5)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)
    requests: list[int] = []
    monkeypatch.setattr(
        rate_limit,
        "enforce_exercise_session_capacity",
        lambda **kwargs: requests.append(kwargs["requested"]),
    )

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=10), authorization="Bearer x",
    ))

    assert out["total"] == 5
    assert requests == [5]
    assert len(store["d1_sessions"]) == 1


def test_start_session_returns_exercises_with_answer(monkeypatch):
    """Local grading needs the answer field on every exercise — that's the
    whole point of going through /sessions instead of /d1 (which strips it)."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(10)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=10), authorization="Bearer x",
    ))

    for ex in out["exercises"]:
        assert "answer"   in ex and ex["answer"]
        assert "options"  in ex and len(ex["options"]) == 4
        assert "sentence" in ex
        assert ex["answer"] in ex["options"]


def test_start_session_picks_unattempted_first(monkeypatch):
    """When there are 5 unattempted + 5 attempted and size=5, the
    unattempted ones should fill the session."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(10)],
        "vocabulary_exercise_attempts": [
            {"user_id": USER_ID, "exercise_id": f"ex-{i}",
             "exercise_type": "D1"}
            for i in range(5)  # ex-0..ex-4 already attempted
        ],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    chosen_ids = {e["id"] for e in out["exercises"]}
    attempted_ids = {f"ex-{i}" for i in range(5)}
    assert chosen_ids.isdisjoint(attempted_ids), (
        f"unattempted-first failed; got {chosen_ids}"
    )


def test_start_session_fallback_to_attempted(monkeypatch):
    """When unattempted < size, the response still has `size` items,
    pulled from the broader pool (repetition is intentional for review)."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    # 8 published; user has attempted all 8 → unattempted pool is empty.
    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(8)],
        "vocabulary_exercise_attempts": [
            {"user_id": USER_ID, "exercise_id": f"ex-{i}",
             "exercise_type": "D1"}
            for i in range(8)
        ],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    # Ask for 5 — fallback should fill from already-attempted.
    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    assert len(out["exercises"]) == 5  # all from fallback


# ── Sprint 10.5 Phase 2 — personalized + MCQ contracts ──────────────────────


def _pq(idx: int, options: list[str] | None = None) -> dict:
    """Build a user_d1_questions row matching the Phase 2 schema."""
    target = f"target{idx}"
    return {
        "id":                   f"pq-{idx}",
        "vocabulary_id":        f"vocab-{idx}",
        "context_sentence":     f"The {target} matters in life.",
        "blank_position_start": 4,
        "blank_position_end":   4 + len(target),
        "target_answer":        target,
        "options":              list(options) if options is not None
                                else [target, f"alt{idx}a", f"alt{idx}b", f"alt{idx}c"],
        "hint":                 f"hint {idx}",
        "is_active":            True,
    }


def test_session_prefers_personalized_questions(monkeypatch):
    """Sprint 10.5 Phase 2 — when the user has MCQ-ready personalized
    questions, the session payload draws from user_d1_questions before
    falling back to the admin pool. Source tag distinguishes them."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions":          [_pq(i) for i in range(5)],
        "vocabulary_exercises":       [_exercise(i) for i in range(10)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    assert len(out["exercises"]) == 5
    # All 5 should be personalized — the bank has 5 MCQ-ready rows.
    sources = {ex["source"] for ex in out["exercises"]}
    assert sources == {"personalized"}, f"unexpected sources: {sources}"
    # IDs all from user_d1_questions.
    ids = {ex["id"] for ex in out["exercises"]}
    assert ids == {f"pq-{i}" for i in range(5)}
    # Each personalized exercise carries target_vocabulary_id (Sprint
    # 10.3 SRS wire requirement).
    for ex in out["exercises"]:
        assert ex["target_vocabulary_id"] == f"vocab-{ex['id'].split('-')[1]}"
        assert isinstance(ex["options"], list) and len(ex["options"]) == 4


def test_session_admin_fallback_when_personalized_short(monkeypatch):
    """Sprint 10.5 Phase 2 — only 2 MCQ-ready personalized rows, size=5
    → fill remaining 3 from admin pool. Each exercise carries its source."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions":          [_pq(0), _pq(1)],
        "vocabulary_exercises":       [_exercise(i) for i in range(10)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    assert len(out["exercises"]) == 5
    sources = [ex["source"] for ex in out["exercises"]]
    assert sources.count("personalized") == 2
    assert sources.count("admin_fallback") == 3


def test_session_skips_personalized_without_4_options(monkeypatch):
    """Sprint 10.5 Phase 2 — rows with empty options or wrong count
    are NOT yet MCQ-ready (awaiting backfill_d1_questions_mcq.py).
    Session endpoint must skip them to avoid rendering a broken card."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions": [
            _pq(0, options=[]),                                    # not ready
            _pq(1, options=["only", "two", "options"]),            # not ready
            _pq(2),                                                # ready (4 default)
        ],
        "vocabulary_exercises":       [_exercise(i) for i in range(10)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=3), authorization="Bearer x",
    ))

    # Only pq-2 is MCQ-ready; the other 2 slots get admin fallback.
    personalized = [ex for ex in out["exercises"] if ex["source"] == "personalized"]
    admin_fb = [ex for ex in out["exercises"] if ex["source"] == "admin_fallback"]
    assert len(personalized) == 1
    assert personalized[0]["id"] == "pq-2"
    assert len(admin_fb) == 2


def test_personalized_session_view_renders_blank_marker(monkeypatch):
    """The personalized sentence sent to the client has the target
    word replaced with `___` (the same blank marker the existing UI
    expects from the admin pool path)."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions":          [_pq(0)],
        "vocabulary_exercises":       [],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=1), authorization="Bearer x",
    ))

    ex = out["exercises"][0]
    assert "___" in ex["sentence"]
    # Target word is replaced exactly once.
    assert ex["sentence"].count("___") == 1
    # target word no longer appears in the masked sentence.
    assert "target0" not in ex["sentence"]


# ── Sprint 10.7 — defensive filter against archived/pending vocab ────


def test_session_excludes_personalized_for_archived_vocab(monkeypatch):
    """Sprint 10.7 belt-and-suspenders pin. The vocabulary_bank archive
    handler cascades user_d1_questions.is_active=false, so under
    normal operation a question for an archived vocab is already
    flipped to is_active=false and never makes it past the first
    filter. But if the cascade ever misses (race, manual SQL, future
    bug), the session endpoint MUST still hide questions whose source
    vocab is archived. This test pins the defense layer."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions": [
            # Both questions are is_active=true (simulating a missed cascade).
            _pq(0),  # vocabulary_id=vocab-0
            _pq(1),  # vocabulary_id=vocab-1
        ],
        "vocabulary_exercises": [_exercise(i) for i in range(5)],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [
            {"id": "vocab-0", "user_id": USER_ID, "is_archived": True,  "is_pending": False},
            {"id": "vocab-1", "user_id": USER_ID, "is_archived": False, "is_pending": False},
        ],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    ids = {ex["id"] for ex in out["exercises"]}
    assert "pq-0" not in ids, (
        "question for archived vocab must be excluded by the defense "
        f"filter; got ids={ids}"
    )
    # pq-1 (vocab not archived) is still eligible.
    assert "pq-1" in ids
    # Remaining slots fill from admin pool.
    sources = [ex["source"] for ex in out["exercises"]]
    assert sources.count("personalized") == 1
    assert sources.count("admin_fallback") == 4


def test_session_excludes_personalized_for_pending_vocab(monkeypatch):
    """Same defense applies to pending vocab — a question whose source
    is_pending=true must not appear in the session (the user hasn't
    confirmed the capture yet)."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions": [_pq(0), _pq(1)],
        "vocabulary_exercises": [_exercise(i) for i in range(5)],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [
            {"id": "vocab-0", "user_id": USER_ID, "is_archived": False, "is_pending": True},
            {"id": "vocab-1", "user_id": USER_ID, "is_archived": False, "is_pending": False},
        ],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=5), authorization="Bearer x",
    ))

    ids = {ex["id"] for ex in out["exercises"]}
    assert "pq-0" not in ids, (
        "question for pending vocab must be excluded by the defense filter"
    )
    assert "pq-1" in ids


def test_session_admits_personalized_for_alive_vocab(monkeypatch):
    """Negative pin — the defense filter must NOT over-block. When all
    source vocab rows are alive (is_archived=false, is_pending=false),
    every personalized question still flows through."""
    from routers import exercises as exr
    from routers.exercises import StartSessionRequest

    store = {
        "user_d1_questions": [_pq(0), _pq(1), _pq(2)],
        "vocabulary_exercises": [],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [
            {"id": f"vocab-{i}", "user_id": USER_ID,
             "is_archived": False, "is_pending": False}
            for i in range(3)
        ],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.start_d1_session(
        StartSessionRequest(size=3), authorization="Bearer x",
    ))

    ids = {ex["id"] for ex in out["exercises"]}
    assert ids == {"pq-0", "pq-1", "pq-2"}


def test_attempt_grades_personalized_question(monkeypatch):
    """Sprint 10.5 Phase 2 — submit_d1_attempt resolves a
    user_d1_questions.id (no admin pool row with that id exists),
    grades against target_answer, records exercise_source='personalized'.

    The Sprint 10.3 SRS upsert lives in tests/test_exercises_d1_srs.py
    where the mock supports .upsert() — here we patch the helper so
    this test focuses on the polymorphic dispatch contract."""
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "user_d1_questions": [_pq(0)],
        "vocabulary_exercises": [],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [{
            "id": "vocab-0", "user_id": USER_ID,
            "is_archived": False, "is_pending": False,
        }],
        "flashcard_reviews": [],
    }
    _patch_user_route(monkeypatch, store)

    async def _fake_auth(_authorization): return {"id": USER_ID}
    monkeypatch.setattr("routers.auth.get_supabase_user", _fake_auth)
    srs_calls: list = []
    def _fake_srs(_sb, _user, vocab_id, rating):
        srs_calls.append((vocab_id, rating))
        return {
            "p_vocab_id": vocab_id, "p_interval": 7, "p_ease": 2.5,
            "p_lapse_delta": 0, "p_last_reviewed_at": "2026-08-16T00:00:00Z",
            "p_next_review_at": "2026-08-23T00:00:00Z",
        }
    monkeypatch.setattr(exr, "_prepare_d1_srs_state", _fake_srs)

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="pq-0",
        body=D1AttemptRequest(user_answer="target0"),  # correct
        authorization="Bearer x",
    ))

    assert out["is_correct"] is True
    assert out["correct_answer"] == "target0"
    # Attempt row records the polymorphic source.
    assert len(store["vocabulary_exercise_attempts"]) == 1
    attempt = store["vocabulary_exercise_attempts"][0]
    assert attempt["exercise_source"] == "personalized"
    assert attempt["exercise_id"] == "pq-0"
    # Sprint 10.3 SRS wire fired with the right vocab_id + rating.
    assert srs_calls == [("vocab-0", "good")]
    assert out["srs_updated"] is True
    assert out["srs_rating"] == "good"


def test_attempt_personalized_wrong_answer_fires_srs_again(monkeypatch):
    """Wrong answer on personalized question → rating='again', Sprint
    10.3 floor (interval clamps up to 7 days) still applies (covered
    elsewhere). Here we pin that the helper is called with 'again'."""
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "user_d1_questions": [_pq(0)],
        "vocabulary_exercises": [],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [{
            "id": "vocab-0", "user_id": USER_ID,
            "is_archived": False, "is_pending": False,
        }],
        "flashcard_reviews": [],
    }
    _patch_user_route(monkeypatch, store)

    async def _fake_auth(_authorization): return {"id": USER_ID}
    monkeypatch.setattr("routers.auth.get_supabase_user", _fake_auth)
    srs_calls: list = []
    def _fake_srs(_sb, _user, vocab_id, rating):
        srs_calls.append((vocab_id, rating))
        return {
            "p_vocab_id": vocab_id, "p_interval": 7, "p_ease": 2.5,
            "p_lapse_delta": 1, "p_last_reviewed_at": "2026-08-16T00:00:00Z",
            "p_next_review_at": "2026-08-23T00:00:00Z",
        }
    monkeypatch.setattr(exr, "_prepare_d1_srs_state", _fake_srs)

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="pq-0",
        body=D1AttemptRequest(user_answer="wrong"),
        authorization="Bearer x",
    ))

    assert out["is_correct"] is False
    assert srs_calls == [("vocab-0", "again")]
    assert out["srs_rating"] == "again"


# ── Attempt session linkage ──────────────────────────────────────────────────


def test_attempt_links_to_session(monkeypatch):
    """POST /attempt with a valid session_id stamps session_id on the row."""
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "vocabulary_exercises": [_exercise(0)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [{
            "id": "sess-1", "user_id": USER_ID,
            "exercise_ids": ["ex-0"], "total_count": 1, "status": "active",
        }],
    }
    _patch_user_route(monkeypatch, store)

    # Bypass the rate-limit decorator's auth call too.
    async def _fake_auth(_authorization): return {"id": USER_ID}
    monkeypatch.setattr("routers.auth.get_supabase_user", _fake_auth)

    asyncio.run(exr.submit_d1_attempt(
        exercise_id="ex-0",
        body=D1AttemptRequest(user_answer="answer0", session_id="sess-1"),
        authorization="Bearer x",
    ))

    assert len(store["vocabulary_exercise_attempts"]) == 1
    assert store["vocabulary_exercise_attempts"][0]["session_id"] == "sess-1"


def test_attempt_rejects_invalid_session_link(monkeypatch):
    """A session cannot accept an exercise outside its immutable snapshot."""
    from fastapi import HTTPException
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "vocabulary_exercises": [_exercise(0), _exercise(99)],
        "vocabulary_exercise_attempts": [],
        # Session lists ex-99 only — submitting an attempt for ex-0 with
        # this session_id is a forged or stale link.
        "d1_sessions": [{
            "id": "sess-1", "user_id": USER_ID,
            "exercise_ids": ["ex-99"], "total_count": 1, "status": "active",
        }],
    }
    _patch_user_route(monkeypatch, store)

    async def _fake_auth(_authorization): return {"id": USER_ID}
    monkeypatch.setattr("routers.auth.get_supabase_user", _fake_auth)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.submit_d1_attempt(
            exercise_id="ex-0",
            body=D1AttemptRequest(user_answer="answer0", session_id="sess-1"),
            authorization="Bearer x",
        ))

    assert exc.value.status_code == 409
    assert store["vocabulary_exercise_attempts"] == []


def test_attempt_rejects_completed_session_without_writing(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "vocabulary_exercises": [_exercise(0)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [{
            "id": "sess-done", "user_id": USER_ID,
            "exercise_ids": ["ex-0"], "total_count": 1, "status": "completed",
        }],
    }
    _patch_user_route(monkeypatch, store)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.submit_d1_attempt(
            exercise_id="ex-0",
            body=D1AttemptRequest(user_answer="answer0", session_id="sess-done"),
            authorization="Bearer x",
        ))

    assert exc.value.status_code == 409
    assert store["vocabulary_exercise_attempts"] == []


def test_attempt_insert_failure_is_not_reported_as_success_or_sent_to_srs(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "user_d1_questions": [_pq(0)],
        "vocabulary_exercises": [],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [{
            "id": "vocab-0", "user_id": USER_ID,
            "is_archived": False, "is_pending": False,
        }],
    }
    _patch_user_route(monkeypatch, store)
    _replace_user_client(monkeypatch, store, _AttemptInsertFailureQuery)
    srs_calls: list[tuple] = []
    monkeypatch.setattr(
        exr, "_prepare_d1_srs_state",
        lambda *args: srs_calls.append(args) or {},
    )

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.submit_d1_attempt(
            exercise_id="pq-0",
            body=D1AttemptRequest(
                user_answer="target0",
                client_attempt_id="b758d146-7a74-49e2-a763-1acb3c05174b",
            ),
            authorization="Bearer x",
        ))

    assert exc.value.status_code == 500
    assert store["vocabulary_exercise_attempts"] == []
    assert srs_calls == []


def test_lost_ack_replays_single_persisted_attempt_without_duplicate_srs(monkeypatch):
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    key = "e73f5d80-aa4e-4e0e-b45f-09fe5143178e"
    store = {
        "user_d1_questions": [_pq(0)],
        "vocabulary_exercises": [],
        "vocabulary_exercise_attempts": [],
        "user_vocabulary": [{
            "id": "vocab-0", "user_id": USER_ID,
            "is_archived": False, "is_pending": False,
        }],
    }
    _patch_user_route(monkeypatch, store)
    _replace_user_client(monkeypatch, store, _LostAckQuery)
    srs_calls: list[tuple] = []
    monkeypatch.setattr(
        exr, "_prepare_d1_srs_state",
        lambda *args: srs_calls.append(args) or {
            "p_vocab_id": "vocab-0", "p_interval": 7, "p_ease": 2.5,
            "p_lapse_delta": 0, "p_last_reviewed_at": "2026-08-16T00:00:00Z",
            "p_next_review_at": "2026-08-23T00:00:00Z",
        },
    )
    events: list[tuple] = []
    monkeypatch.setattr(exr, "_safe_event", lambda *args: events.append(args))

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="pq-0",
        body=D1AttemptRequest(user_answer="target0", client_attempt_id=key),
        authorization="Bearer x",
    ))

    assert out["persisted"] is True
    assert out["replayed"] is True
    assert len(store["vocabulary_exercise_attempts"]) == 1
    assert store["vocabulary_exercise_attempts"][0]["client_attempt_id"] == key
    assert len(srs_calls) == 1
    assert out["srs_updated"] is True

    replay = asyncio.run(exr.submit_d1_attempt(
        exercise_id="pq-0",
        body=D1AttemptRequest(user_answer="target0", client_attempt_id=key),
        authorization="Bearer x",
    ))
    assert replay["replayed"] is True
    assert replay["attempt_id"] == out["attempt_id"]
    assert len(srs_calls) == 1
    assert [event[0] for event in events] == ["exercise_completed"]


def test_losing_attempt_finalizer_does_not_emit_duplicate_analytics(monkeypatch):
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    key = "7a9288e2-6d28-4538-866a-cf7d31f58d0e"
    attempt = {
        "id": "attempt-race", "user_id": USER_ID,
        "exercise_id": "pq-0", "exercise_source": "personalized",
        "session_id": None, "client_attempt_id": key,
        "user_answer": "target0", "is_correct": True, "score": 1.0,
        "feedback": {
            "correct_answer": "target0", "target_vocabulary_id": None,
            "srs_first_attempt": False, "srs_updated": False, "srs_rating": None,
        },
        "post_processed_at": None,
    }
    store = {
        "vocabulary_exercise_attempts": [attempt],
        "user_d1_questions": [], "vocabulary_exercises": [],
    }
    _patch_user_route(monkeypatch, store)
    events: list[tuple] = []
    monkeypatch.setattr(exr, "_safe_event", lambda *args: events.append(args))
    monkeypatch.setattr(
        exr, "_finalize_d1_attempt",
        lambda *_args: ({**attempt, "post_processed_at": "2026-08-16T00:00:00Z"}, False),
    )

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="pq-0",
        body=D1AttemptRequest(user_answer="target0", client_attempt_id=key),
        authorization="Bearer x",
    ))

    assert out["persisted"] is True
    assert out["replayed"] is True
    assert events == []


def test_session_attempt_grades_from_snapshot_after_admin_unpublish(monkeypatch):
    """The answer contract is frozen when the learner starts the session."""
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest

    store = {
        "vocabulary_exercises": [{
            **_exercise(0),
            "status": "draft",
            "content_payload": {
                "sentence": "Edited ___ sentence.",
                "answer": "new-answer",
                "distractors": ["a", "b", "c"],
            },
        }],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [{
            "id": "sess-snapshot", "user_id": USER_ID,
            "exercise_ids": ["ex-0"], "total_count": 1, "status": "active",
            "exercise_snapshot": [{
                "id": "ex-0", "sentence": "Original ___ sentence.",
                "answer": "answer0", "options": ["answer0", "a", "b", "c"],
                "source": "admin_fallback", "target_vocabulary_id": None,
            }],
        }],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="ex-0",
        body=D1AttemptRequest(
            user_answer="answer0", session_id="sess-snapshot",
            client_attempt_id="4e9155c9-c3b2-4ee9-9136-d5aaf1aa8960",
        ),
        authorization="Bearer x",
    ))

    assert out["is_correct"] is True
    assert out["correct_answer"] == "answer0"
    assert store["vocabulary_exercise_attempts"][0]["exercise_source"] == "admin"


def test_attempt_replay_happens_before_daily_limit_and_rejects_key_reuse(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest
    from services import rate_limit

    key = "a4a2bd39-763b-4757-ad47-d86a8a897191"
    store = {
        "vocabulary_exercise_attempts": [{
            "id": "attempt-50", "user_id": USER_ID,
            "exercise_id": "ex-0", "session_id": "sess-1",
            "client_attempt_id": key, "user_answer": "answer0",
            "is_correct": True, "score": 1.0,
            "feedback": {"correct_answer": "answer0", "srs_updated": False},
            "post_processed_at": "2026-08-16T00:00:00+00:00",
        }],
    }
    _patch_user_route(monkeypatch, store)
    monkeypatch.setattr(
        rate_limit, "enforce_exercise_rate_limit",
        lambda **_k: (_ for _ in ()).throw(AssertionError("quota checked on replay")),
    )

    out = asyncio.run(exr.submit_d1_attempt(
        exercise_id="ex-0",
        body=D1AttemptRequest(
            user_answer="answer0", session_id="sess-1", client_attempt_id=key,
        ),
        authorization="Bearer x",
    ))
    assert out["attempt_id"] == "attempt-50"
    assert out["replayed"] is True

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.submit_d1_attempt(
            exercise_id="ex-0",
            body=D1AttemptRequest(
                user_answer="changed", session_id="sess-1", client_attempt_id=key,
            ),
            authorization="Bearer x",
        ))
    assert exc.value.status_code == 409


# ── complete_d1_session ──────────────────────────────────────────────────────


def test_complete_session_returns_summary_and_updates_status(monkeypatch):
    from routers import exercises as exr

    store = {
        "vocabulary_exercises": [_exercise(0), _exercise(1), _exercise(2)],
        "d1_sessions": [{
            "id": "sess-1", "user_id": USER_ID,
            "exercise_ids": ["ex-0", "ex-1", "ex-2"],
            "exercise_snapshot": [
                {"id": f"ex-{i}", "sentence": f"Snapshot {i} ___", "answer": f"answer{i}"}
                for i in range(3)
            ],
            "total_count": 3, "status": "active",
        }],
        "vocabulary_exercise_attempts": [
            {"exercise_id": "ex-0", "user_answer": "answer0", "is_correct": True,
             "session_id": "sess-1", "user_id": USER_ID, "exercise_type": "D1"},
            {"exercise_id": "ex-1", "user_answer": "wrong",   "is_correct": False,
             "session_id": "sess-1", "user_id": USER_ID, "exercise_type": "D1"},
            {"exercise_id": "ex-2", "user_answer": "answer2", "is_correct": True,
             "session_id": "sess-1", "user_id": USER_ID, "exercise_type": "D1"},
        ],
    }
    _patch_user_route(monkeypatch, store)

    out = asyncio.run(exr.complete_d1_session(
        session_id="sess-1", authorization="Bearer x",
    ))

    assert out["correct_count"]  == 2
    assert out["total_count"]    == 3
    assert {item["exercise_id"] for item in out["correct"]} == {"ex-0", "ex-2"}
    assert len(out["wrong"])     == 1 and out["wrong"][0]["exercise_id"]   == "ex-1"
    assert out["wrong"][0]["user_answer"]    == "wrong"
    assert out["wrong"][0]["correct_answer"] == "answer1"
    assert out["wrong"][0]["sentence"] == "Snapshot 1 ___"

    # Session row stamped completed.
    sess = store["d1_sessions"][0]
    assert sess["status"]        == "completed"
    assert sess["correct_count"] == 2
    assert sess.get("completed_at")


def test_completion_replay_preserves_timestamp_and_emits_one_event(monkeypatch):
    from routers import exercises as exr

    store = {
        "d1_sessions": [{
            "id": "sess-replay", "user_id": USER_ID,
            "exercise_ids": ["ex-0"],
            "exercise_snapshot": [{
                "id": "ex-0", "sentence": "Snapshot ___", "answer": "answer0",
            }],
            "total_count": 1, "correct_count": 0, "status": "active",
            "completed_at": None,
        }],
        "vocabulary_exercise_attempts": [{
            "id": "att-0", "exercise_id": "ex-0", "user_answer": "answer0",
            "is_correct": True, "session_id": "sess-replay", "user_id": USER_ID,
            "exercise_type": "D1", "attempted_at": "2026-08-16T01:01:00+00:00",
        }],
    }
    _patch_user_route(monkeypatch, store)
    events: list[tuple] = []
    monkeypatch.setattr(exr, "_safe_event", lambda *args: events.append(args))

    first = asyncio.run(exr.complete_d1_session(
        session_id="sess-replay", authorization="Bearer x",
    ))
    original_completed_at = store["d1_sessions"][0]["completed_at"]

    replay = asyncio.run(exr.complete_d1_session(
        session_id="sess-replay", authorization="Bearer x",
    ))

    assert first["correct_count"] == replay["correct_count"] == 1
    assert original_completed_at
    assert store["d1_sessions"][0]["completed_at"] == original_completed_at
    assert len(events) == 1
    assert events[0][0] == "d1_session_completed"


def test_complete_session_rejects_missing_persisted_attempt(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr

    store = {
        "d1_sessions": [{
            "id": "sess-1", "user_id": USER_ID,
            "exercise_ids": ["ex-0", "ex-1"],
            "exercise_snapshot": [
                {"id": "ex-0", "sentence": "One ___", "answer": "one"},
                {"id": "ex-1", "sentence": "Two ___", "answer": "two"},
            ],
            "total_count": 2, "status": "active",
        }],
        "vocabulary_exercise_attempts": [{
            "id": "att-0", "exercise_id": "ex-0", "user_answer": "one",
            "is_correct": True, "attempted_at": "2026-08-16T00:00:00Z",
            "session_id": "sess-1", "user_id": USER_ID,
        }],
    }
    _patch_user_route(monkeypatch, store)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.complete_d1_session("sess-1", authorization="Bearer x"))

    assert exc.value.status_code == 409
    assert exc.value.detail["error"] == "session_incomplete"
    assert exc.value.detail["missing_exercise_ids"] == ["ex-1"]
    assert store["d1_sessions"][0]["status"] == "active"


def test_get_session_attempt_read_failure_is_visible(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr

    store = {
        "d1_sessions": [{"id": "sess-1", "user_id": USER_ID, "status": "active"}],
        "vocabulary_exercise_attempts": [],
    }
    _patch_user_route(monkeypatch, store)
    _replace_user_client(monkeypatch, store, _AttemptReadFailureQuery)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.get_d1_session("sess-1", authorization="Bearer x"))
    assert exc.value.status_code == 500


def test_complete_session_update_failure_does_not_claim_completion(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr

    store = {
        "d1_sessions": [{
            "id": "sess-1", "user_id": USER_ID,
            "exercise_ids": ["pq-0"],
            "exercise_snapshot": [{
                "id": "pq-0", "source": "personalized",
                "sentence": "The ___ matters.", "answer": "target0",
            }],
            "total_count": 1, "status": "active",
        }],
        "vocabulary_exercise_attempts": [{
            "id": "att-0", "exercise_id": "pq-0", "user_answer": "wrong",
            "is_correct": False, "attempted_at": "2026-08-16T00:00:00Z",
            "session_id": "sess-1", "user_id": USER_ID,
        }],
    }
    _patch_user_route(monkeypatch, store)
    _replace_user_client(monkeypatch, store, _SessionUpdateFailureQuery)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.complete_d1_session("sess-1", authorization="Bearer x"))
    assert exc.value.status_code == 500
    assert store["d1_sessions"][0]["status"] == "active"


def test_complete_session_404_when_not_found(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr

    store = {"vocabulary_exercises": [], "d1_sessions": [], "vocabulary_exercise_attempts": []}
    _patch_user_route(monkeypatch, store)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.complete_d1_session(
            session_id="missing", authorization="Bearer x",
        ))
    assert exc.value.status_code == 404


# ── Admin unpublish ──────────────────────────────────────────────────────────


def test_unpublish_moves_published_to_draft(monkeypatch):
    from routers import exercises as exr

    store = {
        "vocabulary_exercises": [{"id": "ex-1", "status": "published"}],
    }
    _patch_admin(monkeypatch, store)

    out = asyncio.run(exr.admin_unpublish_exercise(
        exercise_id="ex-1", authorization="Bearer admin",
    ))

    assert out["status"] == "draft"
    assert store["vocabulary_exercises"][0]["status"] == "draft"


def test_unpublish_admin_only(monkeypatch):
    """Non-admin caller → 403 from require_admin."""
    from fastapi import HTTPException
    from routers import exercises as exr

    async def _deny_admin(_authorization):
        raise HTTPException(403, "not admin")

    monkeypatch.setattr(exr, "require_admin", _deny_admin)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(exr.admin_unpublish_exercise(
            exercise_id="ex-1", authorization="Bearer not-admin",
        ))
    assert exc.value.status_code == 403


# ── Live 2-JWT RLS isolation for d1_sessions ─────────────────────────────────
#
# Mirrors test_exercise_rls.py: requires 2 real Supabase test users provisioned
# by backend/scripts/setup_phase_d_test_env.sh. Auto-skipped when env vars are
# absent so the unit-test block above still runs in any environment.

import os  # noqa: E402  (imports here to keep top-of-file unit-test stubs intact)

_RLS_REQUIRED_VARS = [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "RLS_TEST_USER_A_EMAIL",
    "RLS_TEST_USER_A_PASSWORD",
    "RLS_TEST_USER_B_EMAIL",
    "RLS_TEST_USER_B_PASSWORD",
]


def _rls_get_user_client(email: str, password: str):
    from supabase import create_client

    client = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_ANON_KEY"])
    client.auth.sign_in_with_password({"email": email, "password": password})
    return client


# Đánh dấu ĐÚNG ca này, không đánh dấu cả tệp: phần trên là test đơn vị thuần,
# và miễn trừ chúng khỏi chốt chặn mạng là tự chọc thủng cái lưới vừa dựng.
@pytest.mark.livenet
@pytest.mark.skipif(
    not all(os.getenv(k) for k in _RLS_REQUIRED_VARS),
    reason="Live RLS tests require 2 test users — set all RLS_TEST_USER_* env vars",
)
def test_session_rls_isolation():
    """User A's d1_sessions row must be invisible + immutable to User B, and
    User A must not be able to reassign user_id to User B (WITH CHECK)."""
    client_a = _rls_get_user_client(
        os.environ["RLS_TEST_USER_A_EMAIL"],
        os.environ["RLS_TEST_USER_A_PASSWORD"],
    )
    client_b = _rls_get_user_client(
        os.environ["RLS_TEST_USER_B_EMAIL"],
        os.environ["RLS_TEST_USER_B_PASSWORD"],
    )

    user_a_id = client_a.auth.get_user().user.id
    user_b_id = client_b.auth.get_user().user.id

    # Need at least one published exercise to populate exercise_ids realistically.
    pub = client_a.table("vocabulary_exercises").select("id").eq("status", "published").limit(1).execute()
    if not pub.data:
        pytest.skip("Need at least one published exercise — run setup_phase_d_test_env.sh first.")
    exercise_id = pub.data[0]["id"]

    inserted = client_a.table("d1_sessions").insert({
        "user_id":      user_a_id,
        "exercise_ids": [exercise_id],
        "total_count":  1,
        "status":       "active",
    }).execute()
    assert inserted.data, "User A should be able to insert their own d1_sessions row"
    row_id = inserted.data[0]["id"]

    try:
        # 1) User B SELECT must return 0 rows.
        sel_b = client_b.table("d1_sessions").select("*").eq("id", row_id).execute()
        assert len(sel_b.data) == 0, (
            f"RLS SELECT FAIL: User B saw User A's session {row_id}: {sel_b.data!r}"
        )

        # 2) User B UPDATE must affect 0 rows (silent no-op under PostgREST).
        upd_b = (
            client_b.table("d1_sessions")
            .update({"status": "completed"})
            .eq("id", row_id)
            .execute()
        )
        assert len(upd_b.data) == 0, (
            f"RLS UPDATE FAIL: User B updated User A's session {row_id}: {upd_b.data!r}"
        )
        # Row should still belong to User A and still be active.
        verify = client_a.table("d1_sessions").select("user_id,status").eq("id", row_id).execute()
        assert verify.data and verify.data[0]["user_id"] == user_a_id
        assert verify.data[0]["status"] == "active", (
            "RLS UPDATE FAIL: User B's update somehow took effect"
        )

        # 3) User A trying to reassign user_id → User B must be blocked by WITH CHECK.
        blocked = False
        try:
            res = (
                client_a.table("d1_sessions")
                .update({"user_id": user_b_id})
                .eq("id", row_id)
                .execute()
            )
            # PostgREST may return empty data instead of raising when WITH CHECK fails.
            blocked = not res.data
        except Exception:
            blocked = True
        assert blocked, "RLS WITH CHECK FAIL: User A reassigned user_id to User B"

        # And the row must still be owned by User A after the attempted reassignment.
        verify2 = client_a.table("d1_sessions").select("user_id").eq("id", row_id).execute()
        assert verify2.data and verify2.data[0]["user_id"] == user_a_id, (
            "RLS WITH CHECK FAIL: row's user_id was changed despite policy"
        )
    finally:
        client_a.table("d1_sessions").delete().eq("id", row_id).execute()


# ── Migration 320: D1 results are server-written ──────────────────────────────


class _ReadOnlyLearnerQuery(_FakeQuery):
    """The learner JWT after migration 320: reads only on D1 result tables."""

    def execute(self):
        if (self.table_name in {"d1_sessions", "vocabulary_exercise_attempts"}
                and (self._insert is not None or self._update is not None)):
            raise RuntimeError("permission denied for table " + self.table_name)
        return super().execute()


class _ReadOnlyLearnerClient(_QueryClient):
    query_type = _ReadOnlyLearnerQuery

    def rpc(self, name, params):
        raise RuntimeError("permission denied for function " + name)


def test_d1_flow_works_when_learner_jwt_cannot_write_results(monkeypatch):
    """Session snapshot, attempt correctness/score/feedback, the finalize RPC
    and completion counts all go through the service client with the verified
    user id; the learner client only reads under RLS."""
    from routers import exercises as exr
    from routers.exercises import D1AttemptRequest, StartSessionRequest

    store = {
        "vocabulary_exercises": [_exercise(i) for i in range(2)],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [],
    }
    _patch_user_route(monkeypatch, store)
    monkeypatch.setattr(exr, "_user_sb", lambda _token: _ReadOnlyLearnerClient(store))

    started = asyncio.run(exr.start_d1_session(StartSessionRequest(size=2), authorization="Bearer x"))
    session_id = started["session_id"]
    store["d1_sessions"][0].setdefault("status", "active")  # column default
    for item in started["exercises"]:
        asyncio.run(exr.submit_d1_attempt(
            exercise_id=item["id"],
            body=D1AttemptRequest(user_answer=item["answer"], session_id=session_id),
            authorization="Bearer x",
        ))
    out = asyncio.run(exr.complete_d1_session(session_id=session_id, authorization="Bearer x"))

    assert out["correct_count"] == 2 and out["total_count"] == 2
    assert store["d1_sessions"][0]["user_id"] == USER_ID
    assert store["d1_sessions"][0]["status"] == "completed"
    attempts = store["vocabulary_exercise_attempts"]
    assert len(attempts) == 2
    assert all(a["user_id"] == USER_ID and a["is_correct"] is True and a["score"] == 1.0
               and a.get("post_processed_at") for a in attempts)


def test_completion_update_is_scoped_to_the_verified_user(monkeypatch):
    """The service-role completion write must not trust the session id alone."""
    from routers import exercises as exr

    store = {
        "d1_sessions": [{
            "id": "sess-x", "user_id": OTHER_USER_ID, "exercise_ids": ["ex-0"],
            "exercise_snapshot": [{"id": "ex-0", "sentence": "S ___", "answer": "answer0"}],
            "total_count": 1, "status": "active",
        }],
        "vocabulary_exercise_attempts": [{
            "id": "att-0", "exercise_id": "ex-0", "user_answer": "answer0", "is_correct": True,
            "session_id": "sess-x", "user_id": OTHER_USER_ID, "exercise_type": "D1",
        }],
    }
    _patch_user_route(monkeypatch, store)  # the fake learner client ignores RLS
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as error:
        asyncio.run(exr.complete_d1_session(session_id="sess-x", authorization="Bearer x"))
    assert error.value.status_code == 500
    assert store["d1_sessions"][0]["status"] == "active"
