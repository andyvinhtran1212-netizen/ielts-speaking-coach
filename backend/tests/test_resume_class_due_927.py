"""Mục 927 · D-1200 (RESUME-CLASS-DUE-NOTE-1) — class due state on Resume cards."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from main import app
from models.student_skill_hub import SkillHubResumeItem
from models.student_today import TodayResumeItem
from routers import student_home
from services import activation_gate
from services import class_archive_service as cas
from services import student_skill_hub as hub
from services import student_today as st

NOW = datetime(2026, 12, 25, 9, 0, tzinfo=timezone.utc)
USER_ID = "u-927"
STUDENT_ID = "stu-927"
FUTURE_DUE = (NOW + timedelta(hours=5)).isoformat()
PAST_DUE = (NOW - timedelta(hours=2)).isoformat()
PAST_PUB = (NOW - timedelta(hours=6)).isoformat()
FUTURE_PUB = (NOW + timedelta(hours=6)).isoformat()
EXPIRES = (NOW + timedelta(hours=12)).isoformat()
ARCHIVED_AT = (NOW - timedelta(hours=3)).isoformat()


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple] = []
        self._order_col: str | None = None
        self._order_desc = False
        self._limit: int | None = None
        self._cols: list[str] = []

    def select(self, cols: str = "*", **_k):
        self._cols = [c.strip() for c in cols.split(",")]
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self._filters.append(("neq", col, val))
        return self

    def gt(self, col: str, val):
        self._filters.append(("gt", col, val))
        return self

    def gte(self, col: str, val):
        self._filters.append(("gte", col, val))
        return self

    def lt(self, col: str, val):
        self._filters.append(("lt", col, val))
        return self

    def is_(self, col: str, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, {str(v) for v in vals}))
        return self

    def or_(self, *_a, **_k):
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def execute(self):
        self._db.reads.append(self._table)
        if self._table in self._db.fail:
            raise RuntimeError(f"boom:{self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val or str(r.get(col)) == str(val)]
            elif kind == "neq":
                rows = [r for r in rows if r.get(col) != val and str(r.get(col)) != str(val)]
            elif kind == "gt":
                if isinstance(val, (int, float)):
                    rows = [r for r in rows if (r.get(col) or 0) > val]
                else:
                    rows = [r for r in rows if str(r.get(col) or "") > str(val)]
            elif kind == "gte":
                rows = [r for r in rows if str(r.get(col) or "") >= str(val)]
            elif kind == "lt":
                rows = [r for r in rows if str(r.get(col) or "") < str(val)]
            elif kind == "is" and str(val).lower() == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif kind == "in":
                rows = [r for r in rows if str(r.get(col) or "") in val]
        if self._order_col:
            rows.sort(key=lambda r: str(r.get(self._order_col) or ""), reverse=self._order_desc)
        if self._limit is not None:
            rows = rows[: self._limit]
        if "*" not in self._cols:
            rows = [{k: v for k, v in r.items() if k in self._cols} for r in rows]
        return SimpleNamespace(data=rows, count=len(rows))


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail: set[str] | None = None):
        self.tables = tables
        self.fail = set(fail or ())
        self.reads: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


def _attempt(aid: str, minutes_ago: int, *, item_id: str | None = None, test_id: str = "lt-1", **extra) -> dict:
    return {
        "id": aid,
        "user_id": USER_ID,
        "status": "in_progress",
        "started_at": (NOW - timedelta(minutes=minutes_ago)).isoformat(),
        "resume_expires_at": EXPIRES,
        "class_assignment_item_id": item_id,
        "test_id": test_id,
        "sitting_id": None,
        **extra,
    }


def _base_tables() -> dict[str, list[dict]]:
    return {
        "cohorts": [
            {"id": "c-in", "is_active": True, "archived_at": None},
            {"id": "c-left", "is_active": True, "archived_at": None},
            {"id": "c-arch", "is_active": False, "archived_at": ARCHIVED_AT},
        ],
        "student_cohort_memberships": [
            {"id": "m-in", "student_id": STUDENT_ID, "cohort_id": "c-in", "is_active": True},
            {"id": "m-left", "student_id": STUDENT_ID, "cohort_id": "c-left", "is_active": False},
        ],
        "students": [{"id": STUDENT_ID, "user_id": USER_ID, "cohort_id": "c-left"}],
        "class_assignments": [
            {"id": "ca-open", "cohort_id": "c-in", "status": "published", "publish_at": PAST_PUB, "due_at": FUTURE_DUE},
            {"id": "ca-overdue", "cohort_id": "c-in", "status": "published", "publish_at": PAST_PUB, "due_at": PAST_DUE},
            {"id": "ca-nodue", "cohort_id": "c-in", "status": "published", "publish_at": PAST_PUB, "due_at": None},
            {"id": "ca-bad-due", "cohort_id": "c-in", "status": "published", "publish_at": PAST_PUB, "due_at": "not-a-date"},
            {"id": "ca-closed", "cohort_id": "c-in", "status": "closed", "publish_at": PAST_PUB, "due_at": PAST_DUE},
            {"id": "ca-sched", "cohort_id": "c-in", "status": "published", "publish_at": FUTURE_PUB, "due_at": FUTURE_DUE},
            {"id": "ca-left", "cohort_id": "c-left", "status": "published", "publish_at": PAST_PUB, "due_at": PAST_DUE},
            {"id": "ca-arch", "cohort_id": "c-arch", "status": "published", "publish_at": PAST_PUB, "due_at": PAST_DUE},
        ],
        "class_assignment_items": [
            {"id": "it-open", "assignment_id": "ca-open", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-overdue", "assignment_id": "ca-overdue", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-retake", "assignment_id": "ca-overdue", "student_id": STUDENT_ID, "submitted_at": PAST_DUE},
            {"id": "it-redo", "assignment_id": "ca-open", "student_id": STUDENT_ID, "submitted_at": PAST_PUB},
            {"id": "it-nodue", "assignment_id": "ca-nodue", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-bad-due", "assignment_id": "ca-bad-due", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-closed", "assignment_id": "ca-closed", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-sched", "assignment_id": "ca-sched", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-left", "assignment_id": "ca-left", "student_id": STUDENT_ID, "submitted_at": None},
            {"id": "it-arch", "assignment_id": "ca-arch", "student_id": STUDENT_ID, "submitted_at": None},
        ],
        "reading_tests": [
            {"id": "rt-1", "test_id": "R1", "title": "Reading 1", "status": "published", "time_limit_minutes": 60},
        ],
        "listening_tests": [
            {"id": "lt-1", "title": "Listening 1", "status": "published", "programme_id": None},
        ],
        "sessions": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "dictation_attempts": [],
        "writing_drafts": [],
        "writing_assignments": [],
        "writing_prompts": [],
        "users": [{"id": USER_ID, "full_name": "Learner 927"}],
    }


def test_resume_class_item_state_all_cases_and_read_counts():
    db_empty = _DB(_base_tables())
    assert cas.resume_class_item_state(db_empty, [], now=NOW) == (set(), {}, set())
    assert db_empty.reads == []

    db = _DB(_base_tables())
    archived, due, refused = cas.resume_class_item_state(
        db,
        [
            "it-open", "it-overdue", "it-retake", "it-nodue",
            "it-bad-due", "it-closed", "it-sched", "it-left", "it-arch", "it-missing",
        ],
        now=NOW,
    )
    assert archived == {"it-arch"}
    # Whether the class still takes work does not depend on an earlier hand-in.
    assert refused == {"it-overdue", "it-retake", "it-bad-due", "it-closed", "it-sched", "it-left"}
    assert due == {
        "it-open": {"class_due_at": FUTURE_DUE, "class_closed": False},
        "it-overdue": {"class_due_at": PAST_DUE, "class_closed": True},
        "it-bad-due": {"class_due_at": "not-a-date", "class_closed": True},
    }
    assert db.reads == [
        "class_assignment_items",
        "class_assignments",
        "cohorts",
        "student_cohort_memberships",
    ]


def test_build_resume_and_skill_hub_due_fields_and_dictation_drop():
    tables = _base_tables()
    tables["listening_test_attempts"] = [
        _attempt("l-open", 1, item_id="it-open", scoring_policy="diagnostic"),
        _attempt("l-overdue", 2, item_id="it-overdue", scoring_policy="diagnostic"),
        _attempt("l-self", 3, item_id=None, scoring_policy="diagnostic"),
        _attempt("l-retake", 4, item_id="it-retake", scoring_policy="diagnostic"),
        _attempt("l-nodue", 5, item_id="it-nodue", scoring_policy="diagnostic"),
        _attempt("l-closed", 6, item_id="it-closed", scoring_policy="diagnostic"),
        _attempt("l-left", 7, item_id="it-left", scoring_policy="diagnostic"),
        _attempt("l-arch", 8, item_id="it-arch", scoring_policy="diagnostic"),
    ]
    tables["dictation_attempts"] = [
        _attempt("d-overdue", 9, item_id="it-overdue", section_num=1),
        _attempt("d-open", 10, item_id="it-open", section_num=2),
        _attempt("d-retake", 11, item_id="it-retake", section_num=3),
    ]
    tables["writing_drafts"] = [
        {"id": "wd-1", "assignment_id": "wa-1", "student_id": STUDENT_ID, "updated_at": NOW.isoformat()},
    ]
    tables["writing_assignments"] = [
        {"id": "wa-1", "prompt_id": "wp-1", "student_id": STUDENT_ID, "status": "assigned"},
    ]
    tables["writing_prompts"] = [
        {"id": "wp-1", "title": "Essay 927", "task_type": "task2"},
    ]

    # Today build_resume
    db_today = _DB(tables)
    items = st.build_resume(db_today, USER_ID, NOW)
    open_item = next(i for i in items if "class_item=it-open" in i["href"])
    overdue_item = next(i for i in items if "class_item=it-overdue" in i["href"])
    self_item = next(i for i in items if "class_item=" not in i["href"] and i["kind"] == "listening")
    assert open_item["class_due_at"] == FUTURE_DUE
    assert open_item["class_closed"] is False
    assert overdue_item["class_due_at"] == PAST_DUE
    assert overdue_item["class_closed"] is True
    assert "class_due_at" not in self_item
    assert "class_closed" not in self_item
    assert not any("class_item=it-arch" in i["href"] for i in items)
    assert not any(i["kind"] == "dictation" and "class_item=it-overdue" in i["href"] for i in items)
    for item in items:
        model = TodayResumeItem(**item)
        assert model.kind == item["kind"]

    # Check the remaining omitted cases directly (retake, nodue, closed, left)
    tables_omitted = _base_tables()
    tables_omitted["listening_test_attempts"] = [
        _attempt("l-retake", 1, item_id="it-retake", scoring_policy="diagnostic"),
        _attempt("l-nodue", 2, item_id="it-nodue", scoring_policy="diagnostic"),
        _attempt("l-closed", 3, item_id="it-closed", scoring_policy="diagnostic"),
        _attempt("l-left", 4, item_id="it-left", scoring_policy="diagnostic"),
    ]
    omitted_items = st.build_resume(_DB(tables_omitted), USER_ID, NOW)
    assert len(omitted_items) == 4
    for item in omitted_items:
        assert "class_due_at" not in item
        assert "class_closed" not in item
        assert TodayResumeItem(**item).class_due_at is None
        assert TodayResumeItem(**item).class_closed is None

    # Dictation: overdue dropped (also when the item is already handed in), open kept
    # with due fields, handed in with time left kept without due fields
    tables_dict = _base_tables()
    tables_dict["dictation_attempts"] = [
        _attempt("d-overdue", 1, item_id="it-overdue", section_num=1),
        _attempt("d-open", 2, item_id="it-open", section_num=2),
        _attempt("d-retake", 3, item_id="it-retake", section_num=3),
        _attempt("d-redo", 4, item_id="it-redo", section_num=4),
    ]
    t_dict = st.build_resume(_DB(tables_dict), USER_ID, NOW)
    h_dict = hub._resume_for(_DB(tables_dict), USER_ID, "listening", NOW)
    for rows, model_cls in ((t_dict, TodayResumeItem), (h_dict, SkillHubResumeItem)):
        hrefs = [r["href"] for r in rows]
        assert not any("class_item=it-overdue" in h or "class_item=it-retake" in h for h in hrefs)
        open_row = next(r for r in rows if "class_item=it-open" in r["href"])
        redo_row = next(r for r in rows if "class_item=it-redo" in r["href"])
        assert open_row["class_due_at"] == FUTURE_DUE
        assert open_row["class_closed"] is False
        assert "class_due_at" not in redo_row
        assert "class_closed" not in redo_row
        for r in rows:
            model_cls(**r)

    # Writing never carries class_due_at / class_closed
    tables_w = _base_tables()
    tables_w["writing_drafts"] = [
        {"id": "wd-1", "assignment_id": "wa-1", "student_id": STUDENT_ID, "word_count": 50, "updated_at": NOW.isoformat()},
    ]
    tables_w["writing_assignments"] = [
        {"id": "wa-1", "prompt_id": "wp-1", "cohort_id": "c-in", "student_id": STUDENT_ID, "status": "assigned"},
    ]
    tables_w["writing_prompts"] = [
        {"id": "wp-1", "title": "Essay 927", "task_type": "task2"},
    ]
    w_today = st.build_resume(_DB(tables_w), USER_ID, NOW)
    w_hub = hub._resume_for(_DB(tables_w), USER_ID, "writing", NOW)
    assert len(w_today) == 1 and "class_due_at" not in w_today[0] and "class_closed" not in w_today[0]
    assert len(w_hub) == 1 and "class_due_at" not in w_hub[0] and "class_closed" not in w_hub[0]


def test_self_practice_only_makes_zero_class_reads():
    tables = _base_tables()
    tables["listening_test_attempts"] = [
        _attempt("l-self", 1, item_id=None, scoring_policy="diagnostic"),
    ]
    class_tables = {"class_assignment_items", "class_assignments", "cohorts", "student_cohort_memberships"}
    db_today = _DB(tables)
    st.build_resume(db_today, USER_ID, NOW)
    assert not (set(db_today.reads) & class_tables)

    db_hub = _DB(tables)
    hub._resume_for(db_hub, USER_ID, "listening", NOW)
    assert not (set(db_hub.reads) & class_tables)


@pytest.mark.parametrize(
    "fail_table",
    ["class_assignment_items", "class_assignments", "cohorts", "student_cohort_memberships"],
)
def test_db_errors_propagate_for_degraded_handling(fail_table):
    tables = _base_tables()
    tables["listening_test_attempts"] = [
        _attempt("l-open", 1, item_id="it-open", scoring_policy="diagnostic"),
    ]
    with pytest.raises(RuntimeError, match=f"boom:{fail_table}"):
        st.build_resume(_DB(tables, fail={fail_table}), USER_ID, NOW)
    with pytest.raises(RuntimeError, match=f"boom:{fail_table}"):
        hub._resume_for(_DB(tables, fail={fail_table}), USER_ID, "listening", NOW)


def test_today_and_skill_hub_routes_serialize_class_due_fields(monkeypatch):
    real_now = datetime.now(timezone.utc)
    future_due = (real_now + timedelta(hours=5)).isoformat()
    past_due = (real_now - timedelta(hours=2)).isoformat()
    past_pub = (real_now - timedelta(hours=6)).isoformat()
    expires = (real_now + timedelta(hours=12)).isoformat()
    tables = _base_tables()
    for a in tables["class_assignments"]:
        if a["id"] == "ca-open":
            a["due_at"] = future_due
            a["publish_at"] = past_pub
        elif a["id"] == "ca-overdue":
            a["due_at"] = past_due
            a["publish_at"] = past_pub
    tables["listening_test_attempts"] = [
        {**_attempt("l-open", 1, item_id="it-open", scoring_policy="diagnostic"),
         "started_at": (real_now - timedelta(minutes=1)).isoformat(), "resume_expires_at": expires},
        {**_attempt("l-overdue", 2, item_id="it-overdue", scoring_policy="diagnostic"),
         "started_at": (real_now - timedelta(minutes=2)).isoformat(), "resume_expires_at": expires},
    ]
    tables["dictation_attempts"] = [
        {**_attempt("d-overdue", 3, item_id="it-overdue", section_num=1),
         "started_at": (real_now - timedelta(minutes=3)).isoformat(), "resume_expires_at": expires},
    ]
    db = _DB(tables)

    async def _fake_user(_auth):
        return {"id": USER_ID, "email": "learner@example.test"}

    async def _fake_status(_uid):
        return activation_gate.OPEN_ACTIVE

    async def _fake_session(*_a, **_k):
        return None

    async def _allow_v2(_uid):
        return None

    monkeypatch.setattr(student_home, "get_supabase_user", _fake_user)
    monkeypatch.setattr(student_home.activation_gate, "aopen_learner_status", _fake_status)
    monkeypatch.setattr(student_home.session_gate, "ensure_current", _fake_session)
    monkeypatch.setattr(student_home, "_require_learner_v2", _allow_v2)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(student_home.student_skill_hub, "supabase_admin", db, raising=False)

    orig_build_skill_hub = student_home.student_skill_hub.get_skill_hub_concurrent

    async def _patched_skill_hub(sb_factory, uid, skill, **_k):
        return await orig_build_skill_hub(lambda: db, uid, skill, **_k)

    # Check GET /api/student/today?view=resume
    with TestClient(app) as client:
        resp_today = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer tok"})
    assert resp_today.status_code == 200
    today_resume = resp_today.json()["resume"]
    assert not any(i["kind"] == "dictation" for i in today_resume)
    open_t = next(i for i in today_resume if "class_item=it-open" in i["href"])
    overdue_t = next(i for i in today_resume if "class_item=it-overdue" in i["href"])
    assert open_t["class_due_at"] == future_due
    assert open_t["class_closed"] is False
    assert overdue_t["class_due_at"] == past_due
    assert overdue_t["class_closed"] is True
    for i in today_resume:
        TodayResumeItem(**i)

    # Check GET /api/student/skill-hub?skill=listening
    if hasattr(student_home, "student_skill_hub"):
        monkeypatch.setattr(student_home.student_skill_hub, "get_skill_hub_concurrent", _patched_skill_hub)
    with TestClient(app) as client:
        resp_hub = client.get("/api/student/skill-hub?skill=listening", headers={"Authorization": "Bearer tok"})
    assert resp_hub.status_code == 200
    hub_resume = resp_hub.json()["resume"]
    assert not any(i["kind"] == "dictation" for i in hub_resume)
    open_h = next(i for i in hub_resume if "class_item=it-open" in i["href"])
    overdue_h = next(i for i in hub_resume if "class_item=it-overdue" in i["href"])
    assert open_h["class_due_at"] == future_due
    assert open_h["class_closed"] is False
    assert overdue_h["class_due_at"] == past_due
    assert overdue_h["class_closed"] is True
    for i in hub_resume:
        SkillHubResumeItem(**i)


def test_speaking_refused_class_items_dropped_in_today_and_skill_hub():
    """Mục 927 · D-1546 (27/12): Speaking sessions bound to a refused class item
    (overdue, already handed in, closed, scheduled, left) are dropped from
    Resume in both student_today and student_skill_hub; open class items and
    self-practice sessions stay, with zero extra DB reads."""
    tables = _base_tables()
    tables["sessions"] = [
        _attempt("sp-overdue", 1, item_id="it-overdue", part=2),
        _attempt("sp-retake", 2, item_id="it-retake", part=2),
        _attempt("sp-open", 3, item_id="it-open", part=1),
        _attempt("sp-self", 4, item_id=None, part=3),
    ]
    for s in tables["sessions"]:
        s.pop("test_id", None)
        s["updated_at"] = s["started_at"]

    db_today = _DB(tables)
    t_rows = st.build_resume(db_today, USER_ID, NOW)
    db_hub = _DB(tables)
    h_rows = hub._resume_for(db_hub, USER_ID, "speaking", NOW)

    for rows, model_cls in ((t_rows, TodayResumeItem), (h_rows, SkillHubResumeItem)):
        hrefs = [r["href"] for r in rows]
        assert not any("session_id=sp-overdue" in h or "session_id=sp-retake" in h for h in hrefs)
        open_row = next(r for r in rows if "session_id=sp-open" in r["href"])
        self_row = next(r for r in rows if "session_id=sp-self" in r["href"])
        assert open_row["class_due_at"] == FUTURE_DUE
        assert open_row["class_closed"] is False
        assert "class_due_at" not in self_row
        assert "class_closed" not in self_row
        for r in rows:
            model_cls(**r)

    # Zero extra reads beyond sessions + the 4-call resume_class_item_state batch.
    assert db_today.reads.count("class_assignment_items") == 1
    assert db_today.reads.count("class_assignments") == 1
    assert db_today.reads.count("cohorts") == 1
    assert db_today.reads.count("student_cohort_memberships") == 1
    assert db_hub.reads.count("class_assignment_items") == 1
    assert db_hub.reads.count("class_assignments") == 1
    assert db_hub.reads.count("cohorts") == 1
    assert db_hub.reads.count("student_cohort_memberships") == 1
