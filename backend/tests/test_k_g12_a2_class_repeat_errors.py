"""K-G12-A2: Lỗi cả lớp đang lặp lại — class repeat grammar errors + staff_scope."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
from types import SimpleNamespace

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import main  # noqa: E402
from routers import admin as admin_router  # noqa: E402
from routers import cohorts as cohorts_router  # noqa: E402
from services import class_repeat_errors  # noqa: E402
from services import grammar_weak_areas  # noqa: E402
from services import kp_evidence  # noqa: E402
from services import staff_scope  # noqa: E402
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
        for fn in self.filters:
            rows = [r for r in rows if fn(r)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self.range_slice is not None:
            start, end = self.range_slice
            rows = rows[start:end + 1]
        if self.limit_n is not None:
            rows = rows[:self.limit_n]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail: set[str] | None = None):
        self.tables = tables
        self.fail = set(fail or ())
        self.queried: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


_ARTICLES = {
    "present-perfect-vs-past": {
        "slug": "present-perfect-vs-past",
        "title": "Thì hiện tại hoàn thành",
        "category": "tenses & verbs",
    },
    "article-a-an-the": {
        "slug": "article-a-an-the",
        "title": "Mạo từ a, an, the",
        "category": "nouns & determiners",
    },
    "subject-verb-agreement": {
        "slug": "subject-verb-agreement",
        "title": "Hoà hợp chủ ngữ và động từ",
        "category": "clause & structure",
    },
    "passive-voice": {
        "slug": "passive-voice",
        "title": "Câu bị động",
        "category": "tenses & verbs",
    },
}


def _get_article(slug):
    return _ARTICLES.get(slug)


def test_build_class_repeat_errors_top3_alpha_sorted_and_clearance():
    tables = {
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "st-c", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m2", "student_id": "st-a", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m3", "student_id": "st-b", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m4", "student_id": "st-unact", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m5", "student_id": "st-arch", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m6", "student_id": "st-other", "cohort_id": "cohort-2", "is_active": True},
        ],
        "students": [
            {"id": "st-c", "student_code": "S03", "full_name": "Nguyễn Thị Cẩm", "user_id": "u-c", "archived_at": None},
            {"id": "st-a", "student_code": "S01", "full_name": "Trần Văn An", "user_id": "u-a", "archived_at": None},
            {"id": "st-b", "student_code": "S02", "full_name": "Lê Minh Bình", "user_id": "u-b", "archived_at": None},
            {"id": "st-unact", "student_code": "S04", "full_name": "Chưa Kích Hoạt", "user_id": None, "archived_at": None},
            {"id": "st-arch", "student_code": "S05", "full_name": "Đã Lưu Trữ", "user_id": "u-arch", "archived_at": "2026-12-01T00:00:00Z"},
            {"id": "st-other", "student_code": "S06", "full_name": "Lớp Khác", "user_id": "u-other", "archived_at": None},
        ],
        "sessions": [
            {"id": "sa-1", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=5))},
            {"id": "sa-2", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=4))},
            {"id": "sa-3", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=3))},
            {"id": "sa-4", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2))},
            {"id": "sb-1", "user_id": "u-b", "status": "completed", "completed_at": _iso(NOW - timedelta(days=3))},
            {"id": "sb-2", "user_id": "u-b", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2))},
            {"id": "sc-1", "user_id": "u-c", "status": "completed", "completed_at": _iso(NOW - timedelta(days=3))},
            {"id": "sc-2", "user_id": "u-c", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2))},
            {"id": "sc-3", "user_id": "u-c", "status": "completed", "completed_at": _iso(NOW - timedelta(days=1))},
        ],
        "grammar_recommendations": [
            # u-a: 3 recs across 2 distinct sessions (sa-1, sa-2) on present-perfect -> count 2 / of 4;
            #      2 recs on article-a-an-the cleared by microcheck later;
            #      2 recs on subject-verb-agreement; 2 recs on passive-voice (but ranked 4th classwide -> dropped).
            {"id": "r1", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "sa-1", "created_at": _iso(NOW - timedelta(days=5))},
            {"id": "r2", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "sa-1", "created_at": _iso(NOW - timedelta(days=5, minutes=-1))},
            {"id": "r3", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "sa-2", "created_at": _iso(NOW - timedelta(days=4))},
            {"id": "r4", "user_id": "u-a", "recommended_slug": "article-a-an-the", "session_id": "sa-3", "created_at": _iso(NOW - timedelta(days=6))},
            {"id": "r5", "user_id": "u-a", "recommended_slug": "article-a-an-the", "session_id": "sa-4", "created_at": _iso(NOW - timedelta(days=5))},
            {"id": "r6", "user_id": "u-a", "recommended_slug": "subject-verb-agreement", "session_id": "sa-3", "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "r7", "user_id": "u-a", "recommended_slug": "subject-verb-agreement", "session_id": "sa-4", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r8", "user_id": "u-a", "recommended_slug": "passive-voice", "session_id": "sa-1", "created_at": _iso(NOW - timedelta(days=5))},
            {"id": "r9", "user_id": "u-a", "recommended_slug": "passive-voice", "session_id": "sa-2", "created_at": _iso(NOW - timedelta(days=4))},
            # u-b: 2 recs on present-perfect (2/2), 2 recs on article-a-an-the (2/2)
            {"id": "r10", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb-1", "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "r11", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb-2", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r12", "user_id": "u-b", "recommended_slug": "article-a-an-the", "session_id": "sb-1", "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "r13", "user_id": "u-b", "recommended_slug": "article-a-an-the", "session_id": "sb-2", "created_at": _iso(NOW - timedelta(days=2))},
            # u-c: 3 recs on present-perfect (3/3), 2 recs on article-a-an-the (2/3), only 1 rec on subject-verb (not weak)
            {"id": "r14", "user_id": "u-c", "recommended_slug": "present-perfect-vs-past", "session_id": "sc-1", "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "r15", "user_id": "u-c", "recommended_slug": "present-perfect-vs-past", "session_id": "sc-2", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r16", "user_id": "u-c", "recommended_slug": "present-perfect-vs-past", "session_id": "sc-3", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r17", "user_id": "u-c", "recommended_slug": "article-a-an-the", "session_id": "sc-1", "created_at": _iso(NOW - timedelta(days=3))},
            {"id": "r18", "user_id": "u-c", "recommended_slug": "article-a-an-the", "session_id": "sc-2", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r19", "user_id": "u-c", "recommended_slug": "subject-verb-agreement", "session_id": "sc-1", "created_at": _iso(NOW - timedelta(days=3))},
            # Archived & other cohort must never leak into cohort-1
            {"id": "r20", "user_id": "u-arch", "recommended_slug": "passive-voice", "session_id": "sx-1", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r21", "user_id": "u-arch", "recommended_slug": "passive-voice", "session_id": "sx-2", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r22", "user_id": "u-other", "recommended_slug": "passive-voice", "session_id": "sy-1", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r23", "user_id": "u-other", "recommended_slug": "passive-voice", "session_id": "sy-2", "created_at": _iso(NOW - timedelta(days=1))},
        ],
        "kp_evidence": [
            {
                "id": "k1",
                "user_id": "u-a",
                "kp_id": "kp-art",
                "source": "microcheck",
                "signal": 1,
                "weight": 3.0,
                "created_at": _iso(NOW - timedelta(days=1)),
                "knowledge_points": {"kp_type": "grammar", "ref_slug": "article-a-an-the"},
            },
        ],
    }
    db = _FakeDB(tables)
    out = class_repeat_errors.build_class_repeat_errors(
        db, "cohort-1", now=NOW, get_article=_get_article,
    )
    assert out["cohort_id"] == "cohort-1"
    assert out["window_days"] == 30
    assert len(out["items"]) == 3
    # Ranked: present-perfect (3 students) -> article-a-an-the (2 students, 4 occ) -> subject-verb (1 student, vs passive-voice tie sorted alphabetically!)
    # Wait: u-a has passive-voice (2 occ) & subject-verb (2 occ) tied at 1 student & 2 occ; fold("Câu bị động") < fold("Hoà hợp...") so passive-voice is 3rd!
    assert [item["slug"] for item in out["items"]] == [
        "present-perfect-vs-past",
        "article-a-an-the",
        "passive-voice",
    ]

    pp = out["items"][0]
    assert pp["student_count"] == 3
    assert pp["grammar_href"] == "/grammar/tenses%20%26%20verbs/present-perfect-vs-past"
    # Alphabetical Vietnamese given-name order: An (Trần Văn An), Bình (Lê Minh Bình), Cẩm (Nguyễn Thị Cẩm)
    assert [s["name"] for s in pp["students"]] == ["Trần Văn An", "Lê Minh Bình", "Nguyễn Thị Cẩm"]
    assert pp["students"][0] == {
        "ref": "u-u-a",
        "student_id": "st-a",
        "name": "Trần Văn An",
        "count": 2,
        "of": 4,
    }
    assert pp["students"][1] == {
        "ref": "u-u-b",
        "student_id": "st-b",
        "name": "Lê Minh Bình",
        "count": 2,
        "of": 2,
    }
    assert pp["students"][2] == {
        "ref": "u-u-c",
        "student_id": "st-c",
        "name": "Nguyễn Thị Cẩm",
        "count": 3,
        "of": 3,
    }

    # Cleared u-a from article-a-an-the -> only Bình & Cẩm remain
    art = out["items"][1]
    assert art["student_count"] == 2
    assert [s["name"] for s in art["students"]] == ["Lê Minh Bình", "Nguyễn Thị Cẩm"]

    # Must match student_today._repeat_error_for AND grammar_weak_areas for u-a!
    from services import grammar_content
    orig_get = grammar_content.grammar_service.get_article_by_slug
    grammar_content.grammar_service.get_article_by_slug = _get_article
    try:
        today_ua = st._run_with_today_context(db, NOW, lambda: st._repeat_error_for("u-a"))
    finally:
        grammar_content.grammar_service.get_article_by_slug = orig_get
    assert today_ua is not None
    assert (today_ua["count"], today_ua["of"]) == (pp["students"][0]["count"], pp["students"][0]["of"]) == (2, 4)


def test_build_class_repeat_errors_empty_when_no_weak_areas():
    db = _FakeDB({
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "st-a", "cohort_id": "cohort-empty", "is_active": True},
        ],
        "students": [
            {"id": "st-a", "student_code": "S01", "full_name": "Trần Văn An", "user_id": "u-a", "archived_at": None},
        ],
        "grammar_recommendations": [
            # Only 1 occurrence -> below MIN_OCCURRENCES = 2
            {"id": "r1", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "sa-1", "created_at": _iso(NOW - timedelta(days=2))},
        ],
        "kp_evidence": [],
    })
    out = class_repeat_errors.build_class_repeat_errors(
        db, "cohort-empty", now=NOW, get_article=_get_article,
    )
    assert out == {"cohort_id": "cohort-empty", "window_days": 30, "items": []}


def test_cohort_repeat_errors_endpoint_staff_scope_404_other_teacher_and_admin_ok(monkeypatch):
    tables = {
        "cohorts": [
            {"id": "cohort-1", "name": "Lớp thầy A", "instructor_id": "teacher-1"},
            {"id": "cohort-2", "name": "Lớp thầy B (Bí mật)", "instructor_id": "teacher-2"},
        ],
        "users": [
            {"id": "teacher-1", "role": "instructor", "is_active": True},
            {"id": "admin-1", "role": "admin", "is_active": True},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "st-a", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m2", "student_id": "st-b", "cohort_id": "cohort-2", "is_active": True},
        ],
        "students": [
            {"id": "st-a", "student_code": "S01", "full_name": "An", "user_id": "u-a", "archived_at": None},
            {"id": "st-b", "student_code": "S02", "full_name": "Bình", "user_id": "u-b", "archived_at": None},
        ],
        "sessions": [
            {"id": "s1", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2))},
            {"id": "s2", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=1))},
        ],
        "grammar_recommendations": [
            {"id": "r1", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "s1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r2", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "s2", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r3", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r4", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb2", "created_at": _iso(NOW - timedelta(days=1))},
        ],
        "kp_evidence": [],
    }
    db = _FakeDB(tables)
    monkeypatch.setattr(cohorts_router, "supabase_admin", db)
    monkeypatch.setattr(staff_scope, "supabase_admin", db)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    from services import grammar_content
    monkeypatch.setattr(grammar_content.grammar_service, "get_article_by_slug", _get_article)

    active_caller = {"id": "teacher-1"}

    async def _fake_require_instructor(auth):
        if auth != "Bearer ok":
            from fastapi import HTTPException
            raise HTTPException(401, "Unauthorized")
        return dict(active_caller)

    async def _fake_role_row(user_id: str):
        return SimpleNamespace(data=[r for r in db.tables["users"] if r["id"] == user_id])

    monkeypatch.setattr(staff_scope, "require_instructor", _fake_require_instructor)
    monkeypatch.setattr(staff_scope, "_staff_role_row", _fake_role_row)

    client = TestClient(main.app)

    # Unauthenticated -> 401
    r_unauth = client.get("/admin/cohorts/cohort-1/repeat-errors")
    assert r_unauth.status_code == 401

    # Teacher-1 owns cohort-1 -> 200
    db.queried.clear()
    r_own = client.get("/admin/cohorts/cohort-1/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_own.status_code == 200
    body = r_own.json()
    assert body["cohort_id"] == "cohort-1"
    assert len(body["items"]) == 1
    assert body["items"][0]["slug"] == "present-perfect-vs-past"
    assert body["items"][0]["student_count"] == 1
    assert body["items"][0]["students"][0]["name"] == "An"

    # Teacher-1 requests cohort-2 (owned by teacher-2) -> 404, zero data leak, zero grammar/student reads!
    db.queried.clear()
    r_other = client.get("/admin/cohorts/cohort-2/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_other.status_code == 404
    assert "Lớp thầy B" not in r_other.text and "Bình" not in r_other.text
    assert "grammar_recommendations" not in db.queried
    assert "students" not in db.queried

    # Admin sees cohort-2 -> 200; nonexistent cohort -> 404
    active_caller["id"] = "admin-1"
    r_admin = client.get("/admin/cohorts/cohort-2/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_admin.status_code == 200
    assert r_admin.json()["items"][0]["students"][0]["name"] == "Bình"

    r_missing = client.get("/admin/cohorts/cohort-missing/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_missing.status_code == 404


def test_instructor_repeat_errors_scopes_to_assigned_classes_and_audits_impersonation(monkeypatch):
    t1 = "00000000-0000-0000-0000-000000000101"
    t2 = "00000000-0000-0000-0000-000000000102"
    a1 = "00000000-0000-0000-0000-000000000099"
    tables = {
        "cohorts": [
            {"id": "cohort-1", "name": "Lớp thầy A", "instructor_id": t1, "is_active": True, "archived_at": None},
            {"id": "cohort-2", "name": "Lớp thầy B (Bí mật)", "instructor_id": t2, "is_active": True, "archived_at": None},
            {"id": "cohort-arch", "name": "Lớp đã lưu trữ", "instructor_id": t1, "is_active": False, "archived_at": "2026-11-01T00:00:00Z"},
            {"id": "cohort-inactive", "name": "Lớp tạm tắt", "instructor_id": t1, "is_active": False, "archived_at": None},
        ],
        "users": [
            {"id": t1, "role": "instructor", "is_active": True},
            {"id": a1, "role": "admin", "is_active": True},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "st-a", "cohort_id": "cohort-1", "is_active": True},
            {"id": "m2", "student_id": "st-b", "cohort_id": "cohort-2", "is_active": True},
            {"id": "m3", "student_id": "st-c", "cohort_id": "cohort-arch", "is_active": True},
            {"id": "m5", "student_id": "st-inact", "cohort_id": "cohort-inactive", "is_active": True},
        ],
        "students": [
            {"id": "st-a", "student_code": "S01", "full_name": "An", "user_id": "u-a", "archived_at": None},
            {"id": "st-b", "student_code": "S02", "full_name": "Bình", "user_id": "u-b", "archived_at": None},
            {"id": "st-c", "student_code": "S03", "full_name": "Cẩm", "user_id": "u-c", "archived_at": None},
            {"id": "st-inact", "student_code": "S05", "full_name": "Quỳnh", "user_id": "u-inact", "archived_at": None},
        ],
        "sessions": [
            {"id": "s1", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=2))},
            {"id": "s2", "user_id": "u-a", "status": "completed", "completed_at": _iso(NOW - timedelta(days=1))},
        ],
        "grammar_recommendations": [
            {"id": "r1", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "s1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r2", "user_id": "u-a", "recommended_slug": "present-perfect-vs-past", "session_id": "s2", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r3", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r4", "user_id": "u-b", "recommended_slug": "present-perfect-vs-past", "session_id": "sb2", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r5", "user_id": "u-c", "recommended_slug": "present-perfect-vs-past", "session_id": "sc1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r6", "user_id": "u-c", "recommended_slug": "present-perfect-vs-past", "session_id": "sc2", "created_at": _iso(NOW - timedelta(days=1))},
            {"id": "r-inact-1", "user_id": "u-inact", "recommended_slug": "present-perfect-vs-past", "session_id": "si1", "created_at": _iso(NOW - timedelta(days=2))},
            {"id": "r-inact-2", "user_id": "u-inact", "recommended_slug": "present-perfect-vs-past", "session_id": "si2", "created_at": _iso(NOW - timedelta(days=1))},
        ],
        "kp_evidence": [],
    }
    db = _FakeDB(tables)
    monkeypatch.setattr(cohorts_router, "supabase_admin", db)
    monkeypatch.setattr(staff_scope, "supabase_admin", db)
    monkeypatch.setattr(kp_evidence, "supabase_admin", db)
    from services import grammar_content
    monkeypatch.setattr(grammar_content.grammar_service, "get_article_by_slug", _get_article)

    active_caller = {"id": t1}
    audits: list[tuple] = []

    async def _fake_require_instructor(auth):
        if auth != "Bearer ok":
            from fastapi import HTTPException
            raise HTTPException(401, "Unauthorized")
        return dict(active_caller)

    async def _fake_role_row(user_id: str):
        return SimpleNamespace(data=[r for r in db.tables["users"] if r["id"] == user_id])

    monkeypatch.setattr(staff_scope, "require_instructor", _fake_require_instructor)
    monkeypatch.setattr(staff_scope, "_staff_role_row", _fake_role_row)
    monkeypatch.setattr(cohorts_router, "_audit_impersonate", lambda a, t, p: audits.append((a, t, p)))

    client = TestClient(main.app)

    # Teacher-1 gets ONLY cohort-1 (never cohort-2, never archived cohort-arch)
    r_teacher = client.get("/instructor/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_teacher.status_code == 200
    body = r_teacher.json()
    assert [c["cohort_id"] for c in body["classes"]] == ["cohort-1"]
    assert body["classes"][0]["cohort_name"] == "Lớp thầy A"
    assert body["classes"][0]["items"][0]["students"][0]["name"] == "An"
    assert "Bình" not in str(body) and "Cẩm" not in str(body) and "Quỳnh" not in str(body)

    # Teacher-1 passing ?as_instructor=t2 cannot bypass their own scope
    r_bypass = client.get(f"/instructor/repeat-errors?as_instructor={t2}", headers={"Authorization": "Bearer ok"})
    assert r_bypass.status_code == 200
    assert [c["cohort_id"] for c in r_bypass.json()["classes"]] == ["cohort-1"]
    assert audits == []

    # Admin with ?as_instructor=t1 scopes cleanly to t1 and records governance audit
    active_caller["id"] = a1
    r_imp = client.get(f"/instructor/repeat-errors?as_instructor={t1}", headers={"Authorization": "Bearer ok"})
    assert r_imp.status_code == 200
    assert [c["cohort_id"] for c in r_imp.json()["classes"]] == ["cohort-1"]
    assert audits == [(a1, t1, "/instructor/repeat-errors")]

    # M-1: Admin calling WITHOUT ?as_instructor= scopes ONLY to admin's own assigned
    # classes (here 0 classes -> {"classes": []}, zero grammar/student queries, zero leak).
    audits.clear()
    db.queried.clear()
    r_admin_self = client.get("/instructor/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_admin_self.status_code == 200
    assert r_admin_self.json() == {"classes": []}
    assert "grammar_recommendations" not in db.queried
    assert "students" not in db.queried
    assert audits == []

    # When an admin IS assigned a class (cohort-adm), only their own class is returned.
    tables["cohorts"].append(
        {"id": "cohort-adm", "name": "Lớp Admin", "instructor_id": a1, "is_active": True, "archived_at": None}
    )
    tables["student_cohort_memberships"].append(
        {"id": "m4", "student_id": "st-adm", "cohort_id": "cohort-adm", "is_active": True}
    )
    tables["students"].append(
        {"id": "st-adm", "student_code": "S04", "full_name": "Dũng", "user_id": "u-adm", "archived_at": None}
    )
    tables["grammar_recommendations"].extend([
        {"id": "r7", "user_id": "u-adm", "recommended_slug": "present-perfect-vs-past", "session_id": "sd1", "created_at": _iso(NOW - timedelta(days=2))},
        {"id": "r8", "user_id": "u-adm", "recommended_slug": "present-perfect-vs-past", "session_id": "sd2", "created_at": _iso(NOW - timedelta(days=1))},
    ])
    r_admin_own = client.get("/instructor/repeat-errors", headers={"Authorization": "Bearer ok"})
    assert r_admin_own.status_code == 200
    own_body = r_admin_own.json()
    assert [c["cohort_id"] for c in own_body["classes"]] == ["cohort-adm"]
    assert "Lớp thầy A" not in str(own_body) and "Lớp thầy B" not in str(own_body)
    assert audits == []
