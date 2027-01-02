"""COURSETESTRELEASE-0082 FR-097: the whole data export, read by ``collect_rows``
from a real PostgreSQL built from the REAL course/release migration files
(190, 194, 222, 226, 230, 473, 522), holds no score, per-section breakdown,
correctness, answer key, correction, or KP evidence before the release level
and 0046 FR-011 answer-open rule allow it."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from services import account_export as ex
from tests.account_data_pg import make_engine, pg_database

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"


def _sql(name: str) -> str:
    return (MIGRATIONS / name).read_text(encoding="utf-8")


LEARNER = "00000000-0000-0000-0000-0000000050a1"
PEER = "00000000-0000-0000-0000-0000000050a2"
STUDENT = "00000000-0000-0000-0000-0000000050b1"
PEER_STUDENT = "00000000-0000-0000-0000-0000000050b2"
COHORT = "00000000-0000-0000-0000-0000000050c1"
BANK = "00000000-0000-0000-0000-0000000050f1"

NOW = datetime(2026, 12, 31, 12, 0, 0, tzinfo=timezone.utc)
PAST_DUE = (NOW - timedelta(days=1)).isoformat()
FUTURE_DUE = (NOW + timedelta(days=2)).isoformat()

# One id per scenario: asg, item, session, bank share the last digit.
SEALED = "1"
SCORE_ONLY = "2"
SCORE_CORR = "3"
FULL_BEFORE_DUE = "4"
FULL_ALL_SUBMITTED = "5"
FULL_AFTER_DUE = "6"
IMMEDIATE = "7"
UNSUBMITTED_TEACHER = "8"
ALL_GIVES = (
    SEALED, SCORE_ONLY, SCORE_CORR, FULL_BEFORE_DUE,
    FULL_ALL_SUBMITTED, FULL_AFTER_DUE, IMMEDIATE, UNSUBMITTED_TEACHER,
)


def _id(kind: str, n: str) -> str:
    return f"00000000-0000-0000-0000-00000000{kind}{n}"


def _bank(n: str) -> str:
    return BANK[:-1] + n


# Minimal prerequisite tables referenced by FKs in migrations 190/194/222/226/230/473/522.
PREREQ_SQL = f"""
CREATE OR REPLACE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE OR REPLACE FUNCTION public.fn_account_erasure_row_allowed(p_row jsonb)
RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;

INSERT INTO auth.users (id, email) VALUES
    ('{LEARNER}', 'an@example.test'),
    ('{PEER}', 'binh@example.test');
INSERT INTO public.users (id, email) VALUES
    ('{LEARNER}', 'an@example.test'),
    ('{PEER}', 'binh@example.test');
CREATE TABLE public.cohorts (id uuid PRIMARY KEY, name text);
INSERT INTO public.cohorts VALUES ('{COHORT}', 'Lớp A');
CREATE TABLE public.students (
    id uuid PRIMARY KEY, user_id uuid REFERENCES public.users(id),
    cohort_id uuid REFERENCES public.cohorts(id), archived_at timestamptz
);
INSERT INTO public.students VALUES
    ('{STUDENT}', '{LEARNER}', '{COHORT}', NULL),
    ('{PEER_STUDENT}', '{PEER}', '{COHORT}', NULL);
CREATE TABLE public.student_cohort_memberships (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id uuid NOT NULL REFERENCES public.students(id),
    cohort_id uuid NOT NULL REFERENCES public.cohorts(id),
    is_active boolean NOT NULL DEFAULT true,
    left_at timestamptz
);
INSERT INTO public.student_cohort_memberships (student_id, cohort_id, is_active) VALUES
    ('{STUDENT}', '{COHORT}', true),
    ('{PEER_STUDENT}', '{COHORT}', true);

CREATE TABLE public.quiz_banks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text);
CREATE TABLE public.quiz_questions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bank_id uuid);
CREATE TABLE public.class_assignments (
    id uuid PRIMARY KEY,
    cohort_id uuid NOT NULL REFERENCES public.cohorts(id),
    skill text NOT NULL DEFAULT 'course',
    content_config jsonb NOT NULL DEFAULT '{{"completion_mode":"single_attempt"}}'::jsonb,
    content_id uuid,
    title text NOT NULL,
    due_at timestamptz,
    publish_at timestamptz,
    assigned_by uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.class_assignment_items (
    id uuid PRIMARY KEY,
    assignment_id uuid NOT NULL REFERENCES public.class_assignments(id),
    student_id uuid NOT NULL REFERENCES public.students(id),
    state text NOT NULL DEFAULT 'submitted',
    artifact_kind text,
    artifact_id uuid,
    opened_at timestamptz DEFAULT now(),
    submitted_at timestamptz,
    score numeric(5,2),
    mastery jsonb,
    passed_at timestamptz,
    timed_limit_minutes int,
    timed_expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, class_assignment_item_id uuid);
CREATE TABLE public.reading_test_attempts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, class_assignment_item_id uuid, status text);
CREATE TABLE public.listening_test_attempts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, class_assignment_item_id uuid, status text);
CREATE TABLE public.quiz_sessions (
    id uuid PRIMARY KEY, user_id uuid, bank_id uuid, class_assignment_item_id uuid,
    total_correct int, total_wrong int, accuracy real, words_mastered int, words_carried_over int
);
CREATE TABLE public.quiz_attempts (
    id bigserial PRIMARY KEY, user_id uuid, session_id uuid, is_correct boolean, answer_given text, client_id uuid
);
CREATE TABLE public.quiz_word_stats (
    id bigserial PRIMARY KEY, user_id uuid, bank_id uuid, last_session_id uuid,
    correct_count int, wrong_count int, status text
);
CREATE TABLE public.kp_evidence (
    id bigserial PRIMARY KEY, user_id uuid, source text, signal int, context jsonb,
    created_at timestamptz DEFAULT now()
);
"""

# Real course tables from migrations 190, 194, 222, 226, 230.
REAL_COURSE_SQL = "\n".join([
    _sql("190_course_writing_submissions.sql"),
    _sql("194_course_writing_drafts.sql"),
    _sql("222_course_pronunciation_submissions.sql"),
    _sql("226_course_multisection_results.sql"),
    _sql("230_course_section_attempts.sql"),
])

SEED_SQL = "".join(f"""
INSERT INTO public.quiz_banks (id, code) VALUES ('{_bank(n)}', 'BANK-{n}');
INSERT INTO public.class_assignments (id, cohort_id, skill, content_config, content_id, title, due_at)
    VALUES (
        '{_id("51a", n)}', '{COHORT}', 'course',
        '{{"completion_mode":"single_attempt"}}'::jsonb, '{_bank(n)}',
        'Bài thử {n}',
        '{PAST_DUE if n == FULL_AFTER_DUE else FUTURE_DUE}'::timestamptz
    );
INSERT INTO public.class_assignment_items
    (id, assignment_id, student_id, submitted_at, score, mastery, passed_at)
    VALUES (
        '{_id("51b", n)}', '{_id("51a", n)}', '{STUDENT}',
        {"NULL" if n == UNSUBMITTED_TEACHER else "now()"},
        91,
        '{{"attempts": [{{"correct": 18, "total": 20, "pct": 90, "next_action": "completed"}}]}}'::jsonb, now()
    );
INSERT INTO public.class_assignment_items
    (id, assignment_id, student_id, submitted_at, score)
    VALUES (
        '{_id("52b", n)}', '{_id("51a", n)}', '{PEER_STUDENT}',
        {"now()" if n == FULL_ALL_SUBMITTED else "NULL"},
        {"80" if n == FULL_ALL_SUBMITTED else "NULL"}
    );
INSERT INTO public.quiz_sessions VALUES
    ('{_id("51c", n)}', '{LEARNER}', '{_bank(n)}', '{_id("51b", n)}', 18, 2, 0.9, 7, 1);
INSERT INTO public.quiz_attempts (user_id, session_id, is_correct, answer_given, client_id)
    VALUES ('{LEARNER}', '{_id("51c", n)}', true, 'my-choice-{n}', gen_random_uuid());
INSERT INTO public.quiz_word_stats (user_id, bank_id, last_session_id, correct_count, wrong_count, status)
    VALUES ('{LEARNER}', '{_bank(n)}', '{_id("51c", n)}', 5, 1, 'mastered');
INSERT INTO public.course_section_submissions
    (user_id, bank_id, class_assignment_item_id, section, attempt_no, answers, answer_key,
     content_snapshot, total, correct, score, duration_sec)
    VALUES (
        '{LEARNER}', '{_bank(n)}', '{_id("51b", n)}', 'reading', 1,
        '{{"q1": "learner-ans-{n}"}}'::jsonb,
        '[{{"id": "q1", "answer": "KEY-{n}", "explain": "EXPL-{n}"}}]'::jsonb,
        '{{"passage": "P-{n}", "answers": [{{"id": "q1", "answer": "SNAPKEY-{n}"}}], "translation": "TR-{n}"}}'::jsonb,
        10, 9, 90.00, 120
    );
INSERT INTO public.course_writing_submissions
    (user_id, bank_id, class_assignment_item_id, attempt_no, items, total, clean, model, duration_sec)
    VALUES (
        '{LEARNER}', '{_bank(n)}', '{_id("51b", n)}', 1,
        '[{{"qid": "w1", "prompt": "Write {n}", "answer": "my sentence {n}",
           "corrected": "CORR-{n}", "issues": [{{"note": "ISSUE-{n}"}}],
           "explain": "WEXPL-{n}", "feedback": {{"reason": "WFB-{n}"}},
           "ok": true, "status": "accepted", "score": 1, "key_sha": "SHA-{n}"}}]'::jsonb,
        1, 1, 'internal-model-v1', 95
    );
INSERT INTO public.course_pronunciation_submissions
    (client_id, bank_id, user_id, class_assignment_item_id, attempt_no, status, locale, voice,
     batch_count, pronunciation_score, accuracy_score, fluency_score, completeness_score, results, duration_sec)
    VALUES (
        gen_random_uuid(), '{_bank(n)}', '{LEARNER}', '{_id("51b", n)}', 1, 'completed',
        'en-GB', 'bf_emma', 1, 88.5, 90.0, 86.0, 92.0,
        '{{"exercise_title": "Shadow {n}",
           "sentences": [{{"id": "s1", "order": 1, "text": "Read aloud {n}", "accuracy_score": 90}}],
           "batch_summaries": [{{"pronunciation_score": 88.5}}],
           "provider_payloads": [{{"raw": "AZURE-{n}"}}]}}'::jsonb,
        60
    );
INSERT INTO public.kp_evidence (user_id, source, signal, context)
    VALUES ('{LEARNER}', 'quiz', 1, '{{"session_id": "{_id("51c", n)}"}}'::jsonb);
""" for n in ALL_GIVES)

# Real migrations 473 and 522.
# Set result_release_mode between 473 and 522 so 522's trg_course_release_mode_lock
# does not reject populating seeded already-submitted assignments.
RELEASE_SQL = (
    _sql("473_course_test_release_schema.sql")
    + f"""
UPDATE public.class_assignments SET result_release_mode =
    CASE WHEN id = '{_id("51a", IMMEDIATE)}' THEN 'immediate' ELSE 'teacher_release' END;
"""
    + "\n"
    + _sql("522_course_result_releases.sql")
    + f"""
INSERT INTO public.course_result_releases
    (assignment_id, item_id, student_id, level, level_rank, source, request_key)
VALUES
    ('{_id("51a", SCORE_ONLY)}', '{_id("51b", SCORE_ONLY)}', '{STUDENT}', 'score', 1, 'manual_class', 'rk-2'),
    ('{_id("51a", SCORE_CORR)}', '{_id("51b", SCORE_CORR)}', '{STUDENT}', 'score', 1, 'manual_class', 'rk-3a'),
    ('{_id("51a", SCORE_CORR)}', '{_id("51b", SCORE_CORR)}', '{STUDENT}', 'score_correctness', 2, 'manual_class', 'rk-3b'),
    ('{_id("51a", FULL_BEFORE_DUE)}', '{_id("51b", FULL_BEFORE_DUE)}', '{STUDENT}', 'full', 3, 'manual_class', 'rk-4'),
    ('{_id("51a", FULL_ALL_SUBMITTED)}', '{_id("51b", FULL_ALL_SUBMITTED)}', '{STUDENT}', 'full', 3, 'manual_class', 'rk-5'),
    ('{_id("51a", FULL_AFTER_DUE)}', '{_id("51b", FULL_AFTER_DUE)}', '{STUDENT}', 'full', 3, 'manual_class', 'rk-6');
"""
)


@pytest.fixture
def pg():
    gen = pg_database(PREREQ_SQL + REAL_COURSE_SQL + SEED_SQL)
    url, run = next(gen)
    try:
        yield make_engine(url), run
    finally:
        gen.close()


def _export(engine) -> dict[str, list[dict]]:
    data, _skipped = asyncio.run(ex.collect_rows(engine, LEARNER, now=NOW))
    ex.filter_allowed_columns_for_export(data)
    return data


def _rows(data: dict[str, list[dict]], n: str) -> dict[str, dict]:
    item, session = _id("51b", n), _id("51c", n)
    return {
        "item": next(r for r in data["class_assignment_items.student_id"] if str(r["id"]) == item),
        "session": next(r for r in data["quiz_sessions.user_id"] if str(r["id"]) == session),
        "attempt": next(r for r in data["quiz_attempts.user_id"] if str(r["session_id"]) == session),
        "word": next(r for r in data["quiz_word_stats.user_id"] if str(r["last_session_id"]) == session),
        "section": next(r for r in data["course_section_submissions.user_id"]
                        if str(r["class_assignment_item_id"]) == item),
        "writing": next(r for r in data["course_writing_submissions.user_id"]
                        if str(r["class_assignment_item_id"]) == item),
        "pron": next(r for r in data["course_pronunciation_submissions.user_id"]
                     if str(r["class_assignment_item_id"]) == item),
        "evidence": next(r for r in data["kp_evidence.user_id"] if r["id"] == int(n)),
    }


OVERALL_SCORE = ("score", "passed_at")


@pytest.mark.parametrize("give", [SEALED, UNSUBMITTED_TEACHER])
def test_unreleased_or_unsubmitted_test_hides_scores_sections_correctness_answers_and_kp(pg, give):
    engine, run = pg
    run(RELEASE_SQL)
    r = _rows(_export(engine), give)

    assert all(r["item"][c] is None for c in ("score", "mastery", "passed_at"))
    assert r["item"]["withheld_until_released"] is True

    assert all(r["section"][c] is None for c in ("score", "correct", "total", "answer_key", "content_snapshot"))
    assert r["section"]["answers"] == {"q1": f"learner-ans-{give}"}

    assert r["writing"]["clean"] is None and r["writing"]["graded_at"] is None
    witem = r["writing"]["items"][0]
    assert witem["answer"] == f"my sentence {give}"
    for k in ("ok", "status", "score", "corrected", "issues", "explain", "feedback", "key_sha"):
        assert k not in witem
    assert "model" not in r["writing"]

    assert all(r["pron"][c] is None for c in (
        "pronunciation_score", "accuracy_score", "fluency_score", "completeness_score", "graded_at",
    ))
    assert "client_id" not in r["pron"]
    assert r["pron"]["results"] == {
        "exercise_title": f"Shadow {give}",
        "sentences": [{"id": "s1", "order": 1, "text": f"Read aloud {give}"}],
    }

    assert r["session"]["total_correct"] is None and r["session"]["accuracy"] is None
    assert r["attempt"]["is_correct"] is None and r["attempt"]["answer_given"] == f"my-choice-{give}"
    assert r["word"]["correct_count"] is None and r["word"]["status"] is None
    assert "signal" not in r["evidence"] and r["evidence"]["withheld_until_released"] is True


def test_score_only_shows_overall_score_and_hides_sections_correctness_and_answers(pg):
    engine, run = pg
    run(RELEASE_SQL)
    r = _rows(_export(engine), SCORE_ONLY)

    assert all(r["item"][c] is not None for c in OVERALL_SCORE)
    assert r["item"]["mastery"] is None and r["item"]["withheld_until_released"] is True

    assert all(r["section"][c] is None for c in ("score", "correct", "total", "answer_key", "content_snapshot"))
    assert r["section"]["answers"] == {"q1": f"learner-ans-{SCORE_ONLY}"}
    assert r["writing"]["clean"] is None
    assert "ok" not in r["writing"]["items"][0] and "corrected" not in r["writing"]["items"][0]
    assert r["pron"]["pronunciation_score"] is None
    assert "batch_summaries" not in r["pron"]["results"]
    assert r["session"]["total_correct"] is None and r["attempt"]["is_correct"] is None
    assert r["word"]["correct_count"] is None and "signal" not in r["evidence"]


def test_score_correctness_and_full_before_due_keep_answers_and_corrections_sealed(pg):
    engine, run = pg
    run(RELEASE_SQL)
    data = _export(engine)
    for give in (SCORE_CORR, FULL_BEFORE_DUE):
        r = _rows(data, give)
        assert r["item"]["score"] is not None and r["item"]["mastery"] is not None
        assert r["section"]["correct"] == 9 and r["section"]["total"] == 10
        assert r["section"]["answer_key"] is None and r["section"]["content_snapshot"] is None
        assert r["section"]["withheld_until_released"] is True
        witem = r["writing"]["items"][0]
        assert r["writing"]["clean"] == 1 and witem["ok"] is True
        for k in ("corrected", "issues", "explain", "feedback", "key_sha"):
            assert k not in witem
        assert r["pron"]["pronunciation_score"] == pytest.approx(88.5)
        assert "provider_payloads" not in r["pron"]["results"]
        assert r["session"]["total_correct"] == 18 and r["attempt"]["is_correct"] is True
        assert r["evidence"]["signal"] == 1


@pytest.mark.parametrize("give", [FULL_ALL_SUBMITTED, FULL_AFTER_DUE, IMMEDIATE])
def test_open_full_and_immediate_tests_export_whole_without_internal_metadata(pg, give):
    engine, run = pg
    run(RELEASE_SQL)
    r = _rows(_export(engine), give)
    assert r["item"]["score"] is not None and r["item"]["mastery"] is not None
    assert r["section"]["correct"] == 9 and r["section"]["answer_key"] is not None
    assert r["section"]["content_snapshot"] is not None
    witem = r["writing"]["items"][0]
    assert witem["corrected"] == f"CORR-{give}" and "key_sha" not in witem
    assert "model" not in r["writing"]
    assert r["pron"]["pronunciation_score"] == pytest.approx(88.5)
    assert "provider_payloads" not in r["pron"]["results"]
    assert not any("withheld_until_released" in row for row in r.values())


def _untied_sql(n: str) -> str:
    """The learner's rows on give ``n``'s bank, no longer tied to the give."""
    return f"""
INSERT INTO public.quiz_sessions VALUES
    ('{_id("53c", n)}', '{LEARNER}', '{_bank(n)}', NULL, 17, 3, 0.85, 6, 0);
INSERT INTO public.quiz_attempts (user_id, session_id, is_correct, answer_given)
    VALUES ('{LEARNER}', '{_id("53c", n)}', true, 'untied-choice');
UPDATE public.course_section_submissions SET class_assignment_item_id = NULL
 WHERE class_assignment_item_id = '{_id("51b", n)}';
UPDATE public.course_writing_submissions SET class_assignment_item_id = NULL
 WHERE class_assignment_item_id = '{_id("51b", n)}';
UPDATE public.course_pronunciation_submissions SET class_assignment_item_id = NULL
 WHERE class_assignment_item_id = '{_id("51b", n)}';
"""


def _untied_rows(data: dict[str, list[dict]], n: str) -> dict[str, dict]:
    sid = _id("53c", n)
    out = {
        "session": next(r for r in data["quiz_sessions.user_id"] if str(r["id"]) == sid),
        "attempt": next(r for r in data["quiz_attempts.user_id"] if str(r["session_id"]) == sid),
    }
    for name in ("section", "writing", "pronunciation"):
        out[name] = next(r for r in data[f"course_{name}_submissions.user_id"]
                         if r["class_assignment_item_id"] is None and str(r["bank_id"]) == _bank(n))
    return out


@pytest.mark.parametrize("give", [SEALED, SCORE_ONLY])
def test_rows_tied_to_no_give_follow_the_sealed_test_of_their_bank(pg, give):
    engine, run = pg
    run(RELEASE_SQL + _untied_sql(give))
    r = _untied_rows(_export(engine), give)
    assert all(row["withheld_until_released"] is True for row in r.values())
    assert r["session"]["total_correct"] is None and r["session"]["accuracy"] is None
    assert r["attempt"]["is_correct"] is None and r["attempt"]["answer_given"] == "untied-choice"
    assert all(r["section"][c] is None for c in ("score", "correct", "answer_key", "content_snapshot"))
    assert r["section"]["answers"] == {"q1": f"learner-ans-{give}"}
    assert r["writing"]["clean"] is None and "corrected" not in r["writing"]["items"][0]
    assert r["pronunciation"]["pronunciation_score"] is None


def test_rows_tied_to_no_give_keep_answers_sealed_before_the_due_date(pg):
    engine, run = pg
    run(RELEASE_SQL + _untied_sql(FULL_BEFORE_DUE))
    r = _untied_rows(_export(engine), FULL_BEFORE_DUE)
    assert r["session"]["total_correct"] == 17 and r["attempt"]["is_correct"] is True
    assert r["section"]["correct"] == 9 and r["section"]["answer_key"] is None
    assert r["writing"]["clean"] == 1 and "corrected" not in r["writing"]["items"][0]


@pytest.mark.parametrize("give", [FULL_AFTER_DUE, IMMEDIATE])
def test_rows_tied_to_no_give_stay_whole_on_an_open_bank(pg, give):
    engine, run = pg
    run(RELEASE_SQL + _untied_sql(give))
    r = _untied_rows(_export(engine), give)
    assert not any("withheld_until_released" in row for row in r.values())
    assert r["session"]["total_correct"] == 17 and r["section"]["answer_key"] is not None
    assert r["writing"]["items"][0]["corrected"] == f"CORR-{give}"


def test_a_released_give_stays_whole_beside_an_untied_row_elsewhere(pg):
    """The bank rule reaches only rows without a give."""
    engine, run = pg
    run(RELEASE_SQL + _untied_sql(SEALED))
    r = _rows(_export(engine), FULL_AFTER_DUE)
    assert r["session"]["total_correct"] == 18 and r["section"]["correct"] == 9


def test_the_assignment_rows_and_internal_release_cols_stay_out_of_export(pg):
    engine, run = pg
    run(RELEASE_SQL)
    data = _export(engine)
    assert not [key for key in data if key.startswith("class_assignments")]
    assert "Bài thử" not in json.dumps(data, default=str, ensure_ascii=False)
    for rel in data.get("course_result_releases.student_id", []):
        assert "released_by" not in rel and "request_key" not in rel


def test_before_migration_473_the_export_keeps_results_and_strips_internal_cols(pg):
    engine, _run = pg
    data = _export(engine)
    for give in ALL_GIVES:
        r = _rows(data, give)
        assert r["item"]["score"] is not None and r["section"]["answer_key"] is not None
        assert "model" not in r["writing"]
        assert "provider_payloads" not in r["pron"]["results"]
