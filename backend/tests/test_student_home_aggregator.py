"""Tests for services/student_home_aggregator.py (Sprint 5.1).

Pins behaviour:
  - Active student with mixed activity → all four skill cards populated
  - Cross-skill streak counts unique activity dates back from today
  - Reading + Listening surface as ``status='active'`` (launched)
  - Brand-new student (no activity, no students row) returns zeros not 500
  - Per-skill failure isolates to ``_errors`` and the rest of the payload
    still renders
  - Vocabulary "due count" reflects flashcard_reviews.next_review_at <= now
  - Writing card resolves through students.user_id (the join the actual
    aggregator does); a user without a students row gets an empty card,
    not a 403 (the homepage is more permissive than /api/writing/*)

Pattern: an in-memory FakeSupabase (the common table-fake approach used across
the aggregator tests, extended for `.count`, `.order`, `.gte`, `.lte`,
`.not_.is_`). The fake
intentionally doesn't simulate JOINs or RLS — the aggregator never relies
on either, so the gap is acceptable.
"""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

import pytest


# ── Minimal in-memory Supabase fake ───────────────────────────────────


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _NotProxy:
    """Stub for `.not_.is_(col, "null")` — only "null" is asserted."""
    def __init__(self, query):
        self.query = query

    def is_(self, field, value):
        # Match the aggregator: filter rows where field is NOT NULL.
        self.query.filters.append((field, "not_null", value))
        return self.query


class _TableQuery:
    def __init__(self, fake, table_name):
        self.fake = fake
        self.table_name = table_name
        self.filters: list[tuple[str, str, object]] = []
        self.limit_n = None
        self.order_field = None
        self.order_desc = False
        self.count_mode = None
        self.range_window = None

    def select(self, *_args, count=None, **_kw):
        self.count_mode = count
        return self

    def eq(self, field, value):
        self.filters.append((field, "eq", value))
        return self

    def neq(self, field, value):
        self.filters.append((field, "neq", value))
        return self

    def gte(self, field, value):
        self.filters.append((field, "gte", value))
        return self

    def lte(self, field, value):
        self.filters.append((field, "lte", value))
        return self

    def order(self, field, desc=False):
        self.order_field = field
        self.order_desc = desc
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def in_(self, field, values):
        self.filters.append((field, "in", list(values or [])))
        return self

    def range(self, start, end):
        # PostgREST range() is an INCLUSIVE offset window (the paging primitive
        # _vocab_quiz_progress uses so a big word_stats set isn't truncated).
        self.range_window = (start, end)
        return self

    def is_(self, field, value):
        # R2a soft-delete: .is_("deleted_at","null") → keep rows where field IS NULL
        self.filters.append((field, "is_null", value))
        return self

    def or_(self, expression):
        if expression == "is_self_practice.is.false,self_practice_committed.is.true":
            self.filters.append(("self_practice_committed", "ne", False))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def execute(self):
        rows = self.fake.tables.get(self.table_name, [])
        matched = [r for r in rows if self._matches(r)]
        # Capture full count BEFORE limiting — `.select(count="exact")` returns
        # the unfiltered total post-eq filters. Mirrors PostgREST.
        full_count = len(matched)
        if self.order_field:
            matched.sort(
                key=lambda r: r.get(self.order_field) or "",
                reverse=self.order_desc,
            )
        if self.range_window is not None:
            lo, hi = self.range_window
            matched = matched[lo:hi + 1]
        if self.limit_n is not None:
            matched = matched[: self.limit_n]
        return _Resp(matched, count=full_count if self.count_mode == "exact" else None)

    def _matches(self, row):
        for field, op, value in self.filters:
            v = row.get(field)
            if op == "eq" and v != value:
                return False
            if op == "neq" and v == value:
                return False
            if op == "gte" and (v is None or v < value):
                return False
            if op == "lte" and (v is None or v > value):
                return False
            if op == "not_null" and v is None:
                return False
            if op == "is_null" and v is not None:
                return False
            if op == "in" and v not in value:
                return False
        return True


class FakeSupabase:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "sessions": [],
            "writing_essays": [],
            "writing_feedback": [],
            "students": [],
            "article_views": [],
            "user_vocabulary": [],
            "flashcard_reviews": [],
            "reading_test_attempts": [],
            "listening_attempts": [],
            "listening_test_attempts": [],
            "quiz_banks": [],
            "quiz_word_stats": [],
            "quiz_sessions": [],
        }

    def table(self, name: str) -> _TableQuery:
        if name == "writing_feedback_current":   # GV-1a: view == base for single-version test data
            name = "writing_feedback"
        return _TableQuery(self, name)


# ── Fixtures ──────────────────────────────────────────────────────────


@pytest.fixture
def fake_db():
    return FakeSupabase()


class _ConcurrentAggregator:
    """The aggregator module, except ``get_home_summary`` runs the concurrent
    variant the route serves (PC-J05). Attribute writes (monkeypatch) land on
    the module, so every pin below holds for both code paths."""

    def __init__(self, module):
        object.__setattr__(self, "_module", module)

    @property
    def __dict__(self):
        # pytest >= 9 monkeypatch records the pre-patch value from the target's
        # ``__dict__`` and ``delattr``s it on undo when absent there. Without this
        # the wrapper's own (empty) dict made undo delete the module's
        # ``datetime``/``date`` globals and later tests silently read zeros.
        return self._module.__dict__

    def __getattr__(self, name):
        return getattr(self._module, name)

    def __setattr__(self, name, value):
        setattr(self._module, name, value)

    def __delattr__(self, name):
        delattr(self._module, name)

    def get_home_summary(self, sb, user_id, **kwargs):
        return asyncio.run(
            self._module.get_home_summary_concurrent(lambda: sb, user_id, **kwargs)
        )


@pytest.fixture(params=["sequential", "concurrent"])
def aggregator(request):
    from services import student_home_aggregator
    if request.param == "concurrent":
        return _ConcurrentAggregator(student_home_aggregator)
    return student_home_aggregator


# Helpers ----------------------------------------------------------------


def _today_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _days_ago_iso(days: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


def _seed_session(fake, user_id, **fields):
    row = {
        "id": str(uuid4()),
        "user_id": user_id,
        "started_at": _today_iso(),
        "overall_band": None,
        "status": "completed",
    }
    row.update(fields)
    fake.tables["sessions"].append(row)


def _seed_essay(fake, student_id, **fields):
    row = {
        "id": str(uuid4()),
        "student_id": student_id,
        "created_at": _today_iso(),
        "status": "delivered",
    }
    row.update(fields)
    fake.tables["writing_essays"].append(row)


def _seed_article_view(fake, user_id, **fields):
    row = {
        "id": str(uuid4()),
        "user_id": user_id,
        "article_slug": "nouns",
        "last_viewed_at": _today_iso(),
    }
    row.update(fields)
    fake.tables["article_views"].append(row)


def _seed_vocab(fake, user_id, **fields):
    row = {
        "id": str(uuid4()),
        "user_id": user_id,
        "headword": "ephemeral",
        "is_archived": False,
        "is_skipped": False,
        "is_pending": False,  # Sprint 10.4 default — pending rows hidden from home count
        "created_at": _today_iso(),
    }
    row.update(fields)
    fake.tables["user_vocabulary"].append(row)


def _seed_quiz_bank(fake, bank_id, *, skill_area="vocab", is_published=True):
    fake.tables["quiz_banks"].append(
        {"id": bank_id, "skill_area": skill_area, "is_published": is_published}
    )


def _seed_word_stat(fake, user_id, bank_id, item_key, *, status="mastered", wrong_count=0):
    fake.tables["quiz_word_stats"].append({
        "id": str(uuid4()), "user_id": user_id, "bank_id": bank_id,
        "item_key": item_key, "status": status, "wrong_count": wrong_count,
    })


def _seed_quiz_session(fake, user_id, bank_id, *, ended_at=None):
    fake.tables["quiz_sessions"].append({
        "id": str(uuid4()), "user_id": user_id, "bank_id": bank_id,
        "ended_at": ended_at,
    })


def _seed_review(fake, user_id, **fields):
    row = {
        "id": str(uuid4()),
        "user_id": user_id,
        "vocabulary_id": str(uuid4()),
        "next_review_at": _today_iso(),
    }
    row.update(fields)
    fake.tables["flashcard_reviews"].append(row)


# ── Tests ─────────────────────────────────────────────────────────────


def test_active_student_returns_all_skill_cards(fake_db, aggregator):
    """Smoke: a student with activity in every skill gets every card
    populated; Reading/Listening surface as active (launched)."""
    user_id = str(uuid4())
    student_id = str(uuid4())
    fake_db.tables["students"].append({"id": student_id, "user_id": user_id})

    _seed_session(fake_db, user_id, overall_band=6.0, status="completed")
    _seed_essay(fake_db, student_id, status="delivered")
    _seed_article_view(fake_db, user_id)
    _seed_vocab(fake_db, user_id, id="v-active-1")
    _seed_review(fake_db, user_id, vocabulary_id="v-active-1", next_review_at=_days_ago_iso(1))

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="Tran", email="tran@x.com",
    )

    assert payload["student"] == {"name": "Tran", "email": "tran@x.com"}
    assert payload["skills"]["speaking"]["status"] == "active"
    assert payload["skills"]["writing"]["status"] == "active"
    assert payload["skills"]["grammar"]["status"] == "active"
    assert payload["skills"]["vocabulary"]["status"] == "active"
    assert payload["skills"]["reading"]["status"] == "active"
    assert payload["skills"]["listening"]["status"] == "active"
    assert payload["totals"]["speaking_sessions"] == 1
    assert payload["totals"]["writing_essays"] == 1
    assert payload["totals"]["grammar_lessons_viewed"] == 1
    assert payload["skills"]["grammar"]["catalogue_total"] >= 1
    assert payload["totals"]["vocab_words_learned"] == 1
    assert payload["skills"]["vocabulary"]["flashcards_due"] == 1
    assert payload["skills"]["vocabulary"]["primary_cta_url"] == "/vocabulary/hub#flashcards"


def test_brand_new_student_returns_zeros_not_errors(fake_db, aggregator):
    """No data, no students row — every counter is 0, no error keys."""
    user_id = str(uuid4())

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="Newbie", email="new@x.com",
    )

    assert payload["totals"]["speaking_sessions"] == 0
    assert payload["totals"]["writing_essays"] == 0
    assert payload["skills"]["writing"]["last_activity_at"] is None
    assert payload["skills"]["speaking"]["last_activity_at"] is None
    assert payload["streak"]["current_days"] == 0
    assert payload["streak"]["longest_days"] == 0
    assert payload["skills"]["vocabulary"]["primary_cta_url"] == "/vocabulary/hub#vocab-topics"
    assert "_errors" not in payload, (
        f"Expected no errors for empty student, got {payload.get('_errors')}"
    )


def test_reading_and_listening_are_active(fake_db, aggregator):
    """Reading + Listening launched. Both surface as status='active' with
    their CTA URLs even when the student has no attempts yet."""
    user_id = str(uuid4())
    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert payload["skills"]["reading"]["status"] == "active"
    assert payload["skills"]["reading"]["primary_cta_url"] == "/reading/test"
    assert payload["skills"]["listening"]["status"] == "active"
    assert payload["skills"]["listening"]["primary_cta_url"] == "/listening"


def test_primary_cta_labels_are_vietnamese(fake_db, aggregator):
    """UIA-1028-02: /home renders ``primary_cta`` verbatim as the card
    button text and aria-label, so every state's label is learner-facing
    Vietnamese. Covers all 11 variants: the active student with activity
    everywhere, and the brand-new user (no students row → Writing's
    early-return branch)."""
    active_id = str(uuid4())
    student_id = str(uuid4())
    fake_db.tables["students"].append({"id": student_id, "user_id": active_id})
    _seed_session(fake_db, active_id, overall_band=6.0, status="completed")
    _seed_essay(fake_db, student_id, status="delivered")
    _seed_article_view(fake_db, active_id)
    _seed_vocab(fake_db, active_id, id="v-cta-1")
    _seed_review(fake_db, active_id, vocabulary_id="v-cta-1", next_review_at=_days_ago_iso(1))
    fake_db.tables["reading_test_attempts"].append({
        "id": str(uuid4()), "user_id": active_id, "submitted_at": _today_iso(),
        "status": "submitted", "band_estimate": 6.0,
    })
    fake_db.tables["listening_attempts"].append({
        "id": str(uuid4()), "user_id": active_id, "created_at": _today_iso(),
    })

    active = aggregator.get_home_summary(
        fake_db, active_id, name="A", email="a@x.com",
    )["skills"]
    fresh = aggregator.get_home_summary(
        fake_db, str(uuid4()), name="N", email="n@x.com",
    )["skills"]

    assert {k: v["primary_cta"] for k, v in active.items()} == {
        "speaking": "Luyện tiếp",
        "writing": "Nộp bài viết mới",
        "grammar": "Xem bài học",
        "vocabulary": "Ôn flashcard",
        "reading": "Đọc tiếp",
        "listening": "Nghe tiếp",
    }
    assert {k: v["primary_cta"] for k, v in fresh.items()} == {
        "speaking": "Bắt đầu luyện",
        "writing": "Nộp bài viết mới",
        "grammar": "Xem bài học",
        "vocabulary": "Xem từ vựng",
        "reading": "Bắt đầu luyện đọc",
        "listening": "Bắt đầu luyện nghe",
    }


def test_writing_card_returns_empty_when_no_students_row(fake_db, aggregator):
    """A user without a `students` row is a brand-new account that hasn't
    been admin-linked. /api/writing/my-essays returns 403 there, but the
    homepage degrades to a zero card — no point gating the whole page on
    a flow the student doesn't even know exists yet."""
    user_id = str(uuid4())
    # Seed Speaking activity so the rest of the page populates.
    _seed_session(fake_db, user_id, overall_band=5.5, status="completed")

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["skills"]["writing"]["essays_count"] == 0
    assert payload["skills"]["writing"]["last_activity_at"] is None
    assert payload["skills"]["speaking"]["sessions_count"] == 1
    assert payload["skills"]["speaking"]["last_band"] == 5.5
    assert "_errors" not in payload


def test_streak_counts_consecutive_days_back_from_today(fake_db, aggregator):
    """Streak = consecutive days walking back from today through any
    cross-skill activity. Today + yesterday + day-before = 3."""
    user_id = str(uuid4())
    _seed_session(fake_db, user_id, started_at=_today_iso())
    _seed_session(fake_db, user_id, started_at=_days_ago_iso(1))
    _seed_article_view(fake_db, user_id, last_viewed_at=_days_ago_iso(2))
    # Gap on day 3 — streak should stop at 3, not include day 4.
    _seed_vocab(fake_db, user_id, created_at=_days_ago_iso(4))

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["streak"]["current_days"] == 3
    # Longest run includes the day-4 island plus the today-back-to-day-2
    # block; longest island here is the 3-day current streak.
    assert payload["streak"]["longest_days"] >= 3


def test_streak_cursor_uses_vn_date_not_utc_or_local(fake_db, aggregator, monkeypatch):
    """Regression: streak bucketing and walk-back cursor both use Vietnam time
    (Asia/Ho_Chi_Minh, UTC+7) with 1-day yesterday grace.

    Studying at 06:30 ICT (23:30 UTC previous day) and 08:00 ICT (01:00 UTC)
    belong to the SAME Vietnam calendar day (counts +1 once, not 2), and
    consecutive prior Vietnam days extend the streak cleanly even on a UTC
    CI runner."""
    user_id = str(uuid4())

    # Frozen instant: 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC.
    fixed_utc = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)

    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed_utc if tz is not None else fixed_utc.replace(tzinfo=None)

    monkeypatch.setattr(aggregator, "datetime", _FrozenDateTime)

    # 06:30 ICT + 08:00 ICT on 2026-06-27 VN (crosses UTC midnight, same VN day)
    _seed_session(fake_db, user_id, started_at="2026-06-26T23:30:00+00:00")
    _seed_session(fake_db, user_id, started_at="2026-06-27T01:00:00+00:00")
    # Prior Vietnam days: 2026-06-26 VN (15:00 ICT) and 2026-06-25 VN (15:00 ICT)
    _seed_session(fake_db, user_id, started_at="2026-06-26T08:00:00+00:00")
    _seed_article_view(fake_db, user_id, last_viewed_at="2026-06-25T08:00:00+00:00")

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["streak"]["current_days"] == 3


def test_vocabulary_due_count_excludes_future_reviews(fake_db, aggregator):
    """flashcards_due reflects reviews whose next_review_at <= now.
    Future reviews don't count."""
    user_id = str(uuid4())
    _seed_vocab(fake_db, user_id, id="v-due-1")
    # Due now (1 day overdue):
    _seed_review(fake_db, user_id, vocabulary_id="v-due-1", next_review_at=_days_ago_iso(1))
    # Not due (5 days from now):
    future = (datetime.now(timezone.utc) + timedelta(days=5)).isoformat()
    _seed_review(fake_db, user_id, vocabulary_id="v-due-1", next_review_at=future)

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["skills"]["vocabulary"]["flashcards_due"] == 1


def test_vocabulary_excludes_archived_from_word_count(fake_db, aggregator):
    """words_learned is the active wallet — archived rows out."""
    user_id = str(uuid4())
    _seed_vocab(fake_db, user_id, is_archived=False)
    _seed_vocab(fake_db, user_id, is_archived=True)

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["skills"]["vocabulary"]["words_learned"] == 1


def test_vocabulary_excludes_skipped_from_word_count(fake_db, aggregator):
    """Sprint 5.2.1 hotfix — pre-5.2.1 the query only filtered
    is_archived, so soft-skipped rows leaked into words_learned and
    inflated the homepage count. Pin: skipped rows must NOT count."""
    user_id = str(uuid4())
    _seed_vocab(fake_db, user_id, is_archived=False, is_skipped=False)
    _seed_vocab(fake_db, user_id, is_archived=False, is_skipped=True)
    _seed_vocab(fake_db, user_id, is_archived=True,  is_skipped=False)

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    # Only the row that's neither archived nor skipped should count.
    assert payload["skills"]["vocabulary"]["words_learned"] == 1


def test_speaking_card_falls_back_to_completed_band_when_latest_ungraded(
    fake_db, aggregator,
):
    """If the most recent session hasn't finished grading, surface the
    most recent *completed* band so the dashboard isn't blank right after
    a recording."""
    user_id = str(uuid4())
    # Latest session: ungraded.
    _seed_session(fake_db, user_id,
        started_at=_today_iso(), overall_band=None, status="grading")
    # Older completed session with a band.
    _seed_session(fake_db, user_id,
        started_at=_days_ago_iso(2), overall_band=6.5, status="completed")

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert payload["skills"]["speaking"]["last_band"] == 6.5


def test_speaking_card_withholds_sealed_mock_band_and_surfaces_after_release(
    fake_db, aggregator,
):
    """A sealed 4-skill mock sitting must not surface its band on the Home
    Speaking card (even if overall_band is already graded); fall back to the
    latest unsealed completed session (or None) and fail-closed if missing."""
    user_id = str(uuid4())
    _seed_session(
        fake_db, user_id,
        started_at=_days_ago_iso(3), overall_band=6.0, status="completed",
    )
    fake_db.tables["sessions"].append({
        "id": str(uuid4()), "user_id": user_id,
        "started_at": _days_ago_iso(1), "overall_band": 8.0, "status": "completed",
        "sitting_id": "sit-sealed",
    })
    fake_db.tables["mock_exam_sittings"] = [{"id": "sit-sealed", "sealed": True}]

    sealed_payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert sealed_payload["skills"]["speaking"]["last_band"] == 6.0

    # Fail-closed when sitting row is absent from mock_exam_sittings
    fake_db.tables["mock_exam_sittings"] = []
    missing_payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert missing_payload["skills"]["speaking"]["last_band"] == 6.0

    # Once sitting is released (sealed=False), the 8.0 band surfaces
    fake_db.tables["mock_exam_sittings"] = [{"id": "sit-sealed", "sealed": False}]
    open_payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert open_payload["skills"]["speaking"]["last_band"] == 8.0


def test_grammar_views_ignore_retired_slugs(fake_db, aggregator, monkeypatch):
    """Viewed count is unique live lessons, not retired slugs or raw view events."""
    user_id = str(uuid4())
    _seed_article_view(fake_db, user_id, article_slug="nouns")
    _seed_article_view(fake_db, user_id, article_slug="retired-lesson")
    from services.grammar_content import grammar_service
    monkeypatch.setattr(
        grammar_service, "articles_by_slug", {"nouns": {"slug": "nouns"}},
    )

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert payload["totals"]["grammar_lessons_viewed"] == 1
    assert payload["skills"]["grammar"]["catalogue_total"] == 1


def test_writing_card_uses_the_account_name_when_rows_share_a_user(fake_db, aggregator):
    user_id = str(uuid4())
    other = str(uuid4())
    named = str(uuid4())
    fake_db.tables["students"].extend([
        {"id": other, "user_id": user_id, "full_name": "Andy (Test)",
         "updated_at": "2026-02-01T00:00:00Z"},
        {"id": named, "user_id": user_id, "full_name": "Vinh Tran",
         "updated_at": "2026-01-01T00:00:00Z"},
    ])
    _seed_essay(fake_db, named, status="delivered")

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="Vinh Tran", email="v@x.com",
        account_name="Vinh Tran",
    )
    assert payload["totals"]["writing_essays"] == 1


def test_reading_and_listening_cards_read_separate_tables(fake_db, aggregator):
    user_id = str(uuid4())
    fake_db.tables["reading_test_attempts"].append({
        "id": str(uuid4()), "user_id": user_id, "submitted_at": _today_iso(),
        "status": "submitted", "band_estimate": 6.0,
    })
    fake_db.tables["listening_test_attempts"].append({
        "id": str(uuid4()), "user_id": user_id, "submitted_at": _days_ago_iso(3),
        "status": "submitted", "band_estimate": 8.0,
    })

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    reading = payload["skills"]["reading"]
    listening = payload["skills"]["listening"]
    assert (reading["attempts_count"], reading["last_band"]) == (1, 6.0)
    assert (listening["attempts_count"], listening["last_band"]) == (1, 8.0)
    assert reading["last_activity_at"] != listening["last_activity_at"]


def test_reading_listening_cards_skip_sealed_mock_sitting_attempts(fake_db, aggregator):
    """HOME-SKILL-BAND-SEALED-MOCK-1: a mock-exam attempt (sitting_id set)
    shares reading/listening_test_attempts with self-practice. Its band must
    not reach the Home card while the sitting is sealed, so the card reads
    self-practice attempts only and band_ready never counts mock attempts."""
    user_id = str(uuid4())
    practice_at = _days_ago_iso(3)
    for table in ("reading_test_attempts", "listening_test_attempts"):
        fake_db.tables[table].extend([
            {
                "id": str(uuid4()), "user_id": user_id,
                "submitted_at": practice_at, "status": "submitted",
                "band_estimate": 6.0, "sitting_id": None,
            },
            {
                "id": str(uuid4()), "user_id": user_id,
                "submitted_at": _today_iso(), "status": "submitted",
                "band_estimate": 7.5, "sitting_id": "sit-sealed",
            },
        ])
    fake_db.tables["mock_exam_sittings"] = [{"id": "sit-sealed", "sealed": True}]

    skills = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]
    for skill in ("reading", "listening"):
        card = skills[skill]
        assert card["last_band"] == 6.0, skill
        assert card["banded_tests_count"] == 1, skill
    assert skills["reading"]["last_activity_at"] == practice_at
    assert skills["reading"]["attempts_count"] == 1


def test_reading_listening_cards_hide_band_when_only_mock_attempts(fake_db, aggregator):
    """Only a mock attempt on record → no band and band_ready stays False."""
    user_id = str(uuid4())
    for table in ("reading_test_attempts", "listening_test_attempts"):
        fake_db.tables[table].append({
            "id": str(uuid4()), "user_id": user_id,
            "submitted_at": _today_iso(), "status": "submitted",
            "band_estimate": 7.5, "sitting_id": "sit-sealed",
        })

    skills = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]
    for skill in ("reading", "listening"):
        card = skills[skill]
        assert card["last_band"] is None, skill
        assert (card["banded_tests_count"], card["band_ready"]) == (0, False), skill


def test_listening_full_tests_included_in_attempts_count(fake_db, aggregator):
    """listening_test_attempts (Cambridge full tests) count alongside
    per-exercise listening_attempts in the home card, and the band from
    the most recent submitted full test surfaces as last_band."""
    user_id = str(uuid4())
    fake_db.tables["listening_test_attempts"].append({
        "id": str(uuid4()),
        "user_id": user_id,
        "submitted_at": _today_iso(),
        "status": "submitted",
        "band_estimate": 7.5,
    })
    fake_db.tables["listening_attempts"].append({
        "id": str(uuid4()),
        "user_id": user_id,
        "created_at": _days_ago_iso(1),
    })

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    listening = payload["skills"]["listening"]
    assert listening["attempts_count"] == 2   # 1 full test + 1 exercise
    assert listening["last_band"] == 7.5


def test_reading_and_listening_count_toward_streak(fake_db, aggregator):
    """Reading test submissions and Listening attempts count toward the
    cross-skill streak. A student who practices only those skills still
    sees a non-zero streak."""
    user_id = str(uuid4())
    fake_db.tables["reading_test_attempts"].append({
        "id": str(uuid4()),
        "user_id": user_id,
        "submitted_at": _today_iso(),
        "status": "submitted",
        "band_estimate": 7.0,
    })
    fake_db.tables["listening_test_attempts"].append({
        "id": str(uuid4()),
        "user_id": user_id,
        "submitted_at": _days_ago_iso(1),
        "status": "submitted",
        "band_estimate": 6.5,
    })

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )
    assert payload["streak"]["current_days"] == 2


def test_per_skill_failure_isolates_to_errors_map(fake_db, aggregator, monkeypatch):
    """A SQL failure in one skill fills the _errors map and leaves the
    rest of the payload intact — same resilience pattern as
    dashboard_aggregator."""
    user_id = str(uuid4())
    _seed_session(fake_db, user_id, overall_band=6.0, status="completed")

    # Force the grammar builder to blow up.
    def explode(*_args, **_kw):
        raise RuntimeError("simulated grammar failure")

    monkeypatch.setattr(aggregator, "_build_grammar", explode)

    payload = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )

    assert "_errors" in payload
    assert "grammar" in payload["_errors"]
    # Speaking still rendered fine.
    assert payload["skills"]["speaking"]["sessions_count"] == 1


# ── Quick-Check mastery feeds the Vocabulary card (audit 2026-07-28) ──
#
# The card used to count ONLY user_vocabulary — the personal wallet behind a
# default-deny feature flag. On prod, 13 learners had quiz-mastered words, 1 had
# any wallet row, and the sets did not overlap: every learner who actually
# practised read "Từ đã học: 0 từ". These pin the fix.


def test_vocabulary_counts_quiz_mastered_words(fake_db, aggregator):
    """A learner with zero wallet rows but mastered Quick-Check words must NOT
    read 0 — that was the exact prod symptom."""
    user_id, bank = str(uuid4()), str(uuid4())
    _seed_quiz_bank(fake_db, bank)
    _seed_word_stat(fake_db, user_id, bank, "Carbon footprint")
    _seed_word_stat(fake_db, user_id, bank, "Biodiversity")

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["words_learned"] == 2
    assert v["quiz_words_mastered"] == 2


def test_vocabulary_union_does_not_double_count_a_shared_word(fake_db, aggregator):
    """The wallet and the quiz describe the same fact, so a word in both is ONE
    word. Case-insensitive: the wallet stores 'ephemeral', the bank 'Ephemeral'."""
    user_id, bank = str(uuid4()), str(uuid4())
    _seed_vocab(fake_db, user_id)                       # headword 'ephemeral'
    _seed_quiz_bank(fake_db, bank)
    _seed_word_stat(fake_db, user_id, bank, "Ephemeral")
    _seed_word_stat(fake_db, user_id, bank, "Gridlock")

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["words_learned"] == 2     # ephemeral + gridlock, not 3


def test_vocabulary_quiz_side_ignores_other_skills_and_unmastered(fake_db, aggregator):
    """Only vocab banks count, and only 'mastered' rows — a grammar bank's
    progress must not inflate the vocabulary card."""
    user_id = str(uuid4())
    vocab_bank, grammar_bank = str(uuid4()), str(uuid4())
    _seed_quiz_bank(fake_db, vocab_bank)
    _seed_quiz_bank(fake_db, grammar_bank, skill_area="grammar")
    _seed_word_stat(fake_db, user_id, vocab_bank, "Gridlock")
    _seed_word_stat(fake_db, user_id, vocab_bank, "Mobility", status="carried_over")
    _seed_word_stat(fake_db, user_id, grammar_bank, "art-definite-usage")

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["words_learned"] == 1
    assert v["quiz_words_mastered"] == 1


def test_vocabulary_still_counts_a_bank_that_was_later_unpublished(fake_db, aggregator):
    """Publication controls whether a learner can START a bank, not whether their
    past practice happened — a word_stats row can only exist because the bank WAS
    playable. Filtering on is_published made the hub tile drop words the stats
    page still counted the moment a bank was unpublished (Codex review, #876)."""
    user_id, retired = str(uuid4()), str(uuid4())
    _seed_quiz_bank(fake_db, retired, is_published=False)
    _seed_word_stat(fake_db, user_id, retired, "Gridlock", wrong_count=2)
    _seed_quiz_session(fake_db, user_id, retired, ended_at=_today_iso())

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["quiz_words_mastered"] == 1
    assert v["quiz_words_missed"] == 1
    assert v["quiz_sessions"] == 1


def test_vocabulary_missed_and_session_facets(fake_db, aggregator):
    """`quiz_words_missed` counts DISTINCT words ever answered wrong (incl. ones
    later mastered); `quiz_sessions` counts only FINISHED sessions — start_session
    inserts a row the moment the page opens, and 36% of prod rows never finish."""
    user_id, bank = str(uuid4()), str(uuid4())
    _seed_quiz_bank(fake_db, bank)
    _seed_word_stat(fake_db, user_id, bank, "Gridlock", wrong_count=3)
    _seed_word_stat(fake_db, user_id, bank, "Mobility", wrong_count=0)
    _seed_quiz_session(fake_db, user_id, bank, ended_at=_today_iso())
    _seed_quiz_session(fake_db, user_id, bank, ended_at=None)   # abandoned

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["quiz_words_missed"] == 1
    assert v["quiz_sessions"] == 1


def test_vocabulary_quiz_failure_keeps_the_wallet_number(fake_db, aggregator):
    """The quiz read is best-effort: if it blows up, the card must still render
    the wallet count rather than degrading the whole vocabulary skill."""
    user_id = str(uuid4())
    _seed_vocab(fake_db, user_id)

    real_table = fake_db.table

    def boom(name):
        if name in ("quiz_banks", "quiz_word_stats", "quiz_sessions"):
            raise RuntimeError("quiz tables unavailable")
        return real_table(name)

    fake_db.table = boom
    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["status"] == "active"
    assert v["words_learned"] == 1
    # 859: unread is not zero.
    assert v["quiz_words_mastered"] is None
    assert v["unavailable"] == ["quiz_sessions"]


def test_vocabulary_exposes_both_sources_so_the_home_card_can_label_the_number(
        fake_db, aggregator):
    """`words_learned` is a UNION, so no consumer may describe it as one source.
    The home card called any nonzero value "Wallet từ vựng cá nhân" and would
    have claimed an empty wallet held words (Codex review, PR #876)."""
    user_id, bank = str(uuid4()), str(uuid4())
    _seed_quiz_bank(fake_db, bank)
    _seed_word_stat(fake_db, user_id, bank, "Gridlock")

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["words_learned"] == 1
    assert v["wallet_words"] == 0            # quiz-only learner
    assert v["quiz_words_mastered"] == 1


def test_vocabulary_wallet_words_counts_only_the_wallet(fake_db, aggregator):
    user_id, bank = str(uuid4()), str(uuid4())
    _seed_vocab(fake_db, user_id)            # headword 'ephemeral'
    _seed_quiz_bank(fake_db, bank)
    _seed_word_stat(fake_db, user_id, bank, "Gridlock")

    v = aggregator.get_home_summary(
        fake_db, user_id, name="X", email="x@x.com",
    )["skills"]["vocabulary"]

    assert v["wallet_words"] == 1
    assert v["quiz_words_mastered"] == 1
    assert v["words_learned"] == 2


# ── G02-T04 (FR-02-003) — Reading/Listening band only with enough full tests ──


def _seed_test(fake, table, user_id, *, band, days_ago=0, status="submitted"):
    fake.tables[table].append({
        "id": str(uuid4()), "user_id": user_id, "submitted_at": _days_ago_iso(days_ago),
        "status": status, "band_estimate": band,
    })


def test_home_band_not_ready_without_a_banded_full_test(fake_db, aggregator):
    user_id = str(uuid4())
    for days in (1, 2, 3):  # three exercises, no full test
        fake_db.tables["listening_attempts"].append({
            "id": str(uuid4()), "user_id": user_id, "created_at": _days_ago_iso(days),
        })
    _seed_test(fake_db, "reading_test_attempts", user_id, band=None)  # mini test: no band
    _seed_test(fake_db, "reading_test_attempts", user_id, band=7.0, status="in_progress")

    skills = aggregator.get_home_summary(fake_db, user_id, name="X", email="x@x.com")["skills"]

    assert (skills["listening"]["banded_tests_count"], skills["listening"]["band_ready"]) == (0, False)
    assert skills["listening"]["attempts_count"] == 3
    assert (skills["reading"]["banded_tests_count"], skills["reading"]["band_ready"]) == (0, False)


def test_home_band_ready_counts_only_submitted_banded_tests(fake_db, aggregator):
    user_id = str(uuid4())
    _seed_test(fake_db, "listening_test_attempts", user_id, band=6.5, days_ago=2)
    for days in range(6):  # 1 full test + 6 exercises
        fake_db.tables["listening_attempts"].append({
            "id": str(uuid4()), "user_id": user_id, "created_at": _days_ago_iso(days),
        })
    _seed_test(fake_db, "reading_test_attempts", user_id, band=6.0, days_ago=3)
    _seed_test(fake_db, "reading_test_attempts", user_id, band=7.0, days_ago=2)
    _seed_test(fake_db, "reading_test_attempts", user_id, band=None, days_ago=1)

    skills = aggregator.get_home_summary(fake_db, user_id, name="X", email="x@x.com")["skills"]

    listening = skills["listening"]
    assert (listening["banded_tests_count"], listening["band_ready"], listening["attempts_count"]) == (1, True, 7)
    reading = skills["reading"]
    assert (reading["banded_tests_count"], reading["band_ready"]) == (2, True)
    # last_band keeps its meaning: the latest submitted test (a mini test here).
    assert reading["last_band"] is None


def test_home_band_threshold_is_configurable(fake_db, aggregator, monkeypatch):
    from config import settings

    monkeypatch.setattr(settings, "HOME_SKILL_BAND_MIN_FULL_TESTS", 2)
    user_id = str(uuid4())
    _seed_test(fake_db, "listening_test_attempts", user_id, band=6.5)

    listening = aggregator.get_home_summary(fake_db, user_id, name="X", email="x@x.com")["skills"]["listening"]
    assert (listening["banded_tests_count"], listening["band_ready"]) == (1, False)

    monkeypatch.setattr(settings, "HOME_SKILL_BAND_MIN_FULL_TESTS", 0)  # floor of 1
    empty = aggregator.get_home_summary(fake_db, str(uuid4()), name="X", email="x@x.com")["skills"]["listening"]
    assert empty["band_ready"] is False


def test_speaking_card_returns_last_session_id_and_url_by_state(fake_db, aggregator):
    completed_user = str(uuid4())
    completed_id = str(uuid4())
    _seed_session(
        fake_db, completed_user, id=completed_id,
        started_at=_today_iso(), overall_band=7.0, status="completed", mode="practice",
    )
    completed_speaking = aggregator.get_home_summary(
        fake_db, completed_user, name="C", email="c@x.com",
    )["skills"]["speaking"]
    assert completed_speaking["last_session_id"] == completed_id
    assert completed_speaking["last_session_status"] == "completed"
    assert completed_speaking["last_session_url"] == f"/result?id={completed_id}"

    # Active in_progress session routes to /practice/session?session_id=...
    resuming_user = str(uuid4())
    older_id = str(uuid4())
    in_progress_id = str(uuid4())
    _seed_session(
        fake_db, resuming_user, id=older_id,
        started_at=_days_ago_iso(2), overall_band=6.5, status="completed", mode="practice",
    )
    _seed_session(
        fake_db, resuming_user, id=in_progress_id,
        started_at=_today_iso(), overall_band=None, status="in_progress", mode="practice",
        resume_expires_at=(datetime.now(timezone.utc) + timedelta(hours=2)).isoformat(),
    )
    resuming_speaking = aggregator.get_home_summary(
        fake_db, resuming_user, name="R", email="r@x.com",
    )["skills"]["speaking"]
    assert resuming_speaking["last_band"] == 6.5
    assert resuming_speaking["last_session_id"] == in_progress_id
    assert resuming_speaking["last_session_status"] == "in_progress"
    assert resuming_speaking["last_session_url"] == f"/practice/session?session_id={in_progress_id}"

    # Expired in_progress falls back to latest completed graded session instead of dead resume link
    expired_user = str(uuid4())
    graded_id = str(uuid4())
    expired_id = str(uuid4())
    _seed_session(
        fake_db, expired_user, id=graded_id,
        started_at=_days_ago_iso(3), overall_band=6.0, status="completed", mode="practice",
    )
    _seed_session(
        fake_db, expired_user, id=expired_id,
        started_at=_today_iso(), overall_band=None, status="in_progress", mode="practice",
        resume_expires_at=_days_ago_iso(1),
    )
    expired_speaking = aggregator.get_home_summary(
        fake_db, expired_user, name="E", email="e@x.com",
    )["skills"]["speaking"]
    assert expired_speaking["last_session_id"] == graded_id
    assert expired_speaking["last_session_status"] == "completed"
    assert expired_speaking["last_session_url"] == f"/result?id={graded_id}"

    # Sealed 4-skill mock sitting session is never leaked via /result?id=, /practice/session, or last_band
    sealed_user = str(uuid4())
    sealed_sit = str(uuid4())
    _seed_session(
        fake_db, sealed_user, id=str(uuid4()),
        started_at=_today_iso(), overall_band=7.5, status="completed",
        mode="test_full", sitting_id=sealed_sit,
    )
    fake_db.tables["mock_exam_sittings"] = [{"id": sealed_sit, "sealed": True}]
    sealed_speaking = aggregator.get_home_summary(
        fake_db, sealed_user, name="S", email="s@x.com",
    )["skills"]["speaking"]
    assert sealed_speaking["last_band"] is None
    assert sealed_speaking["last_session_id"] is None
    assert sealed_speaking["last_session_url"] is None

    # Newer sealed mock sitting + older completed self-practice: fallback filters mock BEFORE limit(1)
    # and withholds sealed mock band (surfacing 6.5 self-practice band while sealed, 7.5 once released)
    mixed_user = str(uuid4())
    self_practice_id = str(uuid4())
    mixed_sit = str(uuid4())
    _seed_session(
        fake_db, mixed_user, id=self_practice_id,
        started_at=_days_ago_iso(2), overall_band=6.5, status="completed",
        mode="practice", sitting_id=None,
    )
    _seed_session(
        fake_db, mixed_user, id=str(uuid4()),
        started_at=_today_iso(), overall_band=7.5, status="completed",
        mode="test_full", sitting_id=mixed_sit,
    )
    fake_db.tables["mock_exam_sittings"] = [{"id": mixed_sit, "sealed": True}]
    mixed_speaking = aggregator.get_home_summary(
        fake_db, mixed_user, name="M", email="m@x.com",
    )["skills"]["speaking"]
    assert mixed_speaking["last_band"] == 6.5
    assert mixed_speaking["last_session_id"] == self_practice_id
    assert mixed_speaking["last_session_status"] == "completed"
    assert mixed_speaking["last_session_url"] == f"/result?id={self_practice_id}"

    # Complete 3-part test_full (with 9/1/5 questions and matching sitting_id=None) where Part 3 is latest
    # -> routes to /speaking/full-test/result?session_id=<p1>
    full_user = str(uuid4())
    att_full = str(uuid4())
    p1_id, p2_id, p3_id = str(uuid4()), str(uuid4()), str(uuid4())
    fake_db.tables.setdefault("questions", [])
    for part_num, sid, mins, q_count in ((1, p1_id, 10, 9), (2, p2_id, 5, 1), (3, p3_id, 1, 5)):
        fake_db.tables["sessions"].append({
            "id": sid, "user_id": full_user,
            "started_at": (datetime.now(timezone.utc) - timedelta(minutes=mins)).isoformat(),
            "overall_band": 7.0, "status": "completed",
            "mode": "test_full", "part": part_num, "sitting_id": None, "full_test_attempt_id": att_full,
        })
        fake_db.tables["questions"].extend({"session_id": sid} for _ in range(q_count))
    full_speaking = aggregator.get_home_summary(
        fake_db, full_user, name="F", email="f@x.com",
    )["skills"]["speaking"]
    assert full_speaking["last_session_id"] == p1_id
    assert full_speaking["last_session_url"] == f"/speaking/full-test/result?session_id={p1_id}"

    # 3-part test_full with incomplete persisted questions (9/1/4) -> falls back to /result?id=<p3_id>
    inc_q_user = str(uuid4())
    att_inc_q = str(uuid4())
    iq1, iq2, iq3 = str(uuid4()), str(uuid4()), str(uuid4())
    for part_num, sid, mins, q_count in ((1, iq1, 10, 9), (2, iq2, 5, 1), (3, iq3, 1, 4)):
        fake_db.tables["sessions"].append({
            "id": sid, "user_id": inc_q_user,
            "started_at": (datetime.now(timezone.utc) - timedelta(minutes=mins)).isoformat(),
            "overall_band": 7.0, "status": "completed",
            "mode": "test_full", "part": part_num, "sitting_id": None, "full_test_attempt_id": att_inc_q,
        })
        fake_db.tables["questions"].extend({"session_id": sid} for _ in range(q_count))
    inc_q_speaking = aggregator.get_home_summary(
        fake_db, inc_q_user, name="IQ", email="iq@x.com",
    )["skills"]["speaking"]
    assert inc_q_speaking["last_session_id"] == iq3
    assert inc_q_speaking["last_session_url"] == f"/result?id={iq3}"

    # 3-part test_full with mismatched sitting_id across siblings -> falls back to /result?id=<p3_id>
    mismatch_user = str(uuid4())
    att_mismatch = str(uuid4())
    m1, m2, m3 = str(uuid4()), str(uuid4()), str(uuid4())
    for part_num, sid, mins, q_count, sit in (
        (1, m1, 10, 9, "sit-other"),
        (2, m2, 5, 1, None),
        (3, m3, 1, 5, None),
    ):
        fake_db.tables["sessions"].append({
            "id": sid, "user_id": mismatch_user,
            "started_at": (datetime.now(timezone.utc) - timedelta(minutes=mins)).isoformat(),
            "overall_band": 7.0, "status": "completed",
            "mode": "test_full", "part": part_num, "sitting_id": sit, "full_test_attempt_id": att_mismatch,
        })
        fake_db.tables["questions"].extend({"session_id": sid} for _ in range(q_count))
    mismatch_speaking = aggregator.get_home_summary(
        fake_db, mismatch_user, name="MS", email="ms@x.com",
    )["skills"]["speaking"]
    assert mismatch_speaking["last_session_id"] == m3
    assert mismatch_speaking["last_session_url"] == f"/result?id={m3}"

    # Legacy test_full Part 1 (no full_test_attempt_id) and partial backfill (<3 parts) -> /result?id=<id>
    legacy_user = str(uuid4())
    legacy_id = str(uuid4())
    fake_db.tables["sessions"].append({
        "id": legacy_id, "user_id": legacy_user,
        "started_at": _today_iso(), "overall_band": 6.5, "status": "completed",
        "mode": "test_full", "part": 1, "full_test_attempt_id": None,
    })
    legacy_speaking = aggregator.get_home_summary(
        fake_db, legacy_user, name="L", email="l@x.com",
    )["skills"]["speaking"]
    assert legacy_speaking["last_session_id"] == legacy_id
    assert legacy_speaking["last_session_url"] == f"/result?id={legacy_id}"

    partial_user = str(uuid4())
    partial_p1 = str(uuid4())
    fake_db.tables["sessions"].append({
        "id": partial_p1, "user_id": partial_user,
        "started_at": _today_iso(), "overall_band": 6.5, "status": "completed",
        "mode": "test_full", "part": 1, "full_test_attempt_id": str(uuid4()),
    })
    partial_speaking = aggregator.get_home_summary(
        fake_db, partial_user, name="P", email="p@x.com",
    )["skills"]["speaking"]
    assert partial_speaking["last_session_id"] == partial_p1
    assert partial_speaking["last_session_url"] == f"/result?id={partial_p1}"
