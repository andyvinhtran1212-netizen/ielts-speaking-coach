"""services/quiz_service/__init__.py — Quick-Check player read/write paths (Pha 2).

Serves a published bank (META + questions WITH answers — client grades instant,
QĐ-5) to authenticated students, and persists progress (sessions / attempts /
word_stats). The Adaptive Mastery loop runs in the browser; this layer just
stores what the client reports + reads carry-over for resume.

Ownership: every write verifies the session belongs to the caller (the backend
writes via service-role supabase_admin, so it must enforce user scoping in code).

Package seam (BACKENDSPLIT-0076): the former single file is split into
contiguous blocks (``_common`` so far, listed in ``_SUBMODULES``). Every name
of a submodule is re-exported here as the same object, and ``_SeamModule``
copies a ``setattr`` on this package down to every submodule that binds the
name, so ``monkeypatch.setattr(services.quiz_service, ...)`` / ``mock.patch(
"services.quiz_service.X")`` keep reaching moved code. Tests patch this
package, never a submodule. See specs/0076-backend-module-split/plan.md.
"""

from __future__ import annotations

import sys as _sys
import types as _types

import asyncio
import hashlib
import logging
import re
import traceback
import unicodedata
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

from config import settings
from services.maintenance_guard import block_new_work, block_new_work_unless_resuming
from services import course_writing_grader
from services import sentence_lab_grader
from services.class_assignment_service import (
    assignment_timer_state,
    is_accepting_submissions,
    is_assignment_open,
    _at,
    item_submission_patch,
    mark_item_submitted,
)
from services.class_archive_service import (
    COHORT_ARCHIVED_CODE, cohort_archived_error, is_cohort_archived,
)
from services.class_membership_service import active_cohort_ids_for_student

from database import supabase_admin
from services import grammar_quiz_session
from services.grammar_quiz_resolution import current_banks
from services.quiz_bank_cache import VersionedContentCache


def _reexport(sub):
    g = globals()
    for name, value in vars(sub).items():
        if name.startswith("__") or name == "annotations":
            continue
        if name in g and g[name] is not value:
            raise ImportError(f"services.quiz_service: {sub.__name__}.{name} shadows a different object")
        g[name] = value

from . import _common
from ._common import *  # noqa: F401,F403 — _reexport below also brings names starting with "_"
_reexport(_common)


def quiz_write_health() -> dict:
    """Probe that the exact upserts log_progress performs are usable — both that
    PostgREST recognizes the ON CONFLICT unique constraints (migration 119) AND that
    every column log_progress writes EXISTS in the table.

    Two failure modes this guards against, both of which 500 /progress while plain
    reads keep working (so a naive liveness check misses them):
      1. Constraint not in PostgREST's schema cache → "no unique or exclusion
         constraint matching the ON CONFLICT specification" (needs NOTIFY pgrst).
      2. A column log_progress writes is MISSING (a manual migration's ADD COLUMN
         wasn't applied to this env) → "column ... does not exist". The probe rows
         below deliberately carry the FULL column set log_progress sends — an earlier
         minimal probe wrote only {user_id,bank_id,item_key,status}, so a missing
         provisional_skill/production_done/credit_count column reported HEALTHY while
         real progress-saving 500'd.

    Non-destructive: probes with BOGUS foreign keys. Postgres validates ON CONFLICT
    + column existence at PLAN time (before row execution):
      - constraint/column problem → planning error (not a FK error)  → unhealthy
      - all good                   → plan OK, then FK violation on the bogus row → healthy
    The bogus row is never written (FK rejects it), so nothing to clean up."""
    bogus = str(uuid.uuid4())

    def _probe(table: str, on_conflict: str, row: dict) -> dict:
        try:
            supabase_admin.table(table).upsert(
                [row], on_conflict=on_conflict, ignore_duplicates=True
            ).execute()
            # Unexpected: the bogus row was ACCEPTED (FK not enforced?). on_conflict
            # resolved, but this is anomalous — flag unhealthy + clean up the sentinel.
            try:
                supabase_admin.table(table).delete().eq("item_key", "__healthcheck__").execute()
            except Exception:  # noqa: BLE001
                pass
            return {"ok": False, "note": "unexpected: bogus row was written (FK not enforced?) — investigate"}
        except Exception as exc:  # noqa: BLE001
            msg = str(exc).lower()
            # HEALTHY *only* on the EXPECTED foreign-key violation: it proves PostgREST
            # reached the DB, recognized the ON CONFLICT constraint (planned OK), and
            # only the bogus FK stopped the write. ANY other error — missing constraint
            # (42P10), expired/invalid service key, missing table/column, PostgREST 5xx,
            # network — means the real progress upsert cannot persist → UNHEALTHY.
            if "foreign key" in msg or "23503" in msg:
                return {"ok": True, "note": "on_conflict resolved (bogus row rejected by FK, as expected)"}
            missing = ("on conflict" in msg or "no unique" in msg
                       or "exclusion constraint" in msg or "42p10" in msg)
            note = ("ON CONFLICT constraint MISSING — run NOTIFY pgrst, 'reload schema'"
                    if missing else "write path unhealthy (auth / missing table-column / PostgREST / network?)")
            return {"ok": False, "note": note, "err": str(exc)[:200]}

    # Rows carry the SAME columns log_progress writes (representative values), so a
    # missing column surfaces here instead of only in production.
    attempt_row = {
        "client_id": str(uuid.uuid4()), "item_key": "__healthcheck__", "qid": "__hc__",
        "skill": "meaning", "type": "mcq", "subtype": None, "is_correct": True,
        "answer_given": "x", "response_time_ms": 0, "attempt_no": 1,
        "user_id": bogus, "session_id": bogus, "bank_id": bogus,
    }
    word_stat_row = {
        "user_id": bogus, "bank_id": bogus, "last_session_id": bogus,
        "item_key": "__healthcheck__", "correct_count": 0, "wrong_count": 0,
        "first_try_correct": None, "attempts_to_master": None, "status": "testing",
        "is_difficult": False, "skills_passed": [], "provisional_skill": None,
        "production_done": False, "credit_count": 0, "updated_at": _now(),
    }
    checks = {
        "quiz_attempts.client_id": _probe("quiz_attempts", "client_id", attempt_row),
        "quiz_word_stats.user_bank_item": _probe(
            "quiz_word_stats", "user_id,bank_id,item_key", word_stat_row),
    }
    return {"ok": all(c["ok"] for c in checks.values()), "checks": checks}


from . import read_play
from .read_play import *  # noqa: F401,F403 — _reexport below also brings names starting with "_"
_reexport(read_play)

from . import sessions
from .sessions import *  # noqa: F401,F403 — _reexport below also brings names starting with "_"
_reexport(sessions)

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
                        assignment_item_id: str | None) -> tuple[dict, list, list]:
    """Phần đọc + kiểm của lượt viết lại (đồng bộ; chạy trong thread)."""
    bank = _bank_meta_for_review_or_404(bank_id, user_id, assignment_item_id)
    if not sentence_lab_grader.is_sentence_lab_bank(bank):
        raise HTTPException(404, "Bài này không có lượt viết lại.")
    item = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
    if not item:
        raise HTTPException(404, "Không tìm thấy bài đã nộp")
    attempt_no = course_section_attempt_no(item)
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
    return sub, items, entries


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
                                assignment_item_id: str | None = None) -> dict:
    """Lượt TỰ VIẾT LẠI của kho viết câu Course 5 — một lần cho mỗi lượt nộp.

    `answers` rỗng là hợp lệ: học viên chốt mà không viết lại câu nào (vd. mọi
    câu đã đạt) và mở đáp án tham khảo. Không đổi điểm, không đổi sổ lớp.
    """
    sub, items, entries = await asyncio.to_thread(
        _lab_revise_prepare, user_id=user_id, bank_id=bank_id, answers=answers,
        assignment_item_id=assignment_item_id)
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
                "message": "Bộ chấm chưa đọc được đủ các câu viết lại. Bài vẫn "
                           "còn nguyên — bấm Gửi lại sau ít phút.",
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
                              assignment_item_id: str | None = None) -> dict:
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


async def submit_course_writing(*, user_id: str, bank_id: str,
                                answers: dict, duration_sec: int = 0,
                                assignment_item_id: str | None = None) -> dict:
    """Nộp CẢ CỤM tự luận, chấm một lượt, ghi một lần trong full attempt.

    MỘT LƯỢT DUY NHẤT TRONG MỖI FULL ATTEMPT. Ràng buộc thật nằm ở
    `UNIQUE (class_assignment_item_id, attempt_no)` của migration 230 — kiểm ở
    đây chỉ để trả về một câu đọc được thay vì lỗi 500 của cơ sở dữ liệu; hai
    lượt bấm song song thì lượt thua va khoá và cũng được kể lại đúng như vậy.

    ĐỦ CÂU MỚI NHẬN. Thiếu một câu là 422 kèm danh sách còn thiếu — trang giữ
    bản nháp và chờ, chứ không tiêu mất lượt chấm duy nhất cho một bài dở dang.
    """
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

    # Kiểm SỚM, trước khi tốn một lượt gọi model.
    try:
        all_submissions = (supabase_admin.table("course_writing_submissions")
                   .select("id, items, graded_at, attempt_no")
                   .eq("class_assignment_item_id", item["id"])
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
            raise HTTPException(409, "Phần tự luận chỉ nộp được một lần.")

    # `explain` (đáp án mẫu) vào BẢN CHỤP luôn. Đọc nó từ đề hiện hành lúc hiện
    # kết quả thì đề soạn lại sẽ ghép bài cũ với đáp án mẫu của một đề khác, còn
    # đổi mã câu thì đáp án mẫu biến mất (codex #935).
    items = [{"qid": q["qid"], "prompt": q.get("prompt") or "",
              "explain": q.get("explain") or "",
              "answer": str(answers.get(q["qid"]) or "").strip()} for q in qs]
    if lab:
        # Kho viết câu Course 5: chấm theo khóa chấm riêng, chế độ coach (gợi ý
        # tự sửa, chưa lộ câu sửa). 12 câu → 2 lượt gọi model.
        sentence_lab_grader.ensure_enabled()
        async with sentence_lab_grader.single_flight(user_id):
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
                     "item=%s model=%s unresolved=%s", item["id"], model_name,
                     sum(g.get("ok") is None for g in graded))
        raise HTTPException(503, {
            "message": "Bộ chấm chưa đọc được đủ mọi câu nên chưa chốt bài của "
                       "em. Bài vẫn còn nguyên — bấm Nộp lại sau ít phút.",
            "grader_down": True,
        })

    row = {
        "bank_id": bank_id, "user_id": user_id,
        "class_assignment_item_id": item["id"],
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
    try:
        result["course"] = refresh_course_completion(
            user_id=user_id, bank_id=bank_id, item_id=item["id"],
            assignment_id=item.get("assignment_id"),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] writing completion refresh failed item=%s: %s",
                       item.get("id"), exc)
        result["completion_pending"] = True
    return result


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
        if item.get("passed_at"):
            raise HTTPException(409, "Bài này đã đạt, không cần mở lượt làm lại.")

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
    if not session_ids or len(session_ids) > 40:
        raise HTTPException(422, "session_ids phải có 1–40 phiên")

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
        qrows = (supabase_admin.table("quiz_questions")
                 .select("qid, answer, type, counts_toward_mastery")
                 .eq("bank_id", bank_id).limit(2000).execute().data) or []

        # Lượt làm ĐÃ LƯU của các phiên được nêu tên. Phân trang tường minh:
        # PostgREST cắt 1000 dòng im lặng (lớp lỗi tái diễn — xem bộ nhớ dự án),
        # và một lịch sử làm-lại dài hoàn toàn có thể vượt.
        att, off = [], 0
        while True:
            page = (supabase_admin.table("quiz_attempts")
                    .select("session_id, qid, answer_given, created_at")
                    .in_("session_id", session_ids)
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
    timer = assignment_timer_state(cur, assignment)
    if timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    if cur.get("passed_at") and (timed_out or timer.get("is_timed")):
        # A timed pass is immutable for every writer.  Another on-time tab may
        # still post a lower completed session set after the winning pass; it
        # must not append history or replace the admin's latest percentage.
        return _course_terminal_pass_payload(cur, cfg)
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
        return payload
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
        return _course_terminal_pass_payload(cur, cfg)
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
            return _course_terminal_pass_payload(cur, cfg)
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
            return _course_terminal_completed_payload(cur, cfg)
        if existing_attempt is None and prior_action == "timed_out":
            # A timeout is terminal. If another browser/reaper wins the CAS
            # with a different expired session set, return that canonical
            # verdict instead of appending a second timeout and replacing the
            # latest score/history.
            return _course_terminal_timeout_payload(cur, cfg)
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
    return payload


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
        return {**result, "failed": 1}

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
        return {**result, "failed": 1}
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
        return {**result, "failed": 1}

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


# ── Analytics (Pha 5a) ───────────────────────────────────────────────

# Hai giới hạn KHÁC NHAU và cần cả hai: `_REPORT_PAGE` chặn số dòng trả về
# (PostgREST cắt ở 1000 và không báo gì), `_REPORT_IDS` chặn số id gửi đi trong
# `in.(...)` — một lớp làm bài mỗi ngày tích đủ phiên để chuỗi truy vấn thành
# hàng chục KB rồi mặt đọc 500 thay vì hiện được gì.
# Quá ngưỡng này trên MỘT câu trắc nghiệm thì gần như chắc chắn học viên đã rời
# máy, không phải đang nghĩ. Xem ghi chú ở `course_answer_report.totals`.
IDLE_CUTOFF_SEC = 180

def _course_review_gate(
    bank_id: str, user_id: str, assignment_item_id: str | None = None,
) -> dict | None:
    """None = cho xem. Ngược lại trả phần thân nói VÌ SAO chưa cho.

    Đọc hỏng thì CHO XEM: đây là màn ôn tập, và chặn một em đã đạt khỏi bài của
    chính em ấy vì một lượt đọc phụ trợ là cái giá đắt hơn. Rủi ro ngược lại chỉ
    xảy ra khi cơ sở dữ liệu đang lỗi, và lúc ấy em ấy cũng không làm bài được.
    """
    item = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
    if not item:
        return None          # không phải bài giao theo lớp: giữ nguyên như cũ
    item_assignment = {"content_config": item.get("content_config") or {}}
    single_attempt = (
        course_completion_mode(item_assignment) == COURSE_COMPLETION_SINGLE_ATTEMPT
    )
    try:
        row = (supabase_admin.table("class_assignment_items")
               .select("passed_at, submitted_at, mastery")
               .eq("id", item["id"]).limit(1).execute().data) or []
        if row and row[0].get("passed_at"):
            return None
        asg = (supabase_admin.table("class_assignments")
               .select("id, content_config")
               .eq("id", item["assignment_id"]).limit(1).execute().data) or []
        assignment = asg[0] if asg else item_assignment
        threshold = mastery_config(assignment)["pass_pct"]
        if course_completion_mode(assignment) == COURSE_COMPLETION_SINGLE_ATTEMPT:
            attempts = ((row[0].get("mastery") or {}).get("attempts") or []) if row else []
            action = _recorded_next_action(
                attempts[-1] if attempts else None, threshold,
            )
            if row and row[0].get("submitted_at") and action == "completed":
                return None
            return {"locked": True, "sealed": True, "threshold": None}
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] review gate read failed bank=%s: %s", bank_id, exc)
        return ({"locked": True, "sealed": True, "threshold": None}
                if single_attempt else None)
    return {"locked": True, "threshold": threshold}


def course_answer_report(*, user_id: str, bank_id: str,
                         assignment_id: str | None = None,
                         assignment_item_id: str | None = None) -> dict:
    """Bài làm CHI TIẾT của một học viên: câu nào đúng, câu nào sai, em chọn gì,
    đáp án là gì, và vì sao phương án em chọn sai.

    Dùng chung cho HAI mặt đọc — của học viên (xem lại bài mình) và của giáo
    viên (xem bài một em). Một bộ dựng cho hai nơi, vì hai bộ dựng cho cùng một
    nội dung là hai chỗ để trôi khỏi nhau.

    Chỉ lấy lượt làm của lượt CHÍNH (`kind='run'`) thuộc đúng bài giao: phiên
    kiểm tra lại bốc mẫu ngẫu nhiên và trộn đáp án, trộn nó vào đây thì cùng một
    câu hiện hai lần với hai chỉ số phương án khác nhau.

    Với mỗi câu chỉ giữ lượt làm ĐẦU TIÊN. Học viên chỉ trả lời được một lần mỗi
    câu trong một chặng, nhưng làm lại chặng (đóng tab giữa chừng) sinh ra lượt
    thứ hai — và cái giáo viên muốn đọc là lần em ấy thật sự nghĩ.
    """
    out: dict = {"questions": [], "totals": {}, "history": [], "summary": {},
                 "stale": False}
    threshold = PASS_PCT_DEFAULT
    completion_mode = COURSE_COMPLETION_MASTERY

    # ── CỔNG HAI MỨC ────────────────────────────────────────────────────────
    #
    # Màn này trả về HAI thứ khác hẳn nhau về mức nhạy cảm:
    #
    #   · TRỤC YẾU  — "em sai 6/8 câu ở trục chia động từ". Không lộ đáp án nào,
    #     và đây đúng là thứ giúp em ấy ôn cho kỳ kiểm tra lại.
    #   · TỪNG CÂU  — đề bài, em chọn gì, ĐÁP ÁN ĐÚNG là gì, lời giải, dọn sẵn
    #     thành một bảng đọc trong ba giây.
    #
    # ĐỪNG NHẦM ĐÂY LÀ MỘT CỔNG BẢO MẬT CHO CHẾ ĐỘ MASTERY. Đường phát đề ở
    # chế độ ấy vẫn gửi đáp án để phản hồi tức thì từng câu. Riêng bài
    # ``single_attempt`` đã cắt key khỏi payload và chấm phía server, rồi chỉ mở
    # báo cáo này sau khi biên nhận nộp bài đã được ghi.
    #
    # Nên chưa đạt thì mở mức một, khoá mức hai. Bản trước khoá cả hai, và đánh
    # đổi ấy sai chiều: em CHƯA đạt mới là em cần biết mình yếu chỗ nào nhất.
    #
    # Cắt ở ĐÂY, không phải ở trang: giấu bằng CSS thì mở tab Network là đọc
    # được, và lượt viết chỉ có MỘT.
    #
    # Ngưỡng do giáo viên đặt (`mastery_config`), không phải hằng số ở đây.
    # Chỉ áp cho đường của HỌC VIÊN — giáo viên chấm bài, không làm bài.
    locked = (_course_review_gate(bank_id, user_id, assignment_item_id)
              if not assignment_id else None)
    if locked and locked.get("sealed"):
        out["locked"] = True
        out["sealed"] = True
        out["summary"] = {
            "completion_mode": COURSE_COMPLETION_SINGLE_ATTEMPT,
            "latest_action": None,
        }
        return out

    # Phiên thuộc đúng bài giao. Không nêu bài giao thì lấy mục còn hiệu lực của
    # chính em ấy — đường của học viên tự xem lại bài mình.
    #
    # NÊU bài giao = đường của GIÁO VIÊN, và đường ấy KHÔNG đi qua cổng học
    # viên: cổng ấy đòi bài còn mở và còn hạn, nên mở "Bài từng em" cho một bài
    # đã quá hạn hay đã đóng sẽ nhận 404 — đúng lúc giáo viên cần đọc nhất
    # (codex cục bộ 06/08). Quyền đã kiểm ở tầng tuyến (require_admin).
    bank = ({} if assignment_id else _bank_meta_for_review_or_404(bank_id, user_id))
    if assignment_id:
        try:
            rows = (supabase_admin.table("quiz_banks").select("id, title")
                    .eq("id", bank_id).limit(1).execute().data) or []
            assignment_rows = (supabase_admin.table("class_assignments")
                               .select("id, content_config").eq("id", assignment_id)
                               .limit(1).execute().data) or []
            if assignment_rows:
                threshold = mastery_config(assignment_rows[0])["pass_pct"]
                completion_mode = course_completion_mode(assignment_rows[0])
        except Exception as exc:  # noqa: BLE001
            # Chỉ mất TÊN bộ đề, không mất bài làm — nhưng vẫn phải nói ra:
            # mọi lượt đọc hỏng đều bật cờ, không có ngoại lệ "lỗi nhẹ".
            logger.warning("[quiz] answer-report bank failed: %s", exc)
            out["stale"] = True
            rows = []
        bank = rows[0] if rows else {}

    item_ids: set[str] = set()
    item_rows: list[dict] = []
    try:
        if assignment_id:
            item_rows = _report_pages(
                "class_assignment_items", "id, student_id",
                lambda q: q.eq("assignment_id", assignment_id))
            item_ids = {i["id"] for i in item_rows}
        else:
            it = _assignment_item_for_review(bank_id, user_id, assignment_item_id)
            item_ids = {it["id"]} if it else set()
            if item_ids:
                item_rows = [{"id": next(iter(item_ids)), "student_id": None}]
                completion_mode = course_completion_mode({
                    "content_config": it.get("content_config") or {},
                })
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] answer-report items failed: %s", exc)
        out["stale"] = True
        return out
    if not item_ids:
        return out

    try:
        sessions = _report_pages(
            "quiz_sessions",
            "id, user_id, kind, class_assignment_item_id, duration_sec, ended_at",
            lambda q: q.eq("bank_id", bank_id).eq("user_id", user_id))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] answer-report sessions failed: %s", exc)
        out["stale"] = True
        return out
    owned_sessions = [x for x in sessions
                      if x.get("class_assignment_item_id") in item_ids]

    # Session rows are operational history and may include abandoned work. The
    # mastery ledger is the canonical list of GRADED full runs/revisions, so the
    # learner summary comes from that ledger and only uses sessions to identify
    # the exact assignment item represented by this report.
    progress_ids = {x.get("class_assignment_item_id") for x in owned_sessions
                    if x.get("class_assignment_item_id")}
    if not progress_ids and not assignment_id:
        progress_ids = set(item_ids)
    if not progress_ids and assignment_id:
        # Bank chỉ-có-Writing không tạo quiz_session, nên session không thể chỉ
        # ra item của học viên. Nối user → student → item thay vì trả summary rỗng.
        try:
            student_rows = _report_pages(
                "students", "id", lambda q: q.eq("user_id", user_id))
            target_student_ids = {row["id"] for row in student_rows if row.get("id")}
            progress_ids = {x["id"] for x in item_rows
                            if x.get("student_id") in target_student_ids}
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] answer-report learner item failed: %s", exc)
            out["stale"] = True
    progress = None
    if progress_ids:
        try:
            progress_rows = _report_pages(
                "class_assignment_items", "id, mastery",
                lambda q: q.in_("id", list(progress_ids)))
            progress = next((x for x in progress_rows if x.get("mastery")), None)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] answer-report history item failed: %s", exc)
            out["stale"] = True
    mastery = (progress or {}).get("mastery") or {}
    try:
        threshold = int(mastery.get("threshold")
                        or ((locked or {}).get("threshold") if locked else 0)
                        or threshold)
        out["history"] = _course_attempt_history(
            mastery.get("attempts") or [], threshold)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] answer-report history failed: %s", exc)
        out["stale"] = True

    completed_history = [row for row in out["history"]
                         if row.get("completed") and row.get("pct") is not None]
    latest = completed_history[-1] if completed_history else None
    # Dựng kết luận TRƯỚC các return của đường quiz. Writing-only vẫn có mastery
    # history và quyết định đạt/fail dù hoàn toàn không có quiz_session.
    out["summary"] = {
        "completion_mode": completion_mode,
        "pass_pct": (None if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                     else threshold),
        "near_pass_pct": (None if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT
                          else near_pass_pct(threshold)),
        "latest_pct": latest.get("pct") if latest else None,
        "latest_action": latest.get("next_action") if latest else None,
        "latest_attempt_number": latest.get("number") if latest else None,
        "latest_sections": latest.get("sections") if latest else [],
        "baseline_quiz_pct": None,
        "baseline_correct": 0,
        "baseline_answered": 0,
        "baseline_total": None,
    }

    sessions = [x for x in owned_sessions if (x.get("kind") or "run") == "run"]
    if not sessions:
        return out
    sids = [x["id"] for x in sessions]

    attempts: list[dict] = []
    for i in range(0, len(sids), _REPORT_IDS):
        try:
            attempts += _report_pages(
                "quiz_attempts",
                "session_id, qid, is_correct, answer_given, response_time_ms, created_at",
                lambda q, c=sids[i:i + _REPORT_IDS]: q.in_("session_id", c))
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] answer-report attempts failed: %s", exc)
            out["stale"] = True

    first: dict[str, dict] = {}
    for a in sorted(attempts, key=lambda x: x.get("created_at") or ""):
        if a.get("qid") and a["qid"] not in first:
            first[a["qid"]] = a
    if not first:
        return out

    try:
        qs_rows = _report_pages(
            "quiz_questions",
            "qid, type, subtype, prompt, options, answer, explain, why_wrong, "
            "item_key, counts_toward_mastery, order",
            lambda q: q.eq("bank_id", bank_id), order="order")
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] answer-report questions failed: %s", exc)
        out["stale"] = True
        return out

    rows = []
    for q in qs_rows:
        a = first.get(q.get("qid"))
        if not a or not _is_course_quiz_question(q):
            continue
        opts = q.get("options") or []
        # `answer_given` là CHỈ SỐ phương án, lưu dạng chuỗi. Đổi về số để tra
        # nhãn; không đổi được thì giữ nguyên chuỗi cho người đọc tự xoay xở.
        try:
            picked = int(a.get("answer_given"))
        except (TypeError, ValueError):
            picked = None
        correct = q.get("answer") if isinstance(q.get("answer"), int) else None
        # CHẤM LẠI từ `answer_given` so với đáp án của đề, không tin cờ
        # `is_correct` do CLIENT gửi lên (`log_progress` nhận nguyên cờ ấy).
        # `course_verdict` đã tự chấm lại từ lâu vì đúng lý do này; báo cáo tin
        # cờ client thì một payload sửa tay biến câu sai thành câu đúng, giấu
        # luôn đáp án thật, và làm hỏng cả bảng của giáo viên (codex PR 952).
        #
        # Không so được (đề không phải trắc nghiệm, hoặc thiếu đáp án) thì mới
        # dùng cờ đã lưu — thà giữ nguyên còn hơn kết luận bừa.
        graded_ok = grade_attempt(a.get("answer_given"), correct)
        ok = bool(a.get("is_correct")) if graded_ok is None else graded_ok
        rows.append({
            "qid":       q.get("qid"),
            "item_key":  q.get("item_key"),
            "subtype":   q.get("subtype"),
            "prompt":    q.get("prompt"),
            "options":   opts,
            "picked":    picked,
            "picked_text": opts[picked] if (picked is not None and 0 <= picked < len(opts)) else None,
            "answer":    correct,
            "answer_text": opts[correct] if (correct is not None and 0 <= correct < len(opts)) else None,
            "is_correct": ok,
            # Vì sao phương án EM CHỌN sai — thứ có ích hơn hẳn lời giải chung.
            "why_wrong": ((q.get("why_wrong") or {}).get(str(picked))
                          if picked is not None and not ok else None),
            "explain":   q.get("explain"),
            "seconds":   (round(a["response_time_ms"] / 1000, 1)
                          if isinstance(a.get("response_time_ms"), (int, float))
                          and a["response_time_ms"] > 0 else None),
        })

    times = [r["seconds"] for r in rows if r["seconds"] is not None]
    times.sort()
    # Từ LƯỢT ĐẦU của mỗi câu — cùng tập với `rows` và với bảng lớp. Đếm mọi
    # lượt thì một chặng làm lại được tính hai lần, và `active_sec`/`idle_sec`
    # lệch khỏi chính trung vị ngay bên cạnh nó (codex PR 952).
    secs = [(a.get("response_time_ms") or 0) / 1000 for a in first.values()]
    if locked:
        # Giữ ĐÚNG những gì cần để gom trục, bỏ hết phần lộ đáp án. Danh sách
        # trường được viết THẲNG ra, không phải xoá bớt khoá: thêm một trường
        # mới ở trên mà quên xoá ở đây thì nó tự động lọt ra ngoài.
        # ĐÚNG BA trường, đủ để gom trục và không hơn. `subtype` từng nằm đây
        # nhưng hợp đồng chỉ hứa trục + đúng/sai + thời gian, và một trường thừa
        # trong danh sách giữ-lại là một trường không ai xét.
        rows = [{"item_key": r["item_key"], "is_correct": r["is_correct"],
                 "seconds": r["seconds"]}
                for r in rows]
        out["locked"] = True
        out["threshold"] = locked["threshold"]
    out["questions"] = rows
    out["totals"] = {
        "answered": len(rows),
        "correct":  sum(1 for r in rows if r["is_correct"]),
        # Trung vị, không phải trung bình: một câu bỏ dở 20 phút kéo trung bình
        # đi xa khỏi mọi câu thật.
        "median_sec": times[len(times) // 2] if times else None,
        "active_sec": round(sum(min(x, IDLE_CUTOFF_SEC) for x in secs)),
        # RỜI MÁY (ƯỚC LƯỢNG), không phải một con số đo được.
        #
        # `response_time_ms` là khoảng từ lúc câu hiện ra tới lúc bấm trả lời —
        # nó GỘP cả suy nghĩ lẫn đi pha trà, và dữ liệu không tách được hai thứ.
        # Hiệu "đồng hồ treo tường trừ thời gian trả lời" cũng không dùng được:
        # nó luôn ÂM vì thời gian trả lời đã bao trùm.
        #
        # Nên ước lượng bằng phần VƯỢT NGƯỠNG. Đo trên bank C1-B01 (277 lượt):
        # trung vị 17s, p95 98s, p99 213s, dài nhất 29 phút. Ngưỡng 180s cắt
        # đúng 1,4% số lượt nhưng chúng chiếm 18% tổng thời gian — tức là đúng
        # cái đuôi cần tách, không phải một lát cắt tuỳ tiện.
        "idle_sec":   round(sum(max(0.0, x - IDLE_CUTOFF_SEC) for x in secs)),
        "idle_cutoff_sec": IDLE_CUTOFF_SEC,
        "bank_title": bank.get("title"),
        "scope": "baseline_quiz",
    }
    # Bài một lượt chấm trên TOÀN BỘ câu trắc nghiệm có đáp án của bank — đúng
    # thước `course_verdict` dùng (`len(key)`), kể cả khi hết giờ giữa chừng.
    # Chia cho số câu đã trả lời thì em làm đúng 15/300 rồi hết giờ hiện "100%"
    # cạnh điểm chính thức 5% (PC-J373). Chế độ mastery giữ correct/answered.
    if completion_mode == COURSE_COMPLETION_SINGLE_ATTEMPT:
        baseline_total = sum(1 for q in qs_rows
                             if _is_course_quiz_question(q)
                             and q.get("answer") is not None) or None
    else:
        baseline_total = out["totals"]["answered"] or None
    baseline_pct = (round(out["totals"]["correct"] / baseline_total * 100, 1)
                    if baseline_total else None)
    out["summary"] = {**out["summary"],
        "baseline_quiz_pct": baseline_pct,
        "baseline_correct": out["totals"]["correct"],
        "baseline_answered": out["totals"]["answered"],
        "baseline_total": baseline_total,
    }
    return out


def _course_stage_count(bank_id: str) -> tuple[int, int, bool]:
    """(số CHẶNG, số câu TỰ LUẬN, đọc-được-hay-không) của một bộ đề theo buổi.

    Chặng = số câu trắc nghiệm chia 10, làm tròn lên. Cần con số này mới nói
    được "xong": không có nó thì một em làm 1/10 chặng rồi dừng vẫn đọc thành
    đã hoàn thành.

    Số câu tự luận cần cho một chuyện khác: chúng nằm NGOÀI vòng chặng, nên xong
    hết chặng vẫn CHƯA phải xong bài. Không tách ra thì một em xong 9 chặng rồi
    dừng trước phần viết trông y hệt một em đã hoàn thành — và đó đúng là điều
    đã xảy ra với em Phương Anh Nguyễn.
    """
    mcq_qids, writing, ok = _course_bank_shape(bank_id)
    if not ok:
        # Không đếm được thì trả 0, và `0` được đọc là "chưa biết": nhánh gọi
        # KHÔNG bao giờ kết luận "xong" khi chưa biết cần bao nhiêu chặng.
        # `_course_bank_shape` đã log lỗi và trả cờ đọc-được để mặt admin bật
        # `stale`, thay vì diễn giải dữ liệu thiếu như một con số thật.
        return 0, 0, False
    return -(-len(mcq_qids) // 10), writing, True


def course_attempt_report(*, bank_id: str, assignment_id: str) -> dict:
    """Học viên làm bài tập theo buổi TRONG BAO LÂU, và vướng ở đâu.

    Ba câu hỏi của giáo viên mà tới nay không mặt đọc nào trả lời được:

      · em ấy ngồi bao lâu?            → `minutes` (cộng các chặng đã chốt)
      · em ấy đang đứng ở đâu?         → `stages_done` + `state`
      · cả lớp vướng chỗ nào?          → `axes` (trục sai nhiều nhất)

    `state` phân biệt BA chuyện mà cho tới nay bị gộp thành "chưa nộp":
      'done'      xong hết các chặng
      'doing'     đang làm dở — có phiên chưa chốt CÓ BÀI
      'stalled'   mở bài rồi bỏ, không đụng tới nữa quá 24 giờ
      'untouched' chưa mở bài lần nào

    Thời gian LẤY TỪ `duration_sec` của phiên đã chốt, không phải hiệu
    `ended_at - started_at` của cả lượt: học viên đóng tab rồi mở lại hôm sau
    thì hiệu ấy là "một ngày rưỡi", một con số đúng về đồng hồ và vô nghĩa về
    việc học.

    Báo cáo neo vào MỘT BÀI GIAO, không phải vào bank: cùng một bộ đề giao được
    cho nhiều lớp, nên đọc theo bank sẽ trộn lượt làm của lớp khác vào cả bảng
    lẫn trục vướng — và bỏ sót đúng những em ĐƯỢC GIAO mà chưa mở bài lần nào,
    tức là bỏ sót đúng điều bảng này sinh ra để nói (codex PR 945).
    """
    # Read the assignment snapshot first.  It is the canonical renderer/data
    # contract frozen when the teacher issued the task; falling back to a
    # generic quiz report when this read fails would produce a plausible but
    # false "untouched" table for Advanced Vocabulary.
    out: dict = {"students": [], "axes": [], "bank_id": bank_id,
                 "stages_total": 0, "writing_total": 0, "stale": False,
                 "idle_cutoff_sec": IDLE_CUTOFF_SEC}
    try:
        assignment_rows = (supabase_admin.table("class_assignments")
                           .select("id, content_config").eq("id", assignment_id)
                           .limit(1).execute().data) or []
        assignment = assignment_rows[0] if assignment_rows else {}
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report assignment metadata failed asg=%s: %s",
                       assignment_id, exc)
        out["stale"] = True
        return out
    runtime = ((assignment.get("content_config") or {}).get("runtime") or {})

    # Dedicated self-paced lessons keep a different evidence ledger and have no
    # overall score. Adapt it to the existing admin effort table without
    # presenting its practice accuracy as a course grade.
    if runtime.get("kind") == "advanced_vocab":
        from services import advanced_vocab_service
        report = advanced_vocab_service.assignment_results(assignment_id=assignment_id)
        labels = {
            "vocabulary": "Từ vựng", "practice_1": "Luyện nhận diện",
            "practice_2": "Luyện vận dụng", "reading": "Reading",
            "controlled_rewrite": "Controlled rewrite", "listening": "Listening",
        }
        stage_total = len(labels)
        students = []
        for row in report["students"]:
            item = row["item"]
            done = ({x.get("stage") for x in row["stages"]}
                    | {x.get("section") for x in row["sections"]})
            seconds = sum(int(x.get("response_time_ms") or 0) / 1000
                          for x in row["practice_attempts"])
            seconds += sum(int(x.get("duration_sec") or 0) for x in row["sections"])
            if not any(x.get("section") == "listening" for x in row["sections"]):
                seconds += sum(int(x.get("duration_sec") or 0)
                               for x in row.get("listening_attempts") or [])
            state = ("no_account" if not row["student"].get("user_id") else
                     "done" if item.get("submitted_at") else
                     "doing" if done or row["practice_attempts"] or item.get("opened_at")
                     else "untouched")
            students.append({
                "student_id": item.get("student_id"),
                "user_id": row["student"].get("user_id"),
                "state": state, "stages_done": len(done), "stages_total": stage_total,
                "sections_done": len(done), "sections_total": stage_total,
                "missing_sections": [
                    {"key": key, "label": label} for key, label in labels.items()
                    if key not in done
                ],
                "attempts": len(row["practice_attempts"]), "combined_pct": None,
                "minutes": round(seconds / 60, 1) if seconds else 0,
            })
        return {
            "advanced_vocab": True, "students": students, "axes": [],
            "bank_id": bank_id, "stages_total": stage_total, "writing_total": 0,
            "stale": False, "score_policy": "none",
        }

    # `stale` = có ít nhất một lượt đọc hỏng, nên các con số dưới đây CÓ THỂ
    # thiếu. Im lặng ở đây là vẽ ra một báo cáo trông bình thường mà sai: lượt
    # đang làm dở đọc thành "chưa mở", và trục vướng biến mất sạch.
    required_sections: list[str] = []
    try:
        required_sections = course_required_sections(assignment, bank_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report assignment shape failed asg=%s: %s",
                       assignment_id, exc)
        out["stale"] = True

    # Sổ người nhận của CHÍNH bài giao này = danh sách học viên của báo cáo.
    try:
        items = _report_pages(
            "class_assignment_items", "id, student_id, passed_at, score, mastery",
            lambda q: q.eq("assignment_id", assignment_id),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report items failed asg=%s: %s", assignment_id, exc)
        out["stale"] = True
        return out
    item_ids = {i["id"] for i in items}
    item_of_student = {i["student_id"]: i["id"] for i in items if i.get("student_id")}
    item_row_of_student = {i["student_id"]: i for i in items if i.get("student_id")}
    if not item_ids:
        return out

    # student_id → user_id. Phiên ghi theo TÀI KHOẢN, sổ ghi theo HỌC VIÊN, nên
    # phải có cầu nối — nhưng danh tính của một DÒNG là học viên, không phải tài
    # khoản: em chưa kích hoạt có `user_id` NULL và vẫn phải có một dòng.
    sids = [i["student_id"] for i in items if i.get("student_id")]
    roster: dict[str, str | None] = {sid: None for sid in sids}
    for i in range(0, len(sids), _REPORT_IDS):
        try:
            for st in _report_pages(
                "students", "id, user_id",
                lambda q, c=sids[i:i + _REPORT_IDS]: q.in_("id", c),
            ):
                roster[st["id"]] = st.get("user_id")
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report roster failed: %s", exc)
            out["stale"] = True

    out["stages_total"], out["writing_total"], _count_ok = _course_stage_count(bank_id)
    if not _count_ok:
        out["stale"] = True

    # Ai ĐÃ NỘP phần tự luận. Đọc theo MỤC BÀI GIAO, không theo (bank, học
    # viên): giao lại cùng bộ bài là một lượt khác (mig 192).
    submitted_writing: set[str] = set()
    if out["writing_total"]:
        try:
            for w in _report_pages(
                "course_writing_submissions", "id, class_assignment_item_id",
                lambda q: q.eq("bank_id", bank_id),
            ):
                if w.get("class_assignment_item_id") in item_ids:
                    submitted_writing.add(w["class_assignment_item_id"])
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report writing failed: %s", exc)
            out["stale"] = True

    try:
        sessions = _report_pages(
            "quiz_sessions",
            "id, user_id, ended_at, started_at, duration_sec, total_questions, "
            "total_correct, accuracy, kind, class_assignment_item_id",
            lambda q: q.eq("bank_id", bank_id),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report sessions failed bank=%s: %s", bank_id, exc)
        out["stale"] = True
        sessions = []

    sessions = [x for x in sessions if (x.get("kind") or "run") == "run"]
    # Chỉ phiên thuộc ĐÚNG bài giao này. Phiên không gắn mục nào là phiên tự
    # luyện, cũng không thuộc về bảng này.
    sessions = [x for x in sessions if x.get("class_assignment_item_id") in item_ids]

    by_user: dict[str, list[dict]] = {}
    for x in sessions:
        if x.get("user_id"):
            by_user.setdefault(x["user_id"], []).append(x)

    # Phiên nào CÓ BÀI — phân biệt "đang làm dở" với "bấm vào rồi thoát ngay".
    # Tải lại trang từng đẻ ra hàng loạt phiên rỗng; đếm chúng là đang-làm-dở
    # sẽ báo cả lớp đang dở dang trong khi không ai đụng vào bài.
    open_ids = [x["id"] for x in sessions if not x.get("ended_at")]
    with_work: set[str] = set()
    slow: dict[str, list[int]] = {}
    wrong: dict[str, int] = {}
    attempted: dict[str, int] = {}
    students_by_axis: dict[str, set[str]] = {}
    affected_by_axis: dict[str, set[str]] = {}
    # Thời gian theo TỪNG HỌC VIÊN, để bảng lớp nói được "em nào chậm bất
    # thường" mà không phải mở từng báo cáo một.
    per_user_secs: dict[str, list[float]] = {}
    seen_q: set = set()
    first_by_user: dict[str, list[dict]] = {}
    sess_user = {x["id"]: x.get("user_id") for x in sessions}
    # THU hết trước, XỬ LÝ sau. Sắp trong từng lô là sai: `seen_q` dùng chung
    # cho mọi lô, nên một lượt MỚI hơn ở lô đầu chặn mất lượt CŨ hơn ở lô sau —
    # và bảng lớp cho ra con số khác báo cáo từng em (codex cục bộ 06/08).
    all_rows: list[dict] = []
    for i in range(0, len(sessions), _REPORT_IDS):
        ids = [x["id"] for x in sessions[i:i + _REPORT_IDS]]
        try:
            all_rows += _report_pages(
                "quiz_attempts",
                # `answer_given` PHẢI có mặt: `_ok()` đọc nó để tự chấm lại, và
                # thiếu nó thì mọi lượt rơi về cờ client — bản vá thành vô hiệu
                # mà không có gì đỏ (codex cục bộ 06/08).
                "session_id, item_key, qid, is_correct, answer_given, "
                "response_time_ms, created_at",
                lambda q, c=ids: q.in_("session_id", c),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report attempts failed: %s", exc)
            out["stale"] = True

    # Đáp án GỐC của đề, để tự chấm lại — cùng lý do như `course_answer_report`.
    key_of: dict[str, int] = {}
    axis_of: dict[str, str] = {}
    try:
        for q in _report_pages(
                "quiz_questions",
                "qid, answer, type, item_key, counts_toward_mastery",
                               lambda q2: q2.eq("bank_id", bank_id)):
            if not _is_course_quiz_question(q):
                continue
            if isinstance(q.get("answer"), int):
                key_of[q["qid"]] = q["answer"]
            if q.get("item_key"):
                axis_of[q["qid"]] = q["item_key"]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report answers failed: %s", exc)
        out["stale"] = True

    def _ok(a: dict) -> bool:
        """Đúng/sai TÍNH LẠI từ `answer_given`, không tin cờ client gửi.

        Dùng CHUNG `grade_attempt` với lượt xét và báo cáo cá nhân — ba nơi này
        từng chấm ba kiểu và cho ba con số cho cùng một lượt làm.
        """
        got = grade_attempt(a.get("answer_given"), key_of.get(a.get("qid")))
        return bool(a.get("is_correct")) if got is None else got

    all_rows.sort(key=lambda x: x.get("created_at") or "")
    for a in all_rows:
        if a["session_id"] in open_ids:
            with_work.add(a["session_id"])
        uid = sess_user.get(a["session_id"])
        if a.get("qid") not in key_of:
            # Attempts của section bổ trợ từng lọt qua runner cũ không phải bằng
            # chứng Grammar và không được làm phình số câu/tỷ lệ sai của admin.
            continue
        key2 = (uid, a.get("qid"))
        # LƯỢT ĐẦU của mỗi câu, giống hệt `course_answer_report`. Áp cho CẢ trục
        # sai lẫn số đúng/tổng, không chỉ cho thời gian: em làm Q1 đúng, đóng
        # tab, làm lại và trả lời Q1 sai thì hai mặt đọc phải nói cùng một điều.
        # LƯỢT ĐẦU của mỗi câu (`key2 not in seen_q`) — giống hệt
        # `course_answer_report`.
        if not uid or not a.get("qid") or key2 in seen_q:
            continue
        seen_q.add(key2)
        first_by_user.setdefault(uid, []).append(a)
        # TRỤC lấy từ ĐỀ, không lấy từ cờ client gửi lên: `log_progress` lưu
        # nguyên `item_key` client khai, nên một payload sửa tay đổi được cả
        # bảng "cả lớp vướng ở đâu" của giáo viên. Báo cáo từng em vốn đã đọc
        # từ đề — hai mặt đọc phải cùng một nguồn (codex cục bộ 06/08).
        key = axis_of.get(a.get("qid")) or a.get("item_key")
        a["is_correct"] = _ok(a)
        if key:
            attempted[key] = attempted.get(key, 0) + 1
            students_by_axis.setdefault(key, set()).add(uid)
            if not a["is_correct"]:
                wrong[key] = wrong.get(key, 0) + 1
                affected_by_axis.setdefault(key, set()).add(uid)
        ms = a.get("response_time_ms")
        if isinstance(ms, (int, float)) and ms > 0:
            if key:
                slow.setdefault(key, []).append(int(ms))
            per_user_secs.setdefault(uid, []).append(ms / 1000)

    now = datetime.now(timezone.utc)
    # MỘT DÒNG CHO MỖI HỌC VIÊN ĐƯỢC GIAO — kể cả em chưa kích hoạt tài khoản
    # (`user_id` NULL). Lọc theo `user_id` sẽ vứt các em ấy đi và bảng đếm thiếu
    # sĩ số, hoặc báo "chưa ai mở" cho một lớp toàn em chưa kích hoạt.
    lines: list[tuple[str, str | None]] = list(roster.items())
    # Phiên của một tài khoản KHÔNG còn trong sổ (em đã bị gỡ khỏi lớp sau khi
    # làm bài): vẫn hiện, vì bài ấy đã xảy ra thật.
    seen_uids = {u for u in roster.values() if u}
    lines += [(None, uid) for uid in by_user if uid not in seen_uids]

    for sid, uid in lines:
        rows = by_user.get(uid) or [] if uid else []
        done = [x for x in rows if x.get("ended_at")]
        live = [x for x in rows if not x.get("ended_at") and x["id"] in with_work]
        secs = sum(int(x.get("duration_sec") or 0) for x in done)
        # Từ LƯỢT ĐẦU của mỗi câu, không cộng tổng của các phiên: làm lại một
        # chặng khiến tổng phiên đếm câu ấy hai lần, và con số lệch khỏi báo cáo
        # từng em.
        firsts = first_by_user.get(uid) or []
        asked = len(firsts)
        right = sum(1 for a in firsts if a.get("is_correct"))
        last = max((x.get("ended_at") or x.get("started_at") or "") for x in rows) if rows else ""
        total_stages = out["stages_total"]
        wrote = (item_of_student.get(sid) in submitted_writing) if sid else False
        item_row = item_row_of_student.get(sid) or {}
        mastery_attempts = list(((item_row.get("mastery") or {}).get("attempts")) or [])
        latest_attempt = mastery_attempts[-1] if mastery_attempts else {}
        try:
            summary = course_admin_summary(
                item_row, assignment, required_sections=required_sections)
        except Exception as exc:  # noqa: BLE001
            # Một JSONB mastery hỏng chỉ làm dòng ấy không đọc được; tab tiến độ
            # của cả lớp vẫn phải mở và nói rõ dữ liệu đang stale.
            logger.warning("[quiz] attempt-report summary failed item=%s: %s",
                           item_row.get("id"), exc)
            out["stale"] = True
            summary = unavailable_course_admin_summary(
                item_row, assignment, required_sections=required_sections)
        latest_complete = bool(latest_attempt) and latest_attempt.get(
            "completed", latest_attempt.get("pct") is not None)
        if item_row.get("passed_at"):
            state = "done"
        elif latest_complete:
            state = ("done" if summary.get("state") == "completed"
                     else "needs_retry")
        elif total_stages and len(done) >= total_stages:
            # XONG CHẶNG CHƯA PHẢI XONG BÀI. Phần tự luận nằm ngoài vòng chặng,
            # nên gộp hai chuyện lại là báo với giáo viên rằng một em đã hoàn
            # thành trong khi em ấy còn mười câu chưa động tới.
            state = "completing_sections"
        elif live or done:
            # Làm xong 1/10 chặng rồi dừng KHÔNG phải là xong. Nhánh cũ gọi nó
            # là 'done' và giấu đi đúng những lượt dở dang mà bảng này sinh ra
            # để tìm (codex PR 945).
            state = "doing"
        else:
            state = "untouched"
        # Bỏ dở = có động vào nhưng im lặng quá 24 giờ. Đây là dòng giáo viên
        # cần nhìn thấy, và tới nay nó trốn trong đám "chưa nộp".
        if state == "doing" and last:
            try:
                gap = now - datetime.fromisoformat(last.replace("Z", "+00:00"))
                if gap > timedelta(hours=24):
                    state = "stalled"
            except ValueError:
                pass
        row_flags = list(summary["flags"])
        if state == "stalled":
            row_flags.append({
                "code": "course_stalled", "severity": "medium",
                "label": "Bỏ dở quá 24 giờ",
                "why": "Học viên đã có câu trả lời nhưng không tiếp tục trong hơn 24 giờ.",
                "action": "Mở tiến độ, xác nhận phần đang dở rồi nhắc học viên tiếp tục.",
            })
        mine = sorted(per_user_secs.get(uid) or []) if uid else []
        out["students"].append({
            "student_id":  sid,
            "user_id":     uid,
            # Trung vị giây/câu và ước lượng thời gian rời máy — xem ghi chú ở
            # `course_answer_report.totals` về vì sao là ƯỚC LƯỢNG.
            "median_sec":  round(mine[len(mine) // 2], 1) if mine else None,
            "idle_sec":    round(sum(max(0.0, x - IDLE_CUTOFF_SEC) for x in mine)) if mine else 0,
            "state":       state,
            "wrote":       wrote,
            "stages_done": len(done),
            "minutes":     round(secs / 60, 1),
            "questions":   asked,
            "correct":     right,
            "accuracy":    round(right / asked, 3) if asked else None,
            "last_at":     last or None,
            "attempts":    summary["attempts"],
            "combined_pct": summary["latest_pct"],
            "next_action": summary["next_action"],
            "pass_pct": summary["pass_pct"],
            "near_pass_pct": summary["near_pass_pct"],
            "sections_done": summary["sections_done"],
            "sections_total": summary["sections_total"],
            "section_results": summary["section_results"],
            "missing_sections": summary["missing_sections"],
            "flags": row_flags,
            "attempt_minutes": summary["attempt_minutes"],
            "current_attempt_minutes": summary["current_attempt_minutes"],
        })

    # Việc cần làm lên đầu: bỏ dở trước, rồi tới xong-chặng-chưa-nộp-viết.
    _ORDER = {"stalled": 0, "needs_retry": 1, "completing_sections": 2,
              "doing": 3, "untouched": 4, "done": 5}
    out["students"].sort(key=lambda r: (_ORDER.get(r["state"], 9), -r["stages_done"]))

    # Trục vướng nhất của CẢ LỚP: nhiều lỗi sai, và tốn thời gian.
    axes = []
    for key, n_attempted in attempted.items():
        n_wrong = wrong.get(key, 0)
        if not n_wrong:
            continue
        times = sorted(slow.get(key) or [])
        med = times[len(times) // 2] if times else None
        student_sample = len(students_by_axis.get(key) or set())
        affected_students = len(affected_by_axis.get(key) or set())
        axes.append({
            "axis": key,
            "wrong": n_wrong,
            "attempted": n_attempted,
            "wrong_rate": round(n_wrong / n_attempted, 3) if n_attempted else None,
            "affected_students": affected_students,
            "student_sample": student_sample,
            "affected_rate": (round(affected_students / student_sample, 3)
                              if student_sample else None),
            "median_sec": round(med / 1000, 1) if med else None,
            "scope": "first_attempt",
            # Ba học viên là mẫu tối thiểu để xếp một misconception như tín hiệu
            # cấp LỚP. Lớp nhỏ vẫn thấy dữ liệu, nhưng nó nằm sau mẫu đủ lớn và UI
            # nói rõ chỉ nên tham khảo thay vì biến 1/1 thành kết luận rộng.
            "sample_low": student_sample < 3,
        })
    axes.sort(key=lambda a: (a["sample_low"], -(a["affected_rate"] or 0),
                             -(a["wrong_rate"] or 0), -a["wrong"]))
    out["axes"] = axes[:15]
    return out


def bank_analytics(bank_id: str) -> dict:
    """Class-wide "từ dễ sai" for a bank: per-item + per-skill error rates (via
    the mig-121 RPCs) + a session count. Admin-only."""
    try:
        items = supabase_admin.rpc(
            "quiz_item_error_rates", {"p_bank_id": bank_id}).execute().data or []
        skills = supabase_admin.rpc(
            "quiz_skill_error_rates", {"p_bank_id": bank_id}).execute().data or []
        sc = (
            supabase_admin.table("quiz_sessions")
            .select("id", count="exact").eq("bank_id", bank_id).execute()
        )
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] bank analytics failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn thống kê. Vui lòng thử lại.") from None
    session_count = sc.count if sc.count is not None else len(sc.data or [])
    return {"items": items, "skills": skills, "session_count": session_count}


def admin_student_rollup(skill_area: str = "vocab") -> dict:
    """Admin observation of learners' practice for one skill_area: an {overview,
    students} payload. Per-learner rows come from the mig-123 RPC (page-safe SQL
    aggregate); identities (name/email) are resolved in one batched users read.
    The overview totals are derived from the same rows — accuracy is weighted by
    session count so a one-session learner doesn't skew the class average."""
    try:
        rows = supabase_admin.rpc(
            "quiz_admin_student_rollup", {"p_skill_area": skill_area}).execute().data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] admin student rollup failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn tổng hợp học viên. Vui lòng thử lại.") from None

    uids = [r["user_id"] for r in rows if r.get("user_id")]
    users: dict[str, dict] = {}
    if uids:
        try:
            ur = (
                supabase_admin.table("users")
                .select("id, email, display_name").in_("id", uids).execute()
            ).data or []
            users = {u["id"]: u for u in ur}
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] admin student rollup users failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi truy vấn học viên. Vui lòng thử lại.") from None

    students = []
    for r in rows:
        uid = r.get("user_id")
        u = users.get(uid, {})
        acc = r.get("avg_accuracy")
        students.append({
            "user_id": uid,
            "name": u.get("display_name") or "",
            "email": u.get("email") or "",
            "sessions": int(r.get("sessions") or 0),
            "graded_sessions": int(r.get("graded_sessions") or 0),
            "time_sec": int(r.get("total_time_sec") or 0),
            "avg_accuracy": float(acc) if acc is not None else None,
            "words_mastered": int(r.get("words_mastered") or 0),
            "last_active": r.get("last_active"),
        })

    # Weight the class average by GRADED sessions, not started ones: a learner's
    # avg_accuracy excludes their NULL-accuracy (unanswered) sessions, so weighting
    # by total sessions would overweight someone with many abandoned/empty sessions.
    acc_num = sum((s["avg_accuracy"] or 0) * s["graded_sessions"]
                  for s in students if s["avg_accuracy"] is not None)
    acc_den = sum(s["graded_sessions"] for s in students if s["avg_accuracy"] is not None)
    overview = {
        "active_learners": len(students),
        "total_sessions": sum(s["sessions"] for s in students),
        "total_time_sec": sum(s["time_sec"] for s in students),
        "total_words_mastered": sum(s["words_mastered"] for s in students),
        "avg_accuracy": (acc_num / acc_den) if acc_den else None,
    }
    return {"overview": overview, "students": students}


def admin_student_detail(user_id: str, skill_area: str = "vocab") -> dict:
    """One learner's practice detail for the admin drill-down: their per-bank
    progress + recent sessions (reuses the student's own progress view) plus the
    resolved identity so the panel can title itself.

    SCOPED to skill_area: the vocab report must not leak a learner's grammar bank
    progress / grammar sessions into the vocabulary modal. Per-bank progress carries
    skill_area, so it's filtered directly; recent sessions are re-queried scoped by
    the skill's bank_ids BEFORE the 20-row cap (reusing student_progress()'s already
    capped-across-all-skills list would hide vocab practice behind newer grammar
    sessions, and code-matching would leak when two skills' banks share a code)."""
    prog = student_progress(user_id)
    banks = [b for b in prog.get("banks", []) if (b.get("skill_area") or "") == skill_area]

    # FAIL CLOSED: a scoping-lookup error raises 500 rather than falling through
    # with unscoped sessions — the endpoint promises skill-scoped detail, so it must
    # never show another skill's sessions on a transient DB/permission error.
    try:
        bank_ids = [r["id"] for r in (
            supabase_admin.table("quiz_banks").select("id")
            .eq("skill_area", skill_area).execute()
        ).data or [] if r.get("id")]
        sessions: list[dict] = []
        if bank_ids:
            sessions = (
                supabase_admin.table("quiz_sessions")
                .select("code, accuracy, words_mastered, total_questions, "
                        "total_correct, duration_sec, ended_at, ended_by")
                .eq("user_id", user_id).in_("bank_id", bank_ids)
                .order("started_at", desc=True).limit(20).execute()
            ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] admin student detail sessions failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn phiên của học viên. Vui lòng thử lại.") from None

    info: dict = {}
    try:
        u = (
            supabase_admin.table("users")
            .select("id, email, display_name").eq("id", user_id).limit(1).execute()
        ).data
        if u:
            info = u[0]
    except Exception:  # noqa: BLE001 — identity is best-effort; progress already loaded
        info = {}
    return {
        "user": {"user_id": user_id, "name": info.get("display_name") or "",
                 "email": info.get("email") or ""},
        "banks": banks,
        "recent_sessions": sessions,
    }


_WORD_STAT_PAGE = 1000


def mastered_item_keys(sb, user_id: str, bank_ids: list[str]) -> set[str]:
    """DISTINCT lowercased item_keys this learner has mastered across `bank_ids`.

    Distinct, not summed: 28 words live in two lessons each, so adding the
    per-bank counts reports more words than the learner actually knows. Both the
    Vocabulary hub tile and the stats-page header read this, so the two screens
    can't disagree (they did: 141 vs 136 for the same learner).

    Takes `sb` rather than reaching for the module-global client, because the home
    aggregator is handed its own client (and a fake one in tests). Paged — a
    learner several lessons in can exceed the PostgREST page cap.
    """
    if not bank_ids:
        return set()
    out: set[str] = set()
    start = 0
    while True:
        rows = (
            sb.table("quiz_word_stats").select("item_key")
            .eq("user_id", user_id).eq("status", "mastered").in_("bank_id", bank_ids)
            .order("item_key").range(start, start + _WORD_STAT_PAGE - 1).execute()
        ).data or []
        for r in rows:
            key = (r.get("item_key") or "").strip().lower()
            if key:
                out.add(key)
        if len(rows) < _WORD_STAT_PAGE:
            return out
        start += _WORD_STAT_PAGE


def _bank_ids_for_skill(skill_area: str | None) -> list[str] | None:
    """Bank ids for one skill_area, or None meaning "every bank" (no filter).

    FAILS CLOSED: a lookup error raises rather than silently degrading to an
    unscoped read — a vocabulary surface must never fall back to showing the
    learner's grammar practice.
    """
    if not skill_area:
        return None
    try:
        rows = (
            supabase_admin.table("quiz_banks").select("id")
            .eq("skill_area", skill_area).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] banks for skill failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi theo kỹ năng. Vui lòng thử lại.") from None
    return [r["id"] for r in rows if r.get("id")]


def _display_answer(question: dict, raw) -> str:
    """Render a stored `answer_given` / the question's own answer as the learner
    saw it. quiz_attempts stores the ORIGINAL option index for choice/syllable
    (the player grades by index), so a bare echo would show "2" instead of the
    option text."""
    if raw is None:
        return ""
    inp = question.get("input")
    if inp in ("choice", "syllable"):
        pool = question.get("options") if inp == "choice" else question.get("segments")
        pool = pool or []
        try:
            i = int(str(raw).strip())
        except (TypeError, ValueError):
            return str(raw)
        return str(pool[i]) if 0 <= i < len(pool) else str(raw)
    if inp == "boolean":
        return "Đúng" if str(raw).strip().lower() in ("true", "1") else "Sai"
    return str(raw)


def _correct_answer_text(question: dict) -> str:
    inp, ans = question.get("input"), question.get("answer")
    if inp == "choice":
        opts = question.get("options") or []
        return str(opts[ans]) if isinstance(ans, int) and 0 <= ans < len(opts) else ""
    if inp == "syllable":
        segs = question.get("segments") or []
        return str(segs[ans]) if isinstance(ans, int) and 0 <= ans < len(segs) else ""
    if inp == "boolean":
        return "Đúng" if (ans == 1 or ans is True) else "Sai"
    if inp == "text":
        accept = question.get("accept") or []
        return str(accept[0]) if accept else ""
    return ""


_MISTAKE_ATTEMPT_CAP = 400      # newest wrong answers scanned
_MISTAKE_ITEM_CAP = 60          # words shown

# `{{audio}}` is a PLAYER placeholder, not prompt text — the player replaces it
# with a 🔊 control. Anything else that shows a prompt to a learner must strip it
# or the raw token reaches the screen (it did, on 16 of 47 review cards). Matches
# the player's own regex, including an authored `**{{audio}}**` wrapper: stripping
# the bare token there would leave `****` behind.
_AUDIO_TOKEN_RE = re.compile(r"\s*(?:\*\*)?\{\{audio\}\}(?:\*\*)?\s*")


def _display_prompt(prompt: str | None) -> str:
    return _AUDIO_TOKEN_RE.sub(" ", str(prompt or "")).strip()


def student_mistakes(user_id: str, skill_area: str | None = None) -> dict:
    """The caller's own wrong answers, so they survive the session.

    Audit 2026-07-28 (§C2): the end-of-session "Xem lại bài làm" list lives only
    in the tab's memory (`sessionLog` in quiz.html) — leave the result screen and
    every wrong answer is gone. The data was never the problem: quiz_attempts has
    kept `qid` + `answer_given` + `is_correct` all along (6 948 rows on prod) and
    quiz_word_stats.is_difficult was true for 47% of rows. There was simply no
    read path. This is it.

    Groups the newest wrong attempts by word, then by question, and joins the
    question so the learner sees the prompt, what they answered, the right answer
    and the explanation — the same four things the in-session review shows.
    """
    bank_ids = _bank_ids_for_skill(skill_area)
    if bank_ids is not None and not bank_ids:
        return {"items": [], "total_missed_words": 0}

    try:
        q = (
            supabase_admin.table("quiz_attempts")
            .select("bank_id, session_id, item_key, qid, skill, type, "
                    "answer_given, created_at")
            .eq("user_id", user_id).eq("is_correct", False)
        )
        if bank_ids is not None:
            q = q.in_("bank_id", bank_ids)
        attempts = (
            q.order("created_at", desc=True).limit(_MISTAKE_ATTEMPT_CAP).execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] student mistakes attempts failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn câu đã trả lời sai. Vui lòng thử lại.") from None
    if not attempts:
        return {"items": [], "total_missed_words": 0}
    scanned = len(attempts)

    # Bank meta for the card headers (and to know which rows are Course).
    try:
        meta = {
            r["id"]: r for r in (
                supabase_admin.table("quiz_banks")
                .select("id, code, title, skill_area, grammar_canonical_code, "
                        "grammar_revision, grammar_is_current")
                .in_("id", list({a.get("bank_id") for a in attempts
                                 if a.get("bank_id")})).execute()
            ).data or []
        }
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] student mistakes banks failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None

    # A one-sitting Course assessment stamps server-owned `is_correct` on every
    # saved batch, before hand-in. Listing those rows here would publish the key
    # early — not only via `correct_answer`: the mere PRESENCE of a question in
    # this list says the chosen option was wrong (answer "A" everywhere, read
    # which questions show up). So the whole row stays out until hand-in.
    course_sessions = [a.get("session_id") for a in attempts
                       if (meta.get(a.get("bank_id")) or {}).get("skill_area")
                       == COURSE_AREA]
    sealed_sessions = _sealed_course_session_ids(course_sessions)
    attempts = [a for a in attempts
                if not ((meta.get(a.get("bank_id")) or {}).get("skill_area")
                        == COURSE_AREA
                        and (not a.get("session_id")
                             or str(a.get("session_id")) in sealed_sessions))]
    if not attempts:
        return {"items": [], "total_missed_words": 0}

    # Newest-first, so the FIRST attempt seen per (bank, qid) is the latest one.
    by_q: dict[tuple[str, str], dict] = {}
    for a in attempts:
        key = (a.get("bank_id"), a.get("qid"))
        if not all(key):
            continue
        slot = by_q.get(key)
        if slot is None:
            by_q[key] = {"attempt": a, "wrong_times": 1}
        else:
            slot["wrong_times"] += 1

    # Resolve the questions themselves, one read per bank.
    questions: dict[tuple[str, str], dict] = {}
    for bank_id in {k[0] for k in by_q}:
        qids = [k[1] for k in by_q if k[0] == bank_id]
        # Chunked: an in_() list goes into the QUERY STRING, so a few hundred qids
        # would build a URL long enough for PostgREST/the proxy to reject.
        for i in range(0, len(qids), 100):
            try:
                rows = (
                    supabase_admin.table("quiz_questions")
                    .select("bank_id, qid, item_key, prompt, hint, input, type, skill, "
                            "options, segments, answer, accept, explain, "
                            "grammar_article_slug")
                    .eq("bank_id", bank_id).in_("qid", qids[i:i + 100]).execute()
                ).data or []
            except Exception as exc:  # noqa: BLE001
                logger.error("[quiz] student mistakes questions failed: %s", exc, exc_info=True)
                raise HTTPException(500, "Lỗi truy vấn câu hỏi. Vui lòng thử lại.") from None
            _attach_article_urls(rows)
            for r in rows:
                questions[(r["bank_id"], r["qid"])] = r

    # Mastery state per word, so a word already fixed reads as fixed.
    stats: dict[tuple[str, str], dict] = {}
    try:
        s = (
            supabase_admin.table("quiz_word_stats")
            .select("bank_id, item_key, status, wrong_count, correct_count, is_difficult")
            .eq("user_id", user_id)
            .in_("bank_id", list({k[0] for k in by_q})).execute()
        ).data or []
        stats = {(r["bank_id"], r["item_key"]): r for r in s}
    except Exception:  # noqa: BLE001 — enrichment only; the mistakes still render
        stats = {}

    grouped: dict[tuple[str, str], dict] = {}
    for (bank_id, qid), slot in by_q.items():
        question = questions.get((bank_id, qid))
        if not question:
            bank = meta.get(bank_id, {})
            if bank.get("grammar_canonical_code") is not None:
                # Managed revisions retain their original questions. Missing
                # frozen content is unavailable history, not an empty review.
                grammar_quiz_session.is_managed(bank)
                raise grammar_quiz_session.unavailable()
            continue          # question retired since the attempt — nothing to show
        a = slot["attempt"]
        item_key = question.get("item_key") or a.get("item_key") or ""
        gkey = (bank_id, item_key)
        b = meta.get(bank_id, {})
        st = stats.get(gkey, {})
        g = grouped.setdefault(gkey, {
            "bank_id": bank_id,
            "item_key": item_key,
            "code": b.get("code"),
            "title": b.get("title"),
            "skill_area": b.get("skill_area"),
            "status": st.get("status"),
            "is_difficult": bool(st.get("is_difficult")),
            "wrong_count": int(st.get("wrong_count") or 0),
            "correct_count": int(st.get("correct_count") or 0),
            "last_wrong_at": a.get("created_at"),
            "questions": [],
        })
        if (a.get("created_at") or "") > (g["last_wrong_at"] or ""):
            g["last_wrong_at"] = a.get("created_at")
        g["questions"].append({
            "qid": qid,
            "prompt": _display_prompt(question.get("prompt")),
            "hint": question.get("hint") or "",
            "skill": question.get("skill") or a.get("skill"),
            "type": question.get("type") or a.get("type"),
            "your_answer": _display_answer(question, a.get("answer_given")),
            "correct_answer": _correct_answer_text(question),
            "explain": question.get("explain") or "",
            "article_url": question.get("article_url"),
            "wrong_times": slot["wrong_times"],
            "last_wrong_at": a.get("created_at"),
        })

    items = sorted(
        grouped.values(),
        key=lambda g: (g["last_wrong_at"] or ""),
        reverse=True,
    )
    for g in items:
        g["questions"].sort(key=lambda x: (x["last_wrong_at"] or ""), reverse=True)
    return {
        "items": items[:_MISTAKE_ITEM_CAP],
        "total_missed_words": len(items),
        "attempts_scanned": len(attempts),
        "capped": scanned >= _MISTAKE_ATTEMPT_CAP,
    }


def _sealed_course_session_ids(session_ids: list) -> set[str]:
    """Course sessions whose one-sitting assignment is not handed in yet.

    Decided per SESSION (its own assignment item), not per bank: the same bank
    can be issued twice to one learner (class transfer), and a finished copy
    must not unseal an open one. An item or assignment that cannot be read is
    treated as sealed. A session without an item predates single-attempt mode
    (migration 284 came long after items were stamped on sessions) and stays
    on the mastery contract.
    """
    ids = sorted({str(sid) for sid in session_ids if sid})
    if not ids:
        return set()

    def _rows(table: str, columns: str, values: list[str]) -> list[dict]:
        rows: list[dict] = []
        for i in range(0, len(values), 100):
            rows.extend((supabase_admin.table(table).select(columns)
                         .in_("id", values[i:i + 100]).execute().data) or [])
        return rows

    try:
        sessions = {str(r["id"]): r for r in _rows(
            "quiz_sessions", "id, class_assignment_item_id", ids)}
        item_ids = sorted({str(r["class_assignment_item_id"])
                           for r in sessions.values()
                           if r.get("class_assignment_item_id")})
        items = {str(r["id"]): r for r in _rows(
            "class_assignment_items",
            "id, assignment_id, submitted_at, mastery", item_ids)}
        assignment_ids = sorted({str(r["assignment_id"]) for r in items.values()
                                 if r.get("assignment_id")})
        assignments = {str(r["id"]): r for r in _rows(
            "class_assignments", "id, content_config", assignment_ids)}
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] sealed course sessions failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi kiểm tra trạng thái nộp bài. Vui lòng thử lại.") from None
    sealed: set[str] = set()
    for sid in ids:
        session = sessions.get(sid)
        if session is None:
            sealed.add(sid)
            continue
        item_id = session.get("class_assignment_item_id")
        if not item_id:
            continue
        item = items.get(str(item_id))
        assignment = assignments.get(str((item or {}).get("assignment_id") or ""))
        if item is None or assignment is None or single_attempt_answers_sealed(
                item, assignment):
            sealed.add(sid)
    return sealed


def student_progress(user_id: str, skill_area: str | None = None) -> dict:
    """A learner's own progress: per-bank mastered/in-progress (from word_stats)
    enriched with bank meta, plus recent sessions for an accuracy trend.

    `skill_area` scopes BOTH halves (audit 2026-07-28 §C3). Without it the vocab
    entry point — "📊 Tiến độ luyện tập" on the Vocabulary page, whose back link
    reads "← Luyện tập" — listed the learner's grammar banks and grammar sessions
    too. admin_student_detail already scoped its view; the learner's own did not.
    """
    # Aggregate per-bank in SQL (RPC) so a learner with more word_stats rows than
    # the PostgREST page cap is counted fully — a plain select would silently see
    # only the first page and undercount.
    try:
        rows = (
            supabase_admin.rpc("quiz_user_bank_progress", {"p_user_id": user_id})
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] student progress failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn tiến độ. Vui lòng thử lại.") from None

    by_bank: dict[str, dict] = {
        r["bank_id"]: {
            "mastered": int(r.get("mastered") or 0),
            "in_progress": int(r.get("in_progress") or 0),
        }
        for r in rows if r.get("bank_id")
    }

    meta: dict[str, dict] = {}
    if by_bank:
        try:
            rows = (
                supabase_admin.table("quiz_banks")
                .select("id, code, title, skill_area, words_count")
                .in_("id", list(by_bank.keys())).execute()
            ).data or []
            meta = {r["id"]: r for r in rows}
        except Exception as exc:  # noqa: BLE001
            logger.error("[quiz] student progress banks failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi truy vấn bộ câu hỏi. Vui lòng thử lại.") from None

    banks = []
    for bid, cnt in by_bank.items():
        m = meta.get(bid, {})
        if skill_area and (m.get("skill_area") or "") != skill_area:
            continue
        banks.append({
            "bank_id": bid, "code": m.get("code"), "title": m.get("title"),
            "skill_area": m.get("skill_area"), "words_count": m.get("words_count"),
            "mastered": cnt["mastered"], "in_progress": cnt["in_progress"],
        })
    banks.sort(key=lambda x: (x.get("skill_area") or "", x.get("code") or ""))

    # Sessions are scoped by the skill's bank_ids BEFORE the 20-row cap — filtering
    # an already-capped all-skills list would hide vocab practice behind newer
    # grammar sessions, and matching on `code` would leak when two skills' banks
    # share one. Same reasoning as admin_student_detail.
    scoped_bank_ids = _bank_ids_for_skill(skill_area)
    try:
        sq = (
            supabase_admin.table("quiz_sessions")
            .select("code, accuracy, words_mastered, total_questions, total_correct, "
                    "duration_sec, ended_at, ended_by")
            .eq("user_id", user_id)
        )
        if scoped_bank_ids is not None:
            sq = sq.in_("bank_id", scoped_bank_ids)
        # “Phiên gần đây” chỉ là phiên đã kết thúc. Trang mở quiz đã INSERT một
        # dòng; nếu người học đóng ngay thì ended_at=NULL và mọi ô kết quả trống.
        sessions = (sq.not_.is_("ended_at", "null")
                    .order("started_at", desc=True).limit(20).execute().data or [])
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] student progress sessions failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn phiên. Vui lòng thử lại.") from None

    # Lifetime totals for the "Thống kê của tôi" header (total practice time,
    # session count, words mastered, avg accuracy). Words-mastered is the truthful
    # cumulative count summed across banks (from the page-safe RPC above), not a
    # per-session sum. Session time/accuracy come from a lean all-sessions read;
    # a learner's session count is far below the PostgREST page cap in practice.
    try:
        aq = (
            supabase_admin.table("quiz_sessions")
            .select("duration_sec, accuracy, ended_at").eq("user_id", user_id)
        )
        if scoped_bank_ids is not None:
            aq = aq.in_("bank_id", scoped_bank_ids)
        all_sess = aq.execute().data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[quiz] student progress session totals failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi truy vấn tổng hợp phiên. Vui lòng thử lại.") from None
    # Count only FINALIZED sessions: start_session inserts a row when the quiz page
    # opens, so a learner who opens quiz.html and leaves before finish() PATCHes
    # leaves an ended_at-less row. Including it would inflate the session count with
    # zero time/accuracy. end_session always stamps ended_at (completed AND paused),
    # so ended_at present == real, finished practice.
    fin = [r for r in all_sess if r.get("ended_at")]
    accs = [r["accuracy"] for r in fin if r.get("accuracy") is not None]
    # DISTINCT words, not the sum of per-bank counts: a word that lives in two
    # lessons is one word. Summing made this header disagree with the Vocabulary
    # hub tile (141 vs 136 for the same learner) — see mastered_item_keys.
    totals = {
        "sessions": len(fin),
        "time_sec": sum(int(r.get("duration_sec") or 0) for r in fin),
        "words_mastered": len(mastered_item_keys(
            supabase_admin, user_id, [b["bank_id"] for b in banks])),
        "avg_accuracy": (sum(accs) / len(accs)) if accs else None,
    }

    return {"banks": banks, "recent_sessions": sessions, "totals": totals}


_SUBMODULES = (_common, read_play, sessions)


class _SeamModule(_types.ModuleType):
    """Patch trên services.quiz_service lan xuống mọi module con đang giữ cùng tên,
    để monkeypatch/mock.patch tiếp tục tác dụng lên mã đã dời (BACKENDSPLIT-0076 FR-002).
    Không đổi hành vi chạy thật: mã sản phẩm không setattr lên package."""

    def __setattr__(self, name, value):
        holders = [sub for sub in _SUBMODULES if name in vars(sub)]
        if holders and name not in vars(self):
            raise AttributeError(
                f"services.quiz_service.{name} is defined in {holders[0].__name__} but not re-exported")
        super().__setattr__(name, value)
        for sub in holders:
            vars(sub)[name] = value

    def __delattr__(self, name):
        holders = [sub.__name__ for sub in _SUBMODULES if name in vars(sub)]
        if holders:
            raise TypeError("cannot delete a services.quiz_service name that a submodule also binds; "
                            "patch the value instead", name, holders)
        super().__delattr__(name)


_sys.modules[__name__].__class__ = _SeamModule
