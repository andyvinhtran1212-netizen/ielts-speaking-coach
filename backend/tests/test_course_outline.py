"""services/course_outline.py — COURSELESSON-0064 plan 5.3 (FR-044, FR-045) and the
`student_today` adapter (LEARNERCORE-0063 FR-021)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services import course_outline as outline
from services import entitlements as ent
from services import student_today as st
from test_course_learner import COURSE, FakeDb, L1, L2, L3, NOW, USER, access_item, lesson

L4 = "22222222-0000-0000-0000-000000000004"


def prog(lesson_id, *, opened=None, done=False, pos=0):
    return {"user_id": USER["id"], "lesson_id": lesson_id, "video_position_seconds": pos, "max_position_seconds": pos,
            "completed_at": NOW.isoformat() if done else None, "opened_at": opened.isoformat() if opened else None}


LESSONS = [lesson(1), lesson(2, video_source="youtube", video_ref="dQw4w9WgXcQ", video_seconds=600), lesson(3, stage=2)]


# ── compute_states (FR-045) ──────────────────────────────────────────────


def test_nothing_started_first_lesson_is_next_and_nothing_is_locked():
    states = outline.compute_states(LESSONS, {})
    assert states == {L1: "next", L2: "todo", L3: "todo"}
    assert "locked" not in states.values()


def test_done_current_next_todo():
    progress = {L1: prog(L1, done=True, opened=NOW - timedelta(hours=3)), L3: prog(L3, opened=NOW)}
    assert outline.compute_states(LESSONS, progress) == {L1: "done", L2: "next", L3: "current"}


def test_current_is_the_most_recently_opened_unfinished_lesson():
    progress = {L1: prog(L1, opened=NOW - timedelta(days=2)), L2: prog(L2, opened=NOW - timedelta(days=1))}
    states = outline.compute_states(LESSONS, progress)
    assert states[L2] == "current" and states[L1] == "next"


def test_opening_the_third_lesson_first_is_allowed():
    states = outline.compute_states(LESSONS, {L3: prog(L3, opened=NOW)})
    assert states == {L1: "next", L2: "todo", L3: "current"}


def test_all_done_means_no_current_or_next():
    progress = {l["id"]: prog(l["id"], done=True) for l in LESSONS}
    assert set(outline.compute_states(LESSONS, progress).values()) == {"done"}


# ── pick_next ────────────────────────────────────────────────────────────


def test_pick_next_resumes_the_current_lesson_at_its_saved_second():
    picked = outline.pick_next(LESSONS, {L2: prog(L2, opened=NOW, pos=125)})
    assert picked[0]["lesson_code"] == "B02" and picked[1] == 125


def test_pick_next_for_a_new_learner_is_the_first_lesson_at_zero():
    picked = outline.pick_next(LESSONS, {})
    assert picked[0]["lesson_code"] == "B01" and picked[1] == 0


def test_pick_next_is_none_when_everything_is_done_or_there_is_nothing():
    assert outline.pick_next(LESSONS, {l["id"]: prog(l["id"], done=True) for l in LESSONS}) is None
    assert outline.pick_next([], {}) is None


# ── next_lesson: choosing a course ───────────────────────────────────────

C2 = "11111111-0000-0000-0000-000000000009"


@pytest.fixture
def two_courses(monkeypatch):
    db = FakeDb([lesson(1), lesson(2, video_source="youtube", video_ref="dQw4w9WgXcQ", video_seconds=600),
                 lesson(6, "Z01", course_id=C2, practice_bank_id="bank-1")])
    proxy = type("P", (), {"table": lambda self, n: db.table(n)})()
    monkeypatch.setattr(outline, "supabase_admin", proxy)
    monkeypatch.setattr(ent, "list_access", lambda uid: [access_item(), access_item(course=C2)])
    monkeypatch.setattr(outline, "_count_questions", lambda bank: 12 if bank else None)
    return db


def test_next_lesson_has_every_field_of_the_card(two_courses):
    two_courses.tables["course_lesson_progress"] = [prog(L2, opened=NOW, pos=125)]
    out = outline.next_lesson(USER["id"])
    assert out == {"course_code": "C1", "course_title": "Khoá 1", "stage_no": 1, "stage_title": "Chặng 1",
                   "lesson_no": 2, "lesson_count": 2, "lesson_code": "B02", "title": "Bài 2",
                   "video_seconds": 600, "video_position_seconds": 125, "practice_items": None}


def test_the_course_opened_most_recently_wins(two_courses):
    two_courses.tables["course_lesson_progress"] = [
        prog(L1, opened=NOW - timedelta(days=3)), prog("22222222-0000-0000-0000-000000000006", opened=NOW)]
    out = outline.next_lesson(USER["id"])
    assert out["course_code"] == "C2" and out["practice_items"] == 12


def test_a_finished_course_is_skipped(two_courses):
    two_courses.tables["course_lesson_progress"] = [
        prog("22222222-0000-0000-0000-000000000006", opened=NOW, done=True), prog(L1, opened=NOW - timedelta(days=1))]
    assert outline.next_lesson(USER["id"])["course_code"] == "C1"


def test_nobody_opened_anything_takes_the_most_recently_started_course(two_courses, monkeypatch):
    from dataclasses import replace
    older = replace(access_item(), starts_at=NOW - timedelta(days=9))
    newer = replace(access_item(course=C2), starts_at=NOW - timedelta(days=1))
    monkeypatch.setattr(ent, "list_access", lambda uid: [older, newer])
    out = outline.next_lesson(USER["id"])
    assert out["course_code"] == "C2" and out["video_position_seconds"] == 0


def test_none_when_everything_is_done_or_nothing_is_published_or_access_is_gone(two_courses, monkeypatch):
    two_courses.tables["course_lesson_progress"] = [prog(i, done=True) for i in
                                                    (L1, L2, "22222222-0000-0000-0000-000000000006")]
    assert outline.next_lesson(USER["id"]) is None
    two_courses.tables["course_lesson_progress"] = []
    two_courses.tables["course_lessons"] = []
    assert outline.next_lesson(USER["id"]) is None
    monkeypatch.setattr(ent, "list_access", lambda uid: [access_item(status="expired")])
    assert outline.next_lesson(USER["id"]) is None


def test_next_lesson_raises_when_a_read_fails(two_courses, monkeypatch):
    def boom(uid):
        raise RuntimeError("db down")
    monkeypatch.setattr(ent, "list_access", boom)
    with pytest.raises(RuntimeError):
        outline.next_lesson(USER["id"])


# ── the adapter for LEARNERCORE-0063 (plan 5.3) ──────────────────────────

CONTRACT_0063 = {"course_code", "course_name", "stage_no", "lesson_code", "lesson_no", "lesson_count", "title",
                 "video_seconds", "practice_items", "resume_seconds", "href"}


def test_the_adapter_renames_fields_and_builds_the_href(two_courses):
    two_courses.tables["course_lesson_progress"] = [prog(L2, opened=NOW, pos=125)]
    card = st._next_lesson_for(USER["id"])
    assert set(card) == CONTRACT_0063
    assert card["resume_seconds"] == 125 and card["course_name"] == "Khoá 1"
    assert card["href"] == "/course/learn/C1/B02"
    assert "stage_title" not in card and "video_position_seconds" not in card


def test_the_adapter_returns_none_without_a_card(two_courses):
    two_courses.tables["course_lessons"] = []
    assert st._next_lesson_for(USER["id"]) is None


def test_assemble_today_keeps_the_page_when_the_card_source_fails():
    """A failing next_lesson hides the card; the rest of the page renders (take()).
    Since the D-337 HOLD the failure is reported as ``course_state`` so the UI
    shows a retry state instead of claiming the course has no lesson."""
    out = st.assemble_today({"next_lesson": RuntimeError("db down")}, user_id=USER["id"], name="A", now=NOW)
    assert out["next_lesson"] is None and out["degraded"] == ["course_state"]


def test_the_home_page_is_unchanged_until_lessons_exist(monkeypatch):
    """TODAY-FIRST-DAY-1 (D-274): `course_lessons` and `course_lesson_progress` now exist,
    so `derive_state` returns `first_day` when an active online course has no lesson progress,
    while `assemble_today` downgrades `first_day` to `learning` whenever `next_lesson` is null."""
    monkeypatch.setattr(outline, "next_lesson", lambda uid: None)
    out = st.assemble_today(
        {
            "access": ([{"kind": "online", "state": "active"}], None, [], False),
            "next_lesson": st._next_lesson_for(USER["id"]),
        },
        user_id=USER["id"],
        name="A",
        now=NOW,
    )
    assert out["next_lesson"] is None
    assert out["state"] == "learning"
    assert st.derive_state(has_class=False, access=[{"kind": "online", "state": "active"}], orders_open=[]) == "first_day"
    assert st.derive_state(
        has_class=False,
        access=[{"kind": "online", "state": "active"}],
        orders_open=[],
        has_lesson_progress=True,
    ) == "learning"


def test_completed_course_surfaces_when_all_published_lessons_are_done(two_courses):
    two_courses.tables["course_lesson_progress"] = [
        prog(L1, done=True),
        {**prog(L2, done=True), "completed_at": "2026-11-24T10:00:00+00:00"},
        {**prog("22222222-0000-0000-0000-000000000006", done=True), "completed_at": "2026-11-22T10:00:00+00:00"},
    ]
    next_card, completed = st._course_state_for(USER["id"])
    assert next_card is None
    assert completed == {
        "course_code": "C1",
        "course_name": "Khoá 1",
        "lesson_count": 2,
        "href": "/course?course=C1",
    }


def test_unfinished_second_course_wins_over_completed_first_course(two_courses):
    two_courses.tables["course_lesson_progress"] = [prog(L1, done=True), prog(L2, done=True)]
    next_card, completed = st._course_state_for(USER["id"])
    assert next_card is not None and next_card["course_code"] == "C2"
    assert completed is None


# ── D-022: openable practice counts & non-video completion hook ──────────


class _MutableQ:
    def __init__(self, db, name):
        self.db, self.name = db, name
        self.filters, self.op, self.payload = [], None, None

    def select(self, *_a, **_k): self.op = "select"; return self
    def eq(self, f, v): self.filters.append(("eq", f, v)); return self
    def in_(self, f, v): self.filters.append(("in", f, list(v))); return self
    def is_(self, f, v): self.filters.append(("is", f, v)); return self
    def limit(self, *_a): return self
    def order(self, *_a): return self
    def range(self, *_a): return self
    def insert(self, payload): self.op = "insert"; self.payload = dict(payload); return self
    def update(self, payload): self.op = "update"; self.payload = dict(payload); return self

    def execute(self):
        rows = self.db.tables.setdefault(self.name, [])
        if self.op == "insert":
            if self.name == "course_lesson_progress" and any(
                r.get("user_id") == self.payload.get("user_id")
                and r.get("lesson_id") == self.payload.get("lesson_id")
                for r in rows
            ):
                raise RuntimeError("duplicate key value violates unique constraint")
            rows.append(self.payload)
            return type("R", (), {"data": [self.payload], "count": 1})()

        def _matches(r):
            for k, f, v in self.filters:
                if k == "eq" and r.get(f) != v:
                    return False
                if k == "in" and r.get(f) not in v:
                    return False
                if k == "is":
                    if v == "null" and r.get(f) is not None:
                        return False
                    if v != "null" and r.get(f) != v:
                        return False
            return True

        matched = [r for r in rows if _matches(r)]
        if self.op == "update":
            for r in matched:
                r.update(self.payload)
            return type("R", (), {"data": [dict(r) for r in matched], "count": len(matched)})()
        return type("R", (), {"data": [dict(r) for r in matched], "count": len(matched)})()


class _MutableDb:
    def __init__(self, **tables):
        self.tables = tables

    def table(self, name): return _MutableQ(self, name)


def test_count_questions_ignores_unpublished_or_course_banks(monkeypatch):
    db = _MutableDb(
        quiz_banks=[
            {"id": "b-open", "code": "B-OPEN", "skill_area": "grammar", "is_published": True},
            {"id": "b-draft", "code": "B-DRAFT", "skill_area": "vocab", "is_published": False},
            {"id": "b-course", "code": "B-COURSE", "skill_area": "course", "is_published": True},
        ],
        quiz_questions=[
            {"id": "q1", "bank_id": "b-open"},
            {"id": "q2", "bank_id": "b-open"},
            {"id": "q3", "bank_id": "b-draft"},
            {"id": "q4", "bank_id": "b-course"},
        ],
    )
    monkeypatch.setattr(outline, "supabase_admin", db)
    assert outline._count_questions("b-open") == 2
    assert outline._count_questions("b-draft") is None
    assert outline._count_questions("b-course") is None
    assert outline._count_questions("missing") is None
    assert outline._count_questions(None) is None


def test_complete_non_video_lessons_requires_matching_source_lesson_and_preserves_first_completed_at(monkeypatch):
    existing_stamp = "2026-11-01T00:00:00+00:00"
    db = _MutableDb(
        quiz_banks=[
            {"id": "b-open", "code": "B1", "skill_area": "vocab", "is_published": True},
            {"id": "b-course", "code": "BC", "skill_area": "course", "is_published": True},
        ],
        course_lessons=[
            lesson(1, "B01", video_source=None, practice_bank_id="b-open"),
            lesson(2, "B02", video_source="youtube", video_ref="dQw4w9WgXcQ", practice_bank_id="b-open"),
            lesson(3, "B03", video_source="private_host", video_ref="p/x.mp4", practice_bank_id="b-open"),
            lesson(4, "B04", video_source=None, practice_bank_id="b-open", is_published=False),
            lesson(5, "B05", course_id=C2, video_source=None, practice_bank_id="b-open"),
            lesson(6, "B06", video_source=None, practice_bank_id="b-course"),
        ],
        course_lesson_progress=[],
    )
    monkeypatch.setattr(ent, "has_course_access", lambda uid, cid: cid == COURSE)

    # Without source course_lesson_id (e.g., Grammar/Vocab self-study outside lesson), nothing changes.
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", db=db) == 0
    assert db.tables["course_lesson_progress"] == []

    # Shared practice bank across L1 & L3: completing from L1 marks ONLY L1 (never L3).
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L1, db=db) == 1
    by_lid = {r["lesson_id"]: r for r in db.tables["course_lesson_progress"]}
    assert L1 in by_lid and by_lid[L1]["completed_at"] is not None
    assert L3 not in by_lid

    # Preserves first completed_at on repeated / concurrent writes (FR-046).
    first_stamp = by_lid[L1]["completed_at"]
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L1, db=db) == 0
    assert by_lid[L1]["completed_at"] == first_stamp

    # Existing row with completed_at already set (L3) keeps earlier timestamp even on direct update race.
    db.tables["course_lesson_progress"].append(
        {"user_id": USER["id"], "lesson_id": L3, "video_position_seconds": 0,
         "max_position_seconds": 0, "completed_at": existing_stamp, "opened_at": None},
    )
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L3, db=db) == 0
    assert next(r for r in db.tables["course_lesson_progress"] if r["lesson_id"] == L3)["completed_at"] == existing_stamp

    # Concurrent insert race on an open row with completed_at=None updates atomically once, never twice.
    L7 = "22222222-0000-0000-0000-000000000007"
    db.tables["course_lessons"].append(lesson(7, "B07", video_source=None, practice_bank_id="b-open"))
    db.tables["course_lesson_progress"].append(
        {"user_id": USER["id"], "lesson_id": L7, "video_position_seconds": 0,
         "max_position_seconds": 0, "completed_at": None, "opened_at": existing_stamp},
    )
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L7, db=db) == 1
    won_stamp = next(r for r in db.tables["course_lesson_progress"] if r["lesson_id"] == L7)["completed_at"]
    assert won_stamp is not None
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L7, db=db) == 0
    assert next(r for r in db.tables["course_lesson_progress"] if r["lesson_id"] == L7)["completed_at"] == won_stamp

    # YouTube, unpublished, no-access C2, wrong bank, and 'course' bank are all ignored.
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L2, db=db) == 0
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L4, db=db) == 0
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id="22222222-0000-0000-0000-000000000005", db=db) == 0
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-course", course_lesson_id="22222222-0000-0000-0000-000000000006", db=db) == 0
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "other-bank", course_lesson_id=L3, db=db) == 0


def test_complete_non_video_lesson_raises_503_when_insert_fails_and_update_touches_zero_rows(monkeypatch):
    from fastapi import HTTPException

    L8 = "22222222-0000-0000-0000-000000000008"
    L9 = "22222222-0000-0000-0000-000000000009"
    db = _MutableDb(
        quiz_banks=[{"id": "b-open", "code": "VOCAB-1", "skill_area": "vocab", "is_published": True}],
        course_lessons=[
            lesson(8, "B08", video_source=None, practice_bank_id="b-open"),
            lesson(9, "B09", video_source=None, practice_bank_id="b-open"),
        ],
        course_lesson_progress=[],
    )
    monkeypatch.setattr(ent, "has_course_access", lambda uid, cid: cid == COURSE)

    orig_table = db.table

    class _InsertErrorQuery:
        def __init__(self, inner):
            self._inner = inner
            self._op = None

        def select(self, *a, **k): self._op = "select"; self._inner.select(*a, **k); return self
        def insert(self, *a, **k): self._op = "insert"; self._inner.insert(*a, **k); return self
        def update(self, *a, **k): self._op = "update"; self._inner.update(*a, **k); return self
        def eq(self, *a, **k): self._inner.eq(*a, **k); return self
        def is_(self, *a, **k): self._inner.is_(*a, **k); return self
        def in_(self, *a, **k): self._inner.in_(*a, **k); return self
        def execute(self):
            if self._op == "insert":
                raise RuntimeError("transient db error on insert")
            return self._inner.execute()

    # 1. Insert fails before creating a row, fallback update touches 0 rows, re-read shows no completed_at -> raises 503.
    monkeypatch.setattr(db, "table", lambda name: _InsertErrorQuery(orig_table(name)) if name == "course_lesson_progress" else orig_table(name))
    with pytest.raises(HTTPException) as exc:
        outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L8, db=db)
    assert exc.value.status_code == 503
    assert db.tables["course_lesson_progress"] == []

    # 2. Insert hits duplicate conflict when a concurrent writer already stamped completed_at -> preserves stamp and returns 0.
    db.tables["course_lesson_progress"].append(
        {"user_id": USER["id"], "lesson_id": L9, "completed_at": "2026-12-01T00:00:00+00:00"},
    )
    # Bypass initial select once to force the insert conflict -> 0-row update -> re-read confirmation path.
    select_calls = {"n": 0}

    class _ConflictAfterSelectQuery(_InsertErrorQuery):
        def execute(self):
            if self._op == "select":
                select_calls["n"] += 1
                if select_calls["n"] == 1:
                    return type("Res", (), {"data": []})()
            if self._op == "insert":
                raise RuntimeError("duplicate key value violates unique constraint")
            return self._inner.execute()

    monkeypatch.setattr(db, "table", lambda name: _ConflictAfterSelectQuery(orig_table(name)) if name == "course_lesson_progress" else orig_table(name))
    assert outline.complete_non_video_lessons_for_bank(USER["id"], "b-open", course_lesson_id=L9, db=db) == 0
    assert db.tables["course_lesson_progress"][0]["completed_at"] == "2026-12-01T00:00:00+00:00"
