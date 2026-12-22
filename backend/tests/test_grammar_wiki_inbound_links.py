"""GRAMMAR-WIKI-INBOUND-LINKS-1 (item 443): every live Grammar Wiki article is
reachable from at least one other live article.

Only links the article page really shows count: related_pages, compare_with,
prerequisites and the first three next_articles (the page and the dashboard cut
that list at three). An article without such a link is an orphan: no other article
leads a learner to it. The real loader decides what is live
(category/<slug>.md inside grammar_categories, no symlinks, no duplicate slugs),
so this test never globs the content tree itself.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from services.grammar_content import GrammarContentService

# field -> how many entries the article page shows (None = all)
_SHOWN = {"related_pages": None, "compare_with": None, "prerequisites": None, "next_articles": 3}


def _inbound(gs: GrammarContentService) -> dict[str, set[str]]:
    live = set(gs.articles_by_slug)
    inbound: dict[str, set[str]] = {slug: set() for slug in live}
    for source, article in gs.articles_by_slug.items():
        for field, shown in _SHOWN.items():
            for target in (article.get(field) or [])[:shown]:
                # Only a link to another live article counts.
                if target in live and target != source:
                    inbound[target].add(source)
    return inbound


def test_every_live_grammar_article_has_an_inbound_link():
    gs = GrammarContentService()
    assert gs.articles_by_slug, "no grammar articles loaded — content dir missing?"
    orphans = sorted(slug for slug, sources in _inbound(gs).items() if not sources)
    assert not orphans, (
        "Grammar Wiki articles with no visible inbound link from another live article "
        "(add the slug to related_pages, compare_with, prerequisites or the first "
        "three next_articles of at least one source article):\n  " + "\n  ".join(orphans)
    )


def _service_with(articles: dict[str, dict]) -> GrammarContentService:
    gs = GrammarContentService()
    gs.articles_by_slug = articles
    return gs


def test_links_a_learner_cannot_use_do_not_count():
    inbound = _inbound(_service_with({
        "source": {
            "related_pages": ["shown", "no-such-article"],
            "next_articles": ["shown", "third-a", "third-b", "cut-off"],
            "compare_with": ["compared"],
        },
        "self-only": {"related_pages": ["self-only"]},
        "shown": {}, "third-a": {}, "third-b": {}, "cut-off": {}, "compared": {},
    }))
    assert inbound["shown"] == inbound["third-b"] == inbound["compared"] == {"source"}
    assert inbound["cut-off"] == inbound["self-only"] == set()
    assert "no-such-article" not in inbound
