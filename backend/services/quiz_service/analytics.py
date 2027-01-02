"""Quiz and course analytics, student mistakes, and progress split out of services/quiz_service (0076 T010)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import re
from urllib.parse import quote

from fastapi import HTTPException

from database import supabase_admin
from services import grammar_quiz_session
from services.learner_text_clean import strip_trap_code

from ._common import (
    COURSE_COMPLETION_MASTERY,
    COURSE_COMPLETION_SINGLE_ATTEMPT,
    PASS_PCT_DEFAULT,
    _REPORT_IDS,
    _assignment_item_for_review,
    _course_attempt_history,
    _is_course_quiz_question,
    course_option_order,
    course_question_as_shown,
    _recorded_next_action,
    _report_pages,
    course_completion_mode,
    course_required_sections,
    course_writing_row_after_return,
    logger,
    mastery_config,
    near_pass_pct,
)
from .read_play import (
    COURSE_AREA,
    _attach_article_urls,
    _bank_meta_for_review_or_404,
    course_admin_summary,
    single_attempt_answers_sealed,
    unavailable_course_admin_summary,
)
from .grammar_labels import _grammar_item_label
from .sessions import (
    _course_bank_shape,
    _parse_answer_index,
    grade_attempt,
)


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
        # Graded on authored indexes above; shown in the learner's order below.
        order = course_option_order(q)
        if order is not None:
            q = course_question_as_shown(q)
            opts, correct = q["options"], q["answer"]
            picked = order.index(picked) if picked in order else picked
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
            "why_wrong": (
                strip_trap_code((q.get("why_wrong") or {}).get(str(picked)))
                if picked is not None and not ok else None
            ),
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
    matched_qids = {r["qid"] for r in rows}
    secs = [
        (a.get("response_time_ms") or 0) / 1000
        for qid, a in first.items()
        if qid in matched_qids
    ]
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


_UNGROUPED_LABEL = "Chưa gắn nhóm"


def _load_course_assignment_roster(assignment_id: str) -> dict:
    """Đọc người nhận bài (`class_assignment_items`) và cầu nối `student_id -> user_id`.

    Dùng chung cho `course_attempt_report` và `course_assignment_weak_groups`
    để hai mặt đọc không nhân đôi truy vấn và không lệch danh sách người nhận.
    """
    items_ok = True
    roster_ok = True
    try:
        items = _report_pages(
            "class_assignment_items", "id, student_id, passed_at, score, mastery",
            lambda q: q.eq("assignment_id", assignment_id),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report items failed asg=%s: %s", assignment_id, exc)
        return {
            "items": [],
            "item_ids": set(),
            "item_row_by_id": {},
            "item_of_student": {},
            "item_row_of_student": {},
            "sids": [],
            "roster": {},
            "items_ok": False,
            "roster_ok": False,
        }

    item_ids = {i["id"] for i in items}
    item_row_by_id = {i["id"]: i for i in items}
    item_of_student = {i["student_id"]: i["id"] for i in items if i.get("student_id")}
    item_row_of_student = {i["student_id"]: i for i in items if i.get("student_id")}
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
            roster_ok = False
    return {
        "items": items,
        "item_ids": item_ids,
        "item_row_by_id": item_row_by_id,
        "item_of_student": item_of_student,
        "item_row_of_student": item_row_of_student,
        "sids": sids,
        "roster": roster,
        "items_ok": items_ok,
        "roster_ok": roster_ok,
    }


def _load_course_first_attempts(
    *,
    bank_id: str,
    item_ids: set[str],
    include_question_details: bool = False,
    excluded_item_ids: set[str] | None = None,
    excluded_user_ids: set[str] | None = None,
) -> dict:
    """Thu và chọn lượt ĐẦU của từng `(user_id, qid)` cho một bài giao khoá.

    Giữ đủ năm điều để số không lệch khỏi `course_attempt_report`:
      1. Gom hết mọi lô rồi mới xếp theo giờ (`created_at`).
      2. Khoá lượt đầu là `(user_id, qid)`.
      3. Câu không thuộc phần trắc nghiệm bị bỏ TRƯỚC khi ghi lượt đầu.
      4. Chấm lại bằng `grade_attempt`, không tin cờ đúng/sai từ máy.
      5. Chỉ phiên `run` thuộc đúng bài giao (`class_assignment_item_id in item_ids`).

    Không sửa thẳng `is_correct` trên dòng `quiz_attempts` dùng chung.
    """
    sessions_ok = True
    attempts_ok = True
    questions_ok = True

    sessions: list[dict] = []
    if item_ids:
        try:
            sessions = _report_pages(
                "quiz_sessions",
                "id, user_id, ended_at, started_at, duration_sec, total_questions, "
                "total_correct, accuracy, kind, class_assignment_item_id",
                lambda q: q.eq("bank_id", bank_id),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report sessions failed bank=%s: %s", bank_id, exc)
            sessions_ok = False
            sessions = []

    sessions = [x for x in sessions if (x.get("kind") or "run") == "run"]
    # Chỉ phiên thuộc ĐÚNG bài giao này. Phiên không gắn mục nào là phiên tự
    # luyện, cũng không thuộc về bảng này.
    sessions = [x for x in sessions if x.get("class_assignment_item_id") in item_ids]

    open_ids = {x["id"] for x in sessions if not x.get("ended_at")}
    sess_user = {x["id"]: x.get("user_id") for x in sessions}
    sess_item = {x["id"]: x.get("class_assignment_item_id") for x in sessions}

    # THU hết trước, XỬ LÝ sau. Sắp trong từng lô là sai: `seen_q` dùng chung
    # cho mọi lô, nên một lượt MỚI hơn ở lô đầu chặn mất lượt CŨ hơn ở lô sau —
    # và bảng lớp cho ra con số khác báo cáo từng em (codex cục bộ 06/08).
    all_rows: list[dict] = []
    for i in range(0, len(sessions), _REPORT_IDS):
        ids = [x["id"] for x in sessions[i:i + _REPORT_IDS]]
        try:
            all_rows += _report_pages(
                "quiz_attempts",
                # `answer_given` PHẢI có mặt: chấm lại từ nó, và thiếu nó thì
                # mọi lượt rơi về cờ client — bản vá thành vô hiệu mà không có
                # gì đỏ (codex cục bộ 06/08).
                "session_id, item_key, qid, is_correct, answer_given, "
                "response_time_ms, created_at",
                lambda q, c=ids: q.in_("session_id", c),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report attempts failed: %s", exc)
            attempts_ok = False

    # Đáp án GỐC của đề, để tự chấm lại — cùng lý do như `course_answer_report`.
    question_cols = (
        "qid, answer, type, subtype, skill, item_key, prompt, options, "
        "explain, why_wrong, counts_toward_mastery, order"
        if include_question_details
        else "qid, answer, type, item_key, counts_toward_mastery"
    )
    key_of: dict[str, int] = {}
    axis_of: dict[str, str] = {}
    questions_by_qid: dict[str, dict] = {}
    all_bank_qids: set[str] = set()
    excluded_essay_questions = 0
    try:
        for q in _report_pages(
            "quiz_questions",
            question_cols,
            lambda q2: q2.eq("bank_id", bank_id),
        ):
            qid = q.get("qid")
            if qid:
                all_bank_qids.add(qid)
            if not _is_course_quiz_question(q):
                excluded_essay_questions += 1
                continue
            if qid:
                questions_by_qid[qid] = q
            if isinstance(q.get("answer"), int) and qid:
                key_of[qid] = q["answer"]
            if q.get("item_key") and qid:
                axis_of[qid] = q["item_key"]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[quiz] attempt-report answers failed: %s", exc)
        questions_ok = False

    def _ok(a: dict) -> bool:
        """Đúng/sai TÍNH LẠI từ `answer_given`, không tin cờ client gửi.

        Dùng CHUNG `grade_attempt` với lượt xét và báo cáo cá nhân — ba nơi này
        từng chấm ba kiểu và cho ba con số cho cùng một lượt làm.
        """
        got = grade_attempt(a.get("answer_given"), key_of.get(a.get("qid")))
        return bool(a.get("is_correct")) if got is None else got

    skip_items = excluded_item_ids or set()
    skip_users = excluded_user_ids or set()

    with_work: set[str] = set()
    seen_q: set[tuple[str, str]] = set()
    first_attempts: list[dict] = []
    dropped_qids: set[str] = set()

    all_rows.sort(key=lambda x: x.get("created_at") or "")
    for a in all_rows:
        sid = a["session_id"]
        if sid in open_ids:
            with_work.add(sid)
        uid = sess_user.get(sid)
        item_id = sess_item.get(sid)
        if item_id in skip_items or (uid and uid in skip_users):
            continue
        qid = a.get("qid")
        if qid not in key_of:
            # Attempts của section bổ trợ hoặc câu đã gỡ khỏi đề không phải
            # bằng chứng Grammar và không được ghi vào lượt đầu.
            if qid and qid not in all_bank_qids:
                dropped_qids.add(qid)
            continue
        key2 = (uid, qid)
        # LƯỢT ĐẦU của mỗi câu, giống hệt `course_answer_report`. Áp cho CẢ trục
        # sai lẫn số đúng/tổng, không chỉ cho thời gian.
        if not uid or not qid or key2 in seen_q:
            continue
        seen_q.add(key2)
        first_attempts.append({
            "attempt": a,
            "uid": uid,
            "qid": qid,
            "is_correct": _ok(a),
        })

    return {
        "sessions": sessions,
        "with_work": with_work,
        "first_attempts": first_attempts,
        "key_of": key_of,
        "axis_of": axis_of,
        "questions_by_qid": questions_by_qid,
        "dropped_qids": dropped_qids,
        "excluded_essay_questions": excluded_essay_questions,
        "sessions_ok": sessions_ok,
        "attempts_ok": attempts_ok,
        "questions_ok": questions_ok,
    }


def _weak_group_key(q: dict, by: str) -> tuple[str, bool]:
    """Return ``(group_key, is_ungrouped)`` for a course objective question.

    ``import_course_exercise_bank.py`` falls back to ``dang[0]`` when
    ``truc_nhom`` is absent, so a 1-character ``skill`` matching the first
    character of ``subtype`` is treated as "Chưa gắn nhóm".
    """
    if by == "subtype":
        subtype = str(q.get("subtype") or "").strip()
        if not subtype:
            return _UNGROUPED_LABEL, True
        return subtype, False
    skill = str(q.get("skill") or "").strip()
    subtype = str(q.get("subtype") or "").strip()
    if not skill or (subtype and len(skill) == 1 and skill == subtype[0]):
        return _UNGROUPED_LABEL, True
    return skill, False


def course_assignment_weak_groups(
    *,
    cohort_id: str,
    assignment_id: str,
    bank_id: str,
    assignment: dict,
    by: str = "skill",
) -> dict:
    """Gom lỗi sai theo nhóm ngữ pháp (`skill`) hoặc dạng câu (`subtype`).

    Khác `course_attempt_report`:
      - Trả MỌI nhóm có câu trắc nghiệm trong đề (kể cả 0 lỗi / 0 lượt), không cắt 15.
      - Bỏ học viên đã rời lớp qua `left_memberships_for_cohort`, trả kèm số em đã bỏ.
      - Dùng lại `_load_course_assignment_roster` và `_load_course_first_attempts`.
    """
    if by not in ("skill", "subtype"):
        raise ValueError("by must be 'skill' or 'subtype'")

    out: dict = {
        "cohort_id": cohort_id,
        "assignment_id": assignment_id,
        "bank_id": bank_id,
        "by": by,
        "applicable": True,
        "reason": None,
        "stale": False,
        "excluded_left_count": 0,
        "dropped": 0,
        "excluded_essay_questions": 0,
        "groups": [],
    }
    runtime = ((assignment.get("content_config") or {}).get("runtime") or {})
    if runtime.get("kind") == "advanced_vocab":
        out["applicable"] = False
        out["reason"] = "advanced_vocab"
        return out
    if assignment.get("skill") != "course" or not bank_id:
        out["applicable"] = False
        out["reason"] = "not_course"
        return out

    roster_data = _load_course_assignment_roster(assignment_id)
    items_ok = roster_data["items_ok"]
    roster_ok = roster_data["roster_ok"]
    items = roster_data["items"]
    item_ids = roster_data["item_ids"]
    sids = roster_data["sids"]
    roster = roster_data["roster"]

    left_ok = True
    excluded_student_ids: set[str] = set()
    if items_ok and sids:
        from services import class_membership_service
        try:
            left_map = class_membership_service.left_memberships_for_cohort(
                supabase_admin, cohort_id, sids,
            )
            excluded_student_ids = {str(sid) for sid in (left_map or {}).keys()}
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[quiz] weak-groups left memberships failed cohort=%s asg=%s: %s",
                cohort_id, assignment_id, exc,
            )
            left_ok = False

    excluded_item_ids = {
        i["id"] for i in items if i.get("student_id") in excluded_student_ids
    }
    excluded_user_ids = {
        roster[sid] for sid in excluded_student_ids if roster.get(sid)
    }

    loaded = _load_course_first_attempts(
        bank_id=bank_id,
        item_ids=item_ids,
        include_question_details=True,
        excluded_item_ids=excluded_item_ids,
        excluded_user_ids=excluded_user_ids,
    )
    sessions_ok = loaded["sessions_ok"]
    attempts_ok = loaded["attempts_ok"]
    questions_ok = loaded["questions_ok"]

    out["excluded_left_count"] = len(excluded_student_ids) if left_ok else None
    out["dropped"] = (
        len(loaded["dropped_qids"])
        if (items_ok and left_ok and sessions_ok and attempts_ok and questions_ok)
        else None
    )
    out["excluded_essay_questions"] = (
        loaded["excluded_essay_questions"] if questions_ok else None
    )
    out["stale"] = not (
        items_ok and roster_ok and left_ok and sessions_ok and attempts_ok and questions_ok
    )

    # Đọc hỏng thì KHÔNG trả số 0 hay suy diễn applicable=false.
    if not (items_ok and left_ok and sessions_ok and attempts_ok and questions_ok):
        return out

    key_of: dict[str, int] = loaded["key_of"]
    questions_by_qid: dict[str, dict] = loaded["questions_by_qid"]
    gradable_qids = [qid for qid in key_of if qid in questions_by_qid]
    if not gradable_qids:
        out["applicable"] = False
        out["reason"] = "no_objective_questions"
        return out

    group_meta: dict[str, dict] = {}
    q_to_group: dict[str, str] = {}
    for qid in gradable_qids:
        q = questions_by_qid[qid]
        gkey, ungrouped = _weak_group_key(q, by)
        q_to_group[qid] = gkey
        meta = group_meta.setdefault(gkey, {
            "key": gkey,
            "label": gkey,
            "ungrouped": ungrouped,
            "question_count": 0,
            "attempts": 0,
            "wrong": 0,
            "students": set(),
            "wrong_students": set(),
            "q_attempts": {},
            "q_wrong": {},
            "q_wrong_opt_students": {},
        })
        meta["question_count"] += 1

    for entry in loaded["first_attempts"]:
        qid = entry["qid"]
        uid = entry["uid"]
        a = entry["attempt"]
        is_correct = entry["is_correct"]
        gkey = q_to_group.get(qid)
        if gkey is None:
            continue
        meta = group_meta[gkey]
        meta["attempts"] += 1
        meta["students"].add(uid)
        meta["q_attempts"][qid] = meta["q_attempts"].get(qid, 0) + 1
        if not is_correct:
            meta["wrong"] += 1
            meta["wrong_students"].add(uid)
            meta["q_wrong"][qid] = meta["q_wrong"].get(qid, 0) + 1
            picked = _parse_answer_index(a.get("answer_given"))
            q = questions_by_qid[qid]
            opts = q.get("options") or []
            authored_answer = key_of.get(qid)
            if (
                picked is not None
                and isinstance(opts, list)
                and 0 <= picked < len(opts)
                and picked != authored_answer
            ):
                opt_map = meta["q_wrong_opt_students"].setdefault(qid, {})
                opt_map.setdefault(picked, set()).add(uid)

    groups_out: list[dict] = []
    for gkey, meta in group_meta.items():
        n_attempts = meta["attempts"]
        n_wrong = meta["wrong"]
        student_count = len(meta["students"])
        wrong_student_count = len(meta["wrong_students"])

        missed_qids = [qid for qid, wc in meta["q_wrong"].items() if wc > 0]
        missed_qids.sort(
            key=lambda qid: (
                -meta["q_wrong"][qid],
                -(meta["q_wrong"][qid] / meta["q_attempts"][qid] if meta["q_attempts"].get(qid) else 0.0),
                questions_by_qid[qid].get("order") if isinstance(questions_by_qid[qid].get("order"), int) else 0,
                qid,
            )
        )

        top_questions: list[dict] = []
        for qid in missed_qids[:3]:
            q = questions_by_qid[qid]
            order = course_option_order(q)
            shown = course_question_as_shown(q)
            shown_opts = shown.get("options") or []
            shown_answer = shown.get("answer")
            answer_text = (
                shown_opts[shown_answer]
                if isinstance(shown_answer, int) and 0 <= shown_answer < len(shown_opts)
                else None
            )
            top_wrong = None
            opt_counts = meta["q_wrong_opt_students"].get(qid) or {}
            if opt_counts:
                authored_idx = max(
                    opt_counts,
                    key=lambda idx: (len(opt_counts[idx]), -idx),
                )
                shown_idx = (
                    order.index(authored_idx)
                    if order is not None and authored_idx in order
                    else authored_idx
                )
                shown_why = shown.get("why_wrong")
                why_wrong_text = (
                    shown_why.get(str(shown_idx))
                    if isinstance(shown_why, dict)
                    else None
                )
                top_wrong = {
                    "option_index": shown_idx,
                    "option": (chr(ord("A") + shown_idx) if 0 <= shown_idx < 26 else str(shown_idx)),
                    "text": (shown_opts[shown_idx] if 0 <= shown_idx < len(shown_opts) else None),
                    "count": len(opt_counts[authored_idx]),
                    "why_wrong": why_wrong_text,
                }
            top_questions.append({
                "qid": qid,
                "prompt": q.get("prompt"),
                "answer": shown_answer,
                "answer_text": answer_text,
                "attempted": meta["q_attempts"].get(qid, 0),
                "wrong": meta["q_wrong"][qid],
                "explain": q.get("explain"),
                "top_wrong": top_wrong,
            })

        groups_out.append({
            "key": gkey,
            "label": meta["label"],
            "ungrouped": meta["ungrouped"],
            "question_count": meta["question_count"],
            "attempts": n_attempts,
            "wrong": n_wrong,
            "wrong_rate": round(n_wrong / n_attempts, 3) if n_attempts else None,
            "student_count": student_count,
            "wrong_student_count": wrong_student_count,
            "sample_low": student_count < 3,
            "top_questions": top_questions,
        })

    groups_out.sort(
        key=lambda g: (
            g["sample_low"],
            -(g["wrong_rate"] if g["wrong_rate"] is not None else -1.0),
            -g["wrong"],
            -g["attempts"],
            g["ungrouped"],
            g["key"],
        )
    )
    out["groups"] = groups_out
    return out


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
    roster_data = _load_course_assignment_roster(assignment_id)
    if not roster_data["items_ok"]:
        out["stale"] = True
        return out
    item_ids = roster_data["item_ids"]
    item_row_by_id = roster_data["item_row_by_id"]
    item_of_student = roster_data["item_of_student"]
    item_row_of_student = roster_data["item_row_of_student"]
    roster = roster_data["roster"]
    if not roster_data["roster_ok"]:
        out["stale"] = True
    if not item_ids:
        return out

    out["stages_total"], out["writing_total"], _count_ok = _course_stage_count(bank_id)
    if not _count_ok:
        out["stale"] = True

    # Ai ĐÃ NỘP phần tự luận. Đọc theo MỤC BÀI GIAO, không theo (bank, học
    # viên): giao lại cùng bộ bài là một lượt khác (mig 192).
    submitted_writing: set[str] = set()
    if out["writing_total"]:
        try:
            for w in _report_pages(
                "course_writing_submissions", "id, class_assignment_item_id, attempt_no",
                lambda q: q.eq("bank_id", bank_id),
            ):
                iid = w.get("class_assignment_item_id")
                if iid in item_ids and course_writing_row_after_return(w, item_row_by_id.get(iid)):
                    submitted_writing.add(iid)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[quiz] attempt-report writing failed: %s", exc)
            out["stale"] = True

    loaded = _load_course_first_attempts(
        bank_id=bank_id,
        item_ids=item_ids,
        include_question_details=False,
    )
    if not (loaded["sessions_ok"] and loaded["attempts_ok"] and loaded["questions_ok"]):
        out["stale"] = True

    sessions = loaded["sessions"]
    with_work = loaded["with_work"]
    axis_of = loaded["axis_of"]

    by_user: dict[str, list[dict]] = {}
    for x in sessions:
        if x.get("user_id"):
            by_user.setdefault(x["user_id"], []).append(x)

    slow: dict[str, list[int]] = {}
    wrong: dict[str, int] = {}
    attempted: dict[str, int] = {}
    students_by_axis: dict[str, set[str]] = {}
    affected_by_axis: dict[str, set[str]] = {}
    # Thời gian theo TỪNG HỌC VIÊN, để bảng lớp nói được "em nào chậm bất
    # thường" mà không phải mở từng báo cáo một.
    per_user_secs: dict[str, list[float]] = {}
    first_by_user: dict[str, list[dict]] = {}
    for entry in loaded["first_attempts"]:
        a = entry["attempt"]
        uid = entry["uid"]
        qid = entry["qid"]
        is_correct = entry["is_correct"]
        first_by_user.setdefault(uid, []).append(entry)
        # TRỤC lấy từ ĐỀ, không lấy từ cờ client gửi lên: `log_progress` lưu
        # nguyên `item_key` client khai, nên một payload sửa tay đổi được cả
        # bảng "cả lớp vướng ở đâu" của giáo viên. Báo cáo từng em vốn đã đọc
        # từ đề — hai mặt đọc phải cùng một nguồn (codex cục bộ 06/08).
        key = axis_of.get(qid) or a.get("item_key")
        if key:
            attempted[key] = attempted.get(key, 0) + 1
            students_by_axis.setdefault(key, set()).add(uid)
            if not is_correct:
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
        elif latest_complete and summary.get("state") == "in_progress":
            # Giáo viên đã trả bài: lượt cũ đã chốt, lượt mới đang chờ học viên.
            state = "doing"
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


def _mistake_retry_href(bank: dict, bank_id: str) -> str | None:
    """Return a play URL only when the bank itself can accept a fresh retry."""
    if not isinstance(bank, dict) or not bank_id:
        return None
    if bank.get("skill_area") == COURSE_AREA:
        return None
    if bank.get("is_published") is not True:
        return None
    if bank.get("grammar_canonical_code") is not None:
        if (bank.get("grammar_is_current") is not True
                or bank.get("grammar_new_starts_enabled") is not True):
            return None
    return f"/quiz?bank={quote(str(bank_id), safe='')}"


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
                .select("id, code, title, skill_area, is_published, "
                        "grammar_canonical_code, grammar_revision, "
                        "grammar_is_current, grammar_new_starts_enabled")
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

    # Mục 857 · D-1091: batch-read quiz_questions in small bank chunks (20) with
    # only the qids belonging to those banks (100/chunk) so URLs stay short and
    # cross-product bloat is avoided, with full pagination and exact (bank_id, qid)
    # filtering.
    from services.supabase_paging import fetch_all

    questions: dict[tuple[str, str], dict] = {}
    wanted_pairs = set(by_q.keys())
    all_bank_ids = sorted({k[0] for k in wanted_pairs})
    for bi in range(0, len(all_bank_ids), 20):
        b_chunk = all_bank_ids[bi:bi + 20]
        b_set = set(b_chunk)
        chunk_qids = sorted({q for b, q in wanted_pairs if b in b_set})
        for qi in range(0, len(chunk_qids), 100):
            q_chunk = chunk_qids[qi:qi + 100]
            try:
                rows = fetch_all(
                    lambda b=b_chunk, q=q_chunk: (
                        supabase_admin.table("quiz_questions")
                        .select("bank_id, qid, item_key, prompt, hint, input, type, skill, "
                                "options, segments, answer, accept, explain, "
                                "grammar_article_slug")
                        .in_("bank_id", b).in_("qid", q)
                        .order("bank_id").order("qid")
                    )
                )
            except Exception as exc:  # noqa: BLE001
                logger.error("[quiz] student mistakes questions failed: %s", exc, exc_info=True)
                raise HTTPException(500, "Lỗi truy vấn câu hỏi. Vui lòng thử lại.") from None
            matched = [r for r in rows if (r.get("bank_id"), r.get("qid")) in wanted_pairs]
            _attach_article_urls(matched)
            for r in matched:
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
            "item_label": _grammar_item_label(b, item_key),
            "code": b.get("code"),
            "title": b.get("title"),
            "skill_area": b.get("skill_area"),
            "retry_href": _mistake_retry_href(b, bank_id),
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
