"""P5 / W-6 — all-question-types harness.

Locks the web-readiness contract end-to-end: the listening classifier covers
EVERY supported question type (incl. the P2-P4 additions matching / mcq_multi /
flow_chart_completion), an invented section per new type classifies with 0 unknown, and a
mixed grade smoke (incl. the mcq_multi any-order set) scores sanely.

Signature types (D-3): parses an invented section for each type the first
all-types papers introduced (flow-chart, matching, mixed multi-select) and
asserts 0 unknown blocks.
"""
from __future__ import annotations

import pytest

from services import listening_convert as lc
from services import listening_test_grader as grader

_FLOW_CHART = """## SECTION 3

### Questions 26-28

> Complete the flow-chart below.
> Write NO MORE THAN TWO WORDS for each answer.

#### MAKING A KITE

```
┌──────────────────────────┐
│ Step 1: cut the 26 ______ │
└──────────────────────────┘
             ▼
┌──────────────────────────┐
│ Step 2: tie the 27 ______ │
└──────────────────────────┘
             ▼
┌──────────────────────────┐
│ Step 3: paint the 28 ____ │
└──────────────────────────┘
```
"""

_MATCHING = """## SECTION 3

### Questions 26-28

> Who will do each job?
> Match each job (Questions 26-28) with the correct person (A-C).
> Write the correct letter, A, B or C, next to questions 26-28.

   - **A** Nora
   - **B** Owen
   - **C** Lena

**26.** Buying the paper ___________
**27.** Cutting the frame ___________
**28.** Painting the tail ___________
"""

_MIXED = """## SECTION 3

### Questions 26-30

**List of steps:**
   - **A** buy the paper
   - **B** measure the frame
   - **C** ask for permission
   - **D** test the string
   - **E** take a photograph

> **Questions 26 and 27**
> Choose **TWO** letters, A-E.
> Which **TWO** steps do the students take **before** they go outside?

**26.** ___________
**27.** ___________

> **Questions 28, 29 and 30**
> Choose the correct step (A-E) for each stage. Write the correct letter, A-E.

**28.** Stage one ___________
**29.** Stage two ___________
**30.** Stage three ___________
"""


# ── 1. Classifier covers every type (synthetic, format-faithful) ──────

_TYPE_INSTRUCTIONS = {
    "form_completion":       "> Complete the form below.",
    "table_completion":      "> Complete the table below.",
    "notes_completion":      "> Complete the notes below.",
    "summary_completion":    "> Complete the summary below.",
    "sentence_completion":   "> Complete the sentences below.",
    "short_answer":          "> Answer the questions below.",
    "mcq_3option":           "> Choose the correct letter, A, B or C.",
    "plan_label":            "> Label the campus map below.",          # B1
    "flow_chart_completion": "> Complete the flow-chart below.",        # P2
    "matching":              "> Match each speaker with the correct option (A-G).",  # P3
    "mcq_multi":             "> Choose TWO letters, A-E.",              # P4
}


@pytest.mark.parametrize("expected_kind,instruction", list(_TYPE_INSTRUCTIONS.items()))
def test_classifier_covers_every_type(expected_kind, instruction):
    q_type, template_kind = lc._classify_instruction(instruction)
    assert template_kind == expected_kind, (
        f"{instruction!r} → {template_kind!r}, expected {expected_kind!r}"
    )
    assert q_type != "unknown"


def test_qtype_marker_covers_every_render_kind():
    """Every render kind the marker map advertises resolves (marker-read path)."""
    for kind in ("flow_chart", "matching", "mcq_multi", "plan_label",
                 "form_completion", "short_answer"):
        assert lc._read_qtype_marker(f"<!-- qtype: {kind} -->") is not None


# ── 2. Signature types (D-3): 0 unknown on an invented section ────────

def _blocks(text: str) -> list[dict]:
    sections = lc.split_qp_sections(text)
    return [block for n in sorted(sections) for block in lc.parse_question_blocks(sections[n])]


@pytest.mark.parametrize("text,signature", [
    (_FLOW_CHART, "flow_chart_completion"),
    (_MATCHING, "matching"),
    (_MIXED, "mcq_multi"),
])
def test_signature_section_zero_unknown(text, signature):
    blocks = _blocks(text)
    assert [b["q_range"] for b in blocks if b["q_type"] == "unknown"] == []
    assert signature in {b["template_kind"] for b in blocks}


def test_mixed_heading_splits_into_multi_select_and_matching():
    """One 26-30 heading → mcq_multi (26-27) + matching (28-30)."""
    ranges = {b["q_range"]: b["template_kind"] for b in _blocks(_MIXED)}
    assert ranges == {(26, 27): "mcq_multi", (28, 30): "matching"}


# ── 3. Mixed grade smoke (incl. mcq_multi any-order set) ──────────────

def test_mixed_grade_smoke():
    answer_key = grader.collect_answer_key([
        {"payload": {"template_kind": "form_completion",
                     "answers": [{"q_num": 1, "answer": "Norwick"}]}},
        {"payload": {"template_kind": "matching",
                     "answers": [{"q_num": 2, "answer": "C"}]}},
        {"payload": {"template_kind": "flow_chart_completion",
                     "answers": [{"q_num": 3, "answer": "deadline"}]}},
        {"payload": {"template_kind": "mcq_multi",
                     "answers": [{"q_num": 4, "answer": "B"}, {"q_num": 5, "answer": "D"}]}},
    ])
    user = [
        {"q_num": 1, "user_answer": "norwick"},   # text, case-insensitive → ok
        {"q_num": 2, "user_answer": "c"},            # matching letter → ok
        {"q_num": 3, "user_answer": "wrong"},        # flow-chart text → wrong
        {"q_num": 4, "user_answer": "D"},            # mcq_multi swapped…
        {"q_num": 5, "user_answer": "B"},            # …any-order → both ok (2)
    ]
    res = grader.grade_attempt(user, answer_key)
    assert res["score"] == 4          # 1 + 2(matching) wait: 1,2 ok; 3 wrong; 4,5 ok = 4
    assert res["max_score"] == 5
    by_q = {r["q_num"]: r["correct"] for r in res["per_question"]}
    assert by_q == {1: True, 2: True, 3: False, 4: True, 5: True}
