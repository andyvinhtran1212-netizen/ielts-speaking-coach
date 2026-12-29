"""routers/admin_vocab.py — Admin console for the Vocabulary module (M3 pipeline).

Endpoints (all require_admin; writes via supabase_admin → bypass the SELECT-public
RLS from mig 110):

  POST   /admin/vocabulary/import      — Markdown import, 1-or-many words/file.
  GET    /admin/vocabulary             — list (category filter + headword search + page).
  GET    /admin/vocabulary/{id}        — full row for the edit form.
  PATCH  /admin/vocabulary/{id}        — partial update by stable id.
  DELETE /admin/vocabulary/{id}        — hard delete one word.
  POST   /admin/vocabulary/bulk-delete — hard-delete many by ids (one reload).
  POST   /admin/vocabulary/generate-audio — queue a voice-render job (BackgroundTask):
         retired; returns 409 with the Kokoro batch preparation requirement.

Every WRITE (import commit / patch / delete / bulk-delete) calls vocab_service.reload() (G1) so
the public /vocabulary grid + article reflect it without a restart; the mig-110
BEFORE-UPDATE trigger bumps updated_at so the public cache key (G2 = MAX(updated_at))
invalidates. The importer (services/vocab_import.py) does the parse→validate→upsert.

Audio is prepared locally in batches using Kokoro bf_emma. The console previews
stored recordings; the retired generation route refuses hosted/provider jobs.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, File, Header, HTTPException, Query, UploadFile
from pydantic import BaseModel

from database import supabase_admin
from routers.admin import require_admin
from services.content_import_service import decode_utf8_upload
from services.public_cache_invalidation import invalidate_vocabulary_cache
from services.vocab_content import vocab_service
from services.topic_service import run_content_write
from services.vocab_import import import_vocab_file

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/vocabulary", tags=["admin-vocabulary-content"])

# Cancelled requests have no response runner; retain their cache work until done.
_cancelled_refresh_tasks: set[asyncio.Task[None]] = set()


async def _reload_safe() -> bool:
    """G1 — rebuild the in-memory grid after a write so the public /vocabulary
    grid + article reflect it without a restart. Never fail the write on a hiccup.

    PC-J665: reload() reads vocab_cards synchronously, so it runs in a worker
    thread; the route still waits for it before responding. reload() publishes
    copy-on-write (PC-J449) and serializes concurrent rebuilds itself."""
    try:
        await asyncio.to_thread(vocab_service.reload)
        return True
    except Exception as exc:  # noqa: BLE001
        logger.error("[vocab] reload after write failed: %s", exc)
        return False


_RELOAD_FAILED_WARNING = (
    "Đã lưu thay đổi nhưng trang chưa nạp lại từ mới. "
    "Hệ thống đang giữ bản hiện tại tới lần nạp lại tiếp theo."
)


async def _reload_and_invalidate(background_tasks: BackgroundTasks) -> bool:
    """Expose canonical DB writes locally first, then expire Next in background.

    Returns False when reload failed so admin write endpoints can inform the
    caller that the save succeeded even though the live index was not refreshed.
    """
    reload_task = asyncio.create_task(_reload_safe())
    try:
        reloaded = await asyncio.shield(reload_task)
        if reloaded:
            background_tasks.add_task(invalidate_vocabulary_cache)
        return reloaded
    except asyncio.CancelledError:
        # The DB write already committed and the reload thread cannot stop.
        # Finish independently of the cancelled response, including when reload
        # completed just before cancellation reached this await.
        async def finish_cancelled_write() -> None:
            try:
                if await reload_task:
                    await asyncio.to_thread(invalidate_vocabulary_cache)
            except Exception as exc:  # noqa: BLE001 — best-effort cache work
                logger.warning("[vocab] invalidation after cancelled write failed type=%s",
                               type(exc).__name__)

        task = asyncio.create_task(finish_cancelled_write())
        _cancelled_refresh_tasks.add(task)
        task.add_done_callback(_cancelled_refresh_tasks.discard)
        raise


class VocabUpdate(BaseModel):
    """Partial-update payload. EVERY field is a real vocab_cards column (mig 110) —
    the schema-aware col-match test pins this (#538 lesson). id/slug/created_at/
    updated_at/import_batch_id and the audio_* columns are intentionally absent
    (slug is the stable URL key; audio is owned by the Kokoro pregen). updated_at
    auto-bumps via the BEFORE-UPDATE trigger, so the public cache key (G2) advances."""
    headword:       Optional[str]  = None
    category:       Optional[str]  = None
    level:          Optional[str]  = None
    part_of_speech: Optional[str]  = None
    pronunciation:  Optional[str]  = None
    syllables:      Optional[str]  = None   # Slice-2 orthographic specimen
    definition_en:  Optional[str]  = None
    definition_vi:  Optional[str]  = None   # mig112 curated VN definition
    gloss_vi:       Optional[str]  = None
    example:        Optional[str]  = None
    register:       Optional[str]  = None
    common_error:   Optional[str]  = None
    memory_hook:    Optional[str]  = None
    source:         Optional[str]  = None
    group:          Optional[str]  = None
    synonyms:       Optional[list] = None
    antonyms:       Optional[list] = None
    collocations:   Optional[list] = None
    related_words:  Optional[list] = None
    word_family:    Optional[list] = None   # mig112 — "Họ từ" (≠ related_words)
    body_html:      Optional[str]  = None


class BulkDeleteRequest(BaseModel):
    """ids to hard-delete. Pydantic validates each is a UUID (bad id → 422)."""
    ids: list[UUID]


class GenerateAudioRequest(BaseModel):
    """Which words to render + how. Target = ids OR category OR all (in that
    precedence). Retained for older clients; hosted generation is disabled.
    Vocabulary audio is prepared with Kokoro bf_emma by the operator batch CLI."""
    ids:                  Optional[list[UUID]] = None
    category:             Optional[str]        = None
    all:                  bool                 = False
    engine:               str                  = "kokoro"
    scope:                str                  = "both"
    skip_existing_audio:  bool                 = False


@router.post("/import")
async def import_vocab_word(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    dry_run: bool = Query(default=True),
    authorization: str | None = Header(None),
):
    """Import a vocab file of ONE-OR-MANY word blocks (frontmatter + body each).
    dry_run=true (default) parses + validates every block without touching the DB
    so the admin preview can show "thêm X / cập nhật Y / lỗi Z (block + dòng)"
    before committing. Commit is all-or-nothing: any block error → nothing writes.

    Returns {dry_run, blocks[], validation_errors[], committed_ids[], summary,
    duplicate_slugs, parsed_data, action} (the last two mirror the single block
    when the file holds exactly one word)."""
    await require_admin(authorization)

    text = decode_utf8_upload(await file.read())
    # Category-runtime (Slice-A): no whitelist — the importer normalizes the
    # frontmatter category to a slug and accepts any topic; a new category
    # auto-surfaces via DISTINCT-from-DB after the reload() below.
    result = await asyncio.to_thread(run_content_write, import_vocab_file, text, dry_run=dry_run)

    # G1 — after a real commit, rebuild the in-memory index so the words are live
    # immediately (no restart). reload() re-reads vocab_cards (the source of truth).
    if result["committed_ids"] and not result["dry_run"]:
        if not await _reload_and_invalidate(background_tasks):
            result = {
                **result,
                "reload_failed": True,
                "reload_warning": _RELOAD_FAILED_WARNING,
            }

    return result


# ── CRUD console (V-admin) — mirrors admin_writing_tips ───────────────────────
# Writes use supabase_admin (bypasses RLS; mig110 RLS is SELECT-public only).
# After every write we reload() so the public grid/article reflect it (G1), and
# the BEFORE-UPDATE trigger bumps updated_at so the public cache invalidates (G2).

_LIST_COLS = (
    "id,slug,headword,category,level,part_of_speech,pronunciation,gloss_vi,"
    "audio_headword,audio_example,audio_status,updated_at"
)


@router.get("")
async def list_vocab(
    category:      Optional[str] = Query(default=None),
    q:             Optional[str] = Query(default=None, description="headword search"),
    limit:         int           = Query(default=50, ge=1, le=200),
    offset:        int           = Query(default=0, ge=0),
    authorization: str | None    = Header(None),
):
    """List words for the admin console — newest-updated first, with optional
    category filter + headword search + pagination (the table can hold >30
    topics, so we never load everything at once)."""
    await require_admin(authorization)

    def _load():
        query = supabase_admin.table("vocab_cards").select(_LIST_COLS, count="exact")
        if category:
            query = query.eq("category", category)
        if q:
            query = query.ilike("headword", f"%{q}%")
        res = query.order("updated_at", desc=True).order("id", desc=True).range(offset, offset + limit - 1).execute()
        return {
            "words":  res.data or [],
            "total":  getattr(res, "count", None),
            "limit":  limit,
            "offset": offset,
        }

    return await asyncio.to_thread(_load)


@router.get("/{vocab_id}")
async def get_vocab(vocab_id: UUID, authorization: str | None = Header(None)):
    """Full row for the edit form."""
    await require_admin(authorization)

    def _load():
        res = supabase_admin.table("vocab_cards").select("*").eq("id", str(vocab_id)).limit(1).execute()
        if not res.data:
            raise HTTPException(404, "Không tìm thấy từ vựng.")
        return res.data[0]

    return await asyncio.to_thread(_load)


@router.patch("/{vocab_id}")
async def update_vocab(
    vocab_id: UUID,
    body:     VocabUpdate,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Partial update by stable id (editing the headword does NOT move the slug —
    the article URL stays valid). Only fields present in the body are written."""
    await require_admin(authorization)

    patch = body.model_dump(exclude_unset=True)
    if not patch:
        raise HTTPException(400, "Không có trường nào để cập nhật.")
    def _update():
        # Mục 931 A1: clear cached TTS audio only when the spoken text truly changes.
        if "example" in patch or "headword" in patch:
            prev_res = (
                supabase_admin.table("vocab_cards")
                .select("id, headword, example")
                .eq("id", str(vocab_id))
                .limit(1)
                .execute()
            )
            if not prev_res.data:
                raise HTTPException(404, "Không tìm thấy từ vựng.")
            prev_row = prev_res.data[0]
            if "example" in patch and str(patch.get("example") or "") != str(prev_row.get("example") or ""):
                patch["audio_example"] = None
            if "headword" in patch and str(patch.get("headword") or "") != str(prev_row.get("headword") or ""):
                patch["audio_headword"] = None
        # Keep topic_id in sync when the category changes (the topic spine relies on
        # topic_id; a category edit must re-point the card to the matching topic).
        if "category" in patch:
            from services.topic_service import resolve_topic_id_for_category
            patch["topic_id"] = resolve_topic_id_for_category(patch["category"])
        try:
            res = supabase_admin.table("vocab_cards").update(patch).eq("id", str(vocab_id)).execute()
        except Exception as exc:  # noqa: BLE001
            logger.error("update_vocab failed id=%s: %s", vocab_id, exc)
            raise HTTPException(500, "Không cập nhật được từ vựng.")
        if not res.data:
            raise HTTPException(404, "Không tìm thấy từ vựng.")
        return res.data[0]

    row = await asyncio.to_thread(run_content_write, _update)
    if not await _reload_and_invalidate(background_tasks):
        return {
            **row,
            "reload_failed": True,
            "reload_warning": _RELOAD_FAILED_WARNING,
        }
    return row


@router.delete("/{vocab_id}")
async def delete_vocab(
    vocab_id: UUID,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Hard delete one word. NOTE: a seed word that still exists in content_vocab/**
    will reappear if the migrate-in script is re-run — flagged for the operator."""
    await require_admin(authorization)
    def _delete():
        res = supabase_admin.table("vocab_cards").delete().eq("id", str(vocab_id)).execute()
        if not res.data:
            raise HTTPException(404, "Không tìm thấy từ vựng.")

    await asyncio.to_thread(_delete)
    payload = {"message": "Đã xóa từ vựng", "id": str(vocab_id)}
    if not await _reload_and_invalidate(background_tasks):
        payload["reload_failed"] = True
        payload["reload_warning"] = _RELOAD_FAILED_WARNING
    return payload


@router.post("/bulk-delete")
async def bulk_delete_vocab(
    body: BulkDeleteRequest,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Hard-delete many words by id in ONE query → ONE reload (G1). Returns the
    deleted count + any ids that weren't found (idempotent-ish; never 500s on a
    stale id). The FE shows the selected words + a counted confirm before calling,
    so this is a by-ids delete, never a blind delete-by-category."""
    await require_admin(authorization)
    ids = [str(i) for i in body.ids]
    if not ids:
        raise HTTPException(400, "Không có từ nào để xóa.")
    def _bulk_delete():
        res = supabase_admin.table("vocab_cards").delete().in_("id", ids).execute()
        deleted = res.data or []
        deleted_ids = {str(r.get("id")) for r in deleted}
        not_found = [i for i in ids if i not in deleted_ids]
        return deleted_ids, not_found

    deleted_ids, not_found = await asyncio.to_thread(_bulk_delete)
    payload = {"deleted_count": len(deleted_ids), "not_found": not_found}
    if deleted_ids and not await _reload_and_invalidate(background_tasks):
        payload["reload_failed"] = True
        payload["reload_warning"] = _RELOAD_FAILED_WARNING
    return payload


@router.post("/generate-audio")
async def generate_audio(
    body: GenerateAudioRequest,
    authorization: str | None = Header(None),
):
    """Keep older clients from silently producing a different Vocabulary voice.

    Hosted deployments do not contain the local Kokoro model. Do not acknowledge
    a queued job that cannot run, or fall back to another provider.
    """
    await require_admin(authorization)
    raise HTTPException(409, "Audio Vocabulary chỉ dùng Kokoro bf_emma và được chuẩn bị theo lô sau khi lưu nội dung. Chưa có tác vụ nào được xếp hàng.")
