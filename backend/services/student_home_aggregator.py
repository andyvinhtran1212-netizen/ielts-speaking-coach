"""services/student_home_aggregator.py — multi-skill student homepage payload.

Sprint 5.1 introduces /pages/home.html as the post-login landing for students.
Unlike the Speaking-only dashboard payload (services/dashboard_aggregator.py),
this aggregator stitches across every skill the student has access to —
Writing, Speaking, Grammar, Vocabulary, Reading, Listening.

Tables touched (verified 2026-06-26 against migrations/):
    - sessions               (Speaking — started_at, overall_band, status)
    - writing_essays         (Writing — created_at, status, joined via
                              students.user_id)
    - article_views          (Grammar — last_viewed_at, article_slug)
    - user_vocabulary        (Vocabulary — created_at, is_archived,
                              is_skipped). Sprint 10.6 dropped
                              user_vocabulary.mastery_status — mastery
                              now derives from flashcard_reviews.
    - flashcard_reviews      (Vocabulary — next_review_at, due count)
    - reading_test_attempts  (Reading — submitted_at, band_estimate, status)
    - listening_attempts     (Listening exercises — created_at, count;
                              migration 056)
    - listening_test_attempts (Listening full-tests — submitted_at,
                              band_estimate, status; migration 068)

Resilience:
    Each skill's sub-builder is wrapped in try/except. A failure in one
    skill (e.g. Grammar query times out) downgrades that card to a
    `degraded: true` flag with the rest of the payload still rendering.
    Mirrors the dashboard_aggregator.py pattern.

Auth:
    Caller passes ``supabase_admin`` (service-role client). This mirrors
    routers/writing_student.py — student tables span auth.users + the
    `students` mapping table, and a JWT-scoped client cannot resolve the
    cross-table joins under RLS. We compensate with explicit
    user_id / student_id filters on every query (defense-in-depth).
"""

from __future__ import annotations

import asyncio
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional
from services.flashcard_due import count_due_vocab
from urllib.parse import urlencode

from config import settings
from services import study_day

logger = logging.getLogger(__name__)


def get_home_summary(
    sb, user_id: str, *, name: str, email: str, account_name: str = "",
) -> Dict[str, Any]:
    """Build the multi-skill homepage payload for a single student.

    `sb` here is supabase_admin (service-role) — see module docstring for
    why we don't use the JWT-scoped client. `user_id` filters everything;
    `name` / `email` come from the auth layer (we don't re-fetch them).
    """
    results: Dict[str, Any] = {}
    for key, build in _section_builders(user_id, account_name).items():
        try:
            results[key] = build(sb)
        except Exception as e:
            results[key] = e
    return _assemble_home_summary(results, name=name, email=email)


async def get_home_summary_concurrent(
    make_sb: Callable[[], Any], user_id: str, *, name: str, email: str,
    account_name: str = "",
) -> Dict[str, Any]:
    """Concurrent :func:`get_home_summary` for ``GET /api/student/home-summary``
    (PC-J05 D1b), following ``dashboard_aggregator.get_dashboard_payload_concurrent``.

    The seven sections are independent, so each runs in its own worker thread
    and the wall time becomes the slowest section instead of the sum of ~16
    sequential round-trips held on the event loop. ``make_sb()`` is called
    INSIDE the worker thread and must return a client owned by that thread
    (``database.thread_supabase_admin``) — the sync client is not thread-safe
    to share. Same payload, same per-section ``_errors`` degradation.
    """
    builders = _section_builders(user_id, account_name)
    outcomes = await asyncio.gather(
        *(asyncio.to_thread(lambda build=build: build(make_sb()))
          for build in builders.values()),
        return_exceptions=True,
    )
    for outcome in outcomes:
        if isinstance(outcome, BaseException) and not isinstance(outcome, Exception):
            raise outcome  # e.g. cancellation: the sequential builder never caught these
    return _assemble_home_summary(dict(zip(builders, outcomes)), name=name, email=email)


def _section_builders(user_id: str, account_name: str) -> Dict[str, Callable[[Any], Any]]:
    """Section key → builder(sb), in payload/_errors order."""
    return {
        "speaking": lambda sb: _build_speaking(sb, user_id),
        "writing": lambda sb: _build_writing(sb, user_id, account_name),
        "grammar": lambda sb: _build_grammar(sb, user_id),
        "vocabulary": lambda sb: _build_vocabulary(sb, user_id),
        "reading": lambda sb: _build_reading(sb, user_id),
        "listening": lambda sb: _build_listening(sb, user_id),
        "streak": lambda sb: _build_streak(sb, user_id),
    }


# Section → (totals key, field of the section result); None = no total.
_SKILL_TOTALS = {
    "speaking": ("speaking_sessions", "sessions_count"),
    "writing": ("writing_essays", "essays_count"),
    "grammar": ("grammar_lessons_viewed", "lessons_viewed"),
    "vocabulary": ("vocab_words_learned", "words_learned"),
    "reading": None,
    "listening": None,
}


def _assemble_home_summary(
    results: Dict[str, Any], *, name: str, email: str,
) -> Dict[str, Any]:
    """Fold per-section results (value or the Exception it raised) into the
    payload. A failed section keeps its empty default and lands in `_errors`."""
    payload: Dict[str, Any] = {
        "student": {"name": name, "email": email},
        "streak": {"current_days": 0, "longest_days": 0},
        "totals": {
            "speaking_sessions": 0,
            "writing_essays": 0,
            "grammar_lessons_viewed": 0,
            "vocab_words_learned": 0,
        },
        "skills": {
            "writing": _empty_skill(),
            "speaking": _empty_skill(),
            "grammar": _empty_skill(),
            "vocabulary": _empty_skill(),
            "reading": _empty_skill(),
            "listening": _empty_skill(),
        },
    }
    errors: Dict[str, str] = {}

    for key, value in results.items():
        if isinstance(value, Exception):
            errors[key] = _short_error(value)
            continue
        try:
            if key == "streak":
                payload["streak"] = value
                continue
            payload["skills"][key] = value
            totals = _SKILL_TOTALS[key]
            if totals is not None:
                payload["totals"][totals[0]] = value[totals[1]]
        except Exception as e:
            errors[key] = _short_error(e)

    if errors:
        payload["_errors"] = errors

    return payload


# ── Per-skill builders ───────────────────────────────────────────────


def _empty_skill() -> Dict[str, Any]:
    """Default shape — every active skill card has at minimum these keys.
    Individual builders extend this with skill-specific metrics."""
    return {
        "status": "active",
        "last_activity_at": None,
        "primary_cta": None,
        "primary_cta_url": None,
    }


def _parse_iso_dt(value: Any) -> Optional[datetime]:
    if not value or not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed


def _is_resumable_speaking_session(row: Dict[str, Any], now: datetime) -> bool:
    if row.get("status") != "in_progress" or not row.get("id") or row.get("sitting_id"):
        return False
    expires_raw = row.get("resume_expires_at")
    if expires_raw is not None:
        expires_at = _parse_iso_dt(expires_raw)
        return expires_at is not None and expires_at > now
    started_at = _parse_iso_dt(row.get("started_at"))
    return started_at is not None and started_at > now - timedelta(hours=24)


def _is_viewable_completed_speaking_session(row: Dict[str, Any]) -> bool:
    if row.get("status") != "completed" or not row.get("id") or row.get("sitting_id"):
        return False
    # `test_full` sessions without `overall_band` are still pending aggregation.
    if row.get("mode") == "test_full" and row.get("overall_band") is None:
        return False
    return True


def _build_speaking(sb, user_id: str) -> Dict[str, Any]:
    from services.speaking_session_links import (
        learner_speaking_summary,
        resolve_complete_full_test_p1_map,
        resolve_speaking_completed_target,
    )

    sessions_res = (
        sb.table("sessions")
        .select(
            "id, started_at, overall_band, status, mode, part, sitting_id, full_test_attempt_id, resume_expires_at",
            count="exact",
        )
        .eq("user_id", user_id)
        .order("started_at", desc=True)
        .limit(1)
        .execute()
    )
    rows = sessions_res.data or []
    total = sessions_res.count if sessions_res.count is not None else len(rows)

    latest = rows[0] if rows else None
    last_activity: Optional[str] = latest.get("started_at") if latest else None

    now = datetime.now(timezone.utc)
    latest_resumable = bool(latest and _is_resumable_speaking_session(latest, now))
    if latest_resumable and latest.get("mode") == "test_full" and latest.get("full_test_attempt_id"):
        from services.student_today import full_test_resume_groups

        attempt_id = str(latest["full_test_attempt_id"])
        try:
            groups = full_test_resume_groups(sb, user_id, [attempt_id], now)
            latest_resumable = groups.get(attempt_id) is not None
        except Exception as exc:  # noqa: BLE001 — the rest of the Speaking card stays usable
            logger.warning("[home] Full Test resume lookup failed: %s", type(exc).__name__)
            latest_resumable = False
    latest_completed_viewable = bool(
        latest and _is_viewable_completed_speaking_session(latest)
    )

    # Canonical Speaking attempt count + latest band shared with /sessions/stats
    # and /progress (SPK-FULLTEST-ONE-NUMBER-1 / D-518). `primary_cta` still
    # checks `total` (whether any session exists) rather than completed count.
    speaking_summary = learner_speaking_summary(sb, user_id)
    last_band: Optional[float] = speaking_summary["latest_band"]
    sessions_count: int = int(speaking_summary["attempts_count"])

    # For the quick CTA link, filter out mock sitting rows BEFORE limit(1) so
    # an older completed self-practice session still surfaces even when the most
    # recent graded session belongs to a sealed 4-skill mock sitting.
    fallback_completed_row: Optional[Dict[str, Any]] = None
    if not latest_resumable and not latest_completed_viewable:
        fallback_res = (
            sb.table("sessions")
            .select("id, mode, part, full_test_attempt_id")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .is_("sitting_id", "null")
            .not_.is_("overall_band", "null")
            .order("started_at", desc=True)
            .limit(1)
            .execute()
        )
        fallback_rows = fallback_res.data or []
        if fallback_rows:
            fallback_completed_row = fallback_rows[0]

    last_session_id: Optional[str] = None
    last_session_status: Optional[str] = None
    last_session_url: Optional[str] = None
    if latest and latest_resumable:
        last_session_id = str(latest["id"])
        last_session_status = "in_progress"
        last_session_url = f"/practice/session?{urlencode({'session_id': last_session_id})}"
    else:
        chosen_completed = (
            latest if latest and latest_completed_viewable
            else fallback_completed_row if fallback_completed_row and fallback_completed_row.get("id")
            else None
        )
        if chosen_completed:
            complete_p1_by_attempt: Dict[str, str] = {}
            if chosen_completed.get("mode") == "test_full" and chosen_completed.get("full_test_attempt_id"):
                try:
                    complete_p1_by_attempt = resolve_complete_full_test_p1_map(
                        sb, user_id, [chosen_completed],
                    )
                except Exception:
                    complete_p1_by_attempt = {}
            last_session_id, last_session_url = resolve_speaking_completed_target(
                chosen_completed, complete_p1_by_attempt,
            )
            last_session_status = "completed"

    return {
        "status": "active",
        "last_activity_at": last_activity,
        "last_band": float(last_band) if last_band is not None else None,
        "sessions_count": sessions_count,
        "last_session_id": last_session_id,
        "last_session_status": last_session_status,
        "last_session_url": last_session_url,
        "primary_cta": "Luyện tiếp" if total else "Bắt đầu luyện",
        # cutover /speaking 2026-08-05 — canonical là route Next. Backend CŨNG
        # sinh điều hướng: `home.js`/`home-behavior.tsx` đưa người dùng đi bằng
        # ĐÚNG giá trị này khi họ bấm thẻ Speaking ở trang chủ (bài học review
        # #916 ở cutover /grammar). Quét mỗi frontend là bỏ lọt một luồng chính.
        "primary_cta_url": "/speaking",
    }


def _build_writing(sb, user_id: str, account_name: str = "") -> Dict[str, Any]:
    """Writing aggregates require a `students` row. Students who haven't
    been linked yet (no admin-created students record) get an empty
    writing card — not a 500. Mirrors writing_student.get_current_student
    semantics but degrades gracefully here."""
    from services.student_service import choose_linked_student

    student_res = (
        sb.table("students")
        .select("id, full_name, cohort_id, updated_at")
        .eq("user_id", user_id)
        .order("updated_at", desc=True)
        .limit(20)
        .execute()
    )
    student = choose_linked_student(student_res.data or [], account_name)
    if not student:
        return {
            "status": "active",
            "last_activity_at": None,
            "last_band": None,
            "essays_count": 0,
            "essays_in_progress": 0,
            "primary_cta": "Nộp bài viết mới",
            "primary_cta_url": "/writing/dashboard",
        }

    student_id = student["id"]

    from services.writing_self_practice import (
        apply_committed_essay_filter,
        filter_committed_essays,
        run_committed_essay_filtered,
    )

    essays_res = run_committed_essay_filtered(
        lambda extra, flt: (
            apply_committed_essay_filter(
                sb.table("writing_essays")
                .select(f"id, created_at, status, student_first_viewed_at{extra}", count="exact")
                .eq("student_id", student_id)
                .is_("deleted_at", "null"),          # exclude soft-deleted from home counts
                flt,
            )
            .order("created_at", desc=True)
            .limit(50)
            .execute()
        )
    )
    rows = filter_committed_essays(essays_res.data or [])
    total = essays_res.count if essays_res.count is not None else len(rows)

    # R2b — "N bài mới": delivered essays the student hasn't opened/exported yet
    # (deleted already excluded by the filter above).
    new_feedback = sum(
        1 for r in rows
        if r.get("status") == "delivered" and r.get("student_first_viewed_at") is None
    )

    # "in progress" = anything that hasn't been delivered to the student yet
    # (pending/grading/graded/reviewed). 'failed' is excluded — those need
    # admin re-submission, not student attention.
    in_progress_states = {"pending", "grading", "graded", "reviewed"}
    in_progress = sum(1 for r in rows if r.get("status") in in_progress_states)

    last_activity = rows[0].get("created_at") if rows else None

    # Latest delivered band (from writing_feedback). One join — minor cost,
    # avoids a misleading band from a non-delivered draft.
    last_band: Optional[float] = None
    try:
        delivered_res = run_committed_essay_filtered(
            lambda extra, flt: (
                apply_committed_essay_filter(
                    sb.table("writing_essays")
                    .select(f"id, hide_subbands{extra}")
                    .eq("student_id", student_id)
                    .eq("status", "delivered")
                    .is_("deleted_at", "null"),          # exclude soft-deleted
                    flt,
                )
                .order("created_at", desc=True)
                .limit(1)
                .execute()
            )
        )
        delivered_rows = filter_committed_essays(delivered_res.data or [])
        # Fail-closed (#526): if the latest delivered essay hides scores (or the
        # flag is missing/null), return last_band=None without falling back to an older essay.
        if delivered_rows and delivered_rows[0].get("hide_subbands") is False:
            essay_id = delivered_rows[0]["id"]
            fb_res = (
                sb.table("writing_feedback_current")   # GV-1a: current version
                .select("overall_band_score")
                .eq("essay_id", essay_id)
                .limit(1)
                .execute()
            )
            fb_rows = fb_res.data or []
            if fb_rows and fb_rows[0].get("overall_band_score") is not None:
                last_band = float(fb_rows[0]["overall_band_score"])
    except Exception as e:
        # writing_feedback may not exist on every project — degrade silently.
        logger.debug("writing band lookup failed: %s", _short_error(e))

    return {
        "status": "active",
        "last_activity_at": last_activity,
        "last_band": last_band,
        "essays_count": int(total),
        "essays_in_progress": in_progress,
        "new_feedback_count": new_feedback,
        "primary_cta": "Nộp bài viết mới",
        "primary_cta_url": "/writing/dashboard",
    }


def _live_grammar_slugs() -> Optional[set]:
    """Slugs the Grammar Wiki currently serves.

    ``article_views`` is unique per (user, slug) but keeps rows after an
    article is retired. Counting those rows makes "bài đã xem" larger than
    the catalogue the card describes.
    """
    try:
        from services.grammar_content import grammar_service
        return set(grammar_service.articles_by_slug)
    except Exception as exc:
        logger.debug("grammar catalogue unavailable: %s", _short_error(exc))
        return None


def _build_grammar(sb, user_id: str) -> Dict[str, Any]:
    slugs = _live_grammar_slugs()
    query = (
        sb.table("article_views")
        .select("article_slug, last_viewed_at", count="exact")
        .eq("user_id", user_id)
    )
    if slugs:
        query = query.in_("article_slug", sorted(slugs))
    if slugs is not None and not slugs:
        rows: list = []
        total = 0
    else:
        res = (
            query.order("last_viewed_at", desc=True)
            .limit(1)
            .execute()
        )
        rows = res.data or []
        total = res.count if res.count is not None else len(rows)
    last_activity = rows[0].get("last_viewed_at") if rows else None

    payload: Dict[str, Any] = {
        "status": "active",
        "last_activity_at": last_activity,
        "lessons_viewed": int(total),
        "primary_cta": "Xem bài học",
        # [cutover /grammar 2026-08-03] route canonical. Thẻ Grammar ở trang
        # chủ học viên điều hướng bằng ĐÚNG giá trị này (home.js:277-287),
        # nên để nguyên bản legacy là một luồng chính vẫn mở trang cũ.
        "primary_cta_url": "/grammar",
    }
    if slugs is not None:
        payload["catalogue_total"] = len(slugs)
    return payload


_QUIZ_PAGE = 1000


def _vocab_quiz_progress(sb, user_id: str) -> Dict[str, Any]:
    """The learner's Quick-Check progress on the VOCAB banks.

    Audit 2026-07-28: the Vocabulary card counted ONLY `user_vocabulary` — the
    personal auto-discovery wallet, which is gated behind a default-deny feature
    flag. Measured on prod: 13 learners had quiz-mastered words (up to 128 each),
    exactly 1 learner had any `user_vocabulary` row, and the two sets did NOT
    overlap — so every learner who actually practised read "Từ đã học: 0 từ".
    Quick-Check mastery is the same fact ("a word this learner has learned")
    stored in a different table, so it must feed the same number.

    Returns headword SETS (not counts) so the caller can union them with the
    wallet by lowercased headword instead of double-counting a word held in both.
    A word that lives in two lessons (28 of them do) is one word, hence the set.
    """
    empty = {"mastered": set(), "missed": set(), "sessions": 0}
    # NOT filtered by is_published (Codex review, PR #876). Publication controls
    # whether a learner can START a bank, not whether their past practice
    # happened — a word_stats row can only exist because the bank WAS playable.
    # Filtering here made the hub tile drop words the stats page still counted the
    # moment a bank was unpublished, reintroducing the very disagreement that
    # mastered_item_keys() exists to prevent. The other read path
    # (_bank_ids_for_skill) scopes by skill_area only, and this now matches it.
    bank_ids = [
        r["id"] for r in (
            sb.table("quiz_banks").select("id")
            .eq("skill_area", "vocab").execute()
        ).data or [] if r.get("id")
    ]
    if not bank_ids:
        return empty

    # ONE definition of "distinct mastered words", shared with the stats page —
    # otherwise the two screens report different totals for the same learner.
    from services.quiz_service import mastered_item_keys
    mastered = mastered_item_keys(sb, user_id, bank_ids)

    # Paged: a learner's word_stats rows can exceed the PostgREST page cap once
    # several banks are in progress, and a bare select would silently truncate.
    missed: set[str] = set()
    start = 0
    while True:
        rows = (
            sb.table("quiz_word_stats")
            .select("item_key, wrong_count")
            .eq("user_id", user_id).in_("bank_id", bank_ids)
            .order("item_key").order("id").range(start, start + _QUIZ_PAGE - 1).execute()
        ).data or []
        for r in rows:
            key = (r.get("item_key") or "").strip().lower()
            if key and int(r.get("wrong_count") or 0) > 0:
                missed.add(key)
        if len(rows) < _QUIZ_PAGE:
            break
        start += _QUIZ_PAGE

    # Only FINISHED sessions count: start_session inserts a row the moment the
    # quiz page opens, so unfinished rows (36% of them on prod) would inflate this.
    sess = (
        sb.table("quiz_sessions").select("id", count="exact")
        .eq("user_id", user_id).in_("bank_id", bank_ids)
        .not_.is_("ended_at", "null").limit(1).execute()
    )
    return {
        "mastered": mastered,
        "missed": missed,
        "sessions": int(sess.count or 0),
    }


def _build_vocabulary(sb, user_id: str) -> Dict[str, Any]:
    """`words_learned` excludes archived + skipped rows (the active wallet);
    `flashcards_due` is the SRS queue at "now". Both queries are cheap —
    indexed on (user_id, ...)."""
    # Sprint 5.2.1 hotfix — docstring says "excludes archived + skipped"
    # but pre-5.2.1 the query only filtered is_archived. Skipped rows
    # were leaking into words_learned and inflating the homepage count.
    # The is_skipped column ships with migration 030; treating a NULL
    # value (older rows) as not-skipped is the safe default — those
    # rows predate the soft-skip feature anyway.
    words_res = (
        sb.table("user_vocabulary")
        .select("id, headword, created_at", count="exact")
        .eq("user_id", user_id)
        .eq("is_archived", False)
        .eq("is_skipped", False)
        .eq("is_pending", False)  # Sprint 10.4
        .order("created_at", desc=True)
        .limit(_QUIZ_PAGE)
        .execute()
    )
    word_rows = words_res.data or []
    wallet_count = words_res.count if words_res.count is not None else len(word_rows)
    last_activity = word_rows[0].get("created_at") if word_rows else None
    wallet_headwords = {
        (r.get("headword") or "").strip().lower() for r in word_rows
    } - {""}

    # Quick-Check mastery is the OTHER half of "words this learner has learned"
    # (audit 2026-07-28 — see _vocab_quiz_progress). Union by headword so a word
    # held in both the wallet and a lesson bank is counted once. Best-effort: a
    # quiz-side failure must not blank the wallet number that already worked.
    unavailable: list[str] = []
    quiz = {"mastered": set(), "missed": set(), "sessions": 0}
    quiz_failed = False
    try:
        quiz = _vocab_quiz_progress(sb, user_id)
    except Exception as e:
        quiz_failed = True
        unavailable.append("quiz_sessions")
        logger.debug("vocab quiz progress failed: %s", _short_error(e))
    # The wallet page cap only matters when a learner exceeds it; past that point
    # fall back to the raw count (the union can only under-report by the overlap,
    # which is empty in practice) so the number never SHRINKS.
    words_learned = (
        len(wallet_headwords | quiz["mastered"])
        if wallet_count <= len(word_rows)
        else int(wallet_count) + len(quiz["mastered"] - wallet_headwords)
    )

    due_count: int | None = 0
    try:
        due_count = count_due_vocab(sb, user_id)
    except Exception as e:
        due_count = None
        unavailable.append("flashcards_due")
        logger.warning("flashcards due-count failed: %s", _short_error(e))

    # Both branches point at the canonical Next.js Vocabulary hub. The hash
    # deep-links into the right tab: due cards open Flashcards, otherwise the
    # learner lands on the topic browser.
    return {
        "status": "active",
        "last_activity_at": last_activity,
        "words_learned": int(words_learned),
        "flashcards_due": due_count,
        # `words_learned` is now a UNION of two different sources, so consumers
        # can no longer describe it as one of them — the home card called any
        # nonzero value "Wallet từ vựng cá nhân" and would have claimed an empty
        # wallet held words (Codex review, PR #876). Both sides are exposed so a
        # caller can label the number it actually shows.
        "wallet_words": int(wallet_count),
        # Quick-Check facets — the Vocabulary hub renders these instead of the
        # flashcard-only tiles, which read 0 / "—" for every learner without the
        # (default-deny) flashcard flag.
        "quiz_words_mastered": None if quiz_failed else len(quiz["mastered"]),
        "quiz_words_missed": None if quiz_failed else len(quiz["missed"]),
        "quiz_sessions": None if quiz_failed else int(quiz["sessions"]),
        "unavailable": unavailable,
        "primary_cta": "Ôn flashcard" if due_count else "Xem từ vựng",
        "primary_cta_url": (
            "/vocabulary/hub#flashcards" if due_count
            else "/vocabulary/hub#vocab-topics"   # #my-vocab surface removed
        ),
    }


def _banded_tests_count(sb, table: str, user_id: str) -> int:
    """Submitted self-practice tests (no mock sitting) that carry a
    band_estimate. Only full 40-question tests get one (`band_for` in
    reading/listening_test_grader), so this is the number of tests the Home
    card's band can honestly be based on."""
    res = (
        sb.table(table)
        .select("id", count="exact")
        .eq("user_id", user_id)
        .eq("status", "submitted")
        # Mock-exam sittings share these tables; their bands stay off Home.
        .is_("sitting_id", "null")
        .not_.is_("band_estimate", "null")
        .limit(1)
        .execute()
    )
    return int(res.count if res.count is not None else len(res.data or []))


def _band_readiness(banded: int) -> Dict[str, Any]:
    # Floor of 1: a misconfigured 0 must never show a band from zero tests.
    return {
        "banded_tests_count": banded,
        "band_ready": banded >= max(1, int(settings.HOME_SKILL_BAND_MIN_FULL_TESTS)),
    }


def _visible_latest_band(sb, skill: str, row: Dict[str, Any]) -> Any:
    """Return the latest attempt's band only if it is reviewable; never fall back."""
    band = row.get("band_estimate")
    if band is None:
        return None
    tid = str(row.get("test_id") or "").strip()
    aid = str(row.get("id") or "").strip()
    if not tid or not aid:
        return band
    from services.library_attempt_visibility import select_reviewable_attempt_ids

    # Query above already filters sitting_id IS NULL, so no mock sitting rows need loading.
    reviewable = select_reviewable_attempt_ids(
        {tid: [((0.0, 0.0, 0), row)]},
        skill=skill,
        db=sb,
        sittings_by_id={},
    )
    return band if aid in reviewable else None


def _build_reading(sb, user_id: str) -> Dict[str, Any]:
    res = (
        sb.table("reading_test_attempts")
        .select("id, test_id, class_assignment_item_id, submitted_at, band_estimate", count="exact")
        .eq("user_id", user_id)
        .eq("status", "submitted")
        .is_("sitting_id", "null")   # never a (possibly sealed) mock sitting
        .order("submitted_at", desc=True)
        .limit(1)
        .execute()
    )
    rows = res.data or []
    total = res.count if res.count is not None else len(rows)
    last_activity = rows[0].get("submitted_at") if rows else None
    last_band = _visible_latest_band(sb, "reading", rows[0]) if rows else None

    return {
        "status": "active",
        "last_activity_at": last_activity,
        "last_band": float(last_band) if last_band is not None else None,
        "attempts_count": int(total),
        **_band_readiness(_banded_tests_count(sb, "reading_test_attempts", user_id)),
        "primary_cta": "Đọc tiếp" if total else "Bắt đầu luyện đọc",
        "primary_cta_url": "/reading/test",
    }


def _build_listening(sb, user_id: str) -> Dict[str, Any]:
    # Cambridge IELTS full-test attempts (migration 068). These carry a
    # band_estimate and are the promoted entry point on /pages/listening.html.
    test_res = (
        sb.table("listening_test_attempts")
        .select("id, test_id, class_assignment_item_id, submitted_at, band_estimate", count="exact")
        .eq("user_id", user_id)
        .eq("status", "submitted")
        .is_("sitting_id", "null")   # never a (possibly sealed) mock sitting
        .order("submitted_at", desc=True)
        .limit(1)
        .execute()
    )
    test_rows = test_res.data or []
    tests_total = test_res.count if test_res.count is not None else len(test_rows)
    last_test_at = test_rows[0].get("submitted_at") if test_rows else None
    last_band = _visible_latest_band(sb, "listening", test_rows[0]) if test_rows else None

    # Per-exercise attempts (migration 056 — dictation, MCQ, etc.)
    exercise_res = (
        sb.table("listening_attempts")
        .select("created_at", count="exact")
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(1)
        .execute()
    )
    exercise_rows = exercise_res.data or []
    exercises_total = exercise_res.count if exercise_res.count is not None else len(exercise_rows)
    last_exercise_at = exercise_rows[0].get("created_at") if exercise_rows else None

    total = tests_total + exercises_total
    candidates = [t for t in (last_test_at, last_exercise_at) if t]
    last_activity = max(candidates) if candidates else None

    return {
        "status": "active",
        "last_activity_at": last_activity,
        "last_band": float(last_band) if last_band is not None else None,
        "attempts_count": int(total),
        **_band_readiness(_banded_tests_count(sb, "listening_test_attempts", user_id)),
        "primary_cta": "Nghe tiếp" if total else "Bắt đầu luyện nghe",
        "primary_cta_url": "/listening",
    }


# ── Streak (cross-skill) ─────────────────────────────────────────────


def _build_streak(sb, user_id: str) -> Dict[str, Any]:
    """Cross-skill Vietnam-day streak (00:00 Asia/Ho_Chi_Minh, 1-day yesterday grace)."""
    return study_day.streak_for_user(
        sb,
        user_id,
        now=datetime.now(timezone.utc),
        include_student_assignments=True,
    )


# ── Util ─────────────────────────────────────────────────────────────


def _short_error(e: Exception) -> str:
    msg = str(e) or e.__class__.__name__
    return msg[:200]
