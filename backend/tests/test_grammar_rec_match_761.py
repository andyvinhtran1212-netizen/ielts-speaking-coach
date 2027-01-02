"""Behavioral regression tests for Mục 761 (GRAMMAR-REC-WRONG-ARTICLE-1).

Pins `grammar_service.find_best_match` across:
  1. All 42 curated sentences from `AVER-TIEN-DO/muc-cho-antigravity/761-42-cau.txt`.
  2. All 10 THÔ misrouted sentences from `01-BRAINSTORM.md` (Bản 1.1).
  3. Point-2 non-hijack guards, new `động từ sau '...'` rule, and point-5 fixes.
  4. Quoted student-English trap cases for every new rule plus the `mạo từ` guard.
  5. Single-fragment tie suppression (incl. `noun`/`nouns` counted as one) while
     preserving existing preposition/article family routing.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from services.grammar_content import grammar_service


# ── 1. All 42 sentences from 761-42-cau.txt ─────────────────────────────────
CASES_42: list[tuple[str, str | None]] = [
    ("Dùng tính từ thay cho trạng từ", "adjective-vs-adverb"),
    ("Nhầm tính từ đuôi -ed và -ing", "participial-adjectives"),
    ("Lặp chủ ngữ", "double-subject-errors"),
    ("Thừa chủ ngữ: 'my mother she'", "double-subject-errors"),
    ("Câu điều kiện loại 2 sai thì", "conditionals"),
    ("Sai thì quá khứ đơn", "past-simple"),
    ("Sai thì hiện tại hoàn thành", "present-perfect"),
    ("Sai thì hiện tại đơn", "present-simple"),
    ("Sai thì tương lai", "future-forms"),
    ("Sai thì", "tense-consistency"),
    (
        "Sai thì hiện tại đơn trong ngữ cảnh quá khứ — 'It is a lego' nên là 'It was a lego'",
        "tense-consistency",
    ),
    ("Sai thì: dùng hiện tại đơn thay vì quá khứ đơn", "tense-consistency"),
    ("Dùng sai 'used to'", "used-to-be-used-to-get-used-to"),
    ("Câu nối bằng dấu phẩy (run-on)", "run-on-sentences"),
    ("Dùng 'although' kèm 'but'", "although-though-even-though"),
    ("Thiếu chủ ngữ trong mệnh đề", "missing-subjects"),
    ("Sai động từ", None),
    ("Sai dạng động từ", None),
    ("Chia động từ sai với chủ ngữ số ít", "subject-verb-agreement"),
    ("Thiếu 's' ở ngôi thứ ba số ít", "present-simple"),
    ("Danh từ số nhiều thiếu 's'", "countable-vs-uncountable"),
    ("Sai danh từ", None),
    ("Sai chủ ngữ", None),
    ("Sai mệnh đề", None),
    ("Sai trật tự từ", "word-order"),
    ("Thiếu giới từ 'to' sau 'listen'", "grammatical-collocations"),
    ("Sai giới từ: 'although I depend of him'", "grammatical-collocations"),
    ("So sánh kép 'more better'", "comparison"),
    ("Sai đại từ", "relative-clauses"),
    ("Dùng sai bị động", "passive-voice"),
    ("Sai mệnh đề quan hệ", "relative-clauses"),
    ("Dùng sai cho 'he go'", None),
    ("Dùng 'very' với động từ", "missing-main-verbs"),
    ("Câu hỏi sai trật tự", None),
    ("Thiếu trợ động từ", None),
    ("Danh từ không đếm được 'informations'", "countable-vs-uncountable"),
    ("Thiếu mạo từ 'the'", "article-errors"),
    ("Dùng sai 'should'", "modal-verbs"),
    ("Dùng danh từ thay cho tính từ", "word-form-errors"),
    ("Sai trạng từ chỉ tần suất", None),
    ("Sai cấu trúc câu", None),
    ("Thiếu từ nối", "discourse-markers-spoken"),
]


@pytest.mark.parametrize("issue,expected_slug", CASES_42)
def test_42_curated_cases(issue: str, expected_slug: str | None) -> None:
    match = grammar_service.find_best_match(issue)
    got = match["slug"] if match else None
    assert got == expected_slug, f"{issue!r}: expected {expected_slug!r}, got {got!r} ({match})"


# ── 2. All 10 THÔ sentences (Bản 1.1) ───────────────────────────────────────
THO_10_CASES: list[tuple[str, str]] = [
    ("Dùng tính từ thay cho trạng từ", "adjective-vs-adverb"),
    ("Nhầm tính từ đuôi -ed và -ing", "participial-adjectives"),
    ("Lặp chủ ngữ", "double-subject-errors"),
    ("Thừa chủ ngữ: 'my mother she'", "double-subject-errors"),
    ("Câu điều kiện loại 2 sai thì", "conditionals"),
    ("Sai thì quá khứ đơn", "past-simple"),
    ("Sai thì hiện tại hoàn thành", "present-perfect"),
    ("Dùng sai 'used to'", "used-to-be-used-to-get-used-to"),
    ("Câu nối bằng dấu phẩy (run-on)", "run-on-sentences"),
    ("Dùng 'although' kèm 'but'", "although-though-even-though"),
]


@pytest.mark.parametrize("issue,expected_slug", THO_10_CASES)
def test_tho_10_cases_resolve_to_exact_article(issue: str, expected_slug: str) -> None:
    match = grammar_service.find_best_match(issue)
    assert match is not None and match["slug"] == expected_slug, (
        f"{issue!r}: expected {expected_slug!r}, got {match!r}"
    )


# ── 3. Point 2 non-hijack, new rule, and point 5 cases ──────────────────────
POINT_2_AND_5_CASES: list[tuple[str, set[str | None]]] = [
    ("Thiếu chủ ngữ trong câu điều kiện", {"missing-subjects"}),
    ("Sai trật tự: tính từ đứng sau trạng từ", {"word-order"}),
    ("Hai chủ ngữ nối bằng 'and' cần động từ số nhiều", {"subject-verb-agreement"}),
    ("Sai dạng động từ sau 'want'", {"gerund-vs-infinitive"}),
    ("Sai dạng động từ sau \u2018enjoy\u2019", {"gerund-vs-infinitive"}),
    ("Động từ thứ hai chủ ngữ số ít chưa chia", {"subject-verb-agreement", None}),
    ("Sai danh từ", {None}),
    ("Dùng danh từ thay cho tính từ", {"word-form-errors", None}),
    ("Sai cấu trúc câu", {None}),
]


@pytest.mark.parametrize("issue,allowed", POINT_2_AND_5_CASES)
def test_point_2_and_5_requirements(issue: str, allowed: set[str | None]) -> None:
    match = grammar_service.find_best_match(issue)
    got = match["slug"] if match else None
    assert got in allowed, f"{issue!r}: expected one of {allowed!r}, got {got!r} ({match})"


def test_double_subject_rule_ignores_hai_and_trung() -> None:
    # "hai" and "trùng" must never trigger double-subject-errors.
    for issue in (
        "Hai chủ ngữ nối bằng 'and' cần động từ số nhiều",
        "Trùng chủ ngữ trong câu",
    ):
        match = grammar_service.find_best_match(issue)
        assert match is None or match["slug"] != "double-subject-errors", (
            f"{issue!r} must not route to double-subject-errors, got {match!r}"
        )


# ── 4. Quoted student-English trap & positive cases per new rule ────────────
QUOTED_TRAP_CASES: list[tuple[str, str | None]] = [
    # double-subject-errors
    ("Lặp chủ ngữ: 'my mother she went home'", "double-subject-errors"),
    ("Dùng sai từ: 'my mother she went'", None),
    # conditionals
    ("Câu điều kiện loại 1: 'if it rain I stay'", "conditionals"),
    ("Thiếu mạo từ: 'if I were you I would go'", "article-errors"),
    # run-on-sentences
    ("Câu nối bằng dấu phẩy: 'I went home, I slept'", "run-on-sentences"),
    ("Thiếu mạo từ: 'this is a run-on sentence'", "article-errors"),
    # adjective-vs-adverb
    ("Dùng tính từ thay cho trạng từ: 'she sings beautiful'", "adjective-vs-adverb"),
    ("Sai mạo từ: 'tính từ thay cho trạng từ'", "articles"),
    # participial-adjectives
    ("Nhầm tính từ đuôi '-ed' và '-ing' trong 'interested in music'", "participial-adjectives"),
    ("Dùng tính từ 'interesting' chưa hợp ngữ cảnh", None),
    # used-to-be-used-to-get-used-to
    ("Dùng sai 'used to' trong 'I used to went'", "used-to-be-used-to-get-used-to"),
    (
        "Thiếu chủ ngữ rõ ràng: 'I used to use it for learning English, but also in the workplace'",
        "missing-subjects",
    ),
    # although-though-even-though
    ("Dùng 'although' kèm 'but' trong 'although I tried but failed'", "although-though-even-though"),
    ("Sai giới từ: 'although I depend of him'", "grammatical-collocations"),
    # gerund-vs-infinitive
    ("Sai dạng động từ sau 'enjoy' ('enjoy to swim')", "gerund-vs-infinitive"),
    ("Thiếu mạo từ trước động từ: 'I want to go'", "article-errors"),
    # word-form-errors
    ("Dùng danh từ thay cho tính từ: 'a success team'", "word-form-errors"),
    ("Thiếu mạo từ: 'danh từ thay cho tính từ'", "article-errors"),
    # specific tense name after "sai thì"
    ("Sai thì quá khứ đơn: 'I go yesterday'", "past-simple"),
    ("Sai thì hiện tại hoàn thành tiếp diễn: 'I work here since 2020'", "present-perfect-continuous"),
    ("Sai giới từ: 'sai thì quá khứ đơn'", "grammatical-collocations"),
    # word-order
    ("Sai trật tự: tính từ đứng sau trạng từ ('a very big red')", "word-order"),
    # subject-verb-agreement
    ("Chủ ngữ số ít nhưng động từ chưa chia: 'he go to school'", "subject-verb-agreement"),
    # article guard disables new rules when "mạo từ" appears outside quotes
    ("Sai thì: 'he go' và thiếu mạo từ", "article-errors"),
    # generic bare structure with quoted student sentence
    ("Sai cấu trúc câu: 'he go yesterday'", None),
    # Conditional-pass additions (Xưởng 0020):
    ("Sai dạng động từ sau 'can'", "modal-verbs"),
    ("Sai dạng động từ sau 'should'", "modal-verbs"),
    ("Sai dạng động từ sau 'he'", "subject-verb-agreement"),
    ("Sai số nhiều", "countable-vs-uncountable"),
    ("Thiếu số nhiều", "countable-vs-uncountable"),
    # Pre-merge conditional fixes (thư 0015 §1):
    ("Sai mệnh đề điều kiện", "conditionals"),
    ("Dùng sai mệnh đề if", "conditionals"),
    ("Câu đơn giản, thiếu mệnh đề quan hệ và câu điều kiện", "relative-clauses"),
    ("Cần dùng thêm câu phức như mệnh đề quan hệ, câu điều kiện", "relative-clauses"),
    ("Chưa có cấu trúc phức như câu điều kiện hoặc mệnh đề quan hệ", "relative-clauses"),
]


@pytest.mark.parametrize("issue,expected_slug", QUOTED_TRAP_CASES)
def test_quoted_english_traps_and_positive_examples(
    issue: str, expected_slug: str | None
) -> None:
    match = grammar_service.find_best_match(issue)
    got = match["slug"] if match else None
    assert got == expected_slug, f"{issue!r}: expected {expected_slug!r}, got {got!r} ({match})"


def test_missing_verb_with_singular_subject_not_subject_verb_agreement() -> None:
    issue = "Thiếu động từ, chủ ngữ số ít"
    match = grammar_service.find_best_match(issue)
    assert match is None or match["slug"] != "subject-verb-agreement", (
        f"{issue!r} must not route to subject-verb-agreement, got {match!r}"
    )


@pytest.mark.parametrize("issue,expected_slug", [
    ("Sai mệnh đề điều kiện", "conditionals"),
    ("Dùng sai mệnh đề if", "conditionals"),
    ("Thiếu mệnh đề chính sau mệnh đề if", "conditionals"),
    ("Thiếu mệnh đề chính sau 'if'", "conditionals"),
    ("Sai mệnh đề ‘if’", "conditionals"),
    ("Mệnh đề if thiếu chủ ngữ", "missing-subjects"),
    # A comment naming both keeps the relative-clause article.
    ("Sai mệnh đề quan hệ và câu điều kiện", "relative-clauses"),
    ("Thiếu đại từ quan hệ trong câu điều kiện", "relative-clauses"),
    ("Lỗi cấu trúc câu phức (mệnh đề quan hệ, câu điều kiện)", "relative-clauses"),
])
def test_conditional_clause_wording_and_relative_clause_priority(
    issue: str, expected_slug: str
) -> None:
    match = grammar_service.find_best_match(issue)
    assert match is not None and match["slug"] == expected_slug, (issue, match)


@pytest.mark.parametrize("issue,expected_slug", [
    # The apostrophe of a contraction is not a quotation mark: the Vietnamese
    # words between two quoted examples must still be read (bot review, #3848).
    ('Sai thì hiện tại đơn: "He doesn\'t work" thay vì "He didn\'t work"', "tense-consistency"),
    ("Sai thì hiện tại đơn: “He doesn’t work” thay vì “He didn’t work”", "tense-consistency"),
    ("Sai thì hiện tại đơn: 'He doesn't work' thay vì 'He didn't work'", "tense-consistency"),
    ("Sai thì hiện tại đơn: ‘He doesn’t work’ thay vì ‘He didn’t work’", "tense-consistency"),
    ("Sai thì hiện tại hoàn thành: \"I've been\" -> \"I was\"", "tense-consistency"),
    ("Lỗi \"don't\" và thiếu mạo từ \"a\" trước \"car\", câu điều kiện", "article-errors"),
    # The student's own words after a contraction stay hidden.
    ('Sai thì quá khứ đơn: "It\'s a run-on day"', "past-simple"),
    ("Thiếu mạo từ: \"it's a run-on sentence\"", "article-errors"),
])
def test_contractions_do_not_end_a_quoted_example(issue: str, expected_slug: str) -> None:
    match = grammar_service.find_best_match(issue)
    assert match is not None and match["slug"] == expected_slug, (issue, match)


@pytest.mark.parametrize(
    "issue, expected",
    [
        # "chia" routes to the curated "chia động từ sai" / "động từ không chia" keywords.
        ("Động từ không chia theo chủ ngữ: 'she go'", "subject-verb-agreement"),
        ("Động từ chưa chia theo chủ ngữ", "subject-verb-agreement"),
        ("Sai chia động từ: 'she have'", "subject-verb-agreement"),
        ("Chia động từ không đúng với chủ ngữ: 'he have'", "subject-verb-agreement"),
        # The tense named after "dùng"/"là" is the one the student used wrongly.
        ("Sai thì: dùng hiện tại đơn khi kể việc đã qua, 'I go there last year'", "tense-consistency"),
        ("Sai thì: kể việc đã xảy ra nhưng dùng hiện tại đơn", "tense-consistency"),
        ("Sai thì: dùng hiện tại tiếp diễn cho thói quen: 'I am going to school every day'", "tense-consistency"),
        # After "cần"/"phải" it is the tense to learn.
        ("Sai thì: cần dùng quá khứ đơn cho việc đã kết thúc: 'I have gone yesterday'", "past-simple"),
        ("Sai thì: phải dùng tương lai: 'tomorrow I go'", "future-forms"),
    ],
)
def test_wrong_tense_used_and_unconjugated_verb_keep_their_article(issue, expected):
    result = grammar_service.find_best_match(issue)
    assert result is not None and result["slug"] == expected


# ── Missing third-person -s, missing "be", and the subject after "động từ sau" ──
CASES_THIRD_PERSON_AND_BE: list[tuple[str, str | None]] = [
    ("Thiếu 's' ở động từ ngôi thứ ba số ít", "present-simple"),
    ("Động từ thiếu 's' ở ngôi thứ ba số ít", "present-simple"),
    ("Thiếu 's' ở ngôi thứ ba số ít", "present-simple"),
    ("Thiếu -s/-es cho động từ ngôi thứ ba số ít", "present-simple"),
    ("Động từ ngôi thứ ba số ít thiếu 's'", "present-simple"),
    ("Động từ ngôi thứ ba số ít thiếu đuôi -s", "present-simple"),
    ("Quên thêm 's' cho động từ ngôi thứ ba số ít", "present-simple"),
    ("Không thêm 's' cho động từ ngôi thứ ba số ít", "present-simple"),
    ("Không chia động từ ngôi thứ ba số ít", "present-simple"),
    ("Chưa chia động từ ở ngôi thứ ba số ít", "present-simple"),
    ("Sai chia động từ ngôi thứ ba số ít", "present-simple"),
    ("Động từ không chia theo ngôi thứ ba số ít", "subject-verb-agreement"),
    ("Động từ ngôi thứ ba thiếu s: \"she go\"", "present-simple"),
    ("Lỗi chia động từ: 'she go' thiếu 's'", "present-simple"),
    ("Thiếu động từ to be ở ngôi thứ ba số ít", "missing-main-verbs"),
    ("Thiếu chủ ngữ ngôi thứ ba", "missing-subjects"),
    ("Thiếu 's' sở hữu ở danh từ ngôi thứ ba", None),
    ("Thiếu động từ to be", "missing-main-verbs"),
    ("Thiếu động từ \"to be\"", "missing-main-verbs"),
    ("Thiếu to be trước tính từ", "missing-main-verbs"),
    ("Thiếu 'is' trước tính từ", "missing-main-verbs"),
    ("Thiếu trợ động từ 'is' trong câu hỏi", None),
    ("Thiếu 'are' trong câu hỏi", None),
    ("Thiếu 'be' trong câu bị động", "passive-voice"),
    ("Thiếu 'is' trong thì hiện tại tiếp diễn", "present-continuous"),
    ("Thiếu 'is' trước động từ thêm -ing", "present-continuous"),
    ("Thiếu động từ 'to be' trước V-ing", "present-continuous"),
    ("Thiếu 'is' trong 'She going to school'", "missing-main-verbs"),
    ("Thiếu 'are' trong 'There many people'", "there-is-there-are"),
    ("Thiếu động từ to be sau 'there'", "there-is-there-are"),
    ("Thiếu mạo từ, thiếu 'is'", "article-errors"),
    ("Động từ sau 'My mother' phải thêm s", "subject-verb-agreement"),
    ("Động từ sau 'the students' chia sai", "subject-verb-agreement"),
    ("Động từ sau 'my friends' chia sai", "subject-verb-agreement"),
    ("Động từ sau 'want' sai dạng", "gerund-vs-infinitive"),
    ("Động từ sau 'this' chia sai", "subject-verb-agreement"),
    ("Thiếu động từ chính", "missing-main-verbs"),
    ("Thiếu động từ trong câu", None),
    ("Sai động từ", None),
    # Near misses: each keeps the article it had, or gives none.
    ("Không cần thêm 's' vì không phải ngôi thứ ba số ít", None),
    ("Không thêm 's' sau 'does' dù là ngôi thứ ba", None),
    ("Thêm s vào động từ sau can với ngôi thứ ba", "modal-verbs"),
    ("Quên dùng 'has' cho ngôi thứ ba số ít", None),
    ("Thiếu 'has' ở thì hiện tại hoàn thành ngôi thứ ba", "present-perfect"),
    ("Thiếu tân ngữ ngôi thứ ba", None),
    ("Thiếu 's' ngôi thứ ba số ít: 'he go' → 'he goes'", "present-simple"),
    ("Động từ sau 'the importance of' phải thêm -ing", "gerund-vs-infinitive"),
    ("Động từ sau 'the best way to' phải là nguyên mẫu", "gerund-vs-infinitive"),
    ("Động từ sau 'my parents let me' sai dạng", "gerund-vs-infinitive"),
    ("Động từ sau 'my mother wants' phải là to V", "gerund-vs-infinitive"),
    ("Động từ sau 'my hobby is' phải thêm -ing", "gerund-vs-infinitive"),
    ("Động từ sau 'these' phải là 'are'", "subject-verb-agreement"),
    ("Thiếu 'be' sau động từ khuyết thiếu 'should'", "modal-verbs"),
    ("Thiếu 'is' ở mệnh đề quan hệ 'who my friend'", "relative-clauses"),
    ("Thiếu 'is' trong 'He over there'", "missing-main-verbs"),
    ("Thiếu 'is' trong 'He taller than me' (so sánh hơn)", "comparison"),
    ("Thiếu ‘is’ trước tính từ", "missing-main-verbs"),
    ("Thiếu 'be' sau 'should'", "modal-verbs"),
    ("Thiếu 's' ở danh từ 'student', động từ ngôi thứ ba đã đúng", "singular-vs-plural"),
    ("Động từ sau 'my mum made me' không cần chia", "gerund-vs-infinitive"),
]


@pytest.mark.parametrize("issue, expected", CASES_THIRD_PERSON_AND_BE)
def test_third_person_s_and_missing_be_route_to_their_article(issue: str, expected: str | None) -> None:
    match = grammar_service.find_best_match(issue)
    assert (match["slug"] if match else None) == expected


@pytest.mark.parametrize(
    "issue, slug, anchor",
    [
        ("Thiếu 's' ở động từ ngôi thứ ba số ít", "present-simple", "present-simple.common-mistake.third-person-s-drop"),
        ("Thiếu động từ to be", "missing-main-verbs", "missing-main-verbs.common-mistake.linking-verb-omission"),
    ],
)
def test_the_new_routes_open_the_right_section(issue: str, slug: str, anchor: str) -> None:
    found = grammar_service.find_best_anchor(issue, slug)
    assert (found.get("anchor_id") if isinstance(found, dict) else found) == anchor


def test_missing_be_in_used_to_prefers_used_to_article() -> None:
    match = grammar_service.find_best_match("Thiếu 'be' trong cấu trúc 'be used to'")
    assert match is not None
    assert match["slug"] == "used-to-be-used-to-get-used-to"
