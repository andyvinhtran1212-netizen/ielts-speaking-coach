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
            f"**Answer:** {answers[n]}\n"
            f"[▶ nghe](audio://full.mp3?start={start:.1f}&end={end:.1f}&q={n}&section=S1)\n"
            f"**Script:** {script}\n"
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


# ── Commit 2: strip markdown triple-backtick fences from transcripts ─────────


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("```text\nW: Hello there.\nM: Hi!\n```", "W: Hello there.\nM: Hi!"),
        ("```\nW: Hello there.\nM: Hi!\n```", "W: Hello there.\nM: Hi!"),
        ("```W: hi there```", "W: hi there"),
        ("  ```text\n  W: Indented line.\n  ```", "W: Indented line."),
        ("  ```\n  W: Indented line.\n  ```", "W: Indented line."),
    ],
)
def test_join_section_transcript_strips_all_three_fence_shapes(raw: str, expected: str):
    out = lfi.join_section_transcript({1: [raw]}, [], 1)
    assert out == expected
    assert "```" not in out


def test_fulltest_and_dup_check_share_defenced_transcript_and_detect_double_import():
    from routers.listening import admin_import
    from services import content_duplicate_check as dup

    class _MiniQuery:
        def __init__(self, rows: list[dict]):
            self._rows = rows

        def select(self, *_a, **_k):
            return self

        def eq(self, col, val):
            self._rows = [r for r in self._rows if r.get(col) == val]
            return self

        def neq(self, col, val):
            self._rows = [r for r in self._rows if r.get(col) != val]
            return self

        def order(self, *_a, **_k):
            return self

        def limit(self, n):
            self._rows = self._rows[:n]
            return self

        def range(self, start, end):
            self._rows = self._rows[start : end + 1]
            return self

        def execute(self):
            return type("Resp", (), {"data": list(self._rows)})()

    class _MiniDB:
        def __init__(self, tables: dict[str, list[dict]]):
            self._tables = tables

        def table(self, name: str):
            return _MiniQuery(list(self._tables.get(name, [])))

    # 1) Package WITH '# Transcript (bản đọc)' containing all 3 fence shapes.
    fenced_display = (
        "# Transcript (bản đọc)\n\n"
        "## Section 1\n\n"
        "```text\n"
        "W: Multi line opening turn.\n"
        "M: Multi line reply turn.\n"
        "```\n\n"
        "```W: hi there```\n\n"
        "  ```text\n"
        "  W: Indented closing line.\n"
        "  ```\n\n"
        "# End"
    )
    qp, sol, tim = _invented_fulltest_pack(
        {1: "gloves"},
        test_id="SYN-FENCE-V12",
        display_transcript_block=fenced_display,
    )
    parsed = lfi.parse_fulltest(qp, sol, tim)
    assert parsed.errors == []
    secs = lfi.build_section_persistence(parsed, qp)
    stored_transcript = secs[0]["content_row"]["transcript"]
    assert "```" not in stored_transcript
    assert "Multi line opening turn." in stored_transcript
    assert "W: hi there" in stored_transcript
    assert "W: Indented closing line." in stored_transcript
    assert not stored_transcript.startswith("text")

    dup_sections = admin_import._fulltest_dup_sections(parsed)
    assert dup_sections == [(1, stored_transcript)]

    # 2) Package WITHOUT '# Transcript (bản đọc)' (v1.1 fallback) imported TWICE:
    #    both scripts carry triple-backtick fences, and the 2nd run MUST still
    #    report a 100% duplicate against what the 1st run stored.
    long_speech = " ".join(f"token{i}" for i in range(60))
    qp_v11, sol_v11, tim_v11 = _invented_fulltest_pack(
        {1: "gloves"},
        test_id="SYN-FENCE-V11-A",
        scripts={1: f"```text\nW: {long_speech}\n```"},
    )
    parsed_first = lfi.parse_fulltest(qp_v11, sol_v11, tim_v11)
    assert parsed_first.errors == []
    assert parsed_first.display_transcript == {}
    first_stored = lfi.build_section_persistence(parsed_first, qp_v11)[0]["content_row"]["transcript"]
    assert "```" not in first_stored
    assert long_speech in first_stored

    qp_v11_second, sol_v11_second, tim_v11_second = _invented_fulltest_pack(
        {1: "gloves"},
        test_id="SYN-FENCE-V11-B",
        scripts={1: f"```text\nW: {long_speech}\n```"},
    )
    parsed_second = lfi.parse_fulltest(qp_v11_second, sol_v11_second, tim_v11_second)
    assert parsed_second.errors == []
    second_sections = admin_import._fulltest_dup_sections(parsed_second)
    assert second_sections == [(1, first_stored)]

    db = _MiniDB(
        {
            "listening_tests": [
                {"id": "lt-1", "test_id": "SYN-FENCE-V11-A", "title": "First", "status": "draft"}
            ],
            "listening_content": [
                {"id": "lc-1", "test_id": "lt-1", "section_num": 1, "transcript": first_stored}
            ],
        }
    )
    matches, warnings = dup.check_listening_duplicates(
        db,
        test_id="SYN-FENCE-V11-B",
        raw_title="Second",
        sections=second_sections,
    )
    assert len(matches) == 1
    assert matches[0]["ma_trung"] == "SYN-FENCE-V11-A"
    assert any("section 1" in w and "100%" in w for w in warnings)


@pytest.mark.parametrize(
    "layout",
    [
        "{a}\n\n{b}\n\n{c}",
        "```text\n{a}\n\n{b}\n\n{c}\n```",
        "```text\n\n{a}\n\n{b}\n\n{c}\n\n```",
        "```\n{a}\n```\n\n```\n\n{b}\n\n```\n\n{c}",
    ],
)
def test_question_anchors_point_at_their_line_whatever_the_fence_layout(layout: str):
    """Anchors are paragraph indexes into the stored transcript (review highlight)."""
    a = "W: The harbour walk starts beside the old stone lighthouse on Friday morning."
    b = "M: Visitors should bring warm clothes because the wind there is very strong."
    c = "W: Afterwards everybody returns by minibus to the village community centre."
    block = (
        "# Transcript (bản đọc)\n\n## Section 1\n\n"
        + layout.format(a=a, b=b, c=c)
        + "\n\n# Audio Transcript / Script đầy đủ\n\n### SECTION 1 (S1)\n\n"
        + f"**[Man]**\n{b[3:]} (Q1)\n\n**[Woman]**\n{c[3:]} (Q2)\n\n# End"
    )
    qp, sol, tim = _invented_fulltest_pack(
        {1: "clothes", 2: "minibus"}, display_transcript_block=block
    )
    section = lfi.build_section_persistence(lfi.parse_fulltest(qp, sol, tim), qp)[0]
    # Same split as the review page (listening-review-model.mjs).
    paragraphs = [
        p.strip() for p in section["content_row"]["transcript"].split("\n\n") if p.strip()
    ]
    anchors: dict[str, int] = {}
    for ex in section["exercise_rows"]:
        anchors.update(ex["payload"]["transcript_anchors"])
    assert {q: paragraphs[i] for q, i in anchors.items()} == {"1": b, "2": c}
