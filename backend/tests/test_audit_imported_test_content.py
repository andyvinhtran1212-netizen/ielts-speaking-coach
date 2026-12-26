"""Bộ soát nội dung đề nhập: các phép tự-kiểm phải bắt đúng thứ đã lọt lưới.

Bối cảnh (đợt kiểm 01/08/2026): bộ chuyển đổi Cambridge làm hỏng 961 chỗ trên
70/72 đề mà không có tín hiệu nào báo động — đề vẫn published, vẫn chấm được.
Bộ soát fidelity (so với đề gốc) báo XANH suốt trong khi 16 câu KHÔNG THỂ TRẢ
LỜI: 11 câu trắc nghiệm không có lựa chọn A/B/C nào và 5 câu flow-chart rỗng cả
đề bài. Bài học được ghim ở đây: "khớp nguồn" và "trả lời được" là HAI phép
kiểm khác nhau, và phép thứ hai mới là phép chặn người học.

Chỉ test các hàm thuần — phần chạm Supabase không thuộc phạm vi unit test.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from scripts.audit_imported_test_content import (  # noqa: E402
    CLASS_NAMES,
    KNOWN_SOURCE_GAPS,
    LIMIT_KINDS,
    LIMIT_RE,
    PDF_VERIFIED_LIMITS,
    PDF_VERIFIED_CHOICE_BLOCKS,
    READING_NEED_OPTIONS,
    TEMPLATE_KINDS,
    _valid_letters,
    _valid_options,
    has_choices,
    has_visual,
    listening_token,
    reading_token,
    junk_items,
    dangling_fragments,
    limit_for,
    source_limits,
    template_has,
    verified_choice_mismatch,
)


# ── đọc giới hạn từ trong đề gốc ────────────────────────────────────────────
def test_source_limits_reads_each_block_own_limit(tmp_path: Path):
    """Mỗi khối có giới hạn RIÊNG; gộp chung là gốc của lỗi 367 câu."""
    md = tmp_path / "cambridge_ielts_18_test_2_listening.md"
    md.write_text(
        "### Questions 1-5\n\n"
        "Complete the notes below.\n"
        "Write ONE WORD ONLY for each answer.\n\n"
        "### Questions 6-10\n\n"
        "Complete the table below.\n"
        "Write ONE WORD AND/OR A NUMBER for each answer.\n"
    )
    got = source_limits(md)
    assert got == {(1, 5): "ONE WORD ONLY", (6, 10): "ONE WORD AND/OR A NUMBER"}


def test_source_limits_ignores_limit_deep_inside_a_block(tmp_path: Path):
    """Chỉ đọc phần HƯỚNG DẪN (mấy dòng đầu). Một câu hỏi nhắc lại cụm giới hạn
    ở giữa thân khối không được ghi đè giới hạn thật."""
    md = tmp_path / "x.md"
    md.write_text(
        "### Questions 1-5\n\n"
        "Complete the notes below.\n"
        "Write ONE WORD ONLY for each answer.\n"
        + "\n".join(f"{i} filler line" for i in range(1, 12))
        + "\nNO MORE THAN THREE WORDS mentioned in passing\n"
    )
    assert source_limits(md) == {(1, 5): "ONE WORD ONLY"}


def test_source_limits_missing_file_is_empty_not_a_crash(tmp_path: Path):
    assert source_limits(tmp_path / "khong-ton-tai.md") == {}


def test_limit_for_maps_question_into_its_block():
    table = {(1, 8): "NO MORE THAN TWO WORDS", (34, 40): "ONE WORD ONLY"}
    assert limit_for(1, table) == "NO MORE THAN TWO WORDS"
    assert limit_for(8, table) == "NO MORE THAN TWO WORDS"
    assert limit_for(34, table) == "ONE WORD ONLY"
    assert limit_for(20, table) is None          # câu ngoài mọi khối


# ── "trả lời được" — phép kiểm đã bỏ sót ────────────────────────────────────
def test_template_has_finds_a_question_at_any_depth():
    """Câu điền chữ được phép KHÔNG có prompt, miễn template có dòng cho nó —
    nên phép dò phải xuyên hết mọi tầng lồng nhau, không chỉ tầng một."""
    tpl = {"groups": [
        {"heading": "Benefits", "items": [
            {"q_num": 1, "prefix": "", "suffix": "provided for all staff"},
            {"text": "must be prepared to work well in a team"},
        ]},
    ]}
    assert template_has(tpl, 1) is True
    assert template_has(tpl, 2) is False


def test_template_has_walks_table_rows():
    """Bảng lồng list-trong-list — dạng table_completion dùng shape này."""
    tpl = {"rows": [[{"q_num": 6, "suffix": "Street"}, "Breakfast supervisor"]]}
    assert template_has(tpl, 6) is True
    assert template_has(tpl, 7) is False


def test_template_has_tolerates_none_and_scalars():
    assert template_has(None, 1) is False
    assert template_has("not a template", 1) is False


# ── rác lọt vào template ────────────────────────────────────────────────────
def test_junk_items_flags_fake_blanks_and_page_numbers():
    """Ô trống GIẢ ('6 ____ Street' dưới dạng chữ) và số trang lọt từ OCR —
    học viên thấy ô trống nhưng không gõ được vào đó."""
    tpl = {"groups": [{"heading": "x", "items": [
        {"text": "6 ________ Street Breakfast supervisor"},
        {"text": "38"},                                   # số trang
        {"text": "Maintaining stock | 10 . once a month"},
        {"text": "The wearer could use the pockets for small items."},
        {"q_num": 33, "prefix": "A", "suffix": "sewed pockets"},
    ]}]}
    junk = junk_items(tpl)
    assert len(junk) == 3
    assert any("Street" in j for j in junk)
    assert "38" in junk
    # dòng ngữ cảnh hợp lệ và item có q_num KHÔNG được coi là rác
    assert not any("The wearer" in j for j in junk)


# ── phản hồi review PR #892 (Codex) ─────────────────────────────────────────
def test_limit_re_accepts_every_real_wording_including_ocr_damage():
    """Mẫu chuẩn của repo dùng "ONE WORD OR A NUMBER"; OCR hay biến dấu gạch
    chéo thành chữ I ("ANDIOR"). Bỏ sót một biến thể là khối đó biến mất khỏi
    phép soát mà không ai biết."""
    for phrase, want in [
        ("Write ONE WORD ONLY for each answer.", "ONE WORD ONLY"),
        ("Write ONE WORD OR A NUMBER for each answer.", "ONE WORD OR A NUMBER"),
        ("Write ONE WORD AND/OR A NUMBER for each answer.", "ONE WORD AND/OR A NUMBER"),
        ("Write ONE WORD ANDIOR A NUMBER for each answer.", "ONE WORD ANDIOR A NUMBER"),
        ("Choose NO MORE THAN TWO WORDS from the passage.", "NO MORE THAN TWO WORDS"),
        ("Write NO MORE THAN THREE WORDS AND/OR A NUMBER.",
         "NO MORE THAN THREE WORDS AND/OR A NUMBER"),
    ]:
        m = LIMIT_RE.search(phrase)
        assert m, f"không nhận ra: {phrase}"
        assert m.group(1).upper() == want.upper(), phrase


def test_limit_re_accepts_bare_one_word():
    """"Write ONE WORD for each answer." (không "ONLY") là cách viết THẬT —
    Cambridge 17 Test 4 Part 1, kiểm ở 700dpi, và 10/10 đáp án đều một từ không
    số. Bỏ sót nó thì cả đề đó biến mất khỏi phép soát."""
    m = LIMIT_RE.search("Write ONE WORD for each answer.")
    assert m and m.group(1).upper() == "ONE WORD"


def test_limit_re_never_stops_at_the_short_prefix():
    """"ONE WORD" đứng một mình KHÔNG phải giới hạn hợp lệ. Nếu cho nó khớp,
    "ONE WORD ANDIOR A NUMBER" sẽ khớp mẩu đầu và sinh lệch giả."""
    m = LIMIT_RE.search("Write ONE WORD ANDIOR A NUMBER for each answer.")
    assert m.group(1).upper() != "ONE WORD"


def test_source_limits_parses_every_heading_dialect(tmp_path):
    """Bộ Cambridge không đồng nhất: quyển 13-14 dùng "Section", 17-21 dùng
    "PART", 20-21 dùng "and". Bản đầu chỉ đọc được một dạng nên 11 đề âm thầm
    không được đối chiếu gì cả."""
    md = tmp_path / "x.md"
    md.write_text(
        "## Section 1 Questions 1-10\n\nWrite ONE WORD AND/OR A NUMBER for each answer.\n\n"
        "## PART 2 Questions 11-20\n\nWrite ONE WORD ONLY for each answer.\n\n"
        "### Questions 19 and 20\n\nWrite NO MORE THAN TWO WORDS for each answer.\n"
    )
    got = source_limits(md)
    assert (1, 10) in got and (11, 20) in got and (19, 20) in got


def test_limit_for_prefers_the_narrowest_enclosing_block():
    """Đầu mục lồng nhau: khối con phải thắng khối cha, nếu không câu 19-20 sẽ
    thừa hưởng giới hạn của cả PART 2."""
    table = {(11, 20): "ONE WORD ONLY", (19, 20): "NO MORE THAN TWO WORDS"}
    assert limit_for(15, table) == "ONE WORD ONLY"
    assert limit_for(19, table) == "NO MORE THAN TWO WORDS"


def test_flow_chart_completion_is_a_known_template_kind():
    """listening_convert.py phát ra CẢ hai tên; thiếu tên dài thì flow-chart
    hợp lệ bị báo oan là "không có đề bài"."""
    assert {"flow_chart", "flow_chart_completion"} <= TEMPLATE_KINDS


def test_has_choices_knows_where_each_kind_keeps_its_bank():
    """Mỗi dạng cất lựa chọn một chỗ (tra trong listening-test-player.js).
    Dò sai chỗ thì vừa bỏ lọt câu hỏng vừa đánh trượt câu lành."""
    # bản đồ: lựa chọn ở metadata.letter_options, câu không cần options riêng
    assert has_choices("plan_label", {"metadata": {"letter_options": list("ABCDEFGH")}}, {})
    assert not has_choices("plan_label", {"metadata": {}}, {})
    # chọn-nhiều và matching: dùng chung metadata.match_options
    BANK = [{"letter": "A", "text": "một"}, {"letter": "B", "text": "hai"}]
    assert has_choices("mcq_multi", {"metadata": {"match_options": BANK}}, {})
    assert not has_choices("mcq_multi", {"metadata": {"match_options": []}}, {})
    assert has_choices("matching", {"metadata": {"match_options": BANK}}, {})
    # trắc nghiệm 3 lựa chọn: options nằm ở TỪNG câu
    assert has_choices("mcq_3option", {}, {"options": [{"letter": "A"}, {"letter": "B"}]})
    assert not has_choices("mcq_3option", {}, {"options": []})


def test_matching_information_does_not_require_an_authored_bank():
    """Chữ cái của dạng này là NHÃN ĐOẠN VĂN của chính bài đọc, không phải bank
    do tác giả soạn — đòi payload.options ở đây là báo oan hàng chục câu lành."""
    assert "matching_information" not in READING_NEED_OPTIONS
    assert {"mcq_single", "matching_headings"} <= READING_NEED_OPTIONS


# ── phản hồi review PR #892 vòng 2 (Codex) ──────────────────────────────────
def test_shared_bank_kinds_ignore_per_question_options():
    """renderMultiSelect/renderMatching KHÔNG đọc options của từng câu. Coi nó
    là bằng chứng "có lựa chọn" sẽ che mất khối đã mất bank."""
    q_with_opts = {"options": [{"letter": "A"}, {"letter": "B"}]}
    assert not has_choices("mcq_multi", {"metadata": {}}, q_with_opts)
    assert not has_choices("matching", {"metadata": {}}, q_with_opts)
    # còn dạng MCQ thường thì options của từng câu MỚI là nguồn đúng
    assert has_choices("mcq_3option", {"metadata": {}}, q_with_opts)


def test_matching_needs_the_bank_text_not_just_letters():
    """letter_options chỉ đổ chữ cái vào dropdown; phần chữ giải nghĩa dựng
    riêng từ match_options. Có chữ cái mà mất bank thì học viên không biết
    A/B/C nghĩa là gì."""
    only_letters = {"metadata": {"letter_options": list("ABCDEFG")}}
    assert not has_choices("matching", only_letters, {})
    assert has_choices("matching",
                       {"metadata": {"match_options": [{"letter": "A", "text": "x"},
                                                       {"letter": "B", "text": "y"}]}}, {})


def test_plan_label_needs_a_visual():
    """Đủ đề bài và đủ chữ cái vẫn vô nghĩa nếu không có hình để nhìn."""
    assert has_visual({"map_image_storage_path": "tests/x.png"})
    assert has_visual({"map_svg": "<svg/>"})
    assert not has_visual({"metadata": {"letter_options": list("ABCDEFGH")}})


def test_template_has_recognises_summary_gap_tokens():
    """summary_completion cất khoảng trống dạng "{{Q38}}" trong
    template.paragraph và để prompt rỗng — chỉ dò dict-có-q_num thì summary
    lành bị báo oan là "không có đề bài"."""
    tpl = {"paragraph": "Pockets were made using {{Q38}} to link them."}
    assert template_has(tpl, 38) is True
    assert template_has(tpl, 39) is False
    # mặc định là cú pháp LISTENING ⇒ dạng chỉ-có-số là của Reading, không khớp
    assert template_has({"paragraph": "gap {{39}} here"}, 39) is False
    assert template_has({"paragraph": "gap {{39}} here"}, 39, reading_token(39)) is True


def test_short_answer_blocks_carry_a_word_limit():
    """Khối "Answer the questions" cũng mang giới hạn từ ⇒ phải vào phép L1."""
    assert "short_answer" in LIMIT_KINDS
    assert TEMPLATE_KINDS <= LIMIT_KINDS


def test_pdf_verified_limits_are_expectations_not_waivers():
    """Giá trị đọc từ PDF phải là CHUẨN SO SÁNH, không phải danh sách miễn kiểm.
    Nếu chỉ miễn kiểm theo mã đề thì một lần re-import làm hỏng đúng khối ấy sẽ
    im lặng luôn."""
    assert ("ILR-LIS-CAM-B20-T1", 31) in PDF_VERIFIED_LIMITS
    assert PDF_VERIFIED_LIMITS[("ILR-LIS-CAM-B20-T1", 31)] == "ONE WORD ONLY"
    # khoá là (mã đề, câu đầu của khối) — không phải chỉ mã đề
    assert all(isinstance(k, tuple) and len(k) == 2 for k in PDF_VERIFIED_LIMITS)


# ── phản hồi review PR #892 vòng 3 (Codex) ──────────────────────────────────
def test_each_renderer_gets_its_own_token_grammar():
    """Hai renderer dùng cú pháp KHÁC nhau; dùng chung một mẫu dễ dãi là sai cả
    hai chiều — Listening bỏ qua câu thật sự không có ô nhập, Reading báo oan.

      listening-test-player.js  /^\\{\\{Q(\\d+)\\}\\}$/       → bắt buộc Q, không space
      reading-exam.js           /\\{\\{\\s*(\\d{1,3})\\s*\\}\\}/ → chỉ số, cho space
    """
    assert listening_token(38).search("gap {{Q38}} here")
    assert not listening_token(38).search("gap {{38}} here")
    assert not listening_token(38).search("gap {{ Q38 }} here")

    assert reading_token(38).search("gap {{38}} here")
    assert reading_token(38).search("gap {{ 38 }} here")
    assert not reading_token(38).search("gap {{Q38}} here")

    # và không được cắn nhầm số khác: {{Q38}} KHÔNG phải token của câu 3
    assert not listening_token(3).search("gap {{Q38}} here")
    assert not reading_token(3).search("gap {{38}} here")


def test_template_has_uses_the_listening_grammar_by_default():
    assert template_has({"paragraph": "x {{Q38}} y"}, 38) is True
    assert template_has({"paragraph": "x {{38}} y"}, 38) is False
    # phía Reading truyền mẫu riêng vào
    assert template_has({"paragraph": "x {{38}} y"}, 38, reading_token(38)) is True


def test_valid_options_rejects_empty_shells_and_duplicates():
    """`[{}]` và entry rỗng letter/text vẫn truthy nhưng renderMultiSelect dựng
    checkbox không nhãn, renderMatching dựng bank trắng — vẫn không làm được."""
    good = [{"letter": "A", "text": "một"}, {"letter": "B", "text": "hai"}]
    assert _valid_options(good, need_text=True)
    assert not _valid_options([{}, {}], need_text=True)
    assert not _valid_options([{"letter": "", "text": "x"}, {"letter": "B", "text": "y"}])
    assert not _valid_options(good[:1])                      # 1 lựa chọn là vô nghĩa
    assert not _valid_options([{"letter": "A", "text": "x"},
                               {"letter": "A", "text": "y"}])   # trùng chữ cái
    assert not _valid_options([{"letter": "A", "text": ""},
                               {"letter": "B", "text": "y"}], need_text=True)
    # không cần text thì bank chỉ có chữ cái vẫn hợp lệ (dạng plan_label)
    assert _valid_options([{"letter": "A"}, {"letter": "B"}])
    assert not _valid_options(None)
    assert not _valid_options("ABC")


def test_valid_letters_needs_distinct_nonempty_values():
    assert _valid_letters(["A", "B", "C"])
    assert not _valid_letters(["A"])
    assert not _valid_letters(["A", ""])
    assert not _valid_letters(["A", "a"])          # trùng sau khi chuẩn hoá
    assert not _valid_letters(None)


def test_shared_bank_kinds_reject_unusable_banks():
    assert not has_choices("mcq_multi", {"metadata": {"match_options": [{}]}}, {})
    assert not has_choices("matching",
                           {"metadata": {"match_options": [{"letter": "A", "text": ""}]}}, {})


def test_known_source_gaps_is_an_explicit_reviewed_baseline():
    """S2 chỉ được "mềm" khi nằm trong mốc đã rà tay; khe hở MỚI phải là lỗi
    cứng, nếu không một lần chỉnh parser hỏng vẫn exit 0."""
    assert KNOWN_SOURCE_GAPS, "mốc rỗng ⇒ mọi khe hở thành lỗi, hoặc ngược lại"
    assert all(isinstance(k, tuple) and len(k) == 2 and all(isinstance(x, str) for x in k)
               for k in KNOWN_SOURCE_GAPS)


def test_junk_items_clean_template_is_empty():
    tpl = {"groups": [{"heading": "Benefits", "items": [
        {"q_num": 1, "prefix": "", "suffix": "provided for all staff"},
        {"text": "must be prepared to work well in a team"},
    ]}]}
    assert junk_items(tpl) == []


def test_junk_items_flags_suffix_punctuation_and_reading_fake_blank():
    assert junk_items({"groups": [{"items": [{"q_num": 5, "suffix": "-.."}]}]}) == ["-.."]
    junk = junk_items({"summary_text": "their {{19}}. ________ over time"})
    assert junk == ["their {{19}}. ________ over time"]


def test_dangling_fragments_catches_pdf_line_wraps_and_prompt_tail_option():
    bad = dangling_fragments(
        "Which TWO statements compare literacy rates and",
        [{"label": "A", "text": "link between high literacy rates and"},
         {"label": "B", "text": "Complete sentence."}],
    )
    assert any(row.startswith("prompt:") for row in bad)
    assert any(row.startswith("option A:") for row in bad)
    assert dangling_fragments(
        "Which points do they make about sporting activities at school?",
        [{"letter": "A", "text": "at school?"}, {"letter": "B", "text": "A valid choice."}],
    ) == ["option A: duplicated prompt tail"]
    assert dangling_fragments("A complete question?", [
        {"label": "A", "text": "A complete option."},
        {"label": "B", "text": "Another complete option."},
    ]) == []


def test_pdf_verified_choice_blocks_are_exact_expectations_not_waivers():
    expected = PDF_VERIFIED_CHOICE_BLOCKS[("ILR-LIS-CAM-B17-T4", 21)]
    options = [{"letter": letter, "text": text} for letter, text in expected["options"]]
    assert verified_choice_mismatch("ILR-LIS-CAM-B17-T4", 21, "ignored", options) is None
    shifted = [{"letter": "A", "text": "at school?"}, *options]
    assert "options" in verified_choice_mismatch(
        "ILR-LIS-CAM-B17-T4", 21, "ignored", shifted)

    reading = PDF_VERIFIED_CHOICE_BLOCKS[("ILR-RDG-CAM-B17-T4", 23)]
    reading_options = [{"label": letter, "text": text} for letter, text in reading["options"]]
    assert verified_choice_mismatch(
        "ILR-RDG-CAM-B17-T4", 23, reading["prompt"], reading_options) is None
    assert "prompt" in verified_choice_mismatch(
        "ILR-RDG-CAM-B17-T4", 23, reading["prompt"].removesuffix(" Section B?"), reading_options)


# ── bản đồ lộ đáp án (MOCKREPAIR-0016 L012-03) ──────────────────────────────
class _FakeQuery:
    def __init__(self, rows):
        self._rows = rows

    def select(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def execute(self):
        return type("R", (), {"data": self._rows})()


def _run_audit_with(monkeypatch, exercises):
    import scripts.audit_imported_test_content as mod

    rows = {
        "listening_tests": [{"id": "t1", "test_id": "ILR-LIS-PLAN"}],
        "reading_tests": [],
        "listening_content": [{"id": "c1", "section_num": 2}],
        "reading_passages": [],
    }
    monkeypatch.setattr(mod, "fetch", lambda table, cols, **eq: rows[table])
    monkeypatch.setattr(mod.supabase_admin, "table", lambda _t: _FakeQuery(exercises),
                        raising=False)
    report = mod.audit(None, {"answerable"}, "ILR-LIS-PLAN", "ILR-RDG-PLAN")
    return [i for i in report["listening"]["ILR-LIS-PLAN"] if i["class"] in ("E6", "S4")]


def _plan_ex(**payload):
    base = {
        "template_kind": "plan_label",
        "metadata": {"letter_options": list("ABCDEFGH")},
        "questions": [{"q_num": 16, "prompt": "IT suite"},
                      {"q_num": 17, "prompt": "Cafe space"}],
    }
    return {"id": "ex1", "content_id": "c1", "order_num": 1, "payload": {**base, **payload}}


def test_script_reuses_the_listening_audit_map_check():
    import scripts.audit_imported_test_content as mod
    from services import listening_audit

    assert mod.plan_label_map_findings is listening_audit.plan_label_map_findings
    assert "E6" in CLASS_NAMES and "S4" in CLASS_NAMES


def test_script_flags_map_that_prints_tested_location(monkeypatch):
    svg = "<svg><text>C</text><text>IT suite</text><text>D</text><text>Welcome desk</text></svg>"
    got = _run_audit_with(monkeypatch, [_plan_ex(map_svg=svg)])
    assert got == [{"class": "E6", "exercise": "ex1", "q": 16, "leaked": "IT suite"}]


def test_script_clean_map_and_raster_only_map(monkeypatch):
    clean = "<svg><text>C</text><text>D</text><text>Welcome desk</text></svg>"
    assert _run_audit_with(monkeypatch, [_plan_ex(map_svg=clean)]) == []
    raster = _plan_ex(map_image_storage_path="tests/x/maps/plan.png")
    assert _run_audit_with(monkeypatch, [raster]) == [
        {"class": "S4", "exercise": "ex1", "range": "16-17"}]


# ── E7: đáp án ngoài lựa chọn (LISTENING-ANSWER-IN-OPTIONS-1 / D-243) ────────

def test_script_e7_flags_out_of_options_answers_and_skips_gapfill(monkeypatch):
    import scripts.audit_imported_test_content as mod

    assert "E7" in CLASS_NAMES
    exs = [
        {
            "id": "ex-mcq",
            "content_id": "c1",
            "order_num": 1,
            "payload": {
                "template_kind": "mcq_3option",
                "questions": [
                    {"q_num": 1, "prompt": "Valid MCQ", "options": [{"letter": "A"}, {"letter": "B"}, {"letter": "C"}]},
                    {"q_num": 2, "prompt": "Bad MCQ", "options": [{"letter": "A"}, {"letter": "B"}, {"letter": "C"}]},
                    {"q_num": 3, "prompt": "Het-block word answer"},
                ],
                "answers": [
                    {"q_num": 1, "answer": "B", "alternatives": []},
                    {"q_num": 2, "answer": "F", "alternatives": []},
                    {"q_num": 3, "answer": "Brighton", "alternatives": []},
                ],
            },
        },
        {
            "id": "ex-multi",
            "content_id": "c1",
            "order_num": 2,
            "payload": {
                "template_kind": "mcq_multi",
                "metadata": {"match_options": [{"letter": ch, "text": f"Opt {ch}"} for ch in "ABCDE"]},
                "questions": [{"q_num": 4, "prompt": "Pick 1"}, {"q_num": 5, "prompt": "Pick 2"}],
                "answers": [
                    {"q_num": 4, "answer": "B, D", "alternatives": []},
                    {"q_num": 5, "answer": "B, G", "alternatives": []},
                ],
            },
        },
    ]
    rows = {
        "listening_tests": [{"id": "t1", "test_id": "ILR-LIS-E7"}],
        "reading_tests": [],
        "listening_content": [{"id": "c1", "section_num": 1}],
        "reading_passages": [],
    }
    monkeypatch.setattr(mod, "fetch", lambda table, cols, **eq: rows[table])
    monkeypatch.setattr(mod.supabase_admin, "table", lambda _t: _FakeQuery(exs), raising=False)
    report = mod.audit(None, {"answerable"}, "ILR-LIS-E7", "ILR-RDG-E7")
    e7 = [i for i in report["listening"]["ILR-LIS-E7"] if i["class"] == "E7"]
    assert e7 == [
        {"class": "E7", "exercise": "ex-mcq", "q": 2, "kind": "mcq_3option", "outside": ["F"], "allowed": ["A", "B", "C"]},
        {"class": "E7", "exercise": "ex-multi", "q": 5, "kind": "mcq_multi", "outside": ["B, G"], "allowed": list("ABCDE")},
    ]
