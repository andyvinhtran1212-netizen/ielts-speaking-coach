"""Read + play + course-section read helpers split out of ``services/quiz_service`` (0076 T010)."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime, timezone

from fastapi import HTTPException

from database import supabase_admin
from services import grammar_quiz_session
from services.grammar_quiz_resolution import current_banks
from services.class_assignment_service import (
    assignment_timer_state,
    is_accepting_submissions,
    _at,
)
from services.class_archive_service import cohort_archived_error

from .grammar_labels import learner_item_labels
from ._common import (
    logger,
    _AUDIO_TOKEN,
    _STUDENT_BANK_COLUMNS,
    _STUDENT_BANK_FIELDS,
    _BANK_VERSION_EMBEDS,
    _word_cards_cache,
    _content_version,
    _bank_questions_for_play,
    _is_lesson_source,
    _course_listening_for_play,
    _course_reading_for_play,
    _bank_has_writing_for_play,
    _student_question,
    PASS_PCT_DEFAULT,
    RETAKE_SIZE_DEFAULT,
    NEAR_PASS_GAP,
    COURSE_COMPLETION_MASTERY,
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    course_completion_mode,
    mastery_config,
    near_pass_pct,
    mastery_next_action,
    _course_max_pct_after_quiz_retake,
    course_mastery_next_action,
    _course_retry_reason,
    _recorded_next_action,
    _course_attempt_history,
    _archived_cohort_rows,
    _course_archive_lane,
    archive_lane_refuses,
    _assignment_item_for,
    _assignment_item_for_review,
    course_returned_attempt_no,
    course_section_attempt_no,
    _course_rows_for_attempt,
    _ensure_timed_course_session,
    _COURSE_SECTION_LABELS,
    COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
    course_required_sections,
    refresh_course_completion,
)


# ── Read: list + serve banks ─────────────────────────────────────────

# Bài tập theo BUỔI HỌC của giáo trình. Khác mọi bank khác ở một điểm, và điểm
# ấy quyết định cả hai chốt dưới đây: nó KHÔNG phải nội dung học viên tự chọn mà
# làm. Nó nằm trong kho của giáo viên, và chỉ tới tay một em khi em đó ĐƯỢC GIAO.
COURSE_AREA = "course"


_SESSION_KINDS = {"run", "retake"}


# Một chặng của bài tập theo buổi = 10 câu trắc nghiệm. Con số này đã nằm rải
# rác ở cả hai phía (`STAGE` trong course-runner.js, phép `chia 10` trong
# `_course_stage_count`); nêu tên nó ở đây để chỗ mới khỏi thành bản sao thứ ba.
COURSE_STAGE_SIZE = 10


def single_attempt_answers_sealed(item: dict | None, assignment: dict | None) -> bool:
    """Keep keys hidden until a canonical one-sitting result is handed in."""
    if course_completion_mode(assignment) != COURSE_COMPLETION_SINGLE_ATTEMPT:
        return False
    item = item or {}
    attempts = ((item.get("mastery") or {}).get("attempts") or [])
    latest = (attempts[-1] if isinstance(attempts, list) and attempts
              and isinstance(attempts[-1], dict) else None)
    action = _recorded_next_action(
        latest, mastery_config(assignment)["pass_pct"],
    ) if latest else None
    return not bool(item.get("submitted_at") and action == "completed")


def course_assignment_action(
    item: dict | None,
    assignment: dict | None,
    *,
    now: datetime | None = None,
    writing_expected: bool | None = None,
    unrecorded_current_session: bool = False,
) -> str:
    """Return the learner action for one assigned course item.

    ``submitted_at`` records that a hand-in happened; it is not a permanent
    write lock. A completed-but-failed attempt may still require a short
    revision or a new full session, and an incomplete multi-section attempt may
    still owe Reading/Writing/Listening/Pronunciation. Extending ``due_at``
    must therefore reopen those actions without erasing the original hand-in.
    """
    item = item or {}
    assignment = assignment or {}
    single_attempt = (
        course_completion_mode(assignment) == COURSE_COMPLETION_SINGLE_ATTEMPT
    )
    # Legacy mixed banks could stamp ``passed_at`` after the quiz while the
    # separate writing hand-in was still absent. The class page already names
    # that state as awaiting Writing; do not turn the same row read-only here.
    pending_legacy_writing = bool(
        item.get("passed_at") and writing_expected is True
        and not item.get("submitted_at")
    )
    if item.get("passed_at") and not pending_legacy_writing:
        return "review"
    mastery = item.get("mastery") or {}
    attempts = mastery.get("attempts") or []
    latest = (attempts[-1]
              if isinstance(attempts, list) and attempts
              and isinstance(attempts[-1], dict) else None)
    latest_action = _recorded_next_action(
        latest, mastery_config(assignment)["pass_pct"],
    ) if latest else None
    returned_reopen = (
        course_returned_attempt_no(item) > 0
        and mastery.get("section_attempt_pending") is True
        and not item.get("submitted_at")
    )
    if single_attempt and latest_action in {"completed", "passed", "timed_out"} and not returned_reopen:
        return "review"
    # A timed Course assignment has a second canonical boundary independent of
    # the class due date.  Once it passes, a previously recorded retake/retry
    # entitlement is read-only: advertising it would offer a button whose
    # session-start request the server must reject.
    timer = assignment_timer_state(item, assignment, now=now)
    if timer.get("is_timed") and timer.get("is_expired"):
        # A terminal ledger row is persisted truth.  Without one, read-only is
        # still mandatory but calling the item "submitted" is false: the
        # background reaper is still responsible for its canonical timeout.
        # A retake/retry entitlement is only terminal when no newer entitled
        # session exists outside that ledger; such a session is the current
        # generation awaiting its own reaper verdict.
        if unrecorded_current_session:
            return "expired_pending"
        return ("review" if latest_action in {
            "passed", "retake", "retry_full", "timed_out",
        } else "expired_pending")
    if not is_accepting_submissions(assignment, now=now):
        # A hand-in (or a quiz receipt, or a completed attempt) can still be
        # opened read-only. Work that was never submitted has no result to show
        # — "review" made the class page offer "Xem kết quả" and then reject
        # the open.
        has_saved_attempt = any(
            isinstance(a, dict) and (a.get("completed") or a.get("pct") is not None)
            for a in attempts
        )
        if item.get("submitted_at") or item.get("passed_at") or has_saved_attempt:
            return "review"
        return "closed"

    if not latest:
        return "continue" if pending_legacy_writing else "start"
    if not latest.get("completed", latest.get("pct") is not None):
        return "continue"
    if mastery.get("section_attempt_pending") is True and (not single_attempt or returned_reopen):
        return "continue"

    action = latest_action
    if action in {"retake", "retry_full"} and not single_attempt:
        return action
    return "review" if action in {"passed", "timed_out", "completed"} else "continue"


def prefetch_expired_course_sessions(
    item_ids: list[str],
    *,
    db=None,
    chunk_size: int = 100,
    page_size: int = 1000,
) -> dict[str, list[dict]]:
    """Batch-read ``quiz_sessions`` for expired course retry items in one pass.

    On ANY error, returns ``{}`` so ``_expired_course_session_is_pending`` falls
    back to its per-item query (where read failure remains conservatively pending).
    """
    unique_ids = sorted({str(iid) for iid in item_ids if iid})
    if not unique_ids:
        return {}
    client = db or supabase_admin
    grouped: dict[str, list[dict]] = {iid: [] for iid in unique_ids}
    try:
        for i in range(0, len(unique_ids), chunk_size):
            chunk = unique_ids[i:i + chunk_size]
            start = 0
            while True:
                q = (
                    client.table("quiz_sessions")
                    .select("id, class_assignment_item_id, bank_id, user_id, kind, created_at, ended_at, ended_by")
                    .in_("class_assignment_item_id", chunk)
                    .order("id")  # stable pages: an unordered range can skip a session
                )
                if hasattr(q, "range"):
                    rows = list(q.range(start, start + page_size - 1).execute().data or [])
                else:
                    rows = list(q.execute().data or [])
                for row in rows:
                    iid = row.get("class_assignment_item_id")
                    if iid is not None and str(iid) in grouped:
                        grouped[str(iid)].append(row)
                if not hasattr(q, "range") or len(rows) < page_size:
                    break
                start += page_size
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "[quiz] prefetch expired retry sessions failed (%d items): %s — falling back per item",
            len(unique_ids), exc,
        )
        return {}
    return grouped


def _expired_course_session_is_pending(
    item: dict | None,
    assignment: dict | None,
    *,
    bank_id: str,
    user_id: str | None = None,
    db=None,
    session_memo: dict[str, list[dict]] | None = None,
) -> bool:
    """Whether an expired retry generation still lacks a mastery verdict.

    The mastery ledger records the decision that *entitled* a retake/full
    retry. It does not record the newer session until ``course_verdict`` runs.
    Treating the entitlement itself as terminal during that gap makes a reload
    falsely say the result was saved. Session ids and creation time distinguish
    the newer entitled generation from old concurrent orphans.

    A read failure is conservatively pending: the UI may poll once more, but it
    must never claim persistence that the canonical store could not prove.
    """
    item = item or {}
    mastery = item.get("mastery") or {}
    attempts = mastery.get("attempts") or []
    latest = (attempts[-1]
              if isinstance(attempts, list) and attempts
              and isinstance(attempts[-1], dict) else None)
    action = _recorded_next_action(
        latest, mastery_config(assignment)["pass_pct"],
    )
    expected_kind = {"retake": "retake", "retry_full": "run"}.get(action)
    if not expected_kind:
        return False

    latest_at = _at((latest or {}).get("at"))
    recorded_ids = {
        str(session_id)
        for attempt in attempts
        if isinstance(attempt, dict)
        for session_id in (attempt.get("sessions") or [])
        if session_id
    }
    item_id = str(item.get("id")) if item.get("id") is not None else ""
    if session_memo is not None and item_id in session_memo:
        rows = [
            r for r in session_memo[item_id]
            if str(r.get("bank_id")) == str(bank_id)
            and (not user_id or str(r.get("user_id")) == str(user_id))
        ]
    else:
        try:
            client = db or supabase_admin
            query = (client.table("quiz_sessions")
                     .select("id, kind, created_at, ended_at, ended_by")
                     .eq("class_assignment_item_id", item.get("id"))
                     .eq("bank_id", bank_id))
            if user_id:
                query = query.eq("user_id", user_id)
            rows = (query.execute().data) or []
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[quiz] expired retry session read failed item=%s: %s",
                item.get("id"), exc,
            )
            return True

    for row in rows:
        if str(row.get("id")) in recorded_ids:
            continue
        if (row.get("kind") or "run") != expected_kind:
            continue
        created_at = _at(row.get("created_at"))
        if latest_at is not None and (
            created_at is None or created_at <= latest_at
        ):
            continue
        return True
    return False


def course_assignment_action_with_session_truth(
    item: dict | None,
    assignment: dict | None,
    *,
    bank_id: str,
    user_id: str | None = None,
    now: datetime | None = None,
    writing_expected: bool | None = None,
    db=None,
    session_memo: dict[str, list[dict]] | None = None,
) -> str:
    """Learner action including an unrecorded expired retry generation.

    Every response that drives Course UI must use this wrapper. The pure action
    policy alone sees only the mastery ledger, whose latest row may be the
    entitlement for a newer retake/full retry rather than that retry's verdict.
    """
    timer = assignment_timer_state(item, assignment, now=now)
    pending_session = bool(
        timer.get("is_expired")
        and _expired_course_session_is_pending(
            item, assignment, bank_id=bank_id, user_id=user_id, db=db,
            session_memo=session_memo,
        )
    )
    return course_assignment_action(
        item, assignment, now=now, writing_expected=writing_expected,
        unrecorded_current_session=pending_session,
    )


def _full_retry_boundary(attempts: list[dict], pass_pct: int) -> datetime | None:
    """Newest full-retry cutoff, preserved until the assignment passes.

    A successful full rerun may only reach the near-pass band. Its newest ledger
    action then becomes ``retake``, but the earlier ``retry_full`` timestamp must
    continue excluding the failed run's sessions on reload and re-verdict.
    """
    for attempt in reversed(attempts):
        if _recorded_next_action(attempt, pass_pct) != "retry_full":
            continue
        boundary = _at(attempt.get("at"))
        if boundary is not None:
            return boundary
    return None


def course_admin_summary(
    item: dict, assignment: dict | None = None,
    *, required_sections: list[str] | None = None,
) -> dict:
    """One canonical, read-only summary for the admin course-work surfaces.

    ``submitted_at`` is an operational receipt and, for mastery assignments,
    may intentionally remain empty until the learner passes.  It therefore
    cannot answer the teacher's different question: what learning outcome does
    this learner currently have?  Keep that decision next to the mastery rules
    so tally, effort and student detail do not each invent their own meaning.
    """
    cfg = mastery_config(assignment)
    attempts = list(((item.get("mastery") or {}).get("attempts")) or [])
    completed = [row for row in attempts
                 if row.get("completed", row.get("pct") is not None)
                 and row.get("pct") is not None]
    latest = attempts[-1] if attempts else {}
    latest_completed = completed[-1] if completed else {}
    action = _recorded_next_action(latest_completed, cfg["pass_pct"])
    # Giáo viên vừa trả bài: lượt đã chốt là lịch sử, lượt mới chưa có phần nào
    # xong (Mục 1226 · D-1595). Không thì bài làm một lượt vẫn hiện "Hoàn thành".
    if (course_returned_attempt_no(item) > 0
            and (item.get("mastery") or {}).get("section_attempt_pending") is True):
        action = None
        if latest is latest_completed:
            latest = {}

    if required_sections is None:
        required_sections = course_required_sections(assignment)
    required = [name for name in required_sections
                if name in _COURSE_SECTION_LABELS]
    present = latest.get("sections") or {}
    section_results = []
    missing_sections = []
    for name in required:
        result = present.get(name)
        # Quiz-only banks intentionally keep the legacy compact ledger shape:
        # the completed quiz lives at the attempt top level instead of under
        # ``sections.quiz``.  Treat that canonical shape as the sole required
        # section; otherwise every completed legacy assignment reads as 0/1
        # with a fabricated "missing Quiz" warning in both admin reports.
        if (name == "quiz" and len(required) == 1
                and not isinstance(result, dict)
                and latest.get("pct") is not None
                and latest.get("completed", True)):
            result = {
                "completed": True,
                "pct": latest.get("pct"),
                "duration_sec": latest.get("duration_sec") or 0,
                "weight": 100,
            }
        section_complete = (isinstance(result, dict)
                            and result.get("completed", result.get("pct") is not None))
        if section_complete:
            section_results.append({
                "key": name,
                "label": _COURSE_SECTION_LABELS[name],
                "pct": result.get("pct"),
                "duration_sec": int(result.get("duration_sec") or 0),
                "weight": result.get("weight"),
                "carried": result.get("carried") is True,
            })
        else:
            missing_sections.append({"key": name, "label": _COURSE_SECTION_LABELS[name]})

    latest_is_incomplete = bool(latest) and not latest.get(
        "completed", latest.get("pct") is not None)
    if item.get("passed_at"):
        state = "passed"
    elif latest_is_incomplete:
        state = "in_progress"
    elif action == "timed_out":
        state = "timed_out"
    elif action == "retake":
        state = "near_pass"
    elif action == "retry_full":
        state = "retry_full"
    elif action == "completed":
        state = "completed"
    elif attempts:
        state = "in_progress"
    else:
        state = "untouched"

    flags = []
    if item.get("passed_at") and not completed:
        flags.append({
            "code": "course_ledger_mismatch", "severity": "high",
            "label": "Kết quả không đồng nhất",
            "why": "Mục bài đã ghi đạt nhưng không có lượt hoàn thành tương ứng trong sổ tiến độ.",
            "action": "Mở bài và kiểm tra sổ mastery trước khi dùng kết quả.",
        })
    # `near_pass` và `retry_full` là kết quả học tập bình thường, không phải sự
    # cố cần admin can thiệp. Đưa mọi lượt chưa đạt lần đầu vào `flags` làm hàng
    # đợi "Cần admin xem" đầy gần như cả lớp và chôn mất lỗi ledger/bỏ dở thật.
    # Chúng vẫn hiện rõ trong outcome funnel; chỉ thất bại LẶP LẠI mới thành cờ.
    failed = [row for row in completed
              if _recorded_next_action(row, cfg["pass_pct"])
              not in {"passed", "completed"}]
    if len(failed) >= 2:
        scores = ", ".join(f"{float(row['pct']):.1f}%" for row in failed[-3:])
        flags.append({
            "code": "course_repeated_failure", "severity": "high",
            "label": "Chưa đạt qua nhiều lượt",
            "why": f"{len(failed)} lượt hoàn thành chưa đạt; các lượt gần nhất: {scores}.",
            "action": "Inspect lịch sử và misconception lặp lại trước khi giao thêm lượt.",
        })
    if latest_is_incomplete and missing_sections:
        labels = ", ".join(row["label"] for row in missing_sections)
        flags.append({
            "code": "course_missing_section", "severity": "medium",
            "label": "Thiếu phần bắt buộc",
            "why": f"Lượt hiện tại chưa có kết quả: {labels}.",
            "action": "Kiểm tra tiến độ và nhắc học viên hoàn tất đúng phần còn thiếu.",
        })

    completion_mode = course_completion_mode(assignment)
    return {
        "state": state,
        "pass_pct": (None if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                     else cfg["pass_pct"]),
        "near_pass_pct": (None if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                          else near_pass_pct(cfg["pass_pct"])),
        "latest_pct": (float(latest_completed["pct"]) if latest_completed else None),
        "next_action": action,
        "completion_mode": completion_mode,
        "attempts": len(completed),
        "retakes": sum(1 for row in completed if row.get("phase") == "retake"),
        "attempt_minutes": round(sum(int(row.get("duration_sec") or 0)
                                     for row in completed) / 60, 1),
        "current_attempt_minutes": (round(int(latest.get("duration_sec") or 0) / 60, 1)
                                    if latest_is_incomplete else 0),
        "sections_done": len(section_results),
        "sections_total": len(required),
        "section_results": section_results,
        "missing_sections": missing_sections,
        "flags": flags,
    }


def unavailable_course_admin_summary(
    item: dict, assignment: dict | None = None,
    *, required_sections: list[str] | None = None,
) -> dict:
    """Safe per-row degradation when a stored mastery payload is malformed."""
    summary = course_admin_summary(
        {}, assignment, required_sections=required_sections or [])
    fallback_state = ("passed" if item.get("passed_at") else
                      "in_progress" if item.get("mastery") else "untouched")
    return {
        **summary,
        "state": fallback_state,
        "flags": [{
            "code": "course_summary_unavailable",
            "severity": "high",
            "label": "Không đọc được kết quả",
            "why": "Sổ mastery của học viên có dữ liệu không hợp lệ.",
            "action": "Mở bài và đối chiếu sổ mastery trước khi dùng kết quả.",
        }],
    }


def list_published_banks(*, skill_area: str | None = None, topic_id: str | None = None) -> list[dict]:
    public_columns = ("id", "topic_id", "code", "title", "skill_area", "words_count", "updated_at")
    q = supabase_admin.table("quiz_banks").select(
        ", ".join(public_columns) + ", grammar_canonical_code, grammar_revision, "
        "grammar_is_current, grammar_predecessor_bank_id, grammar_new_starts_enabled",
        count="exact",
    ).eq("is_published", True)
    # KHÔNG bao giờ liệt kê bank theo buổi ở đây. `skill_area` do người gọi
    # truyền, nên không loại trừ nghĩa là bất kỳ học viên nào gọi
    # `?skill_area=course` cũng liệt kê được toàn bộ giáo trình — kể cả buổi lớp
    # em ấy chưa học tới.
    if skill_area == COURSE_AREA:
        return []
    q = q.neq("skill_area", COURSE_AREA)
    if skill_area:
        q = q.eq("skill_area", skill_area)
    if topic_id:
        q = q.eq("topic_id", topic_id)
    try:
        response = q.order("code").execute()
        rows = response.data
        # The current resolver needs both physical revisions. A truncated read
        # must not turn a missing predecessor into an empty/ambiguous learner CTA.
        if (not isinstance(rows, list) or type(response.count) is not int
                or len(rows) != response.count):
            raise HTTPException(503, "Danh sách bài luyện chưa được đọc đầy đủ. Hãy thử lại.")
        grammar = current_banks([row for row in rows if row.get("skill_area") == "grammar"])
        selected = [row for row in rows if row.get("skill_area") != "grammar"] + grammar
        # Preserve the list response shape and canonical article codes; legacy
        # bank IDs remain available through the separately authorized play path.
        return [{key: row.get(key) for key in public_columns}
                for row in sorted(selected, key=lambda row: row["code"])]
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] published bank list failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None


# The learner action a /class start resumes, as a session kind.
_COURSE_ACTION_KIND = {"start": "run", "continue": "run",
                       "retake": "retake", "retry_full": "retry_full"}


def course_start_archive_refused(item: dict, assignment: dict,
                                 cohort_row: dict | None,
                                 course_action: str | None) -> bool:
    """Whether /class start must answer a Course item with the learner 409.

    ``cohort_row`` is the item's class row (``select("*")``). An active or
    legacy inactive class never refuses. In an archived class only a timed item
    in the "finish" lane may resume its run; every other action is refused.
    """
    lane = _course_archive_lane(item, assignment, cohort_row)
    if lane is None:
        return False
    return archive_lane_refuses(lane, _COURSE_ACTION_KIND.get(course_action or "", ""))


def _session_class_archive_gate(item: dict, assignment: dict) -> None:
    """Refuse a write on a Course session whose class is archived ("closed")."""
    rows = _archived_cohort_rows([assignment.get("cohort_id")])
    if _course_archive_lane(
        item, assignment, rows.get(str(assignment.get("cohort_id") or "")),
    ) == "closed":
        raise cohort_archived_error(learner=True)


def _guarded_session_archive_gate(item: dict, assignment: dict, item_id) -> None:
    """``_session_class_archive_gate`` with a failed read as a generic 500."""
    try:
        _session_class_archive_gate(item, assignment)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] class archive check failed item=%s: %s", item_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra trạng thái lớp. Vui lòng thử lại.") from None


def _has_assignment_for(bank_id: str, user_id: str) -> bool:
    return _assignment_item_for(bank_id, user_id, allow_archived_class=True) is not None


def get_bank_for_play(
    bank_id: str, user_id: str | None = None,
    assignment_item_id: str | None = None,
) -> dict:
    """Bank META + questions for the authed player. 404 unless the bank exists
    AND is published. Self-study banks still carry their keys (QĐ-5, client
    grading until J412); Course banks never do — see `_COURSE_WITHHELD_FIELDS`.

    Bank theo BUỔI HỌC còn một chốt nữa: phải ĐƯỢC GIAO. Xuất bản không mở cửa
    cho nó — đó là kho của giáo viên, không phải nội dung tự chọn."""
    try:
        b = (
            supabase_admin.table("quiz_banks")
            .select(_STUDENT_BANK_COLUMNS, _BANK_VERSION_EMBEDS)
            .eq("id", bank_id)
            .order("created_at", desc=True, foreign_table="qmax")
            .limit(1, foreign_table="qmax")
            .limit(1).execute()
        ).data
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] play bank lookup failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None
    if not b:
        raise HTTPException(404, "Không tìm thấy bank")
    # The bank row itself is never cached: gates (`is_published`, assignment,
    # runtime kind) and `grammar_new_starts_enabled` always use this read.
    content_version = _content_version(b[0])
    bank = {k: v for k, v in b[0].items() if k not in ("qn", "qmax")}
    mastery_state = None
    course_item = None
    course_preflight_assignment = None
    course_preflight_action = None
    if bank.get("skill_area") == COURSE_AREA:
        # BÀI GIAO LÀ CỬA DUY NHẤT. `is_published` KHÔNG áp cho giáo trình: bank
        # theo buổi sống trong kho giáo viên ở trạng thái nháp và không bao giờ
        # được xuất bản, nên đòi thêm cờ ấy sẽ khoá chết cả những bài ĐÃ GIAO —
        # giao xong mà học viên vẫn không mở được.
        #
        # Trả 404 chứ không 403: 403 xác nhận bank ấy tồn tại, và với nội dung
        # giáo trình thì chính sự tồn tại cũng không cần nói ra.
        item = (_assignment_item_for_review(
            bank_id, user_id, assignment_item_id=assignment_item_id,
        ) if user_id else None)
        if not item:
            raise HTTPException(404, "Không tìm thấy bank")
        # This legacy endpoint returns answer-bearing quiz rows.  The dedicated
        # Advanced Vocabulary runtime grades one immutable question at a time;
        # allowing this path would expose all 48 keys in one network response.
        if (((bank.get("meta") or {}).get("runtime") or {}).get("kind")
                == "advanced_vocab"):
            raise HTTPException(409, "Bài này cần mở bằng trình học Advanced Vocabulary")
        # Timed assessment questions carry their answer key.  Authorize first,
        # but do not start the clock until the complete response is ready: a
        # failed question/audio read must not consume the learner's fixed time.
        # The atomic RPC below rechecks this authorization immediately before
        # the answer-bearing payload is returned.
        preflight_assignment = {
            "status": "published", "publish_at": None,
            "due_at": item.get("due_at"),
            "content_config": item.get("content_config") or {},
        }
        preflight_timer = assignment_timer_state(item, preflight_assignment)
        preflight_action = course_assignment_action_with_session_truth(
            item, preflight_assignment, bank_id=bank_id, user_id=str(user_id),
        )
        course_item = item
        course_preflight_assignment = preflight_assignment
        course_preflight_action = preflight_action
        # Timer metadata is part of the required access contract, not an
        # optional badge.  Build it from the item/assignment already authorized
        # above before the best-effort refresh below.  If that refresh fails,
        # the browser must still enforce the same canonical cutoff as writes.
        # Build the restrictive state from the assignment item that already
        # passed the ownership gate. This is mandatory for untimed
        # single-attempt banks too: the optional refresh below may fail, but a
        # read failure must never turn answer sealing off.
        preflight_cfg = mastery_config(preflight_assignment)
        preflight_attempts = ((item.get("mastery") or {}).get("attempts") or [])
        mastery_state = {
            "item_id": item["id"],
            "passed_at": item.get("passed_at"),
            "threshold": preflight_cfg["pass_pct"],
            "near_threshold": near_pass_pct(preflight_cfg["pass_pct"]),
            "retake_size": preflight_cfg["retake_size"],
            "retakes": sum(
                1 for attempt in preflight_attempts
                if isinstance(attempt, dict) and attempt.get("phase") == "retake"
            ),
            "completed_sections": [],
            "due_at": item.get("due_at"),
            "review_only": preflight_action in {"review", "expired_pending"},
            "expiry_pending": preflight_action == "expired_pending",
            "accepting": bool(item.get("accepting")),
            "course_action": preflight_action,
            "completion_mode": course_completion_mode(preflight_assignment),
            "answers_sealed": single_attempt_answers_sealed(
                item, preflight_assignment,
            ),
            **preflight_timer,
        }
        # Trạng thái cổng thuộc-bài, để trang nói được "đã đạt" ngay khi mở lại
        # thay vì bắt làm lại từ đầu mới biết. Best-effort: đọc hỏng thì trang
        # vẫn chạy, chỉ thiếu tấm huy hiệu.
        try:
            row = (supabase_admin.table("class_assignment_items")
                   .select("passed_at, submitted_at, score, mastery")
                   .eq("id", item["id"]).limit(1).execute().data) or []
            asg = (supabase_admin.table("class_assignments")
                   .select("id, status, publish_at, due_at, content_config")
                   .eq("id", item["assignment_id"]).limit(1).execute().data) or []
            preflight_single_attempt = (
                course_completion_mode(preflight_assignment)
                == COURSE_COMPLETION_SINGLE_ATTEMPT
            )
            if ((preflight_timer.get("is_timed") or preflight_single_attempt)
                    and (not row or not asg)):
                raise RuntimeError("protected mastery refresh returned no canonical row")
            assignment = asg[0] if asg else {}
            cfg = mastery_config(assignment)
            content_config = assignment.get("content_config") or {}
            raw_section_counts = content_config.get("section_counts")
            section_counts = {}
            if (content_config.get("weight_policy")
                    == COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1
                    and isinstance(raw_section_counts, dict)):
                for key in _COURSE_SECTION_LABELS:
                    try:
                        amount = int(raw_section_counts.get(key) or 0)
                    except (TypeError, ValueError):
                        amount = 0
                    if amount > 0:
                        section_counts[key] = amount
            it = row[0] if row else {}
            effective_item = {**item, **it}
            raw_attempts = ((it.get("mastery") or {}).get("attempts")) or []
            att = raw_attempts if isinstance(raw_attempts, list) else []
            latest_sections = ((att[-1].get("sections") or {})
                               if att and isinstance(att[-1], dict) else {})
            effective_timer = assignment_timer_state(effective_item, assignment)
            learner_action = course_assignment_action_with_session_truth(
                effective_item, assignment, bank_id=bank_id, user_id=str(user_id),
                writing_expected=(_bank_has_writing_for_play(bank_id, content_version)
                                  if effective_item.get("passed_at")
                                  and not effective_item.get("submitted_at")
                                  else None),
            )
            # The locked timer/session gate runs after this refresh. Carry its
            # newer phase forward so a near-pass persisted between the first
            # authorization read and payload assembly adopts `retake`, not the
            # stale `run` phase.
            course_item = effective_item
            course_preflight_assignment = assignment
            course_preflight_action = learner_action
            mastery_state = {
                # id MỤC bài giao — runner khoá trạng thái localStorage vào nó:
                # em chuyển lớp rồi được giao lại CÙNG bank ở lớp mới là một
                # mục khác, phiên cũ thuộc mục cũ và verdict sẽ bác chúng.
                "item_id": item["id"],
                "passed_at": it.get("passed_at"),
                "threshold": cfg["pass_pct"],
                "near_threshold": near_pass_pct(cfg["pass_pct"]),
                "retake_size": cfg["retake_size"],
                "retakes": sum(1 for a in att if a.get("phase") == "retake"),
                # Canonical item snapshot, not the current bank. Review UI must
                # not advertise a section added after this item was issued.
                "completed_sections": [
                    key for key in _COURSE_SECTION_LABELS if key in latest_sections
                ],
                # Hình dạng ĐÃ GIAO, để đầu bài không đếm một section vừa được
                # thêm vào bank live như thể học viên cũ cũng phải làm nó.
                **({"section_counts": section_counts} if section_counts else {}),
                "due_at": assignment.get("due_at"),
                # A passed/closed assignment reopens read-only. A failed or
                # incomplete submission stays writable while the deadline is
                # accepting, even though its first hand-in timestamp is kept.
                "review_only": learner_action in {"review", "expired_pending"},
                "expiry_pending": learner_action == "expired_pending",
                "accepting": bool(is_accepting_submissions(assignment)),
                "course_action": learner_action,
                "completion_mode": course_completion_mode(assignment),
                "answers_sealed": single_attempt_answers_sealed(
                    effective_item, assignment,
                ),
                **effective_timer,
            }
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] mastery state read failed bank=%s: %s", bank_id, exc)
    elif not bank.get("is_published"):
        raise HTTPException(404, "Không tìm thấy bank")
    try:
        questions, _ = _bank_questions_for_play(bank_id, content_version)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] play questions lookup failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn câu hỏi. Vui lòng thử lại.") from None
    # ĐÁP ÁN MẪU CỦA CÂU TỰ LUẬN KHÔNG ĐI QUA ĐƯỜNG NÀY.
    #
    # `select("*")` trả cả `explain` (đáp án mẫu) và `accept`. Lọc ở trình duyệt
    # chỉ là trang trí: chuỗi ấy đã nằm trong phản hồi mạng, mở tab Network là
    # đọc được — và lượt viết chỉ có MỘT, nên đọc trước là hỏng cả bài tập
    # (codex #935). Đường duy nhất phát đáp án mẫu là `course_writing_state`,
    # và nó chỉ phát SAU khi đã nộp.
    for q in questions:
        if q.get("type") == "writing":
            q["explain"] = None
            q["accept"] = None
            q["answer"] = None

    # BÀI ĐỌC THÊM: passage, từ vựng và câu hỏi đi cùng đề; bản dịch + đáp án
    # chỉ tới sau khi học viên chủ động đối chiếu. Lọc ở máy chủ — xoá bằng JS
    # vẫn để nguyên lời giải trong Network response, đúng lỗi phần tự luận đã
    # từng mắc.
    meta = dict(bank.get("meta") or {})
    reading = meta.get("short_reading")
    if isinstance(reading, dict):
        meta["short_reading"] = _course_reading_for_play(reading)
        bank = {**bank, "meta": meta}
    # Kho viết câu Course 5: phần hướng dẫn/ví dụ làm mẫu chỉ đi qua
    # `course_writing_state`, nơi biết bài đã nộp chưa (S01/S45 chỉ mở hướng
    # dẫn SAU lượt nộp đầu để giữ chức năng chẩn đoán).
    lab = meta.get("sentence_lab")
    if isinstance(lab, dict) and "guide" in lab:
        meta["sentence_lab"] = {k: v for k, v in lab.items() if k != "guide"}
        bank = {**bank, "meta": meta}

    # BÀI NGHE THÊM: đáp án/transcript không đi cùng đề. Audio nằm trong bucket
    # riêng tư và chỉ được ký URL sau khi cổng bài-giao ở trên đã cho phép bank.
    listening = meta.get("short_listening")
    if isinstance(listening, dict):
        meta["short_listening"] = _course_listening_for_play(listening)
        bank = {**bank, "meta": meta}

    # Quick Check Grammar: màn làm bài và màn kết quả gọi điểm ngữ pháp bằng
    # nhãn tiếng Việt, không in key thô (EXAMDRILL-0073 FR-011). Chỉ thêm key
    # còn thiếu, nhãn bài tự có luôn thắng; `meta` là bản sao nên cache dùng
    # chung không đổi.
    item_labels = learner_item_labels(bank, questions)
    existing_labels = meta.get("item_labels")
    if item_labels and (existing_labels is None or isinstance(existing_labels, dict)):
        merged = {**item_labels, **(existing_labels or {})}
        if merged != (existing_labels or {}):
            meta["item_labels"] = merged
            bank = {**bank, "meta": meta}

    word_cards = _word_cards_for(bank)
    _attach_article_urls(questions)
    _resolve_question_audio(questions, word_cards)

    # This is the last failure-capable gate before returning a timed Course
    # bank.  Migration 264 locks and rechecks assignment access, membership and
    # deadline in the same transaction that starts the clock and creates the
    # first session.  If any payload-building step above fails, neither write
    # has happened.  Return that session id as part of the bank contract so a
    # stale localStorage fingerprint cannot make the runner create a duplicate.
    if (course_item is not None
            and course_preflight_action not in {"review", "expired_pending"}):
        preflight_kind = ("retake"
                          if course_preflight_action == "retake" else "run")
        course_item, initial_session_id = _ensure_timed_course_session(
            course_item, user_id=str(user_id), bank_id=bank_id,
            code=bank.get("code"), kind=preflight_kind,
            allow_expired_existing=True,
        )
        final_assignment = {
            **(course_preflight_assignment or {}),
            "due_at": course_item.get("due_at"),
            "content_config": (course_item.get("content_config")
                               or (course_preflight_assignment or {}).get(
                                   "content_config") or {}),
        }
        final_timer = assignment_timer_state(course_item, final_assignment)
        if final_timer.get("is_timed"):
            mastery_state = {**(mastery_state or {}), **final_timer}
            if final_timer.get("is_expired"):
                final_action = course_assignment_action_with_session_truth(
                    course_item, final_assignment,
                    bank_id=bank_id, user_id=str(user_id),
                )
                mastery_state.update({
                    "passed_at": course_item.get("passed_at"),
                    "review_only": True,
                    "expiry_pending": final_action == "expired_pending",
                    "accepting": False,
                    "course_action": final_action,
                })
            if initial_session_id:
                mastery_state["initial_session_id"] = initial_session_id

    grammar_quiz_session.validate_bank_policy(bank,questions)
    # EVERY Course bank is sealed on this read, whatever its completion mode,
    # and in review too (review reads `/course/report`). Mastery feedback comes
    # from `/progress` only after the answer is on record; single-attempt
    # feedback only after hand-in. Hiding keys in the browser would be
    # decoration: the Network tab shows the response (SA-BANK-ANSWERS).
    is_course = bank.get("skill_area") == COURSE_AREA
    out = {
        "bank": {k: v for k, v in bank.items() if k in _STUDENT_BANK_FIELDS},
        "questions": [_student_question(q, course=is_course) for q in questions],
        "word_cards": word_cards,
    }
    if user_id and grammar_quiz_session.is_managed(bank):
        out['grammar'] = grammar_quiz_session.bank_state(supabase_admin,str(user_id),bank)
    if mastery_state is not None:
        if is_course:
            # Tells the runner to take correctness from the server response.
            mastery_state["answers_withheld"] = True
        if course_item is not None and user_id:
            from services import course_result_release as _release_mod
            _gate = _release_mod.result_gate(
                course_item.get("id"),
                user_id=str(user_id),
                item=course_item,
                assignment=course_preflight_assignment,
                db=supabase_admin,
            )
            if _gate.sealed_score:
                mastery_state = _release_mod.strip_mastery_for_gate(
                    mastery_state,
                    _gate,
                    submitted=bool(course_item.get("submitted_at")),
                )
        out["mastery"] = mastery_state
    return out


def _course_answer_text(value) -> str:
    """Chuẩn hoá đáp án text có chủ đích, không dùng so khớp xấp xỉ.

    Bỏ khác biệt viết hoa, khoảng trắng và dấu câu trình bày; không tự coi hai
    câu gần nghĩa là đúng vì false-positive ở một cổng điểm còn hại hơn việc
    yêu cầu tác giả khai thêm ``accepted`` trong nội dung.
    """
    text = unicodedata.normalize("NFKC", str(value or "")).casefold().strip()
    return re.sub(r"[^\w+]+", " ", text, flags=re.UNICODE).strip()


def _course_section_answer_results(
    submitted: dict, answer_rows: list[dict],
) -> list[dict]:
    """Return learner-safe item results using the canonical section grader."""
    results = []
    for row in answer_rows:
        qid = str(row.get("id") or "")
        submitted_answer = str(submitted.get(qid) or "").strip()
        got = _course_answer_text(submitted_answer)
        accepted = row.get("accepted")
        keys = accepted if isinstance(accepted, list) and accepted else [row.get("answer")]
        results.append({
            "id": qid,
            "submitted_answer": submitted_answer,
            "is_correct": bool(
                got and any(got == _course_answer_text(key) for key in keys)
            ),
        })
    return results


def _grade_course_section(submitted: dict, answer_rows: list[dict]) -> tuple[int, int]:
    results = _course_section_answer_results(submitted, answer_rows)
    return sum(1 for row in results if row["is_correct"]), len(results)


def _save_course_section_result(
    *, user_id: str, bank_id: str, section: str, answers: dict,
    answer_rows: list[dict], duration_sec: int,
    assignment_item_id: str | None = None,
    content_snapshot: dict | None = None,
) -> dict:
    review_existing = not bool(answers)
    item = (_assignment_item_for_review(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ) if review_existing else _assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ))
    if not item:
        raise HTTPException(404, "Không tìm thấy bài giao còn hiệu lực")
    attempt_no = course_section_attempt_no(item)
    expected = [str(row.get("id") or "") for row in answer_rows if row.get("id")]
    total = len(answer_rows)
    submitted = {}
    for qid in expected:
        value = str((answers or {}).get(qid) or "").strip()
        if len(value) > 2000:
            raise HTTPException(422, f"Câu {qid} vượt quá 2.000 ký tự")
        submitted[qid] = value
    missing = [qid for qid in expected if not submitted.get(qid)]
    row = None
    reviewed_existing = False
    try:
        all_existing = (supabase_admin.table("course_section_submissions")
                    .select("*").eq("class_assignment_item_id", item["id"])
                    .eq("section", section).execute().data) or []
        existing = _course_rows_for_attempt(all_existing, attempt_no)
        if existing:
            prior_answers = existing[0].get("answers") or {}
            if review_existing:
                # Empty answers are a read-only review request.  They reveal
                # nothing unless this user already owns a canonical completed
                # row for the same assignment item and section.
                saved = existing[0]
                reviewed_existing = True
            elif missing:
                raise HTTPException(422, {
                    "message": f"Còn {len(missing)} câu {section} chưa trả lời.",
                    "missing": missing,
                })
            elif prior_answers != submitted:
                raise HTTPException(409, f"Phần {section} đã nộp rồi — không sửa được nữa.")
            else:
                saved = existing[0]
        else:
            if missing:
                raise HTTPException(422, {
                    "message": f"Còn {len(missing)} câu {section} chưa trả lời.",
                    "missing": missing,
                })
            correct, total = _grade_course_section(submitted, answer_rows)
            safe_duration = max(0, min(int(duration_sec or 0), 12 * 60 * 60))
            row = {
                "bank_id": bank_id,
                "user_id": user_id,
                "class_assignment_item_id": item["id"],
                "section": section,
                "attempt_no": attempt_no,
                "answers": {qid: submitted[qid] for qid in expected},
                "answer_key": answer_rows,
                "content_snapshot": content_snapshot or {},
                "total": total,
                "correct": correct,
                "score": round(correct / total * 100, 2),
                "duration_sec": safe_duration,
            }
            saved_rows = (supabase_admin.table("course_section_submissions")
                          .insert(row).execute().data) or []
            if not saved_rows:
                raise HTTPException(500, f"Lưu phần {section} không trả về kết quả")
            saved = saved_rows[0]
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        if "23505" in str(exc) or "duplicate key" in str(exc).lower():
            # Hai tab có thể cùng vượt lượt đọc `existing`. Đọc canonical row:
            # cùng payload là retry luỹ đẳng, payload khác mới là xung đột.
            try:
                all_raced = (supabase_admin.table("course_section_submissions")
                         .select("*").eq("class_assignment_item_id", item["id"])
                         .eq("section", section).execute().data) or []
                raced = _course_rows_for_attempt(all_raced, attempt_no)
            except Exception as read_exc:  # noqa: BLE001
                raise HTTPException(
                    500, f"Không xác nhận được lượt nộp phần {section}") from read_exc
            if row and raced and (raced[0].get("answers") or {}) == row["answers"]:
                saved = raced[0]
            else:
                raise HTTPException(409, f"Phần {section} đã được nộp ở nơi khác.")
        else:
            logger.error("[quiz] course section save failed section=%s: %s", section, exc, exc_info=True)
            raise HTTPException(500, f"Lỗi lưu kết quả phần {section}. Vui lòng thử lại.") from None
    saved_answers = saved.get("answers") or submitted
    saved_answer_key = saved.get("answer_key") or answer_rows
    result = {
        "section": section,
        "attempt_no": attempt_no,
        "total": int(saved.get("total") or total),
        "correct": int(saved.get("correct") or 0),
        "pct": float(saved.get("score") or 0),
        "duration_sec": int(saved.get("duration_sec") or 0),
        "submitted_at": saved.get("submitted_at") or saved.get("created_at"),
        "submitted_answers": saved_answers,
        "answer_results": _course_section_answer_results(
            saved_answers, saved_answer_key,
        ),
        # Use the immutable answer snapshot when reviewing a completed section;
        # a later bank import must not rewrite what the learner was graded on.
        "answer_key": saved_answer_key,
        "_content_snapshot": saved.get("content_snapshot") or content_snapshot or {},
    }
    if not reviewed_existing:
        try:
            try:
                result["course"] = refresh_course_completion(
                    user_id=user_id, bank_id=bank_id, item_id=item["id"],
                    assignment_id=item.get("assignment_id"),
                )
            except HTTPException as exc:
                if 400 <= exc.status_code < 500:
                    raise
                logger.warning("[quiz] section completion refresh failed once item=%s (%s); retrying",
                               item.get("id"), exc.status_code)
                result["course"] = refresh_course_completion(
                    user_id=user_id, bank_id=bank_id, item_id=item["id"],
                    assignment_id=item.get("assignment_id"),
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("[quiz] section completion refresh failed once item=%s (%s); retrying",
                               item.get("id"), exc)
                result["course"] = refresh_course_completion(
                    user_id=user_id, bank_id=bank_id, item_id=item["id"],
                    assignment_id=item.get("assignment_id"),
                )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] section completion refresh failed item=%s: %s",
                           item.get("id"), exc)
            result["completion_pending"] = True
    return result


def _review_course_section_result(
    *, user_id: str, bank_id: str, section: str,
    assignment_item_id: str | None = None,
) -> dict:
    """Đọc đúng submission đã chốt trước khi đụng nội dung bank hiện tại."""
    item = _assignment_item_for_review(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    )
    if not item:
        raise HTTPException(404, "Không tìm thấy bài giao đã nộp")
    attempt_no = course_section_attempt_no(item)
    try:
        all_rows = (supabase_admin.table("course_section_submissions")
                .select("*").eq("class_assignment_item_id", item["id"])
                .eq("user_id", user_id).eq("bank_id", bank_id)
                .eq("section", section).execute().data) or []
        rows = _course_rows_for_attempt(all_rows, attempt_no)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] course section review read failed section=%s: %s", section, exc, exc_info=True)
        raise HTTPException(500, f"Lỗi đọc kết quả phần {section}. Vui lòng thử lại.") from None
    if not rows:
        raise HTTPException(404, f"Chưa có kết quả phần {section} cho bài giao này")
    saved = rows[0]
    saved_answers = saved.get("answers") or {}
    saved_answer_key = saved.get("answer_key") or []
    return {
        "section": section,
        "attempt_no": attempt_no,
        "total": int(saved.get("total") or 0),
        "correct": int(saved.get("correct") or 0),
        "pct": float(saved.get("score") or 0),
        "duration_sec": int(saved.get("duration_sec") or 0),
        "submitted_at": saved.get("submitted_at") or saved.get("created_at"),
        "submitted_answers": saved_answers,
        "answer_results": _course_section_answer_results(
            saved_answers, saved_answer_key,
        ),
        "answer_key": saved_answer_key,
        "_content_snapshot": saved.get("content_snapshot") or {},
    }


def course_reading_solution(*, user_id: str, bank_id: str,
                            submitted_answers: dict, duration_sec: int = 0,
                            assignment_item_id: str | None = None) -> dict:
    """Chấm + lưu phần đọc rồi mới trả bản dịch và lời giải."""
    if not submitted_answers:
        result = _review_course_section_result(
            user_id=user_id, bank_id=bank_id, section="reading",
            assignment_item_id=assignment_item_id,
        )
        reading = result.pop("_content_snapshot")
        if isinstance(reading, dict) and reading:
            return {
                "content": _course_reading_for_play(reading),
                "translation": reading.get("translation"),
                "answers": result["answer_key"],
                "result": result,
            }
        # Compatibility for rows created before the immutable content snapshot.
        # Authorization and the exact submitted row were already verified above.
    else:
        _bank_meta_or_404(
            bank_id, user_id, assignment_item_id=assignment_item_id,
        )
    try:
        rows = (supabase_admin.table("quiz_banks").select("meta")
                .eq("id", bank_id).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] course reading solution read failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc đáp án bài đọc. Vui lòng thử lại.") from None
    reading = (((rows[0] if rows else {}).get("meta") or {}).get("short_reading"))
    if not isinstance(reading, dict):
        raise HTTPException(404, "Bài tập này không có bài đọc thêm")
    translation = reading.get("translation")
    answers = reading.get("answers")
    if not translation or not isinstance(answers, list) or not answers:
        raise HTTPException(500, "Bài đọc chưa có đủ bản dịch và đáp án")
    expected = [str(row.get("id") or "") for row in answers if row.get("id")]
    if len(expected) != len(answers):
        raise HTTPException(500, "Đáp án bài đọc thiếu mã câu")
    if submitted_answers:
        result = _save_course_section_result(
            user_id=user_id, bank_id=bank_id, section="reading",
            answers=submitted_answers, answer_rows=answers, duration_sec=duration_sec,
            assignment_item_id=assignment_item_id, content_snapshot=reading,
        )
        reading = result.pop("_content_snapshot") or reading
        translation = reading.get("translation")
    return {
        "content": _course_reading_for_play(reading),
        "translation": translation,
        "answers": result["answer_key"],
        "result": result,
    }


def course_listening_solution(*, user_id: str, bank_id: str,
                              submitted_answers: dict, duration_sec: int = 0,
                              assignment_item_id: str | None = None) -> dict:
    """Chấm + lưu phần nghe rồi mới trả đáp án và transcript."""
    if not submitted_answers:
        result = _review_course_section_result(
            user_id=user_id, bank_id=bank_id, section="listening",
            assignment_item_id=assignment_item_id,
        )
        listening = result.pop("_content_snapshot")
        solution = listening.get("solution") if isinstance(listening, dict) else None
        if isinstance(solution, dict):
            return {**solution, "answers": result["answer_key"], "result": result}
        # Compatibility for rows created before the immutable content snapshot.
    else:
        _bank_meta_or_404(
            bank_id, user_id, assignment_item_id=assignment_item_id,
        )
    try:
        rows = (supabase_admin.table("quiz_banks").select("meta")
                .eq("id", bank_id).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] course listening solution read failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc đáp án bài nghe. Vui lòng thử lại.") from None
    listening = (((rows[0] if rows else {}).get("meta") or {}).get("short_listening"))
    solution = listening.get("solution") if isinstance(listening, dict) else None
    answers = solution.get("answers") if isinstance(solution, dict) else None
    if not isinstance(answers, list) or not answers:
        raise HTTPException(404, "Bài tập này không có bài nghe hoàn chỉnh")
    expected = [str(row.get("id") or "") for row in answers if row.get("id")]
    if len(expected) != len(answers):
        raise HTTPException(500, "Đáp án bài nghe thiếu mã câu")
    if submitted_answers:
        result = _save_course_section_result(
            user_id=user_id, bank_id=bank_id, section="listening",
            answers=submitted_answers, answer_rows=answers, duration_sec=duration_sec,
            assignment_item_id=assignment_item_id, content_snapshot=listening,
        )
        listening = result.pop("_content_snapshot") or listening
        solution = listening.get("solution")
    return {**solution, "answers": result["answer_key"], "result": result}


def course_listening_audio(
    *, user_id: str, bank_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Tái ký URL ngay khi mở phần nghe; bank/assignment được kiểm tra lại."""
    if assignment_item_id:
        item = _assignment_item_for_review(
            bank_id, user_id, assignment_item_id=assignment_item_id,
        )
        if not item:
            raise HTTPException(404, "Không tìm thấy bài giao")
        attempt_no = course_section_attempt_no(item)
        try:
            all_saved_rows = (supabase_admin.table("course_section_submissions")
                          .select("content_snapshot, attempt_no")
                          .eq("class_assignment_item_id", item["id"])
                          .eq("user_id", user_id).eq("bank_id", bank_id)
                          .eq("section", "listening")
                          .execute().data) or []
            saved_rows = _course_rows_for_attempt(all_saved_rows, attempt_no)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(500, "Không tải được audio bài nghe") from exc
        snapshot = (saved_rows[0].get("content_snapshot") if saved_rows else None)
        if isinstance(snapshot, dict) and snapshot:
            return _course_listening_for_play(snapshot)
    else:
        _bank_meta_or_404(bank_id, user_id, allow_archived_class=True)
    try:
        rows = (supabase_admin.table("quiz_banks").select("meta")
                .eq("id", bank_id).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, "Không tải được audio bài nghe") from exc
    listening = (((rows[0] if rows else {}).get("meta") or {}).get("short_listening"))
    if not isinstance(listening, dict):
        raise HTTPException(404, "Bài tập này không có bài nghe")
    return _course_listening_for_play(listening)


def _bank_meta_or_404(
    bank_id: str, user_id: str | None = None, *, allow_submitted_review: bool = False,
    assignment_item_id: str | None = None,
    allow_expired_timed_review: bool = False,
    allow_archived_class: bool = False,
) -> dict:
    """Lightweight published-bank guard: fetch only bank metadata — never
    questions or word cards. Runtime metadata also keeps dedicated players out
    of the generic session/report contract. Used by ``start_session`` to avoid
    repeating the full player query on every session start."""
    try:
        b = (
            supabase_admin.table("quiz_banks").select(
                "*"
            )
            .eq("id", bank_id).limit(1).execute()
        ).data
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] bank meta lookup failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None
    if not b:
        raise HTTPException(404, "Không tìm thấy bank")
    bank = b[0]
    # CÙNG cổng với `get_bank_for_play`. Trước đó hàm này chỉ đòi `is_published`,
    # nên bank giáo trình (luôn ở trạng thái nháp) mở được ở lượt đọc đề nhưng
    # 404 ở lượt TẠO PHIÊN — học viên vẫn làm bài được, mà không lượt nào được
    # ghi và giáo viên đọc thành chưa làm. Hai cổng cho cùng một bank phải nói
    # cùng một câu.
    if bank.get("skill_area") == COURSE_AREA:
        item = (_assignment_item_for(
            bank_id, user_id, allow_submitted_review=allow_submitted_review,
            assignment_item_id=assignment_item_id,
            allow_expired_timed_review=allow_expired_timed_review,
            allow_archived_class=allow_archived_class,
        ) if user_id else None)
        if not item:
            raise HTTPException(404, "Không tìm thấy bank")
        if (((bank.get("meta") or {}).get("runtime") or {}).get("kind")
                == "advanced_vocab"):
            # This runtime owns a server-graded, append-only evidence contract.
            # Reject every generic session/report entry point that shares this
            # guard so no client can create parallel quiz history or reach the
            # answer-bearing legacy flow.
            raise HTTPException(
                409, "Bài này cần mở bằng trình học Advanced Vocabulary"
            )
    elif not bank.get("is_published"):
        raise HTTPException(404, "Không tìm thấy bank")
    return bank


def _bank_meta_for_review_or_404(
    bank_id: str, user_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Normal gate first; submitted-after-deadline fallback for reads only."""
    try:
        if assignment_item_id:
            return _bank_meta_or_404(
                bank_id, user_id, assignment_item_id=assignment_item_id,
                allow_archived_class=True,
            )
        return _bank_meta_or_404(bank_id, user_id, allow_archived_class=True)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
    if assignment_item_id:
        return _bank_meta_or_404(
            bank_id, user_id, allow_submitted_review=True,
            assignment_item_id=assignment_item_id, allow_archived_class=True,
        )
    return _bank_meta_or_404(bank_id, user_id, allow_submitted_review=True,
                             allow_archived_class=True)


def _word_cards_for(bank: dict) -> dict:
    """Per-word glance cards for the bank's topic, keyed by LOWERCASED headword
    (== quiz_questions.item_key), so the player can show a quick-glance vocab
    popup (meaning + IPA + audio + example) without leaving the quiz.

    Best-effort and graceful: vocab-only, scoped to the bank's topic_id; any
    error or missing card → the key is simply absent and the popup link hides."""
    if bank.get("skill_area") == "grammar" or not bank.get("topic_id"):
        return {}
    topic_id = bank["topic_id"]

    def load():
        return _load_word_cards(topic_id), None
    try:
        # Topic-scoped, TTL only (PC-J434): a failed read is not cached.
        cards, _ = _word_cards_cache.get(topic_id, (), load)
    except Exception:  # noqa: BLE001
        return {}
    return cards


def _load_word_cards(topic_id: str) -> dict:
    rows = (
        supabase_admin.table("vocab_cards").select(
            "headword, definition_vi, definition_en, gloss_vi, pronunciation, "
            "syllables, part_of_speech, level, register, example, "
            "audio_headword, audio_example, collocations, synonyms, antonyms, "
            "related_words, word_family, common_error, memory_hook, lists, source"
        ).eq("topic_id", topic_id).execute()
    ).data or []
    cards = {}
    for c in rows:
        # Skip exam-ONLY vocab (a pure AWL/TOEIC/THPT import sharing this topic): the
        # glance popup must stay scoped to the curated bank words. A lesson word that
        # also carries an exam list (dual membership, source "L##") is kept.
        if c.get("lists") and not _is_lesson_source(c.get("source")):
            continue
        hw = (c.get("headword") or "").strip().lower()
        if hw:
            cards[hw] = c
    return cards


def _resolve_question_audio(questions: list[dict], word_cards: dict) -> None:
    """Re-point `{{audio}}` questions at the vocab card's CURRENT audio_headword.

    `quiz_questions.audio_url` is written ONLY at import (quiz_import._commit_bank)
    and never again — no other writer exists. So a bank imported before the word's
    TTS pregen finished keeps audio_url NULL forever: the pregen fills
    vocab_cards.audio_headword, but nothing propagates it back, and the player then
    hides the 🔊 button on a "listen and type" question that cannot be answered
    without it. The card is the source of truth for a word's audio, so resolve per
    request from it and let the stored snapshot be the fallback (grammar banks carry
    no word_cards, and keep theirs untouched)."""
    for q in questions:
        if _AUDIO_TOKEN not in (q.get("prompt") or ""):
            continue
        card = word_cards.get((q.get("item_key") or "").strip().lower()) or {}
        live = card.get("audio_headword")
        if live:
            q["audio_url"] = live


def _attach_article_urls(questions: list[dict]) -> None:
    """For questions that reference a Wiki article (grammar), resolve the public
    URL (/grammar/<category>/<slug>) so the player can show a 'review' link on a
    wrong answer. Best-effort — leaves article_url unset if grammar_service or the
    slug isn't available."""
    slugged = [q for q in questions if q.get("grammar_article_slug")]
    if not slugged:
        return
    try:
        from services.grammar_content import grammar_service
        by_slug = grammar_service.articles_by_slug
    except Exception:  # noqa: BLE001
        return
    for q in slugged:
        art = by_slug.get(q["grammar_article_slug"])
        if art and art.get("category"):
            q["article_url"] = f"/grammar/{art['category']}/{q['grammar_article_slug']}"
