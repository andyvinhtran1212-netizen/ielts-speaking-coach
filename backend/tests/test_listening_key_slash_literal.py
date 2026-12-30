"""Mục 771 (D-959): LISTENING-KEY-SLASH-LITERAL-1 behavioral tests."""

from __future__ import annotations

import pytest

from services import listening_drill_import as ldi
from services import listening_fulltest_import as lfi
from services.listening_test_grader import answer_matches


def _grade(typed: str, canonical: str, alternatives: list[str]) -> bool:
    return bool(answer_matches(typed, canonical, alternatives))


@pytest.mark.parametrize(
    ("raw", "bad_partial"),
    [
        ("24/04", "24"),
        ("1/2", "1"),
        ("24/04/2026", "24"),
        ("1/2 kilometre", "1"),
        ("24/7 service", "24"),
        ("open 24/7", "7"),
    ],
)
def test_numeric_slash_kept_as_single_answer_and_rejects_partial(raw: str, bad_partial: str):
    canonical, alts = lfi.split_answer_variants(raw)
    assert canonical == raw
    assert alts == []
    assert _grade(raw, canonical, alts) is True
    assert _grade(bad_partial, canonical, alts) is False
    _, warns = lfi.split_slash_parts(raw, include_literal=True)
    assert len(warns) == 1
    assert "MỘT đáp án" in warns[0]


def test_keep_change_with_numeric_slash():
    action, canonical, alts = lfi.parse_keep_change_answer("CHANGE: 24/04", 1)
    assert action == "CHANGE"
    assert canonical == "24/04"
    assert alts == []
    assert _grade("24/04", canonical, alts) is True
    assert _grade("24", canonical, alts) is False


@pytest.mark.parametrize("raw", ["km/h", "$15/hour"])
def test_non_numeric_tight_slash_keeps_whole_as_canonical_and_warns(raw: str):
    canonical, alts = lfi.split_answer_variants(raw)
    assert canonical == raw
    assert _grade(raw, canonical, alts) is True
    _, warns = lfi.split_slash_parts(raw, include_literal=True)
    assert len(warns) == 1
    assert "nhiều đáp án" in warns[0]


def test_decimal_comma_colon_and_parens_and_existing_conventions():
    # Digits touching '.', ',' or ':' are NOT masked as numeric literal; split per Rule 3.
    can_time, alts_time = lfi.split_answer_variants("2.30/2:30")
    assert alts_time == ["2.30", "2:30"]
    assert can_time == "2.30/2:30"
    assert _grade("2.30", can_time, alts_time) is True
    assert _grade("2:30", can_time, alts_time) is True
    can_num, alts_num = lfi.split_answer_variants("1,000/1000")
    assert alts_num == ["1,000", "1000"]
    assert can_num == "1,000/1000"
    assert _grade("1,000", can_num, alts_num) is True
    assert _grade("1000", can_num, alts_num) is True
    assert lfi.split_slash_parts("2.30/2:30", include_literal=False)[0] == ["2.30", "2:30"]
    assert lfi.split_slash_parts("1,000/1000", include_literal=False)[0] == ["1,000", "1000"]
    # Parenthesized forms must NOT prepend the raw whole chunk as display canonical.
    can_paren, alts_paren = lfi.split_answer_variants("car(s)/van(s)")
    assert can_paren == "car"
    assert "car(s)/van(s)" not in [can_paren, *alts_paren]
    assert "car /van" not in [can_paren, *alts_paren]
    assert lfi.split_answer_variants("12 / twelve") == ("12", ["twelve"])
    assert lfi.split_answer_variants("12/ twelve") == ("12", ["twelve"])
    assert lfi.split_answer_variants("(the) police") == ("police", ["the police"])
    assert lfi.split_answer_variants("A/D") == ("A", ["D"])


def test_drill_expand_accept_preserves_vegetarians_vegans_and_numeric_literals():
    assert ldi._expand_accept("vegetarians", ["vegetarians/vegans"]) == ["vegans"]
    assert ldi._expand_accept("24/04", []) == []
    assert ldi._expand_accept("open 24/7", []) == []
    assert ldi._expand_accept("2.30/2:30", []) == ["2.30", "2:30"]
    # Known limit documented in 771.md: accept ["km/h"] splits to ["km", "h"], emits warning.
    assert ldi._expand_accept("kilometres per hour", ["km/h"]) == ["km", "h"]
    _, warns = lfi.split_slash_parts("km/h", include_literal=False)
    assert warns and "nhiều đáp án" in warns[0]


def test_parse_drill_emits_slash_warning_for_tight_slash():
    drill = {
        "test_id": "DRILL-SLASH-1",
        "title": "Slash warning",
        "sections": [{
            "section_number": 1,
            "question_blocks": [{
                "block_id": "b1",
                "render": "note",
                "heading": "Notes",
                "groups": [{"items": ["Speed limit: {Q1}"]}],
                "answers": [{"qnum": 1, "answer": "kilometres per hour", "accept": ["km/h"]}],
            }],
        }],
    }
    res = ldi.parse_drill(drill)
    assert any("Q1:" in w and "km/h" in w for w in res.warnings)
