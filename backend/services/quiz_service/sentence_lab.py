"""Course 5 sentence lab, course verdict, and timed course reaper split out of ``services/quiz_service`` (0076 T010)."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager, nullcontext, suppress
from datetime import datetime, timedelta, timezone
import hashlib

from fastapi import HTTPException

from database import supabase_admin
from services import course_writing_grader
from services import sentence_lab_grader
from services.course_result_release import RELEASE_ASSIGNMENT_KEY
from services.class_archive_service import cohort_archived_error
from services.class_assignment_service import (
    _at,
    assignment_timer_state,
    mark_item_submitted,
)
from services.supabase_paging import fetch_all

from ._common import (
    WRITING_IN_FLIGHT,
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
    _COURSE_SECTION_LABELS,
    _COURSE_WEIGHT_EQUAL_SHARE,
    _assignment_item_for,
    _assignment_item_for_review,
    _course_completion_evidence,
    _course_completion_payload,
    _course_rows_for_attempt,
    _course_section_weights,
    _ensure_course_result_receipt,
    _is_course_quiz_question,
    _lab_public_items,
    _lab_revision_done,
    _lab_segments,
    _normalize_course_weights,
    _now,
    _recorded_next_action,
    _report_pages,
    _writing_row_is_broken,
    course_completion_mode,
    course_mastery_next_action,
    course_required_sections,
    course_section_attempt_no,
    logger,
    mastery_config,
    mastery_next_action,
    refresh_course_completion,
)
from .read_play import (
    COURSE_AREA,
    _bank_meta_for_review_or_404,
    _bank_meta_or_404,
    _full_retry_boundary,
)
from .sessions import (
    _chunks,
    _course_answered_qids,
    _course_bank_shape,
    _lab_assignment_open,
    grade_attempt,
)


# ── Kho viết câu Course 5 (sentence lab) ─────────────────────────────────────
#
# Cùng bảng, cùng một lượt nộp mỗi full attempt như phần tự luận Course 1. Hai
# chỗ khác:
#   · bộ chấm là `sentence_lab_grader` (GPT, khóa chấm riêng, chế độ coach);
#   · sau lượt chấm, học viên được TỰ VIẾT LẠI tối đa 6 câu một lần (chế độ
#     review). Bản viết lại ghi vào `items[i].revision`, KHÔNG ghi đè câu đầu,
#     và KHÔNG đổi điểm của lượt nộp (README gói nội dung: lượt đầu là bằng
#     chứng chẩn đoán). Khi lượt sửa đã chốt, mọi item mang khóa `revision`
#     (None cho câu không viết lại) và đáp án tham khảo mới được hiện.


def _lab_revise_prepare(*, user_id: str, bank_id: str, answers: dict,
                        assignment_item_id: str | None,
                        expected_attempt_no: int | None = None) -> tuple[dict, list, list]:
    """Phần đọc + kiểm của lượt viết lại (đồng bộ; chạy trong thread)."""
    bank = _bank_meta_for_review_or_404(bank_id, user_id, assignment_item_id)
    if not sentence_lab_grader.is_sentence_lab_bank(bank):
        raise HTTPException(404, "Bài này không có lượt viết lại.")
    item = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
    if not item:
        raise HTTPException(404, "Không tìm thấy bài đã nộp")
    attempt_no = course_section_attempt_no(item)
    if ((expected_attempt_no is not None and expected_attempt_no != attempt_no)
            or (expected_attempt_no is None and attempt_no > 1)):
        raise HTTPException(409, "Bài đã chuyển sang lượt làm mới. Hãy tải lại trang.")
    try:
        rows = _course_rows_for_attempt((supabase_admin.table("course_writing_submissions")
                .select("id, items, graded_at, attempt_no")
                .eq("class_assignment_item_id", item["id"])
                .execute().data) or [], attempt_no)
        qs = (supabase_admin.table("quiz_questions")
              .select("qid, segments").eq("bank_id", bank_id).eq("type", "writing")
              .execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] sentence-lab revise read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc bài đã nộp. Vui lòng thử lại.") from None
    sub = rows[0] if rows else None
    if not sub or _writing_row_is_broken(sub):
        raise HTTPException(409, "Cần nộp và có kết quả chấm trước khi viết lại.")
    if _lab_revision_done(sub):
        raise HTTPException(409, "Lượt viết lại đã chốt rồi.")

    items = list(sub.get("items") or [])
    by_qid = {i.get("qid"): i for i in items}
    chosen = {str(k): str(v or "").strip() for k, v in (answers or {}).items()
              if str(v or "").strip()}
    unknown = [q for q in chosen if q not in by_qid]
    if unknown:
        raise HTTPException(422, {"message": "Có câu không thuộc bài này.",
                                  "unknown": unknown})
    if len(chosen) > sentence_lab_grader.MAX_REVISION_ITEMS:
        raise HTTPException(422, {"message": "Chỉ viết lại tối đa 6 câu."})
    too_long = [q for q, v in chosen.items()
                if len(v) > sentence_lab_grader.MAX_ANSWER_CHARS]
    if too_long:
        raise HTTPException(422, {"message": "Có câu dài quá 600 ký tự.",
                                  "too_long": too_long})
    # Viết lại tốn lượt gọi model → cùng cổng CHẶT của lượt nộp. Chốt rỗng
    # (chỉ mở đáp án) không gọi gì nên vẫn được sau hạn.
    if chosen and not _lab_assignment_open(bank_id, user_id, item):
        raise HTTPException(404, "Bài giao đã đóng — không viết lại được nữa. "
                                 "Bấm Chốt để xem đáp án.")

    segs = {q["qid"]: _lab_segments(q) for q in qs}
    entries = [{
        "qid": qid,
        "prompt": by_qid[qid].get("prompt") or "",
        "explain": by_qid[qid].get("explain") or "",
        "item": segs.get(qid, {}).get("item") or {},
        "key": segs.get(qid, {}).get("key") or {},
        "response": text,
        "attempt": 2,
        "previous_response": by_qid[qid].get("answer") or "",
    } for qid, text in chosen.items()]
    # Đề đã nhập lại khác bản chụp lúc nộp → không chấm câu viết lại theo đề
    # MỚI cho một câu trả lời của đề CŨ (Codex #2371). Chốt rỗng vẫn được.
    # Khóa chấm đổi mà đề công khai giữ nguyên cũng là "đề đã đổi": lượt nộp đã
    # chấm theo khóa CŨ, chấm lượt viết lại theo khóa MỚI sẽ cho hai điểm theo
    # hai đáp án khác nhau. Bản chụp thiếu dấu vân tay thì không chứng minh được
    # khóa còn nguyên → cũng từ chối (chốt rỗng vẫn được).
    changed = [e["qid"] for e in entries
               if not e["key"]
               or (by_qid[e["qid"]].get("item") is not None
                   and by_qid[e["qid"]]["item"] != e["item"])
               or by_qid[e["qid"]].get("key_sha")
               != sentence_lab_grader.key_fingerprint(e["key"])]
    if changed:
        raise HTTPException(409, {
            "message": "Đề của bài này đã thay đổi — không chấm lại được. "
                       "Bấm Chốt để xem đáp án.",
            "changed": changed,
        })
    return {**sub, "item_id": item["id"]}, items, entries


def _lab_revise_save(sub: dict, new_items: list) -> None:
    try:
        q = (supabase_admin.table("course_writing_submissions")
             .update({"items": new_items}).eq("id", sub["id"]))
        q = (q.eq("graded_at", sub["graded_at"]) if sub.get("graded_at")
             else q.is_("graded_at", "null"))
        # So-và-đổi: chỉ ghi khi item đầu CHƯA có khóa `revision`. Hai tab cùng
        # gửi thì tab sau nhận 409 thay vì đè bản viết lại của tab trước.
        res = q.is_("items->0->revision", "null").execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] sentence-lab revise save failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi lưu bài viết lại. Vui lòng thử lại.") from None
    if not (res.data or []):
        raise HTTPException(409, "Lượt viết lại đã được gửi ở nơi khác. "
                                 "Tải lại trang để xem kết quả.")


async def revise_course_writing(*, user_id: str, bank_id: str, answers: dict,
                                assignment_item_id: str | None = None,
                                expected_attempt_no: int | None = None) -> dict:
    """Lượt TỰ VIẾT LẠI của kho viết câu Course 5 — một lần cho mỗi lượt nộp.

    `answers` rỗng là hợp lệ: học viên chốt mà không viết lại câu nào (vd. mọi
    câu đã đạt) và mở đáp án tham khảo. Không đổi điểm, không đổi sổ lớp.
    """
    sub, items, entries = await asyncio.to_thread(
        _lab_revise_prepare, user_id=user_id, bank_id=bank_id, answers=answers,
        assignment_item_id=assignment_item_id,
        expected_attempt_no=expected_attempt_no)
    with _writing_flight(sub["item_id"], sub.get("attempt_no") or 1):
        return await _grade_and_save_revision(
            user_id=user_id, sub=sub, items=items, entries=entries)


async def _grade_and_save_revision(*, user_id: str, sub: dict, items: list,
                                   entries: list) -> dict:
    graded, model_name = ([], None)
    if entries:
        sentence_lab_grader.ensure_enabled()
        async with sentence_lab_grader.single_flight(user_id):
            budget = await asyncio.to_thread(
                sentence_lab_grader.enforce_daily_call_cap, user_id,
                sentence_lab_grader.planned_calls(len(entries)))
            graded, model_name = await sentence_lab_grader.grade(
                entries, mode="review", usage_user_id=user_id, call_budget=budget)
        if any(g.get("ok") is None for g in graded):
            raise HTTPException(503, {
                "error_code": "grader_incomplete",
                "message": "Máy chưa chấm được hết các câu viết lại. Bạn bấm Gửi lại sau ít phút.",
                "grader_down": True,
            })
    now = _now()
    review = {g["qid"]: {
        "answer": g["answer"], "status": g.get("status"), "score": g.get("score"),
        "ok": g.get("ok"), "corrected": g.get("corrected"),
        "feedback": g.get("feedback"), "model": model_name, "graded_at": now,
    } for g in graded}
    new_items = [{**i, "revision": review.get(i.get("qid"))} for i in items]
    await asyncio.to_thread(_lab_revise_save, sub, new_items)
    return {
        # Bản lưu giữ `key_sha`; phản hồi cho học viên thì không (CR #2375).
        "items": _lab_public_items(new_items, reveal=True),
        "total": sub.get("total"),
        "clean": sum(1 for i in new_items if i.get("ok") is True),
        "graded_at": sub.get("graded_at"),
        "revision_done": True,
    }


def save_course_writing_draft(*, user_id: str, bank_id: str,
                              answers: dict,
                              assignment_item_id: str | None = None,
                              expected_attempt_no: int | None = None) -> dict:
    """Ghi bản nháp phần tự luận. Ghi đè bản cũ của CÙNG mục bài giao.

    Không phải một lần nộp: không chấm gì, không chốt gì, và gọi bao nhiêu lần
    cũng vô hại. Đây thuần là chỗ để bản nháp sống qua đổi máy và xoá bộ nhớ
    trình duyệt.

    ĐÃ NỘP thì từ chối: một lượt chấm duy nhất nghĩa là sau khi chấm, không còn
    gì để nháp — và ghi tiếp chỉ tạo ra một bản nháp mãi mãi không ai đọc, nằm
    cạnh bài đã chấm như thể còn sửa được.
    """
    _bank_meta_or_404(bank_id, user_id)
    item = (_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ) if assignment_item_id else _assignment_item_for(bank_id, user_id))
    if not item:
        # Không có bài giao còn hiệu lực = không có chỗ để gắn bản nháp. Nói ra
        # thay vì ghi vào hư không.
        raise HTTPException(403, "Bài này không còn nhận bài nữa.")
    attempt_no = course_section_attempt_no(item)
    if ((expected_attempt_no is not None and expected_attempt_no != attempt_no)
            or (expected_attempt_no is None and attempt_no > 1)):
        raise HTTPException(409, "Bài đã chuyển sang lượt làm mới. Hãy tải lại trang.")
    try:
        all_done = (supabase_admin.table("course_writing_submissions")
                    .select("id, items, attempt_no")
                    .eq("class_assignment_item_id", item["id"])
                    .execute().data) or []
        done = _course_rows_for_attempt(all_done, attempt_no)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check writing draft submission failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm lượt nộp. Vui lòng thử lại.") from None
    # Dòng hỏng hoàn toàn KHÔNG chặn lưu nháp: em ấy còn phải nộp lại, và chặn
    # ở đây là bắt gõ lại mọi thứ trong một tab duy nhất (codex #971).
    if done and not _writing_row_is_broken(done[0]):
        raise HTTPException(409, "Phần tự luận đã nộp rồi — không sửa được nữa.")

    # Chỉ giữ câu có nội dung, và cắt theo đúng trần của lượt nộp: một bản nháp
    # dài hơn thứ nộp được là một lời hứa suông.
    #
    # Tên biến KHÔNG dùng `clean`: đó là tên một CỘT của bảng bài-đã-chấm (số
    # câu không lỗi), và một cái tên mượn từ nơi khác là chỗ để hai khái niệm
    # trộn vào nhau lúc đọc lại.
    kept = {str(k): str(v)[:course_writing_grader.MAX_ANSWER_CHARS]
            for k, v in (answers or {}).items() if str(v or "").strip()}

    # Lượt ghi SAU CÙNG thắng. Không còn số thứ tự: bản trên máy chủ là DỰ
    # PHÒNG, còn nguồn thật nằm ở máy đang gõ — nên "bản cũ tới muộn" chỉ làm
    # bản dự phòng lùi lại một nhịp, không làm mất bài của ai.
    row = {
        "class_assignment_item_id": item["id"],
        "user_id": user_id,
        "bank_id": bank_id,
        "attempt_no": attempt_no,
        "answers": kept,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        supabase_admin.table("course_writing_drafts").upsert(
            row, on_conflict="class_assignment_item_id,attempt_no").execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] save writing draft failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi lưu nháp. Vui lòng thử lại.") from None
    return {"saved": len(kept), "item_id": item["id"]}


@contextmanager
def _writing_flight(item_id: str, attempt_no: int):
    """Một mục bài, một lượt làm: chỉ một lượt chấm đang chạy trong tiến trình này.

    Nhiều tiến trình thì UNIQUE của migration 230 vẫn là chốt cuối.
    """
    key = (str(item_id), int(attempt_no))
    if key in WRITING_IN_FLIGHT:
        raise HTTPException(409, {"message": "Bài đang được chấm.", "in_flight": True})
    WRITING_IN_FLIGHT.add(key)
    try:
        yield
    finally:
        WRITING_IN_FLIGHT.discard(key)


def _refresh_completion_with_retry(
    *, user_id: str, bank_id: str, item_id: str, assignment_id: str | None,
) -> dict:
    """Retry ``refresh_course_completion`` once on DB/5xx failure; never retry 4xx."""
    try:
        return refresh_course_completion(
            user_id=user_id, bank_id=bank_id, item_id=item_id, assignment_id=assignment_id,
        )
    except HTTPException as exc:
        if 400 <= exc.status_code < 500:
            raise
        logger.warning("[quiz] writing completion refresh failed once item=%s (%s); retrying",
                       item_id, exc.status_code)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] writing completion refresh failed once item=%s (%s); retrying",
                       item_id, exc)
    return refresh_course_completion(
        user_id=user_id, bank_id=bank_id, item_id=item_id, assignment_id=assignment_id,
    )


def _best_effort_refresh_before_409(
    *, user_id: str, bank_id: str, item_id: str, assignment_id: str | None,
) -> None:
    """Repair the course ledger before returning 409 for an already-graded submission."""
    try:
        _refresh_completion_with_retry(
            user_id=user_id, bank_id=bank_id, item_id=item_id, assignment_id=assignment_id,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] writing completion refresh before 409 failed item=%s: %s",
                       item_id, exc)


def _writing_submit_prepare(
    *, user_id: str, bank_id: str, answers: dict,
    assignment_item_id: str | None = None,
    expected_attempt_no: int | None = None,
) -> tuple[bool, list, dict, int, list]:
    """Phần đọc đề + kiểm đầu vào + tìm bài giao của lượt nộp tự luận (đồng bộ; chạy trong thread)."""
    bank = _bank_meta_or_404(bank_id, user_id)
    lab = sentence_lab_grader.is_sentence_lab_bank(bank)
    try:
        qs = (supabase_admin.table("quiz_questions")
              .select("qid, prompt, explain, order" + (", segments" if lab else ""))
              .eq("bank_id", bank_id).eq("type", "writing")
              .order("order").execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read writing questions failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc đề tự luận. Vui lòng thử lại.") from None
    if not qs:
        raise HTTPException(404, "Bài tập này không có phần tự luận")

    answers = answers or {}
    missing = [q["qid"] for q in qs if not str(answers.get(q["qid"]) or "").strip()]
    # Kho viết câu (SENTLAB-0101 FR-003/FR-007): câu trống là `no_attempt`
    # (0 điểm, không gọi model), nên bài nộp dở vẫn được nhận. Course 1 giữ luật
    # "đủ câu mới nhận".
    if missing and not lab:
        raise HTTPException(422, {
            "message": f"Còn {len(missing)} câu chưa viết.",
            "missing": missing,
        })

    # TỪ CHỐI câu quá dài thay vì cắt rồi chấm phần đầu. Bộ chấm chỉ gửi đi
    # `_MAX_ANSWER_CHARS` ký tự, nhưng bản lưu và bản so sai→sửa lại dùng câu
    # ĐẦY ĐỦ — nên phần đuôi model chưa từng đọc sẽ hiện ra như bị xoá
    # (codex #935). Đây là bài viết LẠI MỘT CÂU, nên trần ấy rộng gấp nhiều lần
    # nhu cầu thật; vượt nó là dán nhầm, và nói ra tốt hơn im lặng chấm một nửa.
    _LIMIT = course_writing_grader.MAX_ANSWER_CHARS
    too_long = [q["qid"] for q in qs
                if len(str(answers.get(q["qid"]) or "").strip()) > _LIMIT]
    if too_long:
        raise HTTPException(422, {
            "message": f"Có {len(too_long)} câu dài quá {_LIMIT} ký tự. "
                       "Bài này viết lại MỘT câu — rút ngắn giúp nhé.",
            "too_long": too_long,
        })

    # PHẢI có mục bài giao. Bank giáo trình chỉ mở được qua bài giao, nên đây
    # luôn có ở luồng thật; đòi tường minh vì "một lượt" nay tính theo MỤC, và
    # một mục NULL sẽ lọt qua UNIQUE của Postgres (NULL không va nhau).
    item = (_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
    ) if assignment_item_id else _assignment_item_for(bank_id, user_id))
    if not item:
        raise HTTPException(404, "Không tìm thấy bài giao còn hiệu lực")
    attempt_no = course_section_attempt_no(item)
    if ((expected_attempt_no is not None and expected_attempt_no != attempt_no)
            or (expected_attempt_no is None and attempt_no > 1)):
        raise HTTPException(409, "Bài đã chuyển sang lượt làm mới. Hãy tải lại trang.")

    # `explain` (đáp án mẫu) vào BẢN CHỤP luôn. Đọc nó từ đề hiện hành lúc hiện
    # kết quả thì đề soạn lại sẽ ghép bài cũ với đáp án mẫu của một đề khác, còn
    # đổi mã câu thì đáp án mẫu biến mất (codex #935).
    items = [{"qid": q["qid"], "prompt": q.get("prompt") or "",
              "explain": q.get("explain") or "",
              "answer": str(answers.get(q["qid"]) or "").strip()} for q in qs]
    return lab, qs, item, attempt_no, items


def _writing_submit_check_existing(
    item_id: str, attempt_no: int, *,
    user_id: str, bank_id: str, assignment_id: str | None = None,
) -> tuple[str | None, str | None]:
    """Kiểm sớm bài đã nộp chưa trước khi tốn lượt gọi AI (đồng bộ; chạy trong thread)."""
    try:
        all_submissions = (supabase_admin.table("course_writing_submissions")
                           .select("id, items, graded_at, attempt_no")
                           .eq("class_assignment_item_id", item_id)
                           .execute().data) or []
        already = _course_rows_for_attempt(all_submissions, attempt_no)
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] check writing submission failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm lượt nộp. Vui lòng thử lại.") from None
    # Dòng cũ còn BẤT KỲ câu chưa chấm được thì KHÔNG phải một lượt hoàn tất.
    # Cho chấm lại TẠI CHỖ, dùng lại đúng dòng ấy.
    retry_of = retry_stamp = None
    if already:
        if _writing_row_is_broken(already[0]):
            retry_of = already[0]["id"]
            # Mốc dùng để SO-VÀ-ĐỔI. Hai tab cùng bấm Nộp lại thì cả hai đều
            # qua được phép kiểm ở trên; không có mốc này thì cả hai cùng ghi và
            # bản chấm nào xong SAU sẽ đè lên bản trước, kèm một điểm khác trong
            # sổ lớp (codex #971).
            retry_stamp = already[0].get("graded_at")
        else:
            _best_effort_refresh_before_409(
                user_id=user_id, bank_id=bank_id, item_id=item_id,
                assignment_id=assignment_id,
            )
            raise HTTPException(409, "Phần tự luận chỉ nộp được một lần.")
    return retry_of, retry_stamp


async def _finish_in_thread(fn, **kwargs):
    """Chạy lệnh ghi trong luồng phụ; yêu cầu bị huỷ thì vẫn đợi ghi xong mới trả.

    Luồng không ngắt được. Thả chốt "đang chấm" khi bài còn đang ghi thì lượt bấm lại
    thấy chưa có bài và gọi AI lần nữa.
    """
    work = asyncio.ensure_future(asyncio.to_thread(fn, **kwargs))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        while not work.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait({work})
        if not work.cancelled():
            work.exception()  # đã đọc: không cảnh báo "exception never retrieved"
        raise


def _writing_submit_save(
    *, user_id: str, bank_id: str, item_id: str, assignment_id: str | None,
    attempt_no: int, retry_of: str | None, retry_stamp: str | None,
    lab: bool, graded: list, model_name: str | None, duration_sec: int,
) -> dict:
    """Ghi bài và làm mới tiến độ khoá trong CÙNG một lượt `to_thread` (không đọc lại)."""
    row = {
        "bank_id": bank_id, "user_id": user_id,
        "class_assignment_item_id": item_id,
        "attempt_no": attempt_no,
        "items": graded,
        "total": len(graded),
        "clean": sum(1 for g in graded if g.get("ok") is True),
        "model": model_name,
        "duration_sec": max(0, min(int(duration_sec or 0), 12 * 60 * 60)),
    }
    try:
        if retry_of:
            # Chấm lại một lượt máy chủ đã làm hỏng — dùng lại đúng dòng cũ, nên
            # ràng buộc "một lượt mỗi mục/attempt" (mig 230) không bị đụng tới.
            #
            # SO-VÀ-ĐỔI trên `graded_at`: chỉ ghi khi dòng vẫn đúng như lúc đọc.
            # Người ĐẦU thắng; người sau nhận 409 thay vì lặng lẽ đè lên.
            q = (supabase_admin.table("course_writing_submissions")
                 .update({**row, "graded_at": _now()})
                 .eq("id", retry_of))
            res = (q.eq("graded_at", retry_stamp) if retry_stamp
                   else q.is_("graded_at", "null")).execute()
            if not (res.data or []):
                raise HTTPException(409, "Bài đang được chấm lại ở nơi khác. "
                                         "Tải lại trang để xem kết quả.")
        else:
            res = supabase_admin.table("course_writing_submissions").insert(row).execute()
    except HTTPException:
        # Giữ nguyên lỗi nghiệp vụ của compare-and-swap. Nếu hai tab cùng chấm
        # lại một dòng hỏng, tab thua phải nhận 409 để tải lại kết quả của tab
        # thắng — không được bị khối bắt lỗi DB bên dưới đổi thành 500.
        raise
    except Exception as exc:  # noqa: BLE001
        # 23505 = va UNIQUE: hai tab cùng bấm Nộp. Đó là "đã nộp rồi", không
        # phải lỗi máy chủ — và bản chấm vừa tốn tiền gọi model thì bỏ, vì bản
        # ĐẦU TIÊN mới là bản thật.
        if "23505" in str(exc) or "duplicate key" in str(exc).lower():
            _best_effort_refresh_before_409(
                user_id=user_id, bank_id=bank_id, item_id=item_id,
                assignment_id=assignment_id,
            )
            raise HTTPException(409, "Phần tự luận chỉ nộp được một lần.")
        logger.error("[quiz] save course writing failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi lưu bài tự luận. Vui lòng thử lại.") from None

    saved = (res.data or [{}])[0]

    result = {
        # Kho viết câu: đáp án tham khảo chưa đi kèm — còn lượt tự viết lại.
        "items":     _lab_public_items(graded, reveal=False) if lab else graded,
        "total":     row["total"],
        "clean":     row["clean"],
        "graded_at": saved.get("graded_at"),
        "duration_sec": row["duration_sec"],
    }
    for _try in range(2):
        try:
            result["course"] = refresh_course_completion(
                user_id=user_id, bank_id=bank_id, item_id=item_id,
                assignment_id=assignment_id,
            )
            break
        except HTTPException as exc:
            if 400 <= exc.status_code < 500 or _try == 1:
                logger.warning("[quiz] writing completion refresh failed item=%s: %s",
                               item_id, exc)
                result["completion_pending"] = True
                break
            logger.warning("[quiz] writing completion refresh failed once item=%s (%s); retrying",
                           item_id, exc.status_code)
        except Exception as exc:  # noqa: BLE001
            if _try == 1:
                logger.warning("[quiz] writing completion refresh failed item=%s: %s",
                               item_id, exc)
                result["completion_pending"] = True
                break
            logger.warning("[quiz] writing completion refresh failed once item=%s (%s); retrying",
                           item_id, exc)
    return result


async def submit_course_writing(*, user_id: str, bank_id: str,
                                answers: dict, duration_sec: int = 0,
                                assignment_item_id: str | None = None,
                                expected_attempt_no: int | None = None) -> dict:
    """Nộp CẢ CỤM tự luận, chấm một lượt, ghi một lần trong full attempt.

    MỘT LƯỢT DUY NHẤT TRONG MỖI FULL ATTEMPT. Ràng buộc thật nằm ở
    `UNIQUE (class_assignment_item_id, attempt_no)` của migration 230 — kiểm ở
    đây chỉ để trả về một câu đọc được thay vì lỗi 500 của cơ sở dữ liệu; hai
    lượt bấm song song thì lượt thua va khoá và cũng được kể lại đúng như vậy.

    ĐỦ CÂU MỚI NHẬN. Thiếu một câu là 422 kèm danh sách còn thiếu — trang giữ
    bản nháp và chờ, chứ không tiêu mất lượt chấm duy nhất cho một bài dở dang.
    """
    lab, qs, item, attempt_no, items = await asyncio.to_thread(
        _writing_submit_prepare,
        user_id=user_id,
        bank_id=bank_id,
        answers=answers,
        assignment_item_id=assignment_item_id,
        expected_attempt_no=expected_attempt_no,
    )
    item_id = item["id"]
    assignment_id = item.get("assignment_id")

    with _writing_flight(item_id, attempt_no):
        async with (sentence_lab_grader.single_flight(user_id) if lab else nullcontext()):
            retry_of, retry_stamp = await asyncio.to_thread(
                _writing_submit_check_existing, item_id, attempt_no,
                user_id=user_id, bank_id=bank_id, assignment_id=assignment_id,
            )

            if lab:
                # Kho viết câu Course 5: chấm theo khóa chấm riêng, chế độ coach (gợi ý
                # tự sửa, chưa lộ câu sửa). 12 câu → 2 lượt gọi model.
                sentence_lab_grader.ensure_enabled()
                budget = await asyncio.to_thread(
                    sentence_lab_grader.enforce_daily_call_cap, user_id,
                    sentence_lab_grader.planned_calls(
                        sum(1 for it in items if it["answer"])))
                graded, model_name = await sentence_lab_grader.grade([{
                    "qid": it["qid"], "prompt": it["prompt"], "explain": it["explain"],
                    "item": _lab_segments(q).get("item") or {},
                    "key": _lab_segments(q).get("key") or {},
                    "response": it["answer"], "attempt": 1,
                } for it, q in zip(items, qs)], mode="coach", usage_user_id=user_id,
                    call_budget=budget)
            else:
                graded, model_name = await course_writing_grader.grade(
                    items, usage_user_id=user_id,
                )

            # ── CHƯA CHẤM ĐỦ THÌ KHÔNG TIÊU LƯỢT NỘP ────────────────────────────────
            #
            # Lượt nộp tự luận chỉ có MỘT. Bản trước ghi dòng dù mọi câu `ok=None`, nên
            # một lượt gọi model hỏng ăn mất lượt duy nhất của học viên và không đường
            # nào chấm lại. Ngày 06/08 model `gemini-2.5-flash-lite` bị ngừng cấp và TÁM
            # em mất lượt — phải chạy một kịch bản riêng mới trả lại được.
            #
            # Nay: không ghi gì, nói thẳng, và giữ nguyên bản nháp trên máy chủ để em ấy
            # bấm Nộp lại mà không phải gõ lại chữ nào.
            #
            # Một bản chấm là giao dịch trọn cụm: còn một câu `ok=None` thì chưa có mẫu
            # số đáng tin. Bộ chấm đã tự chia nhỏ/chấm lại mẻ lỗi; nếu vẫn còn lỗi ở đây
            # thì KHÔNG ghi và giữ nguyên nháp để em bấm lại.
            if graded and any(g.get("ok") is None for g in graded):
                logger.error("[quiz] tự luận: bộ chấm chưa đủ câu, KHÔNG ghi lượt nộp "
                             "item=%s model=%s unresolved=%s", item_id, model_name,
                             sum(g.get("ok") is None for g in graded))
                raise HTTPException(503, {
                    "error_code": "grader_incomplete",
                    "message": "Máy chưa chấm được hết các câu nên bài chưa được nộp. Bạn bấm Nộp lại sau ít phút.",
                    "grader_down": True,
                })

            return await _finish_in_thread(
                _writing_submit_save,
                user_id=user_id,
                bank_id=bank_id,
                item_id=item_id,
                assignment_id=assignment_id,
                attempt_no=attempt_no,
                retry_of=retry_of,
                retry_stamp=retry_stamp,
                lab=lab,
                graded=graded,
                model_name=model_name,
                duration_sec=duration_sec,
            )


def course_section_weight_snapshot(
    *, questions: list[dict], meta: dict | None = None,
    pronunciation_sets: list[dict] | None = None,
) -> dict:
    """Chụp hình dạng bank và trọng số hybrid tại lúc GIAO bài.

    Một nửa trọng số chia đều theo kỹ năng, một nửa theo số đơn vị được giao.
    Nhờ vậy 90 câu trắc nghiệm có thêm bằng chứng thì nặng hơn 10 câu viết,
    nhưng không thể nuốt gần hết điểm tổng như phép chia thuần 90/142.

    Kết quả được lưu vào ``class_assignments.content_config``. Việc chụp lúc
    giao là một phần của hợp đồng chấm: re-import bank sau đó không được đổi
    luật dưới chân học viên, và revision 20 câu vẫn dùng số câu của đề gốc.
    """
    meta = meta if isinstance(meta, dict) else {}
    pronunciation_sets = pronunciation_sets or []
    counts: dict[str, int] = {}

    quiz_n = sum(1 for row in questions if _is_course_quiz_question(row))
    writing_n = sum(1 for row in questions if row.get("type") == "writing")
    if quiz_n:
        counts["quiz"] = quiz_n
    if writing_n:
        counts["writing"] = writing_n

    reading = meta.get("short_reading")
    reading_answers = (reading.get("answers")
                       if isinstance(reading, dict) else None)
    if isinstance(reading_answers, list) and reading_answers:
        counts["reading"] = len(reading_answers)

    listening = meta.get("short_listening")
    solution = listening.get("solution") if isinstance(listening, dict) else None
    listening_answers = (solution.get("answers")
                         if isinstance(solution, dict) else None)
    if isinstance(listening_answers, list) and listening_answers:
        counts["listening"] = len(listening_answers)

    if pronunciation_sets:
        sentences = pronunciation_sets[0].get("sentences")
        if not isinstance(sentences, list) or not sentences:
            raise ValueError("Bộ phát âm đang bật nhưng chưa có câu mẫu.")
        counts["pronunciation"] = len(sentences)

    required = list(counts)
    if not required:
        raise ValueError("Bộ bài tập chưa có nội dung có thể chấm.")
    total_units = sum(counts.values())
    section_share = 1 / len(required)
    raw = {
        name: (_COURSE_WEIGHT_EQUAL_SHARE * section_share
               + (1 - _COURSE_WEIGHT_EQUAL_SHARE)
               * counts[name] / total_units)
        for name in required
    }
    return {
        "weight_policy": COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "section_counts": counts,
        "section_weights": _normalize_course_weights(raw, required),
    }


def begin_course_full_retry(
    *, user_id: str, bank_id: str, assignment_item_id: str | None = None,
) -> dict:
    """Mở lượt full mới mà không xoá bất kỳ submission hay ledger cũ nào."""
    for _cas in range(3):
        item = _assignment_item_for(
            bank_id, user_id, assignment_item_id=assignment_item_id,
        )
        if not item:
            raise HTTPException(404, "Không tìm thấy bài giao còn hiệu lực")
        if item.get("class_archived"):
            # A full retry is a new start, also in the timed "finish" lane.
            raise cohort_archived_error(learner=True)
        # FR-092: check result release gate BEFORE passed_at / next_action so
        # passing and failing learners receive the exact same 409 error.
        from services import course_result_release as _release_mod
        if _release_mod.result_gate(item["id"], user_id=user_id, item=item, db=supabase_admin).sealed_score:
            raise HTTPException(
                409,
                {
                    "code": "result_not_released",
                    "message": "Kết quả bài kiểm tra đang chờ giáo viên công bố.",
                },
            )
        if item.get("passed_at"):
            raise HTTPException(409, "Bài này đã đạt, không cần mở lượt làm lại.")
        timer = assignment_timer_state(item, {
            "content_config": item.get("content_config") or {},
            "due_at": item.get("due_at"),
        })
        if timer.get("is_timed") and timer.get("is_expired"):
            raise HTTPException(409, "Đã hết thời gian làm bài, không thể mở lượt làm lại.")

        mastery = dict(item.get("mastery") or {})
        cfg = mastery_config(item)
        attempts = list(mastery.get("attempts") or [])
        if not attempts or _recorded_next_action(attempts[-1], int(
                cfg["pass_pct"])) != "retry_full":
            raise HTTPException(409, "Kết quả hiện tại chưa yêu cầu làm lại toàn bài.")

        current_no = course_section_attempt_no(item)
        if mastery.get("section_attempt_pending") is True:
            return {"ok": True, "item_id": item["id"],
                    "attempt_no": current_no, "already_started": True}

        next_no = current_no + 1
        now = _now()
        next_mastery = {
            **mastery,
            "active_section_attempt_no": next_no,
            "section_attempt_pending": True,
            "section_attempt_started_at": now,
        }
        try:
            query = (supabase_admin.table("class_assignment_items")
                     .update({"mastery": next_mastery, "updated_at": now})
                     .eq("id", item["id"]))
            if item.get("updated_at") is not None:
                query = query.eq("updated_at", item["updated_at"])
            changed = query.execute().data or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] begin course full retry failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không mở được lượt làm lại. Vui lòng thử lại.") from None
        if changed:
            return {"ok": True, "item_id": item["id"],
                    "attempt_no": next_no, "already_started": False}
    raise HTTPException(409, "Lượt làm lại đang được mở ở nơi khác; hãy thử lại.")


def _course_terminal_pass_payload(item: dict, cfg: dict) -> dict:
    """Return the canonical pass without letting a stale timeout add history."""
    attempts = [row for row in ((item.get("mastery") or {}).get("attempts") or [])
                if isinstance(row, dict)]
    attempt = next((row for row in reversed(attempts)
                    if _recorded_next_action(row, cfg["pass_pct"]) == "passed"), None)
    if attempt is None:
        attempt = attempts[-1] if attempts else {
            "phase": "run", "sessions": [], "completed": True,
            "pct": item.get("score"), "at": item.get("passed_at"),
            "next_action": "passed", "duration_sec": 0,
        }
    sections = {
        name: value for name, value in (attempt.get("sections") or {}).items()
        if name in _COURSE_SECTION_LABELS and isinstance(value, dict)
    }
    if sections:
        required = list(sections)
        results = sections
        weights = {name: float((value or {}).get("weight") or 0)
                   for name, value in sections.items()}
    else:
        required = ["quiz"]
        results = {"quiz": {
            "completed": True, "pct": attempt.get("pct", item.get("score")),
            "correct": attempt.get("correct"), "total": attempt.get("total"),
            "duration_sec": int(attempt.get("duration_sec") or 0),
        }}
        weights = {"quiz": 100.0}
    payload = _course_completion_payload(
        attempt=attempt, attempts=attempts, cfg=cfg, required=required,
        results=results, weights=weights, passed_before=True,
    )
    payload["already_passed"] = True
    payload["timed_out"] = False
    return payload


def _course_terminal_completed_payload(item: dict, cfg: dict) -> dict:
    """Return the immutable result of a one-sitting assignment."""
    attempts = [row for row in ((item.get("mastery") or {}).get("attempts") or [])
                if isinstance(row, dict)]
    attempt = next((row for row in reversed(attempts)
                    if _recorded_next_action(row, cfg["pass_pct"]) == "completed"), None)
    if attempt is None:
        raise HTTPException(409, "Kết quả một lượt chưa được chốt đầy đủ.")
    sections = {
        name: value for name, value in (attempt.get("sections") or {}).items()
        if name in _COURSE_SECTION_LABELS and isinstance(value, dict)
    }
    if sections:
        required = list(sections)
        results = sections
        weights = {name: float((value or {}).get("weight") or 0)
                   for name, value in sections.items()}
    else:
        required = ["quiz"]
        results = {"quiz": {
            "completed": True, "pct": attempt.get("pct", item.get("score")),
            "correct": attempt.get("correct"), "total": attempt.get("total"),
            "duration_sec": int(attempt.get("duration_sec") or 0),
        }}
        weights = {"quiz": 100.0}
    payload = _course_completion_payload(
        attempt=attempt, attempts=attempts, cfg=cfg, required=required,
        results=results, weights=weights,
        completion_mode=COURSE_COMPLETION_SINGLE_ATTEMPT,
    )
    payload["already_completed"] = True
    return payload


def _course_terminal_timeout_payload(item: dict, cfg: dict) -> dict:
    """Return the canonical timeout without appending a concurrent verdict."""
    attempts = [row for row in ((item.get("mastery") or {}).get("attempts") or [])
                if isinstance(row, dict)]
    attempt = next((row for row in reversed(attempts)
                    if _recorded_next_action(
                        row, cfg["pass_pct"],
                    ) == "timed_out"), None)
    if attempt is None:
        raise HTTPException(409, "Không đọc được kết quả hết giờ đã lưu.")
    sections = {
        name: value for name, value in (attempt.get("sections") or {}).items()
        if name in _COURSE_SECTION_LABELS and isinstance(value, dict)
    }
    if sections:
        required = list(sections)
        results = sections
        weights = {name: float((value or {}).get("weight") or 0)
                   for name, value in sections.items()}
    else:
        required = ["quiz"]
        results = {"quiz": {
            "completed": True, "pct": attempt.get("pct", item.get("score")),
            "correct": attempt.get("correct"), "total": attempt.get("total"),
            "duration_sec": int(attempt.get("duration_sec") or 0),
        }}
        weights = {"quiz": 100.0}
    payload = _course_completion_payload(
        attempt=attempt, attempts=attempts, cfg=cfg, required=required,
        results=results, weights=weights,
    )
    payload["timed_out"] = True
    payload["superseded"] = True
    return payload


def _release_gated_verdict(
    payload: dict, *, item: dict, assignment: dict, user_id: str,
    answered_count: int | None = None, blank_count: int | None = None,
) -> dict:
    """The verdict a learner may see: a sealed test answers only "handed in".

    Every return of ``course_verdict`` passes here. The replay returns (F5, a
    second tab, a verdict already recorded) carry the same score as the first.
    """
    from services import course_result_release as _release_mod
    if course_completion_mode(assignment) != COURSE_COMPLETION_SINGLE_ATTEMPT:
        return payload
    if not _release_mod.result_gate(
        item["id"], user_id=user_id, item=item, assignment=assignment, db=supabase_admin,
    ).sealed_score:
        return payload
    submitted_at = item.get("submitted_at")
    if not submitted_at:
        try:
            fresh = (supabase_admin.table("class_assignment_items")
                     .select("submitted_at").eq("id", item["id"])
                     .limit(1).execute().data) or []
            submitted_at = fresh[0].get("submitted_at") if fresh else None
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] sealed verdict receipt read failed item=%s: %s", item["id"], exc)
    if answered_count is None:
        answered_count, blank_count = _release_mod._counts_from_item(item)
    return _release_mod.awaiting_release_verdict_payload(
        submitted_at=submitted_at, answered_count=answered_count, blank_count=blank_count,
    )


def course_verdict(
    *, user_id: str, bank_id: str, session_ids: list[str],
    assignment_item_id: str | None = None, timed_out: bool = False,
    _allow_reaper_finalize: bool = False,
) -> dict:
    """Xét ĐẠT/CHƯA ĐẠT bài tập buổi từ chính các phiên server đang giữ.

    Client chỉ NÊU TÊN các phiên của lượt vừa làm (10 phiên chặng, hoặc 1 phiên
    kiểm tra lại); điểm cộng từ những dòng server đã ghi, không nhận tổng do
    client tự khai. Suy lượt từ khảo cổ toàn bộ phiên của em ấy thì học viên xoá
    localStorage làm lại là mẫu số phình gấp đôi — nêu tên tường minh né hẳn.

    Kết luận GHI THẲNG vào class_assignment_items (passed_at + sổ mastery):
    giáo viên đọc một cột, không đoán từ bảng phiên.

    RANH GIỚI TIN CẬY: bài ``single_attempt`` giấu đáp án và được chấm lại ở
    server. Chế độ mastery cũ vẫn phát đáp án để phản hồi tức thì từng câu, nên
    ở chế độ ấy một client tự động hoá có thể chép từ payload đề. Cổng này luôn
    tự cộng lại điểm từ bằng chứng đã lưu, nhưng chỉ hợp đồng một-lượt mới chặn
    được cả đường gian lận đó.

    Mỗi lần ghi sổ kèm `bank_rev` (vân tay qid:answer của đề TẠI THỜI ĐIỂM xét):
    pass là sự kiện lịch sử — re-import đề không thu hồi pass cũ, nhưng vân tay
    cho phép trả lời "em ấy đạt trên bản đề nào" khi cần kiểm toán. Đổi đề ở
    mức thay ruột thì tạo bank mới, đừng ghi đè bank cũ.
    """
    if len(session_ids) > 40:
        raise HTTPException(422, "session_ids phải có 1–40 phiên")
    if not session_ids:
        item = (_assignment_item_for(
            bank_id, user_id, assignment_item_id=assignment_item_id,
            allow_expired_timed_finalize=True,
            allow_reaper_finalize=_allow_reaper_finalize,
        ) if assignment_item_id else _assignment_item_for(bank_id, user_id))
        read_only_review = False
        if not item:
            item = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
            read_only_review = bool(item)
        if not item:
            raise HTTPException(422, "session_ids phải có 1–40 phiên")
        try:
            asg = (supabase_admin.table("class_assignments")
                   .select("id, due_at, content_config")
                   .eq("id", item["assignment_id"]).limit(1).execute().data) or []
            assignment = asg[0] if asg else {}
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] read course verdict assignment failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi đọc dữ liệu xét đạt. Vui lòng thử lại.") from None
        required = course_required_sections(assignment, bank_id)
        if not required or "quiz" in required:
            raise HTTPException(422, "session_ids phải có 1–40 phiên")
        if read_only_review:
            mastery = item.get("mastery") or {}
            attempts = [a for a in (mastery.get("attempts") or []) if isinstance(a, dict)]
            completed_attempts = [
                a for a in attempts
                if a.get("completed") or a.get("pct") is not None
            ]
            latest = completed_attempts[-1] if completed_attempts else None
            if not latest or latest.get("pct") is None:
                raise HTTPException(422, "session_ids phải có 1–40 phiên")
            snap = latest.get("sections") or {}
            weights = {k: float((v or {}).get("weight") or 0) for k, v in snap.items()}
            payload = _course_completion_payload(
                attempt=latest, attempts=attempts, cfg=mastery_config(assignment),
                required=required, results=snap, weights=weights,
                passed_before=bool(item.get("passed_at")),
                completion_mode=course_completion_mode(assignment),
            )
            if not payload.get("passed") and not payload.get("result_only"):
                payload["next_action"] = "review"
                payload["retry_reason"] = None
                payload["retry_closed"] = True
            return _release_gated_verdict(
                payload, item=item, assignment=assignment, user_id=user_id)
        payload = refresh_course_completion(
            user_id=user_id, bank_id=bank_id, item_id=item["id"],
            assignment_id=item.get("assignment_id"),
        )
        timer = assignment_timer_state(item, assignment)
        if (timer.get("is_timed") and timer.get("is_expired")
                and not payload.get("passed")
                and payload.get("next_action") in {"retake", "retry_full"}):
            payload["next_action"] = "review"
            payload["retry_reason"] = None
            payload["retry_closed"] = True
        return _release_gated_verdict(
            payload, item=item, assignment=assignment, user_id=user_id)

    item = (_assignment_item_for(
        bank_id, user_id, assignment_item_id=assignment_item_id,
        allow_expired_timed_finalize=True,
        allow_reaper_finalize=_allow_reaper_finalize,
    ) if assignment_item_id else _assignment_item_for(bank_id, user_id))
    if not item:
        raise HTTPException(404, "Không tìm thấy bài giao còn hiệu lực")

    try:
        asg = (supabase_admin.table("class_assignments")
               .select("id, status, publish_at, due_at, content_config")
               .eq("id", item["assignment_id"]).limit(1).execute().data) or []
        assignment = asg[0] if asg else {}
        cfg = mastery_config(assignment)
        completion_mode = course_completion_mode(assignment)

        rows = (supabase_admin.table("quiz_sessions")
                .select("id, user_id, bank_id, class_assignment_item_id, kind, ended_by, "
                        "created_at, ended_at, duration_sec")
                .in_("id", session_ids).execute().data) or []

        cur = (supabase_admin.table("class_assignment_items")
               .select("id, passed_at, submitted_at, mastery, score, updated_at, "
                       "opened_at, timed_limit_minutes, timed_expires_at")
               .eq("id", item["id"]).limit(1).execute().data) or []

        # Đề GỐC — thước để server tự chấm lại. Câu tự luận không chấm máy nên
        # đứng ngoài thước.
        qrows = fetch_all(
            lambda: supabase_admin.table("quiz_questions")
            .select("id, qid, answer, type, counts_toward_mastery")
            .eq("bank_id", bank_id)
            .order("id"),
            max_pages=11,
            label="quiz_questions_verdict",
        )
        if len(qrows) > 10_000:
            raise RuntimeError("quiz_questions exceeded 10000-row safety cap")

        # Lượt làm ĐÃ LƯU của các phiên được nêu tên. Phân trang tường minh:
        # PostgREST cắt 1000 dòng im lặng (lớp lỗi tái diễn — xem bộ nhớ dự án),
        # và một lịch sử làm-lại dài hoàn toàn có thể vượt.
        att, off = [], 0
        while True:
            page = (supabase_admin.table("quiz_attempts")
                    .select("session_id, qid, answer_given, created_at")
                    .in_("session_id", session_ids)
                    .order("id")
                    .range(off, off + 999).execute()).data or []
            att.extend(page)
            if len(page) < 1000:
                break
            off += 1000
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] read course verdict data failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi đọc dữ liệu xét đạt. Vui lòng thử lại.") from None
    if not cur:
        raise HTTPException(404, "Không tìm thấy mục bài giao")
    cur = cur[0]

    def gated(row: dict, payload: dict, **counts) -> dict:
        if _allow_reaper_finalize:
            return payload
        return _release_gated_verdict(
            payload, item={RELEASE_ASSIGNMENT_KEY: item.get(RELEASE_ASSIGNMENT_KEY), **row},
            assignment=assignment, user_id=user_id, **counts)

    timer = assignment_timer_state(cur, assignment)
    if timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    if cur.get("passed_at") and (timed_out or timer.get("is_timed")):
        # A timed pass is immutable for every writer.  Another on-time tab may
        # still post a lower completed session set after the winning pass; it
        # must not append history or replace the admin's latest percentage.
        return gated(cur, _course_terminal_pass_payload(cur, cfg))
    canonical_attempts = [row for row in ((cur.get("mastery") or {}).get("attempts") or [])
                          if isinstance(row, dict)]
    if (completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
            and canonical_attempts
            and _recorded_next_action(canonical_attempts[-1], cfg["pass_pct"])
            == "completed"):
        payload = _course_terminal_completed_payload(cur, cfg)
        terminal = canonical_attempts[-1]
        canonical_session = next((str(value) for value in reversed(
            terminal.get("sessions") or []) if value), None)
        _ensure_course_result_receipt(
            cur, artifact_kind="quiz_session", artifact_id=canonical_session,
            score=payload.get("pct"),
            error_message="Kết quả đã chấm nhưng chưa thu được bài; hãy thử lại",
        )
        return gated(cur, payload)
    clock_expired = bool(timer.get("is_timed") and timer.get("is_expired"))
    if timed_out and not clock_expired:
        raise HTTPException(422, "Đồng hồ máy chủ chưa hết thời gian.")

    # TỪNG phiên phải là của đúng người, đúng bank, đúng mục, và ĐÃ chốt.
    # Thiếu một phiên (id lạ, của người khác) → từ chối cả lượt chứ không xét
    # phần còn lại: mẫu số thiếu làm điểm ẢO cao lên.
    if len(rows) != len(set(session_ids)):
        raise HTTPException(422, "Có phiên không tồn tại")
    cutoff = (_at(timer.get("expires_at"))
              if timer.get("is_timed") and timer.get("expires_at") else None)
    sessions_finished_on_time = bool(rows) and all(
        s.get("ended_by") == "completed"
        and _at(s.get("ended_at")) is not None
        and (cutoff is None or _at(s.get("ended_at")) <= cutoff)
        for s in rows
    )
    # The client flag is only a hint.  A verdict arriving after expiry must not
    # erase an attempt that was canonically completed before the cutoff.  For an
    # unfinished/late attempt the server still forces timeout even when a forged
    # client sends ``timed_out=false``.
    timed_out = bool(clock_expired and not sessions_finished_on_time)
    if timed_out and cur.get("passed_at"):
        return gated(cur, _course_terminal_pass_payload(cur, cfg))
    for s in rows:
        if (s.get("user_id") != user_id or s.get("bank_id") != bank_id
                or s.get("class_assignment_item_id") != item["id"]):
            raise HTTPException(422, "Có phiên không thuộc lượt làm này")
        allowed_endings = {"completed", "time_cap"} if timed_out else {"completed"}
        if s.get("ended_by") not in allowed_endings:
            raise HTTPException(422, "Có phiên chưa hoàn thành")

    kinds = {s.get("kind") or "run" for s in rows}
    if len(kinds) > 1:
        raise HTTPException(422, "Không trộn phiên chặng với phiên kiểm tra lại")
    phase = kinds.pop()
    if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT and phase != "run":
        raise HTTPException(422, "Bài một lượt không nhận phiên revision.")
    if phase == "retake" and len(rows) != 1:
        # Một bài kiểm tra lại là MỘT phiên. Cho ghép nhiều phiên dở dang thì
        # hợp-các-mảnh vẫn đủ cỡ mẫu và vượt được rào "đủ N câu" (codex R3).
        raise HTTPException(422, "Bài kiểm tra lại phải là đúng một phiên")

    # ── Server TỰ CHẤM LẠI, không tin sổ của client ──────────────────────────
    # `total_correct` trên phiên là con số client khai lúc kết phiên; một client
    # sửa được payload sẽ khai 100% và mua một kết luận đạt vĩnh viễn. Thước
    # thật là: đáp án ĐÃ LƯU (answer_given, ghi theo vị trí gốc) so với đáp án
    # trong đề. is_correct trong attempts cũng là lời client — bỏ qua nốt.
    key = {q["qid"]: q for q in qrows
           if q.get("qid") and _is_course_quiz_question(q)
           and q.get("answer") is not None}
    known_non_quiz = {q["qid"] for q in qrows
                      if q.get("qid") and q.get("type") != "writing"
                      and not _is_course_quiz_question(q)}
    if not key:
        raise HTTPException(422, "Bộ đề không có câu trắc nghiệm nào")
    # Vân tay đề tại thời điểm xét — thứ tự độc lập (sort theo qid) vì nó phục
    # vụ kiểm toán, không cần khớp vân tay phía runner.
    bank_rev = hashlib.sha256("|".join(
        f"{qid}:{q.get('answer')}" for qid, q in sorted(key.items())
    ).encode()).hexdigest()[:12]

    # Một câu có thể xuất hiện HAI LẦN khi em ấy làm lại một chặng — chuyện
    # thường, không phải dấu gian lận. Bản trước bác cả lượt, và một học viên
    # làm đủ 9 chặng bị chặn khỏi kết quả của chính mình: em Lê Ngọc Hà Linh có
    # 10 phiên chốt cho 9 chặng vì chặng 3 làm hai lần.
    #
    # Nay giữ LƯỢT ĐẦU của mỗi câu, đúng luật `course_answer_report` đã dùng
    # ("lần em ấy thật sự nghĩ"). Client KHÔNG chọn được lượt nào thắng: thứ tự
    # do dấu thời gian trên máy chủ quyết, nên nộp thêm phiên chỉ có thể kéo về
    # lượt SỚM HƠN, không bao giờ về lượt điểm cao hơn.
    seen: dict = {}
    for a in sorted(att, key=lambda x: x.get("created_at") or ""):
        if cutoff is not None:
            created_at = _at(a.get("created_at"))
            if created_at is None or created_at > cutoff:
                continue
        qid = a.get("qid")
        if qid not in key:
            # Một số phiên production đã bị client cũ nhét câu bổ trợ của CHÍNH
            # bank vào lane Grammar. Chúng không được tính điểm, nhưng cũng không
            # được làm hỏng 90 câu Grammar hợp lệ đã lưu. Qid thật sự xa lạ vẫn
            # bị bác để client không thể tự co mẫu số.
            if qid in known_non_quiz:
                continue
            raise HTTPException(422, "Có lượt làm không thuộc bộ đề này")
        if qid in seen:
            continue
        seen[qid] = a

    # ── Phủ ĐỦ đề — chặn cả gian lận lẫn dương tính giả ─────────────────────
    # Lượt chính phải trả lời ĐỦ MỌI câu trắc nghiệm của bộ: client chỉ nêu tên
    # các phiên điểm cao (bỏ chặng làm kém, hay chặng rớt mạng lúc chốt) thì mẫu
    # số co lại và điểm ẢO cao lên. Kiểm tra lại thì phải đủ cỡ mẫu đã cấu hình
    # (kẹp theo kho — kho 15 câu thì mẫu 15 là đủ).
    if phase == "run":
        expected_graded = len(key)
        missing = len(set(key) - set(seen))
        if clock_expired and missing:
            timed_out = True
        if missing and not timed_out:
            raise HTTPException(
                422, f"Lượt làm thiếu {missing} câu chưa có kết quả trên hệ thống")
    else:
        expected_graded = min(cfg["retake_size"], len(key))
        if clock_expired and len(seen) < expected_graded:
            timed_out = True
        if len(seen) < expected_graded and not timed_out:
            raise HTTPException(
                422, "Bài kiểm tra lại phải đủ "
                     f"{expected_graded} câu (mới có {len(seen)})")

    graded = expected_graded if timed_out else len(seen)
    correct = sum(1 for qid, a in seen.items()
                  if grade_attempt(a.get("answer_given"), key[qid].get("answer")) is True)
    pct = round(correct / graded * 100, 1)
    quiz_result = {
        "completed": True,
        "correct": correct,
        "total": graded,
        "pct": pct,
        "duration_sec": sum(max(0, int(s.get("duration_sec") or 0)) for s in rows),
    }

    sess_key = sorted(set(session_ids))
    # Ghi sổ bằng CAS trên updated_at: đọc-gộp-ghi không khoá thì hai tab cùng
    # chốt (mỗi tab một retake) sẽ đè sổ của nhau — mất một kết quả thật khỏi
    # mắt giáo viên (codex R3). Patch tự đặt updated_at mới; kẻ thua vòng ghi
    # thấy 0 dòng khớp, đọc lại sổ mới rồi gộp lại. Ba vòng là quá đủ cho một
    # người dùng thật; hết vòng vẫn thua → 500, không báo đạt miệng.
    for _cas in range(3):
        # A pass may win the previous CAS after this request's initial read.
        # Repeat the terminal check on every freshly-read canonical row.
        if cur.get("passed_at") and (timed_out or timer.get("is_timed")):
            return gated(cur, _course_terminal_pass_payload(cur, cfg))
        mastery = cur.get("mastery") or {}
        attempts = list(mastery.get("attempts") or [])
        attempt_no = course_section_attempt_no({"mastery": mastery})
        existing_attempt = next(
            (a for a in attempts
             if a.get("phase") == phase and a.get("sessions") == sess_key),
            None,
        )

        prior_action = _recorded_next_action(
            attempts[-1] if attempts else None, cfg["pass_pct"],
        )
        if (completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                and existing_attempt is None and prior_action == "completed"):
            return gated(cur, _course_terminal_completed_payload(cur, cfg))
        if existing_attempt is None and prior_action == "timed_out":
            # A timeout is terminal. If another browser/reaper wins the CAS
            # with a different expired session set, return that canonical
            # verdict instead of appending a second timeout and replacing the
            # latest score/history.
            return gated(cur, _course_terminal_timeout_payload(cur, cfg))
        if (phase == "run" and existing_attempt is None
                and prior_action == "retake"):
            # A near-pass authorizes only a revision. This check lives inside
            # every CAS iteration so a near-pass that wins after the reaper's
            # initial item snapshot still prevents its stale run orphan from
            # appending a later zero-score timeout.
            if _allow_reaper_finalize:
                return {"superseded": True, "next_action": "retake"}
            raise HTTPException(
                422, "Lượt gần đạt chỉ được mở bài revision, không mở phiên mới lượt chính.",
            )

        if (existing_attempt and existing_attempt.get("completed") is True
                and existing_attempt.get("pct") is not None):
            required, evidence, artifacts = _course_completion_evidence(
                bank_id=bank_id, item_id=item["id"], user_id=user_id,
                attempt=existing_attempt, assignment=assignment,
                attempt_no=int(existing_attempt.get("attempt_no") or attempt_no),
            )
            weights = {name: float(((existing_attempt.get("sections") or {})
                                    .get(name) or {}).get("weight") or 0)
                       for name in required}
            multi_section = len(required) > 1
            final_attempt = existing_attempt
            break

        # Retake 20 câu chỉ dành cho trạng thái GẦN ĐẠT của lượt NGAY TRƯỚC.
        # Một lượt dưới near-threshold phải làm lại toàn bộ bank; cho nó tự tạo
        # retake sẽ biến đường ngắn thành lối tắt qua luật mới.
        # Nộp lại đúng cùng session (F5/mạng retry) là luỹ đẳng: bản ghi
        # của chính nó đang là dòng cuối, không thể dùng nó làm "lượt
        # trước" rồi tự bác lần gọi lại.
        if phase == "retake" and existing_attempt is None:
            if prior_action != "retake":
                raise HTTPException(
                    422, "Chỉ được kiểm tra lại sau một lượt gần đạt — "
                         "lượt này cần làm lại toàn bộ bài.")

        # Tải lại trang ở màn kết quả sẽ gọi xét lại CÙNG một lượt — sổ không
        # được phình theo số lần bấm. So với TOÀN sổ chứ không chỉ dòng cuối:
        # sau một lần kiểm tra lại trượt, F5 khôi phục về màn kết quả lượt
        # chính và nộp lại đúng bộ phiên cũ — dòng cuối lúc ấy là retake, so
        # mỗi dòng cuối thì lượt chính bị ghi trùng (codex R2).
        # Sau ``retry_full``, các phiên cũ không được tái sử dụng để lách
        # yêu cầu làm lại toàn bài. Mốc này phải sống qua một full rerun
        # gần đạt; nếu chỉ nhìn action CUỐI (`retake`) thì reload sẽ kéo
        # lượt fail cũ trở lại. UI lọc để khôi phục đúng, server lọc để
        # client cũ/giả mạo không thể trộn session.
        full_retry_boundary = None
        if phase == "run" and existing_attempt is None and attempts:
            full_retry_boundary = _full_retry_boundary(
                attempts, cfg["pass_pct"],
            )
            if full_retry_boundary:
                created = [_at(s.get("created_at")) for s in rows]
                if any(at is None or at <= full_retry_boundary for at in created):
                    raise HTTPException(
                        422, "Lượt dưới mức gần đạt phải làm lại toàn bộ "
                             "bằng các phiên mới.")

        candidate = dict(existing_attempt) if existing_attempt else {
            "phase": phase, "sessions": sess_key,
        }
        candidate["attempt_no"] = attempt_no
        candidate["sections"] = {**(candidate.get("sections") or {}),
                                 "quiz": quiz_result}
        required, evidence, artifacts = _course_completion_evidence(
            bank_id=bank_id, item_id=item["id"], user_id=user_id,
            attempt=candidate, assignment=assignment, attempt_no=attempt_no,
        )
        needs_full_retry_open = (
            phase == "run" and existing_attempt is None and attempts
            and len(required) > 1
            and _recorded_next_action(
                attempts[-1], cfg["pass_pct"],
            ) == "retry_full"
            and mastery.get("section_attempt_pending") is not True
        )
        if needs_full_retry_open:
            # Compatibility bridge for a tab loaded before the explicit
            # ``/course/full-retry`` handshake existed.  The ownership/scope
            # gates above have already proved these are this learner's complete
            # canonical Quiz sessions; the boundary check proves none belongs
            # to the failed attempt.  Adopt that fresh Quiz as the next section
            # attempt instead of stranding real work behind a permanent 409.
            #
            # No trustworthy cutoff means no recovery: opening from "now"
            # would bless sessions whose age cannot be established.
            if full_retry_boundary is None:
                raise HTTPException(
                    409, "Hãy mở lượt làm lại mới trước khi nộp full session.",
                )
            attempt_no += 1
            mastery = {
                **mastery,
                "active_section_attempt_no": attempt_no,
                "section_attempt_pending": True,
                "section_attempt_started_at": full_retry_boundary.isoformat(),
            }
            candidate["attempt_no"] = attempt_no
            # The first read used the old attempt number and may contain old
            # Writing/Reading/Listening.  Re-read after opening so only fresh
            # section submissions can join this recovered Quiz.
            required, evidence, artifacts = _course_completion_evidence(
                bank_id=bank_id, item_id=item["id"], user_id=user_id,
                attempt=candidate, assignment=assignment,
                attempt_no=attempt_no,
            )
        if (phase == "run" and existing_attempt is None and len(required) > 1
                and mastery.get("section_attempt_pending") is True):
            started_at = _at(mastery.get("section_attempt_started_at"))
            created = [_at(s.get("created_at")) for s in rows]
            if started_at and any(at is None or at <= started_at for at in created):
                raise HTTPException(
                    422, "Lượt làm lại chỉ nhận các phiên được mở sau khi bắt đầu lượt mới.",
                )
        weights = _course_section_weights(assignment, required)
        snapshot = {name: {**evidence[name], "weight": weights[name]}
                    for name in required if name in evidence}
        if phase == "retake" and existing_attempt is None and attempts:
            # Revision quiz dùng lại kết quả các phần của cùng full attempt. Điểm vẫn tham gia
            # aggregate, nhưng thời gian ấy đã thuộc lượt trước và không được
            # cộng lần hai vào lịch sử/tổng thời gian của admin.
            for name in required:
                if name == "quiz" or name not in snapshot:
                    continue
                if any(name in (old.get("sections") or {}) for old in attempts):
                    snapshot[name] = {**snapshot[name], "carried": True,
                                      "duration_sec": 0}
        complete = bool(required) and all(name in snapshot for name in required)
        combined_pct = (round(sum(float(snapshot[name]["pct"]) * weights[name] / 100
                                  for name in required), 1)
                        if complete else None)

        # Giữ nguyên contract lịch sử của bank chỉ có quiz. Cổng nhiều phần chỉ
        # mở khi bank thật sự có hơn một dạng; không viết lại hàng nghìn ledger
        # quiz cũ chỉ để thêm một wrapper section không mang thêm thông tin.
        multi_section = len(required) > 1
        if multi_section:
            candidate["sections"] = snapshot
            candidate["completed"] = complete
            candidate["pct"] = combined_pct
            candidate["at"] = _now() if complete else None
            candidate["duration_sec"] = sum(int(v.get("duration_sec") or 0)
                                            for v in snapshot.values())
            if complete:
                candidate["next_action"] = (
                    "completed"
                    if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                    else course_mastery_next_action(
                        combined_pct, cfg["pass_pct"], snapshot,
                    )
                )
            else:
                candidate.pop("next_action", None)
        else:
            candidate = {
                "phase": phase, "pct": pct, "at": (existing_attempt or {}).get("at") or _now(),
                "sessions": sess_key,
                "next_action": (
                    "completed"
                    if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                    else ("timed_out" if timed_out
                          else mastery_next_action(pct, cfg["pass_pct"]))
                ),
            }
            if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT:
                # What ``course_test`` reads after release: this shape keeps no
                # ``sections``, so the counts must live on the attempt itself.
                candidate.update({
                    "correct": correct, "total": graded,
                    "answered_count": len(seen),
                    "blank_count": max(0, len(key) - len(seen)),
                })
        if timed_out:
            candidate["timed_out"] = True

        if existing_attempt is None:
            attempts.append(candidate)
        else:
            index = attempts.index(existing_attempt)
            # F5 cùng một lượt single-section là no-op tuyệt đối.
            if not multi_section and existing_attempt.get("pct") == pct:
                final_attempt = existing_attempt
                break
            if multi_section and candidate == existing_attempt:
                final_attempt = existing_attempt
                break
            attempts[index] = candidate
        final_attempt = candidate
        next_mastery = {**mastery, "threshold": cfg["pass_pct"],
                        "bank_rev": bank_rev, "attempts": attempts}
        if complete:
            next_mastery["section_attempt_pending"] = False
        patch: dict = {
            "mastery": next_mastery,
            "updated_at": _now(),
        }
        already = bool(cur.get("passed_at"))
        if complete and not already:
            patch["score"] = combined_pct
            if candidate.get("next_action") == "passed":
                patch["passed_at"] = candidate.get("at")
        try:
            q = (supabase_admin.table("class_assignment_items")
                 .update(patch).eq("id", item["id"]))
            if cur.get("updated_at") is not None:
                q = q.eq("updated_at", cur["updated_at"])
            res = q.execute()
        except Exception as exc:  # noqa: BLE001
            # Kết luận mà không ghi được thì KHÔNG được báo đạt — học viên sẽ
            # rời trang với niềm tin đã xong trong khi giáo viên không thấy gì.
            logger.error("[quiz] write course verdict failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi ghi kết luận. Vui lòng thử lại.") from None
        if res.data:
            break
        try:
            fresh = (supabase_admin.table("class_assignment_items")
                     .select("id, passed_at, submitted_at, mastery, score, updated_at")
                     .eq("id", item["id"]).limit(1).execute().data) or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] re-read course ledger after write conflict failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi đọc lại sổ sau tranh chấp ghi. Vui lòng thử lại.") from None
        if not fresh:
            raise HTTPException(404, "Không tìm thấy mục bài giao")
        cur = fresh[0]
    else:
        raise HTTPException(500, "Sổ bài giao đang bị ghi tranh chấp — thử lại")

    payload = _course_completion_payload(
        attempt=final_attempt, attempts=attempts, cfg=cfg,
        required=required, results=(final_attempt.get("sections") or evidence),
        weights=weights, passed_before=bool(cur.get("passed_at")),
        completion_mode=completion_mode,
    )
    if (clock_expired and not payload.get("passed")
            and payload.get("next_action") in {"retake", "retry_full"}):
        # The attempt itself may have completed on time, so do not falsify its
        # history as `timed_out`.  The *next* write entitlement has nevertheless
        # expired; return the same read-only action as course_assignment_action.
        payload["next_action"] = "review"
        payload["retry_reason"] = None
        payload["retry_closed"] = True
    if timed_out and not cur.get("submitted_at"):
        latest = max(rows, key=lambda row: row.get("created_at") or "")
        marked = mark_item_submitted(
            supabase_admin, item_id=item["id"], artifact_kind="quiz_session",
            artifact_id=latest["id"], score=payload.get("pct"),
        )
        if not marked:
            check = (supabase_admin.table("class_assignment_items")
                     .select("submitted_at").eq("id", item["id"])
                     .limit(1).execute().data) or []
            if not check or not check[0].get("submitted_at"):
                raise HTTPException(500, "Hết giờ nhưng chưa thu được bài; hãy thử lại")
    if (completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
            and payload.get("completed") and not timed_out
            and not cur.get("submitted_at")):
        latest = max(rows, key=lambda row: row.get("created_at") or "")
        marked = mark_item_submitted(
            supabase_admin, item_id=item["id"], artifact_kind="quiz_session",
            artifact_id=latest["id"], score=payload.get("pct"),
        )
        if not marked:
            check = (supabase_admin.table("class_assignment_items")
                     .select("submitted_at").eq("id", item["id"])
                     .limit(1).execute().data) or []
            if not check or not check[0].get("submitted_at"):
                raise HTTPException(500, "Kết quả đã chấm nhưng chưa thu được bài; hãy thử lại")
    # Bank nhiều phần chỉ được thu khi điểm gộp đã đạt. Bank quiz-only giữ
    # nguyên đường chốt cũ để tránh thay đổi contract ngoài phạm vi task.
    if multi_section and payload.get("passed") and not cur.get("submitted_at"):
        artifact_id = artifacts.get("quiz")
        marked = bool(artifact_id) and mark_item_submitted(
            supabase_admin, item_id=item["id"], artifact_kind="quiz_session",
            artifact_id=artifact_id, score=payload.get("pct"),
        )
        if not marked:
            # `passed_at` và `submitted_at` là hai ghi riêng. Nếu lượt trước đã
            # ghi điểm nhưng mạng rớt trước bước thu bài, retry phải tự chữa
            # trạng thái ấy thay vì trả `passed=true` trong khi admin vẫn thấy
            # bài chưa nộp. Một request song song có thể đã thu trước, nên đọc
            # canonical state trước khi kết luận lỗi.
            try:
                check = (supabase_admin.table("class_assignment_items")
                         .select("submitted_at").eq("id", item["id"]).limit(1)
                         .execute().data) or []
            except Exception as exc:  # noqa: BLE001
                logger.error("[quiz] confirm course hand-in after pass failed: %s", exc, exc_info=True)
                raise HTTPException(
                    500,
                    "Đã đạt nhưng chưa xác nhận được trạng thái thu bài. Vui lòng thử lại.",
                ) from None
            if not check or not check[0].get("submitted_at"):
                raise HTTPException(500, "Đã tính điểm nhưng chưa thu được bài; hãy thử lại")
    return gated({**cur, "id": item["id"]}, payload, answered_count=len(seen),
                 blank_count=max(0, len(key) - len(seen)))

def _mark_timed_course_retry_closed(item: dict) -> bool:
    """Persist the fact that an expired retry entitlement had no generation.

    Failed on-time attempts keep ``passed_at`` NULL, so the reaper's broad
    query continues to find them forever. This marker is written only after a
    post-cutoff session scan proves that no retake/full-retry generation was
    started. Migration 277 locks the item and repeats the session-generation
    proof in the same transaction, so a concurrently committing retake wins
    instead of being hidden by the marker.
    """
    mastery = dict(item.get("mastery") or {})
    if mastery.get("timed_retry_closed_at"):
        return True
    closed = supabase_admin.rpc(
        "quiz_close_expired_course_retry", {"p_item_id": item["id"]},
    ).execute().data
    return closed is True


def reap_expired_course_assessments(
    grace_seconds: int = 15, *, now: datetime | None = None,
) -> dict:
    """Finalize timed Course quizzes whose browser did not submit at zero.

    This is the server-side backstop for a closed tab, power loss, or a lost
    timeout request. It uses the same canonical verdict path as the learner
    request, so answer keys, denominators, mastery, and submission state cannot
    drift between foreground and background completion. Writes are idempotent
    or CAS-protected, allowing more than one Railway worker to sweep safely.
    """
    current = now or datetime.now(timezone.utc)
    grace = timedelta(seconds=max(0, int(grace_seconds or 0)))
    result = {"examined": 0, "finalized": 0, "failed": 0}
    try:
        assignments = _report_pages(
            "class_assignments",
            "id, cohort_id, content_id, skill, status, publish_at, due_at, content_config",
            lambda q: q.eq("skill", COURSE_AREA).in_(
                "status", ["published", "archived"],
            ),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-timer-reaper] assignment read failed: %s", exc)
        return {**result, "failed": 1, "read_failed": True}

    timed = {
        row["id"]: row for row in assignments
        if row.get("status") in {"published", "archived"}
        and (row.get("content_config") or {}).get("time_limit_minutes") is not None
        and row.get("content_id")
    }
    if not timed:
        return result

    items: list[dict] = []
    try:
        for ids in _chunks(list(timed)):
            items.extend(_report_pages(
                "class_assignment_items",
                "id, assignment_id, student_id, opened_at, timed_limit_minutes, "
                "timed_expires_at, submitted_at, passed_at, mastery, updated_at",
                lambda q, ids=ids: (
                    q.in_("assignment_id", ids)
                    .not_.is_("opened_at", "null")
                    .is_("passed_at", "null")
                ),
            ))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-timer-reaper] item read failed: %s", exc)
        return {**result, "failed": 1, "read_failed": True}
    if not items:
        return result

    candidates: list[tuple[dict, dict, datetime]] = []
    for item in items:
        # Passing is terminal even if another tab left an unrecorded open
        # session.  Reaping that orphan would append a later 0% timeout to a
        # ledger whose canonical item has already passed.
        if item.get("passed_at"):
            continue
        assignment = timed.get(item.get("assignment_id")) or {}
        mastery_attempts = [
            attempt
            for attempt in ((item.get("mastery") or {}).get("attempts") or [])
            if isinstance(attempt, dict)
        ]
        latest_attempt = mastery_attempts[-1] if mastery_attempts else None
        latest_action = _recorded_next_action(
            latest_attempt, mastery_config(assignment)["pass_pct"],
        )
        if (item.get("submitted_at") and latest_attempt
                and latest_action in {"retake", "retry_full"}
                and (item.get("mastery") or {}).get("timed_retry_closed_at")):
            continue
        # A timeout or one-sitting result plus its submission receipt is
        # terminal. `passed_at` intentionally remains NULL for both, so
        # filtering only on that column makes every future sweep fetch all
        # historical sessions again. A missing receipt stays eligible for the
        # repair path below.
        if item.get("submitted_at") and latest_attempt and (
            latest_attempt.get("timed_out") is True
            or latest_action in {"timed_out", "completed"}
        ):
            continue
        timer = assignment_timer_state(item, assignment, now=current)
        cutoff = _at(timer.get("expires_at"))
        if (timer.get("invalid") or not timer.get("is_timed")
                or not timer.get("is_expired") or cutoff is None
                or current < cutoff + grace):
            continue
        result["examined"] += 1
        candidates.append((item, assignment, cutoff))
    if not candidates:
        return result

    student_ids = sorted({
        item.get("student_id") for item, _, _ in candidates if item.get("student_id")
    })
    students: dict[str, str] = {}
    try:
        for ids in _chunks(student_ids):
            students.update({
                row["id"]: row["user_id"] for row in _report_pages(
                    "students", "id, user_id", lambda q, ids=ids: q.in_("id", ids),
                ) if row.get("user_id")
            })
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-timer-reaper] student read failed: %s", exc)
        return {**result, "failed": 1, "read_failed": True}

    # Fetch sessions in bounded batches, then group locally.  A per-item query
    # makes each historical attempt add another request to every minute-long
    # sweep, even after its verdict has already been recorded.
    sessions_by_item: dict[str, list[dict]] = {
        str(item["id"]): [] for item, _, _ in candidates
    }
    try:
        for ids in _chunks(list(sessions_by_item)):
            rows = _report_pages(
                "quiz_sessions",
                "id, user_id, bank_id, class_assignment_item_id, kind, created_at, "
                "started_at, ended_at, ended_by, duration_sec",
                lambda q, ids=ids: q.in_("class_assignment_item_id", ids),
            )
            for row in rows:
                item_id = str(row.get("class_assignment_item_id") or "")
                if item_id in sessions_by_item:
                    sessions_by_item[item_id].append(row)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-timer-reaper] session read failed: %s", exc)
        result["failed"] += len(candidates)
        result["read_failed"] = True
        return result

    for item, assignment, cutoff in candidates:
        user_id = students.get(item.get("student_id"))
        bank_id = assignment.get("content_id")
        if not user_id or not bank_id:
            result["failed"] += 1
            continue
        try:
            sessions = sessions_by_item.get(str(item["id"]), [])
            sessions = [row for row in sessions
                        if row.get("user_id") == user_id and row.get("bank_id") == bank_id]
            # A failed full run may already be recorded before a short retake
            # starts.  Feeding both phases to ``course_verdict`` is forbidden
            # (and rightly so), so sweep only sessions not already represented
            # in the canonical mastery ledger.
            mastery_attempts = [
                attempt
                for attempt in ((item.get("mastery") or {}).get("attempts") or [])
                if isinstance(attempt, dict)
            ]
            recorded_ids = {
                session_id
                for attempt in mastery_attempts
                for session_id in (attempt.get("sessions") or [])
            }
            repair_ids: set[str] = set()
            if not item.get("submitted_at"):
                repair_actions = {"timed_out"}
                if (course_completion_mode(assignment)
                        == COURSE_COMPLETION_SINGLE_ATTEMPT):
                    repair_actions.add("completed")
                repair_attempt = next((
                    attempt for attempt in reversed(mastery_attempts)
                    if _recorded_next_action(attempt, mastery_config(
                        assignment)["pass_pct"]) in repair_actions
                ), None)
                if repair_attempt:
                    repair_ids = {
                        str(session_id) for session_id
                        in (repair_attempt.get("sessions") or []) if session_id
                    }
            # If the timeout ledger exists but its submission receipt was lost,
            # replay exactly that idempotent session set.  Otherwise only new
            # evidence is eligible, as before.
            sessions = ([row for row in sessions
                         if str(row.get("id")) in repair_ids]
                        if repair_ids else
                        [row for row in sessions if row.get("id") not in recorded_ids])
            # Mirror ``get_course_resume`` and the verdict gate: after a
            # recorded ``retry_full`` (or an explicit multi-section restart),
            # only sessions from that current generation may participate.
            # Otherwise an old orphan can be mixed into the new partial run
            # forever and every sweep is rejected at the retry boundary.
            mastery_state = item.get("mastery") or {}
            cfg = mastery_config(assignment)
            run_after = _full_retry_boundary(mastery_attempts, cfg["pass_pct"])
            section_started = _at(mastery_state.get("section_attempt_started_at"))
            if section_started is not None and (
                run_after is None or section_started > run_after
            ):
                run_after = section_started
            current_sessions = []
            for row in sessions:
                if (row.get("kind") or "run") == "run" and run_after is not None:
                    created_at = _at(row.get("created_at"))
                    if created_at is None or created_at <= run_after:
                        continue
                # Legacy ``abandoned`` rows are superseded history.  A newest
                # paused row may still be the only persisted current attempt;
                # keep it provisionally, then discard it below if a replacement
                # session exists after it.
                if row.get("ended_by") not in {None, "completed", "time_cap", "paused"}:
                    continue
                current_sessions.append(row)
            sessions = [
                row for row in current_sessions
                if row.get("ended_by") != "paused" or not any(
                    (other.get("kind") or "run") == (row.get("kind") or "run")
                    and (_at(other.get("created_at")) or datetime.min.replace(
                        tzinfo=timezone.utc
                    )) > (_at(row.get("created_at")) or datetime.min.replace(
                        tzinfo=timezone.utc
                    ))
                    for other in current_sessions
                )
            ]
            latest_recorded_action = _recorded_next_action(
                mastery_attempts[-1] if mastery_attempts else None,
                cfg["pass_pct"],
            )
            # A recorded near-pass entitles only a short retake, so remaining
            # full-run tabs are concurrent orphans. A recorded timeout is
            # terminal, so every remaining session is an orphan. Seal those
            # rows without grading them again; the repair path is excluded so
            # it can still recreate a lost submission receipt idempotently.
            superseded_runs = (
                list(sessions)
                if latest_recorded_action == "timed_out" and not repair_ids
                else [
                    row for row in sessions
                    if latest_recorded_action == "retake"
                    and (row.get("kind") or "run") == "run"
                ]
            )
            superseded_run_ids = {row.get("id") for row in superseded_runs}
            sessions = [row for row in sessions
                        if row.get("id") not in superseded_run_ids]
            if not sessions and not superseded_runs:
                latest_at = (_at(mastery_attempts[-1].get("at"))
                             if mastery_attempts else None)
                section_started = _at(
                    mastery_state.get("section_attempt_started_at"),
                )
                full_retry_started = bool(
                    latest_recorded_action == "retry_full"
                    and mastery_state.get("section_attempt_pending") is True
                    and section_started is not None
                    and (latest_at is None or section_started > latest_at)
                )
                if (item.get("submitted_at")
                        and latest_recorded_action in {"retake", "retry_full"}
                        and not full_retry_started):
                    _mark_timed_course_retry_closed(item)
                continue
            latest_attempt_at = (
                None if repair_ids else
                (_at(mastery_attempts[-1].get("at")) if mastery_attempts else None)
            )
            pending_retakes = [
                row for row in sessions
                if (row.get("kind") or "run") == "retake"
                and (
                    latest_attempt_at is None
                    or (_at(row.get("created_at")) is not None
                        and _at(row.get("created_at")) > latest_attempt_at)
                )
            ]
            # A revision older than the newest recorded verdict has already
            # been superseded.  Remove it before choosing retake-vs-run;
            # otherwise its mere presence can hide a valid current full retry.
            pending_retake_ids = {row.get("id") for row in pending_retakes}
            sessions = [
                row for row in sessions
                if (row.get("kind") or "run") != "retake"
                or row.get("id") in pending_retake_ids
            ]
            if not sessions and not superseded_runs:
                continue
            sessions_to_close = superseded_runs + sessions
            verdict_sessions = sessions
            if pending_retakes:
                # Match get_course_resume(): only a revision created after the
                # latest recorded verdict is pending, and among concurrent tabs
                # the newest one is canonical.  Close all current candidates so
                # no orphan stays writable, but grade exactly that one session.
                sessions_to_close = superseded_runs + pending_retakes
                verdict_sessions = [max(
                    pending_retakes, key=lambda row: row.get("created_at") or "",
                )]
            elif not repair_ids:
                # A lost verdict can coexist with an orphan created by another
                # tab.  If the completed, on-time run sessions already cover
                # the whole bank, that is the canonical attempt: including the
                # orphan after marking it ``time_cap`` would turn a valid
                # completion into a timeout.  Keep sealing every open session,
                # but grade only the independently complete on-time subset.
                on_time_completed = [
                    row for row in verdict_sessions
                    if (row.get("kind") or "run") == "run"
                    and row.get("ended_by") == "completed"
                    and _at(row.get("ended_at")) is not None
                    and _at(row.get("ended_at")) <= cutoff
                ]
                completed_ids = {row.get("id") for row in on_time_completed}
                has_superseded_orphan = any(
                    (row.get("kind") or "run") == "run"
                    and row.get("id") not in completed_ids
                    and row.get("ended_by") in {None, "time_cap", "paused"}
                    for row in verdict_sessions
                )
                if on_time_completed and has_superseded_orphan:
                    bank_qids, _, shape_readable = _course_bank_shape(bank_id)
                    completed_qids = _course_answered_qids([
                        str(row["id"]) for row in on_time_completed
                    ])
                    if (shape_readable and bank_qids and completed_qids is not None
                            and bank_qids <= completed_qids):
                        verdict_sessions = on_time_completed
            if len(sessions_to_close) > 40:
                raise RuntimeError("timed item has no usable session set")
            for session in sessions_to_close:
                if session.get("ended_by") in {"completed", "time_cap"}:
                    continue
                started = _at(session.get("started_at") or session.get("created_at"))
                duration = max(0, int((cutoff - started).total_seconds())) if started else None
                patch = {"ended_at": cutoff.isoformat(), "ended_by": "time_cap"}
                if duration is not None:
                    patch["duration_sec"] = duration
                update = (supabase_admin.table("quiz_sessions").update(patch)
                          .eq("id", session["id"]))
                if session.get("ended_by"):
                    update = update.eq("ended_by", session["ended_by"])
                else:
                    update = update.is_("ended_by", "null")
                update.execute()
                session.update(patch)
            if not verdict_sessions:
                # The canonical near-pass verdict already exists. This sweep
                # only sealed a stale full-run tab and must not append history.
                if (item.get("submitted_at")
                        and latest_recorded_action in {"retake", "retry_full"}):
                    _mark_timed_course_retry_closed(item)
                continue
            verdict_kwargs = dict(
                user_id=user_id, bank_id=bank_id,
                session_ids=[row["id"] for row in verdict_sessions],
                assignment_item_id=item["id"], timed_out=True,
            )
            verdict_kwargs["_allow_reaper_finalize"] = True
            verdict = course_verdict(**verdict_kwargs)
            if verdict.get("already_passed") or verdict.get("superseded"):
                continue
            result["finalized"] += 1
        except Exception as exc:  # noqa: BLE001
            result["failed"] += 1
            logger.warning(
                "[course-timer-reaper] finalize failed item=%s: %s", item.get("id"), exc,
            )
    return result
