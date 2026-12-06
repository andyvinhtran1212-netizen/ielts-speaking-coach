from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from services.grammar_content import grammar_service
from services.grammar_learning_blocks import inject_learning_blocks, validate_learning_blocks


def _check_block() -> dict:
    return {
        "id": "sample-check",
        "type": "check",
        "title": "Chọn đáp án",
        "prompt": "Câu nào đúng?",
        "options": [
            {"text": "She is student.", "feedback": "Thiếu mạo từ."},
            {"text": "She is a student.", "feedback": "Có determiner."},
        ],
        "correct_index": 1,
        "kp_anchor": "articles.overview",
    }


def test_check_block_validates_and_renders_escaped_html():
    blocks, errors = validate_learning_blocks(
        [_check_block()], "<!-- learning-block: sample-check -->",
    )
    assert errors == []
    blocks[0]["prompt"] = '<img src=x onerror="alert(1)">'
    rendered = inject_learning_blocks(
        "<p>Before</p><!-- learning-block: sample-check --><p>After</p>",
        blocks,
        article_slug="articles",
    )
    assert 'data-learning-block="sample-check"' in rendered
    assert "&lt;img" in rendered
    assert '<img src=x' not in rendered
    assert 'data-kp-anchor="articles.overview"' in rendered


def test_validator_rejects_orphan_marker_and_invalid_answer_index():
    bad = _check_block()
    bad["correct_index"] = 9
    _, errors = validate_learning_blocks(
        [bad], "<!-- learning-block: missing-block -->",
    )
    assert any("correct_index" in error for error in errors)
    assert any("has no body marker" in error for error in errors)
    assert any("has no frontmatter block" in error for error in errors)


def test_loader_exposes_learning_blocks_on_every_article():
    missing = [slug for slug, article in grammar_service.articles_by_slug.items() if "learning_blocks" not in article]
    assert not missing


def _all_ten_figure_blocks() -> list[dict]:
    return [
        {
            "id": "fig-sa",
            "type": "figure",
            "figure": "sentence-anatomy",
            "variant": "tree",
            "title": "Năm khung cơ bản tạo câu",
            "alt_vi": "Câu gồm Chủ ngữ và Vị ngữ theo mô hình cây.",
            "lang": "en",
            "rows": [
                {
                    "parts": [
                        {"text": "A friend from Hue", "role": "S"},
                        {"text": "arrived", "role": "V"},
                        {"text": "yesterday", "role": "A", "optional": True},
                    ],
                    "formula": "S + V + (A)",
                }
            ],
        },
        {
            "id": "fig-np",
            "type": "figure",
            "figure": "noun-phrase",
            "title": "Cụm danh từ mở rộng",
            "alt_vi": "Danh từ chính students đứng giữa phần bổ nghĩa trước và sau.",
            "head": "students",
            "before": [{"text": "the <img src=x onerror=alert(1)> new", "label_vi": "Mạo từ + tính từ"}],
            "after": [{"text": "who joined last week", "n": 1}],
            "verb": {"text": "work hard", "note_vi": "Chia theo students"},
            "inner": {"text": "the <script>bad()</script> class", "head": "class"},
        },
        {
            "id": "fig-tl",
            "type": "figure",
            "figure": "timeline",
            "title": "So sánh Hiện tại hoàn thành và Quá khứ đơn",
            "alt_vi": "Hai thanh thời gian đối chiếu hành động kéo dài tới hiện tại và điểm đã chấm dứt.",
            "bars": [
                {
                    "tense": "Present Perfect",
                    "sentence": "I have lived here since 2021.",
                    "kind": "span",
                    "from": "2021",
                    "to": "now",
                    "note_vi": "Còn tiếp tục",
                },
                {
                    "tense": "Past Simple",
                    "sentence": "I visited Hue in 2021.",
                    "kind": "point",
                    "to": "past",
                    "note_vi": "Đã chấm dứt",
                },
            ],
        },
        {
            "id": "fig-vs",
            "type": "figure",
            "figure": "voice-shift",
            "title": "Đổi câu chủ động sang bị động",
            "alt_vi": "Tân ngữ chuyển lên đầu thành chủ ngữ bị động; by the chef có thể bỏ.",
            "source": [
                {"key": "a", "text": "The chef", "role": "S"},
                {"key": "b", "text": "cooked", "role": "V"},
                {"key": "c", "text": "the soup", "role": "O"},
            ],
            "target": [
                {"key": "c", "text": "The soup", "role": "S mới"},
                {"key": "b", "text": "was cooked", "role": "be + V3"},
                {"key": "a", "text": "by the chef", "role": "by + tác nhân", "optional": True},
            ],
            "moves": [
                {"n": 1, "from": "c", "to": "c", "required": True},
                {"n": 2, "from": "b", "to": "b", "required": True},
                {"n": 3, "from": "a", "to": "a", "required": False},
            ],
        },
        {
            "id": "fig-cl",
            "type": "figure",
            "figure": "clause-levels",
            "title": "Cấu trúc mệnh đề nhiều tầng",
            "alt_vi": "Câu gồm mệnh đề chính tầng 1, mệnh đề nhượng bộ tầng 2 và mệnh đề quan hệ tầng 3.",
            "sentence": "Although the café was crowded, she stayed to finish the essay that was due.",
            "levels": [
                {"level": 1, "parts": [{"text": "she stayed", "role": "Mệnh đề chính"}]},
                {"level": 2, "parts": [{"text": "Although the café was crowded", "role": "Nhượng bộ"}]},
                {"level": 3, "parts": [{"text": "that was due", "role": "Quan hệ lồng"}]},
            ],
        },
        {
            "id": "fig-mp",
            "type": "figure",
            "figure": "morphemes",
            "title": "Mổ xẻ hình vị từ loại",
            "alt_vi": "Từ unforgettable tách thành tiền tố un, gốc forget và hậu tố able.",
            "words": [
                {
                    "meaning_vi": "khó quên (tính từ)",
                    "pieces": [
                        {"text": "un-", "kind": "prefix", "label_vi": "phủ định"},
                        {"text": "forget", "kind": "root", "label_vi": "gốc động từ"},
                        {"text": "-able", "kind": "derivational", "label_vi": "hậu tố tính từ"},
                    ],
                },
                {
                    "pieces": [
                        {"text": "walk", "kind": "root", "label_vi": "gốc"},
                        {"text": "-ed", "kind": "inflectional", "label_vi": "chia thì"},
                    ]
                },
            ],
        },
        {
            "id": "fig-ag",
            "type": "figure",
            "figure": "agreement",
            "title": "Hòa hợp chủ vị bỏ qua cụm xen giữa",
            "alt_vi": "Chủ ngữ số ít The quality nối với động từ số ít depends, bỏ qua cụm of these ingredients.",
            "tokens": ["The", "quality", "of", "these", "ingredients", "depends", "on", "weather."],
            "interrupter": {"from": 2, "to": 4},
            "pairs": [{"n": 1, "subject": 1, "verb": 5, "main": True, "note_vi": "Số ít đi với depends"}],
        },
        {
            "id": "fig-ep",
            "type": "figure",
            "figure": "error-pair",
            "title": "Sửa lỗi thiếu động từ to be",
            "alt_vi": "Đối chiếu câu sai thiếu be và câu đúng thêm is.",
            "pairs": [
                {
                    "wrong": {"before": "My hometown", "error": "very peaceful.", "after": ""},
                    "right": {"before": "My hometown", "fix": "is very peaceful.", "after": ""},
                    "reason_vi": "Tính từ peaceful cần động từ nối is.",
                }
            ],
        },
        {
            "id": "fig-rt",
            "type": "figure",
            "figure": "role-translation",
            "title": "Khác trật tự cụm danh từ Anh – Việt",
            "alt_vi": "Cụm danh từ tiếng Anh đặt bổ ngữ trước danh từ, tiếng Việt đảo ngược sau danh từ.",
            "rows": [
                {"role": "S", "en": "A quiet café", "vi": "Một quán cà phê yên tĩnh"},
                {"role": "V", "en": "helps", "vi": "giúp"},
            ],
            "inner": {
                "en": ["quiet", "café"],
                "vi": ["quán cà phê", "yên tĩnh"],
                "swaps": [[0, 1], [1, 0]],
                "note_vi": "Tính từ đảo ra sau danh từ trong tiếng Việt.",
            },
        },
        {
            "id": "fig-ws",
            "type": "figure",
            "figure": "word-slot",
            "title": "Chọn từ loại đứng sau giới từ",
            "alt_vi": "Ô trống sau giới từ without cần danh từ hoặc V-ing; chỉ hesitation đúng.",
            "parts": [
                {"text": "She answered", "label_vi": "S + V"},
                {"text": "without", "label_vi": "Giới từ", "clue": True},
                {"blank": True, "need_vi": "Danh từ"},
            ],
            "options": [
                {"key": "A", "text": "hesitate", "pos_vi": "Động từ"},
                {"key": "B", "text": "hesitation", "pos_vi": "Danh từ", "correct": True},
                {"key": "C", "text": "hesitant", "pos_vi": "Tính từ"},
            ],
        },
    ]


def test_all_ten_figure_schemas_validate_escape_and_render():
    all_figs = _all_ten_figure_blocks()
    # Validate in batches of 4 because each article caps figures at 4.
    for start in range(0, len(all_figs), 4):
        batch = all_figs[start : start + 4]
        body = "\n\n".join(f"<!-- learning-block: {item['id']} -->" for item in batch)
        blocks, errors = validate_learning_blocks(batch, body)
        assert errors == []
        assert len(blocks) == len(batch)

        html = inject_learning_blocks(body, blocks, article_slug="test-article")
        for idx, item in enumerate(batch, start=1):
            assert f'class="gw-fig gw-fig--{item["figure"]}"' in html
            assert f'id="fig-{idx}"' in html
            assert f'<strong>Hình {idx}.</strong>' in html
            assert 'role="img"' in html
            assert f'aria-label="{item["alt_vi"]}"' in html
            assert 'lang="en"' in html
        assert "<script>" not in html
        assert "<img src=x" not in html

        if any(item["figure"] in {"timeline", "voice-shift", "agreement", "role-translation"} or item.get("variant") == "tree" for item in batch):
            assert 'aria-hidden="true"' in html


def test_figure_cap_of_four_and_invalid_figure_skip_without_breaking_article(tmp_path):
    all_figs = _all_ten_figure_blocks()[:5]
    body = "\n\n".join(f"<!-- learning-block: {item['id']} -->" for item in all_figs)
    blocks, errors = validate_learning_blocks(all_figs, body)
    assert len(blocks) == 4
    assert any("max 4 figure blocks" in err for err in errors)

    rendered = inject_learning_blocks(body, blocks, article_slug="cap-test")
    assert 'id="fig-4"' in rendered
    assert 'id="fig-5"' not in rendered

    # Bad figure (7 parts in sentence-anatomy + word-slot with 2 correct options + invalid figure type)
    bad_blocks = [
        {
            "id": "bad-sa",
            "type": "figure",
            "figure": "sentence-anatomy",
            "title": "Too many parts",
            "alt_vi": "Mô tả",
            "rows": [{"parts": [{"text": f"p{i}", "role": "S"} for i in range(7)]}],
        },
        {
            "id": "bad-ws",
            "type": "figure",
            "figure": "word-slot",
            "title": "Two correct",
            "alt_vi": "Mô tả",
            "parts": [{"text": "in", "clue": True}, {"blank": True, "need_vi": "Danh từ"}],
            "options": [
                {"key": "A", "text": "time", "pos_vi": "N", "correct": True},
                {"key": "B", "text": "place", "pos_vi": "N", "correct": True},
            ],
        },
        all_figs[0],
    ]
    bad_body = (
        "# Sample\n\n"
        "<!-- learning-block: bad-sa -->\n\n"
        "<!-- learning-block: bad-ws -->\n\n"
        "<!-- learning-block: fig-sa -->\n"
    )
    valid_only, bad_errors = validate_learning_blocks(bad_blocks, bad_body)
    assert len(valid_only) == 1
    assert any("exceeds max 6" in err for err in bad_errors)
    assert any("exactly 1 option with correct: true" in err for err in bad_errors)

    rendered_bad = inject_learning_blocks(bad_body, valid_only, article_slug="bad-test")
    assert 'data-figure-id="bad-sa"' not in rendered_bad
    assert 'data-figure-id="bad-ws"' not in rendered_bad
    # The single surviving figure becomes Hình 1 sequentially.
    assert 'id="fig-1"' in rendered_bad
    assert "<strong>Hình 1.</strong>" in rendered_bad

    # End-to-end parser resilience via GrammarContentService._parse_file
    md_file = tmp_path / "sample-article.md"
    md_file.write_text(
        "---\n"
        "title: Sample\n"
        "slug: sample-article\n"
        "category: tenses\n"
        "summary: Summary\n"
        "level: B1\n"
        "difficulty: co-ban\n"
        "band_relevance: ['5.5']\n"
        "speaking_relevance: high\n"
        "writing_relevance: high\n"
        "pathways: ['core']\n"
        "common_error_tags: []\n"
        "tags: []\n"
        "order: 1\n"
        "reading_time: 2\n"
        "last_updated: '2026-12-06'\n"
        "status: draft\n"
        "learning_blocks:\n"
        "  - id: broken-fig\n"
        "    type: figure\n"
        "    figure: timeline\n"
        "    title: Broken\n"
        "    alt_vi: Broken\n"
        "    bars: []\n"
        "---\n\n"
        "Paragraph survives.\n\n"
        "<!-- learning-block: broken-fig -->\n",
        encoding="utf-8",
    )
    doc = grammar_service._parse_file(md_file)
    assert doc is not None
    assert "Paragraph survives." in doc["html"]
    assert "broken-fig" not in doc["html"]


def test_duplicate_figure_marker_does_not_exceed_cap_four(tmp_path, caplog):
    import logging

    md_file = tmp_path / "dup-article.md"
    md_file.write_text(
        "---\n"
        "title: Duplicate marker cap test\n"
        "slug: dup-article\n"
        "category: tenses\n"
        "summary: Summary\n"
        "level: B1\n"
        "difficulty: co-ban\n"
        "band_relevance: ['5.5']\n"
        "speaking_relevance: high\n"
        "writing_relevance: high\n"
        "pathways: ['core']\n"
        "common_error_tags: []\n"
        "tags: []\n"
        "order: 1\n"
        "reading_time: 2\n"
        "last_updated: '2026-12-06'\n"
        "status: draft\n"
        "learning_blocks:\n"
        "  - id: f1\n"
        "    type: figure\n"
        "    figure: error-pair\n"
        "    title: F1\n"
        "    alt_vi: F1 alt\n"
        "    pairs: [{wrong: {error: 'a'}, right: {fix: 'b'}, reason_vi: 'r'}]\n"
        "  - id: f2\n"
        "    type: figure\n"
        "    figure: error-pair\n"
        "    title: F2\n"
        "    alt_vi: F2 alt\n"
        "    pairs: [{wrong: {error: 'a'}, right: {fix: 'b'}, reason_vi: 'r'}]\n"
        "  - id: f3\n"
        "    type: figure\n"
        "    figure: error-pair\n"
        "    title: F3\n"
        "    alt_vi: F3 alt\n"
        "    pairs: [{wrong: {error: 'a'}, right: {fix: 'b'}, reason_vi: 'r'}]\n"
        "  - id: f4\n"
        "    type: figure\n"
        "    figure: error-pair\n"
        "    title: F4\n"
        "    alt_vi: F4 alt\n"
        "    pairs: [{wrong: {error: 'a'}, right: {fix: 'b'}, reason_vi: 'r'}]\n"
        "---\n\n"
        "<!-- learning-block: f1 -->\n\n"
        "<!-- learning-block: f2 -->\n\n"
        "<!-- learning-block: f3 -->\n\n"
        "<!-- learning-block: f4 -->\n\n"
        "<!-- learning-block: f4 -->\n",
        encoding="utf-8",
    )
    with caplog.at_level(logging.WARNING):
        doc = grammar_service._parse_file(md_file)
    assert doc is not None
    assert doc["html"].count("<figure ") == 4
    assert 'id="fig-4"' in doc["html"]
    assert 'id="fig-5"' not in doc["html"]
    assert "Hình 5" not in doc["html"]
    assert any("appears more than once" in rec.message for rec in caplog.records)


def test_timeline_span_endpoints_distinguish_past_now_and_ongoing():
    import re

    blocks_raw = [
        {
            "id": "tl-past-now",
            "type": "figure",
            "figure": "timeline",
            "title": "Completed past vs reaching now",
            "alt_vi": "So sánh hành động kết thúc trong quá khứ với hành động chạm hiện tại.",
            "bars": [
                {
                    "tense": "Past Simple",
                    "sentence": "I lived in Hanoi for five years.",
                    "kind": "span",
                    "from": "2015",
                    "to": "past",
                },
                {
                    "tense": "Present Perfect",
                    "sentence": "I have lived in Hanoi since 2021.",
                    "kind": "span",
                    "from": "2021",
                    "to": "now",
                },
            ],
        },
        {
            "id": "tl-ongoing",
            "type": "figure",
            "figure": "timeline",
            "title": "Ongoing span",
            "alt_vi": "Hành động tiếp diễn qua hiện tại.",
            "bars": [
                {
                    "tense": "Present Perfect Continuous",
                    "sentence": "I have been studying since morning.",
                    "kind": "span",
                    "from": "morning",
                    "to": "ongoing",
                }
            ],
        },
    ]
    body = "<!-- learning-block: tl-past-now -->\n\n<!-- learning-block: tl-ongoing -->"
    blocks, errors = validate_learning_blocks(blocks_raw, body)
    assert errors == []
    html = inject_learning_blocks(body, blocks, article_slug="tl-endpoints")
    # Extract all span lines' x2 coordinates in order: completed-past (< 410), present-reaching (== 410), ongoing (> 410)
    span_x2 = [
        int(val)
        for val in re.findall(r'<line x1="135" y1="\d+" x2="(\d+)" y2="\d+" class="gw-tl-span" />', html)
    ]
    assert len(span_x2) == 3
    past_end, now_end, ongoing_end = span_x2
    assert past_end < now_end == 410 < ongoing_end
    assert 'class="gw-tl-dot gw-tl-dot--open"' in html


def test_pilot_five_articles_validate_and_render_figures_cleanly(caplog):
    import logging
    from pathlib import Path

    content_root = Path(__file__).resolve().parents[1] / "content"
    pilot_paths = [
        content_root / "sentence-structures" / "simple-sentence.md",
        content_root / "grammar-for-meaning" / "conditionals.md",
        content_root / "error-clinic" / "subject-verb-agreement.md",
        content_root / "sentence-structures" / "relative-clauses.md",
        content_root / "tenses" / "present-perfect.md",
    ]
    with caplog.at_level(logging.WARNING, logger="services.grammar_content"):
        for md_path in pilot_paths:
            doc = grammar_service._parse_file(md_path)
            assert doc is not None, f"Failed to parse {md_path}"
            fig_blocks = [b for b in doc["learning_blocks"] if b.get("type") == "figure"]
            assert 1 <= len(fig_blocks) <= 4, f"Expected 1..4 figure blocks in {md_path.name}"
            html = doc["html"]
            assert html.count("<figure ") == len(fig_blocks)
            assert "<!-- learning-block:" not in html
            assert "<script" not in html.lower()
            for n in range(1, len(fig_blocks) + 1):
                assert f'id="fig-{n}"' in html
                assert f"<strong>Hình {n}.</strong>" in html
                assert f'href="#fig-{n}"' in html
            assert 'role="img"' in html
            assert 'aria-label="' in html
            assert 'lang="en"' in html
    assert not [rec for rec in caplog.records if rec.name == "services.grammar_content"], (
        f"Unexpected grammar_content warnings: {[r.message for r in caplog.records]}"
    )
    simple_doc = grammar_service._parse_file(content_root / "sentence-structures" / "simple-sentence.md")
    assert simple_doc is not None
    assert "Birds" in simple_doc["html"]
    assert "a gift" in simple_doc["html"]
    assert "S + V + O + O" in simple_doc["html"]
    rel_doc = grammar_service._parse_file(content_root / "sentence-structures" / "relative-clauses.md")
    assert rel_doc is not None
    assert "Cụm lồng bên trong" not in rel_doc["html"]
    assert "chính: <strong" not in rel_doc["html"]
