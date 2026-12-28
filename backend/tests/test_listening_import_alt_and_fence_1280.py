"""Mục 1280 (D-1677): LISTENING-IMPORT-ALT-AND-FENCE-1 behavioral tests.

Commit 1 tests: inline parenthetical alternatives "(hoặc …)" / "(or …)"
inside the shared ``split_slash_parts`` helper, plus preview warnings checked
on the forms AFTER splitting, across unit, full-test, and drill paths.
"""

from __future__ import annotations

import pytest

from services import listening_drill_import as ldi
from services import listening_fulltest_import as lfi
from services.listening_test_grader import answer_matches, collect_answer_key


def _grade(typed: str, canonical: str, alternatives: list[str]) -> bool:
    return bool(answer_matches(typed, canonical, alternatives))


def _invented_fulltest_pack(
    answers: dict[int, str],
    *,
    test_id: str = "SYN-LIS-1280",
    scripts: dict[int, str] | None = None,
    display_transcript_block: str = "",
) -> tuple[str, str, dict]:
    """Build a small purely invented 1-section listening pack."""
    q_lines = "\n".join(f"**{n}.** Item {n}: _______" for n in sorted(answers))
    qp = (
        f"# IELTS LISTENING — {test_id}\n\n"
        "_Accent: BrE · Target band: 6.0_\n\n"
        "## SECTION 1\n\n"
        "### Questions 1–"
        f"{max(answers)}\n\n"
        "<!-- qtype: note_completion -->\n"
        "> Complete the notes below.\n\n"
        f"{q_lines}\n"
    )
    qak_cells = " | ".join(f"**{n}.** {answers[n]}" for n in sorted(answers))
    sol_blocks = []
    tim_questions = {}
    for idx, n in enumerate(sorted(answers)):
        start = float(idx * 5)
        end = start + 4.0
        script = (scripts or {}).get(n, f"W: Sample spoken line for question {n}.")
        sol_blocks.append(
            f"### Q{n} — Item {n}\n"
            f"- **Đáp án:** {answers[n]}\n"
            f"- **Audio:** [▶ nghe](audio://full.mp3?start={start:.1f}&end={end:.1f}&q={n}&section=S1)\n"
            f"- **Script:** {script}\n"
        )
        tim_questions[str(n)] = {"start": start, "end": end}
    sol = (
        f"# IELTS LISTENING — {test_id} — Solution\n\n"
        "## Quick Answer Key\n\n"
        f"| {qak_cells} |\n\n"
        + "\n\n".join(sol_blocks)
        + ("\n\n" + display_transcript_block if display_transcript_block else "")
        + "\n"
    )
    timings = {
        "test_id": test_id,
        "timebase": "seconds",
        "full_test": {"file": "full.mp3", "section_offsets": {"S1": 0.0}},
        "sections": [
            {
                "id": "S1",
                "file": "S1.mp3",
                "duration": float(len(answers) * 6),
                "events": [],
                "turns": [],
                "questions": tim_questions,
            }
        ],
    }
    return qp, sol, timings


def _invented_drill(answers: list[dict], *, test_id: str = "SYN-DRILL-1280") -> dict:
    return {
        "test_id": test_id,
        "title": "Invented drill 1280",
        "sections": [
            {
                "section_number": 1,
                "question_blocks": [
                    {
                        "block_id": "b1",
                        "render": "note",
                        "title": "Notes",
                        "lines": [
                            {"qnum": a["qnum"], "label": f"Item {a['qnum']}: ___"}
                            for a in answers
                        ],
                        "answers": answers,
                    }
                ],
            }
        ],
    }


@pytest.mark.parametrize(
    ("raw", "accepted", "expected_canonical"),
    [
        ("gloves (hoặc glove)", ["gloves", "glove"], "gloves"),
        ("gloves *(hoặc glove)*", ["gloves", "glove"], "gloves"),
        ("gloves **(hoặc glove)**", ["gloves", "glove"], "gloves"),
        ("police (or cops)", ["police", "cops"], "police"),
        ("gloves (Hoặc glove)", ["gloves", "glove"], "gloves"),
        ("gloves (hoặc: glove)", ["gloves", "glove"], "gloves"),
        ("gloves (hoặc (a) glove)", ["gloves", "glove", "a glove"], "gloves"),
        ("coat *(hoặc x)*", ["coat", "x"], "coat"),
    ],
)
def test_split_paren_alternatives_positive_cases(
    raw: str, accepted: list[str], expected_canonical: str
):
    parts, warnings = lfi.split_slash_parts(raw, include_literal=True)
    assert warnings == []
    assert parts[0] == expected_canonical

    canonical, alts = lfi.split_answer_variants(raw)
    assert canonical == expected_canonical
    for form in accepted:
        assert _grade(form, canonical, alts) is True
    assert _grade("unrelated", canonical, alts) is False


@pytest.mark.parametrize(
    ("raw", "expected_parts"),
    [
        ("(or)ganic", ["(or)ganic"]),
        ("(oranges)", ["(oranges)"]),
        ("glove(s)", ["glove(s)"]),
        ("(the) police", ["(the) police"]),
    ],
)
def test_split_paren_alternatives_does_not_touch_negative_cases(
    raw: str, expected_parts: list[str]
):
    parts, warnings = lfi.split_slash_parts(raw, include_literal=True)
    assert parts == expected_parts
    assert warnings == []


def test_split_paren_alternatives_mixed_with_slash_and_multiple_parens():
    assert lfi.split_slash_parts("gloves (hoặc glove) / mittens", include_literal=True) == (
        ["gloves", "mittens", "glove"],
        [],
    )
    assert lfi.split_slash_parts("gloves (hoặc glove / mitten)", include_literal=True) == (
        ["gloves", "glove", "mitten"],
        [],
    )
    assert lfi.split_slash_parts("gloves (hoặc glove) (hoặc mitten)", include_literal=True) == (
        ["gloves", "glove", "mitten"],
        [],
    )
    # Numeric comma inside paren alternative must NOT trigger the comma warning.
    parts, warns = lfi.split_slash_parts("1,000 (hoặc 2,000)", include_literal=True)
    assert parts == ["1,000", "2,000"]
    assert warns == []


@pytest.mark.parametrize(
    ("raw", "expected_substring"),
    [
        ("gloves hoặc glove", "không nằm trong ngoặc"),
        ("gloves (hoặc)", "rỗng"),
        ("gloves (hoặc glove, mitten)", "dấu phẩy"),
    ],
)
def test_split_slash_parts_warns_on_malformed_alt_forms_after_splitting(
    raw: str, expected_substring: str
):
    _parts, warns = lfi.split_slash_parts(raw, include_literal=True)
    assert warns, f"expected warning for {raw!r}"
    assert any(expected_substring in w for w in warns)


def test_fulltest_import_handles_paren_alternatives_and_warnings():
    qp, sol, tim = _invented_fulltest_pack(
        {
            1: "gloves (hoặc glove)",
            2: "gloves **(hoặc glove)**",
            3: "police (or cops)",
            4: "gloves (hoặc (a) glove)",
            5: "(or)ganic",
            6: "gloves hoặc glove",
            7: "gloves (hoặc)",
            8: "gloves (hoặc glove, mitten)",
        }
    )
    parsed = lfi.parse_fulltest(qp, sol, tim)
    assert parsed.errors == []
    secs = lfi.build_section_persistence(parsed, qp)
    ex_rows = [ex for sec in secs for ex in sec["exercise_rows"]]
    key = {item["q_num"]: item for item in collect_answer_key(ex_rows)}

    assert key[1]["answer"] == "gloves"
    assert _grade("glove", key[1]["answer"], key[1]["alternatives"]) is True
    assert _grade("gloves", key[1]["answer"], key[1]["alternatives"]) is True
    assert _grade("glove", key[2]["answer"], key[2]["alternatives"]) is True
    assert _grade("cops", key[3]["answer"], key[3]["alternatives"]) is True
    assert _grade("a glove", key[4]["answer"], key[4]["alternatives"]) is True
    assert _grade("glove", key[4]["answer"], key[4]["alternatives"]) is True
    assert key[5]["answer"] == "ganic"
    assert key[5]["alternatives"] == ["organic"]

    # Warnings emitted for Q6, Q7, Q8; NO false-alarm warning for Q1–Q5.
    for clean_q in (1, 2, 3, 4, 5):
        assert not [w for w in parsed.warnings if w.startswith(f"Q{clean_q}:")]
    assert any(w.startswith("Q6:") and "không nằm trong ngoặc" in w for w in parsed.warnings)
    assert any(w.startswith("Q7:") and "rỗng" in w for w in parsed.warnings)
    assert any(w.startswith("Q8:") and "dấu phẩy" in w for w in parsed.warnings)


def test_drill_import_keeps_display_text_grades_clean_and_no_false_warning():
    drill = _invented_drill(
        [
            {"qnum": 1, "answer": "gloves (hoặc glove)"},
            {"qnum": 2, "answer": "gloves (hoặc (a) glove)"},
            {"qnum": 3, "answer": "police (or cops)"},
            {"qnum": 4, "answer": "(or)ganic"},
            {"qnum": 5, "answer": "gloves hoặc glove"},
            {"qnum": 6, "answer": "gloves (hoặc)"},
            {"qnum": 7, "answer": "gloves (hoặc glove, mitten)"},
        ]
    )
    parsed = ldi.parse_drill(drill)
    assert parsed.errors == []
    by_q = {
        a["q_num"]: a
        for ex in parsed.exercise_rows
        for a in (ex["payload"].get("answers") or [])
    }

    # Accepted behaviour: drill keeps verbatim answer string for learner display,
    # while alternatives let the grader accept every split form.
    assert by_q[1]["answer"] == "gloves (hoặc glove)"
    assert _grade("glove", by_q[1]["answer"], by_q[1]["alternatives"]) is True
    assert _grade("gloves", by_q[1]["answer"], by_q[1]["alternatives"]) is True
    assert _grade("glove", by_q[2]["answer"], by_q[2]["alternatives"]) is True
    assert _grade("a glove", by_q[2]["answer"], by_q[2]["alternatives"]) is True
    assert _grade("cops", by_q[3]["answer"], by_q[3]["alternatives"]) is True

    # NO false-alarm warning on valid split forms Q1–Q4; warnings only on Q5–Q7.
    for clean_q in (1, 2, 3, 4):
        assert not [w for w in parsed.warnings if w.startswith(f"Q{clean_q}:")]
    assert any(w.startswith("Q5:") and "không nằm trong ngoặc" in w for w in parsed.warnings)
    assert any(w.startswith("Q6:") and "rỗng" in w for w in parsed.warnings)
    assert any(w.startswith("Q7:") and "dấu phẩy" in w for w in parsed.warnings)
