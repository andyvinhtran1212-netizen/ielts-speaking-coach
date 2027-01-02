"""Regression pin: a finished article in `_archive/` is not a live article.

Sprint 0 (2026-05-02) introduced `backend/content/_archive/` as the
canonical location for archived grammar articles (drops + future merge
sources).  `_load_all` reads `backend/content` recursively, so an archived
article is skipped only because of where it is.  Two checks say so today:
`_load_all` takes `category/<slug>.md` only, and `_parse_file` wants the
folder to match the article's category.  The test turns red when both go;
either one alone is enough to keep the archive out.

The article used here is valid, and the first case proves it: the same file in
a real category is loaded.  Files are copied to a temporary folder and nothing
is written under `backend/content`: another pytest process may be reading it.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

import services.grammar_content as gc_mod


SENTINEL_SLUG = "archive-exclusion-sentinel"
SENTINEL_BODY = """---
slug: archive-exclusion-sentinel
title: "Archive Exclusion Sentinel"
category: foundations
status: complete
---

This file is a regression sentinel.
"""


@pytest.mark.parametrize("folder, is_live", [
    ("foundations", True),
    ("_archive/2026-05-02_sprint-0-dropped/foundations", False),
])
def test_only_an_article_outside_the_archive_is_live(tmp_path, monkeypatch, folder, is_live):
    content = tmp_path / "content"
    shutil.copytree(
        gc_mod.CONTENT_DIR, content,
        ignore=lambda folder, names: [
            n for n in names if not n.endswith(".md") and not (Path(folder) / n).is_dir()],
    )
    monkeypatch.setattr(gc_mod, "CONTENT_DIR", content)
    target = content / folder
    target.mkdir(parents=True, exist_ok=True)
    (target / f"{SENTINEL_SLUG}.md").write_text(SENTINEL_BODY, encoding="utf-8")

    service = gc_mod.GrammarContentService()

    assert (SENTINEL_SLUG in service.articles_by_slug) is is_live
    assert len(service.articles_by_slug) > 1, "Loader should still load active content"
