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
        "\uff44on't stop",       # full-width 'd'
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


def test_1015_punctuation_only_answer_stays_on_legacy_rule():
    # Accepted answer is strictly punctuation ("—"): typing "-" must NOT pass.
    task = {
        "task_type": "controlled_gap",
        "answer_key": {"accepted": ["—"], "match": "exact"},
    }
    assert rules._task_is_punctuation_only(task["answer_key"]) is True
    # Normalise_1015 would turn both into "-"; legacy pass ignores dash-only matching safely.
    legacy = rules._score_with_normaliser(task, "-", task["answer_key"], rules._normalise_answer)
    res = rules.grade_response(task, {"answer": "-"})
    assert res["score"] == legacy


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
