"""Unit tests for services/fluency_signals — pure FC metrics from word times."""

from services import fluency_signals as fs


def _w(word, start, end):
    return {"word": word, "start": start, "end": end}


def test_none_when_too_few_words():
    assert fs.compute([]) is None
    assert fs.compute([_w("hi", 0.0, 0.3)]) is None


def test_basic_rates_and_no_pauses():
    # 4 words, tightly spaced (gaps ≤ 0.25s) → no pauses
    words = [_w("I", 0.0, 0.2), _w("really", 0.3, 0.7), _w("like", 0.8, 1.0), _w("it", 1.1, 1.3)]
    sig = fs.compute(words)
    assert sig["n_words"] == 4
    assert sig["n_pauses"] == 0
    assert sig["longest_pause_s"] == 0.0
    assert sig["speech_span_s"] == 1.3            # 1.3 - 0.0
    assert sig["speech_rate_wps"] == round(4 / 1.3, 2)


def test_detects_long_pause():
    # a 1.0s gap between word 2 and 3 → one pause
    words = [_w("I", 0.0, 0.3), _w("think", 0.4, 0.8), _w("um", 1.8, 2.0), _w("yes", 2.1, 2.4)]
    sig = fs.compute(words)
    assert sig["n_pauses"] == 1
    assert sig["longest_pause_s"] == 1.0          # 1.8 - 0.8
    assert sig["total_pause_s"] == 1.0
    assert sig["pause_ratio"] == round(1.0 / 2.4, 3)


def test_articulation_excludes_pauses():
    # articulation rate (per phonation time) is higher than speech rate (incl pause)
    words = [_w("a", 0.0, 0.2), _w("b", 2.0, 2.2)]
    sig = fs.compute(words)
    assert sig["articulation_rate_wps"] > sig["speech_rate_wps"]


def test_pause_threshold_configurable():
    words = [_w("a", 0.0, 0.2), _w("b", 0.5, 0.7)]  # gap 0.3s
    assert fs.compute(words, pause_threshold=0.25)["n_pauses"] == 1
    assert fs.compute(words, pause_threshold=0.5)["n_pauses"] == 0


def test_ignores_untimed_words():
    words = [_w("a", 0.0, 0.2), {"word": "b"}, _w("c", 0.3, 0.5)]
    sig = fs.compute(words)
    assert sig["n_words"] == 2


def test_unsorted_input_is_handled():
    words = [_w("c", 2.1, 2.4), _w("a", 0.0, 0.3), _w("b", 0.4, 0.8)]
    sig = fs.compute(words)
    assert sig["speech_span_s"] == 2.4


def test_summary_empty_for_none():
    assert fs.summary_for_prompt(None) == ""


def test_summary_mentions_measured_fluency():
    sig = fs.compute([_w("a", 0.0, 0.3), _w("b", 1.5, 1.8)])
    s = fs.summary_for_prompt(sig)
    assert "MEASURED FLUENCY" in s and "articulation rate" in s


# ── SPK-FLUENCY-DEGENERATE-1 (mục 283): mốc hỏng không thành số đo giả ──────────


def test_two_words_on_the_same_instant_give_None_not_fake_signals():
    assert fs.compute([_w("a", 2.0, 2.0), _w("b", 2.0, 2.0)]) is None


def test_nan_timestamps_are_dropped():
    nan = float("nan")
    assert fs.compute([_w("a", nan, 0.3), _w("b", 0.5, nan)]) is None
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", nan, nan)]) is None


def test_infinite_timestamps_are_dropped():
    inf = float("inf")
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", 0.5, inf)]) is None
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", -inf, 0.8)]) is None


def test_bool_timestamps_are_not_numbers():
    # True == 1 in Python; it must not count as a 1-second mark.
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", True, 1.5)]) is None
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", 0.5, True)]) is None


def test_reversed_or_negative_word_is_dropped_not_clamped():
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", 1.0, 0.5)]) is None
    assert fs.compute([_w("a", 0.0, 0.3), _w("b", -0.5, 0.2)]) is None
    # A bad word among good ones is simply left out.
    sig = fs.compute([_w("a", 0.0, 0.4), _w("bad", 1.0, 0.5), _w("b", 2.0, 2.3)])
    assert sig["n_words"] == 2


def test_normal_answer_keeps_its_old_numbers():
    sig = fs.compute([_w("a", 0.0, 0.4), _w("b", 2.0, 2.3)])
    assert sig["n_words"] == 2
    assert sig["articulation_rate_wps"] == 2.86
    assert sig["speech_rate_wps"] == 0.87
    assert sig["n_pauses"] == 1
    assert sig["longest_pause_s"] == 1.6
    assert sig["pause_ratio"] == 0.696


def test_degenerate_input_adds_nothing_to_the_prompt():
    sig = fs.compute([_w("a", 2.0, 2.0), _w("b", 2.0, 2.0)])
    assert fs.summary_for_prompt(sig) == ""
    assert fs.summary_for_prompt(None) == ""


def test_one_real_interval_plus_collapsed_words_gives_None():
    # Andy's HOLD on #3425: one 10 ms word then two zero-length words used to
    # yield 300 w/s with zero pauses and reach the prompt as "fluent".
    words = [_w("a", 0.0, 0.01), _w("b", 0.01, 0.01), _w("c", 0.01, 0.01)]
    assert fs.compute(words) is None
    assert fs.summary_for_prompt(fs.compute(words)) == ""


def test_two_tiny_intervals_with_collapsed_words_are_implausible():
    # Two non-zero intervals but still ~100 w/s of phonation → suppressed.
    words = [_w("a", 0.0, 0.01), _w("b", 0.01, 0.02)] + [_w(f"z{i}", 0.02, 0.02) for i in range(4)]
    assert fs.compute(words) is None


def test_whole_answer_faster_than_5_5_words_per_second_is_suppressed():
    # 12 words of 0.1 s each, back to back: 10 w/s overall, over the shared ceiling.
    words = [_w(f"w{i}", i * 0.1, i * 0.1 + 0.1) for i in range(12)]
    assert fs.compute(words) is None


def test_an_occasional_zero_length_word_does_not_drop_a_normal_answer():
    words = [_w("I", 0.0, 0.3), _w("a", 0.4, 0.4), _w("like", 0.5, 0.8), _w("it", 0.9, 1.2)]
    sig = fs.compute(words)
    assert sig is not None
    assert sig["n_words"] == 4
