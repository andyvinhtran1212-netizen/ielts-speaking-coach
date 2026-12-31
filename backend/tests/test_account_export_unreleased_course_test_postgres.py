"""COURSETESTRELEASE-0082 FR-097: the whole data export, read by ``collect_rows``
from a real PostgreSQL, holds no result of a course test the teacher has not
released. ``collect_rows`` works out for itself which tables exist, so nothing
here tells the redaction that ``class_assignments`` is there."""

from __future__ import annotations

import asyncio
import json

import pytest

from services import account_export as ex
from tests.account_data_pg import make_engine, pg_database

LEARNER = "00000000-0000-0000-0000-0000000050a1"
STUDENT = "00000000-0000-0000-0000-0000000050b1"
BANK = "00000000-0000-0000-0000-0000000050f1"
# One id per kind of give: asg, item and session share the last digit.
SEALED, SCORE_ONLY, RELEASED, IMMEDIATE = "1", "2", "3", "4"


def _id(kind: str, n: str) -> str:
    return f"00000000-0000-0000-0000-00000000{kind}{n}"


def _bank(n: str) -> str:
    return BANK[:-1] + n


SCHEMA = f"""
INSERT INTO public.users (id, email) VALUES ('{LEARNER}', 'an@example.test');
CREATE TABLE public.students (id uuid PRIMARY KEY, user_id uuid);
INSERT INTO public.students VALUES ('{STUDENT}', '{LEARNER}');
CREATE TABLE public.class_assignments (id uuid PRIMARY KEY, title text, assigned_by uuid);
CREATE TABLE public.class_assignment_items (id uuid PRIMARY KEY, assignment_id uuid, student_id uuid,
    score numeric, mastery jsonb, passed_at timestamptz);
CREATE TABLE public.quiz_sessions (id uuid PRIMARY KEY, user_id uuid, bank_id uuid,
    class_assignment_item_id uuid, total_correct int, total_wrong int, accuracy numeric,
    words_mastered int, words_carried_over int);
CREATE TABLE public.quiz_attempts (id bigserial PRIMARY KEY, user_id uuid, session_id uuid, is_correct boolean);
CREATE TABLE public.quiz_word_stats (id bigserial PRIMARY KEY, user_id uuid, bank_id uuid,
    last_session_id uuid, correct_count int, wrong_count int, status text);
CREATE TABLE public.course_section_submissions (id bigserial PRIMARY KEY, user_id uuid,
    class_assignment_item_id uuid, score numeric, pct numeric, passed boolean, result jsonb);
CREATE TABLE public.kp_evidence (id bigserial PRIMARY KEY, user_id uuid, source text, signal int,
    context jsonb, created_at timestamptz DEFAULT now());
""" + "".join(f"""
INSERT INTO public.class_assignments (id, title) VALUES ('{_id("51a", n)}', 'Bài thử {n}');
INSERT INTO public.class_assignment_items VALUES
    ('{_id("51b", n)}', '{_id("51a", n)}', '{STUDENT}', 91, '{{"attempts": [1]}}', now());
INSERT INTO public.quiz_sessions VALUES
    ('{_id("51c", n)}', '{LEARNER}', '{_bank(n)}', '{_id("51b", n)}', 18, 2, 0.9, 7, 1);
INSERT INTO public.quiz_attempts (user_id, session_id, is_correct) VALUES ('{LEARNER}', '{_id("51c", n)}', true);
INSERT INTO public.quiz_word_stats (user_id, bank_id, last_session_id, correct_count, wrong_count, status)
    VALUES ('{LEARNER}', '{_bank(n)}', '{_id("51c", n)}', 5, 1, 'mastered');
INSERT INTO public.course_section_submissions (user_id, class_assignment_item_id, score, pct, passed, result)
    VALUES ('{LEARNER}', '{_id("51b", n)}', 9, 90, true, '{{"right": 9}}');
INSERT INTO public.kp_evidence (user_id, source, signal, context)
    VALUES ('{LEARNER}', 'quiz', 1, '{{"session_id": "{_id("51c", n)}"}}');
""" for n in (SEALED, SCORE_ONLY, RELEASED, IMMEDIATE))

# The parts of migrations 473 and 522 that the export reads.
RELEASE_SCHEMA = f"""
ALTER TABLE public.class_assignments ADD COLUMN result_release_mode text;
UPDATE public.class_assignments SET result_release_mode =
    CASE WHEN id = '{_id("51a", IMMEDIATE)}' THEN 'immediate' ELSE 'teacher_release' END;
CREATE TABLE public.course_result_releases (id bigserial PRIMARY KEY, student_id uuid, item_id uuid, level_rank smallint);
INSERT INTO public.course_result_releases (student_id, item_id, level_rank) VALUES
    ('{STUDENT}', '{_id("51b", SCORE_ONLY)}', 1),
    ('{STUDENT}', '{_id("51b", RELEASED)}', 1), ('{STUDENT}', '{_id("51b", RELEASED)}', 2);
"""


@pytest.fixture
def pg():
    gen = pg_database(SCHEMA)
    url, run = next(gen)
    try:
        yield make_engine(url), run
    finally:
        gen.close()


def _export(engine) -> dict[str, list[dict]]:
    data, _skipped = asyncio.run(ex.collect_rows(engine, LEARNER))
    return data


def _rows(data: dict[str, list[dict]], n: str) -> dict[str, dict]:
    """The one row of each table that belongs to give ``n``."""
    item, session = _id("51b", n), _id("51c", n)
    # Attempt and evidence rows were inserted in the order of the gives.
    nth = int(n)
    return {
        "item": next(r for r in data["class_assignment_items.student_id"] if str(r["id"]) == item),
        "session": next(r for r in data["quiz_sessions.user_id"] if str(r["id"]) == session),
        "attempt": next(r for r in data["quiz_attempts.user_id"] if str(r["session_id"]) == session),
        "word": next(r for r in data["quiz_word_stats.user_id"] if str(r["last_session_id"]) == session),
        "section": next(r for r in data["course_section_submissions.user_id"]
                        if str(r["class_assignment_item_id"]) == item),
        "evidence": next(r for r in data["kp_evidence.user_id"] if r["id"] == nth),
    }


CORRECTNESS = {
    "item": ("mastery",),
    "session": ("total_correct", "total_wrong", "accuracy", "words_mastered", "words_carried_over"),
    "attempt": ("is_correct",),
    "word": ("correct_count", "wrong_count", "status"),
    "evidence": ("signal",),
}
SCORES = {"item": ("score", "passed_at"), "section": ("score", "pct", "passed", "result")}


def _assert_hidden(rows: dict[str, dict], columns: dict[str, tuple[str, ...]]) -> None:
    for name, cols in columns.items():
        assert rows[name]["withheld_until_released"] is True, name
        assert {c: rows[name].get(c) for c in cols} == {c: None for c in cols}, name


def _assert_shown(rows: dict[str, dict], columns: dict[str, tuple[str, ...]]) -> None:
    for name, cols in columns.items():
        assert all(rows[name][c] is not None for c in cols), name


def test_an_unreleased_test_leaves_no_result_in_the_export(pg):
    engine, run = pg
    run(RELEASE_SCHEMA)
    rows = _rows(_export(engine), SEALED)
    _assert_hidden(rows, CORRECTNESS)
    _assert_hidden(rows, SCORES)


def test_a_score_only_release_shows_the_score_and_hides_the_correctness(pg):
    engine, run = pg
    run(RELEASE_SCHEMA)
    rows = _rows(_export(engine), SCORE_ONLY)
    _assert_shown(rows, SCORES)
    _assert_hidden(rows, CORRECTNESS)


@pytest.mark.parametrize("give", [RELEASED, IMMEDIATE])
def test_a_released_or_immediate_test_is_exported_whole(pg, give):
    engine, run = pg
    run(RELEASE_SCHEMA)
    rows = _rows(_export(engine), give)
    _assert_shown(rows, SCORES)
    _assert_shown(rows, CORRECTNESS)
    assert not any("withheld_until_released" in r for r in rows.values())


def test_the_assignment_rows_themselves_stay_out_of_the_export(pg):
    engine, run = pg
    run(RELEASE_SCHEMA)
    data = _export(engine)
    assert not [key for key in data if key.startswith("class_assignments")]
    assert "Bài thử" not in json.dumps(data, default=str, ensure_ascii=False)


def test_before_migration_473_the_export_is_unchanged(pg):
    engine, _run = pg
    data = _export(engine)
    for give in (SEALED, SCORE_ONLY, RELEASED, IMMEDIATE):
        rows = _rows(data, give)
        _assert_shown(rows, SCORES)
        _assert_shown(rows, CORRECTNESS)
