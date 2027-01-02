"""Tests for Mục 1151 (D-1508) — VOCAB-PAREN-LITERAL-1.

Verifies ``forms_pattern`` keeps the verbatim parenthesized headword first in
the alternation while preserving ``accepted_forms`` / ``is_accepted`` and
leaving non-parenthesized headwords byte-for-byte identical.
"""
from __future__ import annotations

from services.vocab_answer_forms import (
    accepted_forms,
    forms_pattern,
    is_accepted,
)
from services.vocabulary_sets import study_items


def _card(card_id: str, headword: str, *, example: str = "", definition_en: str = "") -> dict:
    return {
        "id": card_id,
        "headword": headword,
        "example": example,
        "definition_en": definition_en,
        "gloss_vi": "",
        "pos": "",
        "ipa": "",
    }


def test_cloze_masks_verbatim_parenthesized_phrase_and_stripped_variants():
    headword = "right up (one's) street"
    pat = forms_pattern(headword)

    # Literal with straight apostrophe and curly apostrophe
    assert pat.sub("____", "This job is right up (one's) street.") == "This job is ____."
    assert pat.sub("____", "This job is right up (one\u2019s) street.") == "This job is ____."
    # Stripped variants continue to work
    assert pat.sub("____", "This job is right up one's street.") == "This job is ____."
    assert pat.sub("____", "This job is right up street.") == "This job is ____."

    # study_items cloze blanks the whole phrase without leaving "(one's)"
    items = study_items(
        [_card("c1", headword, example="This role is right up (one's) street.")],
        "cloze",
    )
    assert len(items) == 1
    assert items[0]["prompt"] == "This role is ____."


def test_definition_containing_verbatim_parenthesized_phrase_is_filtered():
    headword = "right up (one's) street"
    items = study_items(
        [_card("c1", headword, definition_en="Something right up (one's) street fits well.")],
        "definition",
    )
    assert items == []


def test_parens_at_end_start_and_two_pairs_with_word_boundaries():
    # Parens at end (also checks (?!\w) boundary after escaped ')')
    end_pat = forms_pattern("depend (on)")
    assert end_pat.sub("____", "You can depend (on) your mentor.") == "You can ____ your mentor."
    assert end_pat.sub("____", "What does it depend (on)?") == "What does it ____?"
    assert end_pat.sub("____", "depend (on)") == "____"
    # Trailing word char right after ')' must NOT match the parenthesized branch
    assert end_pat.search("depend (on)x").group(0) == "depend"

    # Parens at start (checks (?<!\w) boundary before escaped '(')
    start_pat = forms_pattern("(be) keen on")
    assert start_pat.sub("____", "(be) keen on reading.") == "____ reading."
    assert start_pat.sub("____", "They (be) keen on music.") == "They ____ music."
    assert start_pat.search("a(be) keen on").group(0) == "keen on"

    # Two pairs of parentheses + hyphen/en-dash variants
    two_pat = forms_pattern("take (someone's) (well-earned) break")
    assert two_pat.sub(
        "____",
        "Let her take (someone\u2019s) (well\u2013earned) break now.",
    ) == "Let her ____ now."


def test_accepted_forms_is_accepted_and_non_paren_pattern_unchanged():
    hw = "right up (one's) street"
    assert accepted_forms(hw) == ["right up one's street", "right up street"]
    assert is_accepted("right up one's street", hw) is True
    assert is_accepted("right up street", hw) is True

    from services.vocab_answer_forms import _DASHES

    plain = "well-known fact"
    pat = forms_pattern(plain)
    assert pat.pattern == f"(?<!\\w)(?:well[\\s{_DASHES}]+known[\\s{_DASHES}]+fact)(?!\\w)"
