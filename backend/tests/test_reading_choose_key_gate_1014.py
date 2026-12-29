"""Tests for READING-CHOOSE-KEY-GATE-1 (1014 / D-1298).

Covers Rule 1 (mcq_multi template.choose count & uniqueness on both single
passages and full tests) and Rules 2 & 3 (grouped mcq_single checks using
collect_answer_key on full tests only). Uses synthetic questions only.
"""

from __future__ import annotations

import pytest

from services.content_import_service import (
    parse_reading_passage,
    parse_reading_test,
    validate_reading_passage,
    validate_reading_questions,
    validate_reading_test,
)
from services.reading_test_grader import collect_answer_key, grade_attempt

_OPTIONS_AE = [{"label": ch, "text": f"Option {ch}"} for ch in "ABCDE"]
_OPTIONS_FG = [{"label": ch, "text": f"Alt {ch}"} for ch in "ABCDE"]


def _q(
    q_num: int,
    prompt: str,
    answer,
    question_type: str = "mcq_single",
    options: list[dict] | None = None,
    **extra,
) -> dict:
    row = {
        "q_num": q_num,
        "question_type": question_type,
        "prompt": prompt,
        "answer": answer,
        "options": _OPTIONS_AE if options is None else options,
        "skill_tag": "detail",
    }
    row.update(extra)
    return row


def _full_test_passage_errors(questions: list[dict]) -> list[str]:
    """Run validate_reading_test on a synthetic 1-passage full test."""
    test = parse_reading_test(
        """---
content_type: reading_full_test
test_id: SYN-1014-001
title: Synthetic 1014 test
module: academic
passage_count: 1
time_limit_minutes: 20
total_questions: 1
published: false
passages:
  - passage_order: 1
    slug: synthetic-p1
    title: Passage 1
    body_markdown: Synthetic passage body for validation testing.
    questions:
      - q_num: 1
        question_type: short_answer
        prompt: Placeholder?
        answer: yes
        skill_tag: detail
---
"""
    )
    test.total_questions = len(questions)
    test.passages[0]["questions"] = questions
    return [e["message"] for e in validate_reading_test(test)]


# ── Rule 1: mcq_multi template.choose (single passage + full test) ────────


@pytest.mark.parametrize(
    "answer",
    [
        ["A", "B", "C"],
        ["A"],
        ["A", "A"],
        ["a", "A"],
        ["A", "A", "B"],
        ["A", "a", "B"],
    ],
)
def test_rule1_mcq_multi_choose_mismatch_or_duplicate(answer: list[str]) -> None:
    qs = [_q(1, "Which TWO apply?", answer, question_type="mcq_multi", template={"choose": 2})]
    # Applies on single passage (full_test=False)
    single_msgs = [e["message"] for e in validate_reading_questions(qs)]
    assert single_msgs, f"Expected Rule 1 error for {answer}"
    assert "Câu 1" in single_msgs[0]
    # Applies on full test (full_test=True)
    full_msgs = [e["message"] for e in validate_reading_questions(qs, full_test=True)]
    assert full_msgs
    assert "Câu 1" in full_msgs[0]


def test_rule1_applies_via_validate_reading_passage() -> None:
    passage = parse_reading_passage(
        """---
content_type: reading_passage_l1
title: Synthetic L1
slug: synthetic-l1-1014
questions:
  - q_num: 1
    question_type: mcq_multi
    prompt: Which TWO apply?
    answer: ["A", "B", "C"]
    options:
      - label: A
        text: Opt A
      - label: B
        text: Opt B
      - label: C
        text: Opt C
    template:
      choose: 2
    skill_tag: detail
---
Synthetic reading passage body.
"""
    )
    msgs = [e["message"] for e in validate_reading_passage(passage)]
    assert any("Câu 1" in m and "choose = 2" in m for m in msgs)


def test_rule1_valid_and_no_choose_and_weird_templates() -> None:
    # Exact match with mixed case
    assert validate_reading_questions(
        [_q(1, "Which TWO?", ["a", "C"], question_type="mcq_multi", template={"choose": 2})]
    ) == []
    # No template.choose -> UI does not cap checkboxes -> allowed
    assert validate_reading_questions(
        [_q(1, "Which?", ["A", "B", "C"], question_type="mcq_multi")]
    ) == []
    # Weird templates / choose values / empty options must not raise 500
    weird = [
        _q(1, "Which?", ["A", "B"], question_type="mcq_multi", template="x"),
        _q(2, "Which?", ["A"], question_type="mcq_multi", template={"choose": "two"}),
        _q(3, "Which?", ["A"], question_type="mcq_multi", template={"choose": True}),
        _q(4, "Which?", ["A"], question_type="mcq_multi", template={"choose": 0}),
    ]
    assert validate_reading_questions(weird) == []
    # Empty options reports F2 validation error cleanly, never crashes
    empty_opts = validate_reading_questions(
        [_q(1, "Which?", ["A", "B"], question_type="mcq_multi", options=[], template={"choose": 2})],
        full_test=True,
    )
    assert any("options" in e["message"] for e in empty_opts)


# ── Rules 2 & 3: grouped mcq_single (full test only) ──────────────────────


def test_rule2_instruction_only_same_prompt_blocked_on_full_test() -> None:
    qs = [
        _q(1, "What helps?", "A", instruction="Choose TWO letters"),
        _q(2, "What helps?", "C", instruction="Choose TWO letters"),
    ]
    msgs = [e["message"] for e in validate_reading_questions(qs, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–2" in msgs[0]
    assert "ghi chữ TWO vào câu hỏi và để các câu giống hệt nhau" in msgs[0]
    # Full test wrapper also flags it
    wrapper_msgs = _full_test_passage_errors(qs)
    assert any("ghi chữ TWO vào câu hỏi" in m for m in wrapper_msgs)


def test_rule2_instruction_only_different_prompts_blocked_on_full_test() -> None:
    qs = [
        _q(1, "First answer", "A", instruction="Choose TWO letters, A-E."),
        _q(2, "Second answer", "C", instruction="Choose TWO letters, A-E."),
    ]
    msgs = [e["message"] for e in validate_reading_questions(qs, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–2" in msgs[0]


def test_rule2_instruction_on_the_first_row_only_covers_the_rows_below() -> None:
    qs = [
        _q(1, "First point made by the writer", "A", instruction="Choose TWO letters, A–E."),
        _q(2, "Second point made by the writer", "B"),
    ]
    msgs = _full_test_passage_errors(qs)
    assert len(msgs) == 1 and "Câu 1–2" in msgs[0] and "TWO" in msgs[0]


def test_rule2_a_new_instruction_ends_the_choose_count_block() -> None:
    qs = [
        _q(1, "First ordinary question", "A", instruction="Choose the correct letter."),
        _q(2, "Second ordinary question", "B"),
        _q(3, "Third ordinary question", "C", instruction="Choose ONE letter, A–E."),
    ]
    assert _full_test_passage_errors(qs) == []
    # The block with the count is reported; the ordinary rows after it are not.
    qs = [
        _q(1, "First point made by the writer", "A", instruction="Choose TWO letters, A–E."),
        _q(2, "Second point made by the writer", "B"),
        _q(3, "An ordinary question", "C", instruction="Choose the correct letter."),
        _q(4, "Another ordinary question", "D"),
    ]
    msgs = _full_test_passage_errors(qs)
    assert len(msgs) == 1 and "Câu 1–2" in msgs[0]


def test_rule2_prompt_punctuation_mismatch_blocked_on_full_test() -> None:
    qs = [
        _q(1, "Which TWO help?", "A"),
        _q(2, "Which TWO help", "C"),
    ]
    msgs = [e["message"] for e in validate_reading_questions(qs, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–2" in msgs[0]
    assert "ghi chữ TWO vào câu hỏi và để các câu giống hệt nhau" in msgs[0]


def test_rule2_two_pairs_same_prompt_blocked_on_full_test() -> None:
    qs = [_q(i, "Which TWO help?", ans) for i, ans in zip((1, 2, 3, 4), "ABCD")]
    msgs = [e["message"] for e in validate_reading_questions(qs, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–4" in msgs[0]


def test_rule2_choose_three_instruction_and_prompt() -> None:
    bad = [
        _q(1, "Which options help?", "A", instruction="Choose THREE letters."),
        _q(2, "Which options help?", "B", instruction="Choose THREE letters."),
        _q(3, "Which options help?", "D", instruction="Choose THREE letters."),
    ]
    msgs = [e["message"] for e in validate_reading_questions(bad, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–3" in msgs[0]
    assert "THREE" in msgs[0]

    good = [
        _q(1, "Which THREE help?", "A"),
        _q(2, "Which THREE help?", "B"),
        _q(3, "Which THREE help?", "D"),
    ]
    assert validate_reading_questions(good, full_test=True) == []


def test_rule3_grouped_duplicate_key_case_insensitive_blocked_on_full_test() -> None:
    qs_same = [
        _q(1, "Which TWO help?", "A"),
        _q(2, "Which TWO help?", "A"),
    ]
    msgs = [e["message"] for e in validate_reading_questions(qs_same, full_test=True)]
    assert len(msgs) == 1
    assert "Câu 1–2" in msgs[0]
    assert "trùng" in msgs[0]

    qs_case = [
        _q(1, "Which TWO help?", "a"),
        _q(2, "Which TWO help?", "A"),
    ]
    msgs_case = [e["message"] for e in validate_reading_questions(qs_case, full_test=True)]
    assert len(msgs_case) == 1
    assert "trùng" in msgs_case[0]


def test_rules_2_and_3_do_not_apply_to_single_passages() -> None:
    cases = [
        [
            _q(1, "What helps?", "A", instruction="Choose TWO letters"),
            _q(2, "What helps?", "C", instruction="Choose TWO letters"),
        ],
        [
            _q(1, "Which TWO help?", "A"),
            _q(2, "Which TWO help", "C"),
        ],
        [
            _q(1, "Which TWO help?", "A"),
            _q(2, "Which TWO help?", "A"),
        ],
        [_q(i, "Which TWO help?", ans) for i, ans in zip((1, 2, 3, 4), "ABCD")],
    ]
    for qs in cases:
        assert validate_reading_questions(qs) == []
        assert validate_reading_questions(qs, full_test=False) == []


def test_rule2_no_false_positives_on_matching_or_ordinary_mcq() -> None:
    # Valid grouped pair
    assert validate_reading_questions(
        [_q(1, "Which TWO help?", "A"), _q(2, "Which TWO help?", "C")],
        full_test=True,
    ) == []
    # Matching with "two" in instruction (not "Choose TWO")
    assert validate_reading_questions(
        [
            _q(
                i,
                p,
                a,
                instruction="Look at the statements and the list of people. The passage has two sections.",
            )
            for i, p, a in ((1, "first idea", "A"), (2, "second idea", "B"), (3, "third idea", "A"))
        ],
        full_test=True,
    ) == []
    # Matching with "two" in one prompt
    assert validate_reading_questions(
        [
            _q(1, "argued that two methods exist", "A"),
            _q(2, "rejected the theory", "B"),
            _q(3, "used surveys", "C"),
        ],
        full_test=True,
    ) == []
    # Ordinary adjacent mcq_single questions
    assert validate_reading_questions(
        [
            _q(1, "What is the main point of paragraph A?", "A"),
            _q(2, "Why did the author cite the survey?", "B"),
        ],
        full_test=True,
    ) == []
    # Same prompt with TWO but different option banks -> not grouped / not same choice set
    assert validate_reading_questions(
        [
            _q(1, "Which TWO help?", "A", options=_OPTIONS_AE),
            _q(2, "Which TWO help?", "C", options=_OPTIONS_FG),
        ],
        full_test=True,
    ) == []


def test_valid_grouped_pair_still_grades_two_of_two() -> None:
    qs = [
        _q(1, "Which TWO help?", "A"),
        _q(2, "Which TWO help?", "C"),
    ]
    assert validate_reading_questions(qs, full_test=True) == []
    db_rows = [
        {
            "q_num": q["q_num"],
            "passage_id": "p1",
            "question_type": q["question_type"],
            "prompt": q["prompt"],
            "payload": {"options": q["options"]},
            "answer": {"answer": q["answer"], "alternatives": []},
            "skill_tag": q["skill_tag"],
        }
        for q in qs
    ]
    key = collect_answer_key(db_rows)
    res = grade_attempt(
        [{"q_num": 1, "user_answer": "C"}, {"q_num": 2, "user_answer": "A"}],
        key,
    )
    assert res["score"] == 2
    assert res["max_score"] == 2
