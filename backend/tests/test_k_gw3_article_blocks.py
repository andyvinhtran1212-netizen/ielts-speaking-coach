"""K-GW3 tests: Tự kiểm tra cluster/open-answer (M1), H2 numbering (M4), group/prereqs (M5)."""
from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from models.grammar_content import GrammarArticleDocument  # noqa: E402
from services.grammar_content import _number_article_h2s, grammar_service  # noqa: E402
from services.grammar_learning_blocks import enhance_self_check_section  # noqa: E402


def _sample_check_html(block_id: str) -> str:
    return (
        f'<section class="gw-lab gw-lab--check" data-learning-block="{block_id}">'
        '<div class="gw-check" data-correct-index="0" data-kp-anchor="demo.a" data-article-slug="demo">'
        '<p class="gw-check-prompt">Prompt?</p>'
        '<div class="gw-check-options">'
        '<button type="button" class="gw-check-option" data-option-index="0"><span>A</span></button>'
        '<button type="button" class="gw-check-option" data-option-index="1"><span>B</span></button>'
        '</div>'
        '<p class="gw-check-feedback" role="status" aria-live="polite"></p>'
        '</div></section>'
    )


def test_enhance_self_check_section_clusters_checks_and_hides_open_answer():
    precheck = _sample_check_html("demo-precheck")
    c1 = _sample_check_html("demo-check-1")
    c2 = _sample_check_html("demo-check-2")
    raw = (
        f'<h2 id="tom-tat">Tóm tắt</h2>{precheck}'
        f'<h2 id="tu-kiem-tra">Tự kiểm tra</h2>{c1}\n{c2}\n'
        '<p><strong>Câu 4. Sửa câu sau.</strong></p>'
        '<p>Đáp án:</p><ol><li><em>Câu 1 đúng.</em></li><li><em>Câu 2 đúng.</em></li></ol>'
        '<a id="demo.tom-tat-nhanh" class="grammar-anchor"></a>'
        '<h2 id="tom-tat-nhanh">Tóm tắt nhanh</h2><p>Ghi nhớ.</p>'
    )
    out = enhance_self_check_section(raw, article_slug="demo")

    # Precheck before `#tu-kiem-tra` stays outside `.gw-check-cluster`.
    before_tkt = out.split('id="tu-kiem-tra"', 1)[0]
    assert 'data-learning-block="demo-precheck"' in before_tkt
    assert "gw-check-cluster" not in before_tkt

    # Inside `#tu-kiem-tra`, checks are wrapped with Kiểm tra + Làm lại controls.
    tkt_slice = out.split('id="tu-kiem-tra"', 1)[1].split('id="tom-tat-nhanh"', 1)[0]
    assert tkt_slice.count('class="gw-check-cluster"') == 1
    assert '<button type="button" class="gw-cluster-submit">Kiểm tra</button>' in tkt_slice
    assert '<button type="button" class="gw-cluster-retry" hidden>Làm lại</button>' in tkt_slice
    assert 'data-learning-block="demo-check-1"' in tkt_slice
    assert 'data-learning-block="demo-check-2"' in tkt_slice

    # Multi-line Đáp án + <ol> is wrapped behind Xem đáp án button, preserving trailing anchor + H2.
    assert '<button type="button" class="gw-open-answer-toggle" aria-expanded="false" aria-controls="demo-open-answer-1">Xem đáp án</button>' in tkt_slice
    assert '<div id="demo-open-answer-1" class="gw-open-answer-body" hidden><p>Đáp án:</p><ol><li><em>Câu 1 đúng.</em></li><li><em>Câu 2 đúng.</em></li></ol></div>' in tkt_slice
    assert '<a id="demo.tom-tat-nhanh" class="grammar-anchor"></a>' in tkt_slice
    assert '<h2 id="tom-tat-nhanh">Tóm tắt nhanh</h2><p>Ghi nhớ.</p>' in out


def test_number_article_h2s_skips_tom_tat_and_numbers_subsequent_sections():
    html = (
        '<h2 id="tom-tat">Tóm tắt</h2><p>Intro</p>'
        '<h2 id="cau-truc">Cấu trúc</h2><h3 id="sub">Sub</h3>'
        '<h2 id="tu-kiem-tra">Tự kiểm tra</h2>'
        '<h2 id="tom-tat-nhanh">Tóm tắt nhanh</h2>'
    )
    toc = [
        {"id": "tom-tat", "name": "Tóm tắt", "depth": 0},
        {"id": "cau-truc", "name": "Cấu trúc", "depth": 0},
        {"id": "sub", "name": "Sub", "depth": 1},
        {"id": "tu-kiem-tra", "name": "Tự kiểm tra", "depth": 0},
        {"id": "tom-tat-nhanh", "name": "Tóm tắt nhanh", "depth": 0},
    ]
    out = _number_article_h2s(html, toc)
    assert '<h2 id="tom-tat">Tóm tắt</h2>' in out
    assert '<h2 id="cau-truc"><span class="gw-section-num" aria-hidden="true">1</span> Cấu trúc</h2>' in out
    assert '<h3 id="sub">Sub</h3>' in out
    assert '<h2 id="tu-kiem-tra"><span class="gw-section-num" aria-hidden="true">2</span> Tự kiểm tra</h2>' in out
    assert '<h2 id="tom-tat-nhanh"><span class="gw-section-num" aria-hidden="true">3</span> Tóm tắt nhanh</h2>' in out


def test_live_articles_emit_group_position_prerequisites_and_self_check_blocks():
    pv = grammar_service.get_article("sentence-structures", "passive-voice")
    assert pv is not None
    GrammarArticleDocument.model_validate(pv)
    assert pv["group_number"] == 3
    assert pv["group_article_number"] == 6
    assert pv["group_slug"] == "sentence-structures"
    assert pv["prerequisite_articles"]
    assert all({"slug", "category", "title"} <= set(ref) for ref in pv["prerequisite_articles"])

    comp = grammar_service.get_article("grammar-for-meaning", "comparison")
    assert comp is not None
    html = comp["html"]
    assert re.search(r'<h2 id="comparison-overview"|<h2 id="tom-tat">', html)
    assert 'class="gw-check-cluster"' in html
    assert 'class="gw-open-answer-toggle"' in html
    assert 'Tóm tắt</a>' not in html
    assert '<h2 id="tom-tat"><span class="gw-section-num"' not in html
