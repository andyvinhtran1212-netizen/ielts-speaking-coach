"""Tests for Mục 1015 (VOCAB-DEVICE-CHAR-1 · D-1317) on `services/vocab_unit_rules.py`."""

from __future__ import annotations

import pytest

from services import vocab_unit_rules as rules


def test_grader_version_bumped_to_v2():
    assert rules.GRADER_VERSION == "vocab-unit-rules-v2"


@pytest.mark.parametrize(
    "typed",
    [
        "don\u2019t stop",       # curly right apostrophe
        "don\u2018t stop",       # curly left apostrophe
        "don't\u00a0stop",       # NBSP
        "don't\u200b stop",      # zero-width space
        "\uff44on't stop",       # full-width 'd': the old NFKC reading already took it
    ],
)
def test_1015_accepts_device_chars_in_typed_answer(typed):
    task = {
        "task_type": "controlled_gap",
        "answer_key": {"accepted": ["don't stop"], "match": "exact"},
    }
    res = rules.grade_response(task, {"answer": typed})
    assert res["correct"] is True and res["score"] == 1.0


@pytest.mark.parametrize("dash", ["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212"])
def test_1015_folds_unicode_dashes_between_words(dash):
    task = {
        "task_type": "controlled_gap",
        "answer_key": {"accepted": ["well-known"], "match": "exact"},
    }
    res = rules.grade_response(task, {"answer": f"well{dash}known"})
    assert res["correct"] is True and res["score"] == 1.0


def test_1015_fold_device_chars_uses_nfc_not_nfkc():
    assert rules.fold_device_chars("½ m² ①") == "½ m² ①"
    assert rules.fold_device_chars("e\u0301") == "é"
    assert rules.fold_device_chars("２０２４") == "2024"


@pytest.mark.parametrize(
    "accepted,typed", [(["—"], "-"), (["—", "em dash"], "-"), (["−"], "-"), (["’"], "'")],
)
def test_1015_answer_made_of_marks_is_not_folded(accepted, typed):
    task = {"task_type": "controlled_gap", "answer_key": {"accepted": accepted, "match": "exact"}}
    assert rules.grade_response(task, {"answer": typed})["correct"] is False


def test_1015_folds_full_width_digits_but_not_letters_or_marks():
    assert rules.fold_device_chars("\uff11\uff19 \uff21\uff01") == "19 \uff21\uff01"


def test_1015_dash_does_not_hide_a_forbidden_phrase():
    task = {
        "task_type": "productive_transfer",
        "answer_key": {"required_groups": [["address"]], "minimum_words": 3, "forbidden": ["very good"]},
    }
    dashed = rules.grade_response(task, {"answer": "We address it very\u2013good"})
    plain = rules.grade_response(task, {"answer": "We address it very good"})
    assert dashed["score"] == plain["score"] < 1.0


def test_1015_forbidden_phrase_with_curly_quote_never_lowers_score():
    # Straight-quote forbidden phrase vs curly-quote answer:
    # legacy pass does NOT trigger forbidden -> full-sentence max keeps legacy score!
    task = {
        "task_type": "productive_transfer",
        "answer_key": {
            "required_groups": [["address"]],
            "minimum_words": 3,
            "forbidden": ["don't"],
        },
    }
    answer = "We don\u2019t address problems quickly."
    legacy_score = rules._score_with_normaliser(task, answer, task["answer_key"], rules._normalise_answer)
    res = rules.grade_response(task, {"answer": answer})
    assert res["score"] >= legacy_score
    assert res["score"] == 1.0


# ── 1016 (VOCAB-SPELLING-ACCENT-1 · D-1318) ──────────────────────────────────


@pytest.mark.parametrize(
    "accepted,typed",
    [
        ("colour", "color"),
        ("color", "colour"),
        ("colour scheme", "color scheme"),
        ("organisation", "organization"),
        ("grey", "gray"),
        ("café", "cafe"),
        ("café", "cafe\u0301"),
        ("résumé", "resume"),
    ],
)
def test_1016_accepts_uk_us_spelling_and_diacritics_for_typed_tasks(accepted, typed):
    task = {
        "task_type": "controlled_gap",
        "answer_key": {"accepted": [accepted], "match": "exact"},
    }
    res = rules.grade_response(task, {"answer": typed})
    assert res["correct"] is True and res["score"] == 1.0


@pytest.mark.parametrize(
    "accepted,typed",
    [
        ("practise", "practice"),
        ("licence", "license"),
        ("metre", "meter"),
        ("programme", "program"),
        ("grey-haired", "gray-haired"),
    ],
)
def test_1016_keeps_excluded_pairs_program_and_hyphenated_wrong(accepted, typed):
    task = {
        "task_type": "controlled_gap",
        "answer_key": {"accepted": [accepted], "match": "exact"},
    }
    res = rules.grade_response(task, {"answer": typed})
    assert res["correct"] is False and res["score"] == 0.0


def test_1016_task_with_options_does_not_strip_vietnamese_diacritics():
    task = {
        "task_type": "meaning_recall",
        "options": ["mất", "mật"],
        "answer_key": {"accepted": ["mất"], "match": "exact"},
    }
    assert rules.grade_response(task, {"answer": "mất"})["correct"] is True
    assert rules.grade_response(task, {"answer": "mật"})["correct"] is False
    assert rules.grade_response(task, {"answer": "mat"})["correct"] is False


@pytest.mark.parametrize("right,wrong", [("colour", "color"), ("well-known", "well\u2013known")])
def test_a_clicked_option_is_compared_as_before(right, wrong):
    task = {
        "task_type": "meaning_recall", "options": [right, wrong],
        "answer_key": {"accepted": [right], "match": "exact"},
    }
    assert rules.grade_response(task, {"answer": right})["correct"] is True
    assert rules.grade_response(task, {"answer": wrong})["correct"] is False


@pytest.mark.parametrize("options,typed,correct", [
    (["mất", "mật"], "mật", False),
    (["mất", "mật"], "mất", True),
    (None, "gray", True),
])
def test_submit_attempt_knows_whether_the_task_has_options(monkeypatch, options, typed, correct):
    """The stored task must reach the grader with its options (the row is read by column)."""
    from types import SimpleNamespace

    from services import vocab_units

    row = {
        "id": "t1", "version_id": "v1", "task_type": "meaning_recall", "dimension": "meaning_recall",
        "options": options, "answer_key": {"accepted": ["mất"] if options else ["grey"], "match": "exact"},
        "explanation_vi": None, "status": "active",
    }

    class _Table:
        def select(self, columns):
            self._row = {name: row[name] for name in columns.split(",")}
            return self

        def eq(self, *_a):
            return self

        limit = eq

        def execute(self):
            return SimpleNamespace(data=[self._row])

    sent = {}

    def rpc(_name, params):
        sent.update(params)
        attempt = {"attempt_id": "a1", "result": params["p_result"], "score": params["p_score"]}
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=[{"attempt": attempt, "duplicate": False}]))

    monkeypatch.setattr(vocab_units, "supabase_admin", SimpleNamespace(table=lambda _n: _Table(), rpc=rpc))
    result = vocab_units.submit_attempt("u1", "t1", "a1", {"answer": typed})
    assert result["correct"] is correct
    assert sent["p_grader_version"] == "vocab-unit-rules-v2"
