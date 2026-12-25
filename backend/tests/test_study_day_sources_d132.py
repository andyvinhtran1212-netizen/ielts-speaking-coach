"""D-132 (STUDY-DAY-SOURCES-1) regression tests for dictation, mock writing & writing assignments."""

from __future__ import annotations

from datetime import date, datetime, timezone
from uuid import uuid4

from unittest.mock import AsyncMock

from services import (
    admin_learner_directory as directory,
    admin_learner_profile as profile,
    ops_thresholds,
    study_day,
    study_day_restricted,
    test_data_visibility,
)
from test_admin_learners import DEFAULTS, _DB


def _make_now() -> datetime:
    # 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC
    return datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)


def test_a_dictation_sessions_counts_toward_study_days(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    db = _DB()
    db.rows["dictation_sessions"] = [
        {"id": "ds1", "user_id": uid, "completed_at": "2026-06-26T16:30:00+00:00"},  # 23:30 ICT June 26
        {"id": "ds2", "user_id": uid, "completed_at": "2026-06-27T01:00:00+00:00"},  # 08:00 ICT June 27
    ]
    # Unfinished dictation attempts alone must never count.
    db.rows["dictation_attempts"] = [
        {"id": "da1", "user_id": uid, "created_at": "2026-06-25T01:00:00+00:00"},
    ]

    assert study_day.LEARNER_OPTIONAL_STUDY_USER_SOURCES.count(("dictation_sessions", "completed_at")) == 1
    days = study_day.collect_user_study_days(
        db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=False,
    )
    assert days == {date(2026, 6, 26), date(2026, 6, 27)}
    assert study_day.current_streak_from_days(days, today=date(2026, 6, 27)) == 2


def test_b_mock_exam_sittings_counts_only_with_writing_submitted_at(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    admin_db = _DB()
    admin_db.rows["mock_exam_sittings"] = [
        # Registered only (writing not submitted): must NOT count.
        {
            "id": "ms-created-only",
            "user_id": uid,
            "created_at": "2026-06-25T01:00:00+00:00",
            "writing_submitted_at": None,
        },
        # Writing submitted: must count.
        {
            "id": "ms-writing",
            "user_id": uid,
            "created_at": "2026-06-24T01:00:00+00:00",
            "writing_submitted_at": "2026-06-27T01:00:00+00:00",
        },
    ]

    monkeypatch.setattr(study_day_restricted, "supabase_admin", admin_db)
    restricted_days = study_day_restricted.collect_restricted_study_days(uid, now=now)
    assert restricted_days == {date(2026, 6, 27)}

    direct_days = study_day.collect_user_study_days(
        admin_db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=True,
    )
    assert direct_days == {date(2026, 6, 27)}


def test_c_writing_assignments_submitted_at_by_student_id(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    sid = str(uuid4())
    db = _DB()
    db.rows["students"] = [{"id": sid, "user_id": uid}]
    db.rows["writing_assignments"] = [
        # Unsubmitted assignment: must NOT count.
        {"id": "wa-pending", "student_id": sid, "created_at": "2026-06-24T01:00:00+00:00", "submitted_at": None},
        # Submitted assignment: counts on VN date.
        {"id": "wa-done", "student_id": sid, "submitted_at": "2026-06-27T01:00:00+00:00"},
    ]

    days = study_day.collect_user_study_days(
        db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=False,
    )
    assert days == {date(2026, 6, 27)}

    monkeypatch.setattr(study_day_restricted, "supabase_admin", db)
    restricted_days = study_day_restricted.collect_restricted_study_days(uid, now=now)
    assert restricted_days == {date(2026, 6, 27)}


def test_d_missing_students_row_does_not_fail(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    db = _DB()
    db.rows["students"] = []
    db.rows["dictation_sessions"] = [
        {"id": "ds1", "user_id": uid, "completed_at": "2026-06-27T01:00:00+00:00"},
    ]

    days = study_day.collect_user_study_days(
        db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=False,
    )
    assert days == {date(2026, 6, 27)}

    monkeypatch.setattr(study_day_restricted, "supabase_admin", db)
    assert study_day_restricted.collect_restricted_study_days(uid, now=now) == set()


def test_e_students_table_is_queried_once_for_both_student_sources(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    sid = str(uuid4())
    db = _DB()
    db.rows["students"] = [{"id": sid, "user_id": uid}]
    db.rows["class_assignment_items"] = [
        {"id": "ca1", "student_id": sid, "submitted_at": "2026-06-26T01:00:00+00:00"},
    ]
    db.rows["writing_assignments"] = [
        {"id": "wa1", "student_id": sid, "submitted_at": "2026-06-27T01:00:00+00:00"},
    ]

    student_lookups = 0
    orig_table = db.table

    def _counting_table(name: str):
        nonlocal student_lookups
        if name == "students":
            student_lookups += 1
        return orig_table(name)

    db.table = _counting_table
    days = study_day.collect_user_study_days(
        db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=False,
    )
    assert student_lookups == 1
    assert days == {date(2026, 6, 26), date(2026, 6, 27)}

    student_lookups = 0
    monkeypatch.setattr(study_day_restricted, "supabase_admin", db)
    restricted_days = study_day_restricted.collect_restricted_study_days(uid, now=now)
    assert student_lookups == 1
    assert restricted_days == {date(2026, 6, 26), date(2026, 6, 27)}


def test_f_class_assignment_error_does_not_drop_writing_assignments(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    sid = str(uuid4())
    db = _DB()
    db.rows["students"] = [{"id": sid, "user_id": uid}]
    db.rows["writing_assignments"] = [
        {"id": "wa1", "student_id": sid, "submitted_at": "2026-06-27T01:00:00+00:00"},
    ]

    orig_table = db.table

    def _rls_failing_table(name: str):
        q = orig_table(name)
        if name == "class_assignment_items":
            def _deny():
                raise RuntimeError("42501: permission denied for table class_assignment_items")
            q.execute = _deny
        return q

    db.table = _rls_failing_table
    days = study_day.collect_user_study_days(
        db, uid, cutoff_iso=study_day.streak_cutoff_iso(now=now), include_restricted_sources=False,
    )
    assert days == {date(2026, 6, 27)}

    monkeypatch.setattr(study_day_restricted, "supabase_admin", db)
    restricted_days = study_day_restricted.collect_restricted_study_days(uid, now=now)
    assert restricted_days == {date(2026, 6, 27)}


def test_admin_learner_profile_includes_new_sources_without_duplication(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    db = _DB()
    db.rows["users"] = [
        {
            "id": uid,
            "email": "learner@example.test",
            "display_name": "Learner",
            "role": "user",
            "is_active": True,
            "last_seen_at": now.isoformat(),
            "created_at": "2026-01-01T00:00:00+00:00",
            "target_band": None,
            "exam_date": None,
        },
    ]
    db.rows["dictation_sessions"] = [
        {"id": "ds1", "user_id": uid, "completed_at": "2026-06-26T01:00:00+00:00"},
    ]
    db.rows["mock_exam_sittings"] = [
        {"id": "ms1", "user_id": uid, "writing_submitted_at": "2026-06-27T01:00:00+00:00"},
        {"id": "ms2", "user_id": uid, "created_at": "2026-06-25T01:00:00+00:00", "writing_submitted_at": None},
    ]

    queried_tables: list[str] = []
    orig_table = db.table

    def _recording_table(name: str):
        queried_tables.append(name)
        return orig_table(name)

    db.table = _recording_table
    for mod in (directory, profile):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)

    person = directory.Person(user=db.rows["users"][0], student=None)
    cont = profile.continuity(person, now=now)

    assert cont["streak_days"] == 2
    assert sum(1 for cell in cont["weeks"][-1] if cell is True) == 2
    assert [t for t, _c in study_day.OPTIONAL_STUDY_USER_SOURCES].count("dictation_sessions") == 1
    assert [t for t, _c in study_day.OPTIONAL_STUDY_USER_SOURCES].count("mock_exam_sittings") == 1
    assert all(t not in {"dictation_sessions", "mock_exam_sittings"} for t, *_ in profile._ACTIVITY)
    # 8-week activity window + streak extension read optional sources once per window pass.
    assert queried_tables.count("dictation_sessions") == 1
    assert queried_tables.count("mock_exam_sittings") == 1


def test_admin_learner_profile_includes_student_study_sources_and_handles_missing_relation(monkeypatch):
    now = _make_now()
    uid = str(uuid4())
    sid = str(uuid4())
    db = _DB()
    db.rows["users"] = [
        {
            "id": uid,
            "email": "learner@example.test",
            "display_name": "Learner",
            "role": "user",
            "is_active": True,
            "last_seen_at": now.isoformat(),
            "created_at": "2026-01-01T00:00:00+00:00",
            "target_band": None,
            "exam_date": None,
        },
    ]
    db.rows["students"] = [{"id": sid, "user_id": uid}]
    db.rows["writing_assignments"] = [
        {"id": "wa1", "student_id": sid, "submitted_at": "2026-06-27T01:00:00+00:00"},
    ]

    orig_table = db.table

    def _missing_class_items(name: str):
        q = orig_table(name)
        if name == "class_assignment_items":
            def _missing():
                raise RuntimeError("relation class_assignment_items does not exist")
            q.execute = _missing
        return q

    db.table = _missing_class_items
    for mod in (directory, profile):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)

    person = directory.Person(user=db.rows["users"][0], student=db.rows["students"][0])
    cont = profile.continuity(person, now=now)
    assert cont["streak_days"] == 1
    assert sum(1 for cell in cont["weeks"][-1] if cell is True) == 1


def test_first_view_and_completion_count_the_same_for_learner_and_teacher(monkeypatch):
    """LEARNERCORE-0063 FR-090: reopening an item moves last_viewed_at / opened_at to a later day;
    the first view and the completion keep theirs, on the learner's streak and the teacher's page."""
    now = _make_now()
    uid = str(uuid4())
    db = _DB()
    db.rows["users"] = [
        {"id": uid, "email": "lan@example.test", "display_name": "Lan", "role": "user", "is_active": True,
         "last_seen_at": now.isoformat(), "created_at": "2026-01-01T00:00:00+00:00"},
    ]
    db.rows["article_views"] = [
        {"id": "a1", "user_id": uid, "created_at": "2026-06-26T05:00:00+00:00",
         "last_viewed_at": "2026-06-27T00:30:00+00:00"},
    ]
    db.rows["course_lesson_progress"] = [
        {"user_id": uid, "lesson_id": "l1", "completed_at": "2026-06-25T05:00:00+00:00",
         "opened_at": "2026-06-27T00:40:00+00:00"},
    ]
    assert study_day.current_streak_for_user(db, uid, now=now) == 3

    monkeypatch.setattr(profile, "supabase_admin", db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    person = directory.Person(user=db.rows["users"][0], student=None)
    assert profile.continuity(person, now=now)["streak_days"] == 3
