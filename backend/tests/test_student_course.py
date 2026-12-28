"""LEARNERCORE-0063 T15 (amendment 1): GET /api/student/course.

The HTTP tests cover the G04 joins and scoped class reconciliation using
in-memory PostgREST data. Focused assembly tests isolate individual sources.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from services import student_course as sc
from services import student_today as st

NOW = datetime(2026, 11, 23, 3, 0, tzinfo=timezone.utc)


class _Res:
    def __init__(self, data):
        self.data = data


class _Q:
    def __init__(self, db, table):
        self.db, self.table, self.filters, self.n, self.rng, self.cols = db, table, [], None, None, ""

    def select(self, cols="*", **_k):
        self.cols = cols
        return self

    def eq(self, f, v):
        self.filters.append(lambda r: str(r.get(f)) == str(v))
        return self

    def in_(self, f, vs):
        vs = {str(v) for v in vs}
        self.filters.append(lambda r: str(r.get(f)) in vs)
        return self

    def is_(self, f, value):
        assert value == "null"
        self.filters.append(lambda r: r.get(f) is None)
        return self

    def order(self, f):
        self._order_field = f
        return self

    def range(self, start, end):
        self.rng = (start, end)
        return self

    def limit(self, n):
        self.n = n
        return self

    def execute(self):
        if self.table in self.db.table_errors:
            raise self.db.table_errors[self.table]
        if (self.table, self.cols) in self.db.broken:
            raise RuntimeError("column does not exist")
        self.db.reads.append(self.table)
        rows = [dict(r) for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        order_field = getattr(self, "_order_field", None)
        if order_field:
            rows.sort(key=lambda r: (r.get(order_field) is None, r.get(order_field)))
        if self.rng is not None:
            start, end = self.rng
            rows = rows[start : end + 1]
        return _Res(rows[: self.n] if self.n else rows)


class _DB:
    def __init__(self, tables, broken=(), table_errors=None):
        self.tables, self.broken, self.table_errors, self.reads = tables, set(broken), dict(table_errors or {}), []

    def table(self, name):
        return _Q(self, name)


def _item(code, *, kind="online", state="active", days=None, expires=None, slug=None,
          balance=None, can_renew=False, title=None, renew_order_code=None):
    return {"course_code": code, "product_slug": slug or code.lower(), "title": title or f"Khoá {code}",
            "short_title": None, "kind": kind, "source": "enrollment_order", "state": state,
            "starts_at": None, "expires_at": expires, "days_left": days, "review_mode": "ai_instant",
            "can_renew": can_renew, "renew_order_code": renew_order_code,
            "credits": {"balance": balance, "usable_from": None, "usable_until": None,
                        "carry_balance": 0, "carry_expires_at": None}}


def _run(monkeypatch, *, courses=None, catalog=None, klass=None, assigned=(0, False), progress=None):
    def _value(v):
        def fn(*_a):
            if isinstance(v, Exception):
                raise v
            return v
        return fn

    monkeypatch.setattr(sc, "_courses_for", _value(courses))
    monkeypatch.setattr(sc, "_catalog_for", _value(catalog))
    monkeypatch.setattr(sc, "_class_for", _value(klass))
    monkeypatch.setattr(sc, "_assigned_open_for", _value(assigned))
    monkeypatch.setattr(sc, "_lesson_progress_for", lambda _u, code: (progress or {}).get(code))
    return asyncio.run(sc.get_course_concurrent("u-1", account_name="A", now=NOW))


def test_no_class_no_course(monkeypatch):
    body = _run(monkeypatch)
    assert body == {"online": [], "other_products": [], "class": None, "repractice": [], "assigned_open": 0,
                    "has_online": False, "has_class": False, "selected": None, "degraded": []}


def test_class_only_uses_todays_count(monkeypatch):
    rows = [{"assignment": {"due_at": "2026-11-30T00:00:00Z", "skill": "reading"}, "item_id": "a"},
            {"assignment": {"due_at": None, "skill": "reading"}, "item_id": "b"},
            {"assignment": {"due_at": None, "skill": "reading"}, "item_id": "c", "submitted_at": "2026-11-20T00:00:00Z"},
            {"assignment": {"due_at": "2026-11-20T00:00:00Z", "skill": "reading"}, "item_id": "closed_overdue", "is_missing": True},
            {"assignment": {"due_at": "2026-11-01T00:00:00Z", "skill": "writing"}, "item_id": "old_overdue", "state": "pending", "is_missing": True}]
    def assigned(user_id, account_name, now, *, read_only):
        assert user_id == "u-1" and read_only is True
        return True, rows, False

    monkeypatch.setattr(st, "_visible_assignments_for", assigned)
    monkeypatch.setattr(sc, "_courses_for", lambda _u, _now: None)
    monkeypatch.setattr(sc, "_catalog_for", lambda: None)
    monkeypatch.setattr(sc, "_class_for", lambda *_a: {"name": "IELTS 6.5 tối", "teacher_name": None,
                                                         "course_title": None, "repractice": []})
    body = asyncio.run(sc.get_course_concurrent("u-1", now=NOW))
    assert body["has_online"] is False and body["has_class"] is True
    assert body["assigned_open"] == st.build_assigned(rows, NOW)["assigned_total_open"] == 2


def test_online_active_before_expired_and_credits_per_grant(monkeypatch):
    courses = {"items": [
        _item("OLD", state="expired", expires="2026-10-01T00:00:00Z", balance=0, can_renew=True),
        _item("B", days=40, balance=7),
        _item("NEWER", state="expired", expires="2026-11-01T00:00:00Z"),
        _item("A", days=12, balance=18),
        _item("GONE", state="revoked", days=3),
    ], "credits": {"total": 25, "by_kind": {"online": 25, "class": 0}}}
    body = _run(monkeypatch, courses=courses)
    assert [r["course_code"] for r in body["online"]] == ["A", "B", "NEWER", "OLD"]
    assert [r["credits_left"] for r in body["online"]] == [18, 7, None, 0]
    assert body["online"][3]["can_renew"] is True and body["online"][3]["days_left"] is None
    assert body["has_online"] is True and body["selected"] == "A"
    assert all(r["progress"] is None for r in body["online"])  # 0064 not there yet


def test_selected_is_the_active_course_studied_last(monkeypatch):
    courses = {"items": [_item("A", days=12), _item("B", days=40),
                         _item("X", state="expired", expires="2026-11-01T00:00:00Z")]}
    progress = {"A": {"done": 2, "total": 10, "last_at": "2026-11-20T00:00:00Z"},
                "B": {"done": 1, "total": 8, "last_at": "2026-11-22T00:00:00Z"},
                "X": {"done": 5, "total": 5, "last_at": "2026-11-23T00:00:00Z"}}
    body = _run(monkeypatch, courses=courses, progress=progress)
    assert body["selected"] == "B"  # newest among ACTIVE courses; X is expired
    assert body["online"][0]["progress"] == {"done": 2, "total": 10}
    assert body["online"][2]["progress"] == {"done": 5, "total": 5}  # kept on the expired row


def test_other_products_drop_owned_and_closed(monkeypatch):
    courses = {"items": [_item("A", days=12, slug="ielts-65")]}
    catalog = [{"slug": "ielts-65", "title": "IELTS 6.5", "status": "open"},
               {"slug": "ielts-70", "title": "IELTS 7.0", "status": "coming_soon",
                "expected_open_on": "2027-01-05"},
               {"slug": "old", "title": "Cũ", "status": "closed"}]
    body = _run(monkeypatch, courses=courses, catalog=catalog)
    assert body["other_products"] == [{"slug": "ielts-70", "title": "IELTS 7.0",
                                       "status": "coming_soon", "starts_at": "2027-01-05"}]


def test_class_repractice_comes_from_class_grants(monkeypatch):
    courses = {"items": [_item("RP", kind="repractice", days=30, title="Luyện lại 6.5"),
                         _item("CL", kind="class", state="expired")]}
    body = _run(monkeypatch, courses=courses,
                klass={"name": "Lớp A", "teacher_name": "Cô Lan", "course_title": "IELTS", "repractice": []})
    assert body["class"]["repractice"] == [{"course_code": "RP", "title": "Luyện lại 6.5"}]
    assert body["online"] == [] and body["has_online"] is False


@pytest.mark.parametrize("part", ["online", "other_products", "class", "assigned_open"])
def test_a_failing_part_is_degraded_alone(monkeypatch, part):
    kwargs = {"courses": {"items": [_item("A", days=3)]}, "catalog": [],
              "klass": {"name": "Lớp A", "teacher_name": None, "course_title": None, "repractice": []},
              "assigned": (4, False)}
    key = {"online": "courses", "other_products": "catalog", "class": "klass",
           "assigned_open": "assigned"}[part]
    kwargs[key] = RuntimeError("boom")
    body = _run(monkeypatch, **kwargs)
    assert body["degraded"] == [part]
    if part != "online":
        assert body["has_online"] is True
    if part != "class":
        assert body["has_class"] is True


def test_stale_ledger_marks_assigned_open_degraded(monkeypatch):
    body = _run(monkeypatch, assigned=(3, True))
    assert body["assigned_open"] == 3 and body["degraded"] == ["assigned_open"]


def test_empty_g04_sources_are_empty_not_degraded(monkeypatch):
    from routers import courses_public, me_access

    monkeypatch.setattr(me_access, "_my_courses_reads", lambda _uid: ([], {}, {}, {}, (None, None)))
    monkeypatch.setattr(courses_public, "supabase_admin", _DB({}))
    monkeypatch.setattr(sc, "_class_for", lambda *_a: None)
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))
    body = asyncio.run(sc.get_course_concurrent("u-1", now=NOW))
    assert body["online"] == [] and body["other_products"] == [] and body["degraded"] == []


# ── class read ────────────────────────────────────────────────────────────────


def _class_db(**kw):
    return _DB({
        "cohorts": [{"id": "c2", "name": "B lớp", "course_id": "k1", "instructor_id": "t1"},
                    {"id": "c1", "name": "A lớp", "course_id": None, "instructor_id": None},
                    {"id": "c9", "name": "Lớp người khác", "course_id": "k1", "instructor_id": "t1"}],
        "courses": [{"id": "k1", "name": "IELTS 6.5"}],
        "users": [{"id": "t1", "display_name": "Cô Lan"}],
    }, **kw)


def _patch_class(monkeypatch, db, *, student, cohort_ids):
    import database
    from routers import class_student
    from services import class_membership_service
    monkeypatch.setattr(database, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(class_student, "_student_for_user", lambda *_a: student)
    monkeypatch.setattr(class_membership_service, "active_cohort_ids_for_student",
                        lambda _sb, _student: cohort_ids)


def test_class_read_primary_first_with_teacher_and_course(monkeypatch):
    db = _class_db()
    _patch_class(monkeypatch, db, student={"id": "s1", "cohort_id": "c2"}, cohort_ids=["c1", "c2"])
    assert sc._class_for("u-1", "A") == {"name": "B lớp", "teacher_name": "Cô Lan",
                                         "course_title": "IELTS 6.5", "repractice": []}


def test_class_read_archived_or_none_is_no_class(monkeypatch):
    _patch_class(monkeypatch, _class_db(), student={"id": "s1", "cohort_id": "c2"}, cohort_ids=[])
    assert sc._class_for("u-1", "A") is None
    _patch_class(monkeypatch, _class_db(), student=None, cohort_ids=["c2"])
    assert sc._class_for("u-1", "A") is None


def test_teacher_column_missing_is_no_name_not_an_error(monkeypatch):
    db = _class_db(broken={("cohorts", "instructor_id")})
    _patch_class(monkeypatch, db, student={"id": "s1", "cohort_id": "c2"}, cohort_ids=["c2"])
    got = sc._class_for("u-1", "A")
    assert got["name"] == "B lớp" and got["teacher_name"] is None


def test_class_read_only_touches_the_callers_cohorts(monkeypatch):
    db = _class_db()
    _patch_class(monkeypatch, db, student={"id": "s1", "cohort_id": "c1"}, cohort_ids=["c1"])
    got = sc._class_for("u-1", "A")
    assert got["name"] == "A lớp" and got["teacher_name"] is None and got["course_title"] is None


# ── HTTP route ────────────────────────────────────────────────────────────────


async def _true():
    return True


def test_route_matches_response_model(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    from routers import student_home
    from services import activation_gate

    seen = {}

    async def _user(_authorization):
        return {"id": "u-7", "email": "a@x.test", "user_metadata": {}}

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(activation_gate, "aaccount_is_active", lambda *_a, **_k: _true())
    monkeypatch.setattr(sc, "_courses_for", lambda u, _now: seen.setdefault("user", u) and {
        "items": [_item("A", days=5, balance=3)]})
    monkeypatch.setattr(sc, "_catalog_for", lambda: [])
    monkeypatch.setattr(sc, "_class_for", lambda *_a: {"name": "Lớp A", "teacher_name": None,
                                                         "course_title": None, "repractice": []})
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (2, False))
    monkeypatch.setattr(sc, "_lesson_progress_for", lambda *_a: None)
    client = TestClient(main.app, raise_server_exceptions=False)
    res = client.get("/api/student/course", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert seen["user"] == "u-7"
    assert body["class"]["name"] == "Lớp A" and "class_" not in body
    assert body["online"][0]["credits_left"] == 3 and body["assigned_open"] == 2
    assert res.headers["cache-control"] == "private, no-store"


@pytest.fixture
def course_client(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routers import student_home

    async def authenticated(authorization):
        learner_id = "u-2" if authorization == "Bearer learner-b" else "u-1"
        return {"id": learner_id, "email": f"{learner_id}@example.com"}

    monkeypatch.setattr(student_home, "get_supabase_user", authenticated)
    app = FastAPI()
    app.include_router(student_home.router)
    return TestClient(app)


@pytest.mark.parametrize("has_class", [False, True])
def test_course_route_reads_owned_g04_entitlement_and_public_catalog(monkeypatch, course_client, has_class):
    from routers import courses_public, me_access
    from services import course_outline, entitlements

    expires = datetime.now(timezone.utc) + timedelta(days=30)
    db = _DB({
        "entitlements": [
            {"id": "grant-a", "user_id": "u-1", "product_id": "own", "course_id": "g1",
             "source": "enrollment_order", "expires_at": expires.isoformat(), "status": "active"},
            {"id": "grant-b", "user_id": "u-2", "product_id": "other", "course_id": "g2",
             "source": "enrollment_order", "expires_at": expires.isoformat(), "status": "active"},
        ],
        "courses": [{"id": "g1", "code": "G1"}, {"id": "g2", "code": "G2"}],
        "course_products": [
            {"id": "own", "slug": "grammar-one", "title": "Grammar", "kind": "online",
             "is_public": True, "status": "open"},
            {"id": "other", "slug": "reading-two", "title": "Reading", "kind": "online",
             "is_public": True, "status": "coming_soon", "expected_open_on": "2027-01-05"},
            {"id": "hidden", "slug": "private", "kind": "online", "is_public": False, "status": "open"},
            {"id": "archived", "slug": "archived", "kind": "online", "is_public": True, "status": "open",
             "archived_at": "2026-11-01T00:00:00Z"},
        ],
    })
    for module in (entitlements, me_access, courses_public, course_outline):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(entitlements, "fetch_legacy_code_rows", lambda _uid: [])
    monkeypatch.setattr(me_access, "fetch_credit_balance", lambda _uid: {
        "total": 30, "items": [{"entitlement_id": "grant-a", "product_kind": "online", "balance": 6}],
    })
    klass = {"name": "Lớp A", "teacher_name": None, "course_title": None, "repractice": []}
    monkeypatch.setattr(sc, "_class_for", lambda *_a: klass if has_class else None)
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))

    response = course_client.get("/api/student/course", headers={"Authorization": "Bearer learner-a"})

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["degraded"] == []
    assert body["has_online"] is True and body["has_class"] is has_class
    assert body["selected"] == "G1"
    assert [(row["course_code"], row["product_slug"], row["credits_left"]) for row in body["online"]] == [
        ("G1", "grammar-one", 6),
    ]
    assert body["other_products"] == [
        {"slug": "reading-two", "title": "Reading", "status": "coming_soon", "starts_at": "2027-01-05"},
    ]


def test_course_route_counts_hand_ins_without_writing_any_ledgers(monkeypatch, course_client):
    import database
    from routers import class_student
    from services import quiz_service
    from test_student_assigned import _two_student_ledger_db

    db, finished = _two_student_ledger_db()
    future_due = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    for row in db.tables["class_assignments"]:
        row["due_at"] = future_due
    next(row for row in db.tables["class_assignment_items"] if row["id"] == "course-s1")["passed_at"] = finished
    db.tables["reading_test_attempts"] = db.tables["reading_test_attempts"][:1]
    db.tables["course_writing_submissions"] = db.tables["course_writing_submissions"][:1]
    for module in (database, class_student, quiz_service):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(sc, "_courses_for", lambda *_a: {"items": []})
    monkeypatch.setattr(sc, "_catalog_for", lambda: [])
    monkeypatch.setattr(sc, "_class_for", lambda *_a: None)

    for learner, expected_open in (("learner-a", 0), ("learner-b", 2)):
        response = course_client.get("/api/student/course", headers={"Authorization": f"Bearer {learner}"})
        assert response.status_code == 200, response.text
        assert response.json()["degraded"] == []
        assert response.json()["assigned_open"] == expected_open

    assert db.writes == []
    assert all(row["submitted_at"] is None for row in db.tables["class_assignment_items"])


# ── online lesson progress join point (D-276 / G04-0064-JOIN-POINTS-1 B) ─────


class _MissingTableError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _lesson_row(lid: str, course_id: str, lesson_no: int, *, published: bool = True):
    return {
        "id": lid,
        "course_id": course_id,
        "stage_no": 1,
        "stage_title": "Chặng 1",
        "lesson_no": lesson_no,
        "lesson_code": f"B0{lesson_no}",
        "title": f"Bài {lesson_no}",
        "video_source": None,
        "video_seconds": None,
        "practice_bank_id": None,
        "is_preview": False,
        "is_published": published,
    }


def _run_with_lesson_db(monkeypatch, db, *, items):
    from services import course_outline

    monkeypatch.setattr(course_outline, "supabase_admin", db)
    monkeypatch.setattr(sc, "_courses_for", lambda _u, _now: {"items": items})
    monkeypatch.setattr(sc, "_catalog_for", lambda: [])
    monkeypatch.setattr(sc, "_class_for", lambda *_a: None)
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))
    return asyncio.run(sc.get_course_concurrent("u-1", account_name="A", now=NOW))


@pytest.mark.parametrize(
    ("completed_ids", "expected_done"),
    [
        ([], 0),
        (["l1", "l2"], 2),
        (["l1", "l2", "l3"], 3),
    ],
)
def test_lesson_progress_counts_0_2_3_of_3_published_lessons(monkeypatch, completed_ids, expected_done):
    progress_rows = [
        {
            "user_id": "u-1",
            "lesson_id": lid,
            "video_position_seconds": 0,
            "max_position_seconds": 0,
            "opened_at": "2026-11-20T08:00:00Z",
            "completed_at": "2026-11-20T09:00:00Z",
        }
        for lid in completed_ids
    ]
    db = _DB({
        "courses": [{"id": "cid-1", "code": "C1"}],
        "course_lessons": [
            _lesson_row("l1", "cid-1", 1),
            _lesson_row("l2", "cid-1", 2),
            _lesson_row("l3", "cid-1", 3),
        ],
        "course_lesson_progress": progress_rows,
    })
    body = _run_with_lesson_db(monkeypatch, db, items=[_item("C1", days=30)])
    assert body["degraded"] == []
    assert body["online"][0]["progress"] == {"done": expected_done, "total": 3}


def test_unpublished_completed_lesson_and_other_users_do_not_count_toward_done(monkeypatch):
    # 3 published lessons (l1, l2, l3) + 1 unpublished lesson (l4_unpub).
    # Learner completed l1 (published) and l4_unpub (previously completed, now unpublished).
    # Because done is 1 out of 3 (not 4 out of 3), min(done, total) cannot mask a leak!
    db = _DB({
        "courses": [{"id": "cid-1", "code": "C1"}],
        "course_lessons": [
            _lesson_row("l1", "cid-1", 1, published=True),
            _lesson_row("l2", "cid-1", 2, published=True),
            _lesson_row("l3", "cid-1", 3, published=True),
            _lesson_row("l4_unpub", "cid-1", 4, published=False),
        ],
        "course_lesson_progress": [
            {
                "user_id": "u-1",
                "lesson_id": "l1",
                "video_position_seconds": 0,
                "max_position_seconds": 0,
                "opened_at": "2026-11-20T08:00:00Z",
                "completed_at": "2026-11-20T09:00:00Z",
            },
            {
                "user_id": "u-1",
                "lesson_id": "l4_unpub",
                "video_position_seconds": 0,
                "max_position_seconds": 0,
                "opened_at": "2026-11-22T08:00:00Z",
                "completed_at": "2026-11-22T09:00:00Z",
            },
            {
                "user_id": "u-other",
                "lesson_id": "l2",
                "video_position_seconds": 0,
                "max_position_seconds": 0,
                "opened_at": "2026-11-21T08:00:00Z",
                "completed_at": "2026-11-21T09:00:00Z",
            },
        ],
    })
    body = _run_with_lesson_db(monkeypatch, db, items=[_item("C1", days=30)])
    assert body["online"][0]["progress"] == {"done": 1, "total": 3}


@pytest.mark.parametrize(
    "missing_exc",
    [
        _MissingTableError("42P01", 'relation "public.course_lessons" does not exist'),
        _MissingTableError("PGRST205", "Could not find the table 'public.course_lessons' in the schema cache"),
    ],
)
def test_missing_course_lessons_table_returns_none_progress_and_keeps_course(monkeypatch, missing_exc):
    db = _DB(
        {"courses": [{"id": "cid-1", "code": "C1"}]},
        table_errors={"course_lessons": missing_exc},
    )
    body = _run_with_lesson_db(monkeypatch, db, items=[_item("C1", days=30)])
    assert body["degraded"] == []
    assert len(body["online"]) == 1
    assert body["online"][0]["course_code"] == "C1"
    assert body["online"][0]["progress"] is None


@pytest.mark.parametrize("failing_table", ["courses", "course_lessons", "course_lesson_progress"])
def test_progress_read_error_hides_progress_without_hiding_course_or_degrading_online(monkeypatch, failing_table):
    db = _DB(
        {
            "courses": [{"id": "cid-1", "code": "C1"}],
            "course_lessons": [_lesson_row("l1", "cid-1", 1)],
            "course_lesson_progress": [],
        },
        table_errors={failing_table: RuntimeError(f"{failing_table} unavailable")},
    )
    body = _run_with_lesson_db(monkeypatch, db, items=[_item("C1", days=30)])
    assert body["degraded"] == []
    assert len(body["online"]) == 1
    assert body["online"][0]["course_code"] == "C1"
    assert body["online"][0]["progress"] is None


def test_two_active_courses_preselects_the_one_with_most_recent_progress(monkeypatch):
    # Course C1 has fewer days_left (10 vs 45), so C1 sorts first in body["online"],
    # but Course C2 has a newer max(opened_at, completed_at), so selected == "C2".
    db = _DB({
        "courses": [{"id": "cid-1", "code": "C1"}, {"id": "cid-2", "code": "C2"}],
        "course_lessons": [
            _lesson_row("c1-l1", "cid-1", 1),
            _lesson_row("c1-l2", "cid-1", 2),
            _lesson_row("c2-l1", "cid-2", 1),
            _lesson_row("c2-l2", "cid-2", 2),
        ],
        "course_lesson_progress": [
            {
                "user_id": "u-1",
                "lesson_id": "c1-l1",
                "video_position_seconds": 0,
                "max_position_seconds": 0,
                "opened_at": "2026-11-19T10:00:00Z",
                "completed_at": "2026-11-20T10:00:00Z",
            },
            {
                "user_id": "u-1",
                "lesson_id": "c2-l1",
                "video_position_seconds": 30,
                "max_position_seconds": 30,
                "opened_at": None,
                "completed_at": "2026-11-22T14:30:00Z",
            },
        ],
    })
    body = _run_with_lesson_db(
        monkeypatch,
        db,
        items=[_item("C1", days=10), _item("C2", days=45)],
    )
    assert [row["course_code"] for row in body["online"]] == ["C1", "C2"]
    assert body["online"][0]["progress"] == {"done": 1, "total": 2}
    assert body["online"][1]["progress"] == {"done": 1, "total": 2}
    assert body["selected"] == "C2"


def test_multi_entitlement_and_duplicate_course_codes_batch_lesson_progress_reads(monkeypatch):
    # 3 distinct courses (C1, C2, C3) + 1 renewal entitlement duplicating C1 = 4 online rows.
    # Progress decoration must run at most 3 total DB queries (1 courses, 1 course_lessons, 1 course_lesson_progress).
    base_db = _DB({
        "courses": [
            {"id": "cid-1", "code": "C1"},
            {"id": "cid-2", "code": "C2"},
            {"id": "cid-3", "code": "C3"},
        ],
        "course_lessons": [
            _lesson_row("c1-l1", "cid-1", 1),
            _lesson_row("c1-l2", "cid-1", 2),
            _lesson_row("c2-l1", "cid-2", 1),
            _lesson_row("c3-l1", "cid-3", 1),
        ],
        "course_lesson_progress": [
            {
                "user_id": "u-1",
                "lesson_id": "c1-l1",
                "video_position_seconds": 10,
                "max_position_seconds": 10,
                "opened_at": "2026-11-20T10:00:00Z",
                "completed_at": "2026-11-20T11:00:00Z",
            },
            {
                "user_id": "u-1",
                "lesson_id": "c3-l1",
                "video_position_seconds": 20,
                "max_position_seconds": 20,
                "opened_at": "2026-11-21T10:00:00Z",
                "completed_at": "2026-11-21T11:00:00Z",
            },
        ],
    })
    queried_tables: list[str] = []

    class _CountingDB:
        def table(self, name: str):
            queried_tables.append(name)
            return base_db.table(name)

    body = _run_with_lesson_db(
        monkeypatch,
        _CountingDB(),
        items=[
            _item("C1", days=10),
            _item("C1", state="expired", expires="2026-10-01T00:00:00Z"),
            _item("C2", days=20),
            _item("C3", days=30),
        ],
    )
    assert body["degraded"] == []
    assert queried_tables == ["courses", "course_lessons", "course_lesson_progress"]
    # COURSE-RENEWED-TWO-ROWS-1 (611): C1 merges to one active row (expired hidden).
    assert len([row for row in body["online"] if row["course_code"] == "C1"]) == 1
    by_pair = {(row["course_code"], row["state"]): row["progress"] for row in body["online"]}
    assert by_pair[("C1", "active")] == {"done": 1, "total": 2}
    assert ("C1", "expired") not in by_pair
    assert by_pair[("C2", "active")] == {"done": 0, "total": 1}
    assert by_pair[("C3", "active")] == {"done": 1, "total": 1}
    assert body["selected"] == "C3"


def test_route_carries_open_renewal_order_code(monkeypatch):
    """COURSE-RENEW-PENDING-ORDER-1: the order code survives the response model
    on online rows (active or expired); class grants never carry it."""
    from fastapi.testclient import TestClient
    import main
    from routers import student_home
    from services import activation_gate

    async def _user(_authorization):
        return {"id": "u-7", "email": "a@x.test", "user_metadata": {}}

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(activation_gate, "aaccount_is_active", lambda *_a, **_k: _true())
    monkeypatch.setattr(sc, "_courses_for", lambda _u, _now: {"items": [
        _item("EXP", state="expired", expires="2026-10-01T00:00:00Z", renew_order_code="AVER-ABC234"),
        _item("ACT", days=3, renew_order_code="AVER-XYZ789"),
        _item("NOO", days=20),
        _item("CLS", kind="class", renew_order_code="AVER-CLS999"),
    ]})
    monkeypatch.setattr(sc, "_catalog_for", lambda: [])
    monkeypatch.setattr(sc, "_class_for", lambda *_a: None)
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))
    monkeypatch.setattr(sc, "_lesson_progress_for", lambda *_a: None)
    client = TestClient(main.app, raise_server_exceptions=False)
    res = client.get("/api/student/course", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    rows = {row["course_code"]: row for row in res.json()["online"]}
    assert set(rows) == {"EXP", "ACT", "NOO"}
    assert rows["EXP"]["renew_order_code"] == "AVER-ABC234" and rows["EXP"]["can_renew"] is False
    assert rows["ACT"]["renew_order_code"] == "AVER-XYZ789" and rows["ACT"]["can_renew"] is False
    assert rows["NOO"]["renew_order_code"] is None
    assert "renew_order_code" not in str(res.json()["class"])



def test_course_route_hands_the_open_order_code_from_g04(monkeypatch, course_client):
    """End to end through /me/access reads: an open renewal order for an
    expired online course gives its code and turns can_renew off."""
    from routers import courses_public, me_access
    from services import course_outline, entitlements

    expired = datetime.now(timezone.utc) - timedelta(days=3)
    db = _DB({
        "entitlements": [
            {"id": "grant-a", "user_id": "u-1", "product_id": "own", "course_id": "g1",
             "source": "enrollment_order", "expires_at": expired.isoformat(), "status": "active"},
        ],
        "courses": [{"id": "g1", "code": "G1"}],
        "course_products": [
            {"id": "own", "slug": "grammar-one", "title": "Grammar", "kind": "online",
             "is_public": True, "status": "open"},
        ],
        "enrollment_orders": [
            {"user_id": "u-1", "product_id": "own", "order_code": "AVER-ABC234", "status": "awaiting_transfer"},
            {"user_id": "u-2", "product_id": "own", "order_code": "AVER-OTHER9", "status": "awaiting_transfer"},
        ],
    })
    for module in (entitlements, me_access, courses_public, course_outline):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(entitlements, "fetch_legacy_code_rows", lambda _uid: [])
    monkeypatch.setattr(me_access, "fetch_credit_balance", lambda _uid: {"total": 0, "items": []})
    monkeypatch.setattr(sc, "_class_for", lambda *_a: None)
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))

    response = course_client.get("/api/student/course", headers={"Authorization": "Bearer learner-a"})

    assert response.status_code == 200, response.text
    [row] = response.json()["online"]
    assert row["course_code"] == "G1" and row["state"] == "expired"
    assert row["renew_order_code"] == "AVER-ABC234"
    assert row["can_renew"] is False


def test_merged_row_keeps_every_product_slug_of_the_course(monkeypatch, course_client):
    items = [_item("RP1", slug="rp1-ngan", days=10), _item("RP1", slug="rp1-dai", days=40),
             _item("RP1", slug="rp1-dai", state="expired", expires="2026-01-01T00:00:00+00:00"),
             _item("RP1", slug="rp1-huy", state="revoked"),
             _item("OLD", slug="old", state="expired", expires="2026-01-01T00:00:00+00:00")]
    _run(monkeypatch, courses={"items": items})  # patches the parts of the page
    body = course_client.get("/api/student/course", headers={"Authorization": "Bearer learner-a"}).json()
    assert {row["course_code"]: row["product_slugs"] for row in body["online"]} == {
        "RP1": ["rp1-ngan", "rp1-dai"], "OLD": ["old"]}
