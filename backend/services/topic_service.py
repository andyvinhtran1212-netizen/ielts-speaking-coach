"""services/topic_service.py — content topics (the topic-centric content spine).

Pha 0 of the Quick-Check quiz / topic-centric content plan
(docs/research/QUICK_CHECK_QUIZ_AND_TOPIC_CONTENT_PLAN.md).

A topic (chủ đề) organizes content by theme; vocab cards (now) and quiz banks +
grammar exercises (later) hang off a topic. `skill_area` scopes a topic to one
content area (UNIQUE is per skill_area). Writes go through `supabase_admin`
(service-role) — the table is SELECT-public, writes service-role only (mig 117).

Pure-ish service functions so the router stays thin and these are unit-testable
with a mocked supabase_admin (see tests/test_topic_service.py).
"""

from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone
from pathlib import Path

import yaml
from fastapi import HTTPException

from database import supabase_admin
from services.content_import_service import slugify
from services.errors import clip_user_value

logger = logging.getLogger(__name__)

# Content areas a topic may belong to. 'grammar' lands in Pha 4 but is accepted
# now so the spine is forward-compatible; extend (e.g. 'reading') as needed.
VALID_SKILL_AREAS = ("vocab", "grammar")

# Columns an admin may edit. skill_area is intentionally immutable (re-scoping a
# topic across areas would orphan its content); id/created_at/updated_at managed.
_EDITABLE_FIELDS = ("slug", "title", "title_vi", "description", "order", "is_published")


# Vocab category manifest — the same source the Vocabulary Wiki reads for its
# category titles (services/vocab_content.py CATEGORIES_FILE). Not imported from
# there: importing vocab_content builds its DB-backed singleton.
_VOCAB_CATEGORIES_FILE = Path(__file__).parent.parent / "content_vocab" / "_categories.yaml"


# Topic deletion counts the cards and banks of a topic, then deletes it, and
# quiz_banks cascades. The importers read, then write. All of that used to run in
# one go on the event loop; off the loop the steps can interleave, so an import
# landing between the count and the delete would be destroyed silently.
# In-process only: it holds while the backend runs a single worker (same as 827).
_CONTENT_WRITE_LOCK = threading.Lock()


def run_content_write(fn, *args, **kwargs):
    """Run a topic/bank/vocabulary write alone. Call it from a worker thread."""
    with _CONTENT_WRITE_LOCK:
        return fn(*args, **kwargs)


def _vocab_category_title(slug: str) -> str:
    """Display title for a vocab category slug, using the Vocabulary Wiki rule:
    the `_categories.yaml` title when present, else the prettified slug
    (vocab_content._prettify). A missing/unreadable manifest falls back too."""
    try:
        raw = yaml.safe_load(_VOCAB_CATEGORIES_FILE.read_text(encoding="utf-8")) or {}
        for cat in raw.get("categories") or []:
            if cat.get("slug") == slug and str(cat.get("title") or "").strip():
                return str(cat["title"]).strip()
    except Exception as exc:  # noqa: BLE001 — a title must never block the card write
        logger.warning("[topic] vocab categories manifest unreadable: %s", exc)
    return slug.replace("-", " ").title()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def list_topics(skill_area: str | None = None) -> list[dict]:
    """All topics (optionally filtered by skill_area), ordered for display."""
    q = supabase_admin.table("content_topics").select("*")
    if skill_area:
        q = q.eq("skill_area", skill_area)
    try:
        rows = q.order("skill_area").order("order").order("title").execute().data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] list failed: %s", exc)
        raise HTTPException(500, "Không đọc được danh sách topic. Vui lòng thử lại.") from None
    return rows


def get_topic(topic_id: str) -> dict:
    try:
        rows = (
            supabase_admin.table("content_topics")
            .select("*").eq("id", topic_id).limit(1).execute()
        ).data
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] lookup failed: %s", exc)
        raise HTTPException(500, "Không đọc được topic. Vui lòng thử lại.") from None
    if not rows:
        raise HTTPException(404, "Không tìm thấy topic")
    return rows[0]


def create_topic(
    *,
    title: str,
    slug: str | None = None,
    skill_area: str = "vocab",
    title_vi: str | None = None,
    description: str | None = None,
    order: int = 0,
    is_published: bool = True,
) -> dict:
    """Create a topic. slug auto-derives from title (slugify) when omitted.
    409 when (skill_area, slug) already exists."""
    title = (title or "").strip()
    if not title:
        raise HTTPException(422, "Thiếu tiêu đề topic")
    if skill_area not in VALID_SKILL_AREAS:
        raise HTTPException(422, f"skill_area không hợp lệ: {clip_user_value(skill_area)!r}")

    slug = (slug or "").strip() or slugify(title)
    if not slug:
        raise HTTPException(422, "Không tạo được slug từ tiêu đề")

    payload = {
        "slug": slug,
        "skill_area": skill_area,
        "title": title,
        "title_vi": title_vi,
        "description": description,
        "order": order,
        "is_published": is_published,
    }
    try:
        res = supabase_admin.table("content_topics").insert(payload).execute()
    except Exception as exc:  # noqa: BLE001
        msg = str(exc).lower()
        if "duplicate" in msg or "unique" in msg or "23505" in msg:
            raise HTTPException(409, f"Topic đã tồn tại: {skill_area}/{clip_user_value(slug)}")
        logger.error("[topics] insert failed: %s", exc)
        raise HTTPException(500, "Không tạo được topic. Vui lòng thử lại.") from None
    if not res.data:
        raise HTTPException(500, "Insert topic không trả về dòng nào")
    return res.data[0]


def resolve_topic_id_for_category(category, skill_area: str = "vocab") -> str | None:
    """Find (or create) the vocab topic for a category slug and return its id.

    Vocab write paths (import / category edit) call this so vocab_cards.topic_id
    stays in sync — migration 117 backfills existing rows once, but new/edited
    cards would otherwise keep topic_id NULL and drop out of the topic bundle /
    delete-guard. topic.slug mirrors the (already normalized) category, matching
    the mig-117 backfill; a new vocab topic's title is the Vocabulary Wiki's
    category title (_categories.yaml, else prettified slug), never the raw slug.
    An existing topic is never retitled (admins own renames). Best-effort: returns None on a blank category or a
    read/write failure (the write still succeeds; the next re-import re-links)."""
    cat = str(category or "").strip()
    if not cat:                       # guard before slugify (slugify("") → placeholder)
        return None
    slug = slugify(cat)
    if not slug:
        return None
    try:
        rows = (
            supabase_admin.table("content_topics").select("id")
            .eq("skill_area", skill_area).eq("slug", slug).limit(1).execute()
        ).data
        if rows:
            return rows[0]["id"]
        title = _vocab_category_title(slug) if skill_area == "vocab" else str(category)
        res = (
            supabase_admin.table("content_topics")
            .insert({"slug": slug, "skill_area": skill_area, "title": title})
            .execute()
        )
        return res.data[0]["id"] if res.data else None
    except Exception as exc:  # noqa: BLE001 — race (concurrent insert) or hiccup
        # On a unique-collision race, re-select the row the other writer created.
        try:
            rows = (
                supabase_admin.table("content_topics").select("id")
                .eq("skill_area", skill_area).eq("slug", slug).limit(1).execute()
            ).data
            return rows[0]["id"] if rows else None
        except Exception:  # noqa: BLE001
            logger.warning("[topic] resolve_topic_id_for_category failed: %s", exc)
            return None


def update_topic(topic_id: str, data: dict) -> dict:
    """Partial update — only the editable fields present in `data` are written."""
    get_topic(topic_id)  # 404 guard

    patch = {k: data[k] for k in _EDITABLE_FIELDS if k in data}
    if "slug" in patch:
        patch["slug"] = (str(patch["slug"]).strip() or "") or slugify(str(data.get("title", "")))
        if not patch["slug"]:
            raise HTTPException(422, "slug rỗng không hợp lệ")
    if not patch:
        return get_topic(topic_id)

    try:
        res = (
            supabase_admin.table("content_topics")
            .update(patch).eq("id", topic_id).execute()
        )
    except Exception as exc:  # noqa: BLE001
        msg = str(exc).lower()
        if "duplicate" in msg or "unique" in msg or "23505" in msg:
            raise HTTPException(409, "Trùng (skill_area, slug) với topic khác")
        logger.error("[topics] update failed: %s", exc)
        raise HTTPException(500, "Không cập nhật được topic. Vui lòng thử lại.") from None
    return res.data[0] if res.data else get_topic(topic_id)


def _row_count(table: str, topic_id: str) -> int:
    try:
        res = (
            supabase_admin.table(table)
            .select("id", count="exact").eq("topic_id", topic_id).execute()
        )
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] count %s failed: %s", table, exc)
        raise HTTPException(500, "Không đếm được nội dung topic. Vui lòng thử lại.") from None
    return res.count if res.count is not None else len(res.data or [])


def delete_topic(topic_id: str) -> dict:
    """Delete a topic. Blocked (409) while ANY content references it — vocab cards
    OR quiz banks. quiz_banks FK is ON DELETE CASCADE, so without this guard
    deleting an apparently-empty topic (no cards) would silently destroy authored
    banks + their questions. The admin must reassign/remove that content first."""
    get_topic(topic_id)  # 404 guard
    n_cards = _row_count("vocab_cards", topic_id)
    n_banks = _row_count("quiz_banks", topic_id)
    if n_cards > 0 or n_banks > 0:
        raise HTTPException(
            409,
            f"Không thể xoá: còn {n_cards} từ vựng và {n_banks} quiz bank thuộc "
            f"topic này. Hãy chuyển/xoá nội dung đó trước.",
        )
    try:
        supabase_admin.table("content_topics").delete().eq("id", topic_id).execute()
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] delete failed: %s", exc)
        raise HTTPException(500, "Không xoá được topic. Vui lòng thử lại.") from None
    return {"id": topic_id, "deleted": True}


def get_topic_bundle(topic_id: str) -> dict:
    """Topic + the content hanging off it, for the topic-centric admin console:
    vocab cards + quiz banks (Pha 1)."""
    topic = get_topic(topic_id)
    try:
        cards = (
            supabase_admin.table("vocab_cards")
            .select("id, slug, headword, category, level, part_of_speech, audio_status, updated_at")
            .eq("topic_id", topic_id)
            .order("headword")
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] vocabulary lookup failed: %s", exc)
        raise HTTPException(500, "Không đọc được từ vựng của topic. Vui lòng thử lại.") from None
    try:
        banks = (
            supabase_admin.table("quiz_banks")
            .select("id, code, title, skill_area, words_count, is_published, updated_at, "
                    "grammar_canonical_code, grammar_revision, grammar_is_current, "
                    "grammar_new_starts_enabled")
            .eq("topic_id", topic_id)
            .order("code")
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[topics] quiz bank lookup failed: %s", exc)
        raise HTTPException(500, "Không đọc được bộ câu hỏi của topic. Vui lòng thử lại.") from None

    return {
        "topic": topic,
        "vocab_cards": cards,
        "quiz_banks": banks,
        "counts": {"vocab_cards": len(cards), "quiz_banks": len(banks)},
    }
