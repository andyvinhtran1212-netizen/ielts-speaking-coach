"""K-G12-A1: /home repeat_error uses the shared grammar_weak_areas contract."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
from types import SimpleNamespace

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import main  # noqa: E402
from routers import grammar as grammar_router  # noqa: E402
from routers import student_home  # noqa: E402
from services import admin_learner_attempts  # noqa: E402
from services import grammar_weak_areas  # noqa: E402
from services import kp_evidence  # noqa: E402
from services import student_today as st  # noqa: E402


# The API tests read the real clock, so the 30-day window needs fresh rows.
NOW = datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.filters: list = []
        self.orders: list[tuple[str, bool]] = []
        self.limit_n: int | None = None
        self.range_slice: tuple[int, int] | None = None

    def select(self, *_a, **_kw):
        return self

    def eq(self, col: str, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def neq(self, col: str, val):
        self.filters.append(lambda r: r.get(col) != val)
        return self

    def is_(self, col: str, val):
        self.filters.append(
            lambda r: (r.get(col) is None) if val in (None, "null") else (r.get(col) == val)
        )
        return self

    def in_(self, col: str, vals):
        allowed = set(vals or ())
        self.filters.append(lambda r: r.get(col) in allowed)
        return self

    def gte(self, col: str, val):
        self.filters.append(lambda r: str(r.get(col) or "") >= str(val))
        return self

    def gt(self, col: str, val):
        self.filters.append(lambda r: str(r.get(col) or "") > str(val))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def or_(self, *_a, **_kw):
        return self

    def order(self, col: str, desc: bool = False):
        self.orders.append((col, desc))
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def range(self, start: int, end: int):
        self.range_slice = (start, end)
        return self

    def execute(self):
        self.db.queried.append(self.table)
        if self.table in self.db.fail:
            raise RuntimeError(f"boom:{self.table}")
        rows = [dict(r) for r in self.db.tables.get(self.table, [])]
        for pred in self.filters:
            rows = [r for r in rows if pred(r)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: r.get(col) or "", reverse=desc)
        if self.range_slice is not None:
            start, end = self.range_slice
            rows = rows[start : end + 1]
        elif self.limit_n is not None:
            rows = rows[: self.limit_n]
        return SimpleNamespace(data=rows, count=len(rows))


class _NotProxy:
    def __init__(self, q: _Query):
        self.q = q

    def is_(self, col: str, val):
        self.q.filters.append(
            lambda r: (r.get(col) is not None) if val in (None, "null") else (r.get(col) != val)
        )
        return self.q


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None, fail: set[str] | None = None):
        self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}
        self.fail = set(fail or ())
        self.queried: list[str] = []

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _seed_articles(monkeypatch) -> None:
    from services import grammar_content

    kp_evidence.reset_kp_index_cache()
    articles = {
        "present-perfect-vs-past": {
            "slug": "present-perfect-vs-past",
            "category": "tenses & verbs",
            "title": "Hiện tại hoàn thành vs Quá khứ đơn",
        },
        "article-a-an-the": {
            "slug": "article-a-an-the",
            "category": "determiners",
            "title": "Mạo từ a, an, the",
        },
    }
    seen_ids: set[int] = set()
    for svc in (grammar_content.grammar_service, grammar_router.grammar_service):
        if id(svc) in seen_ids:
            continue
        seen_ids.add(id(svc))
        monkeypatch.setattr(svc, "articles_by_slug", articles)
        monkeypatch.setattr(svc, "get_article_by_slug", articles.get)
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, []))


def _base_tables(recs: list[dict], evidence: list[dict] | None = None, sessions: list[dict] | None = None) -> dict[str, list[dict]]:
    return {
        "users": [{"id": "u-1", "learner_v2_enabled": True, "user_goal": None, "today_seen_at": None, "today_seen_key": None}],
        "students": [],
        "sessions": sessions if sessions is not None else [
            {"id": "s-1", "user_id": "u-1", "status": "completed", "completed_at": _iso(NOW - timedelta(days=5)), "created_at": _iso(NOW - timedelta(days=5))},
            {"id": "s-2", "user_id": "u-1", "status": "completed", "completed_at": _iso(NOW - timedelta(days=4)), "created_at": _iso(NOW - timedelta(days=4))},
            {"id": "s-3", "user_id": "u-1", "status": "completed", "completed_at": _iso(NOW - timedelta(days=3)), "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "s-4", "user_id": "u-1", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2)), "created_at": _iso(NOW - timedelta(days=2))},
        ],
        "grammar_recommendations": recs,
        "knowledge_points": [
            {"id": "kp-pp", "kp_type": "grammar", "ref_slug": "present-perfect-vs-past", "anchor": ""},
            {"id": "kp-art", "kp_type": "grammar", "ref_slug": "article-a-an-the", "anchor": ""},
        ],
        "kp_evidence": evidence or [],
        "essays": [],
        "user_credits": [{"user_id": "u-1", "speaking_credits": 5, "writing_credits": 5, "expires_at": None}],
        "orders": [],
        "user_lesson_progress": [],
        "mock_sittings": [],
        "surveys": [],
    }


def test_repeat_error_matches_grammar_weak_areas_and_admin_profile(monkeypatch):
    _seed_articles(monkeypatch)
    recs = [
        {"id": "r1", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5)), "error_summary": "Past simple instead of present perfect"},
        {"id": "r2", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5, minutes=-1)), "error_summary": "Since + V2"},
        {"id": "r3", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-2",
         "created_at": _iso(NOW - timedelta(days=4)), "error_summary": "Already + past simple"},
        {"id": "r4", "user_id": "u-1", "recommended_slug": "article-a-an-the", "session_id": "s-3",
         "created_at": _iso(NOW - timedelta(days=3)), "error_summary": "Missing the"},
        {"id": "r5", "user_id": "u-1", "recommended_slug": "article-a-an-the", "session_id": "s-4",
         "created_at": _iso(NOW - timedelta(days=2)), "error_summary": "A before plural"},
    ]
    db = _FakeDB(_base_tables(recs))
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))

    today = asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh Anh", now=NOW))
    repeat = today["repeat_error"]
    # 3 occurrences across 2 distinct sessions (s-1, s-2) out of 4 completed 30d sessions -> 2/4, never 3/4.
    assert repeat == {
        "label": "Hiện tại hoàn thành vs Quá khứ đơn",
        "count": 2,
        "of": 4,
        "review_href": "/grammar/tenses%20%26%20verbs/present-perfect-vs-past",
        "total_errors": 2,
    }
    assert today["degraded"] == []

    # Same contract as /grammar/dashboard-data and admin learner profile weak_grammar_groups.
    weak_areas, _ = grammar_weak_areas.load_weak_areas_for_user(
        db,
        "u-1",
        now=NOW,
        eligible_slugs=list(grammar_router.grammar_service.articles_by_slug),
        get_article=grammar_router.grammar_service.get_article_by_slug,
        practice_db=db,
    )
    monkeypatch.setattr(admin_learner_attempts, "supabase_admin", db)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    admin_groups = admin_learner_attempts._weak_grammar(
        admin_learner_attempts.Person(user={"id": "u-1"}, student=None),
        NOW,
    )
    assert len(weak_areas) == len(admin_groups) == repeat["total_errors"] == 2
    assert weak_areas[0]["tag"] == admin_groups[0]["tag"] == "present-perfect-vs-past"
    assert weak_areas[0]["occurrence_count"] == admin_groups[0]["occurrence_count"] == 3


def test_repeat_error_counts_distinct_sessions_when_multiple_errors_occur_in_one_session(monkeypatch):
    _seed_articles(monkeypatch)
    # 3 errors all in a single session (s-1) across 4 completed sessions -> count=1, of=4.
    recs = [
        {"id": "r1", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5)), "error_summary": "err 1"},
        {"id": "r2", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5, minutes=-1)), "error_summary": "err 2"},
        {"id": "r3", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5, minutes=-2)), "error_summary": "err 3"},
    ]
    db = _FakeDB(_base_tables(recs))
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    today = asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh Anh", now=NOW))
    assert today["repeat_error"] == {
        "label": "Hiện tại hoàn thành vs Quá khứ đơn",
        "count": 1,
        "of": 4,
        "review_href": "/grammar/tenses%20%26%20verbs/present-perfect-vs-past",
        "total_errors": 1,
    }


def test_repeat_error_reflects_kp_evidence_decay_and_hides_when_cleared(monkeypatch):
    _seed_articles(monkeypatch)
    recs = [
        {"id": "r1", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5)), "error_summary": "err 1"},
        {"id": "r2", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=5, minutes=-1)), "error_summary": "err 2"},
        {"id": "r3", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-2",
         "created_at": _iso(NOW - timedelta(days=4)), "error_summary": "err 3"},
        {"id": "r4", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-3",
         "created_at": _iso(NOW - timedelta(days=3)), "error_summary": "err 4"},
    ]
    # 1 correct quiz (weight 2.0 -> clears oldest 2 errors in s-1): remaining 2 errors in s-2, s-3 -> count=2, of=4.
    one_clear = [
        {"user_id": "u-1", "kp_id": "kp-pp", "source": "quiz", "signal": 1, "weight": 2.0,
         "created_at": _iso(NOW - timedelta(days=1))},
    ]
    db = _FakeDB(_base_tables(recs, evidence=one_clear))
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    today = asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh Anh", now=NOW))
    assert today["repeat_error"]["count"] == 2
    assert today["repeat_error"]["of"] == 4
    assert today["repeat_error"]["total_errors"] == 1
    assert today["degraded"] == []

    # Microcheck (weight 3.0) clears remaining errors (< 2) -> repeat_error hidden.
    two_clears = one_clear + [
        {"user_id": "u-1", "kp_id": "kp-pp", "source": "microcheck", "signal": 1, "weight": 3.0,
         "created_at": _iso(NOW - timedelta(hours=12))},
    ]
    db_cleared = _FakeDB(_base_tables(recs, evidence=two_clears))
    today_cleared = asyncio.run(st.get_today_concurrent(lambda: db_cleared, "u-1", name="Minh Anh", now=NOW))
    assert today_cleared["repeat_error"] is None
    assert today_cleared["degraded"] == []


def test_repeat_error_empty_and_inactive_guard(monkeypatch):
    _seed_articles(monkeypatch)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    db_empty = _FakeDB(_base_tables(recs=[]))
    today_empty = asyncio.run(st.get_today_concurrent(lambda: db_empty, "u-1", name="Minh Anh", now=NOW))
    assert today_empty["repeat_error"] is None
    assert today_empty["degraded"] == []

    # Inactive learner (no course, no credits, no activity) must NOT query grammar tables (FR-094).
    db_inactive = _FakeDB({
        "users": [{"id": "u-1", "learner_v2_enabled": True, "user_goal": None, "today_seen_at": None, "today_seen_key": None}],
        "students": [],
        "sessions": [],
        "essays": [],
        "user_credits": [],
        "orders": [],
        "user_lesson_progress": [],
        "mock_sittings": [],
        "surveys": [],
        "grammar_recommendations": [
            {"id": "r1", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past",
             "session_id": "s-1", "created_at": _iso(NOW - timedelta(days=2)), "error_summary": "x"},
            {"id": "r2", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past",
             "session_id": "s-2", "created_at": _iso(NOW - timedelta(days=1)), "error_summary": "y"},
        ],
    })
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    today_inactive = asyncio.run(st.get_today_concurrent(lambda: db_inactive, "u-1", name="Minh Anh", active=False, now=NOW))
    assert today_inactive["repeat_error"] is None
    assert "grammar_recommendations" not in db_inactive.queried
    assert "kp_evidence" not in db_inactive.queried


def test_repeat_error_degraded_on_grammar_read_error(monkeypatch):
    _seed_articles(monkeypatch)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    db = _FakeDB(_base_tables(recs=[]), fail={"grammar_recommendations"})
    today = asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh Anh", now=NOW))
    assert today["repeat_error"] is None
    assert today["degraded"] == []


def test_get_student_today_route_exposes_repeat_error(monkeypatch):
    _seed_articles(monkeypatch)
    recs = [
        {"id": "r1", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-1",
         "created_at": _iso(NOW - timedelta(days=2)), "error_summary": "err 1"},
        {"id": "r2", "user_id": "u-1", "recommended_slug": "present-perfect-vs-past", "session_id": "s-2",
         "created_at": _iso(NOW - timedelta(days=1)), "error_summary": "err 2"},
    ]
    db = _FakeDB(_base_tables(recs))

    async def _user(_auth=None):
        return {"id": "u-1", "email": "minh@example.com", "user_metadata": {"full_name": "Minh Anh"}}

    async def _active(_uid):
        return student_home.activation_gate.OPEN_ACTIVE

    async def _session(*_a, **_kw):
        return None

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(student_home.activation_gate, "aopen_learner_status", _active)
    monkeypatch.setattr(student_home.session_gate, "ensure_current", _session)
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda _uid: True)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))

    client = TestClient(main.app)
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    repeat = res.json()["repeat_error"]
    assert repeat["label"] == "Hiện tại hoàn thành vs Quá khứ đơn"
    assert repeat["count"] == 2
    assert repeat["of"] >= 2
    assert repeat["review_href"] == "/grammar/tenses%20%26%20verbs/present-perfect-vs-past"
    assert repeat["total_errors"] == 1
