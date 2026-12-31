"""Regression pin: grammar content loader must skip `_archive/` paths.

Sprint 0 (2026-05-02) introduced `backend/content/_archive/` as the
canonical location for archived grammar articles (drops + future merge
sources).  Without an explicit exclusion in `_load_all`, the loader's
`rglob('*.md')` would re-include archived files at runtime, defeating
the archive.

This test copies the real articles to a temporary folder, adds an `_archive/`
subtree with a sentinel slug there, points the loader at the copy and asserts
the sentinel is absent from the loaded slug index. Nothing is written under
`backend/content`: another pytest process may be reading it.
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import services.grammar_content as gc_mod


SENTINEL_SLUG = "archive-exclusion-sentinel"
SENTINEL_BODY = """---
slug: archive-exclusion-sentinel
title: "Archive Exclusion Sentinel"
category: foundations
group: foundations
tier: SUPPORTING
status: active
---

This file is a regression sentinel. It lives under `_archive/` and must
NOT be loaded by the grammar service.
"""


def test_loader_skips_archive_subtree(tmp_path, monkeypatch):
    content = tmp_path / "content"
    shutil.copytree(
        gc_mod.CONTENT_DIR, content,
        ignore=lambda folder, names: [
            n for n in names if not n.endswith(".md") and not (Path(folder) / n).is_dir()],
    )
    monkeypatch.setattr(gc_mod, "CONTENT_DIR", content)
    archive_dir = content / "_archive" / "_test_sentinel"
    sentinel_path = archive_dir / f"{SENTINEL_SLUG}.md"
    archive_dir.mkdir(parents=True, exist_ok=True)
    sentinel_path.write_text(SENTINEL_BODY, encoding="utf-8")

    service = gc_mod.GrammarContentService()

    assert SENTINEL_SLUG not in service.articles_by_slug, (
        f"Loader picked up `{SENTINEL_SLUG}` from _archive/. "
        "The `_archive` exclusion in services/grammar_content.py "
        "_load_all has regressed."
    )

    assert service.articles_by_slug, "Loader should still load active content"
