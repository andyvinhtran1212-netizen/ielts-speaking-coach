"""Mục 770 (D-958): LISTENING-CHOOSE-COUNT-GATE-1 behavioral tests."""

from __future__ import annotations

from services import listening_convert as lc
from services import listening_drill_import as ldi
from services import listening_fulltest_import as lfi


def _solution(qnums: list[int], ans: str = "A") -> str:
    lines = ["## Quick Answer Key", ""]
    for n in qnums:
        lines.append(f"{n}. {ans}")
    lines.append("")
    return "\n".join(lines)


def _timings(section_num: int = 1) -> dict:
    return {
        "full_test": None,
        "sections": [{"id": f"S{section_num}", "duration_seconds": 60, "questions": []}],
    }


def _qp_section(body: str) -> str:
    return f"## SECTION 1\n\n{body}\n"


_OPTIONS_AE = "\n".join([
    "- **A** Option A",
    "- **B** Option B",
    "- **C** Option C",
    "- **D** Option D",
    "- **E** Option E",
])


def test_extract_choose_count_strips_markdown_and_prefers_verb_number():
    assert lc._extract_choose_count("Which **TWO** of the three options are right?") == 2
    assert lc._extract_choose_count("Which TWO of the three options are right?") == 2
    assert lc._extract_choose_count("Choose _THREE_ letters, A-F.") == 3
    assert lc._extract_choose_count("Choose `TWO` letters, A-E.") == 2
    assert lc._extract_choose_count("Choose FOUR letters, A-F.") == 4
    assert lc._extract_choose_count("Pick three answers.") == 3
    assert lc._extract_choose_count("Choose letters.") == 2


def test_two_choose_two_with_hyphen_marker_errors_and_warns_only_bad_line():
    qp = _qp_section(f"""### Questions 21-24
> Choose TWO letters, A-E.

> **Questions 21 and 22**
**21.** ___
**22.** ___
{_OPTIONS_AE}

> **Questions 23-24**
**23.** ___
**24.** ___
{_OPTIONS_AE}
""")
    res = lfi.parse_fulltest(qp, _solution([21, 22, 23, 24]), _timings())
    assert any("21-24" in e and "> **Questions 21 and 22**" in e for e in res.errors)
    # Only the malformed line ("23-24") should trigger a warning, NOT "21 and 22".
    sub_warnings = [w for w in res.warnings if "tiêu đề con" in w]
    assert len(sub_warnings) == 1
    assert "Questions 23-24" in sub_warnings[0]
    assert "> **Questions 23 and 24**" in sub_warnings[0]


def test_two_choose_two_missing_blockquote_marker_errors_and_warns():
    qp = _qp_section(f"""### Questions 21-24
> Choose TWO letters, A-E.

**Questions 21 and 22**
**21.** ___
**22.** ___
{_OPTIONS_AE}

> **Questions 23 and 24**
**23.** ___
**24.** ___
{_OPTIONS_AE}
""")
    res = lfi.parse_fulltest(qp, _solution([21, 22, 23, 24]), _timings())
    assert any("21-24" in e and "chọn 2" in e and "4 câu" in e for e in res.errors)
    sub_warnings = [w for w in res.warnings if "tiêu đề con" in w]
    assert len(sub_warnings) == 1
    assert "Questions 21 and 22" in sub_warnings[0]


def test_two_choose_two_valid_and_choose_three_valid_pass_cleanly():
    qp2 = _qp_section(f"""### Questions 21-24
> Choose TWO letters, A-E.

> **Questions 21 and 22**
**21.** ___
**22.** ___
{_OPTIONS_AE}

> **Questions 23 and 24**
**23.** ___
**24.** ___
{_OPTIONS_AE}
""")
    res2 = lfi.parse_fulltest(qp2, _solution([21, 22, 23, 24]), _timings())
    assert not [e for e in res2.errors if "21-24" in e or "chọn 2" in e]
    assert not [w for w in res2.warnings if "tiêu đề con" in w]
    assert len(res2.questions) == 4

    qp3 = _qp_section(f"""### Questions 11-13
> Choose THREE letters, A-E.

**11.** ___
**12.** ___
**13.** ___
{_OPTIONS_AE}
""")
    res3 = lfi.parse_fulltest(qp3, _solution([11, 12, 13]), _timings())
    assert not [e for e in res3.errors if "chọn 3" in e]
    assert len(res3.questions) == 3


def test_which_bold_two_of_three_options_with_2_questions_passes():
    qp = _qp_section(f"""### Questions 5-6
> Which **TWO** of the three options does the speaker mention?

**5.** ___
**6.** ___
{_OPTIONS_AE}
""")
    res = lfi.parse_fulltest(qp, _solution([5, 6]), _timings())
    assert not [e for e in res.errors if "chọn" in e]

    qp_plain = qp.replace("**TWO**", "TWO")
    res_plain = lfi.parse_fulltest(qp_plain, _solution([5, 6]), _timings())
    assert not [e for e in res_plain.errors if "chọn" in e]


def test_choose_two_with_1_or_3_questions_reports_distinct_deficit_and_excess_messages():
    qp_1 = _qp_section(f"""### Questions 1-2
> Choose TWO letters, A-E.

**1.** ___
{_OPTIONS_AE}
""")
    res_1 = lfi.parse_fulltest(qp_1, _solution([1]), _timings())
    assert any("**N.** ___" in e and "1-2" in e for e in res_1.errors)

    qp_3 = _qp_section(f"""### Questions 1-3
> Choose TWO letters, A-E.

**1.** ___
**2.** ___
**3.** ___
{_OPTIONS_AE}
""")
    res_3 = lfi.parse_fulltest(qp_3, _solution([1, 2, 3]), _timings())
    assert any("tách nhóm" in e and "1-3" in e and "> **Questions 1 and 2**" in e for e in res_3.errors)


def test_matching_followed_by_choose_two_triggers_narrow_error():
    qp = _qp_section(f"""### Questions 1-4
> What does the speaker say about each item? Write the correct letter, A-E.

**1.** Item one
**2.** Item two

> Choose **TWO** letters, A-E.
**3.** ___
**4.** ___
{_OPTIONS_AE}
""")
    res = lfi.parse_fulltest(qp, _solution([1, 2, 3, 4]), _timings())
    assert any("mcq_multi" in e and "Choose TWO/THREE letters" in e for e in res.errors)


def test_parse_drill_select_mismatch_errors_and_absent_select_passes():
    bad = {
        "test_id": "DRILL-SEL-BAD",
        "title": "Select mismatch",
        "sections": [{
            "section_number": 1,
            "question_blocks": [{
                "block_id": "b1",
                "render": "mcq_multi",
                "select": 2,
                "qnums": [1, 2, 3],
                "prompt": "Pick two",
                "options": [{"letter": "A", "text": "a"}, {"letter": "B", "text": "b"}, {"letter": "C", "text": "c"}],
                "answers": [
                    {"qnum": 1, "answer": "A"},
                    {"qnum": 2, "answer": "B"},
                    {"qnum": 3, "answer": "C"},
                ],
            }],
        }],
    }
    res_bad = ldi.parse_drill(bad, _timings())
    assert any("select=2" in e and "3" in e for e in res_bad.errors)

    absent = {
        **bad,
        "test_id": "DRILL-SEL-NONE",
        "sections": [{
            "section_number": 1,
            "question_blocks": [{k: v for k, v in bad["sections"][0]["question_blocks"][0].items() if k != "select"}],
        }],
    }
    res_absent = ldi.parse_drill(absent, _timings())
    assert not [e for e in res_absent.errors if "select=" in e]
