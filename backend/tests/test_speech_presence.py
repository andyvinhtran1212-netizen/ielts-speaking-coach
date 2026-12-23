"""SPK-NO-ANSWER-GATE-1 (D-221): what counts as "no answer" in an STT transcript."""

from __future__ import annotations

import pytest

from services.speech_presence import answer_word_count, detect_no_answer
from services.whisper import _VERBATIM_PROMPT


@pytest.mark.parametrize("transcript", [
    "Thank you.",
    "thank you",
    "Thank you. Thank you. Thank you.",
    "Thank you thank you",
    "Yes.",
    "Sorry.",
    "Thanks for watching!",
    "Thank you for watching. Bye.",
    "Subtitles by the Amara.org community",
    "…",
    "...",
    _VERBATIM_PROMPT,
    f"{_VERBATIM_PROMPT} {_VERBATIM_PROMPT}",
    _VERBATIM_PROMPT.replace("...", "…"),
    _VERBATIM_PROMPT.replace("...", "").upper(),
])
def test_near_silence_is_no_answer(transcript):
    assert detect_no_answer(transcript) is True


@pytest.mark.parametrize("transcript", [
    "Yes, I do.",
    "I love you.",
    "Thank you. I like tea.",
    "Um, well, I like tea.",
    "I mean, you know, I like football.",
    "I'd say no.",
    "Thank you for watching my little brother",
    "",
    "   ",
])
def test_a_real_answer_or_an_empty_transcript_is_not(transcript):
    assert detect_no_answer(transcript) is False


def test_only_whole_stock_sentences_are_dropped_from_the_count():
    assert answer_word_count("Thank you. I like tea. Bye.") == 3
    assert answer_word_count("I love you.") == 3
