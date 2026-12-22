"""GRAMMAR-WIKI-INBOUND-LINKS-1 (item 443): every live Grammar Wiki article is
reachable from at least one other live article.

The "Bài liên quan" block and the learning path only read the four frontmatter
link fields, so an article that no other article lists there is an orphan: a
learner can reach it only by search. The real loader decides what is live
(category/<slug>.md inside grammar_categories, no symlinks, no duplicate slugs),
so this test never globs the content tree itself.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from services.grammar_content import GrammarContentService

_REF_FIELDS = ("related_pages", "next_articles", "compare_with", "prerequisites")


def _inbound(gs: GrammarContentService) -> dict[str, set[str]]:
    live = set(gs.articles_by_slug)
    inbound: dict[str, set[str]] = {slug: set() for slug in live}
    for source, article in gs.articles_by_slug.items():
        for field in _REF_FIELDS:
            for target in article.get(field) or []:
                # Only a link to another live article counts.
                if target in live and target != source:
                    inbound[target].add(source)
    return inbound


def test_every_live_grammar_article_has_an_inbound_link():
    gs = GrammarContentService()
    assert gs.articles_by_slug, "no grammar articles loaded — content dir missing?"
    orphans = sorted(slug for slug, sources in _inbound(gs).items() if not sources)
    assert not orphans, (
        "Grammar Wiki articles with no inbound link from another live article "
        "(add the slug to related_pages / next_articles / compare_with / "
        "prerequisites of at least one source article):\n  " + "\n  ".join(orphans)
    )


def test_self_links_and_dead_slugs_do_not_count_as_inbound():
    gs = GrammarContentService()
    slug = next(iter(gs.articles_by_slug))
    article = gs.articles_by_slug[slug]
    saved = {field: list(article.get(field) or []) for field in _REF_FIELDS}
    try:
        for other in gs.articles_by_slug.values():
            for field in _REF_FIELDS:
                other[field] = [ref for ref in (other.get(field) or []) if ref != slug]
        article["related_pages"] = [slug]
        gs.articles_by_slug["dead-source"] = {"related_pages": ["no-such-article"]}
        inbound = _inbound(gs)
        assert inbound[slug] == set()
        assert "no-such-article" not in inbound
    finally:
        gs.articles_by_slug.pop("dead-source", None)
        for field, refs in saved.items():
            article[field] = refs
