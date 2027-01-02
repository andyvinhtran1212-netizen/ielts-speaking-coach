"""LIS-ANSWER-NUMBER-FORMS-1 (D-368, backlog 348): Listening "fifteen" = "15".

Design 1.1 (phuong-an-lis-answer-number-forms-20261220.md): an extra matching
branch behind ``number_forms``, tried after every old rule, Listening only.
Graded rows carry ``"rules": ["number_forms"]``; the review re-check follows
that mark, never the current flag, so old attempts keep the old rules.
"""

from __future__ import annotations

import glob
import json
from copy import deepcopy
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from routers import listening as L
from routers import reading_student
from services import listening_test_grader as grader
from services.listening_number_forms import canonical_numbers
from explanation_rows_fake import paper_without_explanations  # noqa: F401


def _new(user, expected, alternatives=()):
    return grader.answer_matches(user, expected, list(alternatives), number_forms=True)


def _old(user, expected, alternatives=()):
    return grader.answer_matches(user, expected, list(alternatives))


# ── the table: accepted ─────────────────────────────────────────────────────

ACCEPTED = [
    # cardinals
    ("fifteen", "15"),
    ("15", "fifteen"),
    ("twenty-five", "25"),
    ("twenty five", "25"),
    ("one hundred and five", "105"),
    ("one hundred five", "105"),
    ("a hundred", "100"),
    ("one hundred", "100"),
    ("a thousand", "1000"),
    ("zero", "0"),
    # thousands commas
    ("1,500", "1500"),
    ("one thousand five hundred", "1,500"),
    ("one million", "1,000,000"),
    ("1000000", "one million"),
    ("two thousand three hundred and forty-five", "2,345"),
    # ordinals (but not a lone "second")
    ("fifth", "5th"),
    ("twenty-first", "21st"),
    ("first", "1st"),
    ("twenty-second", "22nd"),
    ("3rd floor", "third floor"),
    # number + unit
    ("fifteen minutes", "15 minutes"),
    ("fifteen pounds", "15 pounds"),
    ("seven days", "7 days"),
    # years through cardinals
    ("two thousand and ten", "2010"),
    ("2010", "two thousand ten"),
    # "one" before a counted noun or alone
    ("one bedroom", "1 bedroom"),
    ("one", "1"),
    ("1 hour", "one hour"),
    # alternatives and Cambridge shorthand still expand
    ("fifteen", "fifteen / 15"),
    ("twelve", "dozen", ["12"]),
    ("20", "(about) twenty"),
]


@pytest.mark.parametrize("case", ACCEPTED, ids=lambda c: f"{c[0]}={c[1]}")
def test_accepted_with_number_forms(case):
    user, expected, *alts = case
    alternatives = alts[0] if alts else []
    assert _new(user, expected, alternatives) is True


# ── the table: NOT accepted ─────────────────────────────────────────────────

REJECTED = [
    ("second", "2nd"),          # a lone "second" is the unit of time
    ("2nd", "second"),
    ("second floor", "2nd floor"),
    ("7 Oaks", "Seven Oaks"),   # proper name, capitalised in the key
    ("7 ways", "Five Ways", ["Seven Ways"]),
    ("twenty ten", "2010"),     # year readings are ambiguous
    ("nineteen ninety", "1990"),
    ("7.30", "7:30"),           # times out of scope
    ("seven thirty", "7.30"),
    ("half past seven", "7:30"),
    ("15 pounds", "£15"),       # currency symbol out of scope
    ("half", "0.5"),            # fractions / decimals out of scope
    ("2/3", "two thirds"),
    ("2 thirds", "two thirds"),
    ("2 thirds", "two-thirds"),
    ("one 3rd", "one third"),
    ("the blue 1", "the blue one"),  # "one" as a pronoun
    ("no 1", "no one"),
    ("nought", "0"),
    ("oh", "0"),
    ("07", "seven"),            # leading zero = a code
    ("25", "2,5"),
    ("2.5", "2,5"),
    ("100s", "hundreds"),
    ("1500", "fifteen hundred"),
    ("12", "dozen"),
    ("fifteen", "16"),
]


@pytest.mark.parametrize("case", REJECTED, ids=lambda c: f"{c[0]}!={c[1]}")
def test_not_accepted_with_number_forms(case):
    user, expected, *alts = case
    alternatives = alts[0] if alts else []
    assert _new(user, expected, alternatives) is False


def test_pronoun_one_and_its_compounds_stay_text():
    for text in ("the blue one", "no one", "someone", "anyone", "one of them"):
        assert canonical_numbers(text) == text
    assert canonical_numbers("one bedroom") == "1 bedroom"
    assert canonical_numbers("two thirds") == "two thirds"
    assert canonical_numbers("two-thirds") == "two-thirds"
    assert canonical_numbers("hundreds") == "hundreds"


def test_a_capitalised_number_in_any_alternative_turns_the_rule_off():
    # Typing the name exactly still works through the old rule first.
    assert _new("Seven Oaks", "Seven Oaks") is True
    assert _new("seven oaks", "7 Oaks", ["Seven Oaks"]) is True  # old rule: alternative text
    assert _new("7 Oaks", "seven oaks", ["Seven Oaks"]) is False


# ── flag off = exactly the old matcher ──────────────────────────────────────

def test_flag_off_keeps_the_old_answers():
    for user, expected, *alts in ACCEPTED:
        alternatives = alts[0] if alts else []
        assert _old(user, expected, alternatives) == grader.answer_matches(
            user, expected, list(alternatives), number_forms=False)
    assert _old("fifteen", "15") is False


def _fixture_keys():
    root = Path(__file__).parent / "fixtures"
    keys = []

    def walk(node):
        if isinstance(node, dict):
            answer = node.get("answer")
            if isinstance(answer, str) and answer.strip():
                alts = [a for a in (node.get("alternatives") or []) if isinstance(a, str)]
                keys.append((answer, alts))
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    for path in sorted(glob.glob(str(root / "**" / "*.json"), recursive=True)):
        try:
            walk(json.loads(Path(path).read_text()))
        except (ValueError, UnicodeDecodeError):
            continue
    return keys


def test_no_answer_that_was_right_becomes_wrong_on_the_fixture_keys():
    keys = _fixture_keys()
    assert len(keys) > 100
    probes = {probe for answer, alts in keys for probe in (answer, *alts)}
    for answer, alts in keys:
        for probe in probes:
            if _old(probe, answer, alts):
                assert _new(probe, answer, alts), (probe, answer, alts)


# ── grade_attempt: marks, flag-off identity ─────────────────────────────────

_KEY = [
    {"q_num": 1, "answer": "15", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 2, "answer": "Seven Oaks", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 3, "answer": "B", "alternatives": [], "template_kind": "mcq_3option"},
    {"q_num": 4, "answer": "x", "scoring": "self_check", "template_kind": "form_completion"},
]
_ANSWERS = [
    {"q_num": 1, "user_answer": "fifteen"},
    {"q_num": 2, "user_answer": "7 Oaks"},
    {"q_num": 3, "user_answer": "B"},
    {"q_num": 4, "user_answer": "x"},
]


def test_flag_off_grading_details_are_byte_identical():
    default = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY))
    off = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY), number_forms=False)
    assert json.dumps(default, sort_keys=True) == json.dumps(off, sort_keys=True)
    assert all("rules" not in row for row in off["per_question"])
    assert off["score"] == 1


def test_flag_on_marks_every_row_and_only_adds_matches():
    on = grader.grade_attempt(deepcopy(_ANSWERS), deepcopy(_KEY), number_forms=True)
    assert [row["rules"] for row in on["per_question"]] == [["number_forms"]] * 4
    assert {row["q_num"]: row["correct"] for row in on["per_question"]} == {
        1: True, 2: False, 3: True, 4: None}
    assert on["score"] == 2


def test_pinned_response_policy_rows_ignore_number_forms():
    policy = {"version": 1, "policy_id": "synthetic/v1", "kind": "literal", "accepted_answers": ["15"],
              "settings": {},
              "provenance": {"source_item_id": "synthetic", "source_sha256": "a" * 64, "item_revision": "v1",
                             "reviewer": "synthetic-reviewer", "review_status": "ACCEPTED"}}
    ak = {"q_num": 1, "answer": "15", "template_kind": "form_completion", "response_policy": policy}
    assert grader.check_answer(ak, "15", number_forms=True)[0] is True
    assert grader.check_answer(ak, "fifteen", number_forms=True)[0] is False


# ── Reading and exam_service keep the old matcher ───────────────────────────

@pytest.mark.parametrize("user,expected", [("fifteen", "15"), ("twenty-first", "21st"), ("one hundred", "100")])
def test_reading_number_cases_stay_wrong(user, expected):
    row = {"q_num": 1, "question_type": "sentence_completion",
           "answer": {"answer": expected, "alternatives": []}}
    assert reading_student._grade_one(row, user)["correct"] is False


# ── re-check follows the attempt's mark, not the flag ───────────────────────

ATTEMPT_ID = "00000000-0000-4000-8000-000000000001"


def _attempt(marked: bool):
    row = {"q_num": 1, "correct": False, "user_answer": "fiften", "expected": "15"}
    if marked:
        row["rules"] = ["number_forms"]
    return {"id": ATTEMPT_ID, "test_id": "t-uuid", "user_id": "U1", "status": "submitted",
            "scoring_policy": "diagnostic", "grading_details": [row]}


@pytest.fixture
def recheck_key(monkeypatch):
    key = [{"q_num": 1, "answer": "15", "alternatives": [], "template_kind": "form_completion"}]
    monkeypatch.setattr(L, "_listening_answer_key_for_attempt", lambda *_a, **_k: deepcopy(key))


@pytest.mark.parametrize("flag", [True, False])
def test_old_attempt_rechecks_with_the_old_rules_whatever_the_flag(monkeypatch, recheck_key, flag):
    monkeypatch.setattr(L.settings, "LISTENING_ANSWER_NUMBER_FORMS_ENABLED", flag)
    assert L._recheck_listening_answer(_attempt(False), 1, "fifteen") == {"q_num": 1, "correct": False}
    assert L._recheck_listening_answer(_attempt(False), 1, "15") == {"q_num": 1, "correct": True}


@pytest.mark.parametrize("flag", [True, False])
def test_marked_attempt_rechecks_with_number_forms_whatever_the_flag(monkeypatch, recheck_key, flag):
    monkeypatch.setattr(L.settings, "LISTENING_ANSWER_NUMBER_FORMS_ENABLED", flag)
    assert L._recheck_listening_answer(_attempt(True), 1, "fifteen") == {"q_num": 1, "correct": True}


# ── regrade script: old rules unless --number-forms ─────────────────────────

class _RegradeQ:
    def __init__(self, db, table):
        self.db, self.table = db, table

    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def update(self, payload):
        self.db.updates.append((self.table, payload))
        return self
    def execute(self):
        data = self.db.rows.get(self.table, [])
        return type("R", (), {"data": deepcopy(data)})()


class _RegradeDB:
    def __init__(self):
        self.updates = []
        self.rows = {"listening_test_attempts": [{
            "id": ATTEMPT_ID, "user_id": "U1", "test_id": "t-uuid", "status": "submitted",
            "score": 0, "band_estimate": None, "sitting_id": None,
            "answers": [{"q_num": 1, "user_answer": "fifteen"}]}]}

    def table(self, name):
        return _RegradeQ(self, name)


@pytest.mark.parametrize("argv,score", [([], 0), (["--number-forms"], 1)])
def test_regrade_script_uses_old_rules_by_default(monkeypatch, capsys, argv, score):
    from scripts import regrade_listening_attempts as script
    db = _RegradeDB()
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: [
        {"q_num": 1, "answer": "15", "alternatives": [], "template_kind": "form_completion"}])
    monkeypatch.setattr("sys.argv", ["regrade", "--attempt", ATTEMPT_ID, *argv])
    script.main()
    out = capsys.readouterr().out
    assert f"0 → {score}" in out
    assert db.updates == []  # dry run by default: writes nothing


def _graded(answer, *, number_forms):
    from services import listening_test_grader as grader
    return grader.grade_attempt([{"q_num": 1, "user_answer": answer}], _REGRADE_KEY,
                                number_forms=number_forms)["per_question"]


_REGRADE_KEY = [{"q_num": 1, "answer": "15", "alternatives": [], "template_kind": "form_completion"}]


def test_routine_correction_keeps_each_attempts_stored_rule(monkeypatch, capsys):
    """HOLD on #3433: an answer-key correction run with no option must not take
    back what the new rule accepted, nor strip the rule mark."""
    from scripts import regrade_listening_attempts as script
    db = _RegradeDB()
    old = dict(db.rows["listening_test_attempts"][0], id="old-unmarked-attempt",
               grading_details=_graded("fifteen", number_forms=False))
    new = dict(old, id="new-marked-attempt", score=1,
               grading_details=_graded("fifteen", number_forms=True))
    mixed = dict(old, id="mixed-rules-attempt",
                 answers=[{"q_num": 1, "user_answer": "fifteen"}, {"q_num": 2, "user_answer": "x"}],
                 grading_details=[*_graded("fifteen", number_forms=True), {"q_num": 2, "correct": False}])
    assert new["grading_details"][0]["rules"] == ["number_forms"]
    db.rows["listening_test_attempts"] = [old, new, mixed]
    db.rows["listening_tests"] = [{"id": "t-uuid", "test_id": "T-CODE"}]
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: _REGRADE_KEY)
    monkeypatch.setattr("sys.argv", ["regrade", "--test", "T-CODE", "--commit"])
    script.main()
    out = capsys.readouterr().out

    # Both stored scores already match their own rule: nothing to write.
    assert db.updates == []
    assert "cần sửa: 0 · đã đúng: 2 · tổng: 2" in out
    # The mixed attempt cannot be replayed with one rule: skipped and named.
    assert "bỏ qua 1 bài" in out and "mixed-ru" in out


def test_number_forms_option_still_upgrades_old_attempts(monkeypatch, capsys):
    from scripts import regrade_listening_attempts as script
    db = _RegradeDB()
    db.rows["listening_test_attempts"][0]["grading_details"] = _graded("fifteen", number_forms=False)
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: _REGRADE_KEY)
    monkeypatch.setattr("sys.argv", ["regrade", "--attempt", ATTEMPT_ID, "--number-forms", "--commit"])
    script.main()
    attempt_writes = [p for t, p in db.updates if t == "listening_test_attempts"]
    assert attempt_writes and attempt_writes[0]["score"] == 1
    # With D-376 (item 356) the opt-in applies both new rules.
    assert attempt_writes[0]["grading_details"][0]["rules"] == ["number_forms", "answer_forms", "answer_forms_2"]


# ── submit passes the flag; the review contract tolerates the mark ──────────

@pytest.mark.parametrize("flag,score,marked", [(False, 39, False), (True, 40, True)])
def test_submit_marks_with_the_flag_value_at_submit(monkeypatch, flag, score, marked):
    from test_student_listening_full_test import _patch, _run, _seed_sections_with_exercises, _seed_test
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_sections_with_exercises(fake, test["id"])
    for answer in fake.tables["listening_exercises"][0]["payload"]["answers"]:
        if answer["q_num"] == 1:
            answer["answer"] = "15"
    fake.tables["listening_test_attempts"].append({
        "id": "att", "test_id": test["id"], "user_id": "user-1", "status": "in_progress",
        "answers": [{"q_num": 1, "user_answer": "fifteen"},
                    *({"q_num": i, "user_answer": f"answer-{i}"} for i in range(2, 41))],
    })
    monkeypatch.setattr(L.settings, "LISTENING_ANSWER_NUMBER_FORMS_ENABLED", flag)
    out = _run(L.submit_listening_test_attempt(attempt_id="att", authorization=authz))
    assert out["score"] == score
    stored = fake.tables["listening_test_attempts"][0]["grading_details"]
    assert all(("rules" in row) is marked for row in stored)
    assert stored[0]["correct"] is flag


def test_review_item_contract_keeps_the_rules_mark():
    from models.listening_programmes import ListeningAttemptReviewResponse
    body = ListeningAttemptReviewResponse(review=[{"q_num": 1, "correct": True, "rules": ["number_forms"]}])
    dumped = body.model_dump()
    assert dumped["review"][0].get("rules") == ["number_forms"]
