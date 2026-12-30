"""
routers/grammar.py — Grammar Wiki endpoints

All routes are public (no auth required) — the wiki is read-only reference content.

Endpoints
---------
GET /api/grammar/home                       → homepage data (categories + featured)
GET /api/grammar/categories                 → all categories with article lists
GET /api/grammar/category/{slug}            → single category with article list
GET /api/grammar/article/{category}/{slug}  → full article (HTML + TOC + related)
GET /api/grammar/roadmap/{slug}             → ordered articles for a category
GET /api/grammar/compare/{slug}             → two articles side-by-side
GET /api/grammar/search?q=...              → keyword search (≤20 results)
"""

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from collections import Counter

from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel

from database import supabase_admin
from models.grammar_content import (
    GrammarArticleDocument,
    GrammarCategoryResponse,
    GrammarCategorySummary,
    GrammarCompareResponse,
    GrammarGroup,
    GrammarHomeResponse,
    GrammarSearchResult,
)
from routers.auth import get_supabase_user
from services.errors import clip_user_value
from services import grammar_weak_areas, kp_evidence
from services.grammar_content import CONTENT_DIR, GROUPS_FILE, MAPPING_FILE, grammar_service
from services.learner_write_lock import learner_write_lock
from services.public_cache import cacheable_json, content_last_modified
from services.supabase_paging import fetch_all

logger = logging.getLogger(__name__)


class ViewBody(BaseModel):
    viewed_from: str = "direct"
    session_id: str | None = None

router = APIRouter(prefix="/api/grammar", tags=["grammar"])
_PUBLIC_LAST_MODIFIED = content_last_modified(CONTENT_DIR, GROUPS_FILE, MAPPING_FILE)


@router.get("/home", response_model=GrammarHomeResponse)
async def get_home(request: Request) -> Response:
    """Return homepage data: all categories and up to 6 featured articles."""
    return cacheable_json(
        grammar_service.get_home_data(),
        request,
        last_modified=_PUBLIC_LAST_MODIFIED,
    )


@router.get("/categories", response_model=list[GrammarCategorySummary])
async def get_categories(request: Request) -> Response:
    """Return all categories with their article summaries."""
    return cacheable_json(
        grammar_service.all_categories,
        request,
        last_modified=_PUBLIC_LAST_MODIFIED,
    )


@router.get("/category/{slug}", response_model=GrammarCategoryResponse)
async def get_category(slug: str, request: Request) -> Response:
    """Return all article summaries for a specific category."""
    data = grammar_service.get_category(slug)
    if data is None:
        raise HTTPException(status_code=404, detail=f"Category '{clip_user_value(slug)}' not found")
    return cacheable_json(data, request, last_modified=_PUBLIC_LAST_MODIFIED)


@router.get("/article/{category}/{slug}", response_model=GrammarArticleDocument)
async def get_article(category: str, slug: str, request: Request) -> Response:
    """
    Return the full article: HTML body, TOC, band scores metadata,
    resolved related_pages, and prev/next navigation.
    """
    data = grammar_service.get_article(category, slug)
    if data is None:
        raise HTTPException(
            status_code=404,
            detail=f"Article '{clip_user_value(category)}/{clip_user_value(slug)}' not found",
        )
    return cacheable_json(data, request, last_modified=_PUBLIC_LAST_MODIFIED)


@router.get("/roadmap/{slug}", response_model=GrammarCategoryResponse)
async def get_roadmap(slug: str, request: Request) -> Response:
    """
    Return the ordered article list for a category as a learning roadmap.
    Slug is a category slug (e.g. 'tenses').
    """
    data = grammar_service.get_roadmap(slug)
    if data is None:
        raise HTTPException(status_code=404, detail=f"Roadmap '{clip_user_value(slug)}' not found")
    return cacheable_json(data, request, last_modified=_PUBLIC_LAST_MODIFIED)


@router.get("/compare/{slug}", response_model=GrammarCompareResponse)
async def get_compare(slug: str, request: Request) -> Response:
    """
    Return two articles side-by-side for comparison.
    Slug format: '<left-article>-vs-<right-article>'
    Example: present-simple-vs-present-continuous
    """
    data = grammar_service.get_compare(slug)
    if data is None:
        raise HTTPException(status_code=404, detail=f"Compare page '{clip_user_value(slug)}' not found")
    return cacheable_json(data, request, last_modified=_PUBLIC_LAST_MODIFIED)


@router.get("/search", response_model=list[GrammarSearchResult])
async def search(
    request: Request,
    q: str = Query("", description="Search query (min 2 chars)"),
) -> Response:
    """
    Keyword search across title, summary, tags, and body text.
    Returns up to 20 results ranked by relevance score.
    """
    return cacheable_json(
        grammar_service.search(q),
        request,
        last_modified=_PUBLIC_LAST_MODIFIED,
    )


@router.patch("/recommendations/{rec_id}/clicked")
async def mark_recommendation_clicked(
    rec_id: str,
    authorization: str | None = Header(default=None),
):
    """Mark a grammar recommendation as clicked by the user."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        result = (
            await asyncio.to_thread(lambda: supabase_admin.table("grammar_recommendations")
            .update({
                "was_clicked": True,
                "clicked_at":  datetime.now(timezone.utc).isoformat(),
            })
            .eq("id", rec_id)
            .eq("user_id", user_id)   # ownership guard
            .execute())
        )
    except Exception as e:
        logger.error("[grammar] recommendation click failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi cập nhật recommendation. Vui lòng thử lại.") from None

    if not result.data:
        raise HTTPException(status_code=404, detail="Recommendation không tồn tại")

    return {"ok": True}


@router.get("/groups", response_model=list[GrammarGroup])
async def get_groups(request: Request) -> Response:
    """
    Return the conceptual topic groups with enriched article lists.
    Each article has a resolved status: complete | updating | planned.
    Planned articles have no MD file yet — they should be shown but not linked.
    """
    return cacheable_json(
        grammar_service.get_groups(),
        request,
        last_modified=_PUBLIC_LAST_MODIFIED,
    )


# ── User interaction endpoints (auth required) ────────────────────────────────

def _track_article_view_sync(
    user_id: str,
    slug: str,
    title: str | None,
    category: str | None,
    viewed_from: str | None,
    session_id: str | None,
) -> None:
    """Read and increment article_views under a per-user article-view lock."""
    # Separate key prefix so article views never block flashcard/D1 writes (Mục 1144 · D-1480).
    with learner_write_lock(f"article_view:{user_id}"):
        existing = (
            supabase_admin.table("article_views")
            .select("id, view_count")
            .eq("user_id", user_id)
            .eq("article_slug", slug)
            .execute()
        )
        now_iso = datetime.now(timezone.utc).isoformat()

        if existing.data:
            new_count = (existing.data[0].get("view_count") or 1) + 1
            supabase_admin.table("article_views").update({
                "view_count":    new_count,
                "last_viewed_at": now_iso,
                "viewed_from":   viewed_from,
            }).eq("id", existing.data[0]["id"]).execute()
        else:
            # Two tabs may both find no row: the second one must not fail on the
            # (user_id, article_slug) unique key.
            supabase_admin.table("article_views").upsert({
                "user_id":         user_id,
                "article_slug":    slug,
                "article_title":   title,
                "article_category": category,
                "viewed_from":     viewed_from,
                "session_id":      session_id,
                "view_count":      1,
                "last_viewed_at":  now_iso,
            }, on_conflict="user_id,article_slug", ignore_duplicates=True).execute()


@router.post("/articles/{slug}/view")
async def track_article_view(
    slug: str,
    body: ViewBody,
    authorization: str | None = Header(default=None),
):
    """UPSERT a view record: increments view_count and updates last_viewed_at."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # Validate slug exists in the content index
    article = grammar_service.get_article_by_slug(slug)
    if not article:
        raise HTTPException(status_code=404, detail=f"Article '{clip_user_value(slug)}' not found")
    title    = article.get("title")
    category = article.get("category")

    try:
        await asyncio.to_thread(
            _track_article_view_sync,
            user_id,
            slug,
            title,
            category,
            body.viewed_from,
            body.session_id,
        )
    except Exception as e:
        logger.error("[grammar] track view failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi track view. Vui lòng thử lại.") from None

    return {"ok": True}


class ArticleSavedState(BaseModel):
    saved: bool


@router.get("/articles/{slug}/save", response_model=ArticleSavedState)
async def get_article_saved_state(
    slug: str,
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Whether the caller saved this article.

    Like unsave, it does not ask whether the article is still in the wiki. A failed
    read is a 500, never ``saved: false``.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    def _read():
        return (
            supabase_admin.table("saved_articles")
            .select("article_slug")
            .eq("user_id", user_id)
            .eq("article_slug", slug)
            .limit(1)
            .execute()
        )

    try:
        result = await asyncio.to_thread(_read)
    except Exception as e:
        logger.error("[grammar] saved state read failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi truy vấn dữ liệu. Vui lòng thử lại.") from None

    response.headers["Cache-Control"] = "private, no-store"
    return ArticleSavedState(saved=bool(result.data))


@router.post("/articles/{slug}/save")
async def save_article(
    slug: str,
    authorization: str | None = Header(default=None),
):
    """Save an article for the user (idempotent)."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    article = grammar_service.get_article_by_slug(slug)
    if not article:
        raise HTTPException(status_code=404, detail=f"Article '{clip_user_value(slug)}' not found")
    title = article.get("title")

    try:
        await asyncio.to_thread(lambda: supabase_admin.table("saved_articles").upsert({
            "user_id":        user_id,
            "article_slug":   slug,
            "article_title":  title,
        }, on_conflict="user_id,article_slug").execute())
    except Exception as e:
        logger.error("[grammar] save article failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi lưu bài. Vui lòng thử lại.") from None

    return {"ok": True}


@router.delete("/articles/{slug}/save")
async def unsave_article(
    slug: str,
    authorization: str | None = Header(default=None),
):
    """Remove a saved article."""
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    try:
        await asyncio.to_thread(lambda: supabase_admin.table("saved_articles").delete().eq(
            "user_id", user_id
        ).eq("article_slug", slug).execute())
    except Exception as e:
        logger.error("[grammar] unsave article failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi xóa bài đã lưu. Vui lòng thử lại.") from None

    return {"ok": True}


@router.get("/dashboard-data")
async def get_dashboard_data(
    authorization: str | None = Header(default=None),
):
    """
    Return personalized grammar data for the dashboard:
      - grammar_focus_this_week: top-3 most-recommended article slugs in 14 days
      - weak_areas: slugs recommended ≥2 times in 30 days
      - recently_viewed: 5 most recently viewed articles
      - saved_articles: all saved articles
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    now = datetime.now(timezone.utc)
    t14 = (now - timedelta(days=14)).isoformat()
    t30 = (now - timedelta(days=30)).isoformat()
    eligible_slugs = list(grammar_service.articles_by_slug)

    # ── Fetch all data (paged recommendation reads offloaded to threadpool) ────
    try:
        def _build_recs_14():
            return (
                supabase_admin.table("grammar_recommendations")
                .select("id, recommended_slug, recommended_title, created_at")
                .eq("user_id", user_id)
                .gte("created_at", t14)
                .in_("recommended_slug", eligible_slugs)
                .order("created_at")
                .order("id")
            )

        def _build_recs_30():
            return (
                supabase_admin.table("grammar_recommendations")
                .select("id, recommended_slug, recommended_title, created_at")
                .eq("user_id", user_id)
                .gte("created_at", t30)
                .in_("recommended_slug", eligible_slugs)
                .order("created_at")
                .order("id")
            )

        recs_14_rows = await asyncio.to_thread(fetch_all, _build_recs_14, label="grammar_recs_14")
        recs_30_rows = await asyncio.to_thread(fetch_all, _build_recs_30, label="grammar_recs_30")
        views_res = (
            await asyncio.to_thread(lambda: supabase_admin.table("article_views")
            .select("article_slug, article_title, article_category, last_viewed_at")
            .eq("user_id", user_id)
            # Filter before the top-five limit so obsolete/document history
            # cannot hide older views of eligible lessons. Keep history intact.
            .in_("article_slug", eligible_slugs)
            .order("last_viewed_at", desc=True)
            .limit(5)
            .execute())
        )
        # Fetch all viewed slugs (no limit) for exclusion logic — only top-5 is
        # not enough to avoid recommending articles the user has already read.
        all_views_res = (
            await asyncio.to_thread(lambda: supabase_admin.table("article_views")
            .select("article_slug")
            .eq("user_id", user_id)
            .in_("article_slug", eligible_slugs)
            .execute())
        )
        saved_res = (
            await asyncio.to_thread(lambda: supabase_admin.table("saved_articles")
            .select("article_slug, article_title, saved_at")
            .eq("user_id", user_id)
            .in_("article_slug", eligible_slugs)
            .order("saved_at", desc=True)
            .execute())
        )
    except Exception as e:
        logger.error("[grammar] dashboard query failed: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi truy vấn dữ liệu. Vui lòng thử lại.") from None

    # The content index owns eligibility, titles and categories. Stored history
    # may refer to removed content or operational documents, but is not deleted.
    recs_14 = [r for r in recs_14_rows if grammar_service.get_article_by_slug(r.get("recommended_slug"))]
    recs_30 = [r for r in recs_30_rows if grammar_service.get_article_by_slug(r.get("recommended_slug"))]

    # ── grammar_focus_this_week ───────────────────────────────────────────────
    slug_counts_14 = Counter(r["recommended_slug"] for r in recs_14 if r.get("recommended_slug"))
    # All viewed slugs (full history) for exclusion — not just top-5 display rows
    viewed_slugs = {v["article_slug"] for v in (all_views_res.data or [])}

    grammar_focus = []
    for slug, count in slug_counts_14.most_common(10):
        if len(grammar_focus) >= 3:
            break
        article_info = grammar_service.get_article_by_slug(slug)
        if not article_info:
            continue
        # Get 2 related articles not yet viewed
        next_slugs = (article_info.get("next_articles") or [])[:3]
        related = []
        for ns in next_slugs:
            if ns not in viewed_slugs:
                na = grammar_service.get_article_by_slug(ns)
                if na:
                    related.append({"slug": ns, "title": na.get("title", ns), "category": na.get("category", "")})
            if len(related) >= 2:
                break
        # If not enough from next_articles, include the article itself if unviewed
        if slug not in viewed_slugs:
            related.insert(0, {"slug": slug, "title": article_info.get("title", slug), "category": article_info.get("category", "")})

        grammar_focus.append({
            "tag":           slug,
            "label_vi":      article_info.get("title", slug),
            "article_count": count,
            "articles":      related[:2],
        })

    # ── weak_areas ────────────────────────────────────────────────────────────
    # The same shared loader as Today (/home) and the admin learner profile.
    weak_areas, _, practice_events_unavailable = await asyncio.to_thread(
        grammar_weak_areas.load_weak_areas_for_user_with_status,
        supabase_admin,
        user_id,
        now=now,
        fetch_rows=lambda _since: recs_30,
        get_article=grammar_service.get_article_by_slug,
    )

    # ── recently_viewed ───────────────────────────────────────────────────────
    recently_viewed = [
        {
            "slug":           v["article_slug"],
            "title":          article["title"],
            "category":       article["category"],
            "last_viewed_at": v["last_viewed_at"],
        }
        for v in (views_res.data or [])
        if (article := grammar_service.get_article_by_slug(v.get("article_slug")))
    ]

    # ── saved_articles ────────────────────────────────────────────────────────
    saved_articles_list = [
        {
            "slug":     s["article_slug"],
            "title":    article["title"],
            "category": article["category"],
            "saved_at": s["saved_at"],
        }
        for s in (saved_res.data or [])
        if (article := grammar_service.get_article_by_slug(s.get("article_slug")))
    ]

    return {
        "grammar_focus_this_week":     grammar_focus,
        "weak_areas":                  weak_areas,
        "practice_events_unavailable": practice_events_unavailable,
        "recently_viewed":             recently_viewed,
        "saved_articles":              saved_articles_list,
    }


# ── Grammar exercises (public availability lookup) ───────────────────────────
# The Grammar Wiki is public; playing a quiz requires auth (routers/quiz.py).
# These endpoints only expose EXISTENCE + id/title of a published grammar bank so
# the public article page can show a "Kiểm tra nhanh" button. No answers here.

def _published_grammar_banks() -> list[dict]:
    from services.grammar_quiz_resolution import current_banks
    try:
        response = (
            supabase_admin.table("quiz_banks")
            .select("id, code, title, words_count, topic_id, grammar_canonical_code, grammar_revision, "
                    "grammar_is_current, grammar_predecessor_bank_id, grammar_new_starts_enabled",count='exact')
            .eq("skill_area", "grammar").eq("is_published", True)
            .order("code").execute()
        )
        if (not isinstance(response.data,list) or type(response.count) is not int
                or len(response.data)!=response.count):
            raise HTTPException(503,'Danh sách Grammar chưa được đọc đầy đủ. Hãy thử lại.')
        return current_banks(response.data)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(503,'Chưa đọc được bộ câu hỏi Grammar. Hãy thử lại.') from exc


@router.get("/exercises")
async def list_exercises() -> dict:
    """Published banks enriched from canonical Grammar article metadata."""
    banks = []
    by_code = {
        f"G-{article['category']}-{article['slug']}": article
        for article in grammar_service.articles_by_slug.values()
    }
    for bank in await asyncio.to_thread(lambda: _published_grammar_banks()):
        article = by_code.get(bank.get("code"))
        banks.append({
            **bank,
            "slug": article.get("slug") if article else None,
            "category": article.get("category") if article else None,
            "level": article.get("level") if article else None,
            "summary": article.get("summary") if article else None,
        })
    return {"banks": banks}


@router.get("/article/{category}/{slug}/exercise")
async def get_article_exercise(category: str, slug: str) -> dict:
    """Is there a published check-up bank for this article? Returns the bank id so
    the article page can link to /pages/quiz.html?bank=<id>. Public, uncached."""
    code = f"G-{category}-{slug}"
    match = next((b for b in await asyncio.to_thread(lambda: _published_grammar_banks()) if b.get("code") == code), None)
    if not match:
        return {"available": False, "code": code}
    return {
        "available": True,
        "bank_id": match["id"],
        "code": code,
        "title": match.get("title"),
        "questions": match.get("words_count"),
        **({'grammar_revision':match['grammar_revision'],
            'new_starts_enabled':match['grammar_new_starts_enabled']} if match.get('grammar_canonical_code') else {}),
    }
