"""fluency_signals — real Fluency & Coherence signals from Whisper word
timestamps (audit #8).

Today FC is inferred from a coarse total-words / total-duration rate (claude_
grader), and Whisper's own filler-smoothing hides hesitation before it reaches
the grader. Word-level timestamps let us measure what FC actually cares about:
articulation rate (speech speed excluding pauses), and the pause profile
(count / longest / total / ratio) — silence a single average rate can't see.

Pure (no IO). Gated behind SPEAKING_WORD_TIMESTAMPS_ENABLED; the computed block
is fed into the FC prompt only when the flag is on, so it can be A/B'd against
the gold set before becoming the default (audit warns against shipping a grading
change unverified).
"""

from __future__ import annotations

import math

from services.transcript_reliability import MAX_PLAUSIBLE_WPS

# A gap between two words longer than this (seconds) counts as a hesitation pause.
DEFAULT_PAUSE_THRESHOLD = 0.25

# At least this many words must have a real (end > start) interval. Words that
# collapse onto one instant are still kept for pauses and counts, but they
# alone cannot carry the measurement.
MIN_VOICED_WORDS = 2

# Articulation rate excludes pauses, so it runs above the whole-recording rate.
# Fast natural speech articulates around 5–6 words/s; above 10 words/s (under
# 100 ms per word on average) the word timings have collapsed, not the speaker.
MAX_PLAUSIBLE_ARTICULATION_WPS = 10.0


def compute(words: list[dict], *, pause_threshold: float = DEFAULT_PAUSE_THRESHOLD) -> dict | None:
    """Fluency metrics from a list of ``{"word","start","end"}`` (seconds).

    Returns None when there aren't ≥ 2 validly timed words to measure, fewer
    than ``MIN_VOICED_WORDS`` of them have a non-zero interval, the timings
    collapse (zero phonation time or zero span), or the resulting rates are
    implausible (speech rate above ``MAX_PLAUSIBLE_WPS`` or articulation rate
    above ``MAX_PLAUSIBLE_ARTICULATION_WPS``). Degenerate timestamps must not
    reach the grading prompt as fake evidence (SPK-FLUENCY-DEGENERATE-1). All rates are in words/second; times in seconds,
    rounded for logging/prompt use.
    """
    timed = [w for w in (words or []) if _has_times(w)]
    if len(timed) < 2:
        return None
    if sum(1 for w in timed if w["end"] > w["start"]) < MIN_VOICED_WORDS:
        return None
    timed.sort(key=lambda w: w["start"])

    n = len(timed)
    speech_span = timed[-1]["end"] - timed[0]["start"]
    articulation_time = sum(w["end"] - w["start"] for w in timed)
    if articulation_time <= 0 or speech_span <= 0:
        return None
    articulation_rate = n / articulation_time
    speech_rate = n / speech_span
    if articulation_rate > MAX_PLAUSIBLE_ARTICULATION_WPS or speech_rate > MAX_PLAUSIBLE_WPS:
        return None

    gaps = [
        timed[i + 1]["start"] - timed[i]["end"]
        for i in range(n - 1)
        if timed[i + 1]["start"] - timed[i]["end"] > pause_threshold
    ]
    total_pause = sum(gaps)

    return {
        "n_words": n,
        "speech_span_s": round(speech_span, 2),
        # words per second of ACTUAL phonation — the FC-relevant "articulation rate"
        "articulation_rate_wps": round(articulation_rate, 2),
        # words per second including pauses — the coarse legacy-style rate
        "speech_rate_wps": round(speech_rate, 2),
        "n_pauses": len(gaps),
        "longest_pause_s": round(max(gaps), 2) if gaps else 0.0,
        "total_pause_s": round(total_pause, 2),
        "mean_pause_s": round(total_pause / len(gaps), 2) if gaps else 0.0,
        "pause_ratio": round(total_pause / speech_span, 3),
    }


def summary_for_prompt(sig: dict | None) -> str:
    """One-line, human-readable FC evidence block for the grading prompt (empty
    string when no signals — so the prompt falls back to its usual heuristic)."""
    if not sig:
        return ""
    return (
        "MEASURED FLUENCY (from audio word-timing — use as EVIDENCE, not the sole score):\n"
        f"  articulation rate {sig.get('articulation_rate_wps')} w/s (excludes pauses); "
        f"{sig.get('n_pauses')} pause(s) > {DEFAULT_PAUSE_THRESHOLD}s, "
        f"longest {sig.get('longest_pause_s')}s, total {sig.get('total_pause_s')}s "
        f"({_pct(sig.get('pause_ratio'))} of speaking time silent).\n"
        "  Frequent long pauses ⇒ lower FC even if the rate looks fast; smooth flow with few "
        "pauses ⇒ higher FC. Do not reward fast speech that is choppy.\n"
    )


def _is_time(v) -> bool:
    return (
        not isinstance(v, bool)
        and isinstance(v, (int, float))
        and math.isfinite(v)
        and v >= 0
    )


def _has_times(w) -> bool:
    """A word counts only with finite, non-negative start ≤ end (bool, NaN,
    inf, negative or reversed timings are dropped, not clamped)."""
    if not isinstance(w, dict):
        return False
    start, end = w.get("start"), w.get("end")
    return _is_time(start) and _is_time(end) and end >= start


def _pct(ratio) -> str:
    return "—" if ratio is None else f"{ratio * 100:.0f}%"
