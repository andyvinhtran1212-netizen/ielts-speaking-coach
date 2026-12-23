"""K-G4-8 regression tests: grammar weakness read-time decay & quiz/microcheck clearance.

Covers both approved mechanisms (0 migration, Speaking positive signal deferred):
1. `kp_evidence.get_user_mastery` & `kp_roadmap.build_roadmap` apply read-time
   exponential decay from `updated_at` (fallback `last_evidence_at`) so stale
   weaknesses transition from `weak` to `learning` and disappear from personal
   weak roadmaps and `?status=weak` filters.
2. `grammar_weak_areas.weak_areas`, `GET /api/grammar/dashboard-data` (`weak_areas`),
   and Admin Learner Profile (`weak_grammar_groups`) deduct/clear weaknesses when
   subsequent positive direct grammar practice (`quiz`, `microcheck`, `exam_right`)
   appears in `kp_evidence`, while ignoring `speaking_feedback` and requiring
   prior wrong-quiz debt to be overcome first.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from routers import admin_learner_profile, grammar as grammar_router, kp as kp_router
from services import (
    admin_learner_attempts,
    admin_learner_directory as directory,
    grammar_weak_areas,
    kp_evidence,
    kp_roadmap,
    learner_attention,
    ops_thresholds,
    staff_scope,
    test_data_visibility,
)
from test_admin_learners import DEFAULTS, S_LAN, U_ADMIN, U_LAN, _DB as _AdminDB, _ago


T0 = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)


def _ts(days_after: float = 0.0) -> str:
    return (T0 + timedelta(days=days_after)).isoformat()


class _MasteryFakeDB:
    def __init__(self, rows_by_table: dict[str, list[dict]], *, max_page_rows: int = 1000):
        self.rows_by_table = rows_by_table
        self.max_page_rows = max_page_rows
        self.eq_filters: list[tuple[str, str, object]] = []

    def table(self, name: str):
        return _MasteryFakeQuery(self, name)


class _MasteryFakeQuery:
    def __init__(self, db: _MasteryFakeDB, name: str):
        self.db = db
        self.name = name
        self._filters: list = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._orders: list[tuple[str, bool]] = []

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.db.eq_filters.append((self.name, col, val))
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals or [])
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def gte(self, col, val):
        self._filters.append(lambda r: str(r.get(col) or "") >= str(val))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, bool(desc)))
        return self

    def range(self, lo, hi):
        self._range = (lo, hi)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        out = [dict(r) for r in self.db.rows_by_table.get(self.name, []) if all(f(r) for f in self._filters)]
        for col, desc in reversed(self._orders):
            out.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range is not None:
            lo, hi = self._range
            out = out[lo : hi + 1]
        if self._limit is not None:
            out = out[: self._limit]
        if len(out) > self.db.max_page_rows:
            out = out[: self.db.max_page_rows]
        return SimpleNamespace(data=out)


# ── 1. Read-time decay on user_kp_mastery & kp_roadmap ──────────────────────


def test_read_time_decay_demotes_stale_weak_and_strong_rows(monkeypatch):
    fake_db = _MasteryFakeDB({
        "user_kp_mastery": [
            # Weak at T0 (-2.0); at T0 + 30d decays to -1.0 -> 'learning'
            {
                "kp_id": "kp-weak-old",
                "user_id": "u1",
                "score": -2.0,
                "status": "weak",
                "evidence_count": 2,
                "last_evidence_at": _ts(0),
                "updated_at": _ts(0),
                "knowledge_points": {"kp_type": "grammar", "ref_slug": "articles", "anchor": "", "level": "A2"},
            },
            # Weak at T0 + 29d (-4.0); at T0 + 30d decays to -3.9087 -> still 'weak'
            {
                "kp_id": "kp-weak-fresh",
                "user_id": "u1",
                "score": -4.0,
                "status": "weak",
                "evidence_count": 4,
                "last_evidence_at": _ts(29),
                "updated_at": _ts(29),
                "knowledge_points": {"kp_type": "grammar", "ref_slug": "tenses", "anchor": "", "level": "B1"},
            },
            # Strong at T0 (+2.0); at T0 + 30d decays to +1.0 -> 'learning'
            {
                "kp_id": "kp-strong-old",
                "user_id": "u1",
                "score": 2.0,
                "status": "strong",
                "evidence_count": 1,
                "last_evidence_at": _ts(0),
                "updated_at": _ts(0),
                "knowledge_points": {"kp_type": "grammar", "ref_slug": "passive-voice", "anchor": "", "level": "B2"},
            },
        ],
    })
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)
    read_now = T0 + timedelta(days=30)

    all_items = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now)
    by_id = {it["kp_id"]: it for it in all_items}
    assert by_id["kp-weak-old"]["status"] == "learning"
    assert abs(by_id["kp-weak-old"]["score"] - (-1.0)) < 1e-4
    assert by_id["kp-weak-fresh"]["status"] == "weak"
    assert by_id["kp-strong-old"]["status"] == "learning"
    assert abs(by_id["kp-strong-old"]["score"] - 1.0) < 1e-4

    # ?status=weak must NOT return decayed rows; ?status=learning MUST include them.
    weak_only = kp_evidence.get_user_mastery("u1", status="weak", kp_type="grammar", now=read_now)
    assert [it["kp_id"] for it in weak_only] == ["kp-weak-fresh"]

    learning_only = kp_evidence.get_user_mastery("u1", status="learning", kp_type="grammar", now=read_now)
    assert {it["kp_id"] for it in learning_only} == {"kp-weak-old", "kp-strong-old"}

    # status='learning' / None must NOT pre-filter stale DB status;
    # status='weak' / 'strong' may safely pre-filter because decay only shrinks |score|.
    assert ("user_kp_mastery", "status", "learning") not in fake_db.eq_filters


def test_read_time_decay_matches_direct_compute_mastery_and_clears_roadmap(monkeypatch):
    evidence_rows = [
        {"signal": -1, "weight": 1.0, "created_at": _ts(-5)},
        {"signal": -1, "weight": 1.0, "created_at": _ts(-2)},
        {"signal": -1, "weight": 1.0, "created_at": _ts(0)},
    ]
    t1 = T0 + timedelta(days=1)
    t2 = T0 + timedelta(days=31)
    snap_t1 = kp_evidence.compute_mastery(evidence_rows, t1)
    direct_t2 = kp_evidence.compute_mastery(evidence_rows, t2)

    fake_db = _MasteryFakeDB({
        "user_kp_mastery": [{
            "kp_id": "kp-1",
            "user_id": "u1",
            "score": snap_t1["score"],
            "status": snap_t1["status"],
            "evidence_count": snap_t1["evidence_count"],
            "last_evidence_at": snap_t1["last_evidence_at"],
            "updated_at": t1.isoformat(),
            "knowledge_points": {"kp_type": "grammar", "ref_slug": "articles", "anchor": "", "level": "A2"},
        }],
    })
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)
    monkeypatch.setattr(
        kp_roadmap,
        "_article_kp_maps",
        lambda: ({"articles": "kp-1"}, {"kp-1": "articles"}),
    )
    monkeypatch.setattr(kp_roadmap, "_prereq_edges_by_slug", lambda _id_to_slug: {})

    warnings: list[tuple] = []
    monkeypatch.setattr(kp_roadmap.logger, "warning", lambda *a: warnings.append(a))

    orig_get_user_mastery = kp_evidence.get_user_mastery

    # Fresh at T1 -> weak; Roadmap is personal.
    at_t1 = orig_get_user_mastery("u1", kp_type="grammar", now=t1)
    assert at_t1[0]["status"] == "weak"
    monkeypatch.setattr(
        kp_roadmap.kp_evidence,
        "get_user_mastery",
        lambda uid, **kw: orig_get_user_mastery(uid, now=t1, **kw),
    )
    roadmap_t1 = kp_roadmap.build_roadmap("u1")
    assert roadmap_t1["mode"] == "personal"
    assert [node["slug"] for node in roadmap_t1["nodes"]] == ["articles"]
    assert roadmap_t1["nodes"][0]["is_weak"] is True

    # At T2 (30 days later) -> matches compute_mastery(evidence_rows, t2) and Roadmap clears to static.
    at_t2 = orig_get_user_mastery("u1", kp_type="grammar", now=t2)
    assert abs(at_t2[0]["score"] - direct_t2["score"]) <= 1e-3
    assert at_t2[0]["status"] == direct_t2["status"] == "learning"

    monkeypatch.setattr(
        kp_roadmap.kp_evidence,
        "get_user_mastery",
        lambda uid, **kw: orig_get_user_mastery(uid, now=t2, **kw),
    )
    assert kp_roadmap.build_roadmap("u1") == {"mode": "static", "nodes": []}
    assert warnings == []


def test_get_user_mastery_paginates_past_1000_nonmatching_rows_before_limit(monkeypatch):
    # Page 1 (0..999) is filled with newer non-matching rows (vocab weak + grammar strong).
    # Valid matching grammar rows sit older than row 1000 (sorted desc by updated_at).
    read_now = T0 + timedelta(days=30)
    rows: list[dict] = []
    for i in range(600):
        rows.append({
            "kp_id": f"kp-v-{i:04d}",
            "user_id": "u1",
            "score": -4.0,
            "status": "weak",
            "evidence_count": 2,
            "last_evidence_at": _ts(29),
            "updated_at": (T0 + timedelta(days=29, seconds=i)).isoformat(),
            "knowledge_points": {"kp_type": "vocab", "ref_slug": f"word-{i}", "anchor": "", "level": ""},
        })
    for i in range(400):
        rows.append({
            "kp_id": f"kp-gs-{i:04d}",
            "user_id": "u1",
            "score": 4.0,
            "status": "strong",
            "evidence_count": 2,
            "last_evidence_at": _ts(28),
            "updated_at": (T0 + timedelta(days=28, seconds=i)).isoformat(),
            "knowledge_points": {"kp_type": "grammar", "ref_slug": f"grammar-{i}", "anchor": "", "level": ""},
        })
    # Past row 1000: one still-weak grammar row (updated day 25, -4.0 -> ~-3.56 at day 30)
    # and one stale weak grammar row (updated day 0, -2.0 -> -1.0 'learning' at day 30).
    rows.append({
        "kp_id": "kp-grammar-valid-weak",
        "user_id": "u1",
        "score": -4.0,
        "status": "weak",
        "evidence_count": 4,
        "last_evidence_at": _ts(25),
        "updated_at": _ts(25),
        "knowledge_points": {"kp_type": "grammar", "ref_slug": "articles", "anchor": "", "level": ""},
    })
    rows.append({
        "kp_id": "kp-grammar-decayed-learning",
        "user_id": "u1",
        "score": -2.0,
        "status": "weak",
        "evidence_count": 2,
        "last_evidence_at": _ts(0),
        "updated_at": _ts(0),
        "knowledge_points": {"kp_type": "grammar", "ref_slug": "tenses", "anchor": "", "level": ""},
    })

    fake_db = _MasteryFakeDB({"user_kp_mastery": rows}, max_page_rows=1000)
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)

    # Even with limit=10 or limit=1000, pagination scans past row 1000 cleanly.
    weak_small_limit = kp_evidence.get_user_mastery("u1", status="weak", kp_type="grammar", limit=10, now=read_now)
    assert [it["kp_id"] for it in weak_small_limit] == ["kp-grammar-valid-weak"]

    weak_default_limit = kp_evidence.get_user_mastery("u1", status="weak", kp_type="grammar", limit=1000, now=read_now)
    assert [it["kp_id"] for it in weak_default_limit] == ["kp-grammar-valid-weak"]

    learning_small_limit = kp_evidence.get_user_mastery("u1", status="learning", kp_type="grammar", limit=10, now=read_now)
    assert [it["kp_id"] for it in learning_small_limit] == ["kp-grammar-decayed-learning"]


def test_get_user_mastery_handles_missing_timestamps_gracefully(monkeypatch):
    fake_db = _MasteryFakeDB({
        "user_kp_mastery": [{
            "kp_id": "kp-legacy",
            "user_id": "u1",
            "score": -2.5,
            "status": "weak",
            "evidence_count": 2,
            "last_evidence_at": None,
            "updated_at": None,
            "knowledge_points": {"kp_type": "grammar", "ref_slug": "articles", "anchor": "", "level": ""},
        }],
    })
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)
    items = kp_evidence.get_user_mastery("u1", status="weak")
    assert len(items) == 1
    assert items[0]["score"] == -2.5 and items[0]["status"] == "weak"


def test_kp_mastery_route_reflects_decayed_counts(monkeypatch):
    async def _user(_auth):
        return {"id": "u1"}

    monkeypatch.setattr(kp_router, "get_supabase_user", _user)
    fake_db = _MasteryFakeDB({
        "user_kp_mastery": [{
            "kp_id": "kp-1",
            "user_id": "u1",
            "score": -2.0,
            "status": "weak",
            "evidence_count": 2,
            "last_evidence_at": _ts(0),
            "updated_at": _ts(0),
            "knowledge_points": {"kp_type": "grammar", "ref_slug": "articles", "anchor": "", "level": ""},
        }],
    })
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)
    orig = kp_evidence.get_user_mastery
    monkeypatch.setattr(
        kp_router.kp_evidence,
        "get_user_mastery",
        lambda uid, **kw: orig(uid, now=T0 + timedelta(days=30), **kw),
    )
    out = asyncio.run(kp_router.get_my_kp_mastery(status=None, kp_type="grammar", authorization="Bearer x"))
    assert out["counts"] == {"weak": 0, "learning": 1, "strong": 0}


# ── 2. Quiz / microcheck clearance in grammar_weak_areas ────────────────────


_CATALOG = {
    f"slug-{i}": {"title": f"Grammar {i}", "category": "tenses"}
    for i in range(1, 8)
}


def test_quiz_correct_clears_and_deducts_weak_areas_chronologically():
    recs = [
        {"recommended_slug": "slug-1", "created_at": _ts(0)},
        {"recommended_slug": "slug-1", "created_at": _ts(1)},
        {"recommended_slug": "slug-2", "created_at": _ts(0)},
        {"recommended_slug": "slug-2", "created_at": _ts(1)},
        {"recommended_slug": "slug-2", "created_at": _ts(2)},
        {"recommended_slug": "slug-2", "created_at": _ts(3)},
    ]
    # slug-1 has 2 errors -> 1 correct quiz (weight 2.0) clears it completely.
    # slug-2 has 4 errors -> 1 correct quiz (weight 2.0) deducts it to 2.
    events = [
        {"ref_slug": "slug-1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(2)},
        {"ref_slug": "slug-2", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(4)},
    ]
    out = grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)
    assert len(out) == 1
    assert out[0]["tag"] == "slug-2"
    assert out[0]["occurrence_count"] == 2

    # Second correct quiz clears slug-2 as well.
    events.append({"ref_slug": "slug-2", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(5)})
    assert grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events) == []


def test_wrong_quiz_creates_practice_debt_before_clearing():
    recs = [
        {"recommended_slug": "slug-1", "created_at": _ts(0)},
        {"recommended_slug": "slug-1", "created_at": _ts(1)},
    ]
    # Learner misses 2 quiz questions (-4.0 debt) and gets 1 lucky right (+2.0):
    # remaining debt 2.0, open_penalty still 2.0 -> MUST stay weak!
    events = [
        {"ref_slug": "slug-1", "source": "quiz", "signal": -1, "weight": 2.0, "created_at": _ts(2)},
        {"ref_slug": "slug-1", "source": "quiz", "signal": -1, "weight": 2.0, "created_at": _ts(2.1)},
        {"ref_slug": "slug-1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(2.2)},
    ]
    out = grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)
    assert [row["tag"] for row in out] == ["slug-1"]
    assert out[0]["occurrence_count"] == 2

    # Two more right answers clear debt (2.0) + penalty (2.0).
    events.extend([
        {"ref_slug": "slug-1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(3)},
        {"ref_slug": "slug-1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(3.1)},
    ])
    assert grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events) == []


def test_microcheck_clears_and_ignores_speaking_positive_or_pre_error_passes():
    recs = [
        {"recommended_slug": "slug-1", "created_at": _ts(5)},
        {"recommended_slug": "slug-1", "created_at": _ts(6)},
        {"recommended_slug": "slug-2", "created_at": _ts(5)},
        {"recommended_slug": "slug-2", "created_at": _ts(6)},
        {"recommended_slug": "slug-2", "created_at": _ts(7)},
    ]
    events = [
        # Pre-error quiz pass on Day 1 must NOT excuse Day 5-6 errors on slug-1.
        {"ref_slug": "slug-1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(1)},
        # Speaking positive signals remain deferred and must NOT clear slug-1.
        {"ref_slug": "slug-1", "source": "speaking_feedback", "signal": 1, "weight": 5.0, "created_at": _ts(8)},
        # Microcheck (weight 3.0) clears 3 Speaking errors on slug-2.
        {"ref_slug": "slug-2", "source": "microcheck", "signal": 1, "weight": 3.0, "created_at": _ts(8)},
    ]
    out = grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)
    assert [row["tag"] for row in out] == ["slug-1"]
    assert out[0]["occurrence_count"] == 2


def test_relapse_after_clearance_and_top_promotion():
    recs = []
    # Top 6 items: slug-1 (3x), slug-2..slug-6 (2x each).
    for _ in range(3):
        recs.append({"recommended_slug": "slug-1", "created_at": _ts(1)})
    for idx in range(2, 7):
        for _ in range(2):
            recs.append({"recommended_slug": f"slug-{idx}", "created_at": _ts(1)})
    # Clear slug-1 -> slug-6 gets promoted into TOP=5.
    events = [
        {"ref_slug": "slug-1", "source": "microcheck", "signal": 1, "weight": 3.0, "created_at": _ts(2)},
    ]
    out = grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)
    assert [row["tag"] for row in out] == ["slug-2", "slug-3", "slug-4", "slug-5", "slug-6"]

    # Relapse on slug-1: 1 new error is not enough (< 2), 2nd new error brings it back at top.
    recs.append({"recommended_slug": "slug-1", "created_at": _ts(3)})
    assert "slug-1" not in [row["tag"] for row in grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)]
    recs.extend([
        {"recommended_slug": "slug-1", "created_at": _ts(4)},
        {"recommended_slug": "slug-1", "created_at": _ts(5)},
    ])
    out_after = grammar_weak_areas.weak_areas(recs, _CATALOG.get, practice_events=events)
    assert out_after[0]["tag"] == "slug-1" and out_after[0]["occurrence_count"] == 3


def test_get_recent_grammar_practice_events_paginates_and_resolves_flat_kp_ids(monkeypatch):
    # More than 1 page (page_size=2) + flat kp_id fallback when knowledge_points is absent.
    kp_evidence.reset_kp_index_cache()
    fake_db = _MasteryFakeDB({
        "knowledge_points": [
            {"id": "kp-g1", "kp_type": "grammar", "ref_slug": "articles", "anchor": ""},
            {"id": "kp-v1", "kp_type": "vocab", "ref_slug": "word-x", "anchor": ""},
        ],
        "kp_evidence": [
            {"user_id": "u1", "kp_id": "kp-g1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(1)},
            {"user_id": "u1", "kp_id": "kp-v1", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ts(2)},
            {"user_id": "u1", "kp_id": "kp-g1", "source": "speaking_feedback", "signal": -1, "weight": 1.0, "created_at": _ts(3)},
            {"user_id": "u1", "kp_id": "kp-g1", "source": "microcheck", "signal": 1, "weight": 3.0, "created_at": _ts(4)},
        ],
    })
    monkeypatch.setattr(kp_evidence, "supabase_admin", fake_db)
    events = kp_evidence.get_recent_grammar_practice_events("u1", _ts(0), page_size=2)
    assert [(ev["ref_slug"], ev["source"], ev["signal"]) for ev in events] == [
        ("articles", "quiz", 1),
        ("articles", "microcheck", 1),
    ]
    kp_evidence.reset_kp_index_cache()


# ── 3. End-to-end parity: Learner dashboard vs Admin learner profile ────────


def test_learner_dashboard_and_admin_profile_share_quiz_clearance(monkeypatch):
    from services.grammar_content import grammar_service

    slug_cleared, slug_kept = list(grammar_service.articles_by_slug)[:2]
    kp_evidence.reset_kp_index_cache()

    admin_db = _AdminDB()
    admin_db.rows["grammar_recommendations"] = [
        {"id": "r1", "user_id": U_LAN, "recommended_slug": slug_cleared, "created_at": _ago(days=3)},
        {"id": "r2", "user_id": U_LAN, "recommended_slug": slug_cleared, "created_at": _ago(days=2)},
        {"id": "r3", "user_id": U_LAN, "recommended_slug": slug_kept, "created_at": _ago(days=3)},
        {"id": "r4", "user_id": U_LAN, "recommended_slug": slug_kept, "created_at": _ago(days=2)},
    ]
    kp_db = _MasteryFakeDB({
        "knowledge_points": [
            {"id": "kp-cleared", "kp_type": "grammar", "ref_slug": slug_cleared, "anchor": ""},
        ],
        "kp_evidence": [
            {"user_id": U_LAN, "kp_id": "kp-cleared", "source": "quiz", "signal": 1, "weight": 2.0, "created_at": _ago(days=1)},
        ],
    })

    # Learner /api/grammar/dashboard-data
    class _LearnerDB:
        def table(self, name):
            return _LearnerQuery(name)

    class _LearnerQuery:
        def __init__(self, name):
            self.name = name
        def select(self, *_a): return self
        def eq(self, *_a): return self
        def gte(self, *_a): return self
        def in_(self, *_a): return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a): return self
        def range(self, start, end):
            self._range = (start, end)
            return self
        def execute(self):
            rows = admin_db.rows["grammar_recommendations"] if self.name == "grammar_recommendations" else []
            if getattr(self, "_range", None) is not None:
                s, e = self._range
                rows = rows[s : e + 1]
            return SimpleNamespace(data=rows)

    async def _learner_user(_auth):
        return {"id": U_LAN}

    monkeypatch.setattr(grammar_router, "supabase_admin", _LearnerDB())
    monkeypatch.setattr(grammar_router, "get_supabase_user", _learner_user)
    monkeypatch.setattr(kp_evidence, "supabase_admin", kp_db)

    learner_payload = asyncio.run(grammar_router.get_dashboard_data("Bearer x"))

    # Admin /api/admin/learners/{ref}/attempts
    for mod in (directory, learner_attention, staff_scope, admin_learner_attempts):
        monkeypatch.setattr(mod, "supabase_admin", admin_db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    monkeypatch.setattr(admin_learner_profile, "require_admin", AsyncMock(return_value={"id": U_ADMIN}))

    admin_payload = asyncio.run(admin_learner_profile.get_learner_attempts(f"u-{U_LAN}", None, None, None, "Bearer x"))

    assert [row["tag"] for row in learner_payload["weak_areas"]] == [slug_kept]
    assert [row["tag"] for row in admin_payload["weak_grammar_groups"]] == [slug_kept]
    assert learner_payload["weak_areas"][0]["occurrence_count"] == admin_payload["weak_grammar_groups"][0]["occurrence_count"] == 2
    kp_evidence.reset_kp_index_cache()


# ── 4. Mục 762 (D-945): chronological debt-ledger clearance in get_user_mastery ──


class _EvidenceCountingFakeDB(_MasteryFakeDB):
    def __init__(self, rows_by_table: dict[str, list[dict]], *, max_page_rows: int = 1000, fail_evidence: bool = False):
        super().__init__(rows_by_table, max_page_rows=max_page_rows)
        self.fail_evidence = fail_evidence
        self.evidence_queries = 0
        self.in_sizes: list[int] = []

    def table(self, name: str):
        if name == "kp_evidence":
            self.evidence_queries += 1
            if self.fail_evidence:
                raise RuntimeError("simulated kp_evidence timeout")
        q = _MasteryFakeQuery(self, name)
        if name == "knowledge_points":
            orig_exec = q.execute

            def _unpaged_exec():
                prev = self.max_page_rows
                self.max_page_rows = max(prev, len(self.rows_by_table.get("knowledge_points", [])) + 1)
                try:
                    return orig_exec()
                finally:
                    self.max_page_rows = prev

            q.execute = _unpaged_exec
        orig_in = q.in_

        def _tracked_in(col, vals):
            if name == "kp_evidence" and col == "kp_id":
                self.in_sizes.append(len(list(vals or [])))
            return orig_in(col, vals)

        q.in_ = _tracked_in
        return q


def _build_762_db(
    events: list[tuple[float, str, int, float]],
    *,
    read_day: float,
    slug: str = "articles",
    kp_type: str = "grammar",
    max_page_rows: int = 1000,
    fail_evidence: bool = False,
) -> tuple[_EvidenceCountingFakeDB, datetime]:
    """Build knowledge_points, kp_evidence, and user_kp_mastery snapshots from raw events."""
    read_now = T0 + timedelta(days=read_day)
    anchors = sorted({an for _d, an, _s, _w in events})
    if "" not in anchors:
        anchors = [""] + anchors

    kps = []
    kp_id_by_anchor: dict[str, str] = {}
    for an in anchors:
        kp_id = f"kp-{slug}-{an or 'root'}"
        kp_id_by_anchor[an] = kp_id
        kps.append({"id": kp_id, "kp_type": kp_type, "ref_slug": slug, "anchor": an})

    ev_rows = []
    by_anchor: dict[str, list[dict]] = {an: [] for an in anchors}
    for idx, (day, an, signal, weight) in enumerate(events):
        row = {
            "id": f"ev-{idx:04d}",
            "user_id": "u1",
            "kp_id": kp_id_by_anchor[an],
            "signal": signal,
            "weight": weight,
            "created_at": _ts(day),
        }
        ev_rows.append(row)
        by_anchor[an].append(row)

    mastery_rows = []
    for an, rows in by_anchor.items():
        if not rows:
            continue
        snap = kp_evidence.compute_mastery(rows, read_now)
        mastery_rows.append({
            "kp_id": kp_id_by_anchor[an],
            "user_id": "u1",
            "score": snap["score"],
            "status": snap["status"],
            "evidence_count": snap["evidence_count"],
            "last_evidence_at": snap["last_evidence_at"],
            "updated_at": read_now.isoformat(),
            "knowledge_points": {"kp_type": kp_type, "ref_slug": slug, "anchor": an, "level": "A2"},
        })

    db = _EvidenceCountingFakeDB(
        {"knowledge_points": kps, "kp_evidence": ev_rows, "user_kp_mastery": mastery_rows},
        max_page_rows=max_page_rows,
        fail_evidence=fail_evidence,
    )
    return db, read_now


def _err(n: int, day: float, anchor: str = "A") -> list[tuple[float, str, int, float]]:
    return [(day, anchor, -1, 1.0)] * n


def _quiz(n: int, day: float, signal: int = 1) -> list[tuple[float, str, int, float]]:
    return [(day, "", signal, 2.0)] * n


def test_762_case_a_clears_anchor_status_filter_and_roadmap(monkeypatch):
    # a) 4 errors on anchor A (day 0), then 2 correct quiz items (day 1) -> learning;
    # status=weak omits it; build_roadmap no longer marks article weak; score unchanged.
    kp_evidence.reset_kp_index_cache()
    events = _err(4, 0) + _quiz(2, 1)
    db, read_now = _build_762_db(events, read_day=1)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    monkeypatch.setattr(kp_roadmap, "_article_kp_maps", lambda: ({"articles": "kp-articles-root"}, {"kp-articles-root": "articles"}))
    monkeypatch.setattr(kp_roadmap, "_prereq_edges_by_slug", lambda _m: {})

    all_rows = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now)
    anchor_row = next(r for r in all_rows if r["anchor"] == "A")
    assert anchor_row["status"] == "learning"
    assert anchor_row["score"] <= -kp_evidence.STRONG_THRESHOLD  # score preserved untouched

    weak_rows = kp_evidence.get_user_mastery("u1", status="weak", kp_type="grammar", now=read_now)
    assert weak_rows == []

    orig_get = kp_evidence.get_user_mastery
    monkeypatch.setattr(kp_roadmap.kp_evidence, "get_user_mastery", lambda uid, **kw: orig_get(uid, now=read_now, **kw))
    assert kp_roadmap.build_roadmap("u1") == {"mode": "static", "nodes": []}
    kp_evidence.reset_kp_index_cache()


@pytest.mark.parametrize(
    ("name", "events", "read_day", "expected_status"),
    [
        ("b_day35", _err(6, 0) + _quiz(2, 1), 35, "learning"),
        ("b_day40", _err(6, 0) + _quiz(2, 1), 40, "learning"),
        ("c_5_right_then_4_err", _quiz(5, 0) + _err(4, 1), 1, "weak"),
        ("d_c_plus_1_wrong_quiz", _quiz(5, 0) + _err(4, 1) + _quiz(1, 2, signal=-1), 2, "weak"),
        ("e_3_err_1_right", _err(3, 0) + _quiz(1, 1), 1, "learning"),
        ("f_3_anchors_x4_2_right", _err(4, 0, "A") + _err(4, 0, "B") + _err(4, 0, "C") + _quiz(2, 1), 1, "weak"),
        ("g_6_err_1_quiz_1_microcheck", _err(6, 0) + _quiz(1, 1) + [(2, "A", 1, 3.0)], 2, "learning"),
        ("m_4_err_10_right_1_new_err", _err(4, 0) + _quiz(10, 1) + _err(1, 2), 2, "learning"),
        ("n_4_err_10_right_2_new_err", _err(4, 0) + _quiz(10, 1) + _err(2, 2), 2, "weak"),
    ],
)
def test_762_debt_ledger_cases_b_to_g_and_m_n(monkeypatch, name, events, read_day, expected_status):
    kp_evidence.reset_kp_index_cache()
    db, read_now = _build_762_db(events, read_day=read_day)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    rows = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now)
    anchor_rows = [r for r in rows if r["anchor"]]
    assert anchor_rows, name
    assert all(r["status"] == expected_status for r in anchor_rows), (name, anchor_rows)
    kp_evidence.reset_kp_index_cache()


def test_762_case_l_never_relapses_from_learning_to_weak(monkeypatch):
    # l) day 0: 4 errors on B; day 1: 4 wrong quiz; day 2: 3 errors on A; day 3: 3 right quiz.
    # Reading at days 3, 15, 20, 30 must never transition learning -> weak.
    kp_evidence.reset_kp_index_cache()
    events = _err(4, 0, "B") + _quiz(4, 1, signal=-1) + _err(3, 2, "A") + _quiz(3, 3, signal=1)
    statuses: list[str] = []
    for day in (3, 15, 20, 30):
        db, read_now = _build_762_db(events, read_day=day)
        monkeypatch.setattr(kp_evidence, "supabase_admin", db)
        rows = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now)
        anchor_statuses = {r["status"] for r in rows if r["anchor"]}
        day_status = "weak" if "weak" in anchor_statuses else "learning"
        statuses.append(day_status)
        kp_evidence.reset_kp_index_cache()
    for prev, cur in zip(statuses, statuses[1:]):
        assert not (prev == "learning" and cur == "weak"), statuses


def test_762_case_h_i_k_and_root_weak_preserved(monkeypatch, caplog):
    # h) extra kp_evidence read fails -> logs warning and keeps 'weak', never returns [].
    kp_evidence.reset_kp_index_cache()
    events = _err(4, 0) + _quiz(2, 1)
    db_fail, read_now = _build_762_db(events, read_day=1, fail_evidence=True)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db_fail)
    with caplog.at_level("WARNING"):
        rows_fail = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now)
    anchor_fail = next(r for r in rows_fail if r["anchor"] == "A")
    assert anchor_fail["status"] == "weak"
    assert db_fail.evidence_queries == 1
    assert any("grammar clearance check failed" in rec.message for rec in caplog.records)

    # i) no weak grammar anchor -> zero extra kp_evidence reads.
    kp_evidence.reset_kp_index_cache()
    db_clean, clean_now = _build_762_db(_quiz(2, 1), read_day=1)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db_clean)
    kp_evidence.get_user_mastery("u1", kp_type="grammar", now=clean_now)
    assert db_clean.evidence_queries == 0

    # k) vocab rows are never modified and never trigger extra kp_evidence reads.
    kp_evidence.reset_kp_index_cache()
    db_vocab, vocab_now = _build_762_db(_err(4, 0) + _quiz(2, 1), read_day=1, slug="word-a", kp_type="vocab")
    monkeypatch.setattr(kp_evidence, "supabase_admin", db_vocab)
    vocab_rows = kp_evidence.get_user_mastery("u1", kp_type="vocab", now=vocab_now)
    assert next(r for r in vocab_rows if r["anchor"] == "A")["status"] == "weak"
    assert db_vocab.evidence_queries == 0

    # Article-level (anchor == "") weak row stays weak even when anchor clears.
    kp_evidence.reset_kp_index_cache()
    db_root, root_now = _build_762_db(_err(4, 0) + _quiz(2, 1), read_day=1)
    for row in db_root.rows_by_table["user_kp_mastery"]:
        if row["kp_id"] == "kp-articles-root":
            row["score"] = -3.0
            row["status"] = "weak"
    monkeypatch.setattr(kp_evidence, "supabase_admin", db_root)
    root_rows = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=root_now)
    by_anchor = {r["anchor"]: r["status"] for r in root_rows}
    assert by_anchor["A"] == "learning"
    assert by_anchor[""] == "weak"
    kp_evidence.reset_kp_index_cache()


def test_762_paginates_evidence_and_chunks_in_filter(monkeypatch):
    kp_evidence.reset_kp_index_cache()
    # 105 grammar KP rows for the same slug -> in_() must be chunked (<= 100 per query).
    events = _err(4, 0, "A") + _quiz(2, 1)
    db, read_now = _build_762_db(events, read_day=1, max_page_rows=2)
    for i in range(103):
        db.rows_by_table["knowledge_points"].append({
            "id": f"kp-articles-extra-{i:03d}",
            "kp_type": "grammar",
            "ref_slug": "articles",
            "anchor": f"extra-{i:03d}",
        })
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    rows = kp_evidence.get_user_mastery("u1", kp_type="grammar", now=read_now, page_size=2)
    assert next(r for r in rows if r["anchor"] == "A")["status"] == "learning"
    assert set(db.in_sizes) == {100, 5}
    assert max(db.in_sizes) == 100
    assert len(db.in_sizes) > 2  # paged across kp_evidence rows with page_size=2
    kp_evidence.reset_kp_index_cache()
