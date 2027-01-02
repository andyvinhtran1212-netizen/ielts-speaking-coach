"""Mục 1413 · D-1877 (PAPER-CHECK-LISTENING-1): behavioral tests for Listening checks.

All inline papers below are FAKE fixtures. Also runs the real existing Listening
template (``frontend/public/templates/listening/``, 40 questions) and verifies
zero ``"phải sửa"`` findings, plus tests ``parse_drill`` against the real drill
fixtures in ``backend/tests/fixtures/drills/``.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from services.listening_drill_import import parse_drill
from services.listening_fulltest_import import build_section_persistence, parse_fulltest
from services.paper_check import (
    WPM_SHOULD_FIX_THRESHOLD,
    WPM_WARN_THRESHOLD,
    check_listening_drill,
    check_listening_sections,
)


def _fake_section(
    *,
    section_num: int = 1,
    segments: list[dict] | None = None,
    transcript_source: str = "fulltext",
    transcript: str = "sample",
    exercises: list[dict] | None = None,
) -> list[dict]:
    """Build a synthetic build_section_persistence-shaped list (FAKE fixture)."""
    return [{
        "section_num": section_num,
        "content_row": {
            "transcript": transcript,
            "metadata": {
                "transcript_source": transcript_source,
                "dictation_segments": segments if segments is not None else [],
            },
        },
        "exercise_rows": exercises if exercises is not None else [],
    }]


def _ex(
    *,
    kind: str = "notes_completion",
    instruction: str = "Write ONE WORD ONLY for each answer.",
    questions: list[dict],
    answers: list[dict],
    solutions: dict | None = None,
    windows: dict | None = None,
    metadata: dict | None = None,
) -> dict:
    return {
        "exercise_type": kind,
        "order_num": 1,
        "payload": {
            "template_kind": kind,
            "instruction": instruction,
            "questions": questions,
            "answers": answers,
            "solutions": solutions or {},
            "audio_windows": windows or {},
            "metadata": metadata or {},
        },
    }


def test_l1_solution_answer_mismatch_and_slash_match():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "The answer is twelve books."}],
        exercises=[_ex(
            instruction="Write ONE WORD AND/OR A NUMBER for each answer.",
            questions=[{"q_num": 1, "prompt": "Count"}, {"q_num": 2, "prompt": "Other"}],
            answers=[{"q_num": 1, "answer": "12", "alternatives": ["twelve"]}, {"q_num": 2, "answer": "12", "alternatives": []}],
            solutions={
                "1": {"answer": "12 / twelve"},
                "2": {"answer": "15"},
            },
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=20.0)
    assert [(f.q_num, f.severity) for f in rep.by_rule("L1")] == [(2, "phải sửa")]


def test_l2_solution_conclusion_mismatch_and_clean():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "It is river water."}],
        exercises=[_ex(
            questions=[{"q_num": 1, "prompt": "Source"}, {"q_num": 2, "prompt": "Clean"}],
            answers=[{"q_num": 1, "answer": "river"}, {"q_num": 2, "answer": "water"}],
            solutions={
                "1": {"why_correct": "The answer is lake."},
                "2": {"why_correct": "The answer block answered clearly. Đáp án là water."},
            },
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=20.0)
    assert [f.q_num for f in rep.by_rule("L2")] == [1]


def test_l3_script_quote_missing_and_matching():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "We meet at the old railway station every Tuesday."}],
        exercises=[_ex(
            questions=[{"q_num": 1, "prompt": "Place"}, {"q_num": 2, "prompt": "Old"}],
            answers=[{"q_num": 1, "answer": "station"}, {"q_num": 2, "answer": "station"}],
            solutions={
                "1": {"script": "```\n[M-BrE] We meet at the old railway station. (Q1)\n```"},
                "2": {"script": "```\n[M-BrE] Meet near the brand new harbour library.\n```"},
            },
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=20.0)
    assert [f.q_num for f in rep.by_rule("L3")] == [2]


def test_l4_and_l4b_distinguish_plain_words_from_numbers_and_spelled():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "We arrived safely at the harbour with boxes."}],
        exercises=[_ex(
            instruction="Write ONE WORD AND/OR A NUMBER for each answer.",
            questions=[{"q_num": 1, "prompt": "A"}, {"q_num": 2, "prompt": "B"}, {"q_num": 3, "prompt": "C"}],
            answers=[
                {"q_num": 1, "answer": "harbour"},
                {"q_num": 2, "answer": "mountain"},
                {"q_num": 3, "answer": "14:30"},
            ],
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=20.0)
    assert [(f.q_num, f.severity) for f in rep.by_rule("L4")] == [(2, "nên sửa")]
    assert [(f.q_num, f.severity) for f in rep.by_rule("L4b")] == [(3, "tuỳ anh")]


def test_l5_outside_audio_window_and_inside_audio_window():
    rows = _fake_section(
        segments=[
            {"idx": 0, "start": 0.0, "end": 10.0, "text": "First mention is alpha."},
            {"idx": 1, "start": 10.0, "end": 20.0, "text": "Second mention is beta."},
        ],
        exercises=[_ex(
            questions=[{"q_num": 1, "prompt": "One"}, {"q_num": 2, "prompt": "Two"}],
            answers=[{"q_num": 1, "answer": "alpha"}, {"q_num": 2, "answer": "alpha"}],
            windows={"1": {"start": 0.0, "end": 10.0}, "2": {"start": 10.0, "end": 20.0}},
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=25.0)
    assert [f.q_num for f in rep.by_rule("L5")] == [2]


def test_l6_wpm_thresholds_never_must_fix():
    assert WPM_WARN_THRESHOLD == 170 and WPM_SHOULD_FIX_THRESHOLD == 180
    # 31 words in 10s = 186 WPM -> nên sửa
    fast = " ".join(["word"] * 31)
    rep_fast = check_listening_sections(_fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": fast}],
    ), audio_duration_seconds=15.0)
    l6_fast = rep_fast.by_rule("L6")
    assert len(l6_fast) == 1 and l6_fast[0].severity == "nên sửa"

    # 29 words in 10s = 174 WPM -> tuỳ anh
    mid = " ".join(["word"] * 29)
    rep_mid = check_listening_sections(_fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": mid}],
    ), audio_duration_seconds=15.0)
    l6_mid = rep_mid.by_rule("L6")
    assert len(l6_mid) == 1 and l6_mid[0].severity == "tuỳ anh"

    # 20 words in 10s = 120 WPM -> clean
    slow = " ".join(["word"] * 20)
    rep_slow = check_listening_sections(_fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": slow}],
    ), audio_duration_seconds=15.0)
    assert rep_slow.by_rule("L6") == []


def test_l7_out_of_order_windows_and_l8_audio_too_short():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 30.0, "text": "alpha beta"}],
        exercises=[_ex(
            kind="sentence_completion",
            questions=[{"q_num": 1, "prompt": "A"}, {"q_num": 2, "prompt": "B"}],
            answers=[{"q_num": 1, "answer": "alpha"}, {"q_num": 2, "answer": "beta"}],
            windows={"1": {"start": 15.0, "end": 25.0}, "2": {"start": 5.0, "end": 12.0}},
        )],
    )
    rep = check_listening_sections(rows, audio_duration_seconds=20.0)
    assert [(f.q_num, f.severity) for f in rep.by_rule("L7")] == [(2, "tuỳ anh")]
    assert [(f.severity) for f in rep.by_rule("L8")] == ["phải sửa"]


def test_l9_variants_respect_number_forms_flag_and_word_limit():
    rows = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "We bought twelve tickets."}],
        exercises=[_ex(
            instruction="Write ONE WORD AND/OR A NUMBER for each answer.",
            questions=[{"q_num": 1, "prompt": "Qty"}],
            answers=[{"q_num": 1, "answer": "twelve"}],
        )],
    )
    rep_off = check_listening_sections(rows, audio_duration_seconds=15.0, number_forms=False)
    assert rep_off.by_rule("L9") and "12" in rep_off.by_rule("L9")[0].detail["suggested"]
    rep_on = check_listening_sections(rows, audio_duration_seconds=15.0, number_forms=True)
    assert rep_on.by_rule("L9") == []


def test_unchecked_cases_all_reported_explicitly():
    # joined-extracts
    r1 = check_listening_sections(_fake_section(transcript_source="joined-extracts"))
    assert any("joined-extracts" in u.reason for u in r1.unchecked)
    assert any(u.rule == "L8" for u in r1.unchecked)
    # placeholder transcript
    r2 = check_listening_sections(_fake_section(
        transcript="(Transcript chi tiết theo từng câu — xem bài chữa.)",
        segments=[],
    ))
    assert any("giữ chỗ" in u.reason for u in r2.unchecked)
    # missing segment timestamps
    r3 = check_listening_sections(_fake_section(segments=[{"idx": 0, "text": "hello world"}]))
    assert any(u.rule == "L6" for u in r3.unchecked)
    # missing audio_window
    r4 = check_listening_sections(_fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 5.0, "text": "alpha"}],
        exercises=[_ex(questions=[{"q_num": 1, "prompt": "A"}], answers=[{"q_num": 1, "answer": "alpha"}])],
    ), audio_duration_seconds=10.0)
    assert any(u.rule == "L5/L7" for u in r4.unchecked)


def test_real_template_listening_test_has_zero_must_fix():
    tdir = Path(__file__).resolve().parents[2] / "frontend/public/templates/listening"
    q = (tdir / "ILR_LIS_001_Question_Paper.md").read_text(encoding="utf-8")
    s = (tdir / "ILR_LIS_001_Solution.md").read_text(encoding="utf-8")
    t = json.loads((tdir / "timings.json").read_text(encoding="utf-8"))
    rows = build_section_persistence(parse_fulltest(q, s, t), q)
    # Compute full-test end duration from timings so L8 runs cleanly.
    offsets = (t.get("full_test") or {}).get("section_offsets") or {}
    total_dur = max(
        float(offsets.get(sec["id"], 0.0)) + float(sec.get("duration", 0.0))
        for sec in t.get("sections", [])
    )
    rep = check_listening_sections(rows, audio_duration_seconds=total_dur, test_id=t.get("test_id"))
    assert rep.stats["question_count"] == 40
    assert rep.count_by_severity()["phải sửa"] == 0, [f for f in rep.findings if f.severity == "phải sửa"]


def test_works_with_real_listening_drill_fixtures():
    ddir = Path(__file__).resolve().parent / "fixtures" / "drills"
    checked = 0
    for df in sorted(ddir.glob("*.json")):
        if df.name.endswith(".timings.json"):
            continue
        parsed = parse_drill(json.loads(df.read_text(encoding="utf-8")))
        rep = check_listening_drill(parsed)
        assert rep.skill == "listening"
        assert rep.stats["section_count"] == 1
        # Real drill fixtures lack dictation_segments -> must be reported in unchecked, never skipped silently.
        assert any(u.rule == "L3-L6" for u in rep.unchecked)
        checked += 1
    assert checked >= 10


def _choose_two(solutions: dict) -> list[dict]:
    options = [{"label": c, "text": f"Text {c}"} for c in "ABCDE"]
    return _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "Something is said here."}],
        exercises=[_ex(
            kind="mcq_multi", instruction="Choose TWO letters, A-E.", solutions=solutions,
            questions=[{"q_num": n, "prompt": "Which TWO?", "group": "g", "options": options} for n in (21, 22)],
            answers=[{"q_num": 21, "answer": "B"}, {"q_num": 22, "answer": "D"}],
        )],
    )


@pytest.mark.parametrize("first, second, flagged", [
    ("D", "B", []), ("B, D", "B và D", []), ("B", "C", [22]), ("B, C", "D", [21]),
])
def test_l1_accepts_either_letter_or_the_whole_pair_of_choose_two(first, second, flagged):
    rep = check_listening_sections(_choose_two({"21": {"answer": first}, "22": {"answer": second}}))
    assert [f.q_num for f in rep.by_rule("L1")] == flagged


def test_l2_uses_the_same_reading_of_a_conclusion_as_r4():
    rep = check_listening_sections(_choose_two({
        "21": {"why_correct": "Đáp án là B, D."}, "22": {"why_correct": "Chốt: **C**."},
    }))
    assert [(f.q_num, f.detail["claimed"]) for f in rep.by_rule("L2")] == [(22, "C")]


def test_report_names_the_number_rule_that_was_really_used():
    rows = _choose_two({})
    off, on = (check_listening_sections(rows, number_forms=flag).policy_label for flag in (False, True))
    assert "không đổi giữa số và chữ" in off and "có nhận số" in on


def test_l5_flags_window_with_no_overlapping_segment_and_unchecked_without_bounds():
    # Transcript segments have valid start/end (0–5s), window 20–30s overlaps none -> L5 finding.
    with_bounds = _fake_section(
        segments=[{"idx": 0, "start": 0.0, "end": 5.0, "text": "The harbour opened early."}],
        exercises=[_ex(
            kind="sentence_completion",
            instruction="Write ONE WORD ONLY.",
            questions=[{"q_num": 1, "prompt": "The ____ opened early."}],
            answers=[{"q_num": 1, "answer": "harbour"}],
            windows={"1": {"start": 20.0, "end": 30.0}},
        )],
    )
    rep_bounds = check_listening_sections(with_bounds)
    l5 = rep_bounds.by_rule("L5")
    assert len(l5) == 1 and l5[0].q_num == 1
    assert l5[0].detail.get("no_overlapping_segment") is True

    # Transcript segments lack start/end -> L5 lands in unchecked, not silent pass or false finding.
    without_bounds = _fake_section(
        segments=[{"idx": 0, "text": "The harbour opened early."}],
        exercises=[_ex(
            kind="sentence_completion",
            instruction="Write ONE WORD ONLY.",
            questions=[{"q_num": 1, "prompt": "The ____ opened early."}],
            answers=[{"q_num": 1, "answer": "harbour"}],
            windows={"1": {"start": 20.0, "end": 30.0}},
        )],
    )
    rep_nobounds = check_listening_sections(without_bounds)
    assert rep_nobounds.by_rule("L5") == []
    assert any(u.rule == "L5" and u.q_num == 1 for u in rep_nobounds.unchecked)


def test_l8_stays_unchecked_for_drill_with_declared_duration_but_no_measured_audio():
    from types import SimpleNamespace

    drill_result = SimpleNamespace(
        section_num=1,
        test_metadata={"test_id": "FAKE-DRILL-L8"},
        audio_duration_seconds=120.0,  # declared in timings.json, NOT measured from audio file
        content_row={
            "transcript": "The harbour opened early.",
            "metadata": {
                "transcript_source": "fulltext",
                "dictation_segments": [{"idx": 0, "start": 0.0, "end": 5.0, "text": "The harbour opened early."}],
            },
        },
        exercise_rows=[_ex(
            kind="sentence_completion",
            instruction="Write ONE WORD ONLY.",
            questions=[{"q_num": 1, "prompt": "The ____ opened early."}],
            answers=[{"q_num": 1, "answer": "harbour"}],
            windows={"1": {"start": 0.0, "end": 180.0}},
        )],
    )
    rep = check_listening_drill(drill_result, audio_duration_seconds=None)
    assert rep.by_rule("L8") == []
    assert rep.stats["audio_duration_seconds"] is None
    assert any(u.rule == "L8" for u in rep.unchecked)


def test_l2_matches_full_option_text_before_leading_label_letter():
    options = [
        {"label": "A", "text": "Old system"},
        {"label": "B", "text": "A new system"},
    ]

    def _rows(answer: str, why_correct: str) -> list[dict]:
        return _fake_section(
            segments=[{"idx": 0, "start": 0.0, "end": 10.0, "text": "A new system replaced the old system."}],
            exercises=[_ex(
                kind="mcq_single",
                instruction="Choose the correct letter, A or B.",
                questions=[{"q_num": 1, "prompt": "Which system?", "options": options}],
                answers=[{"q_num": 1, "answer": answer}],
                solutions={"1": {"why_correct": why_correct}},
            )],
        )

    assert check_listening_sections(_rows("B", "The answer is A new system.")).by_rule("L2") == []
    l2_bad = check_listening_sections(_rows("A", "The answer is A new system.")).by_rule("L2")
    assert len(l2_bad) == 1 and l2_bad[0].q_num == 1 and l2_bad[0].detail["claimed"] == "A new system"


def test_l2_reads_shared_option_text_from_match_options_via_parse_drill():
    def _run(why_correct: str):
        parsed = parse_drill({
            "test_id": "FAKE-MATCH-L2",
            "sections": [{
                "section_number": 2,
                "audio_script": [{"text": "The boat dock opens before the visitor centre."}],
                "question_blocks": [{
                    "block_id": "S2_B1",
                    "question_range": "1-1",
                    "render": "matching",
                    "rubric": "Match each item with the correct letter, A-B.",
                    "options": [
                        {"letter": "A", "text": "boat dock"},
                        {"letter": "B", "text": "visitor centre"},
                    ],
                    "questions": [{"qnum": "1", "text": "Morning arrival"}],
                    "answers": [{"qnum": "1", "answer": "A"}],
                }],
            }],
        })
        assert not parsed.errors
        parsed.exercise_rows[0]["payload"]["solutions"] = {"1": {"why_correct": why_correct}}
        return check_listening_drill(parsed).by_rule("L2")

    assert _run("The answer is boat dock.") == []
    l2_bad = _run("The answer is visitor centre.")
    assert len(l2_bad) == 1 and l2_bad[0].q_num == 1 and l2_bad[0].detail["claimed"] == "visitor centre"
