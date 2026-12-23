"""Read-only per-lesson report for a Course class assignment (LESSONREPORT-0043).

Zero writes, zero reconcile/"vá sổ" calls, zero notifications, zero paid AI.
Reuses ``course_bank_key_fingerprint``, ``select_first_quiz_answers`` and
``grade_attempt`` from ``services.quiz_service`` so verdict and report math
cannot drift apart.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from datetime import datetime, timezone

from fastapi import HTTPException

from database import supabase_admin
from models.course_lesson_report import (
    CourseLessonClassRow,
    CourseLessonLearnerCell,
    CourseLessonLearnerRow,
    CourseLessonMeta,
    CourseLessonReport,
    CourseLessonReportAssignment,
    CourseLessonReportBank,
    CourseLessonReportClass,
    CourseLessonReportTagSources,
)
from services import quiz_service
from services.class_assignment_service import _at, assignment_timer_state
from services.class_membership_service import left_memberships_for_cohort
from services.quiz_service._common import (
    COURSE_COMPLETION_MASTERY,
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    _REPORT_IDS,
    _is_course_quiz_question,
    _recorded_next_action,
    _report_pages,
    course_completion_mode,
    course_required_sections,
    mastery_config,
)

logger = logging.getLogger(__name__)

LESSON_WEAK_PCT = 60
UNTAGGED_TAG = "untagged"
_LESSON_CODE_RE = re.compile(r"^B([0-9]{2})$")
_ITEM_KEY_LESSON_RE = re.compile(r"^buổi\s+([0-9]{1,2})$")
_REVISION_WARNING = "Nhãn buổi được đọc từ bộ đề hiện tại."


def _match_lesson_code(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if _LESSON_CODE_RE.fullmatch(text):
        return text
    return None


def _match_item_key_lesson(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    normalized = unicodedata.normalize("NFC", raw).strip().casefold()
    match = _ITEM_KEY_LESSON_RE.fullmatch(normalized)
    if not match:
        return None
    number = int(match.group(1))
    if number < 0 or number > 99:
        return None
    return f"B{number:02d}"


def lesson_tag_map(
    bank: dict, questions: list[dict],
) -> tuple[dict[str, str | None], str, dict[str, int], int]:
    """Resolve at most one ``BNN`` lesson tag per auto-graded quiz question (FR-001).

    Precedence:
    1. ``bank.meta.lesson_map[qid]`` matching ``^B[0-9]{2}$``
    2. ``quiz_questions.skill`` matching ``^B[0-9]{2}$``
    3. ``quiz_questions.item_key`` matching ``Buổi NN`` (NFC, trimmed, casefold)
    4. untagged (``None``)

    Never reads ``subtype``/``dang``, ``points``, or attempt fields.
    """
    raw_map = (bank.get("meta") or {}).get("lesson_map")
    meta_map = raw_map if isinstance(raw_map, dict) else {}

    tag_by_qid: dict[str, str | None] = {}
    sources = {"meta": 0, "skill": 0, "item_key": 0}
    conflicts = 0
    tagged = 0
    untagged = 0

    for q in questions:
        qid = q.get("qid")
        if not qid or not _is_course_quiz_question(q):
            continue
        candidates = (
            ("meta", _match_lesson_code(meta_map.get(qid))),
            ("skill", _match_lesson_code(q.get("skill"))),
            ("item_key", _match_item_key_lesson(q.get("item_key"))),
        )
        winner_source: str | None = None
        winner_tag: str | None = None
        has_conflict = False
        for src, tag in candidates:
            if tag is None:
                continue
            if winner_tag is None:
                winner_source = src
                winner_tag = tag
            elif tag != winner_tag:
                has_conflict = True
        tag_by_qid[str(qid)] = winner_tag
        if winner_tag is not None and winner_source is not None:
            sources[winner_source] += 1
            tagged += 1
            if has_conflict:
                conflicts += 1
        else:
            untagged += 1

    if tagged == 0:
        coverage = "none"
    elif untagged == 0:
        coverage = "complete"
    else:
        coverage = "partial"
    return tag_by_qid, coverage, sources, conflicts


def _lesson_sort_key(tag: str) -> tuple[int, int, str]:
    if tag == UNTAGGED_TAG:
        return (1, 999, tag)
    match = _LESSON_CODE_RE.fullmatch(tag)
    if match:
        return (0, int(match.group(1)), tag)
    return (0, 998, tag)


def _lesson_label(tag: str) -> str:
    if tag == UNTAGGED_TAG:
        return "Chưa gắn buổi"
    return tag


def _read_live_revision(db, bank_id: str) -> str:
    try:
        data = db.rpc(
            "quiz_course_bank_assignment_revision", {"p_bank_id": bank_id},
        ).execute().data
    except Exception as exc:  # noqa: BLE001
        logger.error("[lesson-report] revision read failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(
            500, "Không đọc được phiên bản bộ bài tập. Vui lòng thử lại.",
        ) from None
    if isinstance(data, list):
        data = data[0] if data else None
        if isinstance(data, dict):
            data = next(iter(data.values()), None)
    return str(data or "").strip()


def _latest_single_attempt_entry(item: dict, pass_pct: float) -> dict | None:
    mastery = item.get("mastery") if isinstance(item.get("mastery"), dict) else {}
    attempts = [a for a in (mastery.get("attempts") or []) if isinstance(a, dict)]
    for entry in reversed(attempts):
        if entry.get("phase") not in (None, "run"):
            continue
        action = _recorded_next_action(entry, pass_pct)
        if action in {"completed", "timed_out"} or entry.get("completed") or entry.get("pct") is not None:
            return entry
    return None


def _item_row_state(
    item: dict,
    *,
    student: dict | None,
    completion_mode: str,
    pass_pct: float,
    sessions: list[dict],
) -> tuple[str, dict | None]:
    if not student or not student.get("user_id"):
        return "no_account", None
    if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT:
        entry = _latest_single_attempt_entry(item, pass_pct)
        if entry is not None:
            action = _recorded_next_action(entry, pass_pct)
            if action == "timed_out" or entry.get("timed_out"):
                return "timed_out", entry
            return "graded", entry
    else:
        mastery = item.get("mastery") if isinstance(item.get("mastery"), dict) else {}
        attempts = [a for a in (mastery.get("attempts") or []) if isinstance(a, dict)]
        finalized = [
            a for a in attempts
            if _recorded_next_action(a, pass_pct) == "timed_out"
            or a.get("timed_out")
            or a.get("completed")
            or a.get("pct") is not None
        ]
        has_verdict = bool(item.get("passed_at") or item.get("submitted_at") or finalized)
        if has_verdict:
            timed_out = any(
                _recorded_next_action(a, pass_pct) == "timed_out" or a.get("timed_out")
                for a in finalized
            )
            return ("timed_out" if timed_out else "graded"), (finalized[-1] if finalized else None)
    if sessions or item.get("opened_at"):
        return "in_progress", None
    return "untouched", None


def _check_revision_or_raise(
    db,
    *,
    assignment: dict,
    bank_id: str,
    key: dict[str, dict],
    graded_items: list[dict],
    graded_qids: set[str],
) -> tuple[str, list[str]]:
    cfg = assignment.get("content_config") or {}
    frozen = str(cfg.get("bank_revision") or "").strip()
    if not frozen:
        return "unknown", [_REVISION_WARNING]
    live = _read_live_revision(db, bank_id)
    if live and live == frozen:
        return "verified", []
    # Fallback: keys_verified only if EVERY graded item's mastery.bank_rev matches
    # the live qid:answer fingerprint AND every graded qid still exists in key.
    live_fp = quiz_service.course_bank_key_fingerprint(key)
    all_qids_present = all(qid in key for qid in graded_qids)
    all_items_match = bool(graded_items) and all(
        str((item.get("mastery") or {}).get("bank_rev") or "").strip() == live_fp
        for item in graded_items
    )
    if not graded_items and all_qids_present and live:
        # No graded items yet, but the live revision already drifted from frozen.
        all_items_match = False
    if all_qids_present and all_items_match:
        return "keys_verified", [_REVISION_WARNING]
    raise HTTPException(
        status_code=409,
        detail={
            "code": "lesson_report_revision_drift",
            "detail": "Bộ đề đã bị sửa sau khi giao bài nên báo cáo theo buổi không hiển thị số liệu.",
        },
    )


def _chunked(values: list[str], size: int = _REPORT_IDS):
    for i in range(0, len(values), size):
        yield values[i:i + size]


def _weakest_tags(rows: list[tuple[str, float | None, bool]], limit: int = 3) -> list[str]:
    candidates = [
        (pct, _lesson_sort_key(tag)[1], tag)
        for tag, pct, weak in rows
        if weak and pct is not None and tag != UNTAGGED_TAG
    ]
    candidates.sort()
    return [tag for _, _, tag in candidates[:limit]]


def _class_weakest_tags(rows: list[tuple[str, float | None]], limit: int = 3) -> list[str]:
    candidates = [
        (pct, _lesson_sort_key(tag)[1], tag)
        for tag, pct in rows
        if pct is not None and tag != UNTAGGED_TAG
    ]
    candidates.sort()
    return [tag for _, _, tag in candidates[:limit]]


def build_lesson_report(
    *,
    cohort_id: str,
    assignment_id: str,
    assignment: dict,
    db=None,
) -> CourseLessonReport:
    """Build the read-only lesson report for one Course assignment."""
    client = db or supabase_admin
    if assignment.get("skill") != "course":
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    cfg = assignment.get("content_config") or {}
    runtime = cfg.get("runtime") or {}
    if runtime.get("kind") == "advanced_vocab":
        raise HTTPException(
            status_code=422,
            detail={
                "code": "lesson_report_not_applicable",
                "detail": "Báo cáo theo buổi không áp dụng cho bài Advanced Vocabulary.",
            },
        )
    bank_id = str(assignment.get("content_id") or "").strip()
    if not bank_id:
        raise HTTPException(404, "Không tìm thấy bộ đề cho bài giao này.")

    bank_rows = (
        client.table("quiz_banks")
        .select("id, code, title, skill_area, meta")
        .eq("id", bank_id)
        .limit(1)
        .execute()
        .data
    ) or []
    if not bank_rows or bank_rows[0].get("skill_area") != "course":
        raise HTTPException(404, "Không tìm thấy bộ đề khoá học cho bài giao này.")
    bank = bank_rows[0]

    qrows = _report_pages(
        "quiz_questions",
        "qid, type, answer, skill, item_key, counts_toward_mastery",
        lambda q: q.eq("bank_id", bank_id),
        order="qid",
        db=client,
    )
    key = {
        str(q["qid"]): q
        for q in qrows
        if q.get("qid") and _is_course_quiz_question(q) and q.get("answer") is not None
    }
    known_non_quiz = {
        str(q["qid"])
        for q in qrows
        if q.get("qid") and q.get("type") != "writing" and not _is_course_quiz_question(q)
    }

    has_writing = any(q.get("type") == "writing" for q in qrows)
    bank_sections = [
        str(s) for s in ((bank.get("meta") or {}).get("sections") or [])
        if isinstance(s, str) and s.strip()
    ]
    stale = False
    try:
        required_sections = list(course_required_sections(assignment, db=client))
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "[lesson-report] required_sections read failed asg=%s: %s",
            assignment_id,
            exc,
        )
        required_sections = []
        stale = True
    for sec in bank_sections:
        if sec not in required_sections:
            required_sections.append(sec)
    if not required_sections:
        required_sections = ["quiz"]
    excluded_sections = [s for s in required_sections if s != "quiz"]
    if has_writing and "writing" not in excluded_sections:
        excluded_sections.append("writing")
    quiz_only = not excluded_sections

    tag_by_qid, coverage, tag_sources, tag_conflicts = lesson_tag_map(bank, qrows)
    # Count only quiz questions with an answer key so denominator matches grading.
    qids_by_tag: dict[str, list[str]] = {}
    for qid in sorted(key):
        raw_tag = tag_by_qid.get(qid)
        bucket = raw_tag if raw_tag is not None else UNTAGGED_TAG
        qids_by_tag.setdefault(bucket, []).append(qid)
    untagged_count = len(qids_by_tag.get(UNTAGGED_TAG, []))
    ordered_tags = sorted(qids_by_tag.keys(), key=_lesson_sort_key)

    items = _report_pages(
        "class_assignment_items",
        "id, student_id, passed_at, submitted_at, opened_at, score, mastery, "
        "timed_limit_minutes, timed_expires_at",
        lambda q: q.eq("assignment_id", assignment_id),
        order="id",
        db=client,
    )

    sids = sorted({str(i["student_id"]) for i in items if i.get("student_id")})
    students: dict[str, dict] = {}
    failed_students: set[str] = set()
    for chunk in _chunked(sids):
        try:
            for s in _report_pages(
                "students",
                "id, full_name, student_code, user_id, archived_at",
                lambda q, c=chunk: q.in_("id", c),
                order="id",
                db=client,
            ):
                students[str(s["id"])] = s
        except Exception as exc:  # noqa: BLE001
            logger.warning("[lesson-report] students read failed asg=%s: %s", assignment_id, exc)
            failed_students.update(chunk)
            stale = True

    left_map: dict = {}
    if sids:
        try:
            left_map = left_memberships_for_cohort(client, cohort_id, sids)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[lesson-report] left memberships read failed asg=%s: %s", assignment_id, exc)
            stale = True

    item_ids = sorted({str(i["id"]) for i in items if i.get("id")})
    sessions_by_item: dict[str, list[dict]] = {}
    failed_items: set[str] = set()
    for chunk in _chunked(item_ids):
        try:
            for s in _report_pages(
                "quiz_sessions",
                "id, class_assignment_item_id, kind, ended_by, created_at, ended_at",
                lambda q, c=chunk: q.in_("class_assignment_item_id", c),
                order="id",
                db=client,
            ):
                iid = str(s.get("class_assignment_item_id") or "")
                sessions_by_item.setdefault(iid, []).append(s)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[lesson-report] sessions read failed asg=%s: %s", assignment_id, exc)
            failed_items.update(chunk)
            stale = True

    all_session_ids = sorted({
        str(s["id"])
        for s_list in sessions_by_item.values()
        for s in s_list
        if s.get("id")
    })
    attempts_by_session: dict[str, list[dict]] = {}
    failed_sessions: set[str] = set()
    for chunk in _chunked(all_session_ids):
        try:
            for a in _report_pages(
                "quiz_attempts",
                "id, session_id, qid, answer_given, created_at",
                lambda q, c=chunk: q.in_("session_id", c),
                order="id",
                db=client,
            ):
                sid = str(a.get("session_id") or "")
                attempts_by_session.setdefault(sid, []).append(a)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[lesson-report] attempts read failed asg=%s: %s", assignment_id, exc)
            failed_sessions.update(chunk)
            stale = True

    m_cfg = mastery_config(assignment)
    pass_pct = m_cfg["pass_pct"]
    completion_mode = course_completion_mode(assignment)
    due = _at(assignment.get("due_at"))
    sealed = bool(due and datetime.now(timezone.utc) > due)

    # First pass: determine states and collect graded items + raw qids for FR-008.
    prepared: list[tuple[dict, dict | None, str, dict | None, list[dict], list[dict]]] = []
    graded_items_for_rev: list[dict] = []
    all_graded_qids: set[str] = set()
    unmatched_answers = 0

    for item in items:
        iid = str(item["id"])
        sid = str(item.get("student_id") or "")
        student = students.get(sid)
        item_sessions = sessions_by_item.get(iid, [])
        if sid in failed_students:
            state, latest_entry = "unreadable", None
        else:
            state, latest_entry = _item_row_state(
                item,
                student=student,
                completion_mode=completion_mode,
                pass_pct=pass_pct,
                sessions=item_sessions,
            )
        if iid in failed_items and state in {"graded", "timed_out", "untouched"}:
            state = "unreadable"

        selected_sessions: list[dict] = []
        raw_attempts: list[dict] = []
        if state in {"graded", "timed_out"}:
            graded_items_for_rev.append(item)
            if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT and latest_entry is not None:
                listed_ids = [str(x) for x in (latest_entry.get("sessions") or []) if x]
                by_id = {str(s["id"]): s for s in item_sessions if s.get("id")}
                if not listed_ids or any(s_id not in by_id for s_id in listed_ids):
                    state = "unreadable"
                    stale = True
                else:
                    selected_sessions = [by_id[s_id] for s_id in listed_ids]
            else:
                selected_sessions = [
                    s for s in item_sessions if (s.get("kind") or "run") == "run"
                ]
                if not selected_sessions:
                    state = "unreadable"
                    stale = True

            if state in {"graded", "timed_out"}:
                if any(str(s["id"]) in failed_sessions for s in selected_sessions):
                    state = "unreadable"
                    stale = True
                else:
                    for s in selected_sessions:
                        for a in attempts_by_session.get(str(s["id"]), []):
                            raw_attempts.append(a)
                            qid = a.get("qid")
                            if qid:
                                all_graded_qids.add(str(qid))

        prepared.append((item, student, state, latest_entry, selected_sessions, raw_attempts))

    # Revision check (FR-008): 409 with zero numbers on drift.
    # Only enforce qid existence against non-supplemental qids so legacy inline
    # supplements do not falsely trigger drift.
    check_qids = {qid for qid in all_graded_qids if qid not in known_non_quiz}
    revision_state, warnings = _check_revision_or_raise(
        client,
        assignment=assignment,
        bank_id=bank_id,
        key=key,
        graded_items=graded_items_for_rev,
        graded_qids=check_qids,
    )

    if coverage == "none":
        lessons_meta: list[CourseLessonMeta] = []
        class_result = CourseLessonReportClass(
            counted=0,
            assigned=len(items),
            sample_low=True,
            lessons=[],
            weakest=[],
        )
        learner_rows = [
            CourseLessonLearnerRow(
                student_id=str(item.get("student_id") or ""),
                name=student.get("full_name") if student else None,
                student_code=student.get("student_code") if student else None,
                state=state,
                unreadable=(state == "unreadable"),
                moved_or_archived=bool(
                    (student and student.get("archived_at"))
                    or (str(item.get("student_id") or "") in left_map)
                ),
                score=(float(item["score"]) if item.get("score") is not None else None),
                baseline=("first_attempt" if completion_mode == COURSE_COMPLETION_MASTERY else None),
                quiz_only=quiz_only,
            )
            for item, student, state, _entry, _ss, _ra in prepared
        ]
        return CourseLessonReport(
            assignment=CourseLessonReportAssignment(
                id=str(assignment["id"]),
                title=assignment.get("title"),
                completion_mode=completion_mode,
                due_at=assignment.get("due_at"),
                sealed=sealed,
            ),
            bank=CourseLessonReportBank(
                id=bank_id,
                code=bank.get("code"),
                title=bank.get("title"),
                quiz_question_count=len(key),
            ),
            lesson_tags="none",
            untagged_count=untagged_count,
            tag_sources=CourseLessonReportTagSources(**tag_sources),
            tag_conflicts=tag_conflicts,
            excluded_sections=excluded_sections,
            revision_state=revision_state,
            weak_pct=LESSON_WEAK_PCT,
            lessons=lessons_meta,
            class_result=class_result,
            learners=learner_rows,
            unmatched_answers=0,
            stale=stale,
            warnings=warnings,
        )

    # Build per-learner rows and accumulate class aggregates.
    class_correct: dict[str, int] = {tag: 0 for tag in ordered_tags}
    class_weak_learners: dict[str, int] = {tag: 0 for tag in ordered_tags}
    counted = 0
    learner_rows: list[CourseLessonLearnerRow] = []

    for item, student, state, _entry, _ss, raw_attempts in prepared:
        sid = str(item.get("student_id") or "")
        moved_or_archived = bool(
            (student and student.get("archived_at")) or (sid in left_map)
        )
        score_val = float(item["score"]) if item.get("score") is not None else None
        is_mastery = completion_mode == COURSE_COMPLETION_MASTERY

        if state not in {"graded", "timed_out"}:
            learner_rows.append(CourseLessonLearnerRow(
                student_id=sid,
                name=student.get("full_name") if student else None,
                student_code=student.get("student_code") if student else None,
                state=state,
                unreadable=(state == "unreadable"),
                moved_or_archived=moved_or_archived,
                score=score_val,
                baseline=("first_attempt" if is_mastery else None),
                quiz_only=quiz_only,
            ))
            continue

        # Partition unknown qids BEFORE calling select_first_quiz_answers so one
        # bad learner row never raises 422 for the whole class.
        in_bank_attempts: list[dict] = []
        row_unmatched = 0
        for a in raw_attempts:
            qid = str(a.get("qid") or "")
            if qid in key or qid in known_non_quiz:
                in_bank_attempts.append(a)
            else:
                row_unmatched += 1
        if row_unmatched:
            unmatched_answers += row_unmatched
            stale = True

        timer = assignment_timer_state(item, assignment)
        cutoff = (
            _at(timer.get("expires_at"))
            if timer.get("is_timed") and timer.get("expires_at")
            else None
        )
        try:
            seen = quiz_service.select_first_quiz_answers(
                in_bank_attempts,
                key=key,
                known_non_quiz=known_non_quiz,
                cutoff=cutoff,
            )
        except HTTPException as exc:
            logger.warning("[lesson-report] item unreadable asg=%s item=%s: %s",
                           assignment_id, item.get("id"), exc.detail)
            stale = True
            learner_rows.append(CourseLessonLearnerRow(
                student_id=sid,
                name=student.get("full_name") if student else None,
                student_code=student.get("student_code") if student else None,
                state="unreadable",
                unreadable=True,
                moved_or_archived=moved_or_archived,
                score=score_val,
                baseline=("first_attempt" if is_mastery else None),
                quiz_only=quiz_only,
            ))
            continue

        counted += 1
        cells: list[CourseLessonLearnerCell] = []
        weak_candidates: list[tuple[str, float | None, bool]] = []
        total_correct_all = 0
        for tag in ordered_tags:
            tag_qids = qids_by_tag[tag]
            tag_total = len(tag_qids)
            answered = 0
            correct = 0
            for qid in tag_qids:
                ans = seen.get(qid)
                if ans is None:
                    continue
                answered += 1
                if quiz_service.grade_attempt(ans.get("answer_given"), key[qid].get("answer")) is True:
                    correct += 1
            total_correct_all += correct
            pct = round(correct / tag_total * 100, 1) if tag_total > 0 else None
            weak = pct is not None and pct < LESSON_WEAK_PCT
            class_correct[tag] += correct
            if weak:
                class_weak_learners[tag] += 1
            cells.append(CourseLessonLearnerCell(
                tag=tag,
                correct=correct,
                answered=answered,
                total=tag_total,
                pct=pct,
                weak=weak,
            ))
            weak_candidates.append((tag, pct, weak))

        # FR-004: reconcile single_attempt quiz-only only; mastery is first-attempt baseline.
        reconciled = False
        score_mismatch = False
        if (not is_mastery) and quiz_only and score_val is not None and key:
            reconciled = True
            computed_pct = total_correct_all / len(key) * 100
            if abs(computed_pct - score_val) > 0.05 + 1e-6:
                score_mismatch = True
                stale = True

        learner_rows.append(CourseLessonLearnerRow(
            student_id=sid,
            name=student.get("full_name") if student else None,
            student_code=student.get("student_code") if student else None,
            state=state,
            unreadable=False,
            moved_or_archived=moved_or_archived,
            score=score_val,
            score_mismatch=score_mismatch,
            reconciled=reconciled,
            baseline=("first_attempt" if is_mastery else None),
            quiz_only=quiz_only,
            lessons=cells,
            weakest=_weakest_tags(weak_candidates),
        ))

    lessons_meta = [
        CourseLessonMeta(
            tag=tag,
            label=_lesson_label(tag),
            total=len(qids_by_tag[tag]),
        )
        for tag in ordered_tags
    ]
    class_rows: list[CourseLessonClassRow] = []
    class_rank_candidates: list[tuple[str, float | None]] = []
    for tag in ordered_tags:
        tag_total = len(qids_by_tag[tag]) * counted
        correct_sum = class_correct[tag]
        pct = round(correct_sum / tag_total * 100, 1) if tag_total > 0 else None
        weak = pct is not None and pct < LESSON_WEAK_PCT
        class_rows.append(CourseLessonClassRow(
            tag=tag,
            correct=correct_sum,
            total=tag_total,
            pct=pct,
            weak=weak,
            weak_learners=class_weak_learners[tag],
        ))
        class_rank_candidates.append((tag, pct))

    learner_rows.sort(key=lambda row: ((row.name or "").casefold(), row.student_id))

    return CourseLessonReport(
        assignment=CourseLessonReportAssignment(
            id=str(assignment["id"]),
            title=assignment.get("title"),
            completion_mode=completion_mode,
            due_at=assignment.get("due_at"),
            sealed=sealed,
        ),
        bank=CourseLessonReportBank(
            id=bank_id,
            code=bank.get("code"),
            title=bank.get("title"),
            quiz_question_count=len(key),
        ),
        lesson_tags=coverage,
        untagged_count=untagged_count,
        tag_sources=CourseLessonReportTagSources(**tag_sources),
        tag_conflicts=tag_conflicts,
        excluded_sections=excluded_sections,
        revision_state=revision_state,
        weak_pct=LESSON_WEAK_PCT,
        lessons=lessons_meta,
        class_result=CourseLessonReportClass(
            counted=counted,
            assigned=len(items),
            sample_low=counted < 3,
            lessons=class_rows,
            weakest=_class_weakest_tags(class_rank_candidates),
        ),
        learners=learner_rows,
        unmatched_answers=unmatched_answers,
        stale=stale,
        warnings=warnings,
    )
