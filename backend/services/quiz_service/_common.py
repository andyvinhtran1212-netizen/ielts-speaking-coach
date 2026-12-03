"""services.quiz_service._common — shared head of the Quiz package (BACKENDSPLIT-0076 T010).

Lines 47-198 of the former single-file services/quiz_service.py, cut and pasted
unchanged except the logger line: the logger, the lesson/audio constants, the
course-play filters, the learner wire allowlists, the two content caches
(``_bank_content_cache`` is defined here once; the package re-exports the same
object) and ``_content_version`` / ``_bank_questions_for_play``. The package
re-exports every name; tests patch ``services.quiz_service``, never this
module (see __init__.py).
"""

from __future__ import annotations

import logging
import re

from fastapi import HTTPException

from config import settings

from database import supabase_admin
from services.quiz_bank_cache import VersionedContentCache

logger = logging.getLogger("services.quiz_service")  # BACKENDSPLIT-0076 FR-010: keep the pre-split logger name

# A curated lesson word's `source` is an "L<NN> Group X" stamp. Such a word stays
# scoped to the bank (dual membership) even when it also carries an exam `lists`
# tag; only pure exam imports (no lesson source) are filtered out of the popup.
_LESSON_SRC_RE = re.compile(r"^L\d")

# The prompt placeholder that marks a question as needing the word's audio. Must
# stay byte-identical to the token quiz_import._commit_bank keys off, so import
# and serve agree on which questions are audio questions.
_AUDIO_TOKEN = "{{audio}}"
_COURSE_LISTENING_TTL = 7200


def _is_course_quiz_question(row: dict) -> bool:
    """True only for an auto-graded Grammar question in the course quiz lane.

    Legacy course banks may not have populated ``counts_toward_mastery``; only
    an explicit false opts an MCQ out. Other course section types are never
    inferred as quiz questions merely because they are not writing prompts.
    """
    return (row.get("type") in (None, "mcq")
            and row.get("counts_toward_mastery") is not False)


def _is_lesson_source(source) -> bool:
    return bool(_LESSON_SRC_RE.match((source or "").strip()))


def _course_listening_for_play(listening: dict) -> dict:
    """Lọc lời giải và ký URL mới cho một bài nghe đã qua cổng truy cập bank."""
    listening_for_play = dict(listening)
    listening_for_play.pop("solution", None)
    listening_for_play["has_solution"] = True
    sections = []
    bucket_name = ((listening.get("audio_bundle") or {}).get("bucket")
                   or settings.LISTENING_AUDIO_BUCKET)
    bucket = supabase_admin.storage.from_(bucket_name)

    def signed(path: str) -> str:
        try:
            response = bucket.create_signed_url(path, _COURSE_LISTENING_TTL)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] course listening audio sign failed path=%s: %s",
                           path, exc)
            raise HTTPException(500, "Không mở được audio bài nghe") from exc
        url = ((response or {}).get("signedURL") or (response or {}).get("signedUrl")
               or (response or {}).get("signed_url"))
        if not url:
            raise HTTPException(500, "Không mở được audio bài nghe")
        return url

    for section in listening.get("sections") or []:
        served_section = dict(section)
        path = served_section.pop("audio_storage_path", None)
        if path:
            served_section["audio_url"] = signed(path)
        questions_for_play = []
        for question in section.get("questions") or []:
            served_question = dict(question)
            q_path = served_question.pop("audio_storage_path", None)
            if q_path:
                served_question["audio_url"] = signed(q_path)
            questions_for_play.append(served_question)
        served_section["questions"] = questions_for_play
        sections.append(served_section)
    listening_for_play["sections"] = sections
    return listening_for_play


def _course_reading_for_play(reading: dict) -> dict:
    """Lọc lời giải khỏi snapshot/bank đọc trước khi đưa lại cho trình duyệt."""
    reading_for_play = dict(reading)
    reading_for_play.pop("translation", None)
    reading_for_play.pop("answers", None)
    reading_for_play["has_solution"] = True
    return reading_for_play

# Learner wire allowlists (SA-BANK-ANSWERS, J411R2). Column constants instead of
# `select("*")`, following `exam_service`: a column added later (or an internal
# one such as `import_batch_id`) does not reach the browser by default. The
# response models enforce the same list with `extra='forbid'`.
_STUDENT_BANK_COLUMNS = (
    "id, topic_id, code, title, skill_area, meta, words_count, version, "
    "is_published, course_id, lesson_no, updated_at, grammar_canonical_code, "
    "grammar_revision, grammar_is_current, grammar_predecessor_bank_id, "
    "grammar_retired_at, grammar_new_starts_enabled"
)
_STUDENT_QUESTION_COLUMNS = (
    "id, qid, item_key, type, subtype, input, skill, pair, counts_toward_mastery, "
    "prompt, options, segments, mask, points, order, audio_url, "
    "grammar_article_slug, answer, accept, explain, why_wrong, hint"
)
_STUDENT_BANK_FIELDS = frozenset(c.strip() for c in _STUDENT_BANK_COLUMNS.split(","))
# `article_url` is derived on the server from `grammar_article_slug`.
_STUDENT_QUESTION_FIELDS = frozenset(
    c.strip() for c in _STUDENT_QUESTION_COLUMNS.split(",")) | {"article_url"}
# A Course bank is graded on the server for every completion mode, so none of
# these leave it: keys, explanations, per-option traps, hints and the
# key-bearing parts of match/missing-letter/syllable rows.
_COURSE_WITHHELD_FIELDS = ("answer", "accept", "explain", "why_wrong", "hint",
                           "pairs", "mask", "segments")


# PC-J434 — bank content is the same for every learner, so `get_bank_for_play`
# serves the question rows from a per-process cache keyed by bank id and the
# bank's content version, read fresh from the DB on every request (see
# `_content_version`). The TTL bounds writers the version cannot see: offline
# scripts that UPDATE a `quiz_questions` row in place (fix_vocab_quiz_*,
# pregen_course_question_audio). Word cards change independently of the bank
# (TTS pregen fills `audio_headword`) and the popup is best-effort, so they are
# cached by topic on a shorter TTL only.
_BANK_CONTENT_TTL_SECONDS = 300
_WORD_CARDS_TTL_SECONDS = 120
_bank_content_cache = VersionedContentCache(
    "questions", ttl_seconds=_BANK_CONTENT_TTL_SECONDS, max_entries=32)
_word_cards_cache = VersionedContentCache(
    "word_cards", ttl_seconds=_WORD_CARDS_TTL_SECONDS, max_entries=64)
# Count and newest `created_at` of the bank's questions, embedded in the bank
# read so the version costs no extra round trip.
_BANK_VERSION_EMBEDS = "qn:quiz_questions(count), qmax:quiz_questions(created_at)"


def _content_version(row: dict):
    """Version of a bank's question set, or ``None`` when the row lacks it.

    `quiz_questions` has no `updated_at`. Every replace path (DELETE + INSERT
    in `quiz_replace_questions` / `import_quiz_bank_atomic`) gives the new
    rows a fresh `created_at`, and deleting or adding a row changes the count.
    `quiz_banks.updated_at` alone is not enough: the course exercise importer
    updates the bank row first and replaces the questions in a later request,
    so a read between the two would pin the old questions to the new
    timestamp."""
    try:
        count = row["qn"][0]["count"]
        newest = row["qmax"][0]["created_at"] if row["qmax"] else None
    except (KeyError, IndexError, TypeError):
        return None
    return (row.get("updated_at"), row.get("grammar_new_starts_enabled"),
            count, newest)


def _bank_questions_for_play(bank_id: str, version) -> tuple[list[dict], bool]:
    """(question rows exactly as stored, has_writing) — a private copy that the
    caller may strip/seal/annotate freely. Raises when the read fails."""
    def load():
        rows = (
            supabase_admin.table("quiz_questions").select(_STUDENT_QUESTION_COLUMNS)
            .eq("bank_id", bank_id).order("order").execute()
        ).data or []
        return rows, any(q.get("type") == "writing" for q in rows)
    return _bank_content_cache.get(bank_id, version, load)
