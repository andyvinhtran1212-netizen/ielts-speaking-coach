"""SPK-FLUENCY-DEGENERATE-1 (mục 282): ngưỡng 5,5 từ/giây của transcript_reliability
giữ nguyên giá trị sau khi chuyển thành hằng dùng chung."""

from services import speaking_progress
from services import transcript_reliability as tr

_SEGS = [{"start": 0.0, "end": 10.0, "avg_logprob": -0.05, "no_speech_prob": 0.01}]


def _classify(words: int, seconds: float) -> dict:
    return tr.classify_reliability(" ".join(["w"] * words), _SEGS, seconds)


def test_the_shared_ceiling_is_5_5_words_per_second():
    assert tr.MAX_PLAUSIBLE_WPS == 5.5
    assert speaking_progress.MAX_PLAUSIBLE_WPS is tr.MAX_PLAUSIBLE_WPS


def test_5_5_words_per_second_keeps_confidence():
    out = _classify(55, 10.0)
    assert not any("rất cao" in r for r in out["reasons"])
    assert out["reliability_label"] == "high"


def test_5_6_words_per_second_lowers_confidence():
    high = _classify(55, 10.0)
    out = _classify(56, 10.0)
    assert any("rất cao" in r for r in out["reasons"])
    assert out["reliability_score"] < high["reliability_score"]
