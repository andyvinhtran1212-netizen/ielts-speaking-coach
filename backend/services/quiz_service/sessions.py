"""Sessions, progress, reconciliation, and course writing state split out of ``services/quiz_service`` (0076 T010)."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import traceback

from fastapi import HTTPException

from database import supabase_admin
from services import course_outline
from services import course_writing_grader
from services import grammar_quiz_session
from services import sentence_lab_grader
from services.learner_text_clean import strip_trap_code
from services.class_archive_service import COHORT_ARCHIVED_CODE
from services.class_assignment_service import (
    _at,
    assignment_timer_state,
    is_accepting_submissions,
    item_submission_patch,
    mark_item_submitted,
)
from services.maintenance_guard import block_new_work, block_new_work_unless_resuming

from ._common import (
    WRITING_IN_FLIGHT,
    COURSE_COMPLETION_MASTERY,
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    _LAB_SERVER_ONLY,
    _REPORT_IDS,
    _assignment_item_for,
    _assignment_item_for_review,
    _course_rows_for_attempt,
    _ensure_timed_course_session,
    _is_course_quiz_question,
    _lab_public_items,
    _lab_revision_done,
    _lab_segments,
    _now,
    _recorded_next_action,
    _report_pages,
    _snapshotted_course_sections,
    _writing_row_is_broken,
    compute_course_completion,
    course_completion_mode,
    course_hand_in_score,
    course_section_attempt_no,
    course_writing_row_after_return,
    logger,
    mastery_config,
    refresh_course_completion,
)
from .read_play import (
    COURSE_AREA,
    COURSE_STAGE_SIZE,
    _SESSION_KINDS,
    _bank_meta_for_review_or_404,
    _bank_meta_or_404,
    _full_retry_boundary,
    _guarded_session_archive_gate,
    course_assignment_action,
    single_attempt_answers_sealed,
)


_ATTEMPT_FIELDS = ("client_id", "item_key", "qid", "skill", "type", "subtype",
                   "is_correct", "answer_given", "response_time_ms", "attempt_no")
_WORD_STAT_FIELDS = ("item_key", "correct_count", "wrong_count", "first_try_correct",
                     "attempts_to_master", "status", "is_difficult", "skills_passed",
                     "provisional_skill", "production_done", "credit_count")
_VALID_WORD_STATUS = ("testing", "provisional", "mastered", "carried_over")
_ENDED_BY = ("completed", "time_cap", "paused")
_MAX_ATTEMPTS_PER_CALL = 200   # batch guard


def _coerce_int(v):
    """INT columns (mig 119 response_time_ms/attempt_no) reject a fractional value.
    The client sends a performance.now() delta in ms (e.g. 5491.2999…), so Postgres
    raises 22P02 and 500s the whole attempts batch — silently losing progress. Round
    to int; None/garbage → None (nullable columns)."""
    if v is None:
        return None
    try:
        return int(round(float(v)))
    except (TypeError, ValueError):
        return None


def _log_backend_error(*, message: str, user_id: str | None = None,
                       url: str | None = None, extra: dict | None = None) -> None:
    """Best-effort persist a backend error to `error_logs` (source=backend) so a
    server-side 500 is DIAGNOSABLE later (uvicorn access logs show only the
    status, not the exception). Call from inside an `except` block — it captures
    the live traceback. NEVER raises: a logging failure must not mask the real
    error or turn a handled 500 into a crash."""
    try:
        supabase_admin.table("error_logs").insert({
            "level": "error",
            "source": "backend",
            "message": str(message)[:2000],
            "stack": traceback.format_exc()[:10000],
            "user_id": user_id,
            "url": url,
            "extra": extra or {},
            "occurred_at": _now(),
        }).execute()
    except Exception:  # noqa: BLE001
        logger.warning("[quiz] could not persist backend error to error_logs", exc_info=True)


# ── Sessions / progress ──────────────────────────────────────────────

def _owned_session(session_id: str, user_id: str) -> dict:
    try:
        rows = (
            supabase_admin.table("quiz_sessions").select("*")
            .eq("id", session_id).limit(1).execute()
        ).data
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] session lookup failed session=%s: %s", session_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn phiên làm bài. Vui lòng thử lại.") from None
    if not rows:
        raise HTTPException(404, "Không tìm thấy session")
    if rows[0]["user_id"] != user_id:
        raise HTTPException(403, "Session không thuộc về bạn")
    return rows[0]


def _grammar_bank_for_session(session: dict) -> dict | None:
    """Old admitted sessions can have NULL revision/code. Query their bank;
    never infer that absence grants an unmanaged write path after cutover."""
    try:
        rows = (supabase_admin.table('quiz_banks').select('*')
                .eq('id',session['bank_id']).limit(1).execute().data)
    except Exception as exc:
        raise grammar_quiz_session.unavailable() from exc
    if not isinstance(rows,list) or len(rows)!=1:
        raise grammar_quiz_session.unavailable()
    return rows[0] if grammar_quiz_session.is_managed(rows[0]) else None


def _assert_retake_allowed(item: dict | None) -> None:
    """A short retake is legal only after the immediately prior near-pass."""
    if not item:
        raise HTTPException(404, "Không tìm thấy bài giao còn hiệu lực")
    try:
        rows = (supabase_admin.table("class_assignment_items")
                .select("passed_at, mastery").eq("id", item["id"])
                .limit(1).execute().data) or []
        assignments = (supabase_admin.table("class_assignments")
                       .select("content_config").eq("id", item["assignment_id"])
                       .limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] retake eligibility check failed item=%s: %s", item.get("id"), exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra quyền làm bài kiểm tra lại. Vui lòng thử lại.") from None
    cur = rows[0] if rows else {}
    attempts = ((cur.get("mastery") or {}).get("attempts")) or []
    cfg = mastery_config(assignments[0] if assignments else None)
    prior = _recorded_next_action(attempts[-1] if attempts else None,
                                  cfg["pass_pct"])
    if cur.get("passed_at") or prior != "retake":
        raise HTTPException(422, "Lượt gần nhất không thuộc mức gần đạt — "
                                 "không thể mở bài kiểm tra lại 20 câu.")


def start_session(
    *, user_id: str, bank_id: str, kind: str = "run",
    assignment_item_id: str | None = None,
    grammar_revision: str | None = None, admission_kind: str | None = None,
    text_match_policy: str | None = None, course_lesson_id: str | None = None,
) -> dict:
    """Create a session and return {session_id, resume} — resume = prior word_stats
    so the engine continues carry-over.

    Resume is read BEFORE the session is created and FAILS CLOSED: if the read
    errors we must NOT start a fresh-looking session, because the first /progress
    upsert would then overwrite a previously mastered/provisional word with lower
    counts. A read failure → 500, no session row, no destructive write."""
    bank = _bank_meta_or_404(bank_id, user_id)   # cổng (published HOẶC bài giao)
    if text_match_policy is not None and text_match_policy != 'qid-exact-v1':
        raise HTTPException(422,{'error_code':'grammar_text_match_policy_invalid',
            'message':'Xác nhận cách chấm Grammar không hợp lệ.'})
    if kind not in _SESSION_KINDS:
        raise HTTPException(422, "kind phải là 'run' hoặc 'retake'")
    verified_course_lesson_id: str | None = None
    if course_lesson_id is not None and str(course_lesson_id).strip():
        if assignment_item_id or kind != "run" or bank.get("skill_area") == COURSE_AREA:
            raise HTTPException(422, "Chỉ bài luyện tập mở từ bài giảng mới gắn được mã bài giảng.")
        if not course_outline.is_course_lesson_binding_ready(db=supabase_admin):
            raise HTTPException(503, "Luyện tập theo bài giảng đang chờ cập nhật hệ thống. Vui lòng thử lại sau.")
        verified_lesson = course_outline.verify_practice_course_lesson(
            user_id, bank, course_lesson_id, db=supabase_admin,
        )
        if verified_lesson and admission_kind != "review":
            verified_course_lesson_id = str(verified_lesson["id"])
    # FR-016 maintenance: a self-practice (non-Course) quiz session is always new work.
    # A Course session is judged below, once the assignment item is known.
    if bank.get("skill_area") != COURSE_AREA:
        block_new_work()
    if kind == "retake" and bank.get("skill_area") != COURSE_AREA:
        # Kiểm tra lại là khái niệm của cổng thuộc-bài; bank tự chọn không có
        # ngưỡng đạt nên một phiên 'retake' ở đó chỉ làm nhiễu số liệu.
        raise HTTPException(422, "Chỉ bài tập theo buổi mới có kiểm tra lại")
    if grammar_quiz_session.is_managed(bank):
        if assignment_item_id or kind != 'run':
            raise HTTPException(422,'Lượt Grammar tự chọn không thuộc bài giáo trình hoặc retake.')
        return grammar_quiz_session.start(supabase_admin,user_id=user_id,bank=bank,
            revision=grammar_revision,admission_kind=admission_kind,
            text_match_policy=text_match_policy,course_lesson_id=verified_course_lesson_id)
    if grammar_revision is not None or admission_kind is not None:
        raise HTTPException(409,'Bộ đề này chưa có phiên bản Grammar cần xác nhận. Hãy tải lại.')
    # Absent/empty legacy META permits a harmless supported redundant ACK.
    # A stored nonempty/invalid unmanaged policy must never enter legacy starts.
    grammar_quiz_session.validate_bank_policy(bank)
    resume = get_resume(user_id=user_id, bank_id=bank_id)   # raises on read failure
    # Ghi lại mục bài giao NGAY LÚC TẠO PHIÊN, không đoán về sau. Suy ra "lượt
    # này thuộc bài giao nào" từ thời điểm và người làm là một phép đoán, và phép
    # đoán ấy đã sai đủ nhiều lần (mig 181) để không đáng làm lại.
    item = ((_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ) if assignment_item_id else _assignment_item_for(bank_id, user_id))
            if bank.get("skill_area") == COURSE_AREA else None)
    first_session_id = None
    if bank.get("skill_area") == COURSE_AREA and item is None:
        # The gate above just saw a live give, so "none" here is a failed or raced
        # read. A session tied to no give would be graded answer by answer, even
        # for a one-sitting test.
        raise HTTPException(503, "Chưa tải được bài giao. Vui lòng thử lại.")
    if bank.get("skill_area") == COURSE_AREA:
        # FR-016 maintenance: an assignment the learner already opened (its clock
        # has an opened_at) is a run in progress and keeps working; a first run is new work.
        block_new_work_unless_resuming(lambda: bool(item and item.get("opened_at")))
        course_assignment = {
            # `_assignment_item_for` already admitted only a currently
            # published assignment.  Keep that truth in the reduced snapshot:
            # `course_assignment_action()` treats a snapshot without `status`
            # as closed, which made every single-attempt stage after the first
            # return 409 even though the timed-session RPC still allowed it.
            "status": "published",
            "publish_at": None,
            "content_config": (item or {}).get("content_config") or {},
            "due_at": (item or {}).get("due_at"),
        }
        if course_completion_mode(course_assignment) == COURSE_COMPLETION_SINGLE_ATTEMPT:
            if kind != "run":
                raise HTTPException(422, "Bài một lượt không mở revision hoặc lượt làm lại.")
            if course_assignment_action(item, course_assignment) == "review":
                raise HTTPException(409, "Bài một lượt đã được thu và chỉ còn chế độ xem kết quả.")
        timer = assignment_timer_state(item, course_assignment)
        timed_course = bool(timer.get("is_timed"))
        item, first_session_id = _ensure_timed_course_session(
            item, user_id=user_id, bank_id=bank_id, code=bank.get("code"),
            kind=kind, create_if_missing=True,
        )
    else:
        timed_course = False
    if kind == "retake" and not timed_course:
        _assert_retake_allowed(item)
    row = {
        "user_id": user_id, "bank_id": bank_id, "code": bank.get("code"),
        "class_assignment_item_id": (item or {}).get("id"),
    }
    if verified_course_lesson_id is not None:
        row["course_lesson_id"] = verified_course_lesson_id
    # Chỉ ghi cột `kind` khi khác mặc định: giữ cho MỌI luồng quiz đang chạy
    # (vocab, grammar) không phụ thuộc migration 189 — chúng không bao giờ tạo
    # phiên retake.
    if kind != "run":
        row["kind"] = kind
    if first_session_id:
        session_id = first_session_id
    elif timed_course:
        # An explicit timed start asks the locked RPC to create when no current
        # session exists.  Falling back to an INSERT here would reopen the race
        # with archive, membership removal, due_at, and the expiry reaper.
        raise HTTPException(500, "Chưa tạo được session trong giao dịch đồng hồ.")
    else:
        try:
            res = supabase_admin.table("quiz_sessions").insert(row).execute()
        except Exception as exc:  # noqa: BLE001
            if verified_course_lesson_id is not None and course_outline.is_course_lesson_binding_schema_error(exc):
                course_outline.clear_course_lesson_binding_cache()
                raise HTTPException(503, "Luyện tập theo bài giảng đang chờ cập nhật hệ thống. Vui lòng thử lại sau.") from None
            if bank.get('code') in grammar_quiz_session.REVIEWED_SOURCES:
                raise grammar_quiz_session.storage_error(exc) from exc
            logger.error("[quiz] session insert failed bank=%s: %s", bank_id, exc, exc_info=True)
            raise HTTPException(500, "Lỗi tạo phiên làm bài. Vui lòng thử lại.") from None
        if not res.data:
            raise HTTPException(500, "Insert session không trả về dòng nào")
        session_id = res.data[0]["id"]
    response = {"session_id": session_id, "resume": resume}
    if item:
        from services import course_result_release as _release_mod
        # N-M2: gate word-stat signals on sealed_correctness (level < 2), not sealed_score.
        if _release_mod.result_gate(item.get("id"), user_id=user_id, item=item, db=supabase_admin).sealed_correctness:
            response["resume"] = _strip_word_stat_rows(resume or [])
        response["timer"] = assignment_timer_state(
            item, {
                "content_config": item.get("content_config") or {},
                "due_at": item.get("due_at"),
            },
        )
    return response


_WORD_STAT_SECRET_FIELDS = (
    "correct_count",
    "wrong_count",
    "first_try_correct",
    "attempts_to_master",
    "status",
    "is_difficult",
    "skills_passed",
    "provisional_skill",
    "production_done",
    "credit_count",
)


def _strip_word_stat_rows(rows: list[dict]) -> list[dict]:
    return [
        {**r, **{f: None for f in _WORD_STAT_SECRET_FIELDS if f in r}}
        if isinstance(r, dict) else r
        for r in (rows or [])
    ]


def _redact_resume_if_gated(user_id: str, bank_id: str, rows: list[dict]) -> list[dict]:
    """FR-100: strip word-stat signals while any test on this bank is unreleased.

    A failed lookup refuses the read, like the word-stat read above it: blanked
    rows would look like "no progress" and be saved over the real counts.
    """
    if not rows:
        return rows
    from services import course_result_release as _release_mod
    try:
        gates = _release_mod.learner_bank_gates(user_id, [bank_id], db=supabase_admin)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] resume gate lookup failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc tiến độ. Vui lòng thử lại.") from None
    # N-M2: gate word-stat signals on sealed_correctness (level < 2), not sealed_score.
    if any(g.sealed_correctness for g in gates.get(str(bank_id), [])):
        return _strip_word_stat_rows(rows)
    return rows


def get_resume(*, user_id: str, bank_id: str) -> list[dict]:
    """ALL prior word_stats for this user+bank (incl. mastered), so a new session
    resumes progress truthfully — mastered words stay mastered (not re-asked) and
    in-progress words keep their partial credit, instead of restarting from zero.

    FAILS CLOSED: a read error raises (not []), so the caller never proceeds with
    empty resume and clobbers existing progress on the next snapshot upsert."""
    try:
        rows = (
            supabase_admin.table("quiz_word_stats").select(
                "item_key, correct_count, wrong_count, first_try_correct, "
                "attempts_to_master, status, is_difficult, skills_passed, "
                "provisional_skill, production_done, credit_count"
            )
            .eq("user_id", user_id).eq("bank_id", bank_id)
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] resume read failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc tiến độ. Vui lòng thử lại.") from None
    return _redact_resume_if_gated(user_id, bank_id, rows)


def close_dead_course_sessions(db, *, idle_minutes: int = 120,
                              commit: bool = False) -> list[dict]:
    """Đóng sổ những phiên bài-theo-buổi CHẮC CHẮN đã chết. Trả về việc đã/sẽ làm.

    ── Vì sao cần ──────────────────────────────────────────────────────────
    Học viên báo "em có làm lại vài chặng" mà web không ghi lại. Đúng: một
    phiên bỏ giữa chừng nằm LƠ LỬNG — `ended_at` NULL nên nó không phải bản
    ghi, mà cũng chẳng ai đang làm nó. Nó không hiện ở đâu cả.

    Đo prod 06/08: 29 phiên như vậy mang 90 câu đã trả lời. Các CÂU thì không
    mất (`course_answer_report` đọc mọi phiên 'run', không lọc `ended_at`) —
    thứ mất là CÔNG SỨC: không chỗ nào nói em ấy đã làm chặng này ba lần.

    Đóng sổ chúng biến một khoảng lơ lửng thành một bản ghi đọc được.

    ── VÌ SAO KHÔNG ĐÓNG BỪA ───────────────────────────────────────────────
    Một phiên vừa mở hai phút trước cũng có `ended_at` NULL — vì em ấy ĐANG
    LÀM. Đóng nó là cướp bài khỏi tay người đang viết. Nên đòi ĐỦ CẢ HAI:

      · lặng ít nhất `idle_minutes` (tính từ lượt làm CUỐI, không phải từ lúc
        mở — một phiên mở lâu mà vẫn đang gõ thì vẫn sống), VÀ
      · đã có một phiên KHÁC của cùng mục bắt đầu SAU nó — bằng chứng chính em
        ấy đã bỏ nó mà đi tiếp.

    `ended_by='abandoned'`, KHÔNG phải `'completed'`: nó chưa bao giờ xong, và
    mọi phép đếm chặng/xét đạt đều lọc đúng `'completed'`.

    `commit=False` là mặc định: chạy thử trước, đọc xem nó định làm gì, rồi mới
    cho ghi. Một lượt quét ghi vào bảng của học viên không được là lượt chạy
    đầu tiên ai đó nhìn thấy.
    """
    plan: list[dict] = []
    try:
        rows = _report_pages(
            "quiz_sessions",
            "id, user_id, bank_id, kind, ended_at, started_at, created_at, "
            "class_assignment_item_id",
            lambda q: q.not_.is_("class_assignment_item_id", "null"), db=db)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] close-dead: không đọc được phiên: %s", exc)
        return plan
    runs = [r for r in rows if (r.get("kind") or "run") == "run"]
    dead_ids = [r["id"] for r in runs if not r.get("ended_at")]
    if not dead_ids:
        return plan

    att: dict[str, list[dict]] = {}
    try:
        for c in _chunks(dead_ids):
            for a in _report_pages("quiz_attempts", "session_id, qid, is_correct, created_at",
                                   lambda q, c=c: q.in_("session_id", c), db=db):
                att.setdefault(a["session_id"], []).append(a)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] close-dead: không đọc được lượt làm: %s", exc)
        return plan

    # Phiên bắt đầu SAU nó, cùng mục — bằng chứng em ấy đã bỏ nó mà đi tiếp.
    by_item: dict[str, list[dict]] = {}
    for r in runs:
        by_item.setdefault(r["class_assignment_item_id"], []).append(r)

    cutoff = datetime.now(timezone.utc) - timedelta(minutes=idle_minutes)
    for r in runs:
        if r.get("ended_at"):
            continue
        rows_a = att.get(r["id"]) or []
        if not rows_a:
            continue           # phiên rỗng: vô hại, không có gì để ghi lại
        last = max((a.get("created_at") or "") for a in rows_a)
        last_at = _at(last)
        if not last_at or last_at > cutoff:
            continue           # em ấy có thể vẫn đang làm
        mine = r.get("started_at") or r.get("created_at") or ""
        if not any((o.get("started_at") or o.get("created_at") or "") > mine
                   for o in by_item.get(r["class_assignment_item_id"], [])
                   # Tự nó không thể muộn hơn chính nó vì phép so là NGẶT; điều
                   # kiện này là phòng thủ cho lần ai đó đổi `>` thành `>=`.
                   if o["id"] != r["id"]):
            continue           # chưa có phiên sau: chưa chắc đã bỏ
        seen: set[str] = set()
        right = 0
        for a in sorted(rows_a, key=lambda x: x.get("created_at") or ""):
            if a.get("qid") and a["qid"] not in seen:
                seen.add(a["qid"])
                right += 1 if a.get("is_correct") else 0
        plan.append({"session_id": r["id"], "user_id": r.get("user_id"),
                     "item_id": r["class_assignment_item_id"],
                     "ended_at": last, "total_questions": len(seen),
                     "total_correct": right})

    if commit:
        for row in plan:
            try:
                (db.table("quiz_sessions").update({
                    "ended_by": "abandoned", "ended_at": row["ended_at"],
                    "total_questions": row["total_questions"],
                    "total_correct": row["total_correct"],
                }).eq("id", row["session_id"]).is_("ended_at", "null").execute())
            except Exception as exc:  # noqa: BLE001
                logger.warning("[quiz] close-dead: ghi hỏng %s: %s", row["session_id"], exc)
    return plan


async def regrade_failed_course_writing(
    db, *, commit: bool = False, submission_id: str | None = None,
) -> list[dict]:
    """Chấm LẠI những lượt nộp tự luận còn ít nhất một câu chưa chấm được.

    Lượt nộp tự luận chỉ có MỘT. Khi bộ chấm hỏng, dòng vẫn được ghi với mọi câu
    `ok=None` — bài của em ấy còn nguyên, nhưng lượt thì đã tiêu, và không đường
    nào chấm lại. Ngày 06/08 model `gemini-2.5-flash-lite` bị ngừng cấp và NĂM
    học viên mất lượt duy nhất của mình.

    Chấm lại từ chính CÂU ĐÃ LƯU, không nhận nội dung mới: đây là sửa một lượt
    chấm hỏng, không phải mở lại một lượt nộp.

    Một dòng có cả câu thật lẫn câu ``ok=None`` vẫn CHƯA phải bản chấm hoàn tất:
    Thanh Nhàn bị mẻ 12 câu hỏng nhưng mẻ 3 câu sau qua, và hệ thống cũ chốt
    thành 3/15. Chấm lại toàn bộ snapshot giữ một kết quả nhất quán; chỉ ghi khi
    lần chấm mới không còn câu chưa đọc được.

    ``submission_id`` cho phép phục hồi đúng một lượt trước, rồi mới mở rộng
    batch nếu cần; không bắt thao tác production phải quét và ghi mọi học viên.

    `commit=False` là mặc định: đọc xem nó định làm gì trước đã.
    """
    out: list[dict] = []
    try:
        rows = _report_pages("course_writing_submissions",
                             "id, user_id, bank_id, class_assignment_item_id, "
                             "attempt_no, items, total, clean, graded_at",
                             (lambda q: q.eq("id", submission_id))
                             if submission_id else (lambda q: q), db=db)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-writing] regrade: không đọc được lượt nộp: %s", exc)
        return out

    for r in rows:
        items = r.get("items") or []
        if not items or all(i.get("ok") is not None for i in items):
            continue
        # Kho viết câu Course 5 không bao giờ lưu câu chưa chấm (hỏng là không
        # ghi gì), và bộ chấm Course 1 không hiểu khóa chấm của nó: bỏ qua.
        if any(i.get("mode") in sentence_lab_grader.MODES for i in items):
            continue
        batch = [{"qid": i.get("qid"), "prompt": i.get("prompt") or "",
                  "explain": i.get("explain") or "", "answer": i.get("answer") or ""}
                 for i in items]
        graded, model_name = await course_writing_grader.grade(
            batch, usage_user_id=r.get("user_id"),
        )
        clean = sum(1 for g in graded if g.get("ok") is True)
        still_broken = any(g.get("ok") is None for g in graded)
        plan = {"id": r["id"], "user_id": r.get("user_id"), "total": len(graded),
                "clean": clean, "model": model_name, "fixed": not still_broken,
                "failed_before": sum(i.get("ok") is None for i in items)}
        out.append(plan)
        if commit and not still_broken:
            # Vẫn hỏng thì KHÔNG ghi: ghi đè một bản hỏng bằng một bản hỏng khác
            # chỉ làm mất dấu vết lần đầu.
            try:
                (db.table("course_writing_submissions")
                 .update({"items": graded, "clean": clean, "model": model_name,
                          "graded_at": _now()})
                 .eq("id", r["id"]).execute())
            except Exception as exc:  # noqa: BLE001
                logger.warning("[course-writing] regrade: ghi hỏng %s: %s", r["id"], exc)
                plan["fixed"] = False
                continue
            # ĐỒNG BỘ ĐIỂM SANG SỔ LỚP.
            #
            # Lượt nộp hỏng đã ghi 0 vào `class_assignment_items.score`, và cả
            # trang của học viên lẫn bảng của giáo viên đọc CỘT ẤY. Sửa mỗi bản
            # chấm thì chi tiết nói 9/10 còn sổ vẫn nói 0 — hai màn hình cãi
            # nhau về cùng một em (codex #970).
            #
            # `mark_item_submitted` không dùng được: nó luỹ đẳng, chỉ ghi khi
            # `submitted_at` còn trống, mà ở đây nó đã có. Ghi thẳng cột điểm.
            item_id = r.get("class_assignment_item_id")
            # CÙNG luật với ba đường kia. Bộ đề có trắc nghiệm thì điểm của
            # mục là kết quả trắc nghiệm — chấm lại bài viết không được động
            # vào nó (codex cục bộ 07/08: đây là người ghi thứ TƯ, và chốt
            # điểm-danh hụt nó vì nó chia cho `len(graded)` chứ không cho
            # `total`).
            pct = course_hand_in_score(
                has_mcq=bank_has_mcq(r.get("bank_id")),
                clean=clean, total=len(graded))
            is_current_attempt = True
            if item_id:
                try:
                    def _read_item_mastery() -> list[dict]:
                        return (db.table("class_assignment_items")
                                .select("id, mastery")
                                .eq("id", item_id).execute().data) or []

                    item_rows = await asyncio.to_thread(_read_item_mastery)
                    if item_rows:
                        is_current_attempt = (
                            int(r.get("attempt_no") or 1)
                            == course_section_attempt_no(item_rows[0])
                        )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[course-writing] regrade: không đọc được lượt mục "
                                   "item=%s: %s", item_id, exc)
                    is_current_attempt = False
            if item_id and pct is not None and is_current_attempt:
                try:
                    (db.table("class_assignment_items")
                     .update({"score": pct})
                     .eq("id", item_id).execute())
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[course-writing] regrade: đồng bộ điểm hỏng "
                                   "item=%s: %s", item_id, exc)
            # Bank nhiều phần không lấy điểm Writing ghi đè điểm tổng; nó đọc
            # checklist canonical. Thanh Nhàn đang có writing=3/15 trong
            # `mastery`, nên sửa mỗi submission vẫn để hai màn hình cãi nhau.
            if item_id and is_current_attempt and db is supabase_admin:
                try:
                    refresh_course_completion(
                        user_id=r.get("user_id"), bank_id=r.get("bank_id"),
                        item_id=item_id,
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[course-writing] regrade: làm mới tiến độ hỏng "
                                   "item=%s: %s", item_id, exc)
                    plan["completion_pending"] = True
    return out


def _course_answered_qids(session_ids: list[str]) -> set[str] | None:
    """qid đã trả lời trong các phiên ĐÃ CHỐT. Hỏng thì trả None.

    None, KHÔNG phải tập rỗng. Rỗng đọc ra là "em ấy chưa làm câu nào" — một
    khẳng định mà một lượt đọc hỏng không chứng minh được, và tin nó là đẩy một
    em đã xong 8 chặng về chặng 0 rồi mở phiên mới: tái tạo đúng cảnh bỏ rơi bài
    mà cả thay đổi này sinh ra để chấm dứt (codex PR 963).
    """
    out: set[str] = set()
    if not session_ids:
        return out
    try:
        for c in _chunks(session_ids):
            for a in _report_pages("quiz_attempts", "qid",
                                   lambda q, c=c: q.in_("session_id", c)):
                if a.get("qid"):
                    out.add(a["qid"])
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] course-resume answered read failed: %s", exc)
        return None
    return out


def grade_attempt(answer_given, answer) -> bool | None:
    """Đúng/sai của MỘT lượt làm. `None` = đề không so được, nơi gọi tự lo.

    ── Vì sao phải có MỘT hàm ───────────────────────────────────────────────
    Trước đây ba mặt đọc chấm ba kiểu:

      · `course_verdict`        so CHUỖI  → `"01"` khác `"1"` ⇒ SAI
      · `course_answer_report`  parse SỐ  → `int("01") == 1` ⇒ ĐÚNG
      · bảng lớp `_ok`          parse SỐ, hỏng thì lùi về cờ client

    Cùng một lượt làm, ba con số. Học viên đọc một kiểu, giáo viên đọc kiểu
    khác, và cổng thuộc bài kết luận kiểu thứ ba (codex #970).

    ── KHÔNG bao giờ lùi về cờ của client khi đề CÓ đáp án ──────────────────
    `is_correct` trong `quiz_attempts` là lời CLIENT gửi lên: `log_progress`
    nhận nguyên nó. Một payload sửa tay khai `answer_given="x"` kèm
    `is_correct=true` sẽ được hai mặt đọc kia tính là ĐÚNG. `course_verdict` đã
    từ chối trò ấy từ lâu; nay cả ba từ chối.

    Không so được thì trả `None` — nơi gọi dùng cờ đã lưu, vì lúc ấy thật sự
    không còn gì tốt hơn (câu tự luận, hoặc đề thiếu đáp án).
    """
    if not isinstance(answer, int):
        return None
    try:
        # `int()` nuốt cả khoảng trắng thừa lẫn số 0 đứng đầu: `" 01 "` là lựa
        # chọn số 1, không phải một chuỗi lạ.
        return int(str(answer_given).strip()) == answer
    except (TypeError, ValueError):
        # Đề CÓ đáp án mà lượt làm không đọc được ⇒ SAI. Lùi về cờ client ở đây
        # là mở đúng cái cửa mà cả hàm này sinh ra để đóng.
        return False


def _course_mcq_order(bank_id: str) -> list[str]:
    """qid các câu TRẮC NGHIỆM, ĐÚNG thứ tự trang nạp. Hỏng thì NÉM.

    Trang cắt chặng bằng `qs.slice(stage * 10, …)` trên chính danh sách này, nên
    thứ tự ở đây LÀ định nghĩa của "chặng". Đọc bằng cột `order` — cùng cột mà
    đường phát đề dùng; xếp theo cột khác là hai bên nói về hai bài khác nhau.

    Chỉ câu MCQ mastery được giữ. Tự luận và các section đọc/nghe/phát âm nằm
    ngoài vòng chặng; để chúng chiếm chỗ sẽ làm mọi chặng Grammar lệch đi.

    Ném chứ không trả rỗng: nơi gọi có đường lùi riêng, còn trả rỗng lặng lẽ thì
    nó tưởng bộ đề không có câu nào và tính ra chặng 0 — đẩy học viên về đầu bài
    (codex 06/08).
    """
    rows = (supabase_admin.table("quiz_questions")
            .select("qid, type, counts_toward_mastery")
            .eq("bank_id", bank_id).order("order").execute().data) or []
    return [r["qid"] for r in rows
            if r.get("qid") and _is_course_quiz_question(r)]


def _course_stage_reached(order: list[str], answered_all: set[str],
                          in_progress_qid: str | None = None) -> int:
    """Chặng học viên đang đứng, tính TRÊN THỨ TỰ CHUẨN của bộ đề.

    ── Vì sao không đếm ─────────────────────────────────────────────────────
    Trang từng tự tính `stage = completed.length` (đếm PHIÊN). Một lượt kết
    phiên hỏng làm chặng ấy không được đếm, chỉ số tụt, trang cắt nhầm 10 câu,
    phép khớp mã câu hỏng, và nó mở một phiên MỚI — bỏ rơi luôn những câu vừa
    làm. Lần sau lại lệch thêm. Đo được trên prod 06/08: 29 phiên mồ côi mang
    90 câu đã trả lời, đúng bằng số câu được tính.

    Đếm SỐ CÂU rồi chia 10 cũng không đúng: 9 câu của chặng 0 cộng 1 câu ở tận
    chặng 5 vẫn ra "10 câu ⇒ chặng 1", trong khi chặng 0 còn lỗ. Và một bộ đề
    25 câu trả lời trọn vẹn ra "2 chặng" trong khi nó có 3 — bài không bao giờ
    được coi là xong (codex 06/08).

    Nên: chặng đầu tiên CHƯA PHỦ ĐỦ. Phủ hết thì trả số chặng.
    """
    total = -(-len(order) // COURSE_STAGE_SIZE)
    for k in range(total):
        chunk = order[k * COURSE_STAGE_SIZE:(k + 1) * COURSE_STAGE_SIZE]
        if not set(chunk) <= answered_all:
            # Còn lỗ ở chặng k. Nhưng nếu học viên ĐANG làm dở một chặng SAU nó
            # thì chính câu đang dở mới nói đúng chỗ đứng: trang có thể đã tiến
            # chặng theo bộ nhớ cục bộ trong khi một lượt kết phiên hỏng để lại
            # lỗ phía sau. Kéo em ấy về lấp lỗ là bắt làm lại từ giữa bài.
            if in_progress_qid and in_progress_qid in order:
                at = order.index(in_progress_qid) // COURSE_STAGE_SIZE
                return max(at, k)
            return k
    return total


def get_course_timer(
    *, user_id: str, bank_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Return only the authoritative timer sample for a Course bank.

    The bank payload starts a timed attempt only after its potentially large
    question payload has been assembled. This small post-payload read lets the
    browser anchor its countdown without depending on the heavier resume read,
    which may fail while inspecting session history. It never creates or
    adopts a session.
    """
    timer_sampled_at = datetime.now(timezone.utc)
    # A read: the timer stays available in an archived class (CLASSARCHIVE-0030
    # FR-004). The named-item lane is already a review lane, which
    # ``_assignment_item_for`` keeps open; the bank-only lane opts in.
    bank = (_bank_meta_or_404(
        bank_id, user_id, assignment_item_id=assignment_item_id,
        allow_expired_timed_review=True,
    ) if assignment_item_id else _bank_meta_or_404(
        bank_id, user_id, assignment_item_id=None,
        allow_expired_timed_review=False, allow_archived_class=True))
    if bank.get("skill_area") != COURSE_AREA:
        return {"item_id": None, "timer": None}

    item = (_assignment_item_for_review(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ) if assignment_item_id else _assignment_item_for(
        bank_id, user_id, allow_archived_class=True))
    return {
        "item_id": (item or {}).get("id"),
        "timer": assignment_timer_state(item, {
            "content_config": (item or {}).get("content_config") or {},
            "due_at": (item or {}).get("due_at"),
        }, now=timer_sampled_at),
    }


def get_course_resume(
    *, user_id: str, bank_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Chỗ đang làm dở của MỘT lượt bài tập theo buổi — đọc từ máy chủ.

    Trước đây chỗ này chỉ sống trong `localStorage` của đúng một trình duyệt,
    nên đóng tab giữa chặng là mất: `restore()` vứt chặng dở, `load()` mở một
    phiên MỚI, và những câu đã trả lời nằm lại trong một phiên mồ côi không bao
    giờ được chốt. Học viên đọc chuyện ấy thành "thoát trình duyệt là bài tự
    nộp" (báo cáo thật: em Minh Ngoc Võ, bank C1-B01 — 8/10 câu chặng 3 nằm
    trong phiên dfecc87b, không lối về).

    Máy chủ đã giữ đủ mọi thứ để trả lại: phiên chưa chốt, và các lượt làm của
    nó. Trả lại từ đây thì chỗ đang làm sống qua cả đóng tab, đổi máy, lẫn xoá
    bộ nhớ trình duyệt.

    Trả về:
      · `session_id`  phiên 'run' CHƯA chốt gần nhất (None nếu không có)
      · `answered`    [{qid, is_correct}] theo THỨ TỰ làm, của đúng phiên ấy
      · `completed`   id các phiên 'run' ĐÃ chốt — chính là danh sách gửi đi xét
                      đạt, nay không còn phụ thuộc bộ nhớ trình duyệt
      · `stage`       CHẶNG đang đứng, suy từ SỐ CÂU ĐÃ PHỦ (xem dưới)
      · `item_id`     mục bài giao đang gắn, để trang bỏ trạng thái của mục khác

    Chỉ dành cho bank theo buổi; các luồng quiz khác trả rỗng và không đổi hành
    vi. KHÔNG chốt gì cả: phiên chỉ đóng khi học viên bấm nộp.
    """
    # Sample at the beginning of this post-payload request.  The browser anchors
    # the returned allowance at its own request start, so all later server work
    # and response transit are charged without also charging the expensive bank
    # assembly that deliberately happened before the first timer start.
    timer_sampled_at = datetime.now(timezone.utc)
    empty = {"session_id": None, "answered": [], "completed": [], "item_id": None,
             "last_stage": None, "stage": 0, "retake": None, "timer": None,
             "answers_sealed": False}
    # A read: an archived class's learner still sees where they stopped; the
    # writes behind it answer the learner 409 (CLASSARCHIVE-0030 FR-004).
    bank = _bank_meta_or_404(bank_id, user_id, allow_archived_class=True)
    if bank.get("skill_area") != COURSE_AREA:
        return empty

    item = (_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
        allow_archived_class=True,
    ) if assignment_item_id else _assignment_item_for(
        bank_id, user_id, allow_archived_class=True))
    item_id = (item or {}).get("id")
    item_assignment = {"content_config": (item or {}).get("content_config") or {}}
    answers_sealed = bool(item and single_attempt_answers_sealed(
        item, item_assignment,
    ))
    from services import course_result_release as _release_mod
    resume_gate = (
        _release_mod.result_gate(item_id, user_id=user_id, item=item, db=supabase_admin)
        if item_id else _release_mod.NO_GATE
    )
    if resume_gate.sealed_correctness:
        answers_sealed = True
    empty["item_id"] = item_id
    empty["answers_sealed"] = answers_sealed
    empty["timer"] = assignment_timer_state(item, {
        "content_config": (item or {}).get("content_config") or {},
        "due_at": (item or {}).get("due_at"),
    }, now=timer_sampled_at)

    # A score below the near-pass band starts a NEW full attempt. Preserve the
    # newest such boundary until PASS: a near-pass full rerun changes the latest
    # action to `retake`, but must not make the older failed sessions reappear.
    retry_after = None
    retake_allowed = False
    recorded_session_ids: set[str] = set()
    latest_attempt_at = None
    if item_id:
        try:
            ledger = (supabase_admin.table("class_assignment_items")
                      .select("passed_at, mastery").eq("id", item_id)
                      .limit(1).execute().data) or []
            if ledger:
                state = ledger[0]
                attempts = ((state.get("mastery") or {}).get("attempts")) or []
                cfg_threshold = mastery_config(item)["pass_pct"]
                recorded_session_ids = {
                    str(session_id)
                    for attempt in attempts
                    for session_id in (attempt.get("sessions") or [])
                    if session_id
                }
                if attempts:
                    latest_attempt_at = _at(attempts[-1].get("at"))
                retake_allowed = bool(
                    not state.get("passed_at") and attempts
                    and _recorded_next_action(attempts[-1], cfg_threshold) == "retake"
                )
            if ledger and not ledger[0].get("passed_at"):
                retry_after = _full_retry_boundary(attempts, cfg_threshold)
                pending_started = _at((state.get("mastery") or {}).get(
                    "section_attempt_started_at"))
                if pending_started and (retry_after is None or pending_started > retry_after):
                    retry_after = pending_started
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] course-resume mastery read failed item=%s: %s",
                           item_id, exc)
            raise HTTPException(503, "Chưa tải được tiến độ đã lưu. Hãy thử lại.") from exc

    try:
        q = (supabase_admin.table("quiz_sessions")
             .select("id, ended_at, ended_by, class_assignment_item_id, created_at, "
                     "kind, total_correct, total_questions")
             .eq("user_id", user_id).eq("bank_id", bank_id)
             .order("created_at", desc=False))
        rows = (q.execute().data) or []
    except Exception as exc:  # noqa: BLE001
        # An unavailable ledger is not evidence of an empty attempt. Fail
        # closed so the browser cannot abandon work by opening a new session.
        logger.warning("[quiz] course-resume read failed bank=%s: %s", bank_id, exc)
        raise HTTPException(503, "Chưa tải được tiến độ đã lưu. Hãy thử lại.") from exc

    # Phiên của MỤC BÀI GIAO khác (chuyển lớp, giao lại cùng bank) là lượt khác.
    # So sánh cả hai chiều: mục None chỉ khớp mục None.
    rows = [r for r in rows if (r.get("class_assignment_item_id") or None) == item_id]
    if retry_after:
        rows = [r for r in rows
                if (_at(r.get("created_at")) or datetime.min.replace(tzinfo=timezone.utc))
                > retry_after]
    # Một revision chưa được ghi vào mastery ledger vẫn là bài đang làm, kể cả
    # phiên đã chốt nhưng request `/course/verdict` bị rớt mạng. Giữ đúng MỘT
    # phiên mới nhất; session_id sẽ làm seed để trình duyệt dựng lại cùng mẫu và
    # cùng hoán vị đáp án trên mọi thiết bị, không cần lưu đáp án vào schema.
    pending_retakes = []
    if retake_allowed:
        for row in rows:
            if ((row.get("kind") or "run") != "retake"
                    or row["id"] in recorded_session_ids):
                continue
            created_at = _at(row.get("created_at"))
            # Verdict mới nhất supersede mọi revision đã tồn tại trước nó,
            # kể cả một tab cũ mở revision nhưng chưa nộp. Chỉ nhìn "chưa có
            # trong ledger" sẽ kéo tab cũ ấy sống lại sau khi revision mới hơn
            # đã được chấm và ghi sổ.
            if (latest_attempt_at is not None
                    and (created_at is None or created_at <= latest_attempt_at)):
                continue
            pending_retakes.append(row)
    pending_retake = (max(pending_retakes, key=lambda r: r.get("created_at") or "")
                      if pending_retakes else None)
    # `kind` vắng mặt trên phiên cũ (trước mig 189) — coi như 'run'.
    rows = [r for r in rows if (r.get("kind") or "run") == "run"]

    # ĐÃ CHỐT phải là `ended_by='completed'`. `ended_at` được đặt cả khi TẠM
    # DỪNG, nên đếm theo nó là gọi một chặng bỏ giữa chừng là chặng đã xong —
    # rồi gửi luôn id phiên tạm dừng đi xét đạt, và verdict bác cả lượt.
    completed = [r["id"] for r in rows if r.get("ended_by") == "completed"]
    # Kết quả CHẶNG CUỐI ĐÃ CHỐT. Máy mới (chưa có gì trong localStorage) khôi
    # phục vào màn kết quả với `marks` rỗng, và trang tính điểm từ `marks` — nên
    # không có con số này thì học viên xong cả bài vẫn thấy "0/10 câu đúng"
    # (codex PR 945 vòng 4).
    last = None
    for r in rows:
        if r.get("ended_by") == "completed" and r.get("total_questions"):
            last = r
    result_last = ({"right": int(last.get("total_correct") or 0),
                    "graded": int(last.get("total_questions") or 0)}
                   if last and not answers_sealed else None)
    open_rows = [r for r in rows if not r.get("ended_at")]
    # Nhiều phiên rỗng do tải lại trang: lấy phiên CÓ BÀI gần nhất, không phải
    # phiên mới nhất — bản ghi của học viên nằm ở phiên có bài.
    # ── CHẶNG SUY TỪ SỐ CÂU ĐÃ PHỦ, KHÔNG TỪ SỐ PHIÊN ────────────────────────
    #
    # Trang từng tự tính `stage = completed.length`. Một phiên bị bỏ giữa chừng
    # (tải lại trang, mất mạng) làm chặng ấy KHÔNG được đếm, nên chỉ số chặng
    # lệch xuống, trang cắt nhầm 10 câu, phép khớp tiền tố hỏng, và nó mở một
    # phiên MỚI — bỏ rơi luôn những câu học viên vừa làm. Lần sau lại lệch thêm:
    # một vòng tự nuôi, hỏng một lần là hỏng mãi.
    #
    # Dữ liệu thật 06/08: em Lê Ngọc Hà Linh đang dở chặng 3 (`B01-B2-*`) mà sổ
    # đếm được 2 phiên, nên trang chờ chặng 2 và vứt 8 câu của em ấy. Toàn lớp
    # có 29 phiên mồ côi mang 90 câu đã trả lời — đúng bằng số câu được tính.
    #
    # Đây là luật `course_verdict` và `_course_work_is_done` vẫn dùng: ĐẾM CÂU,
    # đừng đếm phiên. Một chặng làm hai lần vẫn là một chặng.
    # Both stage coverage and the current prefix require canonical order.
    # Do not synthesize a fallback stage if either read is unavailable.
    try:
        order = _course_mcq_order(bank_id)
        order_ok = True
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] course-resume order read failed bank=%s: %s", bank_id, exc)
        raise HTTPException(503, "Chưa tải được tiến độ đã lưu. Hãy thử lại.") from exc
    answered_all = _course_answered_qids(completed) if order else None
    if order and answered_all is None:
        raise HTTPException(503, "Chưa tải được tiến độ đã lưu. Hãy thử lại.")
    usable = order_ok and bool(order) and answered_all is not None
    result = {"session_id": None, "answered": [], "completed": completed,
              "item_id": item_id, "last_stage": result_last,
              "stage": (_course_stage_reached(order, answered_all)
                        if usable else len(completed)), "retake": None,
              "timer": empty["timer"], "answers_sealed": answers_sealed}
    ids = [r["id"] for r in open_rows]
    if pending_retake:
        ids.append(pending_retake["id"])
    if not ids:
        return result

    try:
        att = (supabase_admin.table("quiz_attempts")
               .select("session_id, qid, is_correct, created_at")
               .in_("session_id", ids).order("created_at", desc=False)
               .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] course-resume attempts failed bank=%s: %s", bank_id, exc)
        raise HTTPException(503, "Chưa tải được tiến độ đã lưu. Hãy thử lại.") from exc

    # Client cũ từng ghi Reading/Listening/Pronunciation (và MCQ opt-out) vào
    # chính quiz session. Nếu đếm các dòng ấy để chọn phiên, một phiên bổ trợ
    # dài hơn sẽ luôn thắng phiên Grammar thật và frontend từ chối resume vì
    # QID không khớp tiền tố đề. Khi đọc được contract bank, chỉ evidence
    # Grammar canonical mới được tham gia cả việc chọn phiên lẫn payload trả về.
    if order_ok:
        grammar_qids = set(order)
        att = [a for a in att if a.get("qid") in grammar_qids]

    by_session: dict[str, list[dict]] = {}
    for a in att:
        by_session.setdefault(a["session_id"], []).append(a)
    if pending_retake:
        seen_retake: set[str] = set()
        retake_answers = []
        for a in by_session.get(pending_retake["id"], []):
            if not a.get("qid") or a["qid"] in seen_retake:
                continue
            seen_retake.add(a["qid"])
            retake_answers.append({
                "qid": a["qid"],
                "is_correct": (None if answers_sealed
                               else bool(a.get("is_correct"))),
            })
        result["retake"] = None if resume_gate.sealed_score else {
            "session_id": pending_retake["id"],
            "answered": retake_answers,
            "completed": pending_retake.get("ended_by") == "completed",
            "right": int(pending_retake.get("total_correct") or 0),
            "graded": int(pending_retake.get("total_questions") or 0),
        }
    if resume_gate.sealed_score:
        result["last_stage"] = None
    if not open_rows:
        return result
    # Phiên dở dang ĐÁNG khôi phục = phiên NHIỀU BÀI NHẤT, hoà thì lấy mới nhất.
    # Không lấy "mới nhất" đơn thuần: tải lại trang giữa chặng từng đẻ ra vài
    # phiên cho CÙNG một chặng, và phiên mới nhất thường là phiên ít bài nhất.
    # Dữ liệu thật của em Minh Ngoc Võ: hai lần thử ở chặng 3, một phiên 8 câu và
    # một phiên 5 câu — lấy mới nhất là trả lại 5 rồi bắt em làm lại 3 câu đã làm.
    # Các phiên ấy cùng chặng nên cùng thứ tự câu, lấy phiên dài hơn luôn là một
    # tiền tố hợp lệ.
    # The timed bank read atomically creates the first empty session before it
    # releases answer-bearing questions.  That session is not an orphan: when
    # no session has work yet, return the newest empty open one so the runner
    # adopts it instead of creating a second session.
    with_work = [r for r in open_rows if by_session.get(r["id"])]
    candidates = with_work or open_rows
    chosen = max(candidates, key=lambda r: (
        len(by_session.get(r["id"], [])), r["created_at"],
    ))
    result["session_id"] = chosen["id"]
    # XẾP THEO THỨ TỰ CHUẨN CỦA BỘ ĐỀ, không theo `created_at`.
    #
    # Một lô lượt làm được ghi cùng lúc thì mang CÙNG dấu thời gian, và Postgres
    # không hứa gì về thứ tự giữa các dòng bằng nhau. Trang lại đòi mảng khớp
    # ĐÚNG tiền tố, nên chỉ cần hai câu đảo chỗ là nó coi như lệch đề, mở phiên
    # mới, và bỏ rơi cả phiên có bài. Dữ liệu thật của em Minh Ngoc Võ đúng hình
    # dạng ấy: `B1-07, B1-05, B1-04, B1-03, B1-06` (codex 06/08).
    pos = {q: i for i, q in enumerate(order)}
    picked = [a for a in by_session.get(chosen["id"], []) if a.get("qid")]
    if order:
        picked.sort(key=lambda a: pos.get(a["qid"], len(order)))
    seen_q: set[str] = set()
    result["answered"] = []
    for a in picked:
        if a["qid"] in seen_q:
            continue          # trả lời lại cùng một câu: giữ lượt ĐẦU
        seen_q.add(a["qid"])
        result["answered"].append(
            {"qid": a["qid"],
             "is_correct": (None if answers_sealed
                            else bool(a.get("is_correct")))})
    # Có câu đang dở thì chính vị trí của nó nói chỗ đứng.
    if usable and result["answered"]:
        result["stage"] = _course_stage_reached(
            order, answered_all, in_progress_qid=result["answered"][0]["qid"])
    return result


def reset_progress(*, user_id: str, bank_id: str) -> dict:
    """Wipe the caller's word_stats for one bank — a full restart of the adaptive
    test (used by the "Làm lại từ đầu" action once every word is already mastered).
    Session/attempt HISTORY in quiz_sessions/quiz_attempts is untouched (append-only
    log of what actually happened); only the current mastery cache is cleared."""
    bank = _bank_meta_or_404(bank_id)   # 404 unless the bank exists + is published
    if grammar_quiz_session.is_managed(bank):
        return grammar_quiz_session.reset(supabase_admin,user_id=user_id,bank=bank)
    try:
        supabase_admin.table("quiz_word_stats").delete() \
            .eq("user_id", user_id).eq("bank_id", bank_id).execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] progress reset failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi xoá tiến độ. Vui lòng thử lại.") from None
    return {"ok": True}


def _record_quiz_kp_evidence(user_id: str, bank_id: str, attempt_rows: list[dict]) -> None:
    """Phase 2.4 — a graded quiz attempt on a grammar-linked question is a
    source=quiz signal on that article's KP (+1 correct / -1 wrong). Best-effort:
    generalizes quiz_questions.grammar_article_slug → grammar KP. Never raises
    into log_progress; a no-op until the KP tables/migrations exist. Questions with
    no grammar_article_slug (pure vocab) contribute nothing here."""
    try:
        from services import kp_evidence  # local import — keep this path optional
        keys = list({r["item_key"] for r in attempt_rows if r.get("item_key")})
        if not keys:
            return
        qrows = (supabase_admin.table("quiz_questions")
                 .select("item_key,grammar_article_slug")
                 .eq("bank_id", bank_id).in_("item_key", keys).execute().data or [])
        slug_by_key = {q["item_key"]: q["grammar_article_slug"]
                       for q in qrows if q.get("grammar_article_slug")}
        if not slug_by_key:
            return
        for r in attempt_rows:
            slug = slug_by_key.get(r.get("item_key"))
            if not slug:
                continue
            kp_evidence.record_evidence_safe(
                user_id, kp_type="grammar", ref_slug=slug, anchor="",
                source="quiz", signal=1 if r["is_correct"] else -1,
                context={"bank_id": bank_id, "item_key": r["item_key"]})
    except Exception as e:  # noqa: BLE001 — telemetry only, never fatal
        logger.warning("[quiz] KP evidence recording skipped (non-fatal): %s", e)


def _timed_course_progress_phase_conflict() -> HTTPException:
    """Tell stale runners to stop writing and reload canonical Course truth."""
    return HTTPException(
        409, {
            "code": "timed_course_progress_not_entitled",
            "message": (
                "Lượt làm này đã được thay thế ở một cửa sổ khác. "
                "Đang tải lại tiến độ mới nhất."
            ),
        },
    )


def _assert_quiz_progress_writable(session: dict) -> dict:
    """Reject closed/expired writes and return the canonical write policy."""
    ended = bool(session.get("ended_at") or session.get("ended_by"))
    item_id = session.get("class_assignment_item_id")
    if not item_id:
        if ended:
            raise HTTPException(409, "Phiên này đã kết thúc — không thể ghi thêm đáp án.")
        return {"timed": False, "completion_mode": COURSE_COMPLETION_MASTERY}
    try:
        items = (supabase_admin.table("class_assignment_items")
                 .select("id, assignment_id, opened_at, timed_limit_minutes, "
                         "timed_expires_at, submitted_at, passed_at, mastery")
                 .eq("id", item_id).limit(1).execute().data) or []
        if not items:
            raise HTTPException(404, "Không tìm thấy mục bài giao")
        assignments = (supabase_admin.table("class_assignments")
                       .select("id, cohort_id, skill, status, publish_at, due_at, content_config")
                       .eq("id", items[0]["assignment_id"])
                       .limit(1).execute().data) or []
        if not assignments:
            raise HTTPException(404, "Không tìm thấy bài giao")
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] timer writability check failed item=%s: %s", item_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra đồng hồ làm bài. Vui lòng thử lại.") from None
    assignment = assignments[0]
    if assignment.get("skill") != COURSE_AREA:
        if ended:
            raise HTTPException(409, "Phiên này đã kết thúc — không thể ghi thêm đáp án.")
        return {"timed": False, "completion_mode": COURSE_COMPLETION_MASTERY}
    timer = assignment_timer_state(items[0], assignment)
    action = course_assignment_action(items[0], assignment)
    # A passed timed attempt is a terminal entitlement change, even when its
    # shared session was closed at the same time.  Return the stable structured
    # conflict so another browser reloads canonical progress instead of retrying.
    if timer.get("is_timed") and (action == "review" or ended):
        raise _timed_course_progress_phase_conflict()
    if ended:
        raise HTTPException(409, "Phiên này đã kết thúc — không thể ghi thêm đáp án.")
    if timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    if timer.get("is_timed") and timer.get("is_expired"):
        raise HTTPException(409, "Đã hết thời gian làm bài — đáp án này không được ghi.")
    if action == "review":
        raise HTTPException(409, "Bài đã được thu — không thể ghi thêm đáp án.")
    _guarded_session_archive_gate(items[0], assignment, item_id)
    return {
        "timed": bool(timer.get("is_timed")),
        "completion_mode": course_completion_mode(assignment),
        "course": True,
    }


def _grade_single_attempt_rows(bank_id: str, rows: list[dict]) -> dict[str, dict]:
    """Stamp server-owned correctness without returning the key to the browser.

    Returns the question rows it read (key, explanation, traps) so mastery
    feedback can reuse them instead of reading the bank a second time.
    """
    qids = sorted({str(row.get("qid")) for row in rows if row.get("qid")})
    if not qids:
        return {}
    try:
        questions = (supabase_admin.table("quiz_questions")
                     .select("qid, answer, explain, why_wrong")
                     .eq("bank_id", bank_id).in_("qid", qids)
                     .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, "Chưa chấm được đáp án để lưu tiến độ.") from exc
    by_qid = {str(row.get("qid")): row for row in questions}
    if set(qids) != set(by_qid):
        raise HTTPException(422, "Có câu trả lời không thuộc bộ đề hiện tại.")
    for row in rows:
        qid = str(row.get("qid") or "")
        graded = grade_attempt(row.get("answer_given"), by_qid[qid].get("answer"))
        if graded is None:
            raise HTTPException(422, "Có câu trả lời không chấm được.")
        row["is_correct"] = graded
    return by_qid


def log_progress(*, user_id: str, session_id: str, attempts: list[dict], word_stats: list[dict]) -> dict:
    """Batch-persist attempts (append) + word_stats (upsert by user+bank+item).
    The client owns the mastery decision; we store its snapshots."""
    session = _owned_session(session_id, user_id)
    # A reset-marked row may have been history-only terminalized. The managed
    # serialized boundary owns reset-stale precedence, even after that end;
    # preserve the existing closed fast refusal for every unmarked legacy row.
    write_policy = _assert_quiz_progress_writable(session) if session.get('grammar_reset_at') is None else None
    managed_bank = _grammar_bank_for_session(session)
    if managed_bank is not None:
        if (not isinstance(attempts,list) or not isinstance(word_stats,list)
                or any(not isinstance(row,dict) or type(row.get('is_correct')) is not bool for row in attempts)
                or any(not isinstance(row,dict) for row in word_stats)):
            raise HTTPException(422,'Dữ liệu tiến độ Grammar không hợp lệ.')
        clean_attempts = [{**{key:row.get(key) for key in _ATTEMPT_FIELDS},
            'response_time_ms':_coerce_int(row.get('response_time_ms')),
            'attempt_no':_coerce_int(row.get('attempt_no'))} for row in attempts]
        clean_stats = [{key:row.get(key) for key in _WORD_STAT_FIELDS} for row in word_stats]
        response, inserted = grammar_quiz_session.progress(supabase_admin,user_id=user_id,
            session=session,bank=managed_bank,attempts=clean_attempts,stats=clean_stats)
        _record_quiz_kp_evidence(user_id,session['bank_id'],inserted)
        return response
    if write_policy is None:
        write_policy = _assert_quiz_progress_writable(session)
    timed_course = bool(write_policy.get("timed"))
    bank_id = session["bank_id"]

    attempts = attempts or []
    word_stats = word_stats or []
    if len(attempts) > _MAX_ATTEMPTS_PER_CALL or len(word_stats) > _MAX_ATTEMPTS_PER_CALL:
        raise HTTPException(413, "Batch quá lớn.")

    attempt_rows = []
    for a in attempts:
        row = {k: a.get(k) for k in _ATTEMPT_FIELDS}
        if not row.get("item_key") or row.get("is_correct") is None:
            continue   # skip malformed entries rather than 500 the batch
        row["is_correct"] = bool(row["is_correct"])
        # response_time_ms / attempt_no are INT columns; the client's timing delta
        # is a float — coerce so one fractional value can't 22P02-500 the batch.
        row["response_time_ms"] = _coerce_int(row.get("response_time_ms"))
        row["attempt_no"] = _coerce_int(row.get("attempt_no"))
        row.update({"user_id": user_id, "session_id": session_id, "bank_id": bank_id})
        attempt_rows.append(row)
    # Course banks reach the browser without keys (`get_bank_for_play`), so the
    # client's `is_correct` is only a placeholder there: the server grades every
    # Course row, in every completion mode, before anything is stored.
    course_session = bool(write_policy.get("course"))
    course_keys: dict[str, dict] = {}
    inserted_rows: list[dict] = []
    if attempt_rows and course_session:
        course_keys = _grade_single_attempt_rows(bank_id, attempt_rows)
    if attempt_rows:
        try:
            if timed_course:
                # Migration 265 chooses one transaction-level server timestamp
                # for both timer admission and `created_at`.  A request admitted
                # one instant before cutoff therefore stays scoreable even if
                # the INSERT finishes one instant afterward.
                attempts_resp = supabase_admin.rpc(
                    "quiz_insert_timed_course_attempts", {
                        "p_session_id": session_id,
                        "p_user_id": user_id,
                        "p_attempts": attempt_rows,
                    },
                ).execute()
            else:
                # Idempotent on client_id (mig 119 unique index) — a retried or
                # keepalive-on-unload re-send of the same attempts is ignored.
                attempts_resp = supabase_admin.table("quiz_attempts").upsert(
                    attempt_rows, on_conflict="client_id", ignore_duplicates=True
                ).execute()
        except Exception as exc:  # noqa: BLE001
            detail = str(exc)
            if timed_course and "timed_course_progress_expired" in detail:
                raise HTTPException(
                    409, "Đã hết thời gian làm bài — đáp án này không được ghi.",
                ) from exc
            if timed_course and (
                "timed_course_progress_not_writable" in detail
                or "timed_course_progress_not_entitled" in detail
            ):
                raise _timed_course_progress_phase_conflict() from exc
            if timed_course and "timed_course_limit_invalid" in detail:
                raise HTTPException(
                    409, "Cấu hình thời gian của bài không hợp lệ.",
                ) from exc
            _log_backend_error(
                message=f"quiz progress: attempts upsert failed: {exc}",
                user_id=user_id, url=f"/api/quiz/sessions/{session_id}/progress",
                extra={"stage": "attempts", "n_attempts": len(attempt_rows)})
            logger.error("[quiz] attempts write failed session=%s: %s", session_id, exc, exc_info=True)
            raise HTTPException(500, "Không ghi được câu trả lời. Vui lòng thử lại.") from None
        # Feed only the NEWLY-inserted attempts into the KP evidence store. With
        # ignore_duplicates the upsert RETURNs just the rows it inserted, so a
        # retried/keepalive re-send (same client_id) records no duplicate evidence
        # and can't double-count a quiz answer toward mastery.
        inserted_rows = getattr(attempts_resp, "data", None) or []
        # FR-090 (Andy #21a): never record KP evidence for single_attempt items.
        if write_policy.get("completion_mode") != COURSE_COMPLETION_SINGLE_ATTEMPT:
            _record_quiz_kp_evidence(user_id, bank_id, inserted_rows)

    stat_rows = []
    for w in word_stats:
        if not w.get("item_key"):
            continue
        status = w.get("status") or "testing"
        if status not in _VALID_WORD_STATUS:
            status = "testing"
        sp = w.get("skills_passed")
        stat_rows.append({
            "user_id": user_id, "bank_id": bank_id, "last_session_id": session_id,
            "item_key": w["item_key"],
            "correct_count": int(w.get("correct_count") or 0),
            "wrong_count": int(w.get("wrong_count") or 0),
            "first_try_correct": w.get("first_try_correct"),
            "attempts_to_master": w.get("attempts_to_master"),
            "status": status,
            "is_difficult": bool(w.get("is_difficult")),
            "skills_passed": sp if isinstance(sp, list) else [],
            "provisional_skill": w.get("provisional_skill"),
            "production_done": bool(w.get("production_done")),
            "credit_count": int(w.get("credit_count") or 0),
            "updated_at": _now(),
        })
    if stat_rows:
        try:
            supabase_admin.table("quiz_word_stats").upsert(
                stat_rows, on_conflict="user_id,bank_id,item_key"
            ).execute()
        except Exception as exc:  # noqa: BLE001
            _log_backend_error(
                message=f"quiz progress: word_stats upsert failed: {exc}",
                user_id=user_id, url=f"/api/quiz/sessions/{session_id}/progress",
                extra={"stage": "word_stats", "n_word_stats": len(stat_rows)})
            logger.error("[quiz] word stats write failed session=%s: %s", session_id, exc, exc_info=True)
            raise HTTPException(500, "Không ghi được thống kê từ. Vui lòng thử lại.") from None

    out = {"ok": True, "attempts": len(attempt_rows), "word_stats": len(stat_rows)}
    if (course_session and attempt_rows and write_policy.get("completion_mode")
            != COURSE_COMPLETION_SINGLE_ATTEMPT):
        # A release mode exists only on single-attempt work, which gets no
        # feedback here at all, so this path needs no release gate (FR-080).
        out["feedback"] = _course_attempt_feedback(
            bank_id=bank_id, session_id=session_id, user_id=user_id,
            client_ids=[row.get("client_id") for row in attempt_rows],
            inserted=inserted_rows, keys=course_keys,
        )
    return out


def _course_attempt_feedback(*, bank_id: str, session_id: str, user_id: str,
                             client_ids: list, inserted: list[dict],
                             keys: dict[str, dict]) -> list[dict]:
    """Per-answer feedback for Course mastery rows that are ON RECORD.

    Built from stored rows, never from the request: the rows the INSERT just
    returned, plus — only for a replayed `client_id` (retry after a lost
    response) — the row stored the first time, read back. A `client_id` that is
    not stored in THIS session gets nothing. So looking at a key always costs a
    recorded answer, and the verdict counts only the first answer per question.
    """
    ids = {str(cid) for cid in client_ids if cid}
    if not ids:
        return []
    stored = [row for row in inserted
              if str(row.get("client_id")) in ids
              and str(row.get("session_id")) == str(session_id)
              and str(row.get("user_id")) == str(user_id)]
    replayed = sorted(ids - {str(row.get("client_id")) for row in stored})
    try:
        if replayed:
            stored += (supabase_admin.table("quiz_attempts")
                       .select("client_id, qid, answer_given")
                       .eq("session_id", session_id).eq("user_id", user_id)
                       .in_("client_id", replayed).execute().data) or []
        missing = sorted({str(row.get("qid")) for row in stored
                          if row.get("qid") and str(row.get("qid")) not in keys})
        if missing:
            keys = {**keys, **{
                str(row.get("qid")): row for row in (
                    supabase_admin.table("quiz_questions")
                    .select("qid, answer, explain, why_wrong")
                    .eq("bank_id", bank_id).in_("qid", missing).execute().data
                ) or []
            }}
    except Exception as exc:  # noqa: BLE001
        # The answers are saved; the browser retries the same client_ids and
        # gets the stored verdict without creating a second attempt.
        raise HTTPException(
            500, "Đã lưu đáp án nhưng chưa đọc được kết quả chấm. Hãy thử lại.",
        ) from exc
    feedback = []
    for row in stored:
        question = keys.get(str(row.get("qid") or ""))
        if not question:
            continue
        answer = question.get("answer")
        correct = grade_attempt(row.get("answer_given"), answer) is True
        try:
            picked = str(int(str(row.get("answer_given")).strip()))
        except (TypeError, ValueError):
            picked = None
        traps = question.get("why_wrong")
        trap = (traps.get(picked) if not correct and picked is not None
                and isinstance(traps, dict) else None)
        feedback.append({
            "qid": str(row["qid"]),
            "client_id": str(row.get("client_id")),
            "is_correct": correct,
            "answer": answer if isinstance(answer, int) else None,
            "why_wrong": strip_trap_code(str(trap)) if trap else None,
            "explain": str(question.get("explain") or "") or None,
        })
    return feedback


def _assert_course_session_accepting(session: dict, ended_by: str = "completed") -> None:
    """Apply the deadline to final submissions; a pause is only a soft save."""
    if ended_by == "paused":
        return
    item_id = (session or {}).get("class_assignment_item_id")
    if not item_id:
        return
    try:
        items = (supabase_admin.table("class_assignment_items")
                 .select("id, assignment_id, opened_at, timed_limit_minutes, "
                         "timed_expires_at, submitted_at").eq("id", item_id)
                 .limit(1).execute().data) or []
        if not items:
            raise HTTPException(404, "Không tìm thấy mục bài giao")
        assignments = (supabase_admin.table("class_assignments").select("*")
                       .eq("id", items[0]["assignment_id"])
                       .limit(1).execute().data) or []
        if not assignments:
            raise HTTPException(404, "Không tìm thấy bài giao")
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check submission deadline failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra hạn nộp. Vui lòng thử lại.") from None
    assignment = assignments[0]
    if assignment.get("skill") != COURSE_AREA:
        return
    timer = assignment_timer_state(items[0], assignment)
    if timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    if ended_by == "time_cap":
        if not timer.get("is_timed"):
            raise HTTPException(422, "Bài này không có giới hạn thời gian.")
        if not timer.get("is_expired"):
            raise HTTPException(422, "Đồng hồ máy chủ chưa hết thời gian.")
        # A time-cap close is the canonical way to seal work after either timer
        # boundary, including a class ``due_at`` earlier than the configured
        # duration.  Refusing it because the assignment is no longer accepting
        # would leave the item permanently open.
        return
    if assignment.get("status") == "archived":
        raise HTTPException(409, "Bài này đã đóng nên không nhận nộp nữa.")
    if not is_accepting_submissions(assignment):
        raise HTTPException(409, "Đã quá hạn nộp — chặng này chưa được chốt.")
    if timer.get("is_expired"):
        raise HTTPException(409, "Đã hết thời gian làm bài — hãy nộp lượt hết giờ.")
    # A time-cap seal (above) stays allowed: refusing it could leave a timed
    # window open forever. Any other final submission in an archived class is
    # refused unless its timed window opened before the archive.
    _guarded_session_archive_gate(items[0], assignment, item_id)


def _complete_course_lessons_for_practice(
    user_id: str,
    bank_id: str | None,
    course_lesson_id: str | None = None,
) -> None:
    if not user_id or not bank_id or not course_lesson_id:
        return
    try:
        course_outline.complete_non_video_lessons_for_bank(
            user_id, bank_id, course_lesson_id=course_lesson_id, db=supabase_admin,
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "[quiz] complete course lesson failed bank=%s lesson=%s: %s",
            bank_id, course_lesson_id, exc, exc_info=True,
        )
        raise HTTPException(503, "Chưa lưu được tiến độ bài giảng. Vui lòng thử lại.") from exc


def _session_has_persisted_practice_evidence(user_id: str, session: dict) -> bool:
    """Require >0 questions AND >=1 persisted attempt so empty/forged ends never mark a lesson done."""
    if int(session.get("total_questions") or 0) <= 0:
        return False
    sid = session.get("id")
    if not sid or not user_id:
        return False
    try:
        rows = (supabase_admin.table("quiz_attempts")
                .select("id")
                .eq("session_id", str(sid))
                .eq("user_id", str(user_id))
                .limit(1)
                .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error(
            "[quiz] verify practice evidence failed session=%s: %s",
            sid, exc, exc_info=True,
        )
        raise HTTPException(503, "Chưa xác minh được tiến độ bài giảng. Vui lòng thử lại.") from exc
    return bool(rows)


def _reconcile_completed_session_lesson(user_id: str, session: dict | None) -> None:
    """Idempotently reconcile source lesson completion for an already-completed session."""
    if not session:
        return
    if (session.get("ended_by") == "completed"
            and session.get("grammar_admission_kind") != "review"
            and session.get("course_lesson_id")
            and _session_has_persisted_practice_evidence(user_id, session)):
        _complete_course_lessons_for_practice(
            user_id, session.get("bank_id"), session.get("course_lesson_id"),
        )


def _redact_session_for_gate(row: dict, user_id: str) -> dict:
    item_id = (row or {}).get("class_assignment_item_id")
    if not item_id:
        return row
    from services import course_result_release as _release_mod
    if _release_mod.result_gate(str(item_id), user_id=user_id, db=supabase_admin).sealed_score:
        return {
            **row,
            "total_correct": None,
            "total_wrong": None,
            "accuracy": None,
        }
    return row


def end_session(*, user_id: str, session_id: str, data: dict) -> dict:
    """Finalize a session with totals from the client. ended_by ∈ ENDED_BY."""
    session = _owned_session(session_id, user_id)
    ended_by = data.get("ended_by")
    if ended_by not in _ENDED_BY:
        ended_by = "completed"
    final_attempts = data.get("attempts") or []
    if not isinstance(final_attempts, list):
        raise HTTPException(422, "attempts phải là danh sách.")
    if len(final_attempts) > _MAX_ATTEMPTS_PER_CALL:
        raise HTTPException(413, "Batch quá lớn.")
    if final_attempts and ended_by != "time_cap":
        raise HTTPException(422, "Chỉ lượt hết giờ mới nhận batch đáp án cuối.")

    timed_course_final_batch = bool(
        final_attempts
        and ended_by == "time_cap"
        and session.get("class_assignment_item_id")
    )
    # A completed/paused/time-capped session is immutable history.  In
    # particular, the browser timer can reach zero while a final verdict is
    # still in flight; its late ``time_cap`` retry must not replace an on-time
    # ``completed`` timestamp and turn that attempt into a timeout. A timed
    # Course retry carrying attempts is the exception: it must enter the
    # row-locked RPC, which proves that every client_id already persisted
    # before returning terminal truth. Otherwise a reaper-won race could make
    # an unsaved batch look successful to the browser.
    if ((session.get("ended_at") or session.get("ended_by"))
            and not timed_course_final_batch):
        _reconcile_completed_session_lesson(user_id, session)
        return _redact_session_for_gate(session, user_id)
    managed_bank = _grammar_bank_for_session(session)
    if managed_bank is not None:
        if final_attempts:
            raise HTTPException(422,'Lưu đáp án Grammar qua tiến độ trước khi kết thúc lượt.')
        summary_data = {k: v for k, v in data.items() if k != "course_lesson_id"}
        result = grammar_quiz_session.end(supabase_admin,user_id=user_id,session=session,bank=managed_bank,
            summary={**summary_data,'ended_by':ended_by})
        _reconcile_completed_session_lesson(user_id, {**session, **(result or {})})
        return result

    if ended_by == "time_cap" and session.get("class_assignment_item_id"):
        attempt_rows = []
        for attempt in final_attempts:
            row = {k: attempt.get(k) for k in _ATTEMPT_FIELDS}
            if not row.get("item_key") or row.get("is_correct") is None:
                continue
            row["is_correct"] = bool(row["is_correct"])
            row["response_time_ms"] = _coerce_int(row.get("response_time_ms"))
            row["attempt_no"] = _coerce_int(row.get("attempt_no"))
            attempt_rows.append(row)
        summary = {
            "duration_sec": data.get("duration_sec"),
            "total_questions": int(data.get("total_questions") or 0),
            "total_correct": int(data.get("total_correct") or 0),
            "total_wrong": int(data.get("total_wrong") or 0),
        }
        try:
            rows = (supabase_admin.rpc(
                "quiz_finalize_timed_course_session", {
                    "p_session_id": session_id,
                    "p_user_id": user_id,
                    "p_attempts": attempt_rows,
                    "p_summary": summary,
                },
            ).execute().data) or []
        except Exception as exc:  # noqa: BLE001
            detail = str(exc)
            if "timed_course_finalize_not_expired" in detail:
                raise HTTPException(422, "Đồng hồ máy chủ chưa hết thời gian.") from exc
            if "timed_course_finalize_not_accessible" in detail:
                raise HTTPException(409, "Phiên này không còn nhận kết quả hết giờ.") from exc
            if "timed_course_final_batch_expired" in detail:
                raise HTTPException(
                    409, "Batch đáp án cuối đến quá trễ để tính vào bài hết giờ.",
                ) from exc
            if "timed_course_final_batch_missing" in detail:
                raise HTTPException(
                    409, {
                        "code": "timed_course_final_batch_missing",
                        "message": "Phiên đã đóng trước khi batch đáp án cuối được lưu.",
                    },
                ) from exc
            if "timed_course_limit_invalid" in detail:
                raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.") from exc
            raise HTTPException(500, "Chưa lưu được batch cuối khi hết giờ.") from exc
        if not rows:
            raise HTTPException(500, "Chưa chốt được phiên hết giờ.")
        return _redact_session_for_gate(rows[0], user_id)

    _assert_course_session_accepting(session, ended_by)
    total = int(data.get("total_questions") or 0)
    correct = int(data.get("total_correct") or 0)
    wrong = int(data.get("total_wrong") or 0)
    patch = {
        "ended_at": _now(),
        "duration_sec": data.get("duration_sec"),
        "total_questions": total,
        "total_correct": correct,
        "total_wrong": wrong,
        "accuracy": (correct / total) if total else None,
        "words_mastered": int(data.get("words_mastered") or 0),
        "words_carried_over": int(data.get("words_carried_over") or 0),
        "ended_by": ended_by,
    }
    try:
        # First terminal write wins.  The early read above avoids ordinary
        # duplicate work; these predicates close the race between that read
        # and a concurrent browser/reaper finalization.
        res = (supabase_admin.table("quiz_sessions").update(patch)
               .eq("id", session_id)
               .is_("ended_at", "null")
               .is_("ended_by", "null")
               .execute())
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] end session failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi kết thúc phiên làm bài. Vui lòng thử lại.") from None
    if not res.data:
        winner = _owned_session(session_id, user_id)
        if winner.get("ended_at") or winner.get("ended_by"):
            _reconcile_completed_session_lesson(user_id, winner)
            return _redact_session_for_gate(winner, user_id)
        raise HTTPException(409, "Phiên này đang được kết thúc — hãy thử lại.")

    # CHỐT SỔ BÀI GIAO. Không có bước này thì mục ở lại "opened" vĩnh viễn và
    # bảng của giáo viên báo em ấy chưa nộp — trong khi em ấy vừa làm xong.
    #
    # `mark_item_submitted` luỹ đẳng (chỉ ghi khi `submitted_at IS NULL`), nên
    # làm nhiều chặng chỉ ghi lần ĐẦU và một bài nộp đúng hạn không bị đẩy thành
    # trễ ở chặng sau.
    #
    # Best-effort: hỏng ở đây KHÔNG được làm đổ lệnh kết phiên — điểm đã ghi rồi,
    # và chốt sổ có thể vá lại bằng lượt đối chiếu.
    item_id = (session or {}).get("class_assignment_item_id")
    # Ngân hàng nhiều phần chỉ được chốt bởi `refresh_course_completion` sau
    # khi đọc/nghe/viết/phát âm đều có bằng chứng canonical. Nếu vẫn đi qua
    # đường legacy này, riêng việc phủ đủ MCQ sẽ đóng `submitted_at` bất biến
    # và lần tải lại kế tiếp khoá các phần còn thiếu ở chế độ review-only.
    bank_id = (session or {}).get("bank_id")
    if (item_id and ended_by == "completed"
            and not course_bank_is_multisection(bank_id)
            and _course_work_is_done(session or {}, item_id)):
        try:
            mark_item_submitted(
                supabase_admin, item_id=item_id,
                artifact_kind="quiz_session", artifact_id=session_id,
                score=(round(correct / total * 100, 1) if total else None),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] mark submitted failed item=%s: %s", item_id, exc)
    ended_row = {**(session or {}), **patch, **(res.data[0] if res.data else {})}
    _reconcile_completed_session_lesson(user_id, ended_row)
    result_row = res.data[0] if res.data else {"id": session_id, **patch}
    return _redact_session_for_gate(result_row, user_id)


def _course_bank_shape(bank_id: str | None) -> tuple[set[str], int, bool]:
    """(qid của câu TRẮC NGHIỆM, số câu TỰ LUẬN, đọc-được-hay-không).

    Một lượt đọc duy nhất trả cả ba thứ. Trước đây hai câu hỏi ("có tự luận
    không" và "bao nhiêu chặng") đi hai đường — một đường có cache dài hạn —
    nên sau khi re-import bộ đề, hai đường trả lời khác nhau và bài giao hoặc
    kẹt vĩnh viễn hoặc bị chốt sớm (codex cục bộ 06/08).
    """
    if not bank_id:
        return set(), 0, True
    try:
        rows = _report_pages("quiz_questions", "qid, type, counts_toward_mastery",
                             lambda q: q.eq("bank_id", bank_id))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] không đọc được bộ đề bank=%s: %s", bank_id, exc)
        return set(), 0, False
    mcq = {r["qid"] for r in rows
           if r.get("qid") and _is_course_quiz_question(r)}
    writing = sum(1 for r in rows if r.get("type") == "writing")
    return mcq, writing, True


def _course_work_is_done(session: dict, item_id: str) -> bool:
    """Kết chặng này đã là XONG BÀI chưa.

    ── Vì sao cần hỏi ──────────────────────────────────────────────────────
    `end_session` từng đóng dấu "đã nộp" ngay ở chặng ĐẦU TIÊN. Bốn học viên
    thật đã dính, trong đó em Minh Ngoc Võ mới 3/9 chặng mà sổ ghi `graded` 60.

    ── Vì sao PHỦ CÂU chứ không ĐẾM PHIÊN ──────────────────────────────────
    Một chặng có thể sinh NHIỀU phiên: tải lại trang, mở hai tab, làm lại chặng.
    Em Minh Ngoc Võ có 7 phiên cho 3 chặng. Đếm dòng phiên thì hai phiên cùng
    phủ câu 1–10 đã đủ "2 chặng" và bài bị chốt trong khi câu 11–20 chưa ai
    làm. `course_verdict` đã dùng luật phủ-đủ-câu từ lâu vì đúng lý do này —
    đây là mượn lại luật ấy, không phát minh luật mới.

    ── Hỏng thì trả False ───────────────────────────────────────────────────
    Không đọc được thì KHÔNG đóng dấu. `submitted_at` chỉ ghi một
    lần; đoán xong sớm sẽ khoá mốc nộp sai. Đoán chưa xong chỉ làm chậm
    sổ, và `reconcile_course_items` sẽ vá từ bằng chứng thật sau đó.
    """
    bank_id = session.get("bank_id")
    mcq_qids, writing, ok = _course_bank_shape(bank_id)
    if not ok:
        # `submitted_at` is immutable. A transient read failure must never turn
        # one stage into a completed assignment; reconciliation can safely fill
        # a missing ledger entry after the evidence becomes readable again.
        return False
    # Còn phần tự luận thì đường chốt sổ là lượt NỘP TỰ LUẬN. Đọc từ CÙNG lượt
    # đọc ở trên, không qua một cache có thể đã cũ sau re-import.
    if writing:
        return False
    if not mcq_qids:
        return True

    try:
        sess = (supabase_admin.table("quiz_sessions")
                .select("id, kind, ended_by")
                .eq("class_assignment_item_id", item_id)
                .eq("ended_by", "completed")
                .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] không đọc được phiên đã chốt item=%s: %s", item_id, exc)
        return False
    # Chỉ lượt CHÍNH. Phiên kiểm tra lại là mẫu nhỏ ngẫu nhiên, không phải chặng.
    ids = [x["id"] for x in sess if (x.get("kind") or "run") == "run"]
    if not ids:
        return False

    answered: set[str] = set()
    for i in range(0, len(ids), _REPORT_IDS):
        try:
            for a in _report_pages("quiz_attempts", "qid",
                                   lambda q, c=ids[i:i + _REPORT_IDS]: q.in_("session_id", c)):
                if a.get("qid"):
                    answered.add(a["qid"])
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] không đọc được lượt làm item=%s: %s", item_id, exc)
            return False

    return mcq_qids <= answered


def _chunks(seq, n=None):
    """Chia lô cho `in.(...)`: URL của PostgREST có giới hạn độ dài.

    Cắt bớt thay vì chia lô là một trần ÂM THẦM — trang chạy xanh, con số
    trông đủ, và những mục sau mốc 100 không bao giờ được vá.
    """
    n = n or _REPORT_IDS
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def _bank_shapes(bank_ids: list[str], db=None) -> dict[str, tuple[set[str], int]]:
    """{bank: (qid trắc nghiệm, số câu tự luận)} — đọc THEO LÔ, hỏng thì NÉM.

    Khác `_course_bank_shape` ở hai điểm, cả hai đều có lý do:

    · Theo lô. Hỏi từng bộ đề trong vòng lặp thì một trang có 60 bài giao khác
      bộ đề tốn 60 lượt đọc, và cái memo theo bank chỉ đỡ khi các mục dùng
      CHUNG bộ đề — tức là đỡ đúng lúc không cần đỡ.
    · Ném. `_course_bank_shape` nuốt lỗi vì nó phục vụ đường chốt sổ duy nhất,
      ở đó đoán sai làm bài kẹt vĩnh viễn. Ở đường vá, nuốt lỗi nghĩa là bỏ vá
      trong im lặng: trang vẫn vẽ "chưa nộp" như thể đó là sự thật, không một
      lời cảnh báo (codex cục bộ 06/08 vòng 2).
    """
    out: dict[str, tuple[set[str], int]] = {b: (set(), 0) for b in bank_ids}
    for c in _chunks(list(bank_ids)):
        for r in _report_pages(
                "quiz_questions", "bank_id, qid, type, counts_toward_mastery",
                               lambda q, c=c: q.in_("bank_id", c), db=db):
            mcq, writing = out.get(r.get("bank_id"), (set(), 0))
            if r.get("type") == "writing":
                out[r["bank_id"]] = (mcq, writing + 1)
            elif r.get("qid") and _is_course_quiz_question(r):
                out[r["bank_id"]] = (mcq | {r["qid"]}, writing)
    return out


def _live_course_sections_by_bank(bank_ids: set[str], db=None) -> dict[str, list[str]]:
    """Đọc theo lô danh sách phần bắt buộc của từng bank; lỗi thì ném."""
    source = db or supabase_admin
    ids = {bank_id for bank_id in bank_ids if bank_id}
    if not ids:
        return {}
    shapes = _bank_shapes(list(ids), source)
    meta_of = {bank_id: {} for bank_id in ids}
    for chunk in _chunks(list(ids)):
        for row in _report_pages(
                "quiz_banks", "id, meta",
                lambda q, chunk=chunk: q.in_("id", chunk), db=source):
            if row.get("id") in meta_of:
                meta_of[row["id"]] = row.get("meta") or {}
    pronunciation = set()
    for chunk in _chunks(list(ids)):
        for row in _report_pages(
                "course_pronunciation_sets", "bank_id",
                lambda q, chunk=chunk: q.in_("bank_id", chunk)
                .eq("is_active", True), db=source):
            if row.get("bank_id") in ids:
                pronunciation.add(row["bank_id"])

    out: dict[str, list[str]] = {}
    for bank_id in ids:
        mcq, writing = shapes.get(bank_id, (set(), 0))
        meta = meta_of.get(bank_id) or {}
        reading = meta.get("short_reading")
        listening = meta.get("short_listening")
        solution = listening.get("solution") if isinstance(listening, dict) else None
        sections: list[str] = []
        if mcq:
            sections.append("quiz")
        if writing > 0:
            sections.append("writing")
        if (isinstance(reading, dict) and isinstance(reading.get("answers"), list)
                and bool(reading.get("answers"))):
            sections.append("reading")
        if (isinstance(solution, dict) and isinstance(solution.get("answers"), list)
                and bool(solution.get("answers"))):
            sections.append("listening")
        if bank_id in pronunciation:
            sections.append("pronunciation")
        out[bank_id] = sections
    return out


def _multisection_bank_ids(bank_ids: set[str], db=None) -> set[str]:
    """Đọc theo lô các bank có từ hai phần bắt buộc trở lên; lỗi thì ném."""
    return {
        bank_id
        for bank_id, sections in _live_course_sections_by_bank(bank_ids, db).items()
        if len(sections) > 1
    }


def course_bank_is_multisection(bank_id: str | None, db=None) -> bool:
    """Bank có từ hai phần; không đọc được thì fail closed để không thu nhầm."""
    if not bank_id:
        return True
    try:
        return bank_id in _multisection_bank_ids({bank_id}, db)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] không đọc được hình dạng nhiều phần bank=%s: %s",
                       bank_id, exc)
        return True


def _completing_session(runs: list[dict], answered: dict[str, set[str]],
                        mcq_qids: set[str]) -> dict | None:
    """Phiên mà TẠI ĐÓ bài vừa đủ câu — không phải phiên muộn nhất.

    Học viên làm lại một chặng sau khi đã xong là chuyện thường. Lấy phiên muộn
    nhất thì mục được đóng dấu bằng giờ của lượt làm lại: sai giờ nộp, sai điểm
    (điểm của lượt làm lại chứ không phải lượt hoàn thành), và một bài xong
    đúng hạn rồi ôn lại sau hạn sẽ bị đọc thành nộp trễ.

    Đường ghi thường đóng dấu ở đúng phiên khép lại bài; đường vá phải dựng lại
    CHÍNH kết quả ấy, chứ không phải một kết quả khác cũng hợp lý (codex cục bộ
    06/08).
    """
    ordered = sorted(runs, key=lambda r: r["ended_at"])
    if not mcq_qids:
        # Bộ đề không có câu trắc nghiệm nào: phiên chốt đầu tiên là bằng chứng.
        return ordered[0] if ordered else None
    seen: set[str] = set()
    for r in ordered:
        seen |= answered.get(r["id"], set())
        if mcq_qids <= seen:
            return r
    return None


class ReconcileIncomplete(Exception):
    """Lượt đối chiếu KHÔNG làm trọn — khác hẳn "không có gì để vá".

    Hai mặt đọc đều bọc lời gọi trong try/except để bật cờ "chưa đối chiếu
    được". Nuốt lỗi rồi trả một con số trông như thành công khiến trang vẽ
    "chưa nộp" như thể đó là sự thật.
    """


def reconcile_course_items(db, assignment_ids: list[str], *,
                           student_id: str | None = None) -> int:
    """Vá sổ cho bài tập THEO BUỔI. Trả về số mục đã vá.

    ── Vì sao cần ──────────────────────────────────────────────────────────
    `end_session` và `submit_course_writing` đều ghi sổ BEST-EFFORT: hỏng thì
    chỉ log, còn client nhận HTTP 200 nên không có gì kích hoạt thử lại. Với
    chặng CUỐI (hoặc lượt nộp tự luận) thì không còn lượt nào sau để gọi lại, và
    bài nằm ở "Cần nộp" vĩnh viễn.

    `reconcile_ledger_from_sessions` không đỡ được: nó đọc bảng `sessions` của
    Speaking, không đọc `quiz_sessions` (codex PR 954).

    ── MỘT luật cho mọi trục trặc: làm hết phần làm được, rồi NÉM ───────────
    Ba vòng soi liên tiếp đều vấp cùng một câu hỏi — lượt đọc bộ đề hỏng thì
    sao, lượt ghi một mục hỏng thì sao, lượt đọc phiên hỏng thì sao — vì mỗi
    chỗ tôi lại quyết một kiểu. Nay chỉ còn một luật: hỏng ở đâu cũng cố làm
    nốt phần còn lại, rồi ném `ReconcileIncomplete`. Đơn vị "phần còn lại" là
    MỘT LÔ 100 mục: trong lô thì được ăn cả ngã về không (đọc nửa vời sẽ đóng
    dấu sai giờ), còn lô này hỏng không kéo theo lô khác. Hai mặt đọc của giáo viên
    và một mặt đọc của học viên đều đã bọc sẵn try/except để bật cờ, nên "ném"
    đúng nghĩa là "nói thật với người đang đọc trang".

    ── HAI loại bằng chứng, đọc RỜI nhau ───────────────────────────────────
    Một dòng tự luận đã chấm tự nó đủ để chốt sổ: nó không cần biết bộ đề có
    bao nhiêu câu hay em ấy đã làm những phiên nào. Bắt nó đi chung đường đọc
    với nhóm trắc nghiệm nghĩa là một lượt đọc `quiz_questions` hỏng cũng chặn
    luôn những bài viết đã chấm — chặn vì một dữ liệu không ai dùng tới.

    ── Vì sao đọc THEO LÔ ──────────────────────────────────────────────────
    Đa số mục "chưa nộp" là chưa nộp THẬT — em ấy chưa làm. Hỏi từng mục thì
    một lớp 14 em × 5 bài giao tốn hàng trăm lượt đọc mỗi lần mở trang, để vá
    một sự cố hiếm: cả lớp trả giá cho một trường hợp lẻ.

    ── Vì sao KHÔNG chặn theo hạn nộp ──────────────────────────────────────
    Speaking chặn sau hạn ở chính đường ghi (`sessions.py`), nên đường vá của
    nó chặn theo là ĐÚNG NHỊP. Bài theo buổi thì `end_session` và
    `submit_course_writing` KHÔNG chặn — bài muộn vẫn được ghi, và bảng của
    giáo viên gọi nó là trễ bằng cách so `submitted_at` với hạn. Nếu đường vá
    lại chặt hơn đường ghi thì em nào làm muộn mà gặp lượt ghi sổ hỏng sẽ kẹt
    VĨNH VIỄN — đúng cái lỗi hàm này sinh ra để sửa.

    Luỹ đẳng: `mark_item_submitted` chỉ ghi khi `submitted_at IS NULL`.
    """
    hurt: list[str] = []
    fixed = 0
    repair_scope = {"student_id": student_id} if student_id is not None else {}

    def _stamp(item_id, kind, art, done_at, score):
        """Đóng dấu thời điểm LÀM XONG, không phải thời điểm vá: bài xong lúc
        18:00 mà vá lúc 20:00 sẽ bị đọc thành nộp trễ — đường vá tự tạo ra đúng
        cái kết luận sai mà nó sinh ra để sửa."""
        nonlocal fixed
        try:
            if mark_item_submitted(db, item_id=item_id, artifact_kind=kind,
                                   artifact_id=art, score=score, now=done_at, **repair_scope):
                fixed += 1
        except Exception as exc:  # noqa: BLE001
            # Thử tiếp những mục còn lại: một mục hỏng không được cản cả lớp.
            logger.warning("[quiz] reconcile: ghi sổ hỏng item=%s: %s", item_id, exc)
            hurt.append(f"ghi item={item_id}")

    _visit_course_item_handins(
        db, assignment_ids, _stamp, hurt, student_id=student_id, read_only=False,
    )
    if fixed:
        logger.info("[quiz] đã vá %s mục bài tập theo buổi", fixed)
    if hurt:
        raise ReconcileIncomplete("; ".join(hurt))
    return fixed


def course_item_handins(db, assignment_ids: list[str], items: list[dict], *,
                         student_id: str) -> tuple[dict[str, dict], bool]:
    """Project this learner's course hand-ins and report incomplete reads."""
    handins: dict[str, dict] = {}
    hurt: list[str] = []

    def record(item_id, kind, artifact_id, done_at, score):
        handins[item_id] = item_submission_patch(
            artifact_kind=kind, artifact_id=artifact_id, score=score, now=done_at,
        )

    own_items = [item for item in items if item.get("student_id") == student_id]
    _visit_course_item_handins(
        db, assignment_ids, record, hurt, student_id=student_id,
        items=own_items, read_only=True,
    )
    return handins, bool(hurt)


def _latest_timestamp(values: list[str | None]) -> datetime | None:
    """Return the latest aware UTC datetime if every timestamp in ``values`` parses cleanly."""
    if not values:
        return None
    best_dt: datetime | None = None
    for raw in values:
        dt = _at(raw)
        if dt is None:
            return None
        if best_dt is None or dt > best_dt:
            best_dt = dt
    return best_dt


def _latest_attempt_for_item(item: dict) -> tuple[int, dict | None]:
    mastery = item.get("mastery") if isinstance(item.get("mastery"), dict) else {}
    attempts = list(mastery.get("attempts") or [])
    attempt_no = course_section_attempt_no(item)
    attempt = attempts[-1] if attempts else None
    if (
        mastery.get("section_attempt_pending") is True
        and (not attempt or int(attempt.get("attempt_no") or 0) != attempt_no)
    ):
        attempt = None
    return attempt_no, attempt


def _reconcile_multisection_chunk(
    db,
    items_chunk: list[dict],
    course_by_id: dict[str, dict],
    required_by_item: dict[str, list[str]],
    stamp,
    *,
    read_only: bool,
    hurt: list[str],
) -> None:
    """Evaluate and (when ``not read_only``) repair one chunk of multisection course items."""
    settled_needs_writing: list[tuple[dict, list[str], int, dict]] = []
    need_evidence: list[tuple[dict, list[str], int, dict | None]] = []

    for item in items_chunk:
        item_id = item["id"]
        req = required_by_item[item_id]
        assignment = course_by_id[item["assignment_id"]]
        attempt_no, attempt = _latest_attempt_for_item(item)

        # Already-settled attempt: decide from mastery alone with zero extra reads for retry_full.
        if attempt and attempt.get("completed") is True and attempt.get("pct") is not None:
            quiz_sid = next(iter(attempt.get("sessions") or []), None)
            decision = compute_course_completion(
                item=item, assignment=assignment, required=req,
                results={}, artifacts={"quiz": quiz_sid, "writing": None},
                attempt_no=attempt_no, now_iso=attempt.get("at"),
            )
            if not decision.should_submit:
                continue  # retry_full -> submitted_at NULL is intentional
            done_at = _at(decision.completed_at)
            if done_at is None:
                logger.warning("[quiz] reconcile: settled item=%s missing attempt.at; skipping", item_id)
                continue
            if quiz_sid:
                stamp(item_id, "quiz_session", quiz_sid, done_at, decision.pct)
            elif "writing" in req:
                settled_needs_writing.append((item, req, attempt_no, attempt))
            else:
                logger.info(
                    "[quiz] reconcile: item=%s has no quiz/writing artifact_kind (mig 312); skipping",
                    item_id,
                )
            continue

        # Migration 312 CHECK only allows quiz_session / course_writing artifact_kind.
        if "quiz" not in req and "writing" not in req:
            logger.info(
                "[quiz] reconcile: multisection item=%s requires only %s (no artifact_kind in mig 312); skipping",
                item_id, req,
            )
            continue

        # If quiz is required and not yet recorded in mastery, leave it to the learner's runner.
        quiz_sec = ((attempt or {}).get("sections") or {}).get("quiz") if attempt else None
        if "quiz" in req and not (isinstance(quiz_sec, dict) and quiz_sec.get("completed")):
            continue

        need_evidence.append((item, req, attempt_no, attempt))

    # Batch-read writing rows for settled items without quiz + unsettled items needing writing.
    writing_item_ids = [
        item["id"] for item, _req, _an, _att in settled_needs_writing
    ] + [
        item["id"] for item, req, _an, _att in need_evidence if "writing" in req
    ]
    writing_by_item: dict[str, list[dict]] = {}
    if writing_item_ids:
        for c in _chunks(writing_item_ids):
            for w in _report_pages(
                "course_writing_submissions",
                "id, class_assignment_item_id, total, clean, duration_sec, graded_at, attempt_no, items",
                lambda q, c=c: q.in_("class_assignment_item_id", c),
                db=db,
            ):
                iid = w.get("class_assignment_item_id")
                if iid:
                    writing_by_item.setdefault(iid, []).append(w)

    # Emit settled writing-only receipts.
    for item, req, attempt_no, attempt in settled_needs_writing:
        item_id = item["id"]
        assignment = course_by_id[item["assignment_id"]]
        w_rows = _course_rows_for_attempt(writing_by_item.get(item_id, []), attempt_no)
        if not w_rows or _writing_row_is_broken(w_rows[0]):
            continue
        decision = compute_course_completion(
            item=item, assignment=assignment, required=req,
            results={}, artifacts={"quiz": None, "writing": w_rows[0].get("id")},
            attempt_no=attempt_no, now_iso=attempt.get("at"),
        )
        done_at = _at(decision.completed_at)
        if decision.should_submit and decision.artifact_id and done_at is not None:
            stamp(item_id, decision.artifact_kind, decision.artifact_id, done_at, decision.pct)

    if not need_evidence:
        return

    # Batched reads for section, pronunciation, and quiz session timestamps.
    sec_item_ids = [
        item["id"] for item, req, _an, _att in need_evidence
        if ("reading" in req or "listening" in req)
    ]
    sections_by_item: dict[str, list[dict]] = {}
    if sec_item_ids:
        for c in _chunks(sec_item_ids):
            for s in _report_pages(
                "course_section_submissions",
                "id, class_assignment_item_id, section, total, correct, score, duration_sec, submitted_at, attempt_no",
                lambda q, c=c: q.in_("class_assignment_item_id", c),
                db=db,
            ):
                iid = s.get("class_assignment_item_id")
                if iid:
                    sections_by_item.setdefault(iid, []).append(s)

    pron_item_ids = [
        item["id"] for item, req, _an, _att in need_evidence if "pronunciation" in req
    ]
    pron_by_item: dict[str, list[dict]] = {}
    if pron_item_ids:
        for c in _chunks(pron_item_ids):
            for p in _report_pages(
                "course_pronunciation_submissions",
                "id, class_assignment_item_id, pronunciation_score, duration_sec, graded_at, created_at, attempt_no",
                lambda q, c=c: q.in_("class_assignment_item_id", c).eq("status", "completed"),
                db=db,
            ):
                iid = p.get("class_assignment_item_id")
                if iid:
                    pron_by_item.setdefault(iid, []).append(p)

    quiz_sids = list({
        sid
        for _item, req, _an, att in need_evidence
        if "quiz" in req and att
        for sid in (att.get("sessions") or [])
        if sid
    })
    session_ended_at: dict[str, str] = {}
    if quiz_sids:
        for c in _chunks(quiz_sids):
            for qs_row in _report_pages(
                "quiz_sessions", "id, ended_at",
                lambda q, c=c: q.in_("id", c),
                db=db,
            ):
                if qs_row.get("id") and qs_row.get("ended_at"):
                    session_ended_at[qs_row["id"]] = qs_row["ended_at"]

    for item, req, attempt_no, attempt in need_evidence:
        item_id = item["id"]
        assignment = course_by_id[item["assignment_id"]]
        results: dict[str, dict] = {}
        artifacts: dict[str, str | None] = {"quiz": None, "writing": None}
        timestamps: list[str | None] = []

        if "quiz" in req:
            quiz_sec = ((attempt or {}).get("sections") or {}).get("quiz") or {}
            results["quiz"] = dict(quiz_sec)
            sids = list((attempt or {}).get("sessions") or [])
            artifacts["quiz"] = next(iter(sids), None)
            q_ts = _latest_timestamp([session_ended_at.get(s) for s in sids])
            if q_ts is None:
                logger.warning("[quiz] reconcile: item=%s missing quiz ended_at; skipping", item_id)
                continue
            timestamps.append(q_ts.isoformat())

        if "writing" in req:
            w_rows = _course_rows_for_attempt(writing_by_item.get(item_id, []), attempt_no)
            if not w_rows or _writing_row_is_broken(w_rows[0]):
                continue
            w = w_rows[0]
            total = int(w.get("total") or 0)
            if not total:
                continue
            clean = int(w.get("clean") or 0)
            results["writing"] = {
                "completed": True, "correct": clean, "total": total,
                "pct": course_hand_in_score(has_mcq=False, clean=clean, total=total),
                "duration_sec": int(w.get("duration_sec") or 0),
                "completed_at": w.get("graded_at"),
            }
            artifacts["writing"] = w.get("id")
            timestamps.append(w.get("graded_at"))

        if "reading" in req or "listening" in req:
            s_rows = _course_rows_for_attempt(sections_by_item.get(item_id, []), attempt_no)
            for s in s_rows:
                name = s.get("section")
                if name in req and name in ("reading", "listening"):
                    results[name] = {
                        "completed": True,
                        "correct": int(s.get("correct") or 0),
                        "total": int(s.get("total") or 0),
                        "pct": round(float(s.get("score") or 0), 1),
                        "duration_sec": int(s.get("duration_sec") or 0),
                        "completed_at": s.get("submitted_at"),
                    }
                    timestamps.append(s.get("submitted_at"))

        if "pronunciation" in req:
            p_rows = sorted(
                _course_rows_for_attempt(pron_by_item.get(item_id, []), attempt_no),
                key=lambda r: str(r.get("created_at") or ""),
                reverse=True,
            )
            if not p_rows or p_rows[0].get("pronunciation_score") is None:
                continue
            p = p_rows[0]
            results["pronunciation"] = {
                "completed": True, "correct": None, "total": None,
                "pct": round(float(p.get("pronunciation_score")), 1),
                "duration_sec": int(p.get("duration_sec") or 0),
                "completed_at": p.get("graded_at"),
            }
            timestamps.append(p.get("graded_at"))

        if not all(name in results for name in req):
            continue

        completed_at = _latest_timestamp(timestamps)
        if completed_at is None:
            logger.warning("[quiz] reconcile: item=%s missing section timestamp; skipping", item_id)
            continue

        decision = compute_course_completion(
            item=item, assignment=assignment, required=req,
            results=results, artifacts=artifacts,
            attempt_no=attempt_no, now_iso=completed_at.isoformat(),
        )
        if not decision.complete:
            continue

        if read_only:
            if decision.should_submit and decision.artifact_id:
                stamp(item_id, decision.artifact_kind, decision.artifact_id, completed_at, decision.pct)
            continue

        # Write mode: persist verdict (decision.patch) even when not passing so
        # teachers see "làm lại toàn bài" instead of "chưa bắt đầu" (1170 /
        # D-1528), with CAS on updated_at so a concurrent retry_full wins.
        # Only call stamp() (submit) when decision.should_submit and artifact_id.
        if decision.patch:
            write_patch = {**decision.patch, "updated_at": _now()}
            try:
                q = db.table("class_assignment_items").update(write_patch).eq("id", item_id)
                if item.get("updated_at") is not None:
                    q = q.eq("updated_at", item["updated_at"])
                changed = q.execute().data or []
            except Exception as exc:  # noqa: BLE001
                logger.warning("[quiz] reconcile: ghi mastery hỏng item=%s: %s", item_id, exc)
                hurt.append(f"ghi mastery item={item_id}")
                continue
            if not changed:
                continue
        if decision.should_submit and decision.artifact_id:
            stamp(item_id, decision.artifact_kind, decision.artifact_id, completed_at, decision.pct)


def _visit_course_item_handins(db, assignment_ids: list[str], stamp, hurt: list[str], *,
                               student_id: str | None, items: list[dict] | None = None,
                               read_only: bool = False) -> None:
    """Read the evidence for course hand-ins in both projection and repair."""
    if not assignment_ids or items == []:
        return

    def _try(what, fn):
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] reconcile: %s hỏng: %s", what, exc)
            hurt.append(what)
            return None

    course: dict[str, dict] = {}
    for c in _chunks(list(assignment_ids)):
        _try(f"đọc bài giao ({len(c)} mã)", lambda c=c: course.update(
            {a["id"]: a for a in _report_pages(
                "class_assignments", "id, content_id, skill, content_config",
                lambda q, c=c: q.in_("id", c), db=db) if a.get("skill") == "course"}))
    if not course:
        return

    if items is None:
        def assignment_items(query, assignment_ids):
            query = query.in_("assignment_id", assignment_ids)
            if student_id is not None:
                query = query.eq("student_id", student_id)
            return query

        items = []
        for c in _chunks(list(course)):
            _try(f"đọc mục bài giao ({len(c)} bài)", lambda c=c: items.extend(
                _report_pages("class_assignment_items",
                              "id, assignment_id, student_id, submitted_at, passed_at, score, mastery, updated_at",
                              lambda q, c=c: assignment_items(q, c), db=db)))
    pending = {i["id"]: i for i in items if i.get("assignment_id") in course and not i.get("submitted_at")}
    if not pending:
        return

    def _bank_of(item_id):
        return (course.get(pending[item_id]["assignment_id"]) or {}).get("content_id")

    # Determine required sections from content_config snapshot first; only query live
    # bank shape for legacy assignments lacking a snapshot (1115 / D-1450).
    snap_by_assignment: dict[str, list[str] | None] = {}
    bad_assignments: set[str] = set()
    legacy_bank_ids: set[str] = set()
    for item_id, row in pending.items():
        aid = row["assignment_id"]
        if aid not in snap_by_assignment and aid not in bad_assignments:
            try:
                snap_by_assignment[aid] = _snapshotted_course_sections(course[aid])
            except Exception as exc:  # noqa: BLE001
                logger.warning("[quiz] reconcile: snapshot không hợp lệ assignment=%s: %s", aid, exc)
                bad_assignments.add(aid)
                hurt.append(f"snapshot assignment={aid}")
        if aid in bad_assignments:
            continue
        if snap_by_assignment[aid] is None and _bank_of(item_id):
            legacy_bank_ids.add(_bank_of(item_id))

    gated_live: set[str] = set()
    writing_only_live: set[str] = set()
    if legacy_bank_ids:
        try:
            live_sections_by_bank = _live_course_sections_by_bank(legacy_bank_ids, db)
            gated_live = {
                bid for bid, secs in live_sections_by_bank.items() if len(secs) > 1
            }
            writing_only_live = {
                bid for bid, secs in live_sections_by_bank.items() if secs == ["writing"]
            }
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] reconcile: đọc hình dạng nhiều phần hỏng: %s", exc)
            gated_live = legacy_bank_ids
            hurt.append("đọc hình dạng nhiều phần")

    multi_items: list[dict] = []
    required_by_item: dict[str, list[str]] = {}
    legacy_pending: dict[str, dict] = {}
    # Mục chụp đúng một phần trắc nghiệm: chỉ phiên trắc nghiệm là bằng chứng.
    # Bank có thêm phần viết sau lúc giao không đổi được việc đã giao.
    quiz_only_snapshot: set[str] = set()
    for item_id, row in pending.items():
        aid = row["assignment_id"]
        if aid in bad_assignments:
            continue
        snap = snap_by_assignment.get(aid)
        if snap is not None:
            if len(snap) > 1 or snap == ["writing"]:
                multi_items.append(row)
                required_by_item[item_id] = snap
            elif snap == ["quiz"]:
                legacy_pending[item_id] = row
                quiz_only_snapshot.add(item_id)
            # Một phần đọc, nghe hoặc phát âm: mig 312 không có artifact_kind
            # cho chúng, nên không bằng chứng nào ở dưới chốt được mục này.
        else:
            bank_id = _bank_of(item_id)
            if bank_id in gated_live:
                continue
            if bank_id in writing_only_live:
                multi_items.append(row)
                required_by_item[item_id] = ["writing"]
            else:
                legacy_pending[item_id] = row

    if multi_items:
        for chunk in _chunks(multi_items):
            _try(
                f"đối chiếu nhiều phần ({len(chunk)} mục)",
                lambda chunk=chunk: _reconcile_multisection_chunk(
                    db, chunk, course, required_by_item, stamp,
                    read_only=read_only, hurt=hurt,
                ),
            )

    pending = legacy_pending
    if not pending:
        return

    # ── Bằng chứng 1: bài tự luận ĐÃ CHẤM ───────────────────────────────────
    # Tự nó đủ, kể cả khi bộ đề vừa bị nạp lại và phần viết đã biến mất: lấy
    # hình dạng bộ đề HÔM NAY để phán một việc đã xảy ra HÔM QUA sẽ bỏ rơi đúng
    # những lượt nộp cần cứu.
    wrote: dict[str, dict] = {}
    def _collect_writing(chunk_ids: list[str]) -> None:
        for w in _report_pages(
            "course_writing_submissions",
            "id, class_assignment_item_id, graded_at, total, clean, attempt_no",
            lambda q, c=chunk_ids: q.in_("class_assignment_item_id", c),
            db=db,
        ):
            iid = w.get("class_assignment_item_id")
            if not iid or not course_writing_row_after_return(w, pending.get(iid)):
                continue
            prev = wrote.get(iid)
            if prev is None or int(w.get("attempt_no") or 1) >= int(prev.get("attempt_no") or 1):
                wrote[iid] = w

    for c in _chunks([i for i in pending if i not in quiz_only_snapshot]):
        _try(f"đọc bài tự luận ({len(c)} mục)", lambda c=c: _collect_writing(c))
    # Hình dạng bộ đề đọc THEO LÔ: vòng lặp dưới có thể chạy qua nhiều mục của
    # cùng một bank, và hỏi lại từng mục là N lượt đọc cho một câu trả lời.
    #
    # Đọc hỏng KHÔNG được chặn lượt chốt sổ. Dòng tự luận đã chấm tự nó đủ để
    # chốt sổ; bắt nó chờ `quiz_questions` là dựng lại đúng cái ràng buộc mà
    # docstring trên nói phải tránh — và bộ test đã bắt tôi làm thế.
    #
    # Không biết hình dạng ⇒ coi như CÓ trắc nghiệm ⇒ không chạm cột điểm. Chiều
    # an toàn là không ghi: ghi nhầm sẽ xoá kết quả trắc nghiệm, còn không ghi
    # chỉ là để trống một con số mà `course_verdict` sẽ điền.
    try:
        w_shapes = _bank_shapes([b for b in {_bank_of(i) for i in wrote} if b], db)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] reconcile: không đọc được hình dạng bộ đề: %s", exc)
        w_shapes = {}
        hurt.append("đọc hình dạng bộ đề")
    for item_id, w in wrote.items():
        bank = _bank_of(item_id)
        known = bank in w_shapes
        stamp(item_id, "course_writing", w["id"], _at(w.get("graded_at")),
               course_hand_in_score(
                   has_mcq=(not known) or bool(w_shapes[bank][0]),
                   clean=w.get("clean"), total=w.get("total")))

    # ── Bằng chứng 2: các phiên trắc nghiệm đã chốt ─────────────────────────
    rest = [i for i in pending if i not in wrote]
    for c in _chunks(rest):
        _try(f"đọc bằng chứng trắc nghiệm ({len(c)} mục)",
             lambda c=c: _reconcile_chunk(
                 c, _bank_of, stamp, db, quiz_only=quiz_only_snapshot))


def bank_has_mcq(bank_id: str | None) -> bool:
    """Bộ đề này có câu trắc nghiệm không — và KHÔNG CHẮC thì trả True.

    `_course_bank_shape` KHÔNG ném khi đọc hỏng: nó trả `(set(), 0, False)`.
    Nên `bool(_course_bank_shape(x)[0])` đọc một lượt đọc hỏng thành "bộ đề
    chỉ có tự luận" — và ghi độ sạch bài viết đè lên kết quả trắc nghiệm, đúng
    cái hỏng cả bản vá này sinh ra để chặn, chỉ khác là nó chỉ nổ khi
    `quiz_questions` đang chập chờn (codex #994, P1).

    Ba nơi gọi từng tự bóc `[0]` và cả ba cùng sai một kiểu. Gói lại một hàm để
    chiều an toàn nằm ở MỘT chỗ: không đọc được ⇒ coi như CÓ trắc nghiệm ⇒ không
    chạm cột điểm. Không ghi chỉ để trống một con số `course_verdict` sẽ điền;
    ghi nhầm thì xoá mất bằng chứng.
    """
    mcq, _writing, ok = _course_bank_shape(bank_id)
    return (not ok) or bool(mcq)


def _reconcile_chunk(item_ids: list[str], bank_of, stamp, db=None, *,
                     quiz_only: set[str] | frozenset[str] = frozenset()) -> None:
    """Vá MỘT LÔ mục mà bằng chứng nằm ở các phiên trắc nghiệm đã chốt.

    Ném thì cả lô này không vá gì — xem `_try`. Không trả về số đếm: `stamp`
    mới biết lượt ghi nào THỰC SỰ vào sổ (lệnh ghi luỹ đẳng có thể không đổi
    dòng nào), nên để nó đếm một mình.
    """
    runs: dict[str, list[dict]] = {}
    for r in _report_pages(
            "quiz_sessions",
            "id, kind, ended_at, class_assignment_item_id, "
            "total_questions, total_correct",
            lambda q: q.in_("class_assignment_item_id", item_ids)
                       .eq("ended_by", "completed"), db=db):
        # Chỉ lượt CHÍNH: phiên kiểm tra lại là mẫu nhỏ ngẫu nhiên, không phải
        # một chặng.
        if (r.get("kind") or "run") == "run" and r.get("ended_at"):
            runs.setdefault(r["class_assignment_item_id"], []).append(r)

    # Đây là chỗ N mục co xuống còn vài mục: không phiên nào chốt thì không có
    # gì để vá, và mọi lượt đọc tốn kém phía dưới đều khỏi phải chạy.
    cand = [i for i in item_ids if i in runs]
    if not cand:
        return

    # Câu đã trả lời, giữ THEO TỪNG PHIÊN — gộp thẳng thành một tập cho mỗi mục
    # thì mất thông tin cần để biết PHIÊN NÀO làm xong bài.
    sids = {r["id"] for i in cand for r in runs[i]}
    answered: dict[str, set[str]] = {}
    for c in _chunks(list(sids)):
        for a in _report_pages("quiz_attempts", "session_id, qid",
                               lambda q, c=c: q.in_("session_id", c), db=db):
            if a.get("qid") and a.get("session_id") in sids:
                answered.setdefault(a["session_id"], set()).add(a["qid"])

    shapes = _bank_shapes([b for b in {bank_of(i) for i in cand} if b], db)
    for item_id in cand:
        mcq_qids, writing = shapes.get(bank_of(item_id), (set(), 0))
        # Bộ đề còn phần viết mà không có dòng tự luận nào (mục này đã bị loại
        # khỏi nhóm kia) thì bài chưa xong, dù đã làm hết trắc nghiệm.
        # Trừ mục mà bản chụp lúc giao chỉ có trắc nghiệm: phần viết đến sau.
        if writing and item_id not in quiz_only:
            continue
        done = _completing_session(runs[item_id], answered, mcq_qids)
        if not done:
            continue
        stamp(item_id, "quiz_session", done["id"], _at(done.get("ended_at")),
              round(int(done["total_correct"]) / int(done["total_questions"]) * 100, 1)
              if done.get("total_questions") else None)


def _settled_next_action(item: dict | None, attempt_no: int) -> str | None:
    """Bước tiếp theo ĐÃ GHI cho lượt này. Chỉ đọc: chưa chốt thì trả None."""
    mastery = (item or {}).get("mastery") or {}
    last = (mastery.get("attempts") or [None])[-1] or {}
    if last.get("completed") is not True or int(last.get("attempt_no") or 1) != int(attempt_no):
        return None
    if item.get("passed_at"):
        return "passed"
    cfg = mastery_config({"content_config": item.get("content_config") or {}})
    return _recorded_next_action(last, cfg["pass_pct"])


def course_writing_state(
    *, user_id: str, bank_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Phần tự luận của bank này: đề, và bản chấm nếu đã nộp.

    Trả cả `submitted` để trang biết hiện KHUNG VIẾT hay hiện BẢN CHẤM — trạng
    thái ấy do server giữ, không do localStorage: xoá bộ nhớ trình duyệt không
    được biến một lượt đã dùng thành một lượt mới.
    """
    # Đọc theo MỤC BÀI GIAO, không theo (bank, học viên): giao LẠI cùng bộ bài
    # là một lượt MỚI, và đọc theo bank sẽ lôi bài của lần giao trước ra rồi báo
    # "đã nộp" cho một bài chưa ai làm (codex #935).
    item = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
    if assignment_item_id and not item:
        raise HTTPException(404, "Không tìm thấy bài đã nộp")
    attempt_no = course_section_attempt_no(item)
    # Đọc cờ TRƯỚC khi đọc bài: lượt chấm vừa xong giữa hai lần đọc thì thà báo
    # "đang chấm" thêm một nhịp, không báo "chưa nhận" cho bài đã lưu.
    in_flight = bool(item) and (str(item["id"]), int(attempt_no)) in WRITING_IN_FLIGHT
    bank = _bank_meta_for_review_or_404(bank_id, user_id)
    lab = sentence_lab_grader.is_sentence_lab_bank(bank)
    try:
        qs = (supabase_admin.table("quiz_questions")
              .select("qid, prompt, explain, points, item_key, subtype, order"
                      + (", segments" if lab else ""))
              .eq("bank_id", bank_id).eq("type", "writing")
              .order("order").execute().data) or []
        all_rows = ((supabase_admin.table("course_writing_submissions")
                 .select("*").eq("class_assignment_item_id", item["id"])
                 .execute().data) or []) if item else []
        rows = _course_rows_for_attempt(all_rows, attempt_no)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read course writing failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc phần tự luận. Vui lòng thử lại.") from None

    sub = rows[0] if rows else None
    read_only_fallback = False
    if item and (not sub or _writing_row_is_broken(sub)) and attempt_no > 1:
        completed_rows = [r for r in all_rows if not _writing_row_is_broken(r)]
        if completed_rows:
            timer = assignment_timer_state(item, {
                "content_config": item.get("content_config") or {},
                "due_at": item.get("due_at"),
            })
            if not _lab_assignment_open(bank_id, user_id, item) or (
                    timer.get("is_timed") and timer.get("is_expired")):
                sub = max(completed_rows, key=lambda r: int(r.get("attempt_no") or 1))
                attempt_no = int(sub.get("attempt_no") or 1)
                read_only_fallback = True
    complete_sub = bool(sub) and not _writing_row_is_broken(sub)
    # Bản nháp đọc khi chưa có bản chấm HOÀN TẤT. Dòng partial từng làm client
    # xoá localStorage sau POST; không đọc bản dự phòng server ở đây thì mở lại
    # được khung viết nhưng khung trắng, dù đủ câu vẫn còn trong DB.
    draft = None
    draft_unavailable = False
    if item and (not sub or _writing_row_is_broken(sub)):
        try:
            all_drafts = (supabase_admin.table("course_writing_drafts")
                 .select("answers, updated_at, attempt_no")
                 .eq("class_assignment_item_id", item["id"])
                 .execute().data) or []
            d = _course_rows_for_attempt(all_drafts, attempt_no)
            draft = d[0] if d else None
        except Exception as exc:  # noqa: BLE001
            # Nháp hỏng KHÔNG chặn học viên khỏi phần viết. Nhưng "không đọc
            # được" khác "chưa có": trang mà gửi nháp lúc này thì đè bản mới hơn
            # học viên viết ở máy khác (COURSE-WRITING-DRAFT-TWO-DEVICES-1).
            logger.warning("[quiz] đọc nháp tự luận hỏng item=%s: %s", item["id"], exc)
            draft = None
            draft_unavailable = True
    if lab:
        return _sentence_lab_state(
            revision_open=bool(item) and complete_sub
            and not read_only_fallback
            and not _lab_revision_done(sub)
            and _lab_assignment_open(bank_id, user_id, item),
            read_only_fallback=read_only_fallback,
            bank=bank, item=item, attempt_no=attempt_no, qs=qs, sub=sub,
            complete_sub=complete_sub, draft=draft,
            draft_unavailable=draft_unavailable, in_flight=in_flight,
        )
    return {
        # id MỤC BÀI GIAO — trang khoá bản nháp vào nó: giao lại cùng bộ bài là
        # một lượt MỚI, và nháp của lần trước không được rót vào lần này.
        "item_id": (item or {}).get("id"),
        "attempt_no": attempt_no,
        # Đề luôn trả — kể cả sau khi nộp, để học viên đọc lại đề bên cạnh bản
        # chấm. `explain` (đáp án mẫu) CHỈ trả sau khi đã nộp.
        "questions": [{
            "qid":      q["qid"],
            "prompt":   q.get("prompt"),
            "subtype":  q.get("subtype"),
            "points":   q.get("points"),
            "item_key": q.get("item_key"),
            **({"explain": q.get("explain")} if complete_sub else {}),
        } for q in qs],
        # Dòng partial KHÔNG phải "đã nộp": trang phải hiện lại KHUNG VIẾT để
        # em ấy bấm Nộp lần nữa, nhưng không được lộ đáp án mẫu trước lượt đó.
        "submitted": complete_sub,
        "in_flight": in_flight,
        "next_action": _settled_next_action(item, attempt_no) if complete_sub else None,
        "grader_failed": _writing_row_is_broken(sub),
        # Bản nháp máy chủ giữ; trang ghép nó với bản trong máy theo từng câu.
        # `None` = chưa có, hoặc không đọc được — ca sau có cờ riêng, và trang
        # không gửi nháp cho tới khi đọc lại được.
        "draft": ({"answers": draft.get("answers") or {},
                   "updated_at": draft.get("updated_at")} if draft else None),
        "draft_unavailable": draft_unavailable,
        "submission": ({
            "items":     sub.get("items"),
            "total":     sub.get("total"),
            "clean":     sub.get("clean"),
            "graded_at": sub.get("graded_at"),
        } if complete_sub else None),
    }


def _lab_assignment_open(bank_id: str, user_id: str, item: dict) -> bool:
    """Bài giao còn nhận bài (chưa quá hạn, lớp chưa lưu trữ) — cùng cổng của
    lượt nộp. Quá hạn thì không viết lại nữa (không tốn lượt gọi model), nhưng
    vẫn chốt được để xem đáp án."""
    try:
        _bank_meta_or_404(bank_id, user_id)
        live = _assignment_item_for(bank_id, user_id,
                                    assignment_item_id=item.get("id"))
    except HTTPException as exc:
        # Lớp đã lưu trữ: cổng trả 409 `cohort_archived` (không phải 404). Đó
        # cũng là "bài giao đã đóng" — học viên vẫn xem kết quả và chốt được.
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        if exc.status_code == 404 or (
                exc.status_code == 409
                and detail.get("code") == COHORT_ARCHIVED_CODE):
            return False
        raise
    return bool(live) and live.get("id") == item.get("id")


def _sentence_lab_state(*, bank: dict, item: dict | None, attempt_no: int,
                        qs: list, sub: dict | None, complete_sub: bool,
                        draft: dict | None, draft_unavailable: bool = False,
                        revision_open: bool = False,
                        read_only_fallback: bool = False, in_flight: bool = False) -> dict:
    lab = (bank.get("meta") or {}).get("sentence_lab") or {}
    done = complete_sub and _lab_revision_done(sub)
    reveal = done and not read_only_fallback
    show_guide = complete_sub or not lab.get("show_guidance_after_first_submission")
    return {
        "item_id": (item or {}).get("id"),
        "attempt_no": attempt_no,
        "questions": [{
            "qid":      q["qid"],
            "prompt":   q.get("prompt"),
            "subtype":  q.get("subtype"),
            "points":   q.get("points"),
            "item_key": q.get("item_key"),
            # Chỉ phần đề CÔNG KHAI; khóa chấm không bao giờ rời máy chủ.
            "sentence_lab_item": _lab_segments(q).get("item"),
            **({"explain": q.get("explain")} if reveal else {}),
        } for q in qs],
        "submitted": complete_sub,
        "in_flight": in_flight,
        "next_action": _settled_next_action(item, attempt_no) if complete_sub else None,
        "grader_failed": _writing_row_is_broken(sub),
        "draft": ({"answers": draft.get("answers") or {},
                   "updated_at": draft.get("updated_at")} if draft else None),
        "draft_unavailable": draft_unavailable,
        "submission": ({
            "items":     _lab_public_items(sub.get("items") or [], reveal=reveal),
            "total":     sub.get("total"),
            "clean":     sub.get("clean"),
            "graded_at": sub.get("graded_at"),
        } if complete_sub else None),
        "sentence_lab": {
            "kind": lab.get("kind"),
            "session_id": lab.get("session_id"),
            "title": lab.get("title"),
            "group_title": lab.get("group_title"),
            "checkpoint": bool(lab.get("checkpoint")),
            "guide": lab.get("guide") if show_guide else None,
            "guide_locked": not show_guide,
            "revision_done": done,
            "revision_open": bool(revision_open),
            # Chỉ xem lại lượt 1 khi lượt 2 chưa nộp đã đóng: giữ nguyên khóa 409
            # và không lộ đáp án mẫu nếu giáo viên gia hạn về sau.
            "read_only_fallback": bool(read_only_fallback),
            "max_revision_items": sentence_lab_grader.MAX_REVISION_ITEMS,
        },
    }


# ── Single-question self-study server check (SERVERCHECK-0108 T003) ──────────

_CHECK_QUESTION_COLUMNS = (
    "qid, item_key, skill, type, subtype, input, options, answer, accept, "
    "explain, why_wrong"
)


def _check_response_payload(
    *,
    client_id: str,
    question: dict,
    answer_given: str,
    is_correct: bool,
    corrected: str | None,
    replayed: bool,
) -> dict:
    raw_answer = question.get("answer")
    answer_out = raw_answer if isinstance(raw_answer, (int, bool)) else None
    raw_accept = question.get("accept")
    accept_out = [str(a) for a in raw_accept] if isinstance(raw_accept, list) else None
    raw_explain = question.get("explain")
    explain_out = str(raw_explain) if raw_explain is not None else None
    trap_out = None
    if not is_correct and question.get("input") in ("choice", "syllable"):
        traps = question.get("why_wrong")
        if isinstance(traps, dict):
            try:
                picked = str(int(str(answer_given).strip()))
            except (TypeError, ValueError):
                picked = None
            if picked is not None and traps.get(picked):
                trap_out = str(traps[picked])
    return {
        "client_id": str(client_id),
        "qid": str(question["qid"]),
        "is_correct": bool(is_correct),
        "corrected": corrected,
        "answer": answer_out,
        "accept": accept_out,
        "explain": explain_out,
        "why_wrong": trap_out,
        "replayed": bool(replayed),
    }


def _check_owned_session_404(session_id: str, user_id: str) -> dict:
    """FR-003: both missing and foreign sessions return 404 with no key."""
    try:
        rows = (
            supabase_admin.table("quiz_sessions").select("*")
            .eq("id", session_id).limit(1).execute()
        ).data
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check session lookup failed session=%s: %s", session_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn phiên làm bài. Vui lòng thử lại.") from None
    if not rows or str(rows[0].get("user_id")) != str(user_id):
        raise HTTPException(404, "Không tìm thấy session")
    return rows[0]


def _check_load_question(bank_id: str, qid: str) -> dict:
    try:
        rows = (
            supabase_admin.table("quiz_questions").select(_CHECK_QUESTION_COLUMNS)
            .eq("bank_id", bank_id).eq("qid", qid).limit(1).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check question lookup failed bank=%s qid=%s: %s", bank_id, qid, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn câu hỏi. Vui lòng thử lại.") from None
    if not rows:
        raise HTTPException(
            422, {"code": "unknown_qid", "message": "Câu hỏi không thuộc bộ đề của phiên này."},
        )
    return rows[0]


def _check_text_match_mode(bank: dict, qid: str) -> str | None:
    meta = bank.get("meta")
    if not isinstance(meta, dict):
        return None
    policy = meta.get("text_match_by_qid")
    if not isinstance(policy, dict):
        return None
    mode = policy.get(qid)
    return mode if mode in ("exact", "typo_tolerant") else None


def _check_refuse(session_id: str, status_code: int, code: str, message: str) -> HTTPException:
    if status_code not in (404, 422):
        logger.warning("[quiz] check failed session=%s code=%s", session_id, code)
    return HTTPException(status_code, {"code": code, "message": message})


def _log_check_http_exc(session_id: str, exc: HTTPException) -> None:
    if exc.status_code in (404, 422):
        return
    detail = exc.detail
    if isinstance(detail, dict):
        code = str(detail.get("error_code") or detail.get("code") or f"http_{exc.status_code}")
    else:
        code = f"http_{exc.status_code}"
    logger.warning("[quiz] check failed session=%s code=%s", session_id, code)


def _check_stored_reply(client_id: str, bank: dict, row: dict) -> dict:
    """FR-004: replay the verdict of the STORED row, even if the key changed since."""
    from services.quiz_answer_grader import grade_quiz_answer

    qid = str(row["qid"])
    question = _check_load_question(str(bank["id"]), qid)
    answer = "" if row.get("answer_given") is None else str(row["answer_given"])
    graded = grade_quiz_answer(question, answer, _check_text_match_mode(bank, qid))
    is_correct = bool(row.get("is_correct"))
    return _check_response_payload(
        client_id=client_id,
        question=question,
        answer_given=answer,
        is_correct=is_correct,
        corrected=graded["corrected"] if is_correct else None,
        replayed=True,
    )


def check_answer(
    *,
    user_id: str,
    session_id: str,
    client_id: str,
    qid: str,
    answer_given: str,
    response_time_ms: int | float | None = None,
    attempt_no: int | float | None = None,
    review: bool = False,
) -> dict:
    """Grade and store one self-study quiz answer, then reveal that question's verdict and key.

    Mandatory order (SERVERCHECK-0108 FR-001..FR-004, FR-016):
      1. Ownership (404 for both missing and foreign sessions)
      2. Scope refusal (Course / Advanced Vocabulary -> 409, before ANY attempt read-back)
      3. Replay read-back by client_id (eligible self-study only, before ended check)
      4. Ended-session refusal (409)
      5. Question lookup in session's bank (422)
      6. Review mode (409 review_needs_attempt if unanswered; else respond without writing)
      7. Persist single attempt through legacy upsert or managed Grammar RPC
    """
    from services.quiz_answer_grader import grade_quiz_answer

    # 1. Ownership (404)
    session = _check_owned_session_404(session_id, user_id)
    bank_id = str(session["bank_id"])

    # 2. Scope refusal (FR-002 — before any quiz_attempts read-back)
    try:
        bank_rows = (
            supabase_admin.table("quiz_banks").select("*")
            .eq("id", bank_id).limit(1).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check bank lookup failed bank=%s: %s", bank_id, exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None
    if not bank_rows:
        raise HTTPException(404, "Không tìm thấy bank")
    bank = bank_rows[0]

    if bank.get("skill_area") == COURSE_AREA:
        raise _check_refuse(
            session_id,
            409,
            "check_not_for_course",
            "Câu hỏi bài giáo trình không chấm qua endpoint này.",
        )
    item_id = session.get("class_assignment_item_id")
    if item_id:
        try:
            items = (
                supabase_admin.table("class_assignment_items")
                .select("assignment_id").eq("id", item_id).limit(1).execute()
            ).data or []
            # Same answers as `_assert_quiz_progress_writable`: an unprovable scope
            # must not fall through to a reply that carries the key.
            if not items:
                raise HTTPException(404, "Không tìm thấy mục bài giao")
            assignments = (
                supabase_admin.table("class_assignments")
                .select("skill").eq("id", items[0]["assignment_id"]).limit(1).execute()
            ).data or []
            if not assignments:
                raise HTTPException(404, "Không tìm thấy bài giao")
            if assignments[0].get("skill") == COURSE_AREA:
                raise _check_refuse(
                    session_id,
                    409,
                    "check_not_for_course",
                    "Câu hỏi bài giáo trình không chấm qua endpoint này.",
                )
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] check assignment lookup failed item=%s: %s", item_id, exc, exc_info=True)
            raise HTTPException(500, "Lỗi kiểm tra phạm vi phiên làm bài. Vui lòng thử lại.") from None
    if (((bank.get("meta") or {}).get("runtime") or {}).get("kind") == "advanced_vocab"):
        logger.warning("[quiz] check failed session=%s code=%s", session_id, "advanced_vocab")
        raise HTTPException(409, "Bài này cần mở bằng trình học Advanced Vocabulary")

    is_managed = grammar_quiz_session.is_managed(bank)
    is_review = bool(review) or (is_managed and session.get("grammar_admission_kind") == "review")

    # 3. Replay read-back by client_id (FR-004 — runs before ended-session check)
    cid = str(client_id)
    if not is_review:
        try:
            existing_rows = (
                supabase_admin.table("quiz_attempts")
                .select("client_id, user_id, session_id, qid, answer_given, is_correct")
                .eq("client_id", cid).limit(1).execute()
            ).data or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] check replay lookup failed cid=%s: %s", cid, exc, exc_info=True)
            raise HTTPException(500, "Lỗi kiểm tra lượt trả lời đã lưu. Vui lòng thử lại.") from None
        if existing_rows:
            existing = existing_rows[0]
            if (str(existing.get("user_id")) != str(user_id)
                    or str(existing.get("session_id")) != str(session_id)):
                raise _check_refuse(
                    session_id,
                    409,
                    "client_id_conflict",
                    "client_id đã được dùng cho phiên làm bài khác.",
                )
            return _check_stored_reply(cid, bank, existing)

    # 4. Ended/reset refusal (FR-003; review mode does not hit the RPC so refuse
    # managed reset/ended rows here before qid lookup; non-review managed reset
    # rows still delegate precedence to the RPC).
    ended = bool(session.get("ended_at") or session.get("ended_by"))
    managed_reset = is_managed and session.get("grammar_reset_at") is not None
    if is_review and (ended or managed_reset):
        if managed_reset:
            raise _check_refuse(
                session_id,
                409,
                "grammar_reset_stale",
                "Tiến độ của lượt này đã được làm lại. Hãy mở lại bài trước khi tiếp tục.",
            )
        raise _check_refuse(
            session_id,
            409,
            "session_ended",
            "Phiên này đã kết thúc — không thể ghi thêm đáp án.",
        )
    if ended and not managed_reset:
        raise _check_refuse(
            session_id,
            409,
            "session_ended",
            "Phiên này đã kết thúc — không thể ghi thêm đáp án.",
        )

    # 5. Question lookup in the session's own bank (422 if foreign/missing)
    question = _check_load_question(bank_id, qid)
    mode = _check_text_match_mode(bank, qid)
    graded = grade_quiz_answer(question, answer_given, mode)

    # 6. Review mode (FR-016): reveal only if learner already answered this qid in this bank
    if is_review:
        try:
            prior = (
                supabase_admin.table("quiz_attempts").select("qid")
                .eq("user_id", user_id).eq("bank_id", bank_id).eq("qid", qid)
                .limit(1).execute()
            ).data or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] check review prior read failed bank=%s qid=%s: %s", bank_id, qid, exc, exc_info=True)
            raise HTTPException(500, "Lỗi kiểm tra lịch sử câu hỏi. Vui lòng thử lại.") from None
        if not prior:
            raise _check_refuse(
                session_id,
                409,
                "review_needs_attempt",
                "Câu này chưa có lượt làm chính nên chưa chấm trong ôn tập.",
            )
        return _check_response_payload(
            client_id=cid,
            question=question,
            answer_given=answer_given,
            is_correct=graded["is_correct"],
            corrected=graded["corrected"],
            replayed=False,
        )

    # 7. Persist single attempt row (metadata strictly from question row)
    clean_attempt = {
        "client_id": cid,
        "item_key": question.get("item_key"),
        "qid": str(question["qid"]),
        "skill": question.get("skill"),
        "type": question.get("type"),
        "subtype": question.get("subtype"),
        "is_correct": graded["is_correct"],
        "answer_given": answer_given,
        "response_time_ms": _coerce_int(response_time_ms),
        "attempt_no": _coerce_int(attempt_no),
    }

    inserted_rows: list[dict]
    if is_managed:
        try:
            _, inserted_rows = grammar_quiz_session.progress(
                supabase_admin,
                user_id=user_id,
                session=session,
                bank=bank,
                attempts=[clean_attempt],
                stats=[],
            )
        except HTTPException as exc:
            _log_check_http_exc(session_id, exc)
            raise
    else:
        db_row = {**clean_attempt, "user_id": user_id, "session_id": session_id, "bank_id": bank_id}
        try:
            resp = supabase_admin.table("quiz_attempts").upsert(
                [db_row], on_conflict="client_id", ignore_duplicates=True,
            ).execute()
        except Exception as exc:  # noqa: BLE001
            _log_backend_error(
                message=f"quiz check: attempt upsert failed: {exc}",
                user_id=user_id,
                url=f"/api/quiz/sessions/{session_id}/check",
                extra={"qid": qid},
            )
            logger.error("[quiz] check attempt write failed session=%s: %s", session_id, exc, exc_info=True)
            raise HTTPException(500, "Không ghi được câu trả lời. Vui lòng thử lại.") from None
        inserted_rows = getattr(resp, "data", None) or []

    if inserted_rows:
        _record_quiz_kp_evidence(user_id, bank_id, inserted_rows)
        return _check_response_payload(
            client_id=cid,
            question=question,
            answer_given=answer_given,
            is_correct=graded["is_correct"],
            corrected=graded["corrected"],
            replayed=False,
        )

    # Concurrent duplicate client_id race: read back under THIS user+session only.
    try:
        reread = (
            supabase_admin.table("quiz_attempts")
            .select("client_id, user_id, session_id, qid, answer_given, is_correct")
            .eq("client_id", cid).eq("user_id", user_id).eq("session_id", session_id)
            .limit(1).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check concurrent replay lookup failed cid=%s: %s", cid, exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra lượt trả lời đã lưu. Vui lòng thử lại.") from None
    if not reread:
        raise _check_refuse(
            session_id,
            409,
            "client_id_conflict",
            "client_id đã được dùng cho phiên làm bài khác.",
        )
    return _check_stored_reply(cid, bank, reread[0])
