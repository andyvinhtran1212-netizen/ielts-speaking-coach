#!/usr/bin/env python3
"""Chấm lại các bài nghe đã nộp bằng bộ chấm hiện tại.

Vì sao cần: đáp án câu "Choose TWO" của bộ đề Cambridge lưu CẢ CẶP vào từng
dòng ("A, D" ở cả Q17 lẫn Q18), trong khi trình làm bài lưu MỘT chữ cái mỗi
câu. Bộ chấm cũ so "a" với "a, d" nên không bao giờ khớp: mọi học viên chọn
đúng hai chữ cái vẫn bị tính sai cả hai câu. Trên C2-FINAL-20260726 là 0/14
học viên ở cả bốn câu Q17-20.

Bộ chấm đã được vá (services/listening_test_grader._expected_letters). Script
này chấm lại các bài ĐÃ NỘP để điểm đã lưu khớp với luật mới — không sửa dữ
liệu đề, không đổi status hay submitted_at.

    # xem thử, KHÔNG ghi (mặc định)
    venv/bin/python -m scripts.regrade_listening_attempts --exam C2-FINAL-20260726

    # ghi thật
    venv/bin/python -m scripts.regrade_listening_attempts --exam C2-FINAL-20260726 --commit

    # hoặc chỉ định thẳng attempt
    venv/bin/python -m scripts.regrade_listening_attempts --attempt <uuid> [--commit]

    # D-412: đo trước khi bật cờ dạng số — CHỈ ĐỌC, không bao giờ ghi
    venv/bin/python -m scripts.regrade_listening_attempts --impact-number-forms [--days 30]

In ra bảng cũ→mới và CHỈ ghi những bài thật sự đổi điểm.
"""
from __future__ import annotations

import argparse
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from database import supabase_admin            # noqa: E402
from services import listening_test_grader as grader  # noqa: E402
from services import mock_correction_service   # noqa: E402
from services.mock_review_workflow import _merge_review_ai_draft  # noqa: E402

_ATTEMPT_COLS = ("id,user_id,test_id,status,score,band_estimate,answers,sitting_id,"
                 "grading_details")


def _stored_rule_flags(attempt: dict) -> dict[str, bool] | None:
    """The rules an attempt was graded with, read from its stored rows
    (D-368 number forms, D-376 answer forms).

    Every row carries the same marks → those rules (no mark = the old rules).
    Rows that differ → None: no single attempt-wide regrade can replay them
    faithfully.
    """
    rows = [r for r in (attempt.get("grading_details") or []) if isinstance(r, dict)]
    flags = {tuple(sorted(grader.row_rule_flags(r).items())) for r in rows}
    if not flags:
        return grader.row_rule_flags(None)
    if len(flags) == 1:
        return dict(next(iter(flags)))
    return None


def _answer_key(test_id: str) -> list[dict]:
    """Rebuild the key exactly the way the submit route does — same tables,
    same order — so a regrade cannot diverge from a fresh submission."""
    sec = (supabase_admin.table("listening_content")
           .select("id").eq("test_id", test_id).execute())
    section_ids = [r["id"] for r in (sec.data or [])]
    if not section_ids:
        raise SystemExit(f"đề {test_id} thiếu section rows — dừng, không đoán")
    ex = (supabase_admin.table("listening_exercises")
          .select("payload").in_("content_id", section_ids).execute())
    return grader.collect_answer_key(ex.data or [])


def _attempts_for_exam(code: str) -> list[dict]:
    ex = (supabase_admin.table("mock_exams")
          .select("id,code").eq("code", code).limit(1).execute())
    if not ex.data:
        raise SystemExit(f"không thấy kỳ thi {code!r}")
    exam_id = ex.data[0]["id"]
    sit = (supabase_admin.table("mock_exam_sittings")
           .select("id").eq("mock_exam_id", exam_id).execute())
    sitting_ids = [r["id"] for r in (sit.data or [])]
    if not sitting_ids:
        return []
    at = (supabase_admin.table("listening_test_attempts")
          .select(_ATTEMPT_COLS).in_("sitting_id", sitting_ids)
          .eq("status", "submitted").execute())
    return at.data or []


def _drafts_by_sitting(sitting_ids: list) -> dict:
    """ai_draft.listening hiện đang lưu, theo sitting_id."""
    ids = [str(s) for s in sitting_ids if s]
    if not ids:
        return {}
    r = (supabase_admin.table("mock_exam_reviews")
         .select("sitting_id,ai_draft").in_("sitting_id", ids).execute())
    return {row["sitting_id"]: ((row.get("ai_draft") or {}).get("listening"))
            for row in (r.data or [])}


def _attempts_for_test(code: str) -> list[dict]:
    """Every submitted attempt on one paper — including sittings of OTHER
    exams. Scoping by exam alone missed Lucas's retake, which sat the same
    paper under C2-FINAL-20260726-RETAKE-LUCAS and was mis-scored the same
    way (15 → 19, band 4.5 → 5.5)."""
    t = (supabase_admin.table("listening_tests")
         .select("id,test_id").eq("test_id", code).limit(1).execute())
    if not t.data:
        raise SystemExit(f"không thấy đề {code!r}")
    at = (supabase_admin.table("listening_test_attempts")
          .select(_ATTEMPT_COLS).eq("test_id", t.data[0]["id"])
          .eq("status", "submitted").execute())
    return at.data or []


_PAGE = 1000


def _recent_submitted_attempts(days: int) -> list[dict]:
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    out: list[dict] = []
    start = 0
    while True:
        page = (supabase_admin.table("listening_test_attempts")
                .select(_ATTEMPT_COLS).eq("status", "submitted").gte("submitted_at", since)
                .order("id").range(start, start + _PAGE - 1).execute()).data or []
        out.extend(page)
        if len(page) < _PAGE:
            return out
        start += _PAGE


def _test_codes(test_ids: list[str]) -> dict[str, str]:
    ids = sorted({str(t) for t in test_ids if t})
    codes: dict[str, str] = {}
    for i in range(0, len(ids), 200):
        rows = (supabase_admin.table("listening_tests").select("id,test_id")
                .in_("id", ids[i:i + 200]).execute()).data or []
        codes.update({r["id"]: r.get("test_id") or r["id"] for r in rows})
    return codes


def _effective_answer_key(test_id: str) -> list[dict]:
    """The key a practice submit grades with: the exercise key plus reviewed
    scoring overrides (attempts.py::_listening_answer_key_for_attempt). The
    override rows are read fail-closed: a measure must not silently drop them."""
    overrides = mock_correction_service._current_explanation_rows(
        "listening", test_id, db=supabase_admin, tolerate_unavailable=False)
    return mock_correction_service.apply_scoring_overrides(
        "listening", test_id, _answer_key(test_id), frozen_rows=overrides)


def impact_number_forms(days: int) -> int:
    """D-412 (LIS-NUMBER-FORMS-IMPACT-1): how many answers the flag would turn.

    Read-only. Re-grades each recent submitted practice attempt twice in
    memory: the old rules (number_forms=False, answer_forms=False) and the
    rules the submit route applies with the flag on (attempts.py: number_forms
    and answer_forms_allowed(attempt), word_limit from the key). The baseline
    is that re-grade, never the stored score: some rows already carry "rules"
    marks. Mock attempts (sitting_id) are skipped; pinned response_policy rows
    are counted apart.
    """
    attempts = _recent_submitted_attempts(days)
    mocks = [a for a in attempts if a.get("sitting_id")]
    practice = [a for a in attempts if not a.get("sitting_id")]
    keys: dict[str, list[dict]] = {}
    to_right = to_wrong = policy_to_right = policy_to_wrong = 0
    changed_attempts: set[str] = set()
    changed_users: set[str] = set()
    per_test: Counter = Counter()
    per_item: Counter = Counter()  # (test, q_num, paper answer): paper data only
    for a in practice:
        tid = a["test_id"]
        if tid not in keys:
            keys[tid] = _effective_answer_key(tid)
        answers = a.get("answers") or []
        old = grader.grade_attempt(answers, keys[tid])["per_question"]
        new = grader.grade_attempt(answers, keys[tid], number_forms=True,
                                   answer_forms=grader.answer_forms_allowed(a))["per_question"]
        before = {r["q_num"]: r for r in old}
        for row in new:
            prior = before.get(row["q_num"])
            if prior is None or bool(prior["correct"]) == bool(row["correct"]):
                continue
            # Count the direction first: a pinned-policy regression is still a
            # regression and must fail the run.
            if row.get("response_policy_ref") is not None:
                if row["correct"]:
                    policy_to_right += 1
                else:
                    policy_to_wrong += 1
                continue
            if row["correct"]:
                to_right += 1
                per_item[(tid, row["q_num"], row.get("expected") or "")] += 1
            else:
                to_wrong += 1
            changed_attempts.add(a["id"])
            changed_users.add(a.get("user_id") or "")
            per_test[tid] += 1

    codes = _test_codes(list(per_test) + [t for t, _q, _e in per_item])
    print(f"đo tác động cờ dạng số (D-368 + D-376), {days} ngày, CHỈ ĐỌC")
    print(f"lượt đã nộp: {len(attempts)} · luyện tập: {len(practice)} · thi thử bỏ qua: {len(mocks)}")
    print(f"lượt có ≥1 câu đổi: {len(changed_attempts)} · người: {len(changed_users)}")
    print(f"câu sai→đúng: {to_right} · đúng→sai: {to_wrong}")
    print(f"câu có response_policy (đếm riêng): sai→đúng {policy_to_right} · đúng→sai {policy_to_wrong}")
    print("top 10 đề:")
    for tid, n in per_test.most_common(10):
        print(f"  {codes.get(tid, tid)}: {n}")
    # Paper keys only: a learner's typed text is never printed.
    print("top 10 câu sai→đúng (đề · câu · đáp án trên đề: số lượt):")
    for (tid, q_num, expected), n in per_item.most_common(10):
        print(f"  {codes.get(tid, tid)} · {q_num} · {expected!r}: {n}")
    if to_wrong or policy_to_wrong:
        print("✗ có câu đúng→sai — luật mới phải chỉ nhận thêm; dừng và báo")
        return 2
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--exam", help="mã kỳ thi, ví dụ C2-FINAL-20260726")
    g.add_argument("--test", help="mã đề, ví dụ ILR-LIS-CAM-B15-T4 — "
                                  "chấm MỌI bài trên đề đó, kể cả bài thi lại "
                                  "thuộc kỳ thi khác")
    g.add_argument("--attempt", help="một attempt_id cụ thể")
    g.add_argument("--impact-number-forms", action="store_true",
                   help="D-412: CHỈ ĐỌC. Đếm câu đổi kết quả nếu bật cờ dạng số, "
                        "so luật cũ với luật khi cờ bật, không ghi gì")
    ap.add_argument("--days", type=int, default=30,
                    help="số ngày gần nhất cho --impact-number-forms (mặc định 30)")
    ap.add_argument("--commit", action="store_true",
                    help="ghi thật (mặc định chỉ xem thử)")
    ap.add_argument("--number-forms", action="store_true",
                    help="D-368 + D-376: chấm MỌI bài bằng luật mới (số bằng chữ "
                         "và các cách viết khác). Mặc định mỗi bài giữ đúng luật "
                         "đã chấm nó (dấu \"rules\" trong grading_details; không "
                         "dấu = luật cũ); bài thi thử (có sitting_id) chỉ nhận luật "
                         "số; dùng cờ này chỉ khi Andy duyệt riêng")
    args = ap.parse_args()

    if args.impact_number_forms:
        if args.commit or args.number_forms:
            print("--impact-number-forms chỉ đọc: không đi cùng --commit hay --number-forms",
                  file=sys.stderr)
            return 2
        if args.days < 1:
            print("--days phải ≥ 1", file=sys.stderr)
            return 2
        return impact_number_forms(args.days)

    if args.attempt:
        # Cùng điều kiện với --exam/--test. Không có nó, một attempt_id gõ nhầm
        # đang in_progress sẽ bị ghi điểm dở dang kèm nháp duyệt bài.
        r = (supabase_admin.table("listening_test_attempts")
             .select(_ATTEMPT_COLS).eq("id", args.attempt).limit(1).execute())
        attempts = r.data or []
        if attempts and attempts[0].get("status") != "submitted":
            raise SystemExit(
                f"attempt {args.attempt} đang ở trạng thái "
                f"{attempts[0].get('status')!r} — chỉ chấm lại bài ĐÃ NỘP.")
    elif args.test:
        attempts = _attempts_for_test(args.test)
    else:
        attempts = _attempts_for_exam(args.exam)

    if not attempts:
        print("không có bài nào đã nộp — không làm gì.")
        return 0

    keys: dict[str, list[dict]] = {}
    changed, same, rows = [], 0, []
    drafts = _drafts_by_sitting([a.get("sitting_id") for a in attempts])

    skipped_mixed = []
    for a in attempts:
        tid = a["test_id"]
        # Default: replay the rule the attempt was graded with, so a routine
        # key correction never takes back an answer the new rule accepted.
        rule_flags = ({"number_forms": True,
                       "answer_forms": grader.answer_forms_allowed(a)} if args.number_forms
                      else _stored_rule_flags(a))
        if rule_flags is None:
            skipped_mixed.append(a["id"])
            continue
        if tid not in keys:
            keys[tid] = _answer_key(tid)
        res = grader.grade_attempt(a.get("answers") or [], keys[tid], **rule_flags)
        old_s, new_s = a.get("score"), res["score"]
        old_b, new_b = a.get("band_estimate"), res["band_estimate"]
        rows.append((a["id"], a["user_id"], old_s, new_s, old_b, new_b))
        # Nháp duyệt bài phải nằm TRONG phép so, không phải hệ quả của nó.
        # Nếu ghi được attempt nhưng cập nhật nháp lỗi, lần chạy sau sẽ thấy
        # điểm đã khớp và xếp bài này vào "giữ nguyên" — nháp cũ kẹt lại vĩnh
        # viễn và giám khảo ký nhầm. Vì thế lệch nháp cũng là "cần sửa".
        d = drafts.get(a.get("sitting_id"))
        draft_stale = bool(a.get("sitting_id")) and (
            d is None or d.get("raw") != new_s or d.get("band") != new_b)
        if old_s == new_s and old_b == new_b and not draft_stale:
            same += 1
        else:
            changed.append((a, res, draft_stale))

    print(f"{'attempt':10} {'học viên':10} {'điểm':>12}   {'band':>12}")
    for aid, uid, os_, ns, ob, nb in sorted(rows, key=lambda r: -( (r[3] or 0) - (r[2] or 0))):
        mark = "  ←" if (os_ != ns or ob != nb) else ""
        print(f"{aid[:8]:10} {uid[:8]:10} {str(os_):>5} → {str(ns):<5}  "
              f"{str(ob):>5} → {str(nb):<5}{mark}")
    n_draft_only = sum(1 for a, _, st in changed
                       if st and a.get("score") == next(
                           r[3] for r in rows if r[0] == a["id"]))
    print(f"\ncần sửa: {len(changed)} · đã đúng: {same} · tổng: {len(rows)}")
    if skipped_mixed:
        print(f"  ⚠ bỏ qua {len(skipped_mixed)} bài có dòng chấm theo hai luật khác nhau "
              f"(không chấm lại đúng được, không ghi): "
              f"{', '.join(str(i)[:8] for i in skipped_mixed)}")
    if n_draft_only:
        print(f"  (trong đó {n_draft_only} bài điểm đã đúng nhưng NHÁP DUYỆT BÀI "
              f"còn lệch — lần chạy trước ghi dở)")

    if not changed:
        return 0

    # Nói trước cái sẽ bị chạm tới, kể cả ở chế độ xem thử.
    fb_locked = []
    for a, _, _st in changed:
        if not a.get("sitting_id"):
            continue
        r = (supabase_admin.table("mock_exam_reviews")
             .select("final_bands").eq("sitting_id", a["sitting_id"])
             .limit(1).execute())
        if r.data and (r.data[0].get("final_bands") or {}).get("listening") is not None:
            fb_locked.append(a["id"][:8])
    print("\nsẽ ghi: điểm bài làm + làm mới ai_draft.listening của bản duyệt "
          "(final_bands do giám khảo nhập KHÔNG bị đụng)")
    if fb_locked:
        print(f"  ⚠ {len(fb_locked)} bản đã có final_bands.listening — "
              f"nháp được làm mới nhưng con số đã ký vẫn giữ: {', '.join(fb_locked)}")

    if not args.commit:
        print("\n(chỉ xem thử — thêm --commit để ghi)")
        return 0

    for a, res, _st in changed:
        # status + submitted_at giữ nguyên: đây là chấm lại, không phải nộp lại.
        (supabase_admin.table("listening_test_attempts")
         .update({"score": res["score"],
                  "grading_details": res["per_question"],
                  "trap_analytics": res["trap_analytics"],
                  "band_estimate": res["band_estimate"]})
         .eq("id", a["id"]).execute())
        note = ""
        # KHÔNG bỏ bước này. mock_exam_reviews.ai_draft là bản CHỤP, ghi một lần
        # lúc tạo review và create_review() idempotent nên không bao giờ ghi lại.
        # Màn "Duyệt bài thi" điền sẵn từ ai_draft khi chưa có final_bands, nên
        # nếu chỉ sửa attempt thì giám khảo vẫn nhìn thấy — và ký — điểm cũ.
        # Chỉ vá khoá `listening`: reading/writing trong nháp có thể đã được
        # cập nhật bởi luồng khác, ghi đè cả cụm là phá việc của người khác.
        if a.get("sitting_id"):
            _merge_review_ai_draft(a["sitting_id"], {
                "listening": {"raw": res["score"], "band": res["band_estimate"]},
            })
            note = " + đã làm mới nháp duyệt bài"
        print(f"đã ghi {a['id'][:8]}  {a.get('score')} → {res['score']}{note}")
    print(f"\nxong: đã cập nhật {len(changed)} bài.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
