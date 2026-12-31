"""Regression pin (audit 2026-07-03 D1): the grammar content loader must NOT
index Reading/Listening content.

`_load_all` rglobs all of `backend/content/**/*.md`. Reading passages/tests live
under `backend/content/reading/` with `content_type: reading_passage_*`. Without a
`content_type` filter in `_parse_file`, those files were indexed as Grammar Wiki
articles (leaking into categories, search, and sitemap). This test copies the
real articles to a temporary folder, drops a sentinel reading file there and
asserts it is excluded. Nothing is written under `backend/content`: another
pytest process may be reading it.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import services.grammar_content as gc_mod


SENTINEL_SLUG = "reading-exclusion-sentinel"
SENTINEL_BODY = """---
content_type: reading_passage_l1
slug: reading-exclusion-sentinel
title: "Reading Exclusion Sentinel"
category: reading
---

This is a Reading passage. It must NOT appear in the Grammar Wiki index.
"""


def test_loader_excludes_reading_content(tmp_path, monkeypatch):
    content = tmp_path / "content"
    shutil.copytree(
        gc_mod.CONTENT_DIR, content,
        ignore=lambda folder, names: [
            n for n in names if not n.endswith(".md") and not (Path(folder) / n).is_dir()],
    )
    monkeypatch.setattr(gc_mod, "CONTENT_DIR", content)
    reading_dir = content / "_test_reading_sentinel"
    sentinel_path = reading_dir / f"{SENTINEL_SLUG}.md"
    reading_dir.mkdir(parents=True, exist_ok=True)
    sentinel_path.write_text(SENTINEL_BODY, encoding="utf-8")

    service = gc_mod.GrammarContentService()

    assert SENTINEL_SLUG not in service.articles_by_slug, (
        "Loader indexed a content_type=reading_* file as a grammar article. "
        "The content_type filter in services/grammar_content.py _parse_file "
        "has regressed (audit D1)."
    )
    # A real reading category must never surface from the grammar loader.
    cats = {str(a.get("category", "")).lower() for a in service.articles_by_slug.values()}
    assert "reading" not in cats, f"'reading' leaked into grammar categories: {cats}"

    assert service.articles_by_slug, "Loader should still load active grammar content"
