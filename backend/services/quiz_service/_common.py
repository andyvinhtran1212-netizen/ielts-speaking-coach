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

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import logging
import re
import uuid

from fastapi import HTTPException

from config import settings
from services.maintenance_guard import block_new_work_unless_resuming
from services.supabase_paging import fetch_all
from services.class_assignment_service import (
    assignment_timer_state,
    is_accepting_submissions,
    is_assignment_open,
    _at,
    item_submission_patch,
    mark_item_submitted,
)
from services.class_archive_service import (
    COHORT_ARCHIVED_CODE,
    cohort_archived_error,
    is_cohort_archived,
)
from services.class_membership_service import active_cohort_ids_for_student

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

# (mục bài giao, lượt làm) đang được chấm tự luận trong tiến trình này. Lượt nộp
# ghi vào đây; `course_writing_state` đọc để trang biết "đang chấm" khác "chưa nộp".
WRITING_IN_FLIGHT: set[tuple[str, int]] = set()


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
# Derived on the server: `article_url` from `grammar_article_slug`,
# `option_order` for Course choice questions, and `answer_word_count` /
# `text_match_eligible` for self-study text questions (SERVERCHECK-0108 T001).
_STUDENT_QUESTION_FIELDS = frozenset(
    c.strip() for c in _STUDENT_QUESTION_COLUMNS.split(",")) | {
        "article_url", "option_order", "answer_word_count", "text_match_eligible",
        "accepts_vietnamese",
    }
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


def _bank_has_writing_for_play(bank_id: str, version) -> bool | None:
    """`bank_has_writing` answered from the same versioned content the payload
    uses; ``None`` (unknown) when that read fails, like `bank_has_writing`."""
    if version is None:
        return bank_has_writing(bank_id)
    try:
        return _bank_questions_for_play(bank_id, version)[1]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] không đếm được câu tự luận bank=%s: %s — giữ "
                       "trạng thái CHƯA BIẾT", bank_id, exc)
        return None


# Text that names a choice by its letter ("(A)", "phương án B", "D sai") only
# makes sense in the authored order. A bare B or D is enough; a bare A or C is
# not, because "a", "ô C" (complement) and similar are ordinary lesson text.
_NAMES_A_CHOICE = re.compile(
    r"(?<!\w)[BDE](?![\w'’])|\([A-Ea-e]\)"
    r"|(?:[Pp]hương án|[Đđ]áp án|[Ll]ựa chọn|[Cc]âu|[Pp]hần|[Bb]ản|[Oo]ption)\s+\**[AC](?!\w)"
    r"|(?:[Pp]hương án|[Đđ]áp án|(?<!\w)câu)\s+(?:trên|dưới|đầu|cuối|khác)(?!\w)|of the above"
    r"|(?<!\w)[A-E]\s*[–—-]\s*[A-E](?!\w)"
    r"|^\W*[AC]\s+(?:đúng|sai|không|là đáp án)"
    r"|(?<!\w)[Ff]rom A to [DE]"
    r"|(?<!\w)(?:[Cc]họn|[Kk]ey|[Ll]oại|[Cc]ả)\s+\**[AC](?!\w)"
    r"|(?:[Pp]hương án|[Đđ]áp án|[Ll]ựa chọn|[Oo]ption)\s*(?:là|:|đúng là)?\s*\**[A-Ea-e](?![\w'’])"
)


def course_option_order(row: dict) -> list[int] | None:
    """Display order for a Course choice question: `order[shown] = authored`.

    Some banks repeat one key pattern (A, B, C, D, A, ...), so tapping round the
    letters passes without reading. The order depends on `qid` only: every
    learner, a reload, the report and the teacher preview agree on the letters.
    `None` keeps the authored order. Answers are always stored as authored.
    """
    options = row.get("options")
    if row.get("type") not in (None, "mcq") or not isinstance(options, list) or len(options) < 3:
        return None
    traps = row.get("why_wrong")
    texts = [row.get("prompt"), row.get("explain"), *options,
             *(traps.values() if isinstance(traps, dict) else [])]
    if any(_NAMES_A_CHOICE.search(str(text or "")) for text in texts):
        return None
    qid = str(row.get("qid") or "")
    return sorted(range(len(options)),
                  key=lambda i: hashlib.sha256(f"{qid}:{i}".encode()).digest())


def course_question_as_shown(row: dict) -> dict:
    """The authored row with options, key and traps in the learner's order."""
    order = course_option_order(row)
    if order is None:
        return row
    answer, traps = row.get("answer"), row.get("why_wrong")
    return {
        **row,
        "options": [row["options"][i] for i in order],
        "answer": order.index(answer) if type(answer) is int and answer in order else answer,
        "why_wrong": ({str(shown): traps[str(i)] for shown, i in enumerate(order)
                       if str(i) in traps} if isinstance(traps, dict) else traps),
    }


def _student_question(row: dict, *, course: bool) -> dict:
    from services.quiz_answer_grader import (
        quiz_accepts_vietnamese, quiz_answer_word_count, quiz_text_match_eligible,
    )

    out = {k: v for k, v in row.items() if k in _STUDENT_QUESTION_FIELDS}
    out["answer_word_count"] = quiz_answer_word_count(row)
    out["text_match_eligible"] = quiz_text_match_eligible(row)
    out["accepts_vietnamese"] = quiz_accepts_vietnamese(row)
    if course:
        # Graded banks show no word-count prompt, so its length is not for the browser.
        out["answer_word_count"] = None
        for field in _COURSE_WITHHELD_FIELDS:
            out.pop(field, None)
        out["option_order"] = course_option_order(row)
    return out


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── Cổng "thuộc bài" (mastery gate) ──────────────────────────────────────────
# Dưới ngưỡng thì chưa kết luận được là thuộc: học viên làm bài KIỂM TRA LẠI —
# mẫu nhỏ bốc ngẫu nhiên, trộn thứ tự câu VÀ trộn thứ tự đáp án — tới khi đạt.
# Ngưỡng/cỡ mẫu chỉnh được theo TỪNG BÀI GIAO (content_config), đây là mặc định.
PASS_PCT_DEFAULT = 80


RETAKE_SIZE_DEFAULT = 20


NEAR_PASS_GAP = 10


COURSE_COMPLETION_MASTERY = "mastery"


COURSE_COMPLETION_SINGLE_ATTEMPT = "single_attempt"


def course_completion_mode(assignment: dict | None) -> str:
    """Return the safe completion policy for an assignment snapshot.

    Legacy rows and unknown hand-edited JSON stay on the long-running mastery
    contract.  Only the exact, server-issued value opts into terminal one-sitting
    behavior.
    """
    cfg = (assignment or {}).get("content_config") or {}
    return (COURSE_COMPLETION_SINGLE_ATTEMPT
            if cfg.get("completion_mode") == COURSE_COMPLETION_SINGLE_ATTEMPT
            else COURSE_COMPLETION_MASTERY)


def mastery_config(assignment: dict | None) -> dict:
    """Ngưỡng đạt + cỡ mẫu kiểm tra lại của một bài giao, đã kẹp về dải lành.

    Kẹp chứ không tin: content_config là jsonb tự do, một lần nhập tay `800`
    thay vì `80` sẽ biến bài tập thành không thể đạt — và không ai biết vì sao.
    """
    cfg = (assignment or {}).get("content_config") or {}

    def _clamp(raw, lo, hi, default):
        try:
            v = int(raw)
        except (TypeError, ValueError):
            return default
        return max(lo, min(hi, v))

    return {
        "pass_pct":    _clamp(cfg.get("pass_pct"), 50, 100, PASS_PCT_DEFAULT),
        "retake_size": _clamp(cfg.get("retake_size"), 5, 100, RETAKE_SIZE_DEFAULT),
    }


def near_pass_pct(pass_pct: int) -> int:
    """Floor of the near-pass band: pass=75 means near-pass=65..74.9."""
    return max(0, int(pass_pct) - NEAR_PASS_GAP)


def mastery_next_action(pct: float, pass_pct: int) -> str:
    """Return `passed`, `retake`, or `retry_full` for a graded attempt."""
    if pct >= pass_pct:
        return "passed"
    if pct >= near_pass_pct(pass_pct):
        return "retake"
    return "retry_full"


def _course_max_pct_after_quiz_retake(sections: dict | None) -> float | None:
    """Điểm trần nếu revision chỉ thay điểm Quiz bằng 100%.

    Revision ngắn không nộp lại Writing/Reading/Listening/Pronunciation. Vì
    vậy tổng điểm gần đạt chưa chắc có thể vượt ngưỡng bằng revision; trả về
    ``None`` khi snapshot cũ thiếu trọng số để giữ hành vi legacy an toàn.
    """
    if not isinstance(sections, dict) or len(sections) < 2:
        return None
    quiz = sections.get("quiz")
    if not isinstance(quiz, dict):
        return None

    maximum = 0.0
    for name, result in sections.items():
        if not isinstance(result, dict):
            return None
        try:
            weight = float(result.get("weight"))
            pct = 100.0 if name == "quiz" else float(result.get("pct"))
        except (TypeError, ValueError):
            return None
        maximum += pct * weight / 100
    return round(maximum, 1)


def course_mastery_next_action(
    pct: float, pass_pct: int, sections: dict | None = None,
) -> str:
    """Quyết định bước tiếp theo, có xét trần của revision nhiều phần."""
    action = mastery_next_action(pct, pass_pct)
    if action != "retake":
        return action
    if isinstance(sections, dict) and sections and "quiz" not in sections:
        return "retry_full"
    maximum = _course_max_pct_after_quiz_retake(sections)
    if maximum is not None and maximum < float(pass_pct):
        return "retry_full"
    return action


def _course_retry_reason(attempt: dict | None, pass_pct: int) -> str | None:
    """Lý do máy đọc được để UI giải thích đúng một full retry gần ngưỡng."""
    if not attempt or attempt.get("pct") is None:
        return None
    pct = float(attempt.get("pct") or 0)
    if (mastery_next_action(pct, pass_pct) == "retake"
            and course_mastery_next_action(
                pct, pass_pct, attempt.get("sections"),
            ) == "retry_full"):
        return "section_ceiling"
    return None


def _recorded_next_action(attempt: dict | None, pass_pct: int) -> str | None:
    """Read the stored decision, deriving it only for legacy attempt rows.

    New rows persist ``next_action`` so a later config edit cannot retroactively
    turn a full-retry decision into a short-retake entitlement.
    """
    if not attempt:
        return None
    if attempt.get("completed") is False or attempt.get("pct") is None:
        return None
    action = attempt.get("next_action")
    if action in {"passed", "retake", "retry_full", "timed_out", "completed"}:
        sections = attempt.get("sections")
        if (action == "retake" and isinstance(sections, dict) and sections
                and "quiz" not in sections):
            return "retry_full"
        return action
    return course_mastery_next_action(
        float(attempt.get("pct") or 0), pass_pct, attempt.get("sections"),
    )


def _course_attempt_history(attempts: list[dict], pass_pct: int) -> list[dict]:
    """Learner-safe summary of the canonical mastery ledger.

    The UI needs to explain the sequence ``full run → revision → next step``.
    Returning a small explicit shape here prevents it from inferring history
    from quiz sessions (which include abandoned/incomplete rows) or exposing the
    raw mastery JSON contract to the browser.
    """
    history = []
    for number, attempt in enumerate(attempts or [], start=1):
        sessions = attempt.get("sessions") or []
        try:
            pct = (round(float(attempt.get("pct")), 1)
                   if attempt.get("pct") is not None else None)
        except (TypeError, ValueError):
            pct = None
        sections = []
        for key, result in (attempt.get("sections") or {}).items():
            if key not in _COURSE_SECTION_LABELS or not isinstance(result, dict):
                continue
            sections.append({
                "key": key, "label": _COURSE_SECTION_LABELS[key],
                "pct": result.get("pct"),
                "duration_sec": int(result.get("duration_sec") or 0),
                "weight": result.get("weight"),
                "carried": result.get("carried") is True,
            })
        history.append({
            "number": number,
            "phase": "retake" if attempt.get("phase") == "retake" else "run",
            "pct": pct,
            "at": attempt.get("at"),
            "session_count": len({str(s) for s in sessions if s}),
            "next_action": _recorded_next_action(attempt, pass_pct),
            "completed": attempt.get("completed", pct is not None),
            "duration_sec": int(attempt.get("duration_sec") or 0),
            "sections": sections,
        })
    return history


def _archived_cohort_rows(cohort_ids) -> dict[str, dict]:
    """Archived class rows (CLASSARCHIVE-0030 Definitions) among ``cohort_ids``.

    ``select("*")`` keeps a pre-337 schema readable (no class is archived
    there). A legacy inactive class is not archived. A DB error propagates.
    """
    ids = sorted({str(value) for value in cohort_ids if value})
    if not ids:
        return {}
    rows = (supabase_admin.table("cohorts").select("*").in_("id", ids)
            .execute().data) or []
    return {str(row["id"]): row for row in rows
            if isinstance(row, dict) and row.get("id") and is_cohort_archived(row)}


def _course_archive_lane(item: dict, assignment: dict,
                         cohort_row: dict | None) -> str | None:
    """Variant A for a Course item of an archived class (research.md §5).

    ``None``: the class is not archived (active or legacy inactive).
    ``"finish"``: a TIMED item whose clock opened before ``archived_at`` and
    that is not handed in. It may keep answering and be finalised (FR-004);
    it may not open a retake or a full retry.
    ``"closed"``: everything else; no new start, answer or submission.
    """
    if not is_cohort_archived(cohort_row):
        return None
    opened = _at((item or {}).get("opened_at"))
    archived = _at(cohort_row.get("archived_at"))
    timed = assignment_timer_state(item, assignment).get("is_timed")
    if (timed and opened is not None and archived is not None and opened < archived
            and not (item or {}).get("submitted_at")):
        return "finish"
    return "closed"


def archive_lane_refuses(lane: str | None, kind: str) -> bool:
    """Whether an archive lane refuses a session of ``kind`` (FR-004).

    ``kind`` is the quiz session kind (``"run"`` / ``"retake"``) or
    ``"retry_full"``. The "finish" lane may only keep its run going; a retake or
    a full retry is a new start. This is the one rule for the session start
    (``_ensure_timed_course_session``) and the /class start navigation
    (``course_start_archive_refused``).
    """
    return lane == "closed" or (lane == "finish" and kind != "run")


def _assignment_item_for(
    bank_id: str, user_id: str, *, allow_submitted_review: bool = False,
    assignment_item_id: str | None = None,
    allow_expired_timed_finalize: bool = False,
    allow_expired_timed_review: bool = False,
    allow_reaper_finalize: bool = False,
    allow_archived_class: bool = False,
) -> dict | None:
    """Mục bài giao CÒN HIỆU LỰC của học viên này cho bank ấy, hoặc None.

    ĐÚNG BA ĐIỀU KIỆN mà `POST /api/class/assignments/{item}/start` đã đòi, và
    dùng lại CHÍNH hai hàm ấy chứ không chép luật:

      · bài giao còn mở      (`is_assignment_open` — chưa lưu trữ, đã tới ngày)
      · còn nhận bài         (`is_accepting_submissions` — chưa quá hạn), HOẶC
        đã nộp và caller chỉ xin quyền đọc kết quả (`allow_submitted_review`)
      · thuộc một lớp đang học (rời lớp thì mất quyền, dù dòng mục còn đó)

    Thiếu các cổng này thì một bookmark còn trả về TOÀN BỘ câu hỏi kèm đáp án
    mãi mãi. Sau hạn chỉ có ngoại lệ hẹp cho mục ĐÃ NỘP và caller read-only;
    lưu trữ hoặc chuyển lớp vẫn chặn tuyệt đối. Cổng ở đây phải nói cùng một câu
    với lệnh mở bài, nếu không thì lệnh kia chỉ là một gợi ý.

    Lớp đã lưu trữ (CLASSARCHIVE-0030): membership still owns the item, so the
    learner keeps reading results. Every returned item carries
    ``class_archived`` and ``class_archive_lane`` (``_course_archive_lane``).
    Without ``allow_archived_class``, a read-only review lane
    (``allow_submitted_review`` / ``allow_expired_timed_review``) or the reaper
    lane, a "closed" item is refused with the learner 409 ``cohort_archived``;
    only the timed "finish" lane passes.
    """
    try:
        asg = (supabase_admin.table("class_assignments").select("*")
               .eq("content_id", bank_id).execute().data) or []
        if not asg:
            return None
        student = (supabase_admin.table("students").select("id, cohort_id")
                   .eq("user_id", user_id).execute().data) or []
        if not student:
            return None
        # include_archived: an archived class's member still owns its items
        # (results stay readable); the archive lane is decided below.
        cohorts = {
            cohort_id
            for row in student
            for cohort_id in active_cohort_ids_for_student(
                supabase_admin, row, include_archived=True)
        }
        owned = [
            a for a in asg
            if (
                a.get("cohort_id") in cohorts and is_assignment_open(a)
            ) or (
                # The background reaper must finish an already-opened timed
                # item even if the learner has since left the cohort or the
                # assignment was archived.  The explicit item id is still
                # joined below to a students row owned by this user and to an
                # assignment whose content_id matched ``bank_id`` above.
                allow_reaper_finalize
                and assignment_item_id
                and a.get("status") in {"published", "archived"}
            )
        ]
        if not owned:
            return None
        sids = [s["id"] for s in student]
        item_query = (supabase_admin.table("class_assignment_items")
                      .select("id, assignment_id, student_id, submitted_at, "
                              "passed_at, mastery, updated_at, opened_at, "
                              "timed_limit_minutes, timed_expires_at")
                      .in_("assignment_id", [a["id"] for a in owned])
                      .in_("student_id", sids))
        if assignment_item_id:
            item_query = item_query.eq("id", assignment_item_id)
        rows = (item_query.execute().data) or []
        if not rows:
            return None
        owned_by_id = {a["id"]: a for a in owned}
        def _has_saved_mastery_attempt(row: dict) -> bool:
            attempts = ((row.get("mastery") or {}).get("attempts")) or []
            return any(
                isinstance(a, dict) and (a.get("completed") or a.get("pct") is not None)
                for a in attempts
            )

        def eligible_for_access(row: dict) -> bool:
            assignment = owned_by_id.get(row.get("assignment_id")) or {}
            if is_accepting_submissions(assignment):
                return True
            if allow_submitted_review and (row.get("submitted_at") or _has_saved_mastery_attempt(row)):
                return True
            # Narrow timed lane: only an explicitly named item whose canonical
            # window was actually opened may cross a passed class deadline.
            # Callers separately choose server finalization or locked review.
            timer = assignment_timer_state(row, assignment)
            return bool(
                (allow_expired_timed_finalize or allow_expired_timed_review
                 or allow_reaper_finalize)
                and assignment_item_id
                and row.get("opened_at")
                and timer.get("is_timed")
                and timer.get("is_expired")
            )

        eligible = [row for row in rows if eligible_for_access(row)]
        if not eligible:
            return None
        archived_rows = _archived_cohort_rows(
            owned_by_id[row["assignment_id"]].get("cohort_id") for row in eligible)
        lanes = {
            row["id"]: _course_archive_lane(
                row, owned_by_id[row["assignment_id"]],
                archived_rows.get(str(owned_by_id[row["assignment_id"]].get("cohort_id") or "")),
            )
            for row in eligible
        }
        if not (allow_archived_class or allow_reaper_finalize
                or allow_submitted_review or allow_expired_timed_review):
            open_rows = [row for row in eligible if lanes[row["id"]] != "closed"]
            if not open_rows:
                raise cohort_archived_error(learner=True)
            eligible = open_rows
        if not assignment_item_id and len(eligible) > 1:
            # Bank-only bookmarks prefer unfinished work, then the newest
            # assignment. Stable sorting keeps item id ascending for ties.
            eligible.sort(key=lambda row: row["id"])
            eligible.sort(key=lambda row: (
                not (row.get("submitted_at") or row.get("passed_at")),
                _at(owned_by_id[row["assignment_id"]].get("created_at"))
                or datetime.min.replace(tzinfo=timezone.utc),
            ), reverse=True)
        # Carry the deadline already read above to the player. Authorization is
        # still checked again when the stage is finalized.
        item = dict(eligible[0])
        assignment = owned_by_id.get(item.get("assignment_id")) or {}
        item["class_archive_lane"] = lanes.get(item["id"])
        item["class_archived"] = item["class_archive_lane"] is not None
        item["due_at"] = assignment.get("due_at")
        item["accepting"] = bool(is_accepting_submissions(assignment))
        # Retry decisions must use the assignment snapshot, not a possibly
        # stale/missing threshold copied into the learner ledger.
        item["content_config"] = assignment.get("content_config") or {}
        return item
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        # Không đọc được thì TỪ CHỐI. Mở cửa khi chốt hỏng là biến một lỗi tạm
        # thời thành một lần lộ nội dung.
        logger.warning("[quiz] assignment check failed bank=%s: %s", bank_id, exc)
        return None


def _assignment_item_for_review(
    bank_id: str, user_id: str, assignment_item_id: str | None = None,
) -> dict | None:
    """Live item first; narrow read-only fallbacks after the deadline."""
    current = (_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id, allow_archived_class=True,
    ) if assignment_item_id else _assignment_item_for(
        bank_id, user_id, allow_archived_class=True))
    if current:
        return current
    if assignment_item_id:
        submitted = _assignment_item_for(
            bank_id, user_id, allow_submitted_review=True,
            assignment_item_id=assignment_item_id, allow_archived_class=True,
        )
        if submitted:
            return submitted
        # A timed item whose personal cutoff is the assignment deadline can be
        # pending server reconciliation while still unsubmitted.  The explicit
        # item id, active cohort ownership, published assignment, and opened
        # timer remain mandatory; this only lets the player render the locked
        # pending state and cannot create a post-cutoff session.
        return _assignment_item_for(
            bank_id, user_id, allow_expired_timed_review=True,
            assignment_item_id=assignment_item_id, allow_archived_class=True,
        )
    return _assignment_item_for(bank_id, user_id, allow_submitted_review=True,
                                allow_archived_class=True)


def course_section_attempt_no(item: dict | None) -> int:
    """Lượt full-session đang sở hữu các submission nhiều phần.

    Revision chỉ làm lại quiz nên không tăng số này. Ledger cũ chưa có trường
    tường minh được suy từ số dòng ``phase=run``; migration 230 backfill các
    submission bằng cùng một luật để lần deploy không làm mất dấu bài hiện tại.
    """
    mastery = ((item or {}).get("mastery") or {})
    try:
        explicit = int(mastery.get("active_section_attempt_no") or 0)
    except (TypeError, ValueError):
        explicit = 0
    if explicit > 0:
        return explicit
    attempts = mastery.get("attempts") or []
    runs = sum(1 for attempt in attempts
               if (attempt or {}).get("phase", "run") == "run")
    return max(1, runs)


def _course_rows_for_attempt(rows: list[dict], attempt_no: int) -> list[dict]:
    """Filter rows while keeping pre-migration in-memory fixtures compatible."""
    return [row for row in rows
            if int(row.get("attempt_no") or 1) == int(attempt_no)]


def course_returned_attempt_no(item: dict | None) -> int:
    """Lượt lớn nhất đã được giáo viên trả lại (0 = chưa từng trả)."""
    mastery = (item or {}).get("mastery") or {}
    try:
        returned = int(mastery.get("returned_attempt_no") or 0)
    except (TypeError, ValueError):
        returned = 0
    return max(0, returned)


def course_writing_row_after_return(row: dict, item: dict | None) -> bool:
    """True nếu dòng tự luận còn hiệu lực sau mốc ``returned_attempt_no``."""
    returned_no = course_returned_attempt_no(item)
    if returned_no <= 0:
        return True
    try:
        attempt_no = int(row.get("attempt_no") or 1)
    except (TypeError, ValueError):
        attempt_no = 1
    return attempt_no > returned_no


def _ensure_timed_course_session(
    item: dict | None, *, user_id: str, bank_id: str, code: str | None,
    kind: str = "run", create_if_missing: bool = False,
    allow_expired_existing: bool = False,
) -> tuple[dict | None, str | None]:
    """Atomically anchor a timed assignment and create its first quiz session.

    The bank payload contains the answers, so this must complete *before* a timed
    bank read releases questions.  Migration 263 performs the item update and
    session insert in one transaction: a failed insert cannot leave a clock with
    no session that can later be submitted as timed out.

    ``allow_expired_existing`` is used only by the bank read.  Once a learner has
    already opened the assessment, a reload after expiry may still read it to
    finalize/review the canonical timed-out attempt; it never creates a new
    session after the boundary.
    """
    if not item:
        return item, None
    assignment = {
        "content_config": item.get("content_config") or {},
        "due_at": item.get("due_at"),
    }
    timer = assignment_timer_state(item, assignment)
    if not timer.get("is_timed"):
        return item, None
    if timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    # CLASSARCHIVE-0030 FR-004: in an archived class the clock never starts
    # (a new start) and no retake opens; only a window opened before the
    # archive is resumed ("finish" lane). The 264/270 RPC reads memberships,
    # not the class state, so this Python gate is the enforcement.
    if archive_lane_refuses(item.get("class_archive_lane"), kind):
        raise cohort_archived_error(learner=True)
    if item.get("opened_at") and timer.get("is_expired"):
        if not allow_expired_existing:
            raise HTTPException(409, "Đã hết thời gian làm bài.")
        return item, None

    # FR-016 maintenance: this RPC is the one place a timed assignment's clock
    # starts and its first session is created -- for the /sessions start and
    # also for the bank read (`get_bank_for_play`), which anchors an unopened
    # assignment even with create_if_missing=False. An assignment that was
    # already opened is running work and still resumes; an unopened one is new.
    block_new_work_unless_resuming(lambda: bool(item.get("opened_at")))

    try:
        rows = (supabase_admin.rpc(
            "quiz_start_timed_course_session", {
                "p_item_id": item["id"],
                "p_user_id": user_id,
                "p_bank_id": bank_id,
                "p_code": code,
                "p_kind": kind,
                "p_create_if_missing": create_if_missing,
            },
        ).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        detail = str(exc)
        if "timed_course_assignment_expired" in detail:
            if allow_expired_existing and item.get("opened_at"):
                # The bank GET may begin just before the cutoff and reach this
                # final locked RPC just after it. Re-read canonical state so the
                # response renders the now-locked pending/result screen instead
                # of turning that harmless race into a load error. Reuse the
                # full review gate so a concurrent archive or cohort transfer
                # still revokes access.
                try:
                    refreshed = _assignment_item_for_review(
                        bank_id, user_id, assignment_item_id=str(item["id"]),
                    )
                    refreshed_assignment = {
                        "due_at": (refreshed or {}).get("due_at"),
                        "content_config": (refreshed or {}).get("content_config") or {},
                    }
                    if refreshed and assignment_timer_state(
                        refreshed, refreshed_assignment,
                    ).get("is_expired"):
                        return refreshed, None
                except Exception as refresh_exc:  # noqa: BLE001
                    logger.warning(
                        "[quiz] expired timer refresh failed item=%s: %s",
                        item.get("id"), refresh_exc,
                    )
            raise HTTPException(409, "Đã hết thời gian làm bài.") from exc
        if "timed_course_limit_invalid" in detail:
            raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.") from exc
        if "timed_course_item_not_accessible" in detail:
            raise HTTPException(409, "Bài giao không còn hiệu lực.") from exc
        if "timed_course_item_passed" in detail:
            raise HTTPException(409, "Bài này đã đạt, không cần mở lượt mới.") from exc
        if ("timed_course_session_not_entitled" in detail
                or "timed_course_session_kind_invalid" in detail):
            raise HTTPException(422, "Kết quả hiện tại không cho phép mở lượt này.") from exc
        raise HTTPException(
            500, "Chưa khởi động được đồng hồ làm bài. Hãy thử lại.",
        ) from exc
    row = rows[0] if rows else {}
    started_at = row.get("timer_started_at")
    session_id = row.get("session_id")
    if not started_at:
        raise HTTPException(500, "Chưa khởi động được đồng hồ làm bài. Hãy thử lại.")
    # The RPC takes the assignment lock and snapshots the immutable duration and
    # cutoff.  The preflight ``item`` may have been read before an admin duration
    # edit or a concurrent first open, so never release questions with that stale
    # timer.  Re-read the row written under the lock and fail closed if the
    # canonical snapshot cannot be observed; a reload can safely recover the
    # already-created session.
    try:
        snapshots = (supabase_admin.table("class_assignment_items")
                     .select("opened_at, timed_limit_minutes, timed_expires_at")
                     .eq("id", item["id"]).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            500, "Chưa xác nhận được đồng hồ làm bài. Hãy tải lại.",
        ) from exc
    snapshot = snapshots[0] if snapshots else {}
    if (not snapshot.get("opened_at")
            or snapshot.get("timed_limit_minutes") is None
            or not snapshot.get("timed_expires_at")):
        raise HTTPException(500, "Chưa xác nhận được đồng hồ làm bài. Hãy tải lại.")
    return {**item, **snapshot, "state": "opened"}, session_id


def course_hand_in_score(*, has_mcq: bool, clean, total) -> float | None:
    """Điểm ghi sổ khi chốt/đồng bộ một mục bài-theo-buổi TỪ BÀI TỰ LUẬN.

    `None` = ĐỪNG chạm cột điểm.

    ── Cảnh hỏng đã xảy ra trên prod ───────────────────────────────────────
    Cột `score` có BỐN người ghi mang HAI nghĩa, và người ghi sau thắng:

      · `course_verdict` ghi `score = pct` (tỉ lệ đúng trắc nghiệm), và
        `passed_at` được xét trên CHÍNH con số ấy — nhưng nó không ghi
        `submitted_at`
      · `submit_course_writing`, `reconcile_course_items`, `assignment_tally`,
        `regrade_failed_course_writing` ghi độ sạch bài viết

    `mark_item_submitted` luỹ đẳng theo `submitted_at`, KHÔNG theo `score`, nên
    lượt sau xoá sạch kết quả của lượt trước. Đo trên prod 07/08: 11/11 mục đã
    nộp mang dấu `course_writing`, 0 mang dấu trắc nghiệm; 6/11 dòng TỰ MÂU
    THUẪN (đã đạt mà điểm dưới ngưỡng). Em Dương Dương hiện "10% · đã đạt"
    (thật 95%), em Hà Linh hiện "0%" (thật 65%).

    ── Luật khoá vào HÌNH DẠNG BỘ ĐỀ, không vào trạng thái dòng ────────────
    Bộ đề có trắc nghiệm ⇒ điểm của mục LÀ kết quả trắc nghiệm, và chỉ
    `course_verdict` được ghi nó. Bộ đề chỉ-có-viết ⇒ độ sạch bài viết đúng là
    kết quả duy nhất.

    Hỏi "dòng này đã có mastery chưa" thì đúng về nghĩa nhưng dựng một cuộc
    ĐUA: lượt nộp tự luận đọc dòng TRƯỚC khi gọi model chấm, rồi ghi SAU — và
    một lượt xét kết quả chạy xen vào giữa (hai tab) sẽ bị ghi đè y như cũ. Hình
    dạng bộ đề là nội dung tĩnh, đọc lúc nào cũng thế, nên không có cửa sổ nào
    để lọt (codex cục bộ 07/08).

    Nhận `has_mcq` chứ không nhận `bank_id`: nơi gọi nào cũng đã có sẵn hình
    dạng bộ đề (hoặc đọc theo lô), và một hàm thuần thì thử được mọi nhánh mà
    không cần dựng cơ sở dữ liệu.
    """
    if has_mcq:
        return None
    if not total:
        return None
    return round(int(clean or 0) / int(total) * 100, 1)


def prefetch_banks_have_writing(
    bank_ids: Iterable[str | None],
    memo: dict[str, bool | None],
    *,
    db=None,
    chunk_size: int = 100,
    page_size: int = 1000,
) -> None:
    """Batch-populate ``memo[bank_id]`` for whether each bank has a ``type='writing'`` question.

    Paginates so >1000 matching rows never truncate a bank near the end.
    On ANY error, fills NOTHING into ``memo`` so ``bank_has_writing`` falls back
    to per-bank reads (preserving ``None`` -> ``homework_stale``).
    NEVER cached across requests (see ``bank_has_writing`` docstring).
    """
    missing = sorted({str(bid) for bid in bank_ids if bid and str(bid) not in memo})
    if not missing:
        return
    client = db or supabase_admin
    found: set[str] = set()
    try:
        for i in range(0, len(missing), chunk_size):
            chunk = missing[i:i + chunk_size]
            start = 0
            while True:
                q = (
                    client.table("quiz_questions")
                    .select("bank_id")
                    .in_("bank_id", chunk)
                    .eq("type", "writing")
                    .order("id")  # stable pages: an unordered range can skip a bank
                )
                if hasattr(q, "range"):
                    rows = list(q.range(start, start + page_size - 1).execute().data or [])
                else:
                    rows = list(q.execute().data or [])
                for row in rows:
                    bid = row.get("bank_id")
                    if bid:
                        found.add(str(bid))
                if not hasattr(q, "range") or len(rows) < page_size:
                    break
                start += page_size
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "[quiz] prefetch bank_has_writing failed (%d banks): %s — falling back to per-bank reads",
            len(missing), exc,
        )
        return
    for bid in missing:
        memo[bid] = bid in found


def bank_has_writing(bank_id: str | None, *, memo: dict | None = None) -> bool | None:
    """Bộ đề này có câu TỰ LUẬN không; ``None`` khi chưa đọc được.

    KHÔNG có cache dài hạn. Bộ nhập bài tập theo buổi cập nhật lại ĐÚNG
    `bank_id` rồi thay bộ câu hỏi, nên một giá trị nhớ từ trước re-import sẽ sai
    — và sai theo hai chiều đều tệ: nhớ "có" thì bài kẹt vĩnh viễn khi phần tự
    luận bị bỏ; nhớ "không" thì chốt sổ trước phần viết vừa thêm (codex cục bộ
    06/08). Bộ nhập chạy ở tiến trình khác nên không xoá cache hộ được.

    `memo` là chỗ nhớ trong MỘT lượt gọi — trang lớp hỏi cùng một bank cho nhiều
    mục, và một lượt đọc là đủ cho cả trang. Cả trạng thái ``None`` cũng được
    nhớ trong lượt ấy: một truy vấn hỏng không nên bị lặp lại cho từng học viên.
    """
    if not bank_id:
        return False
    if memo is not None and bank_id in memo:
        return memo[bank_id]
    try:
        has = bool((supabase_admin.table("quiz_questions").select("id", count="exact")
                    .eq("bank_id", bank_id).eq("type", "writing")
                    .limit(1).execute()).count or 0)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] không đếm được câu tự luận bank=%s: %s — giữ "
                       "trạng thái CHƯA BIẾT", bank_id, exc)
        if memo is not None:
            memo[bank_id] = None
        return None
    if memo is not None:
        memo[bank_id] = has
    return has


_COURSE_SECTION_LABELS = {
    "quiz": "Trắc nghiệm",
    "writing": "Viết câu",
    "reading": "Đọc hiểu",
    "listening": "Nghe hiểu",
    "pronunciation": "Phát âm",
}


COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1 = "hybrid_question_count_v1"


_COURSE_WEIGHT_EQUAL_SHARE = 0.5


def _normalize_course_weights(
    raw: dict[str, float], required: list[str],
) -> dict[str, float]:
    """Chuẩn hoá về đúng 100%, kể cả sau khi làm tròn từng phần."""
    total = sum(raw.values()) or 1
    normalized = {name: round(raw[name] / total * 100, 2)
                  for name in required}
    if required:
        last = required[-1]
        normalized[last] = round(
            normalized[last] + 100 - sum(normalized.values()), 2)
    return normalized


def _snapshotted_course_sections(assignment: dict | None) -> list[str] | None:
    """Các phần đã được giao; ``None`` nghĩa là assignment legacy dùng bank live."""
    cfg = (assignment or {}).get("content_config") or {}
    if cfg.get("weight_policy") != COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1:
        return None
    counts = cfg.get("section_counts")
    if not isinstance(counts, dict) or not counts:
        raise HTTPException(500, "Bài giao thiếu bản chụp cấu trúc tính điểm.")
    unknown = set(counts) - set(_COURSE_SECTION_LABELS)
    valid = []
    for name in _COURSE_SECTION_LABELS:
        if name not in counts:
            continue
        try:
            amount = float(counts[name])
        except (TypeError, ValueError):
            amount = 0
        if amount <= 0:
            raise HTTPException(500, "Bản chụp cấu trúc tính điểm không hợp lệ.")
        valid.append(name)
    if unknown or not valid:
        raise HTTPException(500, "Bản chụp cấu trúc tính điểm không hợp lệ.")
    return valid


def _course_section_weights(assignment: dict, required: list[str]) -> dict[str, float]:
    """Đọc trọng số đã chụp; bài legacy vắng cấu hình giữ phép chia đều cũ."""
    configured = ((assignment.get("content_config") or {}).get("section_weights")
                  if assignment else None)
    configured = configured if isinstance(configured, dict) else {}
    raw: dict[str, float] = {}
    valid_override = bool(configured) and all(name in configured for name in required)
    for name in required:
        try:
            value = float(configured.get(name)) if valid_override else 1
        except (TypeError, ValueError):
            valid_override = False
            break
        if not 0 < value <= 100:
            valid_override = False
            break
        raw[name] = value
    if not valid_override:
        if _snapshotted_course_sections(assignment) is not None:
            # Assignment policy mới luôn có một bản chụp đầy đủ. Rơi về chia
            # đều ở đây sẽ âm thầm đổi luật chấm, chính điều snapshot phải chặn.
            raise HTTPException(500, "Bài giao thiếu bản chụp trọng số hợp lệ.")
        raw = {name: 1 for name in required}
    return _normalize_course_weights(raw, required)


def _course_live_required_sections(bank_id: str) -> list[str]:
    """Required sections for legacy assignments that predate shape snapshots."""
    try:
        bank_rows = (supabase_admin.table("quiz_banks").select("meta")
                     .eq("id", bank_id).limit(1).execute().data) or []
        questions = fetch_all(
            lambda: supabase_admin.table("quiz_questions")
            .select("id, type, counts_toward_mastery")
            .eq("bank_id", bank_id)
            .order("id"),
            max_pages=11,
            label="quiz_questions_structure",
        )
        if len(questions) > 10_000:
            raise RuntimeError("quiz_questions exceeded 10000-row safety cap")
        pronunciation_sets = (supabase_admin.table("course_pronunciation_sets")
                              .select("id").eq("bank_id", bank_id)
                              .eq("is_active", True).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read course structure failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc cấu trúc bài tập. Vui lòng thử lại.") from None

    meta = (bank_rows[0].get("meta") or {}) if bank_rows else {}
    required: list[str] = []
    if any(_is_course_quiz_question(q) for q in questions):
        required.append("quiz")
    if any(q.get("type") == "writing" for q in questions):
        required.append("writing")
    reading = meta.get("short_reading")
    if (isinstance(reading, dict) and isinstance(reading.get("answers"), list)
            and reading.get("answers")):
        required.append("reading")
    listening = meta.get("short_listening")
    solution = listening.get("solution") if isinstance(listening, dict) else None
    if (isinstance(solution, dict) and isinstance(solution.get("answers"), list)
            and solution.get("answers")):
        required.append("listening")
    if pronunciation_sets:
        required.append("pronunciation")
    return required


def course_required_sections(
    assignment: dict | None, bank_id: str | None = None,
) -> list[str]:
    """Một mẫu số phần bắt buộc dùng chung cho mọi mặt admin.

    Bài mới giữ snapshot trong ``content_config``. Bài cũ trước snapshot phải
    đọc hình dạng bank hiện tại; nếu tally dùng ``[]`` còn attempt-report dùng
    bank thật thì hai tab sẽ cho hai mẫu số khác nhau về cùng một bài.
    """
    snap = _snapshotted_course_sections(assignment)
    if snap:
        return snap
    resolved_bank_id = bank_id or (assignment or {}).get("content_id")
    return _course_live_required_sections(resolved_bank_id) if resolved_bank_id else []


def _course_completion_evidence(
    *, bank_id: str, item_id: str, user_id: str, attempt: dict | None,
    assignment: dict | None = None, attempt_no: int = 1,
) -> tuple[list[str], dict[str, dict], dict[str, str | None]]:
    """Đọc hình dạng đề và kết quả canonical của từng phần cho đúng item."""
    # Assignment mới dùng hình dạng đã chụp tại lúc giao. Chỉ assignment legacy
    # mới tiếp tục đọc live shape để giữ nguyên contract trước policy này.
    required = course_required_sections(assignment, bank_id)

    results: dict[str, dict] = {}
    artifacts: dict[str, str | None] = {"quiz": None, "writing": None}
    quiz = ((attempt or {}).get("sections") or {}).get("quiz")
    if isinstance(quiz, dict) and quiz.get("completed"):
        results["quiz"] = dict(quiz)
        artifacts["quiz"] = next(iter((attempt or {}).get("sessions") or []), None)

    try:
        all_writing_rows = (supabase_admin.table("course_writing_submissions")
                            .select("id, total, clean, duration_sec, graded_at, attempt_no, items")
                            .eq("class_assignment_item_id", item_id)
                            .execute().data) or []
        writing_rows = _course_rows_for_attempt(all_writing_rows, attempt_no)
        all_section_rows = (supabase_admin.table("course_section_submissions")
                            .select("section, total, correct, score, duration_sec, "
                                    "submitted_at, attempt_no")
                            .eq("class_assignment_item_id", item_id).execute().data) or []
        section_rows = _course_rows_for_attempt(all_section_rows, attempt_no)
        all_pronunciation_rows = (supabase_admin.table("course_pronunciation_submissions")
                              .select("id, pronunciation_score, duration_sec, graded_at, "
                                      "created_at, attempt_no")
                              .eq("class_assignment_item_id", item_id)
                              .eq("status", "completed")
                              .order("created_at", desc=True)
                              .execute().data) or []
        pronunciation_rows = _course_rows_for_attempt(
            all_pronunciation_rows, attempt_no,
        )[:1]
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read course section results failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc kết quả các phần. Vui lòng thử lại.") from None

    if writing_rows and not _writing_row_is_broken(writing_rows[0]):
        row = writing_rows[0]
        total = int(row.get("total") or 0)
        clean = int(row.get("clean") or 0)
        if total:
            writing_pct = course_hand_in_score(
                has_mcq=False, clean=clean, total=total)
            results["writing"] = {
                "completed": True, "correct": clean, "total": total,
                "pct": writing_pct,
                "duration_sec": int(row.get("duration_sec") or 0),
                "completed_at": row.get("graded_at"),
            }
            artifacts["writing"] = row.get("id")
    for row in section_rows:
        name = row.get("section")
        if name in {"reading", "listening"}:
            results[name] = {
                "completed": True,
                "correct": int(row.get("correct") or 0),
                "total": int(row.get("total") or 0),
                "pct": round(float(row.get("score") or 0), 1),
                "duration_sec": int(row.get("duration_sec") or 0),
                "completed_at": row.get("submitted_at"),
            }
    if pronunciation_rows and pronunciation_rows[0].get("pronunciation_score") is not None:
        row = pronunciation_rows[0]
        results["pronunciation"] = {
            "completed": True, "correct": None, "total": None,
            "pct": round(float(row.get("pronunciation_score")), 1),
            "duration_sec": int(row.get("duration_sec") or 0),
            "completed_at": row.get("graded_at"),
        }
    return required, results, artifacts


def _course_completion_payload(
    *, attempt: dict, attempts: list[dict], cfg: dict, required: list[str],
    results: dict[str, dict], weights: dict[str, float], passed_before: bool = False,
    completion_mode: str = COURSE_COMPLETION_MASTERY,
) -> dict:
    sections = [{
        "key": name,
        "label": _COURSE_SECTION_LABELS[name],
        "required": True,
        "completed": name in results,
        "pct": (results.get(name) or {}).get("pct"),
        "correct": (results.get(name) or {}).get("correct"),
        "total": (results.get(name) or {}).get("total"),
        "duration_sec": int((results.get(name) or {}).get("duration_sec") or 0),
        "weight": weights.get(name),
        "carried": (results.get(name) or {}).get("carried") is True,
    } for name in required]
    complete = bool(required) and all(row["completed"] for row in sections)
    pct = attempt.get("pct") if complete else None
    action = ("passed" if passed_before else _recorded_next_action(
        attempt, cfg["pass_pct"],
    )) if complete else None
    result_only = completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
    passed = None if result_only else bool(complete and action == "passed")
    return {
        "completed": complete,
        "passed": passed if complete else None,
        "pct": float(pct) if pct is not None else None,
        "threshold": None if result_only else cfg["pass_pct"],
        "near_threshold": None if result_only else near_pass_pct(cfg["pass_pct"]),
        "next_action": action,
        "completion_mode": completion_mode,
        "result_only": result_only,
        "retry_reason": (_course_retry_reason(attempt, cfg["pass_pct"])
                         if action == "retry_full" else None),
        "phase": attempt.get("phase") or "run",
        "retake_size": None if result_only else cfg["retake_size"],
        "retakes": sum(1 for row in attempts if row.get("phase") == "retake"),
        "remaining": [row["key"] for row in sections if not row["completed"]],
        "sections": sections,
        "duration_sec": int(attempt.get("duration_sec") or 0),
        "history": _course_attempt_history(attempts, cfg["pass_pct"]),
        "timed_out": attempt.get("timed_out") is True,
    }


def _parse_aware_dt(raw: str | datetime | None) -> datetime | None:
    """Convert an ISO timestamp string or datetime into an aware UTC datetime."""
    if isinstance(raw, datetime):
        return raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
    if isinstance(raw, str) and raw.strip():
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    return None


def _ensure_course_result_receipt(
    item: dict, *, artifact_kind: str, artifact_id: str | None,
    score: float | int | None, error_message: str, now: str | datetime | None = None,
) -> None:
    """Repair the durable hand-in receipt after a terminal ledger write.

    The mastery/result ledger and ``submitted_at`` are necessarily two writes.
    A network or database interruption between them must not leave a completed
    assignment permanently unsubmitted. Replays use the canonical artifact and
    completion timestamp already stored in the ledger/evidence, never client input.
    """
    if item.get("submitted_at"):
        return
    now_dt = _parse_aware_dt(now)
    stamp_kwargs = {"now": now_dt} if now_dt is not None else {}
    if artifact_id and mark_item_submitted(
        supabase_admin, item_id=item["id"], artifact_kind=artifact_kind,
        artifact_id=artifact_id, score=score, **stamp_kwargs,
    ):
        return
    try:
        check = (supabase_admin.table("class_assignment_items")
                 .select("submitted_at").eq("id", item["id"])
                 .limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read course result receipt failed: %s", exc, exc_info=True)
        raise HTTPException(500, error_message) from None
    if not check or not check[0].get("submitted_at"):
        raise HTTPException(500, error_message)


@dataclass(frozen=True)
class CourseCompletionDecision:
    """Pure result of evaluating one course item's completion & receipt rules."""

    complete: bool
    already_settled: bool
    needs_write: bool
    should_submit: bool
    passed: bool
    already_passed: bool
    waiting_for_quiz: bool
    attempt: dict
    attempts: list[dict]
    snapshot: dict[str, dict]
    weights: dict[str, float]
    pct: float | None
    next_action: str | None
    artifact_kind: str | None
    artifact_id: str | None
    completed_at: str | None
    completion_mode: str
    patch: dict | None
    payload: dict


def compute_course_completion(
    *,
    item: dict,
    assignment: dict,
    required: list[str],
    results: dict[str, dict],
    artifacts: dict[str, str | None],
    attempt_no: int,
    now_iso: str | None,
) -> CourseCompletionDecision:
    """Pure completion calculation shared by write path, repair sweep, and read-only view."""
    cfg = mastery_config(assignment)
    completion_mode = course_completion_mode(assignment)
    mastery = dict(item.get("mastery") or {})
    attempts = [dict(a) for a in (mastery.get("attempts") or [])]
    attempt = attempts[-1] if attempts else None
    if (
        mastery.get("section_attempt_pending") is True
        and (not attempt or int(attempt.get("attempt_no") or 0) != attempt_no)
    ):
        attempt = None
    already_passed = bool(item.get("passed_at"))
    artifact_id = artifacts.get("quiz") or artifacts.get("writing")
    artifact_kind = (
        "quiz_session"
        if artifacts.get("quiz")
        else ("course_writing" if artifacts.get("writing") else None)
    )

    if not attempt:
        if "quiz" in required:
            placeholder = {
                "phase": "run", "sessions": [], "sections": {},
                "attempt_no": attempt_no, "completed": False, "pct": None, "at": None,
            }
            payload = _course_completion_payload(
                attempt=placeholder, attempts=attempts, cfg=cfg, required=required,
                results=results, weights=_course_section_weights(assignment, required),
                completion_mode=completion_mode,
            )
            return CourseCompletionDecision(
                complete=False, already_settled=False, needs_write=False, should_submit=False,
                passed=already_passed, already_passed=already_passed, waiting_for_quiz=True,
                attempt=placeholder, attempts=attempts, snapshot={}, weights=_course_section_weights(assignment, required),
                pct=None, next_action=None, artifact_kind=artifact_kind, artifact_id=artifact_id,
                completed_at=None, completion_mode=completion_mode, patch=None, payload=payload,
            )
        attempt = {
            "phase": "run", "sessions": [], "sections": {},
            "attempt_no": attempt_no, "completed": False, "pct": None, "at": None,
        }
        attempts.append(attempt)

    # Settled attempts are immutable history; only repair a missing submitted_at receipt.
    if attempt.get("completed") is True and attempt.get("pct") is not None:
        snap = dict(attempt.get("sections") or {})
        snap_weights = {k: float((v or {}).get("weight") or 0) for k, v in snap.items()}
        payload = _course_completion_payload(
            attempt=attempt, attempts=attempts, cfg=cfg, required=required,
            results=snap, weights=snap_weights, passed_before=already_passed,
            completion_mode=completion_mode,
        )
        recorded_action = _recorded_next_action(attempt, cfg["pass_pct"])
        passed_settled = (
            completion_mode == COURSE_COMPLETION_MASTERY
            and (already_passed or recorded_action == "passed")
        )
        single_settled = (
            completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
            and recorded_action == "completed"
        )
        pct_val = float(payload["pct"]) if payload.get("pct") is not None else None
        return CourseCompletionDecision(
            complete=bool(payload.get("completed")), already_settled=True, needs_write=False,
            should_submit=(single_settled or passed_settled), passed=(already_passed or passed_settled),
            already_passed=already_passed, waiting_for_quiz=False,
            attempt=attempt, attempts=attempts, snapshot=snap, weights=snap_weights,
            pct=pct_val, next_action=recorded_action,
            artifact_kind=artifact_kind, artifact_id=artifact_id,
            completed_at=attempt.get("at"), completion_mode=completion_mode,
            patch=None, payload=payload,
        )

    weights = _course_section_weights(assignment, required)
    snapshot: dict[str, dict] = {}
    for name in required:
        if name in results:
            snapshot[name] = {**results[name], "weight": weights[name]}
    complete = bool(required) and all(name in snapshot for name in required)
    attempt["sections"] = snapshot
    attempt["completed"] = complete
    if complete:
        pct = round(sum(float(snapshot[name]["pct"]) * weights[name] / 100 for name in required), 1)
        attempt["pct"] = pct
        attempt["at"] = now_iso
        attempt["duration_sec"] = sum(int(snapshot[name].get("duration_sec") or 0) for name in required)
        attempt["next_action"] = (
            "completed"
            if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
            else course_mastery_next_action(pct, cfg["pass_pct"], snapshot)
        )
    else:
        pct = None
        attempt["pct"] = None
        attempt["at"] = None
        attempt["duration_sec"] = sum(int(v.get("duration_sec") or 0) for v in snapshot.values())
        attempt.pop("next_action", None)

    next_mastery = {**mastery, "threshold": cfg["pass_pct"], "attempts": attempts}
    if complete:
        next_mastery["section_attempt_pending"] = False
    stamp = now_iso or _now()
    patch: dict = {
        "mastery": next_mastery,
        "updated_at": stamp,
    }
    if complete and not already_passed:
        patch["score"] = attempt["pct"]
        if attempt["next_action"] == "passed":
            patch["passed_at"] = attempt["at"]

    passed = already_passed or (complete and attempt.get("next_action") == "passed")
    terminal_single_attempt = bool(
        complete
        and completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
        and attempt.get("next_action") == "completed"
    )
    payload = _course_completion_payload(
        attempt=attempt, attempts=attempts, cfg=cfg, required=required,
        results=snapshot, weights=weights, passed_before=already_passed,
        completion_mode=completion_mode,
    )
    return CourseCompletionDecision(
        complete=complete, already_settled=False, needs_write=True,
        should_submit=(passed or terminal_single_attempt), passed=passed,
        already_passed=already_passed, waiting_for_quiz=False,
        attempt=attempt, attempts=attempts, snapshot=snapshot, weights=weights,
        pct=pct, next_action=attempt.get("next_action"),
        artifact_kind=artifact_kind, artifact_id=artifact_id,
        completed_at=attempt.get("at"), completion_mode=completion_mode,
        patch=patch, payload=payload,
    )


def refresh_course_completion(
    *, user_id: str, bank_id: str, item_id: str,
    assignment_id: str | None = None,
) -> dict:
    """Cập nhật checklist; chỉ kết luận và thu bài khi mọi phần đã hoàn thành."""
    for _cas in range(3):
        try:
            item_rows = (supabase_admin.table("class_assignment_items")
                         .select("id, assignment_id, passed_at, submitted_at, score, mastery, updated_at")
                         .eq("id", item_id).limit(1).execute().data) or []
            if not item_rows:
                raise HTTPException(404, "Không tìm thấy mục bài giao")
            item = item_rows[0]
            resolved_assignment_id = item.get("assignment_id") or assignment_id
            if not resolved_assignment_id:
                raise HTTPException(500, "Mục bài giao thiếu assignment_id")
            assignment_rows = (supabase_admin.table("class_assignments")
                               .select("id, content_config")
                               .eq("id", resolved_assignment_id).limit(1)
                               .execute().data) or []
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] read course completion ledger failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi đọc sổ hoàn thành. Vui lòng thử lại.") from None

        assignment = assignment_rows[0] if assignment_rows else {}
        mastery = dict(item.get("mastery") or {})
        attempts = list(mastery.get("attempts") or [])
        attempt_no = course_section_attempt_no(item)
        attempt = attempts[-1] if attempts else None
        if (mastery.get("section_attempt_pending") is True
                and (not attempt or int(attempt.get("attempt_no") or 0) != attempt_no)):
            attempt = None
        required, results, artifacts = _course_completion_evidence(
            bank_id=bank_id, item_id=item_id, user_id=user_id, attempt=attempt,
            assignment=assignment, attempt_no=attempt_no,
        )
        decision = compute_course_completion(
            item=item, assignment=assignment, required=required,
            results=results, artifacts=artifacts, attempt_no=attempt_no,
            now_iso=_now(),
        )
        if decision.waiting_for_quiz:
            return decision.payload
        if decision.already_settled:
            if decision.should_submit and not item.get("submitted_at"):
                if decision.artifact_id:
                    _ensure_course_result_receipt(
                        item,
                        artifact_kind=decision.artifact_kind or "course_writing",
                        artifact_id=decision.artifact_id,
                        score=decision.pct,
                        now=_parse_aware_dt(decision.completed_at),
                        error_message="Kết quả đã chấm nhưng chưa thu được bài; hãy thử lại",
                    )
                elif "quiz" in required or "writing" in required:
                    logger.warning(
                        "[quiz] settled course item=%s requires quiz/writing but lacks artifact_id; skipping receipt repair",
                        item_id,
                    )
            return decision.payload

        try:
            q = (supabase_admin.table("class_assignment_items")
                 .update(decision.patch).eq("id", item_id))
            if item.get("updated_at") is not None:
                q = q.eq("updated_at", item["updated_at"])
            changed = q.execute().data or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] write course completion ledger failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi ghi sổ hoàn thành. Vui lòng thử lại.") from None
        if not changed:
            continue

        if (decision.should_submit
                and not item.get("submitted_at")
                and (decision.artifact_id or "quiz" in required or "writing" in required)):
            if not decision.artifact_id or not mark_item_submitted(
                supabase_admin, item_id=item_id,
                artifact_kind=decision.artifact_kind or "course_writing",
                artifact_id=decision.artifact_id, score=float(decision.pct),
                now=_parse_aware_dt(decision.completed_at),
            ):
                check = (supabase_admin.table("class_assignment_items")
                         .select("submitted_at").eq("id", item_id).limit(1)
                         .execute().data) or []
                if not check or not check[0].get("submitted_at"):
                    raise HTTPException(500, "Đã tính điểm nhưng chưa thu được bài; hãy thử lại")
        return decision.payload
    raise HTTPException(500, "Sổ hoàn thành đang bị ghi tranh chấp — thử lại")


def _lab_revision_done(sub: dict | None) -> bool:
    items = (sub or {}).get("items") or []
    return bool(items) and all("revision" in i for i in items)


def _lab_segments(q: dict) -> dict:
    seg = q.get("segments")
    lab = seg.get("sentence_lab") if isinstance(seg, dict) else None
    return lab if isinstance(lab, dict) else {}


# Khóa chỉ dành cho máy chủ trong bản chụp lượt nộp (dấu vân tay khóa chấm).
_LAB_SERVER_ONLY = frozenset({"key_sha"})


def _lab_public_items(items: list, *, reveal: bool) -> list:
    """Bản chụp trả cho học viên. Đáp án tham khảo (`explain`) chỉ đi kèm khi
    lượt sửa đã chốt — trước đó học viên còn phải tự viết lại."""
    hidden = _LAB_SERVER_ONLY if reveal else _LAB_SERVER_ONLY | {"explain"}
    return [{k: v for k, v in (i or {}).items() if k not in hidden} for i in items]


def _writing_row_is_broken(sub) -> bool:
    """Dòng nộp này có phải một lượt bị MÁY CHỦ làm hỏng không?

    Chỉ MỘT câu `ok=None` cũng nghĩa là bản chấm chưa hoàn tất. Nếu coi một mẻ
    3 câu thành công là đủ để chốt mẻ 12 câu hỏng, trang sẽ khoá bài và ghi
    3/15 như thể đó là năng lực của học viên.

    Ba nơi phải nói cùng một câu, nếu không đường chấm lại có mà không tới
    được: `course_writing_state` (trang khoá khung viết), `save_course_writing_
    draft` (chặn lưu nháp), và `submit_course_writing` (nhận chấm lại). Bản
    trước chỉ sửa nơi thứ ba, nên sau khi tải lại trang em ấy vẫn bị khoá
    (codex #971).
    """
    items = (sub or {}).get("items") or []
    return bool(items) and any(i.get("ok") is None for i in items)


_REPORT_PAGE = 1000
_REPORT_IDS = 100


def _report_pages(table: str, cols: str, shape, *, order: str = "id", db=None):
    """Đọc hết bảng theo trang. Trả về danh sách đầy đủ.

    `db` để nơi gọi chỉ ra ĐÚNG client nó đang dùng. Mặc định lấy client toàn
    cục của module này — nhưng một hàm nhận `db` để GHI mà lại ĐỌC bằng client
    toàn cục thì hai nửa của cùng một việc chạy trên hai kết nối, và một chốt
    thử patch client của router sẽ lặng lẽ gọi ra Supabase thật (codex vòng 5).

    `range()` KHÔNG ĐI MỘT MÌNH được: không có `ORDER BY` thì Postgres không hứa
    hẹn gì về thứ tự giữa hai truy vấn, nên trang thứ hai không neo vào trang
    thứ nhất — dòng bị lặp hoặc bị bỏ, và báo cáo vẫn trông đầy đủ. Một lớp 30
    em × 100 câu vượt 1000 dòng dễ dàng (codex PR 945).
    """
    out: list[dict] = []
    start = 0
    while True:
        rows = (shape((db or supabase_admin).table(table).select(cols))
                .order(order)
                .range(start, start + _REPORT_PAGE - 1).execute().data) or []
        out.extend(rows)
        if len(rows) < _REPORT_PAGE:
            return out
        start += _REPORT_PAGE
