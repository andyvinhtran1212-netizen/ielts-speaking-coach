"""Regression pin (audit 2026-07-03 D1): the grammar content loader must NOT
index Reading/Listening content.

`_load_all` rglobs all of `backend/content/**/*.md`. Reading passages/tests live
under `backend/content/reading/` with `content_type: reading_passage_*`. Without a
`content_type` filter in `_parse_file`, those files were indexed as Grammar Wiki
articles (leaking into categories, search, and sitemap).

The loader now also skips folders that are not grammar categories, so the
Reading file is placed in a real category, where only its `content_type` can
keep it out. The first case is the same file without that line: it is loaded.
Files are copied to a temporary folder and nothing is written under
`backend/content`: another pytest process may be reading it.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

import services.grammar_content as gc_mod


SENTINEL_SLUG = "reading-exclusion-sentinel"
SENTINEL_BODY = """---
slug: reading-exclusion-sentinel
title: "Reading Exclusion Sentinel"
category: foundations
status: complete
---

This file is a regression sentinel.
"""


@pytest.mark.parametrize("content_type, is_live", [
    ("", True),
    ("content_type: reading_passage_l1\n", False),
])
def test_a_reading_file_in_a_grammar_category_is_not_an_article(tmp_path, monkeypatch, content_type, is_live):
    content = tmp_path / "content"
    shutil.copytree(
        gc_mod.CONTENT_DIR, content,
        ignore=lambda folder, names: [
            n for n in names if not n.endswith(".md") and not (Path(folder) / n).is_dir()],
    )
    monkeypatch.setattr(gc_mod, "CONTENT_DIR", content)
    body = SENTINEL_BODY.replace("---\n", f"---\n{content_type}", 1)
    (content / "foundations" / f"{SENTINEL_SLUG}.md").write_text(body, encoding="utf-8")

    service = gc_mod.GrammarContentService()

    assert (SENTINEL_SLUG in service.articles_by_slug) is is_live
    assert "reading" not in service.articles_by_category
    assert len(service.articles_by_slug) > 1, "Loader should still load active content"
