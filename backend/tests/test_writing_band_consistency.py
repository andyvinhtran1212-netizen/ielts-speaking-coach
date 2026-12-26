"""Post-processing only: no providers or database calls."""

from copy import deepcopy
import json
from pathlib import Path

import pytest

from services.gemini_writing_grader import (
    GeminiWritingGrader,
    summary_flags_missing_image,
)
from services.writing_band_consistency import align_overall_band_feedback


def _feedback(model_band=5.5, current_band=5.5, average=6.7):
    return {
        "overallBandScore": model_band,
        "overallBandScoreSummary": f"Bài này đạt band {model_band}.",
        "bandTrajectoryAnalysis": {
            "current_band": current_band,
            "average_last_5": average,
            "trend": "improving",
            "criteria_breakdown": [{"criterion": "Task Achievement", "average": 5.5}],
            "trend_explanation": f"Bài này ở band {current_band}, thấp hơn trung bình.",
            "next_target": f"Từ band {current_band}, hãy cố gắng lên band 6.0.",
        },
        "criteriaFeedback": {"mainCriterion": {"bandScore": 5}},
        "improvedEssay": "The value was 5.5 in 2012.",
    }


@pytest.mark.parametrize("model,current,final,average,comparison", [
    (5.5, 5.5, 6.0, 6.7, "thấp hơn"),  # PC-J166 reported shape
    (5.5, 5.5, 6.5, 6.0, "cao hơn"),   # comparison crosses the average
    (7.0, 7.0, 6.0, 6.5, "thấp hơn"),  # final band can go down
    (5.5, 5.5, 6.0, 6.0, "bằng"),
    (6.0, 5.5, 6.0, 6.7, "thấp hơn"),  # WM-1029: stale trajectory alone
    (5.5, 6.0, 6.0, 6.7, "thấp hơn"),  # numeric trajectory right, prose still old
])
def test_corrected_band_rebuilds_claims_without_rewriting_history(
    model, current, final, average, comparison,
):
    feedback = _feedback(model, current, average)
    original = deepcopy(feedback)
    align_overall_band_feedback(feedback, final)

    trajectory = feedback["bandTrajectoryAnalysis"]
    assert feedback["overallBandScore"] == trajectory["current_band"] == final
    assert f"band {final:.1f}" in feedback["overallBandScoreSummary"]
    assert f"band {final:.1f}" in trajectory["trend_explanation"]
    assert comparison in trajectory["trend_explanation"]
    assert f"({average:g})" in trajectory["trend_explanation"]
    assert f"band {final + 0.5:.1f}" in trajectory["next_target"]
    for key in ("average_last_5", "trend", "criteria_breakdown"):
        assert trajectory[key] == original["bandTrajectoryAnalysis"][key]
    assert feedback["criteriaFeedback"] == original["criteriaFeedback"]
    assert feedback["improvedEssay"] == original["improvedEssay"]


def test_matching_band_preserves_narrative_and_is_idempotent():
    feedback = _feedback(6.0, 6.0)
    original = deepcopy(feedback)
    align_overall_band_feedback(feedback, 6.0)
    assert feedback == original

    feedback = _feedback()
    align_overall_band_feedback(feedback, 6.0)
    aligned = deepcopy(feedback)
    align_overall_band_feedback(feedback, 6.0)
    assert feedback == aligned


@pytest.mark.parametrize("current", [None, "old", True, float("nan"), {}, 10])
def test_missing_or_invalid_current_band_is_repaired(current):
    feedback = _feedback(6.0, current)
    align_overall_band_feedback(feedback, 6.0)
    assert feedback["bandTrajectoryAnalysis"]["current_band"] == 6.0
    assert "band 6.0" in feedback["bandTrajectoryAnalysis"]["trend_explanation"]


@pytest.mark.parametrize("average", [None, "unknown", True, float("inf"), {}, 10])
def test_invalid_average_does_not_break_grading_or_invent_comparison(average):
    feedback = _feedback(average=average)
    align_overall_band_feedback(feedback, 6.0)
    assert feedback["bandTrajectoryAnalysis"]["trend_explanation"] == "Bài này đạt band 6.0."


@pytest.mark.parametrize("trajectory", [None, {}])
def test_absent_history_stays_absent_and_empty_trajectory_is_repaired(trajectory):
    feedback = _feedback()
    feedback["bandTrajectoryAnalysis"] = trajectory
    align_overall_band_feedback(feedback, 6.0)
    if trajectory is None:
        assert feedback["bandTrajectoryAnalysis"] is None
    else:
        assert feedback["bandTrajectoryAnalysis"]["current_band"] == 6.0


@pytest.mark.parametrize("prefix", ["", "  "])
def test_qualitative_overview_and_missing_image_caveat_survive(prefix):
    feedback = _feedback()
    feedback["overallBandScoreSummary"] = "Bố cục rõ ràng. Cần kiểm tra lại số liệu."
    summary = feedback["overallBandScoreSummary"]
    align_overall_band_feedback(feedback, 6.0)
    assert feedback["overallBandScoreSummary"] == summary

    feedback = _feedback()
    feedback["overallBandScoreSummary"] = (
        prefix + GeminiWritingGrader._MISSING_IMAGE_CAVEAT + feedback["overallBandScoreSummary"]
    )
    align_overall_band_feedback(feedback, 6.0)
    assert summary_flags_missing_image(feedback["overallBandScoreSummary"])
    assert "band 6.0" in feedback["overallBandScoreSummary"]
    assert "5.5" not in feedback["overallBandScoreSummary"]


@pytest.mark.parametrize("score", ["5.5", "5,5", "5", "5.0"])
def test_numeric_summary_is_rebuilt_and_keeps_essay_specific_advice(score):
    feedback = _feedback()
    feedback["overallBandScoreSummary"] = (
        f"Bài này đạt band {score}. Bố cục rõ ràng. Cần kiểm tra lại số liệu."
    )
    align_overall_band_feedback(feedback, 6.0)
    assert feedback["overallBandScoreSummary"] == (
        "Bài viết đạt band 6.0. Bố cục rõ ràng. Cần kiểm tra lại số liệu."
    )


def test_unrelated_numbers_in_qualitative_advice_are_preserved():
    feedback = _feedback()
    advice = "Bố cục có 2 phần rõ ràng. Cần kiểm tra số liệu 2012 và 2024."
    feedback["overallBandScoreSummary"] = f"Bài này đạt 5.5. {advice}"
    align_overall_band_feedback(feedback, 6.0)
    assert feedback["overallBandScoreSummary"] == f"Bài viết đạt band 6.0. {advice}"


@pytest.mark.parametrize("advice", [
    "Hãy dành 5 phút lập dàn ý trước khi viết.",
    "Hãy dành 5 phút để nâng band.",
    "Hãy viết 5 câu để làm rõ các ý chính.",
    "Mục tiêu luyện tập là đạt 5 câu mỗi ngày.",
    "Em cần sửa cấu trúc ở 5 vị trí.",
])
def test_quantities_equal_to_old_integer_band_are_not_score_claims(advice):
    feedback = _feedback(5.0, 5.0)
    feedback["overallBandScoreSummary"] = f"Bài này đạt band 5.0. {advice}"
    align_overall_band_feedback(feedback, 5.5)
    assert feedback["overallBandScoreSummary"] == f"Bài viết đạt band 5.5. {advice}"


def test_target_does_not_exceed_band_nine():
    feedback = _feedback(8.5, 8.5)
    align_overall_band_feedback(feedback, 9.0)
    assert feedback["bandTrajectoryAnalysis"]["next_target"].startswith("Duy trì band 9.0")


@pytest.mark.parametrize("case", json.loads(
    (Path(__file__).parent / "fixtures" / "writing_band_consistency.json").read_text()
), ids=lambda case: case["id"])
def test_shared_summary_contract_and_idempotence(case):
    feedback = _feedback(case["base_band"])
    feedback["overallBandScoreSummary"] = case["overview"]
    feedback["bandTrajectoryAnalysis"] = deepcopy(case["trajectory"])
    expected = case["expected"]
    align_overall_band_feedback(feedback, expected["overall"])
    assert feedback["overallBandScoreSummary"] == expected["overview"]
    assert feedback["bandTrajectoryAnalysis"]["trend_explanation"] == expected["explanation"]
    assert feedback["bandTrajectoryAnalysis"]["next_target"] == expected["target"]
    aligned = deepcopy(feedback)
    align_overall_band_feedback(feedback, expected["overall"])
    assert feedback == aligned


def test_old_overall_without_trajectory_still_rewrites_summary_when_criteria_change():
    feedback = {
        "overallBandScore": 6.5,
        "overallBandScoreSummary": "Bài viết đạt band 6.5. Cần bổ sung dẫn chứng cụ thể.",
        "bandTrajectoryAnalysis": None,
        "criteriaFeedback": {
            "mainCriterion": {"bandScore": 8},
            "coherenceCohesion": {"bandScore": 7},
            "lexicalResource": {"bandScore": 7},
            "grammaticalRange": {"bandScore": 6},
        },
        "improvedEssay": "The ratio reached 6.5 in 2020.",
    }
    align_overall_band_feedback(feedback, 7.0)
    assert feedback["overallBandScore"] == 7.0
    assert feedback["bandTrajectoryAnalysis"] is None
    assert "6.5" not in feedback["overallBandScoreSummary"]
    assert feedback["overallBandScoreSummary"] == "Bài viết đạt band 7.0. Cần bổ sung dẫn chứng cụ thể."
    assert feedback["improvedEssay"] == "The ratio reached 6.5 in 2020."


# ── Mục 775 (D-967): numbered argument masking (Bản 1.1) ──────────────

_CASES_775 = json.loads(
    (Path(__file__).parent / "fixtures" / "writing_argument_numbered_cases.json").read_text(encoding="utf-8")
)
_KNOWN_STALE_CLAIM_EXCEPTIONS_KHO_155 = {"Điểm tổng thể: 6.0.", "Điểm số 6."}


@pytest.mark.parametrize("sentence", _CASES_775["keep"])
def test_775_keep_numbered_arguments_all_three_paths(sentence):
    from services.writing_band_consistency import _without_stale_claim, strip_attained_band_sentences, strip_band_claims_text

    assert strip_band_claims_text(sentence) == sentence
    assert strip_attained_band_sentences(sentence) == sentence
    assert _without_stale_claim(sentence, -1.0) == sentence


@pytest.mark.parametrize("sentence", _CASES_775["drop"])
def test_775_drop_scores_all_three_paths(sentence):
    from services.writing_band_consistency import (
        _HIDDEN_SCORE_SUMMARY_FALLBACK,
        _without_stale_claim,
        strip_attained_band_sentences,
        strip_band_claims_text,
    )

    assert strip_band_claims_text(sentence) == ""
    assert strip_attained_band_sentences(sentence, empty_fallback="") == ""
    assert strip_attained_band_sentences(sentence) == _HIDDEN_SCORE_SUMMARY_FALLBACK
    stale_out = _without_stale_claim(sentence, -1.0)
    if sentence in _KNOWN_STALE_CLAIM_EXCEPTIONS_KHO_155:
        # Known pre-existing gap in _without_stale_claim (tracked separately in kho 155).
        assert stale_out == sentence
    else:
        assert stale_out is None


def test_775_hidden_score_criterion_with_only_numbered_argument_stays_non_empty():
    from services.writing_band_consistency import redact_hidden_scores_for_student

    feedback = _feedback(6.0)
    feedback["overallBandScoreSummary"] = "Luận điểm 2 cần ví dụ cụ thể."
    feedback["criteriaFeedback"]["mainCriterion"]["feedback"] = "Luận điểm 2 cần ví dụ cụ thể."
    row = {"overall_band_score": 6.0, "feedback_json": feedback}
    redacted = redact_hidden_scores_for_student(row, hide_scores=True)
    assert "overall_band_score" not in redacted
    redacted_json = redacted["feedback_json"]
    assert redacted_json["overallBandScoreSummary"] == "Luận điểm 2 cần ví dụ cụ thể."
    assert redacted_json["criteriaFeedback"]["mainCriterion"]["feedback"] == "Luận điểm 2 cần ví dụ cụ thể."


@pytest.mark.parametrize(
    ("sentence", "keep"),
    [
        ("Luận điểm 1 có 10 lỗi.", True),
        ("Luận điểm 1 có 6đoạn.", True),
        ("Luận điểm 1 lặp 2 lần.", True),
        ("Luận điểm 1 chỉ có 6 từ nối.", True),
        ("Luận điểm 1 dùng 5 từ vựng tốt.", True),
        ("Luận điểm 1 lặp 3 lần.", True),
        ("Luận điểm 1 là 5.", False),
        ("Luận điểm 1 (6) tốt.", False),
        ("Nhược điểm 1, bài đạt 6.", False),
        ("Luận điểm 1 chỉ đạt 4/9.", False),
        ("Luận điểm 1 được 6.5đ.", False),
        ("Luận điểm 1 tốt, bài được 6đ.", False),
        ("Luận điểm 1 được 6½.", False),
        ("Luận điểm 1 tốt,6.5.", False),
        ("Luận điểm 1 tốt, bài đạt 6.5 lần này.", False),
        ("Luận điểm 1 được 6.5 từ giám khảo.", False),
        ("Luận điểm 1 tốt, bài đạt 6 lần này.", False),
        ("Luận điểm 1 được 6.5điểm.", False),
        ("Luận điểm 1 được 6điểm.", False),
        ("Luận điểm 1 đạt 6band.", False),
        ("Luận điểm 1 được 6 từ giám khảo.", False),
        ("Luận điểm 1 được 6 từ cô.", False),
        ("Luận điểm 1 đạt 6 lần đầu.", False),
        ("Luận điểm 1 được 6r.", False),
        # Existing band regexes match single-digit IELTS bands (0-9) only, so "10" is kept (not misread as band 1).
        ("Luận điểm 10 yếu.", True),
    ],
)
def test_775_extra_score_leakage_guards(sentence, keep):
    from services.writing_band_consistency import _without_stale_claim, strip_attained_band_sentences, strip_band_claims_text

    if keep:
        assert strip_band_claims_text(sentence) == sentence
        assert strip_attained_band_sentences(sentence, empty_fallback="") == sentence
        assert _without_stale_claim(sentence, -1.0) == sentence
    else:
        assert strip_band_claims_text(sentence) == ""
        assert strip_attained_band_sentences(sentence, empty_fallback="") == ""
        assert _without_stale_claim(sentence, -1.0) is None
