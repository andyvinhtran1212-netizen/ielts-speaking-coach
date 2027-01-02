"""Mục 1412 · D-1876 (PAPER-CHECK-READING-1): behavioral tests for paper_check.

All synthetic papers below are FAKE (inline fixtures). Also validates the real
existing template ``frontend/public/templates/reading/IELTS_Reading_Test_06.md``
(+ ``_Solution.md``) has zero ``"phải sửa"`` findings, and verifies
``audit_imported_test_content.py`` keeps identical limit parsing after
extracting ``LIMIT_RE`` / ``canon_limit`` into ``services.paper_check.limits``.
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from services.content_import_service import parse_reading_test
from services.listening_test_grader import check_answer
from services.paper_check import (
    DEFAULT_POLICY_LABEL,
    LIMIT_RE,
    canon_limit,
    check_reading_test,
    count_words,
)
from services.reading_drill_import import build_parsed_reading_test_from_drill
from services.reading_prose_import import build_parsed_reading_test_from_prose


def _fake_paper(passages, *, test_id="FAKE-RDG-1412", title="Fake Paper", time_limit=20):
    """Build a synthetic ParsedReadingTest-shaped object (FAKE fixture)."""
    return SimpleNamespace(
        test_id=test_id,
        title=title,
        time_limit_minutes=time_limit,
        passages=passages,
        warnings=[],
    )


# ── Word counting & limit parsing ─────────────────────────────────────────────


def test_count_words_hyphen_and_numbers():
    assert count_words("well-known") == 1
    assert count_words("self-driving car") == 2
    assert count_words("£50") == 1
    assert count_words("25%") == 1
    assert count_words("3 days") == 2


def test_audit_script_shares_exact_limit_re_and_canon_limit():
    from scripts import audit_imported_test_content as script

    samples = [
        ("Write ONE WORD ONLY for each answer.", "ONE WORD ONLY"),
        ("Write ONE WORD ANDIOR A NUMBER.", "ONE WORD AND/OR A NUMBER"),
        ("Write ONE WORD OR A NUMBER.", "ONE WORD OR A NUMBER"),
        ("NO MORE THAN TWO WORDS AND/OR A NUMBER", "NO MORE THAN TWO WORDS AND/OR A NUMBER"),
        ("NO MORE THAN THREE WORDS", "NO MORE THAN THREE WORDS"),
        ("Write ONE WORD for each answer.", "ONE WORD"),
        ("No limit stated here.", None),
    ]
    for text, expected in samples:
        m_pkg = LIMIT_RE.search(text)
        m_scr = script.LIMIT_RE.search(text)
        assert (m_pkg.group(1) if m_pkg else None) == (m_scr.group(1) if m_scr else None)
        if expected is None:
            assert m_pkg is None
        else:
            assert canon_limit(m_pkg.group(1)) == expected
            assert script._canon_limit(m_scr.group(1)) == expected


# ── R1: word_limit ────────────────────────────────────────────────────────────


def test_r1_catches_over_limit_and_allows_hyphen_and_and_or_number():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** A well-known system ran for 3 days with fast red trains.",
        "questions": [
            {"q_num": 1, "question_type": "sentence_completion", "prompt": "A ____ system.", "answer": "well-known", "alternatives": [], "word_limit": "ONE WORD ONLY"},
            {"q_num": 2, "question_type": "sentence_completion", "prompt": "Ran for ____.", "answer": "3 days", "alternatives": [], "word_limit": "ONE WORD AND/OR A NUMBER"},
            {"q_num": 3, "question_type": "sentence_completion", "prompt": "Had ____.", "answer": "two words", "alternatives": [], "word_limit": "ONE WORD ONLY"},
            {"q_num": 4, "question_type": "sentence_completion", "prompt": "Wait ____.", "answer": "fast red trains", "alternatives": [], "word_limit": "ONE WORD AND/OR A NUMBER"},
            {"q_num": 5, "question_type": "sentence_completion", "prompt": "Missing limit ____.", "answer": "system", "alternatives": [], "word_limit": None},
        ],
    }])
    rep = check_reading_test(paper)
    r1_qs = {f.q_num for f in rep.by_rule("R1")}
    assert r1_qs == {3, 4}
    assert all(f.severity == "phải sửa" for f in rep.by_rule("R1"))
    assert any(u.rule == "R1" and u.q_num == 5 for u in rep.unchecked)


# ── R2: verbatim in passage after expanding shorthand ─────────────────────────


def test_r2_expands_optional_parens_and_slashes_and_catches_missing_and_boundary():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Annual food consumption rose. The flavour was mild. Education matters.",
        "questions": [
            {"q_num": 1, "question_type": "summary_completion", "prompt": "Annual ____ rose.", "answer": "(food) consumption", "alternatives": [], "word_limit": "NO MORE THAN TWO WORDS"},
            {"q_num": 2, "question_type": "sentence_completion", "prompt": "The ____ was mild.", "answer": "flavour / flavor", "alternatives": [], "word_limit": "ONE WORD ONLY"},
            {"q_num": 3, "question_type": "sentence_completion", "prompt": "A ____ sat.", "answer": "cat", "alternatives": [], "word_limit": "ONE WORD ONLY"},
            {"q_num": 4, "question_type": "summary_completion", "prompt": "Pick ____.", "answer": "A", "options": [{"label": "A", "text": "absent word"}], "alternatives": []},
        ],
    }])
    rep = check_reading_test(paper)
    assert [f.q_num for f in rep.by_rule("R2")] == [3]


def test_r2_empty_passage_lands_in_unchecked():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "",
        "questions": [
            {"q_num": 1, "question_type": "short_answer", "prompt": "Who?", "answer": "Ada", "alternatives": [], "word_limit": "ONE WORD ONLY"},
        ],
    }])
    rep = check_reading_test(paper)
    assert rep.by_rule("R2") == []
    assert any(u.rule == "R2" and u.q_num == 1 for u in rep.unchecked)


# ── R3: equivalent forms + grader proof + anti-false-positive rules ───────────


def test_r3_respects_reading_rules_and_suggested_variant_passes_grader():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Rate rose 25% costing £50. Twelve well-known and well known sites kept colour.",
        "questions": [
            {"q_num": 1, "question_type": "short_answer", "prompt": "What rate?", "answer": "25%", "alternatives": [], "word_limit": "NO MORE THAN TWO WORDS AND/OR A NUMBER"},
            {"q_num": 2, "question_type": "short_answer", "prompt": "How much?", "answer": "£50", "alternatives": [], "word_limit": "NO MORE THAN TWO WORDS AND/OR A NUMBER"},
            {"q_num": 3, "question_type": "short_answer", "prompt": "How many?", "answer": "twelve", "alternatives": [], "word_limit": "ONE WORD ONLY"},
            {"q_num": 4, "question_type": "short_answer", "prompt": "How many?", "answer": "twelve", "alternatives": [], "word_limit": "ONE WORD AND/OR A NUMBER"},
            {"q_num": 5, "question_type": "sentence_completion", "prompt": "____ sites.", "answer": "well-known", "alternatives": [], "word_limit": "NO MORE THAN TWO WORDS"},
        ],
    }])
    rep = check_reading_test(paper)
    assert rep.policy_label == DEFAULT_POLICY_LABEL
    by_q = {f.q_num: f.detail["suggested"] for f in rep.by_rule("R3")}

    assert "25 percent" in by_q[1]
    assert "50 pounds" in by_q[2]
    assert "50" not in by_q[2] and "£50" not in by_q[2]
    assert 3 not in by_q, "must NOT suggest digit when word_limit forbids numbers"
    assert "12" in by_q[4]
    assert "well known" in by_q[5]

    # Proof: once added to alternatives, canonical check_answer accepts the R3 suggestion.
    ak_before = {"answer": "25%", "alternatives": [], "word_limit": 2}
    ok_before, _ = check_answer(ak_before, "25 percent")
    assert ok_before is False
    ak_after = {"answer": "25%", "alternatives": ["25 percent"], "word_limit": 2}
    ok_after, _ = check_answer(ak_after, "25 percent")
    assert ok_after is True


def test_r3_does_not_suggest_hyphen_when_passage_uses_only_one_form():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Only well-known appears here.",
        "questions": [
            {"q_num": 1, "question_type": "sentence_completion", "prompt": "A ____ place.", "answer": "well-known", "alternatives": [], "word_limit": "NO MORE THAN TWO WORDS"},
        ],
    }])
    rep = check_reading_test(paper)
    assert rep.by_rule("R3") == []


# ── R4: solution conclusion mismatch ──────────────────────────────────────────


def test_r4_catches_mismatch_ignores_prose_negation_accepts_option_text_and_choose_two():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Solar power replaced coal.",
        "questions": [
            {"q_num": 1, "question_type": "true_false_not_given", "prompt": "S1", "answer": "TRUE", "solution": {"steps": "The answer is FALSE."}},
            {"q_num": 2, "question_type": "true_false_not_given", "prompt": "S2", "answer": "TRUE", "solution": {"steps": "Đáp án đúng là: NOT GIVEN."}},
            {"q_num": 3, "question_type": "true_false_not_given", "prompt": "S3", "answer": "TRUE", "solution": {"steps": "The answer block answered clearly. Đáp án không phải FALSE."}},
            {"q_num": 4, "question_type": "mcq_single", "prompt": "S4", "answer": "B", "options": [{"label": "A", "text": "Coal"}, {"label": "B", "text": "Solar power"}], "solution": {"steps": "Đáp án là Solar power."}},
            {"q_num": 5, "question_type": "mcq_multi", "group": "g1", "instructions": "Choose TWO letters.", "prompt": "P5", "answer": "A", "solution": {"steps": "Answer is C."}},
            {"q_num": 6, "question_type": "mcq_multi", "group": "g1", "instructions": "Choose TWO letters.", "prompt": "P6", "answer": "C", "solution": {"steps": "Answer is A."}},
        ],
    }])
    rep = check_reading_test(paper)
    assert {f.q_num for f in rep.by_rule("R4")} == {1, 2}


# ── R5: solution quote missing from passage ───────────────────────────────────


def test_r5_checks_source_excerpt_and_skips_matching_quote_with_ellipsis():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Early bridges were built of timber. Later engineers switched to wrought iron.",
        "questions": [
            {"q_num": 1, "question_type": "short_answer", "prompt": "Q1", "answer": "timber", "word_limit": "ONE WORD ONLY", "solution": {"source_excerpt": "Early bridges were built of timber ... switched to wrought iron."}},
            {"q_num": 2, "question_type": "short_answer", "prompt": "Q2", "answer": "iron", "word_limit": "ONE WORD ONLY", "solution": {"source_excerpt": "Modern skyscrapers rely heavily on reinforced concrete."}},
        ],
    }])
    rep = check_reading_test(paper)
    assert [f.q_num for f in rep.by_rule("R5")] == [2]


# ── R6: leak, duplicate (reads template), missing paragraph label ─────────────


def test_r6_leak_duplicate_and_missing_paragraph_label():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Alpha paragraph.\n\n**B.** Beta paragraph.",
        "questions": [
            {"q_num": 1, "question_type": "sentence_completion", "prompt": "", "template": "Solar power drives the ____ station.", "answer": "solar", "word_limit": "ONE WORD ONLY"},
            {"q_num": 2, "question_type": "mcq_single", "prompt": "", "template": "Which idea matches paragraph A?", "answer": "A", "options": [{"label": "A", "text": "x"}]},
            {"q_num": 3, "question_type": "mcq_single", "prompt": "", "template": "Which idea matches paragraph A?", "answer": "B", "options": [{"label": "B", "text": "y"}]},
            {"q_num": 4, "question_type": "mcq_single", "prompt": "See Paragraph Z for details.", "answer": "A", "options": [{"label": "A", "text": "z"}]},
            # Table/note rows and Choose TWO must NOT trigger duplicate.
            {"q_num": 5, "question_type": "notes_completion", "prompt": "", "template": "Shared note stem ____.", "answer": "alpha", "word_limit": "ONE WORD ONLY"},
            {"q_num": 6, "question_type": "notes_completion", "prompt": "", "template": "Shared note stem ____.", "answer": "beta", "word_limit": "ONE WORD ONLY"},
            {"q_num": 7, "question_type": "mcq_multi", "group": "pair1", "prompt": "Choose TWO options.", "answer": "A", "options": [{"label": "A", "text": "1"}, {"label": "B", "text": "2"}]},
            {"q_num": 8, "question_type": "mcq_multi", "group": "pair1", "prompt": "Choose TWO options.", "answer": "B", "options": [{"label": "A", "text": "1"}, {"label": "B", "text": "2"}]},
        ],
    }])
    rep = check_reading_test(paper)
    kinds = [(f.detail.get("kind"), f.q_num) for f in rep.by_rule("R6")]
    assert ("answer_leak", 1) in kinds
    assert ("duplicate_question", 2) in kinds
    assert ("missing_paragraph", 4) in kinds
    assert len(kinds) == 3


# ── R7 & R8 + reused lint/duplicate helpers ───────────────────────────────────


def test_r7_r8_lint_and_duplicate_reuse():
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** One two three four.",
        "questions": [
            {"q_num": i, "question_type": "true_false_not_given", "prompt": f"S{i}", "answer": "TRUE", "solution": {"steps": "(out-of-scope)''"} if i == 1 else {}}
            for i in range(1, 5)
        ],
    }], test_id="DUP-01", title="Dup Title")
    existing = [{"test_id": "DUP-01", "title": "Dup Title"}]
    rep = check_reading_test(paper, existing_tests=existing)

    r7 = rep.by_rule("R7")
    assert len(r7) == 1 and r7[0].severity == "tuỳ anh"
    assert rep.stats["question_count"] == 4
    assert rep.stats["passage_count"] == 1
    assert rep.stats["r7_missing_kinds"] == [{"passage": 1, "question_type": "true_false_not_given", "missing": ["FALSE", "NOT GIVEN"]}]
    assert len(rep.by_rule("LINT")) == 1
    assert len(rep.by_rule("DUP")) >= 1

    # Negative R7 (< 4 same answers).
    small = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A.** Text.",
        "questions": [
            {"q_num": i, "question_type": "true_false_not_given", "prompt": f"S{i}", "answer": "TRUE"}
            for i in range(1, 4)
        ],
    }])
    assert check_reading_test(small).by_rule("R7") == []


# ── All 3 Reading parsers integration ─────────────────────────────────────────


def test_real_template_reading_test_06_has_zero_must_fix():
    tdir = Path(__file__).resolve().parents[2] / "frontend/public/templates/reading"
    parsed = build_parsed_reading_test_from_prose(
        (tdir / "IELTS_Reading_Test_06.md").read_text(encoding="utf-8"),
        (tdir / "IELTS_Reading_Test_06_Solution.md").read_text(encoding="utf-8"),
    )
    rep = check_reading_test(parsed)
    assert rep.stats["question_count"] == 40
    assert rep.count_by_severity()["phải sửa"] == 0, [f for f in rep.findings if f.severity == "phải sửa"]


def test_works_with_reading_drill_parser():
    drill_md = """# ILR-RDG-DRL-SENT-L2-T1 — Sample Drill

| Field | Value |
| --- | --- |
| Test ID | ILR-RDG-DRL-SENT-L2-T1 |
| Dạng | Sentence Completion |
| Cấp | L2 Intermediate (target band 6.0–6.5) |
| Chủ đề | Nature |
| Số câu | 2 |

## Passage — Sample

**A.** Annual food consumption rose slowly. Clean water remained abundant.

## Questions 1–2

*Complete the sentences below. Choose ONE WORD ONLY from the passage for each answer.*

1. Annual food ____ rose slowly.
2. Clean ____ remained abundant.
"""
    drill_sol = """# ILR-RDG-DRL-SENT-L2-T1 — Đáp án

## Bảng đáp án nhanh
| Q | Type | Answer | Band | Skill |
| --- | --- | --- | --- | --- |
| 1 | Sentence Completion | consumption | 6.0 | SCAN |
| 2 | Sentence Completion | water | 6.0 | SCAN |

## Phân bố kỹ năng
| Mã | Tên tiếng Việt | Số câu | Các câu |
|----|----------------|--------|---------|
| SCAN | Định vị | 2 | 1, 2 |

## Passage + Bản dịch sát nghĩa

**Đoạn A.** Dịch.
"""
    parsed = build_parsed_reading_test_from_drill(drill_md, drill_sol)
    rep = check_reading_test(parsed)
    assert rep.skill == "reading"
    assert rep.stats["passage_count"] == 1
    assert rep.count_by_severity()["phải sửa"] == 0


def test_works_with_parse_reading_test_structured_md():
    md = """---
content_type: reading_full_test
test_id: FAKE-STRUCT-1412
title: Fake Structured Reading
module: academic
time_limit_minutes: 20
passage_count: 1
total_questions: 1
published: false
passages:
  - passage_order: 1
    slug: fake-struct-p1
    title: Fake Title
    body_markdown: "**A.** Coastal towns relied on wind power."
    questions:
      - q_num: 1
        question_type: sentence_completion
        prompt: "Coastal towns relied on ____ power."
        answer: wind
        alternatives: []
        word_limit: "ONE WORD ONLY"
        skill_tag: detail
---
"""
    parsed = parse_reading_test(md)
    rep = check_reading_test(parsed)
    assert rep.skill == "reading"
    assert rep.stats["question_count"] == 1
    assert rep.count_by_severity()["phải sửa"] == 0


# ── Shapes the importers really produce ───────────────────────────────────────

_WORDS = "carbon tax boat dog northern noise ivory even flow"


def _r4(*questions, body=f"**A**  The {_WORDS} were there."):
    return {f.q_num: f.detail["claimed"] for f in check_reading_test(_fake_paper([{
        "passage_order": 1, "body_markdown": body, "questions": list(questions),
    }])).by_rule("R4")}


def _gap(q_num, answer, steps):
    return {"q_num": q_num, "question_type": "sentence_completion", "prompt": f"Gap {q_num} ____.",
            "answer": answer, "alternatives": [], "word_limit": "ONE WORD ONLY", "solution": {"steps": steps}}


def test_r4_does_not_read_the_first_letters_of_a_word_as_a_label():
    assert _r4(*[_gap(i, w, f"Đáp án là {w}. Chốt: {w}.") for i, w in enumerate(_WORDS.split(), 1)]) == {}


@pytest.mark.parametrize("steps", [
    "The answer is clearly stated.", "The answer is clear.", "Đáp án là rõ ràng.", "The answer is in line 4.", "The answer is found in paragraph A.", "The answer is not hard to find.",
    "Đáp án là boat vì câu cuối nói rõ.", "Chốt: 3.5 boat.", "The wrong answer is dog.",
])
def test_r4_ignores_prose_and_accepts_a_key_followed_by_a_reason(steps):
    assert _r4(_gap(1, "boat", steps)) == {}


def test_r4_reads_the_house_closing_line_and_bold_labels():
    tfng = {"q_num": 2, "question_type": "true_false_not_given", "prompt": "S2", "answer": "TRUE"}
    options = [{"label": "A", "text": "Coal"}, {"label": "B", "text": "Clean energy"}]
    mcq = {"q_num": 3, "question_type": "mcq_single", "prompt": "S3", "answer": "B", "options": options}
    assert _r4(
        _gap(1, "boat", "(3) Chốt: dog."),
        _gap(6, "boat", "The answer is lake."),
        {**tfng, "solution": {"steps": "(3) Chốt: NOT GIVEN."}},
        {**mcq, "solution": {"steps": "Đáp án là **A**."}},
        {**mcq, "q_num": 4, "solution": {"steps": "Đáp án là Clean energy."}},
        {**mcq, "q_num": 5, "solution": {"steps": "Đáp án là Coal."}},
    ) == {1: "dog", 2: "NOT GIVEN", 3: "A", 5: "Coal", 6: "lake"}


@pytest.mark.parametrize("steps, claimed", [
    ("Đáp án là B, C.", None), ("Đáp án là C và B.", None), ("Đáp án là B.", None), ("Đáp án là A, D.", "A, D"),
])
def test_r4_reads_the_list_key_of_a_choose_two_question(steps, claimed):
    found = _r4({"q_num": 1, "question_type": "mcq_multi", "prompt": "Choose TWO letters.", "answer": ["B", "C"],
                 "options": [{"label": x, "text": f"Text {x}"} for x in "ABCD"], "solution": {"steps": steps}})
    assert found == ({1: claimed} if claimed else {})


def test_r4_catches_every_swapped_key_of_the_sample_paper_and_nothing_else():
    tdir = Path(__file__).resolve().parents[2] / "frontend/public/templates/reading"
    parsed = build_parsed_reading_test_from_prose(
        (tdir / "IELTS_Reading_Test_06.md").read_text(encoding="utf-8"),
        (tdir / "IELTS_Reading_Test_06_Solution.md").read_text(encoding="utf-8"),
    )
    assert check_reading_test(parsed).by_rule("R4") == []
    swapped = set()
    for passage in parsed.passages:
        rows = passage["questions"]
        keys = [q["answer"] for q in rows]
        for q, other in zip(rows, keys[1:] + keys[:1]):
            if q["answer"] != other:
                q["answer"], q["alternatives"] = other, []
                swapped.add(q["q_num"])
    assert {f.q_num for f in check_reading_test(parsed).by_rule("R4")} == swapped


def test_limit_is_read_from_the_instruction_field_and_from_other_number_wordings():
    base = {"question_type": "sentence_completion", "alternatives": [], "prompt": "Ran for ____."}
    paper = _fake_paper([{"passage_order": 1, "body_markdown": "**A**  It ran for 3 days.", "questions": [
        {**base, "q_num": 1, "answer": "3 days", "instruction": "Write **ONE WORD AND/OR A NUMBER**."},
        {**base, "q_num": 2, "answer": "ran for 3 days", "instruction": "Write NO MORE THAN **TWO WORDS**."},
        {**base, "q_num": 3, "answer": "3 days", "instruction": "Write ONE WORD AND/OR ONE NUMBER."},
    ]}])
    rep = check_reading_test(paper)
    assert [f.q_num for f in rep.by_rule("R1")] == [2]
    assert not [u for u in rep.unchecked if u.rule == "R1"]


def test_r6_reads_imported_paragraph_labels_and_says_when_it_cannot():
    q = {"q_num": 1, "question_type": "mcq_single", "prompt": "See Paragraph F.", "answer": "A"}

    def run(body, **extra):
        return check_reading_test(_fake_paper([{"passage_order": 1, "body_markdown": body, "questions": [{**q, **extra}]}]))

    imported = run("**A**  One.\n\n**B**  Two.")
    assert [f.detail["label"] for f in imported.by_rule("R6")] == ["F"]
    assert [f.detail["label"] for f in run("One.\n\nTwo.", paragraph_labels=["A", "B"]).by_rule("R6")] == ["F"]
    unlabelled = run("One.\n\nTwo.")
    assert unlabelled.by_rule("R6") == []
    assert [u.q_num for u in unlabelled.unchecked if u.rule == "R6"] == [1]


def test_r6_does_not_read_an_image_address_as_question_text():
    paper = _fake_paper([{"passage_order": 1, "body_markdown": "**A**  A wheel turns.", "questions": [{
        "q_num": 1, "question_type": "diagram_label_completion", "prompt": "Part 1 ____", "answer": "wheel",
        "word_limit": "ONE WORD ONLY", "template": {"image_url": "https://x.test/wheel-diagram.png"},
    }]}])
    assert check_reading_test(paper).by_rule("R6") == []


# ── Grouped mcq_single Choose TWO/THREE & shared word-bank summaries ─────────


def test_grouped_mcq_single_choose_two_and_three_zero_false_positives_and_catches_wrong_conclusion():
    opts = [{"label": x, "text": f"Option {x}"} for x in "ABCDE"]
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A**  Alpha beta gamma delta epsilon.",
        "questions": [
            # Choose TWO pair (2 consecutive mcq_single rows, no explicit `group`).
            {
                "q_num": 1, "question_type": "mcq_single",
                "instruction": "Questions 1-2. Choose TWO letters, A-E.",
                "prompt": "Which TWO benefits are mentioned?",
                "options": opts, "answer": "B",
                "solution": {"steps": "Chốt: B, C."},
            },
            {
                "q_num": 2, "question_type": "mcq_single",
                "instruction": "Questions 1-2. Choose TWO letters, A-E.",
                "prompt": "Which TWO benefits are mentioned?",
                "options": opts, "answer": "C",
                "solution": {"steps": "Đáp án là B."},
            },
            # Choose THREE group (3 consecutive mcq_single rows, no explicit `group`).
            {
                "q_num": 3, "question_type": "mcq_single",
                "instruction": "Questions 3-5. Choose THREE letters, A-E.",
                "prompt": "Which THREE factors are mentioned?",
                "options": opts, "answer": "A",
                "solution": {"steps": "Chốt: A, C, E."},
            },
            {
                "q_num": 4, "question_type": "mcq_single",
                "instruction": "Questions 3-5. Choose THREE letters, A-E.",
                "prompt": "Which THREE factors are mentioned?",
                "options": opts, "answer": "C",
                "solution": {"steps": "Answer is E."},
            },
            {
                "q_num": 5, "question_type": "mcq_single",
                "instruction": "Questions 3-5. Choose THREE letters, A-E.",
                "prompt": "Which THREE factors are mentioned?",
                "options": opts, "answer": "E",
                "solution": {"steps": "Đáp án là A."},
            },
        ],
    }])
    rep = check_reading_test(paper)
    assert rep.by_rule("R4") == []
    assert rep.by_rule("R6") == []

    # Wrong conclusion inside the TWO pair and THREE group must still be flagged by R4.
    paper.passages[0]["questions"][0]["solution"] = {"steps": "Chốt: D."}
    paper.passages[0]["questions"][3]["solution"] = {"steps": "Chốt: B."}
    rep_bad = check_reading_test(paper)
    assert {f.q_num for f in rep_bad.by_rule("R4")} == {1, 4}
    assert rep_bad.by_rule("R6") == []


def test_two_pairs_without_group_in_same_passage_never_merge_keys():
    opts = [{"label": x, "text": f"Option {x}"} for x in "ABCDE"]
    # Case 1: two ungrouped mcq_single Choose TWO pairs (B/C and D/E).
    single_paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A**  First and second pair context.",
        "questions": [
            {
                "q_num": 1, "question_type": "mcq_single",
                "instruction": "Questions 1-2. Choose TWO letters.",
                "prompt": "Which TWO benefits are stated?",
                "options": opts, "answer": "B",
                "solution": {"steps": "Chốt: D."},  # belongs to pair 2 -> MUST flag
            },
            {
                "q_num": 2, "question_type": "mcq_single",
                "instruction": "Questions 1-2. Choose TWO letters.",
                "prompt": "Which TWO benefits are stated?",
                "options": opts, "answer": "C",
                "solution": {"steps": "Chốt: B."},
            },
            {
                "q_num": 3, "question_type": "mcq_single",
                "instruction": "Questions 3-4. Choose TWO letters.",
                "prompt": "Which TWO drawbacks are stated?",
                "options": opts, "answer": "D",
                "solution": {"steps": "Chốt: B."},  # belongs to pair 1 -> MUST flag
            },
            {
                "q_num": 4, "question_type": "mcq_single",
                "instruction": "Questions 3-4. Choose TWO letters.",
                "prompt": "Which TWO drawbacks are stated?",
                "options": opts, "answer": "E",
                "solution": {"steps": "Chốt: D, E."},
            },
        ],
    }])
    rep_single = check_reading_test(single_paper)
    assert {f.q_num for f in rep_single.by_rule("R4")} == {1, 3}
    assert rep_single.by_rule("R6") == []

    # Case 2: two legacy scalar mcq_multi pairs without `group` (previously merged under `pair:mcq_multi`).
    multi_paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A**  First and second legacy multi pair context.",
        "questions": [
            {
                "q_num": 5, "question_type": "mcq_multi",
                "prompt": "Choose TWO benefits.", "options": opts, "answer": "B",
                "solution": {"steps": "Chốt: D."},  # leaked from pair 2 -> MUST flag
            },
            {
                "q_num": 6, "question_type": "mcq_multi",
                "prompt": "Choose TWO benefits.", "options": opts, "answer": "C",
                "solution": {"steps": "Chốt: B, C."},
            },
            {
                "q_num": 7, "question_type": "mcq_multi",
                "prompt": "Choose TWO drawbacks.", "options": opts, "answer": "D",
                "solution": {"steps": "Chốt: C."},  # leaked from pair 1 -> MUST flag
            },
            {
                "q_num": 8, "question_type": "mcq_multi",
                "prompt": "Choose TWO drawbacks.", "options": opts, "answer": "E",
                "solution": {"steps": "Chốt: E."},
            },
        ],
    }])
    rep_multi = check_reading_test(multi_paper)
    assert {f.q_num for f in rep_multi.by_rule("R4")} == {5, 7}
    assert rep_multi.by_rule("R6") == []


def test_shared_word_bank_summary_propagates_options_without_mutating_and_checks_r4():
    word_bank = [
        {"label": "A", "text": "solar"},
        {"label": "B", "text": "wind"},
        {"label": "C", "text": "coal"},
    ]
    q2_raw = {
        "q_num": 2,
        "question_type": "summary_completion",
        "prompt": "Gap 2.",
        "answer": "B",
        "alternatives": [],
        "solution": {"steps": "Chốt: B."},
    }
    paper = _fake_paper([{
        "passage_order": 1,
        "body_markdown": "**A**  Clean energy grew rapidly across coastal towns.",
        "questions": [
            {
                "q_num": 1,
                "question_type": "summary_completion",
                "instruction": "Complete the summary using the list of words, A-C.",
                "prompt": "Gap 1.",
                "template": {"summary_text": "Energy shifted from {{1}} toward {{2}}."},
                "options": word_bank,
                "answer": "A",
                "alternatives": [],
                "solution": {"steps": "Chốt: A."},
            },
            q2_raw,
        ],
    }])
    rep = check_reading_test(paper)
    assert rep.by_rule("R1") == []
    assert [u for u in rep.unchecked if u.rule == "R1"] == []
    assert rep.by_rule("R2") == []
    assert rep.by_rule("R3") == []
    assert rep.by_rule("R4") == []
    assert rep.by_rule("R6") == []
    assert "options" not in q2_raw, "check_reading_test must not mutate caller question dicts"

    # Second gap claiming wrong option letter must still be flagged by R4.
    q2_raw["solution"] = {"steps": "Chốt: C."}
    rep_bad = check_reading_test(paper)
    assert [f.q_num for f in rep_bad.by_rule("R4")] == [2]
    assert [u for u in rep_bad.unchecked if u.rule == "R1"] == []
    assert rep_bad.by_rule("R2") == []


def test_r4_matches_full_option_text_before_leading_label_letter():
    options = [
        {"label": "A", "text": "Old system"},
        {"label": "B", "text": "A new system"},
    ]
    base = {"question_type": "mcq_single", "prompt": "Which option?", "answer": "B", "options": options}
    assert _r4(
        {**base, "q_num": 1, "solution": {"steps": "The answer is A new system."}},
        {**base, "q_num": 2, "solution": {"steps": "Answer is A."}},
        {**base, "q_num": 3, "solution": {"steps": "The answer is Old system."}},
        {**base, "q_num": 4, "solution": {"steps": "The answer is A because it came first."}},
    ) == {2: "A", 3: "Old system", 4: "A"}
