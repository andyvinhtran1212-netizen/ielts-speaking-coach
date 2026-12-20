"""LIS-ANSWER-FORMS-RULES-1 (D-376, backlog 356): Listening accepts more written forms.

Same flag and same extra branch as 348 (``number_forms``), marked
``"answer_forms"`` on every graded row. Every rule is read from the KEY's
shape; the old rules always run first; Reading and pinned response_policy rows
are unchanged; a re-check or regrade replays each attempt's own rules.
"""

from __future__ import annotations

import json
from copy import deepcopy

import pytest

from routers import listening as L
from routers import reading_student
from services import listening_test_grader as grader
from test_listening_answer_number_forms import (
    ATTEMPT_ID, _fixture_keys, _RegradeDB,
)


def _new(user, expected, alternatives=(), word_limit=None):
    return grader.answer_matches(user, expected, list(alternatives), number_forms=True,
                                 answer_forms=True, word_limit=word_limit)


def _old(user, expected, alternatives=()):
    return grader.answer_matches(user, expected, list(alternatives))


ACCEPTED = [
    # 1 time: H:MM key accepts H.MM and a leading zero
    ("7.00", "7:00"), ("7.30", "7:30"), ("07.30", "7:30"), ("19.45", "19:45"),
    ("07:30", "7:30"),
    # 2 am/pm
    ("9pm", "9 p.m."), ("9 pm", "9 p.m."), ("9 p.m", "9 p.m."), ("9 p.m.", "9pm"),
    ("10am", "10 a.m."), ("10 a m", "10am"),
    # 3 titles
    ("Mr Smith", "Mr. Smith"), ("Dr. Brown", "Dr Brown"), ("St Mary's", "St. Mary's"),
    ("Mrs. Jones", "Mrs Jones"), ("Ms Lee", "Ms. Lee"),
    # 4 months
    ("Jan", "January"), ("Sept", "September"), ("Sep.", "September"), ("Dec", "December"),
    ("15 Jan", "15 January"),
    # 5 dates
    ("January 15", "15 January"), ("15th January", "15 January"), ("Jan 3rd", "3 January"),
    ("the 15th of January", "15 January", ["the 15th of January"]),
    # 6 money
    ("$4.50", "4.50 dollars"), ("£15", "15 pounds"), ("€20", "20 euros"),
    ("50p", "50 pence"), ("£1", "1 pound"),
    # 7 units
    ("5km", "5 km"), ("60 kms", "60 km"), ("3kg", "3 kg"), ("10 kgs", "10kg"), ("250ml", "250 ml"),
    # 8 hyphens
    ("car-park", "car park"), ("car park", "car-park"), ("part-time", "part time"),
    # 9 combined with 348
    ("January fifteenth", "15 January"), ("fifteen km", "15km"), ("7.30pm", "7:30 p.m."),
    ("fifteen pounds", "£15", ["15 pounds"]),
]


@pytest.mark.parametrize("case", ACCEPTED, ids=lambda c: f"{c[0]}={c[1]}")
def test_accepted(case):
    user, expected, *alts = case
    assert _new(user, expected, alts[0] if alts else []) is True


REJECTED = [
    ("7.3", "7:30"),                # minutes need two digits
    ("7:30", "7.30"),               # a dot key may be a price: no reverse rule
    ("9 a.m.", "9 p.m."), ("9", "9 p.m."), ("9am", "9pm"),
    ("Ms Smith", "Mrs Smith"), ("Street", "St"), ("Saint Mary's", "St Mary's"),
    ("January Smith", "Jan Smith"), ("Mon", "Monday"), ("Monday", "Mon"),
    ("15 February", "15 January"), ("16 January", "15 January"),
    ("£15", "15 dollars"), ("$4.50", "4.50 euros"), ("50p", "50 cents"), ("£15", "15 pence"),
    ("1.5", "1,5"), ("1,5", "1.5"),
    ("carpark", "car park"), ("car park", "carpark"),
    ("5 miles", "5 km"), ("5 m", "5 km"),
    ("half past seven", "7:30"),
]


@pytest.mark.parametrize("case", REJECTED, ids=lambda c: f"{c[0]}!={c[1]}")
def test_rejected(case):
    user, expected, *alts = case
    assert _new(user, expected, alts[0] if alts else []) is False


def test_one_word_question_keeps_hyphen_and_space_apart():
    assert _new("car park", "car-park", word_limit=1) is False
    assert _new("car-park", "car-park", word_limit=1) is True  # old rule
    assert _new("car park", "car-park", word_limit=2) is True


def test_flag_off_is_the_old_matcher():
    for user, expected, *alts in ACCEPTED + REJECTED:
        alternatives = alts[0] if alts else []
        assert grader.answer_matches(user, expected, list(alternatives)) == _old(user, expected, alternatives)
    assert _old("7.30", "7:30") is False and _old("car-park", "car park") is False


def test_no_answer_that_was_right_becomes_wrong_on_the_fixture_keys():
    keys = _fixture_keys()
    probes = {probe for answer, alts in keys for probe in (answer, *alts)}
    for answer, alts in keys:
        for probe in probes:
            if _old(probe, answer, alts):
                assert _new(probe, answer, alts), (probe, answer, alts)


def test_reading_keeps_the_old_matcher():
    for user, expected in (("7.30", "7:30"), ("car-park", "car park"), ("£15", "15 pounds")):
        row = {"q_num": 1, "question_type": "sentence_completion",
               "answer": {"answer": expected, "alternatives": []}}
        assert reading_student._grade_one(row, user)["correct"] is False


def test_pinned_response_policy_ignores_answer_forms():
    policy = {"version": 1, "policy_id": "synthetic/v1", "kind": "literal", "accepted_answers": ["7:30"],
              "settings": {},
              "provenance": {"source_item_id": "synthetic", "source_sha256": "a" * 64, "item_revision": "v1",
                             "reviewer": "synthetic-reviewer", "review_status": "ACCEPTED"}}
    ak = {"q_num": 1, "answer": "7:30", "template_kind": "form_completion", "response_policy": policy}
    assert grader.check_answer(ak, "7.30", number_forms=True, answer_forms=True)[0] is False


def test_keep_change_gets_the_forms_too():
    ak = {"q_num": 1, "answer": "7:30", "alternatives": [], "template_kind": "keep_change",
          "keep_change_action": "CHANGE", "printed_value": "6:30"}
    assert grader.check_answer(ak, "CHANGE: 7.30", number_forms=True, answer_forms=True)[0] is True
    assert grader.check_answer(ak, "CHANGE: 7.30")[0] is False


# ── grade_attempt marks, flag-off identity, word_limit from the key ────────

_KEY = [
    {"q_num": 1, "answer": "7:30", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 2, "answer": "car park", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 3, "answer": "15", "alternatives": [], "template_kind": "form_completion"},
]
_ANSWERS = [{"q_num": 1, "user_answer": "7.30"}, {"q_num": 2, "user_answer": "car-park"},
            {"q_num": 3, "user_answer": "fifteen"}]


def test_grading_details_marks_and_identity():
    off = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY))
    assert json.dumps(off, sort_keys=True) == json.dumps(
        grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY), number_forms=False, answer_forms=False),
        sort_keys=True)
    assert off["score"] == 0 and all("rules" not in r for r in off["per_question"])

    numbers_only = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY), number_forms=True)
    assert numbers_only["score"] == 1
    assert {tuple(r["rules"]) for r in numbers_only["per_question"]} == {("number_forms",)}

    both = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY), number_forms=True, answer_forms=True)
    assert both["score"] == 3
    assert {tuple(r["rules"]) for r in both["per_question"]} == {("number_forms", "answer_forms")}


def test_collect_answer_key_carries_word_limit_only_when_authored():
    rows = [{"payload": {"template_kind": "form_completion",
                         "questions": [{"q_num": 1, "word_limit": 1}, {"q_num": 2}],
                         "answers": [{"q_num": 1, "answer": "car-park"}, {"q_num": 2, "answer": "x"}]}}]
    key = grader.collect_answer_key(rows)
    assert key[0]["word_limit"] == 1 and "word_limit" not in key[1]
    graded = grader.grade_attempt([{"q_num": 1, "user_answer": "car park"}], key,
                                  number_forms=True, answer_forms=True)
    assert graded["per_question"][0]["correct"] is False


# ── re-check and regrade replay each attempt's own rules ───────────────────

def _attempt(rules):
    row = {"q_num": 1, "correct": False, "user_answer": "7.3", "expected": "7:30"}
    if rules is not None:
        row["rules"] = rules
    return {"id": ATTEMPT_ID, "test_id": "t-uuid", "user_id": "U1", "status": "submitted",
            "scoring_policy": "diagnostic", "grading_details": [row]}


@pytest.fixture
def recheck_key(monkeypatch):
    key = [{"q_num": 1, "answer": "7:30", "alternatives": [], "template_kind": "form_completion"}]
    monkeypatch.setattr(L, "_listening_answer_key_for_attempt", lambda *_a, **_k: deepcopy(key))


@pytest.mark.parametrize("flag", [True, False])
@pytest.mark.parametrize("rules,correct", [
    (None, False), (["number_forms"], False), (["number_forms", "answer_forms"], True)])
def test_recheck_replays_the_rows_rules(monkeypatch, recheck_key, flag, rules, correct):
    monkeypatch.setattr(L.settings, "LISTENING_ANSWER_NUMBER_FORMS_ENABLED", flag)
    assert L._recheck_listening_answer(_attempt(rules), 1, "7.30") == {"q_num": 1, "correct": correct}


@pytest.mark.parametrize("rules,argv,score", [
    (None, [], 0),
    (["number_forms"], [], 0),
    (["number_forms", "answer_forms"], [], 1),
    (None, ["--number-forms"], 1),
])
def test_regrade_replays_the_attempts_rules(monkeypatch, capsys, rules, argv, score):
    from scripts import regrade_listening_attempts as script
    db = _RegradeDB()
    row = db.rows["listening_test_attempts"][0]
    row["answers"] = [{"q_num": 1, "user_answer": "7.30"}]
    row["grading_details"] = [dict({"q_num": 1, "correct": False}, **({"rules": rules} if rules else {}))]
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: [
        {"q_num": 1, "answer": "7:30", "alternatives": [], "template_kind": "form_completion"}])
    monkeypatch.setattr("sys.argv", ["regrade", "--attempt", ATTEMPT_ID, *argv])
    script.main()
    assert f"0 → {score}" in capsys.readouterr().out
    assert db.updates == []
