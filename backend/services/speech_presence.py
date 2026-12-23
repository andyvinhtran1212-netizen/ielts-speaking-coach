"""SPK-NO-ANSWER-GATE-1 (D-221): tell a near-silent recording from an answer.

On near-silence Whisper does not return an empty string: it invents a stock
phrase ("Thank you.") or echoes its own prompt. Grading that gives the learner
a low band for words they never said.
"""

from __future__ import annotations

import re

from services.whisper import _VERBATIM_PROMPT

# Fewer meaningful words than this is not an answer ("Yes." is not, "Yes, I do." is).
MIN_ANSWER_WORDS = 3

# Whole sentences only, never single words: "I love you." must stay an answer.
_SILENCE_PHRASES = (
    "Thank you",
    "Thanks for watching",
    "Thank you for watching",
    "You",
    "Bye",
    "Subtitles by the Amara.org community",
    _VERBATIM_PROMPT,
)

# A full stop inside a token ("Amara.org", "3.5") does not end a sentence.
_SENTENCE_END_RE = re.compile(r"[.!?…]+(?=\s|$)")
_NOT_WORD_RE = re.compile(r"[^\w\s]|_")
_APOSTROPHE_RE = re.compile(r"['’]")


def _words(text: str) -> tuple[str, ...]:
    text = _APOSTROPHE_RE.sub("", text.lower())
    return tuple(_NOT_WORD_RE.sub(" ", text).split())


_SILENCE_WORDS = tuple(_words(phrase) for phrase in _SILENCE_PHRASES)


def _is_silence_phrase(words: tuple[str, ...]) -> bool:
    """True when the sentence is one stock phrase, said once or repeated."""
    return any(
        len(words) % len(phrase) == 0 and words == phrase * (len(words) // len(phrase))
        for phrase in _SILENCE_WORDS
    )


def answer_word_count(transcript: str) -> int:
    """Words left after dropping the sentences Whisper invents on silence."""
    sentences = (_words(part) for part in _SENTENCE_END_RE.split(transcript or ""))
    return sum(len(words) for words in sentences if words and not _is_silence_phrase(words))


def detect_no_answer(transcript: str) -> bool:
    """True when a non-empty transcript holds no real answer.

    An empty transcript returns False: its own check reports it separately.
    """
    if not (transcript or "").strip():
        return False
    return answer_word_count(transcript) < MIN_ANSWER_WORDS
