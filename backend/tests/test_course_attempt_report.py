"""Mặt đọc: học viên làm bài tập theo buổi TRONG BAO LÂU, vướng ở đâu.

Cho tới nay `quiz_attempts` không có mặt đọc nào cho bài tập theo buổi, nên ba
câu hỏi của giáo viên đều không trả lời được — và quan trọng nhất là "em ấy
đang làm dở hay đã bỏ cuộc", vốn trốn chung trong đám "chưa nộp".
"""

from __future__ import annotations

import inspect
from unittest.mock import patch

import pytest

from services import quiz_service as qs


def _src():
    return inspect.getsource(qs.course_attempt_report)


def test_time_comes_from_finished_stages_not_wall_clock():
    """Đóng tab rồi mở lại hôm sau thì `ended_at - started_at` là "một ngày
    rưỡi": đúng về đồng hồ, vô nghĩa về việc học."""
    src = _src()
    assert 'x.get("duration_sec")' in src
    assert "ended_at" in src and "started_at" in src
    # KHÔNG được lấy hiệu hai mốc ấy làm thời lượng.
    assert 'x["ended_at"] - x["started_at"]' not in src


def test_the_four_states_are_all_distinguished():
    src = _src()
    for st in ("doing", "done", "stalled", "untouched"):
        assert f'"{st}"' in src, f"thiếu trạng thái {st}"


def test_stalled_needs_a_real_silence_not_just_an_open_session():
    """Tải lại trang đẻ ra phiên mới; gọi mọi phiên mở là "bỏ dở" sẽ báo động
    giả cho cả lớp."""
    src = _src()
    assert "timedelta(hours=24)" in src


def test_empty_sessions_do_not_count_as_in_progress():
    """Phiên rỗng do tải lại trang từng nhiều hơn phiên thật."""
    src = _src()
    assert "with_work" in src
    i = src.index("live = ")
    assert "with_work" in src[i:i + 160], "đang-làm-dở phải đòi phiên CÓ BÀI"


def test_retake_sessions_are_excluded():
    """Phiên kiểm tra lại là mẫu nhỏ ngẫu nhiên — trộn vào là làm sai cả thời
    lượng, số chặng lẫn trục vướng."""
    out = _run_report_with_pages({
        "class_assignment_items": [{"id": "i1", "student_id": "st1", "passed_at": None, "mastery": None}],
        "students": [{"id": "st1", "user_id": "u1"}],
        "quiz_sessions": [
            {"id": "s-run", "user_id": "u1", "kind": "run", "class_assignment_item_id": "i1",
             "started_at": "2026-08-20T00:00:00+00:00", "ended_at": "2026-08-20T00:05:00+00:00",
             "duration_sec": 300},
            {"id": "s-retake", "user_id": "u1", "kind": "retake", "class_assignment_item_id": "i1",
             "started_at": "2026-08-20T01:00:00+00:00", "ended_at": "2026-08-20T01:10:00+00:00",
             "duration_sec": 600},
        ],
        "quiz_attempts": [
            {"session_id": "s-run", "qid": "q1", "answer_given": "1", "is_correct": True,
             "response_time_ms": 4000, "created_at": "2026-08-20T00:01:00+00:00"},
            {"session_id": "s-retake", "qid": "q2", "answer_given": "0", "is_correct": False,
             "response_time_ms": 9000, "created_at": "2026-08-20T01:01:00+00:00"},
        ],
        "quiz_questions": [
            {"qid": "q1", "answer": 1, "type": "mcq", "item_key": "Axis1"},
            {"qid": "q2", "answer": 1, "type": "mcq", "item_key": "RetakeOnly"},
        ],
    })
    learner = out["students"][0]
    assert learner["stages_done"] == 1
    assert learner["minutes"] == 5.0
    assert learner["questions"] == 1
    assert learner["correct"] == 1
    assert out["axes"] == []


def test_ids_are_chunked_and_rows_are_paged():
    """Hai giới hạn KHÁC NHAU: PostgREST cắt ở 1000 dòng mà không báo, còn
    `in.(...)` quá dài làm mặt đọc 500 thay vì hiện được gì."""
    items = [{"id": f"i{n:03d}", "assignment_id": "a1", "student_id": f"st{n:03d}"} for n in range(1, 121)]
    students = [{"id": f"st{n:03d}", "user_id": f"u{n:03d}"} for n in range(1, 121)]
    sessions = [
        {"id": f"s{n:03d}", "bank_id": "b1", "user_id": f"u{n:03d}",
         "class_assignment_item_id": f"i{n:03d}", "kind": "run",
         "started_at": "2026-08-20T00:00:00+00:00", "ended_at": "2026-08-20T00:05:00+00:00",
         "duration_sec": 300}
        for n in range(1, 121)
    ]
    questions = [
        {"id": f"qr{k}", "bank_id": "b1", "qid": f"q{k}", "answer": 1,
         "type": "mcq", "item_key": "Articles", "counts_toward_mastery": True}
        for k in range(1, 11)
    ]
    attempts = [
        {"id": f"a{n:03d}-{k:02d}", "session_id": f"s{n:03d}", "qid": f"q{k}",
         "answer_given": "1", "is_correct": True, "response_time_ms": 2000,
         "created_at": "2026-08-20T00:01:00+00:00"}
        for n in range(1, 121)
        for k in range(1, 11)
    ]
    in_sizes: list[tuple[str, int]] = []
    ordered_tables: list[str] = []

    class _PagedQuery:
        def __init__(self, table_name, rows, cols="*"):
            self._table = table_name
            self._rows = list(rows)
            self._cols = cols

        def eq(self, col, val):
            return _PagedQuery(self._table, [r for r in self._rows if r.get(col) == val], self._cols)

        def in_(self, col, vals):
            vals_list = list(vals)
            in_sizes.append((self._table, len(vals_list)))
            allowed = set(vals_list)
            return _PagedQuery(self._table, [r for r in self._rows if r.get(col) in allowed], self._cols)

        def order(self, col, **_k):
            ordered_tables.append(self._table)
            return _PagedQuery(
                self._table,
                sorted(self._rows, key=lambda r: str(r.get(col) or "")),
                self._cols,
            )

        def limit(self, n):
            return _PagedQuery(self._table, self._rows[:n], self._cols)

        def range(self, a, b):
            return _PagedQuery(self._table, self._rows[a:b + 1], self._cols)

        def execute(self):
            sliced = self._rows[:1000]
            if not self._cols or "*" in self._cols:
                return type("Resp", (), {"data": [dict(r) for r in sliced]})()
            want = [c.strip() for c in self._cols.replace("\n", " ").split(",") if c.strip()]
            return type("Resp", (), {"data": [{k: r.get(k) for k in want} for r in sliced]})()

    tables = {
        "class_assignments": [{"id": "a1", "content_config": {}}],
        "class_assignment_items": items,
        "students": students,
        "quiz_sessions": sessions,
        "quiz_attempts": attempts,
        "quiz_questions": questions,
    }

    class _PagedDB:
        def table(self, name):
            rows = tables.get(name, [])

            class _T:
                def select(self, cols="*", **_k):
                    return _PagedQuery(name, rows, cols)

            return _T()

    with patch.object(qs, "supabase_admin", _PagedDB()), \
         patch.object(qs, "course_required_sections", lambda *_a: ["quiz"]), \
         patch.object(qs, "_course_stage_count", lambda *_a: (1, 0, True)):
        out = qs.course_attempt_report(bank_id="b1", assignment_id="a1")

    assert out["stale"] is False
    assert sum(s["questions"] for s in out["students"]) == 1200
    assert in_sizes and all(size <= qs._REPORT_IDS for _, size in in_sizes)
    assert {"class_assignment_items", "students", "quiz_sessions", "quiz_attempts", "quiz_questions"}.issubset(
        set(ordered_tables)
    )


def test_the_report_never_writes():
    src = _src()
    for bad in (".update(", ".insert(", ".upsert(", ".delete("):
        assert bad not in src, f"mặt ĐỌC không được {bad}"


def test_a_read_failure_returns_an_empty_report_not_a_500():
    src = _src()
    assert "except Exception" in src and "return out" in src


def test_advanced_runtime_failure_never_falls_back_to_generic_progress():
    from services import advanced_vocab_service

    class _AdvancedAssignmentDB:
        class _Query:
            def select(self, *_args, **_kwargs): return self
            def eq(self, *_args): return self
            def limit(self, *_args): return self
            def execute(self):
                return type("Resp", (), {"data": [{
                    "id": "a1",
                    "content_config": {"runtime": {"kind": "advanced_vocab"}},
                }]})()

        def table(self, _name): return self._Query()

    with patch.object(qs, "supabase_admin", _AdvancedAssignmentDB()), \
         patch.object(advanced_vocab_service, "assignment_results",
                      side_effect=RuntimeError("bank metadata unavailable")), \
         patch.object(qs, "_report_pages",
                      side_effect=AssertionError("generic ledger must not be read")):
        with pytest.raises(RuntimeError, match="metadata unavailable"):
            qs.course_attempt_report(bank_id="b1", assignment_id="a1")


def test_the_axes_carry_both_how_wrong_and_how_slow():
    """"Sai nhiều" và "tốn thời gian" là hai vấn đề khác nhau: câu sai nhiều là
    chưa hiểu, câu chậm mà đúng là chưa thạo."""
    src = _src()
    assert '"wrong"' in src and '"median_sec"' in src


def test_small_axis_samples_are_labelled_and_rank_after_reliable_samples():
    src = _src()
    assert '"sample_low": student_sample < 3' in src
    sort_at = src.index("axes.sort")
    assert 'a["sample_low"]' in src[sort_at:sort_at + 180]


def test_stalled_students_sort_to_the_top():
    """Dòng giáo viên cần nhìn thấy trước là dòng đã bỏ cuộc, rồi tới dòng
    xong-chặng-mà-chưa-nộp-viết. Bảng này là danh sách VIỆC."""
    src = _src()
    i = src.index("_ORDER = {")
    order = eval(src[i + len("_ORDER = "):src.index("}", i) + 1])  # noqa: S307
    assert order["stalled"] < order["completing_sections"] < order["done"]
    assert order["doing"] < order["done"]


# ── Vòng 1 codex PR 945 ─────────────────────────────────────────────────────

def test_the_report_is_anchored_to_one_assignment_not_the_bank():
    """Cùng một bộ đề giao được cho NHIỀU LỚP. Đọc theo bank thì lượt làm của
    lớp khác trộn vào cả bảng lẫn trục vướng."""
    assert "assignment_id" in inspect.signature(qs.course_attempt_report).parameters
    out = _run_report_with_pages({
        "class_assignment_items": [
            {"id": "i1", "assignment_id": "a1", "student_id": "st1", "passed_at": None, "mastery": None},
        ],
        "students": [{"id": "st1", "user_id": "u1"}],
        "quiz_sessions": [
            {"id": "s1", "user_id": "u1", "kind": "run", "class_assignment_item_id": "i1",
             "started_at": "2026-08-20T00:00:00+00:00", "ended_at": "2026-08-20T00:05:00+00:00",
             "duration_sec": 300},
            {"id": "s-other-asg", "user_id": "u-other", "kind": "run", "class_assignment_item_id": "i-other",
             "started_at": "2026-08-20T00:00:00+00:00", "ended_at": "2026-08-20T00:05:00+00:00",
             "duration_sec": 300},
            {"id": "s-self-practice", "user_id": "u-self", "kind": "run", "class_assignment_item_id": None,
             "started_at": "2026-08-20T00:00:00+00:00", "ended_at": "2026-08-20T00:05:00+00:00",
             "duration_sec": 300},
        ],
        "quiz_attempts": [
            {"session_id": "s1", "qid": "q1", "answer_given": "1", "is_correct": True,
             "response_time_ms": 4000, "created_at": "2026-08-20T00:01:00+00:00"},
            {"session_id": "s-other-asg", "qid": "q1", "answer_given": "0", "is_correct": False,
             "response_time_ms": 4000, "created_at": "2026-08-20T00:01:00+00:00"},
            {"session_id": "s-self-practice", "qid": "q1", "answer_given": "0", "is_correct": False,
             "response_time_ms": 4000, "created_at": "2026-08-20T00:01:00+00:00"},
        ],
        "quiz_questions": [{"qid": "q1", "answer": 1, "type": "mcq", "item_key": "Axis1"}],
    })
    assert [s["user_id"] for s in out["students"]] == ["u1"]
    assert out["axes"] == []


def test_students_who_never_opened_the_task_still_get_a_row():
    """Bỏ họ đi là bỏ đúng thứ giáo viên đi tìm."""
    src = _src()
    assert "roster.items()" in src
    i = src.index("roster.items()")
    assert "untouched" in src or "by_user[uid] = []" in src[i:i + 200]


def test_done_means_every_stage_not_just_one():
    """Làm xong 1/10 chặng rồi dừng không phải là xong — và nhánh cũ gọi nó là
    'done', giấu đi đúng những lượt dở dang bảng này sinh ra để tìm."""
    src = _src()
    assert "stages_total" in src
    assert "len(done) >= total_stages" in src


def test_an_unknown_stage_count_never_reports_done():
    """Không đếm được số chặng thì KHÔNG được kết luận "xong": đoán ở đây là
    báo với giáo viên rằng một em đã hoàn thành trong khi không ai biết."""
    src = _src()
    assert "elif total_stages and" in src, "0 = chưa biết, và chưa biết thì không xong"
    stage_src = inspect.getsource(qs._course_stage_count)
    assert "return 0" in stage_src, "đọc hỏng phải trả 0, không phải đoán"


def test_the_stage_count_excludes_writing_questions():
    """Câu tự luận nằm ngoài vòng chặng (không chấm máy), tính vào là đòi thêm
    một chặng không tồn tại và không ai 'xong' được nữa."""
    src = inspect.getsource(qs._course_stage_count)
    assert "_course_bank_shape" in src


def test_the_stage_count_uses_the_same_mastery_contract_as_the_runner():
    rows = [
        {"qid": f"q{i}", "type": "mcq", "counts_toward_mastery": True}
        for i in range(90)
    ] + [
        {"qid": f"w{i}", "type": "writing"} for i in range(10)
    ] + [
        {"qid": f"supp-{i}", "type": "course_reading",
         "counts_toward_mastery": False} for i in range(42)
    ]
    with patch.object(qs, "_report_pages", lambda *_a, **_k: rows):
        assert qs._course_stage_count("bank-1") == (9, 10, True)


def test_a_partial_read_is_flagged_not_silently_smoothed_over():
    """Đọc hỏng mà trả bảng rỗng là vẽ ra một báo cáo trông bình thường mà sai:
    lượt ĐANG LÀM đọc thành "chưa mở", và trục vướng biến mất sạch (codex PR
    945 vòng 2)."""
    src = _src()
    assert '"stale": False' in src, "phải có cờ nói ra sự thiếu"
    # MỌI nhánh đọc hỏng đều phải bật cờ — vá một nhánh rồi sót nhánh khác thì
    # đúng nhánh ấy vẫn nói dối trong im lặng.
    n_except = src.count("except Exception")
    n_flag = src.count('out["stale"] = True')
    assert n_flag >= n_except, f"{n_except} nhánh đọc hỏng nhưng chỉ {n_flag} chỗ bật cờ"


def test_paged_reads_are_ordered_so_pages_line_up():
    """`range()` không đi một mình được: không có ORDER BY thì Postgres không
    hứa gì về thứ tự giữa hai truy vấn, nên trang thứ hai không neo vào trang
    thứ nhất — dòng bị lặp hoặc bị bỏ mà báo cáo vẫn trông đầy đủ (codex PR 945
    vòng 3). Một lớp 30 em × 100 câu vượt 1000 dòng dễ dàng."""
    src = inspect.getsource(qs._report_pages)
    i = src.index(".range(")
    assert ".order(" in src[:i], "phải ORDER trước khi cắt trang"


def test_recipients_without_an_account_still_get_a_row():
    """Lọc theo `user_id` vứt các em chưa kích hoạt đi: bảng đếm thiếu sĩ số,
    hoặc báo "chưa ai mở" cho một lớp toàn em chưa kích hoạt (codex PR 945)."""
    src = _src()
    assert "list(roster.items())" in src, "một dòng cho mỗi HỌC VIÊN được giao"
    assert '"student_id":  sid' in src, "dòng phải mang danh tính học viên"
    # Và KHÔNG được lọc bỏ theo user_id nữa.
    assert "if uid and uid not in by_user" not in src


def test_a_student_removed_after_submitting_is_still_shown():
    """Bài ấy đã xảy ra thật — giấu đi là làm sổ nói dối."""
    src = _src()
    assert "seen_uids" in src and "uid not in seen_uids" in src


# ── Xong CHẶNG chưa phải xong BÀI ───────────────────────────────────────────

def test_finishing_every_stage_is_not_finishing_the_task():
    """Xong quiz chưa phải xong toàn bộ section của bài giao."""
    src = _src()
    assert '"completing_sections"' in src
    assert 'item_row.get("passed_at")' in src


def test_only_canonical_pass_reaches_done():
    """Báo cáo không tự suy done từ một loại evidence riêng lẻ."""
    src = _src()
    assert 'if item_row.get("passed_at")' in src
    assert 'state = "done"' in src


def test_the_writing_lookup_is_scoped_to_the_assignment_item():
    """Giao lại cùng bộ bài là một lượt khác (mig 192) — đọc theo (bank, học
    viên) sẽ tính lượt nộp của lần giao TRƯỚC là đã xong lần này."""
    src = _src()
    i = src.index("course_writing_submissions")
    seg = src[i:i + 420]
    assert 'class_assignment_item_id' in seg and "item_ids" in seg


def test_a_failed_writing_read_is_flagged_too():
    src = _src()
    i = src.index("course_writing_submissions")
    assert 'out["stale"] = True' in src[i:i + 700]


def test_work_to_do_sorts_above_finished_work():
    """Bảng này là danh sách VIỆC. Em đã xong nằm cuối, em cần nhắc nằm đầu."""
    src = _src()
    assert '_ORDER = {"stalled": 0, "needs_retry": 1, "completing_sections": 2' in src
    assert '"done": 5' in src


def test_every_helper_that_swallows_a_read_error_also_reports_it():
    """Tôi bắt "mọi lượt đọc hỏng phải bật cờ stale" rồi để sót đúng hai HÀM PHỤ
    — chúng nuốt lỗi thành `0` và trả về như một con số thật (codex cục bộ
    05/08). Đọc hỏng khi đếm câu hỏi ⇒ báo cáo hiện `stale: false` rồi diễn giải
    tiến độ bằng dữ liệu thiếu, và cột tự luận biến mất như thể bộ đề không có
    phần viết.

    Ghim theo HÌNH DẠNG TRẢ VỀ: hàm phụ nào nuốt lỗi cũng phải trả kèm cờ
    đọc-được, chứ không phải chỉ con số.
    """
    src = inspect.getsource(qs._course_stage_count)
    assert "-> tuple[int, int, bool]" in src, "phải trả kèm cờ đọc-được"
    assert "_course_bank_shape" in src and "if not ok" in src
    assert "return 0, 0, False" in src, "nhánh hỏng phải nói ra"
    caller = _src()
    assert "_count_ok" in caller and 'out["stale"] = True' in caller[
        caller.index("_count_ok"):caller.index("_count_ok") + 200]


class _AssignmentDB:
    class _Query:
        def select(self, *_a, **_k): return self
        def eq(self, *_a): return self
        def limit(self, *_a): return self
        def execute(self):
            return type("Resp", (), {"data": [{"id": "a1", "content_config": {}}]})()

    def table(self, _name): return self._Query()


def _run_report_with_pages(rows, *, required_sections=None):
    def pages(table, *_a, **_k):
        return [dict(row) for row in rows.get(table, [])]

    with patch.object(qs, "supabase_admin", _AssignmentDB()), \
         patch.object(qs, "_report_pages", pages), \
         patch.object(qs, "course_required_sections",
                      lambda *_a: list(required_sections or [])), \
         patch.object(qs, "_course_stage_count", lambda *_a: (1, 0, True)):
        return qs.course_attempt_report(bank_id="b1", assignment_id="a1")


def test_a_malformed_mastery_row_does_not_crash_the_whole_effort_report():
    out = _run_report_with_pages({
        "class_assignment_items": [{
            "id": "i1", "student_id": "st1", "passed_at": None,
            "mastery": {"attempts": [{"completed": True, "pct": "bad"}]},
        }],
        "students": [{"id": "st1", "user_id": "u1"}],
    })
    assert out["stale"] is True and len(out["students"]) == 1
    assert out["students"][0]["flags"][0]["code"] == "course_summary_unavailable"


def test_advanced_vocab_effort_preserves_no_account_state(monkeypatch):
    from services import advanced_vocab_service

    class _AdvancedAssignmentDB:
        class _Query:
            def select(self, *_args): return self
            def eq(self, *_args): return self
            def limit(self, *_args): return self
            def execute(self):
                return type("Resp", (), {"data": [{
                    "id": "a1",
                    "content_config": {"runtime": {"kind": "advanced_vocab"}},
                }]})()
        def table(self, _name): return self._Query()

    monkeypatch.setattr(qs, "supabase_admin", _AdvancedAssignmentDB())
    monkeypatch.setattr(advanced_vocab_service, "assignment_results", lambda **_kwargs: {
        "students": [{
            "item": {"student_id": "st1", "opened_at": None, "submitted_at": None},
            "student": {"user_id": None},
            "stages": [], "sections": [], "practice_attempts": [],
        }],
    })

    out = qs.course_attempt_report(bank_id="b1", assignment_id="a1")

    assert out["students"][0]["state"] == "no_account"
    assert out["students"][0]["state"] != "untouched"


def test_effort_report_counts_completed_legacy_quiz_only_attempt_as_one_of_one():
    out = _run_report_with_pages({
        "class_assignment_items": [{
            "id": "i1", "student_id": "st1",
            "passed_at": "2026-08-22T01:00:00+00:00",
            "mastery": {"attempts": [{
                "phase": "run", "pct": 82, "next_action": "passed",
                "sessions": ["q1"],
            }]},
        }],
        "students": [{"id": "st1", "user_id": "u1"}],
    }, required_sections=["quiz"])
    learner = out["students"][0]
    assert (learner["sections_done"], learner["sections_total"]) == (1, 1)
    assert learner["missing_sections"] == []
    assert learner["section_results"][0]["pct"] == 82


def test_a_reliable_axis_ranks_before_a_one_student_perfect_rate():
    items = [{"id": f"i{n}", "student_id": f"st{n}", "passed_at": None,
              "mastery": None} for n in range(1, 4)]
    sessions = [{
        "id": f"s{n}", "user_id": f"u{n}", "kind": "run",
        "class_assignment_item_id": f"i{n}", "ended_at": "2026-08-20T01:00:00+00:00",
        "started_at": "2026-08-20T00:50:00+00:00", "duration_sec": 600,
    } for n in range(1, 4)]
    attempts = [
        {"session_id": "s1", "qid": "qa", "answer_given": "0", "is_correct": False,
         "response_time_ms": 1000, "created_at": "2026-08-20T00:51:00+00:00"},
        {"session_id": "s1", "qid": "qb", "answer_given": "0", "is_correct": False,
         "response_time_ms": 1000, "created_at": "2026-08-20T00:52:00+00:00"},
        {"session_id": "s2", "qid": "qb", "answer_given": "1", "is_correct": True,
         "response_time_ms": 1000, "created_at": "2026-08-20T00:52:00+00:00"},
        {"session_id": "s3", "qid": "qb", "answer_given": "1", "is_correct": True,
         "response_time_ms": 1000, "created_at": "2026-08-20T00:52:00+00:00"},
    ]
    out = _run_report_with_pages({
        "class_assignment_items": items,
        "students": [{"id": f"st{n}", "user_id": f"u{n}"} for n in range(1, 4)],
        "quiz_sessions": sessions,
        "quiz_attempts": attempts,
        "quiz_questions": [
            {"qid": "qa", "answer": 1, "type": "mcq", "item_key": "Sparse"},
            {"qid": "qb", "answer": 1, "type": "mcq", "item_key": "Reliable"},
        ],
    })
    assert [axis["axis"] for axis in out["axes"]] == ["Reliable", "Sparse"]
    assert [axis["sample_low"] for axis in out["axes"]] == [False, True]


def test_effort_report_skips_retired_qids_and_keeps_mastery_totals():
    """D5(b): completed attempts with retired qids (e.g. C1-B01 B01-* -> TM20-B01-*)
    still keep done state, combined_pct, and session minutes while yielding axes=[]."""
    out = _run_report_with_pages({
        "class_assignment_items": [{
            "id": "i1",
            "student_id": "st1",
            "passed_at": "2026-08-22T01:00:00+00:00",
            "score": 85,
            "mastery": {"attempts": [{
                "phase": "run", "pct": 85, "next_action": "passed",
                "sessions": ["s1"], "at": "2026-08-22T01:00:00+00:00",
            }]},
        }],
        "students": [{"id": "st1", "user_id": "u1"}],
        "quiz_sessions": [{
            "id": "s1", "user_id": "u1", "kind": "run",
            "class_assignment_item_id": "i1",
            "started_at": "2026-08-22T00:50:00+00:00",
            "ended_at": "2026-08-22T00:55:00+00:00",
            "duration_sec": 300,
        }],
        "quiz_attempts": [{
            "session_id": "s1", "qid": "B01-01", "answer_given": "0",
            "is_correct": False, "response_time_ms": 12000,
            "created_at": "2026-08-22T00:51:00+00:00",
        }],
        "quiz_questions": [
            {"qid": "TM20-B01-01", "answer": 1, "type": "mcq", "item_key": "Articles"},
        ],
    }, required_sections=["quiz"])
    assert out["stale"] is False
    assert out["axes"] == []
    learner = out["students"][0]
    assert learner["state"] == "done"
    assert learner["combined_pct"] == 85
    assert learner["minutes"] == 5.0
    assert learner["questions"] == 0
    assert learner["correct"] == 0
    assert learner["accuracy"] is None
