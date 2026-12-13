"""Public keyword search is accent-insensitive with unchanged ranking/display."""
from __future__ import annotations

import unicodedata

import pytest

from services import grammar_content as gc


@pytest.mark.parametrize("query,expected", [
    ("câu điều kiện", "cau dieu kien"),
    ("ĐỘNG TỪ", "dong tu"),
    (unicodedata.normalize("NFD", "câu điều kiện"), "cau dieu kien"),
    ("  câu\tđiều\n  kiện  ", "cau dieu kien"),
    ("Present SIMPLE", "present simple"),
])
def test_unicode_and_whitespace_fold_consistently(query, expected):
    assert gc._normalise_search(query) == expected


@pytest.mark.parametrize("variants", [
    ["câu điều kiện", "cau dieu kien", "CÂU ĐIỀU KIỆN", unicodedata.normalize("NFD", "câu điều kiện"), " câu  điều\tkiện "],
    ["động từ", "dong tu", "ĐỘNG TỪ", unicodedata.normalize("NFD", "động từ")],
    ["present simple", "Present Simple", " present\tsimple "],
])
def test_real_corpus_variants_return_identical_ranked_payloads(variants):
    service = gc.GrammarContentService()
    expected = service.search(variants[0])
    assert expected
    for query in variants[1:]:
        assert service.search(query) == expected
    for result in expected:
        original = service.articles_by_slug[result["slug"]]
        assert result["title"] == original["title"]
        assert result["summary"] == original["summary"]


def test_field_weights_apply_to_folded_corpus_and_keep_original_text(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "CONTENT_DIR", tmp_path)
    folder = tmp_path / "foundations"
    folder.mkdir()
    for slug, extra, body in [
        ("title", "title: Câu điều kiện\n", "Unrelated body"),
        ("summary", "title: Summary\nsummary: Câu điều kiện\n", "Unrelated body"),
        ("tags", "title: Tags\ntags: [câu điều kiện]\n", "Unrelated body"),
        ("body", "title: Body\n", "Câu điều kiện"),
    ]:
        (folder / f"{slug}.md").write_text(
            f"---\nslug: {slug}\ncategory: foundations\nstatus: complete\n{extra}---\n{body}", encoding="utf-8")
    service = gc.GrammarContentService()
    results = service.search("cau dieu kien")
    assert [row["slug"] for row in results] == ["title", "summary", "tags", "body"]
    assert results == service.search("CÂU ĐIỀU KIỆN")
    assert results[0]["title"] == "Câu điều kiện"
    body_index = next(row for row in service.search_index if row["slug"] == "body")
    # Recommendation matchers still receive their original accented body text.
    assert "câu điều kiện" in body_index["text"]


@pytest.mark.parametrize("query", ["", "   ", "a", "á", "\u0301", "unfindable-sentinel-grammar-query"])
def test_empty_short_and_no_match_queries_remain_empty(query):
    assert gc.grammar_service.search(query) == []


def _write_grammar_md(folder, slug: str, title: str, *, summary: str = "", tags: list[str] | None = None,
                      body: str = "Body text", status: str = "complete") -> None:
    tag_yaml = f"tags: [{', '.join(tags)}]\n" if tags else ""
    summary_yaml = f"summary: {summary}\n" if summary else ""
    (folder / f"{slug}.md").write_text(
        f"---\nslug: {slug}\ncategory: {folder.name}\nstatus: {status}\ntitle: {title}\n{summary_yaml}{tag_yaml}---\n{body}",
        encoding="utf-8",
    )


def test_token_fallback_matches_conditional_type_2_and_keeps_digit_token(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "CONTENT_DIR", tmp_path)
    folder = tmp_path / "foundations"
    folder.mkdir()
    _write_grammar_md(folder, "cond-2", "Câu điều kiện loại 2 (Conditional Type-2)")
    _write_grammar_md(folder, "cond-1", "Câu điều kiện loại 1 (Conditional Type-1)")
    service = gc.GrammarContentService()

    slugs = [row["slug"] for row in service.search("conditional type 2")]
    assert slugs == ["cond-2"]


def test_token_fallback_matches_slug_only_and_rejects_substring_or_body_only(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "CONTENT_DIR", tmp_path)
    folder = tmp_path / "foundations"
    folder.mkdir()
    _write_grammar_md(folder, "past-perfect-continuous", "Thì quá khứ hoàn thành tiếp diễn")
    _write_grammar_md(
        folder, "noise-substring", "Details and things",
        summary="Some details about things", tags=["things"],
    )
    _write_grammar_md(
        folder, "body-only", "Unrelated heading",
        body="thi scattered then hien and finally tai inside the article body",
    )
    service = gc.GrammarContentService()

    assert [row["slug"] for row in service.search("past continuous")] == ["past-perfect-continuous"]
    assert service.search("thi hien tai") == []


def test_token_fallback_orders_phrase_first_dedupes_and_skips_when_three_phrase_hits(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "CONTENT_DIR", tmp_path)
    folder = tmp_path / "foundations"
    folder.mkdir()
    _write_grammar_md(folder, "phrase-1", "Reduced Relative Clauses", summary="relative clause reduced guide")
    _write_grammar_md(folder, "token-1", "Relative Clauses (Reduced Form)")
    service = gc.GrammarContentService()

    hits = service.search("relative clause reduced")
    assert [row["slug"] for row in hits] == ["phrase-1", "token-1"]

    _write_grammar_md(folder, "phrase-2", "Grammar A", summary="relative clause reduced part 2")
    _write_grammar_md(folder, "phrase-3", "Grammar B", summary="relative clause reduced part 3")
    service_with_three = gc.GrammarContentService()

    three_hits = service_with_three.search("relative clause reduced")
    assert [row["slug"] for row in three_hits] == ["phrase-1", "phrase-2", "phrase-3"]


def test_token_fallback_never_exposes_unpublished_or_single_token_queries(tmp_path, monkeypatch):
    monkeypatch.setattr(gc, "CONTENT_DIR", tmp_path)
    folder = tmp_path / "foundations"
    folder.mkdir()
    _write_grammar_md(folder, "public-type", "Conditional Clauses")
    _write_grammar_md(folder, "hidden-status", "Conditional Type 2 Hidden", status="approved")
    hidden_cat = tmp_path / "internal"
    hidden_cat.mkdir()
    _write_grammar_md(hidden_cat, "hidden-cat", "Conditional Type 2 Internal")
    service = gc.GrammarContentService()

    assert service.search("conditional type 2") == []
    # Single-token (or 1 non-digit char + 1 token) never triggers multi-token fallback.
    assert [row["slug"] for row in service.search("conditional")] == ["public-type"]
    assert service.search("a 2") == []


def test_real_corpus_conditional_type_2_returns_conditional_articles():
    slugs = [row["slug"] for row in gc.GrammarContentService().search("conditional type 2")]
    assert "conditionals" in slugs
    assert "conditionals-in-speaking" in slugs
