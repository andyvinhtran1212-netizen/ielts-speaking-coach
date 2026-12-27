"""Item 419 (READING-EXPLANATION-DISPLAY-CLEAN-1, D-453): learner-facing Reading
explanations no longer show the internal English tags "(out-of-scope)",
"(lexical-overlap)", "(half-correct)" or SQL-style ''…'' quotes.

This is a display mask: every learner response is cleaned, while the stored
explanation (reading_questions, grading_details) keeps the original. The
three paths are the light check (/vocab and /skill), the full-test submit
response, and the post-submit review.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from routers.reading_student import _learner_explanation
from tests.test_reading_l1 import _AUTH, _USER, _client
from tests.test_reading_live_route_integration import _legacy_practice_db
from tests.test_reading_review import (
    _ATTEMPT_ID,
    _PASSAGES,
    _SUBMITTED_ATTEMPT,
    _TEST_ROW,
    _db,
)
from explanation_rows_fake import paper_without_explanations  # noqa: F401

# /reading/vocab/the-olympic-games question 6 on staging (Thanh tra, 21/12).
OLYMPIC_Q6 = (
    "Đáp án B đúng vì đoạn 3 nói năm vòng ''stand for the five continents of the world joined together''. "
    "A (five famous athletes) sai (lexical-overlap). C (out-of-scope). D (out-of-scope)."
)
OLYMPIC_Q6_CLEAN = (
    "Đáp án B đúng vì đoạn 3 nói năm vòng “stand for the five continents of the world joined together”. "
    "A (five famous athletes) sai (bẫy trùng từ). C (ngoài phạm vi bài). D (ngoài phạm vi bài)."
)


# ── The pure function ────────────────────────────────────────────────────

def test_olympic_games_question_6_reads_in_vietnamese_without_doubled_quotes():
    out = _learner_explanation(OLYMPIC_Q6)
    assert out == OLYMPIC_Q6_CLEAN
    assert "''" not in out and "(out-of-scope)" not in out and "(lexical-overlap)" not in out


def test_half_correct_tag():
    assert _learner_explanation("C (half-correct).") == "C (chỉ đúng một nửa)."


@pytest.mark.parametrize("text", [
    "John's school is near the river.",
    "Don't pick A: the passage says 'rarely'.",
    "A (five famous athletes) is wrong.",
    "Unknown tag (paraphrase-trap) stays.",
    "(Out-of-scope) in another case stays.",
    "An empty pair '' stays.",
])
def test_text_without_a_known_tag_or_doubled_quote_is_unchanged(text):
    assert _learner_explanation(text) == text


@pytest.mark.parametrize("value", [None, ""])
def test_none_and_empty_come_back_as_they_are(value):
    assert _learner_explanation(value) is value


def test_doubled_quotes_need_both_ends_and_do_not_span_lines():
    assert _learner_explanation("one ''end only") == "one ''end only"
    assert _learner_explanation("''a\nb''") == "''a\nb''"
    assert _learner_explanation("''John's dog'' ran") == "“John's dog” ran"


# ── Path 1: light check (/vocab and /skill) ──────────────────────────────

def _check_db(explanation):
    mock_db = MagicMock()
    chain = mock_db.table.return_value.select.return_value
    chain.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = \
        MagicMock(data=[{"id": "pid"}])
    chain.eq.return_value.execute.return_value = MagicMock(data=[
        {"q_num": 6, "answer": {"answer": "B", "alternatives": []}, "question_type": "mcq_single",
         "explanation": explanation, "skill_tag": "detail"},
    ])
    return mock_db


@pytest.mark.parametrize("kind", ["vocab", "skill"])
def test_check_returns_the_learner_text(kind):
    mock_db = _check_db(OLYMPIC_Q6)
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", mock_db):
        r = _client().post(f"/api/reading/{kind}/the-olympic-games/check", headers=_AUTH,
                           json={"answers": [{"q_num": 6, "user_answer": "B"}]})
    assert r.status_code == 200, r.text
    assert r.json()["results"][0]["explanation"] == OLYMPIC_Q6_CLEAN
    # The check writes nothing.
    assert not mock_db.table.return_value.update.called
    assert not mock_db.table.return_value.insert.called


def test_detail_before_checking_still_has_no_explanation():
    mock_db = MagicMock()
    chain = mock_db.table.return_value.select.return_value
    chain.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = \
        MagicMock(data=[{"id": "pid", "slug": "the-olympic-games", "title": "T", "body_markdown": "b",
                         "glossary": []}])
    chain.eq.return_value.order.return_value.execute.return_value = \
        MagicMock(data=[{"q_num": 6, "question_type": "mcq_single", "prompt": "p", "payload": {},
                         "skill_tag": "detail", "sub_skill": None, "order_num": 6}])
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", mock_db):
        r = _client().get("/api/reading/vocab/the-olympic-games", headers=_AUTH)
    assert r.status_code == 200
    assert all("explanation" not in q for q in r.json()["questions"])
    assert "out-of-scope" not in r.text and "ngoài phạm vi" not in r.text


# ── Path 2: full-test submit ─────────────────────────────────────────────

def test_submit_response_is_cleaned_but_grading_details_keep_the_original():
    started_at = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
    mock_db = _legacy_practice_db()
    attempt_row = {"id": "attempt-uuid", "user_id": _USER["id"], "test_id": "test-uuid",
                   "status": "in_progress", "started_at": started_at,
                   "resume_expires_at": "2099-01-01T00:00:00+00:00", "answers": []}
    mock_db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.side_effect = [
        MagicMock(data=[attempt_row]), MagicMock(data=[attempt_row]),
        MagicMock(data=[{"id": "test-uuid", "test_id": "INT-LIVE-001", "time_limit_minutes": 60,
                         "module": "academic"}]),
    ]
    mock_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = \
        MagicMock(data=[{"id": "p1", "passage_order": 1}])
    mock_db.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(data=[
        {"q_num": 1, "answer": {"answer": "B", "alternatives": []}, "skill_tag": "detail",
         "explanation": OLYMPIC_Q6, "passage_id": "p1"},
        {"q_num": 2, "answer": {"answer": "cat", "alternatives": []}, "skill_tag": "scanning",
         "explanation": None, "passage_id": "p1"},
    ])
    mock_db.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[
        {"q_num": 1, "user_answer": "B"}, {"q_num": 2, "user_answer": "dog"},
    ])
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", mock_db):
        r = _client().post("/api/reading/test/attempts/attempt-uuid/submit", headers=_AUTH, json={"answers": []})
    assert r.status_code == 200, r.text
    per_q = {q["q_num"]: q for q in r.json()["per_question"]}
    assert per_q[1]["explanation"] == OLYMPIC_Q6_CLEAN
    assert per_q[2]["explanation"] is None
    # What is written to the attempt keeps the stored original.
    written = [c.args[0] for c in mock_db.table.return_value.update.call_args_list
               if c.args and isinstance(c.args[0], dict) and "grading_details" in c.args[0]]
    assert written, "submit must persist grading_details"
    stored = {g["q_num"]: g for g in written[-1]["grading_details"]}
    assert stored[1]["explanation"] == OLYMPIC_Q6


# ── Path 3: post-submit review ───────────────────────────────────────────

def _review(attempt, questions):
    db = _db({"reading_test_attempts": [attempt], "reading_tests": [_TEST_ROW],
              "reading_passages": _PASSAGES, "reading_questions": questions})
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        return _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)


def test_review_shows_the_learner_text_for_the_stored_snapshot():
    row = dict(_SUBMITTED_ATTEMPT["grading_details"][0], explanation=OLYMPIC_Q6)
    attempt = dict(_SUBMITTED_ATTEMPT, grading_details=[row])
    r = _review(attempt, [{"q_num": 1, "question_type": "mcq_single", "prompt": "p", "payload": {},
                           "explanation": "current", "passage_id": "p1"}])
    assert r.status_code == 200, r.text
    item = r.json()["review"][0]
    assert item["explanation"] == OLYMPIC_Q6_CLEAN
    assert "(out-of-scope)" not in r.text and "''" not in r.text
    # The stored snapshot is not touched by reading it.
    assert attempt["grading_details"][0]["explanation"] == OLYMPIC_Q6


def test_review_legacy_row_cleans_the_current_question_explanation():
    legacy = {k: v for k, v in _SUBMITTED_ATTEMPT["grading_details"][0].items() if k != "explanation"}
    r = _review(dict(_SUBMITTED_ATTEMPT, grading_details=[legacy]),
                [{"q_num": 1, "question_type": "mcq_single", "prompt": "p", "payload": {},
                  "explanation": "C (half-correct).", "passage_id": "p1"}])
    assert r.status_code == 200, r.text
    assert r.json()["review"][0]["explanation"] == "C (chỉ đúng một nửa)."
