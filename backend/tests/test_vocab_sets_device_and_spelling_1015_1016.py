"""Mục 1015 + 1016 (D-1309, D-1310, Phản biện A1-A3) for `services/vocabulary_sets.py`."""

from __future__ import annotations

from uuid import uuid4

import pytest

from services import vocab_answer_forms as vaf
from services import vocabulary_sets as svc


@pytest.mark.parametrize(
    "answer,headword",
    [
        # 1015: U+2012 figure dash
        ("well\u2012known", "well-known"),
        # A3: exact 5 zero-width code points
        ("col\u200bor", "colour"),
        ("col\u200cour", "colour"),
        ("col\u200dour", "colour"),
        ("col\u2060our", "colour"),
        ("\ufeffcolour", "colour"),
        # A1: full-width DIGITS only (U+FF10..U+FF19)
        ("２０２４", "2024"),
        ("room ２４", "room 24"),
        # One trailing period on both sides
        ("a.m", "a.m."),
        ("a.m.", "a.m"),
        ("etc", "etc."),
        # 1016: UK/US spelling AFTER _normalize on each accepted form
        ("color", "colour"),
        ("colour", "color"),
        ("colors", "colour(s)"),
        ("color", "colour(s)"),
        ("color scheme", "colour scheme"),
        ("organization", "organisation"),
        ("gray", "grey"),
        ("gray-haired", "grey-haired"),  # allowed by 769 + D-1310 on vocabulary_sets
        # 1016: diacritics
        ("cafe", "café"),
        ("cafe\u0301", "café"),
        ("resume", "résumé"),
        # Point 4: mixed headword keeps alphanumeric form accepted even alongside marks-only note
        ("color", "colour (.)"),
    ],
)
def test_1015_1016_vocab_sets_accepts_expected_forms(answer, headword):
    assert svc.is_accepted_vocab_set(answer, headword) is True, (answer, headword)


@pytest.mark.parametrize(
    "answer,headword",
    [
        # A1: full-width LETTERS and punctuation MUST stay False
        ("\uff43olour", "colour"),
        ("\uff23olour", "colour"),
        ("a\uff0em", "a.m"),
        # A3: U+00AD soft hyphen MUST stay False
        ("col\u00adour", "colour"),
        # 1016: 3 excluded pairs MUST stay False
        ("practice", "practise"),
        ("license", "licence"),
        ("meter", "metre"),
        # Other out-of-scope rules MUST stay False
        ("program", "programme"),
        ("library", "the library"),
        ("book", "books"),
        ("", "a.m."),
        ("", "."),
        ("a.m..", "a.m"),
        # Point 4: marks-only answers/forms (incl. U+2212 Sm) stay strictly on legacy is_accepted
        ("-", "—"),
        ("-", "\u2212"),
        ("-", "\u2012"),
        (".", ".."),
        ("-", "\u2012 (figure dash)"),
        (".", "colour (.)"),
    ],
)
def test_1015_1016_vocab_sets_rejects_disallowed_forms(answer, headword):
    assert svc.is_accepted_vocab_set(answer, headword) is False, (answer, headword)


def test_1015_marks_only_matches_legacy_is_accepted():
    # Legacy 769 already folds curly apostrophe via _QUOTES; 1015 must match legacy exactly.
    for answer, headword in [("-", "—"), ("-", "\u2212"), ("-", "\u2012"), ("'", "\u2019"), (".", "..")]:
        assert svc.is_accepted_vocab_set(answer, headword) is vaf.is_accepted(answer, headword)


def test_1015_legacy_is_accepted_unchanged_for_new_rules():
    assert vaf.is_accepted("color", "colour") is False
    assert vaf.is_accepted("２４", "24") is False
    assert vaf.is_accepted("a.m", "a.m.") is False
    assert vaf.is_accepted("col\u200bour", "colour") is False


def test_1015_1016_answer_session_uses_relaxed_grader(monkeypatch):
    captured = []
    monkeypatch.setattr(svc, "progress_rows", lambda *_a: [])
    monkeypatch.setattr(
        svc,
        "rpc",
        lambda _db, name, params: captured.append((name, params["p_answers"])) or {"answers": params["p_answers"]},
    )
    monkeypatch.setattr(svc, "session_out", lambda out: out)
    session = {
        "id": "sess-1",
        "mode": "typing",
        "items": [
            {"card_id": "c1", "expected": "colour(s)"},
            {"card_id": "c2", "expected": "practise"},
            {"card_id": "c3", "expected": "colour"},
            {"card_id": "c4", "expected": "２４"},
        ],
    }
    svc.answer_session(None, session, "u1", uuid4(), {}, [
        (0, "colors", None),
        (1, "practice", None),
        (2, "\uff43olour", None),
        (3, "24", None),
    ])
    assert len(captured) == 1
    assert captured[0][0] == "fn_answer_vocabulary_session"
    verdicts = [a["correct"] for a in captured[0][1]]
    assert verdicts == [True, False, False, True]
