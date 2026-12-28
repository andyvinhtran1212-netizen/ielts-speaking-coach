"""Mục 760 (D-942, Bản 1.1): Speaking feedback filter behavioral tests."""

from __future__ import annotations

import asyncio
import logging

import pytest

from services import claude_grader as cg

KEEP_PAIRS = [
    ("goed", "went"),
    ("childs", "children"),
    ("informations", "information"),
    ("boring", "bored"),
    ("peoples", "people"),
    ("depend", "depends"),
    ("depend", "depends on"),
    ("try", "tried"),
    ("is", "are"),
    ("has", "have"),
    ("he", "she"),
    ("an", "a"),
    ("a", "an"),
    ("listen", "listen to"),
    ("eated", "ate"),
    ("knifes", "knives"),
    ("mans", "men"),
    ("study", "studied"),
    ("colour", "colourful"),
    ("happy", "happier"),
    # Conditional-pass additions (Xưởng 0001):
    ("don't", "doesn't"),
    ("isn't", "aren't"),
    ("who", "which"),
    ("some", "any"),
    ("going", "to go"),
    ("use", "using"),
]

DROP_PAIRS = [
    ("big", "huge"),
    ("color", "colour"),
    ("realise", "realize"),
    ("centre", "center"),
    ("travelling", "traveling"),
    ("analyse", "analyze"),
    ("learnt", "learned"),
    ("Home", "home"),
    ("good", "excellent"),
    ("interesting", "fascinating"),
    ("important", "imperative"),
    ("use", "utilize"),
    ("get", "obtain"),
    ("contact", "connect"),
    ("study", "student life"),
    ("happy", "happily married"),
    ("big", "very big"),
    ("great", "greatly appreciated"),
    ("protect", "provide"),
    ("improve", "impressive"),
    ("practise", "practice"),
    ("programme", "program"),
    ("start", "begin"),
    # Bản 1.1 stricter article rule: a/an <-> the must NOT be kept by func-word rule.
    ("the", "a"),
    ("the", "an"),
    ("a", "the"),
    ("an", "the"),
    # Conditional-pass additions (Xưởng 0001):
    ("can", "could"),
    ("will", "would"),
    # Empty boundaries.
    ("", "went"),
    ("goed", ""),
    ("", ""),
]


@pytest.mark.parametrize("orig,corr", KEEP_PAIRS)
def test_single_word_keep_pairs(orig, corr):
    out = cg._filter_style_corrections([{"original": orig, "corrected": corr, "explanation": ""}])
    assert len(out) == 1, f"expected keep: {orig!r} -> {corr!r}"


@pytest.mark.parametrize("orig,corr", DROP_PAIRS)
def test_single_word_drop_pairs(orig, corr):
    out = cg._filter_style_corrections([{"original": orig, "corrected": corr, "explanation": ""}])
    assert out == [], f"expected drop: {orig!r} -> {corr!r}"


STYLE_ONLY = "Có thể dùng từ này cho sinh động hơn."

# Same first letters, another word: a style suggestion, whatever the shared length.
SAME_START_OTHER_WORD = [
    ("super", "superb"),
    ("hard", "harsh"),
    ("terrible", "terrific"),
    ("fantastic", "fantasy"),
    ("clear", "clever"),
    ("nice", "niche"),
    ("quick", "quiet"),
    ("care", "career"),
    ("win", "wind"),
    ("star", "start"),
    ("plan", "plane"),
    ("form", "format"),
    ("tall", "talented"),
    ("happy", "happen"),
]

# Two forms of one word: the learner used the wrong form, so the correction stays.
SAME_WORD_OTHER_FORM = [
    ("stop", "stopped"),
    ("make", "making"),
    ("use", "used"),
    ("late", "later"),
    ("fun", "funny"),
    ("easy", "easily"),
    ("happy", "happiness"),
    ("improve", "improvement"),
    ("safe", "safety"),
    ("important", "importance"),
    ("different", "difference"),
    ("decide", "decision"),
    ("pollute", "pollution"),
    ("science", "scientist"),
    ("benefit", "beneficial"),
    ("describe", "description"),
    ("responsible", "responsibility"),
    ("hungry", "hunger"),
    ("marry", "marriage"),
    ("true", "truth"),
    ("lose", "lost"),
    ("build", "built"),
    ("begin", "began"),
    ("understand", "understood"),
    ("strong", "strength"),
    ("wife", "wives"),
]


@pytest.mark.parametrize("orig,corr", SAME_START_OTHER_WORD)
def test_words_that_only_start_alike_are_dropped(orig, corr):
    assert cg._filter_style_corrections([{"original": orig, "corrected": corr, "explanation": STYLE_ONLY}]) == []


@pytest.mark.parametrize("orig,corr", SAME_WORD_OTHER_FORM)
def test_another_form_of_the_same_word_is_kept(orig, corr):
    correction = {"original": orig, "corrected": corr, "explanation": STYLE_ONLY}
    assert cg._filter_style_corrections([correction]) == [correction]


def test_the_to_a_with_mao_tu_explanation_is_dropped_without_legacy_indicator():
    out = cg._filter_style_corrections([
        {"original": "the", "corrected": "a", "explanation": "Đổi mạo từ ở đây cho tự nhiên hơn."},
    ])
    assert out == []


@pytest.mark.parametrize(
    "explanation,should_keep",
    [
        ("Trong xã hội hiện tại, utilize trang trọng hơn", False),
        ("Số ít người dùng từ này", False),
        ("Huge nghe hay hơn", False),
        ("Cần chia hiện tại đơn", True),
        ("Danh từ số ít", True),
        ("Sau listen cần giới từ to", True),
        ("Ngôi thứ ba cần thêm s", True),
        ("Động từ ở quá khứ", True),
        ("Dùng mạo từ", False),
    ],
)
def test_narrow_grammar_term_indicators(explanation, should_keep):
    out = cg._filter_style_corrections([{"original": "foo", "corrected": "bar", "explanation": explanation}])
    assert bool(out) is should_keep


@pytest.mark.parametrize(
    "issue,should_keep",
    [
        ("Bạn lặp từ 'good' nhiều lần, có thể dùng 'enjoyable'.", True),
        ("Từ 'very' dùng quá nhiều lần, có thể dùng từ khác.", True),
        ("Bạn dùng sai từ 'say', có thể dùng 'tell'.", True),
        ("Sai nghĩa trong ngữ cảnh này, có thể dùng 'borrow'.", True),
        ("Không phù hợp với câu hỏi, có thể dùng cách diễn đạt khác.", True),
        ("Overuse of 'nice' — alternatively try 'pleasant'.", True),
        ("Repetition issue — also possible to vary.", True),
        ("Wrong collocation — alternatively say 'make a mistake'.", True),
        ("Từ 'good' không sai, bạn có thể dùng 'great'.", False),
        ("Bạn không lặp từ, có thể dùng 'splendid'.", False),
        ("Bạn không lặp lại nhiều, có thể dùng 'remarkable'.", False),
        ("Từ 'big' quá đơn giản, có thể dùng 'enormous'.", False),
        ("Bạn có thể dùng 'fascinating' thay cho 'interesting'.", False),
        # Conditional-pass additions (Xưởng 0001):
        ("Từ này không dùng sai, nhưng có thể dùng 'enjoyable' để hay hơn.", False),
        ("Bạn không có lỗi lặp từ, có thể dùng 'remarkable'.", False),
        ("Not wrong — alternatively say 'pleasant'.", False),
        ("Dùng từ sai, có thể dùng 'job'.", True),
    ],
)
def test_vocab_style_filter_with_genuine_flags_and_negation(issue, should_keep):
    out = cg._filter_style_vocab_issues([issue])
    assert bool(out) is should_keep


def test_post_process_practice_result_keeps_goed_went_and_logs_without_pii(caplog):
    learner_secret = "SECRET_LEARNER_TRANSCRIPT_999"
    expl_secret = "SECRET_EXPLANATION_TEXT_888"
    result = {
        "corrections": [
            {"original": "goed", "corrected": "went", "explanation": expl_secret},
            {"original": "big", "corrected": "huge", "explanation": expl_secret},
        ],
        "vocabulary_issues": [
            "Lặp từ 'good', có thể dùng 'great'. " + expl_secret,
            "Có thể dùng 'enormous' thay cho 'big'. " + expl_secret,
        ],
        "grammar_issues": [],
    }
    with caplog.at_level(logging.INFO, logger=cg.logger.name):
        asyncio.run(
            cg._post_process_practice_result(
                result,
                client=None,
                transcript=learner_secret,
                question="Talk about yesterday.",
            )
        )
    assert [(c["original"], c["corrected"]) for c in result["corrections"]] == [("goed", "went")]
    assert len(result["vocabulary_issues"]) == 1

    log_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "corrections in=2 kept=1 dropped=1" in log_text
    assert "irregular_form" in log_text
    assert "vocab in=2 kept=1 dropped=1" in log_text
    assert learner_secret not in log_text
    assert expl_secret not in log_text
    assert "goed" not in log_text
    assert "huge" not in log_text
