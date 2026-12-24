"""LIS-ANSWER-FORMS-RULES-2: phone digits, percent, money keys, unit names, clock, full dates.

Same flag as 348 / 356, marked ``"answer_forms_2"`` so an attempt marked with
level 1 is always re-checked and regraded with level 1. Practice only.
"""

from __future__ import annotations

from copy import deepcopy

import pytest

from routers import listening as L
from services import listening_test_grader as grader
from test_listening_answer_forms_rules import ACCEPTED as LEVEL_1_ACCEPTED, REJECTED as LEVEL_1_REJECTED
from test_listening_answer_number_forms import ATTEMPT_ID, _fixture_keys, _RegradeDB


def _match(user, key, level=2, word_limit=None, alternatives=()):
    return grader.answer_matches(user, key, list(alternatives), number_forms=True,
                                 answer_forms=level, word_limit=word_limit)


ACCEPTED = [
    # 9 phone / reference numbers
    ("07700924168", "07700 924168"), ("07700 924168", "07700924168"),
    ("07700-924-168", "07700 924168"), ("0412665903", "0412 665 903"),
    ("204 5789", "2045789"), ("+44 7700 924168", "+447700924168"),
    # 10 percent
    ("20%", "20 percent"), ("20 percent", "20%"), ("20 per cent", "20%"),
    ("20 percent", "20 per cent"), ("twenty percent", "20%"), ("12.5 %", "12.5 percent"),
    ("one per cent", "1%"), ("One per cent", "1 percent"), ("1%", "one per cent"),
    ("1 percent", "one per cent"), ("one per cent", "one percent"), ("one percent", "one per cent"),
    ("twenty-one per cent", "21%"), ("one hundred per cent", "100%"),
    # 11 money symbol in the key
    ("15 pounds", "£15"), ("fifteen pounds", "£15"), ("4.50 dollars", "$4.50"),
    ("1500 pounds", "£1,500"), ("70 pence", "70p"),
    # 12 unit names
    ("5 kilometres", "5 km"), ("5km", "5 kilometres"), ("5 kilometers", "5 kilometres"),
    ("5 kilos", "5 kg"), ("5kg", "5 kilograms"), ("250 millilitres", "250ml"), ("10 metres", "10m"),
    # 13 clock next to am / pm
    ("9.00 am", "9 am"), ("9am", "9:00 a.m."), ("7:30pm", "7.30 pm"), ("09:30 am", "9.30 am"),
    # 14 full dates
    ("January 15, 2024", "15 January 2024"), ("15th Jan 2024", "15 January 2024"),
    ("Monday, 15 January", "Monday 15 January"), ("Monday January 15th", "Monday 15 January"),
    ("15 January", "15th of January"),
]


@pytest.mark.parametrize("user,key", ACCEPTED)
def test_level_2_accepts_what_level_1_missed(user, key):
    assert _match(user, key) is True
    assert _match(user, key, level=1) is False


REJECTED = [
    ("07700 924186", "07700 924168"), ("7700924168", "07700 924168"),
    ("19902000", "1990-2000"), ("1501 2024", "15-01-2024"), ("12 34", "1234"),
    ("20", "20 percent"), ("25%", "20 percent"),
    ("one", "1 percent"), ("one per cent", "2%"), ("one per cent", "21%"), ("one per person", "1%"),
    ("15 dollars", "£15"), ("15 pounds", "$15"), ("70 pounds", "70p"),
    ("5 miles", "5 km"), ("5 metres", "5 km"), ("5 grams", "5 kg"), ("5 minutes", "5 m"),
    ("9 pm", "9.00 am"), ("9.30 am", "9 am"), ("7:30", "7.30"), ("7.30", "7.30 pm"),
    ("January 15, 2023", "15 January 2024"), ("15 January", "15 January 2024"),
    ("Tuesday 15 January", "Monday 15 January"), ("15 January", "Monday 15 January"),
    ("32 January 2024", "15 January 2024"),
    ("carpark", "car park"), ("1,5", "1.5"), ("Mon", "Monday"),
]


@pytest.mark.parametrize("user,key", REJECTED)
def test_level_2_still_rejects(user, key):
    assert _match(user, key) is False


@pytest.mark.parametrize("user,word_limit,correct", [
    ("15th of January", 2, True), ("15th of January", 1, False), ("15th of January", None, False),
    ("January the 15th", 2, True), ("the 15th of January", 3, True), ("the 15th of January", 2, False),
    # Only where English puts them, even with room to spare.
    ("15 of of January", 5, False), ("January 15 of", 5, False),
    ("the January 15", 5, False), ("January of 15", 5, False),
])
def test_of_and_the_in_a_date_need_a_known_word_limit_with_room(user, word_limit, correct):
    assert _match(user, "15 January", word_limit=word_limit) is correct


def test_per_cent_is_two_words_on_a_one_word_question():
    assert _match("20 per cent", "20%", word_limit=1) is False
    assert _match("20 percent", "20%", word_limit=1) is True
    assert _match("20 percent", "20 per cent", word_limit=1) is True
    assert _match("one per cent", "1%", word_limit=1) is False
    assert _match("one percent", "one per cent", word_limit=1) is True


def test_level_1_cases_keep_their_result_at_level_2():
    for user, key, *alts in LEVEL_1_ACCEPTED:
        assert _match(user, key, alternatives=alts[0] if alts else ()) is True, (user, key)
    for user, key, *_ in LEVEL_1_REJECTED:
        assert _match(user, key) is False, (user, key)


def test_no_answer_that_was_right_becomes_wrong_and_no_two_fixture_keys_merge():
    """On the real fixture papers level 2 only adds matches, and the only keys
    it lets stand for one another are ones a teacher would also call equal."""
    keys = _fixture_keys()
    probes = {probe for answer, alts in keys for probe in (answer, *alts)}
    added = set()
    for answer, alts in keys:
        for probe in probes:
            old = _match(probe, answer, level=1, alternatives=alts)
            new = _match(probe, answer, alternatives=alts)
            assert new or not old, (probe, answer, alts)
            if new and not old:
                added.add((probe, answer))
    assert added == set()


# ── marks and replay ───────────────────────────────────────────────────────

_KEY = [{"q_num": 1, "answer": "07700 924168", "alternatives": [], "template_kind": "form_completion"}]
_TYPED = [{"q_num": 1, "user_answer": "07700924168"}]
_L1 = ["number_forms", "answer_forms"]
_L2 = [*_L1, "answer_forms_2"]


@pytest.mark.parametrize("level,rules,score", [(1, _L1, 0), (True, _L1, 0), (2, _L2, 1)])
def test_each_level_leaves_its_own_mark(level, rules, score):
    graded = grader.grade_attempt(deepcopy(_TYPED), deepcopy(_KEY), number_forms=True, answer_forms=level)
    assert graded["score"] == score and graded["per_question"][0]["rules"] == rules
    replay = grader.row_rule_flags(graded["per_question"][0])
    assert grader.check_answer(_KEY[0], "07700924168", **replay)[0] is bool(score)


def test_new_gradings_use_the_latest_level_except_in_a_mock():
    assert grader.answer_forms_allowed({}) == grader.ANSWER_FORMS_LATEST == 2
    assert not grader.answer_forms_allowed({"sitting_id": "sit-1"})


@pytest.mark.parametrize("rules,correct", [(None, False), (_L1, False), (_L2, True)])
def test_recheck_and_regrade_keep_an_attempts_own_level(monkeypatch, capsys, rules, correct):
    row = {"q_num": 1, "correct": False, "user_answer": "x", **({"rules": rules} if rules else {})}
    monkeypatch.setattr(L, "_listening_answer_key_for_attempt", lambda *_a, **_k: deepcopy(_KEY))
    attempt = {"id": ATTEMPT_ID, "scoring_policy": "diagnostic", "grading_details": [row]}
    assert L._recheck_listening_answer(attempt, 1, "07700924168")["correct"] is correct

    from scripts import regrade_listening_attempts as script
    db = _RegradeDB()
    db.rows["listening_test_attempts"][0].update(answers=deepcopy(_TYPED), grading_details=[row])
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: deepcopy(_KEY))
    monkeypatch.setattr("sys.argv", ["regrade", "--attempt", ATTEMPT_ID])
    script.main()
    assert f"0 → {int(correct)}" in capsys.readouterr().out
    assert db.updates == []
