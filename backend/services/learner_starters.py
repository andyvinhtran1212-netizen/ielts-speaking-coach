"""Starter papers of the skill hub (LEARNERCORE-0063 FR-112, FR-126; T25s).

"Bắt đầu với một bài" shows one fixed paper per skill to a learner who has
nothing to resume and no attempt yet. The owner sets the papers; nobody writes
the database directly. The value lives under the ``learner_starters`` key of
``admin_settings`` (migration 440)::

    {"speaking": {"topic_id": "<uuid>"} | null,
     "writing":  {"prompt_id": "<id>"} | null,
     "listening": {"test_uuid": "<uuid>"} | null,
     "reading":  {"test_uuid": "<uuid>"} | null}

A missing skill key reads as null.

* :func:`get` returns the four skills, cached for ``_TTL_SECONDS``; a stored
  entry of the wrong shape reads as null (logged, never trusted).
* :func:`set_many` checks every change, then merges only those skills through
  ``fn_admin_settings_merge`` (value and ``admin_settings_log`` row in one
  transaction, ``reason`` required). A paper must be open to public
  self-practice at write time, by the same rules as "Tự luyện bài này"
  (``class_self_practice.open_papers``): Listening/Reading in the public
  practice catalog, published, public and not held for an exam; Speaking a
  topic active in the topic library. Writing has no self-practice prompt bank
  until G08, so a Writing starter is refused (``starter_unsupported``).
* :func:`starter_for` re-checks at read time: a paper that is no longer open
  hides the block (FR-112).
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any, Dict, Iterable, Optional, Tuple

from database import supabase_admin

logger = logging.getLogger(__name__)

SETTINGS_KEY = "learner_starters"
SKILLS = ("speaking", "writing", "listening", "reading")
ID_FIELD = {"speaking": "topic_id", "writing": "prompt_id", "listening": "test_uuid", "reading": "test_uuid"}
LABELS = {"speaking": "Speaking", "writing": "Writing", "listening": "Listening", "reading": "Reading"}
# Shared single source of truth for paper type labels (imported by student_skill_hub;
# learner_starters never imports back from student_skill_hub).
TEST_TYPE_LABELS = {"full": "Full test", "mini": "Mini test"}
_STARTER_KIND_LABELS = {
    **TEST_TYPE_LABELS,
    "drill": "Bài luyện",
    "practice": "Bài luyện",
}
_TTL_SECONDS = 60.0
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

_CATALOG = {"listening": "listening_public_practice_catalog",
             "reading": "reading_public_practice_catalog"}
_CHILD_TABLES = {"listening": "listening_content", "reading": "reading_passages"}
_CHILD_COLUMNS = {"listening": "test_id, metadata", "reading": "test_id, slug, metadata"}
_CHILD_CHUNK_SIZE = 50
CANDIDATE_LIMIT = 200
_CANDIDATE_PAGE_SIZE = 500
_CANDIDATE_MAX_PAGES = 50
_CANDIDATE_COLUMNS = {
    "listening": ("id, title, test_id, test_type, status, exam_only, is_public, public_practice_enabled, "
                  "full_audio_storage_path, assembled_audio_storage_path, metadata, created_at"),
    "reading": "id, title, test_id, test_type, status, exam_only, is_public, public_practice_enabled, metadata, created_at",
    "speaking": "id, title, part, is_active, created_at",
}


def paper_kind_label(skill: str, row: Optional[Dict[str, Any]]) -> Optional[str]:
    """Human label for a starter paper's type; None when missing or unrecognized."""
    if not isinstance(row, dict):
        return None
    if skill == "speaking":
        part = row.get("part")
        return f"Part {part}" if part in (1, 2, 3) else None
    if skill in ("listening", "reading"):
        raw = row.get("test_type")
        test_type = raw.strip().lower() if isinstance(raw, str) else ""
        if not test_type:
            return None
        return _STARTER_KIND_LABELS.get(test_type)
    return None

UNAVAILABLE = ("starter_paper_unavailable", "Đề này hiện không mở cho tự luyện công khai, nên không đặt làm đề khởi đầu được.")
UNSUPPORTED = ("starter_unsupported", "Writing chưa có ngân hàng đề tự luyện, nên chưa đặt đề khởi đầu được.")


class StartersUnavailable(Exception):
    """The stored value could not be read and there is no previous copy."""


class StarterChangeError(Exception):
    """A change was refused before anything was written."""

    def __init__(self, code: str, message: str, skill: Optional[str] = None):
        super().__init__(message)
        self.code, self.message, self.skill = code, message, skill


_cache: Optional[Tuple[Dict[str, Optional[Dict[str, str]]], float]] = None


def clear_cache() -> None:
    global _cache
    _cache = None


def _entry(skill: str, value: Any) -> Optional[Dict[str, str]]:
    """`{id_field: id}` when `value` has exactly that shape, else None."""
    if not isinstance(value, dict) or set(value) != {ID_FIELD[skill]}:
        return None
    ident = value[ID_FIELD[skill]]
    if not isinstance(ident, str) or not ident.strip():
        return None
    if ID_FIELD[skill] != "prompt_id" and not _UUID_RE.match(ident):
        return None
    return {ID_FIELD[skill]: ident}


def _resolve(stored: Any) -> Dict[str, Optional[Dict[str, str]]]:
    stored = stored if isinstance(stored, dict) else {}
    out: Dict[str, Optional[Dict[str, str]]] = {}
    for skill in SKILLS:
        raw = stored.get(skill)
        entry = _entry(skill, raw) if raw is not None else None
        if raw is not None and entry is None:
            logger.warning("learner_starters: stored %s=%r has the wrong shape; read as null", skill, raw)
        out[skill] = entry
    return out


def _read_stored():
    return (supabase_admin.table("admin_settings").select("value")
            .eq("key", SETTINGS_KEY).limit(1).execute())


def _merge(changes: dict, reason: str, actor: Optional[str]):
    return supabase_admin.rpc("fn_admin_settings_merge", {
        "p_key": SETTINGS_KEY, "p_changes": changes, "p_reason": reason, "p_actor": actor,
    }).execute()


async def _read() -> Dict[str, Optional[Dict[str, str]]]:
    """The four skills, uncached."""
    res = await asyncio.to_thread(_read_stored)
    rows = getattr(res, "data", None) or []
    return _resolve(rows[0].get("value") if rows else None)


async def get() -> Dict[str, Optional[Dict[str, str]]]:
    """The four skills, cached; a failed read with a previous copy serves it."""
    global _cache
    now = time.monotonic()
    if _cache is not None and _cache[1] > now:
        return dict(_cache[0])
    try:
        values = await _read()
    except Exception as exc:
        if _cache is not None:
            logger.warning("learner_starters: read failed (%s); serving the previous copy", type(exc).__name__)
            return dict(_cache[0])
        raise StartersUnavailable("learner_starters_unavailable") from exc
    _cache = (values, now + _TTL_SECONDS)
    return dict(values)


# ── is the paper open to public self-practice? ────────────────────────────────


def _fetch_child_rows(db, skill: str, test_ids: Iterable[str]) -> Dict[str, list[Dict[str, Any]]]:
    """Read child passages/sections used by the learner Cambridge gate.

    Fail closed: any read error propagates to callers rather than silently
    treating a paper as non-Cambridge.
    """
    table = _CHILD_TABLES.get(skill)
    ids = sorted({str(i).strip() for i in test_ids if i and str(i).strip()})
    if not table or not ids:
        return {}
    grouped: Dict[str, list[Dict[str, Any]]] = {}
    cols = _CHILD_COLUMNS[skill]
    for start in range(0, len(ids), _CHILD_CHUNK_SIZE):
        chunk = ids[start:start + _CHILD_CHUNK_SIZE]
        rows = db.table(table).select(cols).in_("test_id", chunk).execute().data or []
        for row in rows:
            if isinstance(row, dict) and row.get("test_id"):
                grouped.setdefault(str(row["test_id"]), []).append(row)
    return grouped


def _paper_is_cambridge(skill: str, paper_row: Dict[str, Any], children: list[Dict[str, Any]] | None) -> bool:
    from services.cambridge_access_gate import is_cambridge_paper

    if skill == "reading":
        return is_cambridge_paper(paper_row, passages=children or None)
    if skill == "listening":
        return is_cambridge_paper(paper_row, sections=children or None)
    return False


def open_paper(db, skill: str, entry: Optional[Dict[str, str]]) -> Optional[Dict[str, Any]]:
    """The paper row when `entry` names a paper open to public self-practice
    now, by the T30b rules and excluding Cambridge-gated papers (including
    child passages/sections); None otherwise. Writing is never open (no G08).

    Child-read errors propagate so callers fail closed (503 on PATCH,
    available=None on admin GET)."""
    from services.class_self_practice import open_papers

    if not entry or skill not in ("speaking", "listening", "reading"):
        return None
    ident = entry[ID_FIELD[skill]]
    paper = open_papers(db, {skill: {ident}})[skill].get(ident)
    if paper is None or skill == "speaking":
        return paper
    # Read title + test_type + Cambridge provenance fields from the same catalog view
    # plus child passages/sections matching cambridge_access_gate.is_cambridge_paper.
    rows = (db.table(_CATALOG[skill]).select("id, title, test_id, test_type, metadata").eq("id", ident)
            .limit(1).execute().data) or []
    meta_row = rows[0] if rows else {}
    children = _fetch_child_rows(db, skill, [ident]).get(ident, [])
    if _paper_is_cambridge(skill, {**paper, **meta_row}, children):
        return None
    result = dict(paper)
    if "title" not in result:
        result["title"] = meta_row.get("title")
    if "test_type" not in result and "test_type" in meta_row:
        result["test_type"] = meta_row.get("test_type")
    return result


def list_candidates(db, skill: str, q: Optional[str] = None) -> Dict[str, Any]:
    """List up to ``CANDIDATE_LIMIT`` papers eligible as learner starters.

    Pages through the public-practice catalog view (or active Speaking topics)
    newest first, filters using ``_listening_open`` / ``_reading_open``,
    ``is_test_label``, search ``q``, and the full learner Cambridge check
    (including child passages/sections, fail closed) BEFORE truncating to
    ``CANDIDATE_LIMIT``.
    """
    from services.cambridge_access_gate import is_cambridge_paper
    from services.class_self_practice import _listening_open, _reading_open
    from services.test_data_visibility import is_test_label

    if skill not in SKILLS:
        raise StarterChangeError("unknown_skill", "Kỹ năng này không có đề khởi đầu.", skill)
    if skill == "writing":
        raise StarterChangeError(*UNSUPPORTED, skill)

    table = "topics" if skill == "speaking" else _CATALOG[skill]
    needle = (q or "").strip().casefold()
    seen: set[str] = set()
    matched: list[Dict[str, Any]] = []
    truncated = False

    for page in range(_CANDIDATE_MAX_PAGES):
        start = page * _CANDIDATE_PAGE_SIZE
        query = db.table(table).select(_CANDIDATE_COLUMNS[skill])
        if skill == "speaking":
            query = query.eq("is_active", True)
        else:
            query = query.eq("status", "published")
        raw_rows = (
            query.order("created_at", desc=True)
            .order("id")
            .range(start, start + _CANDIDATE_PAGE_SIZE - 1)
            .execute()
            .data
        ) or []
        for row in raw_rows:
            if not isinstance(row, dict):
                continue
            ident = str(row.get("id") or "").strip()
            title = str(row.get("title") or "").strip()
            if not ident or not title or ident in seen:
                continue
            if skill == "listening":
                if not _listening_open(row) or is_cambridge_paper(row):
                    continue
            elif skill == "reading":
                if not _reading_open(row) or is_cambridge_paper(row):
                    continue
            elif not row.get("is_active"):
                continue
            if is_test_label(title):
                continue
            if needle and needle not in title.casefold():
                continue
            seen.add(ident)
            matched.append({"id": ident, "title": title, "row": row})
        if len(raw_rows) < _CANDIDATE_PAGE_SIZE:
            break
    else:
        truncated = True

    if skill in ("listening", "reading") and matched:
        children_by_id = _fetch_child_rows(db, skill, [m["id"] for m in matched])
        matched = [
            m for m in matched
            if not _paper_is_cambridge(skill, m["row"], children_by_id.get(m["id"], []))
        ]

    if len(matched) > CANDIDATE_LIMIT:
        truncated = True
        matched = matched[:CANDIDATE_LIMIT]

    return {
        "items": [
            {"id": m["id"], "title": m["title"], "kind": paper_kind_label(skill, m["row"])}
            for m in matched
        ],
        "truncated": truncated,
    }


def validate_changes(changes: Iterable[Tuple[str, Any]], db=None) -> Dict[str, Optional[Dict[str, str]]]:
    """``[(skill, value)]`` -> ``{skill: entry | None}``, or :class:`StarterChangeError`.
    Reads the papers (one read per skill) to refuse a paper not open now."""
    db = db or supabase_admin
    merged: Dict[str, Optional[Dict[str, str]]] = {}
    for skill, value in changes:
        if skill not in SKILLS:
            raise StarterChangeError("unknown_skill", "Kỹ năng này không có đề khởi đầu.", skill)
        if skill in merged:
            raise StarterChangeError("duplicate_skill", f"{LABELS[skill]} có hai giá trị trong cùng một lần lưu.", skill)
        if value is None:
            merged[skill] = None
            continue
        if skill == "writing":
            raise StarterChangeError(*UNSUPPORTED, skill)
        entry = _entry(skill, value)
        if entry is None:
            raise StarterChangeError(
                "invalid_value", f"{LABELS[skill]}: cần đúng một trường {ID_FIELD[skill]} hợp lệ.", skill)
        if open_paper(db, skill, entry) is None:
            raise StarterChangeError(*UNAVAILABLE, skill)
        merged[skill] = entry
    if not merged:
        raise StarterChangeError("no_changes", "Chưa có thay đổi nào để lưu.")
    return merged


async def set_many(changes: Iterable[Tuple[str, Any]], reason: str,
                   actor: Optional[str]) -> Dict[str, Optional[Dict[str, str]]]:
    """Check, then merge and log in one transaction; returns the new values.

    Only the requested skills are sent: a skill missing from the stored object
    reads as null, so nothing is padded. Padding from a read taken outside the
    merge's lock would let two first saves of different skills clear each other."""
    global _cache
    merged = await asyncio.to_thread(validate_changes, list(changes))
    res = await asyncio.to_thread(_merge, merged, reason, actor)
    answer = getattr(res, "data", None)
    if isinstance(answer, dict) and answer.get("changed") is False:
        raise StarterChangeError("no_changes", "Các đề này đã được lưu từ trước; không có gì thay đổi.")
    stored = answer.get("value") if isinstance(answer, dict) else None
    if not isinstance(stored, dict):
        clear_cache()
        return await get()
    values = _resolve(stored)
    _cache = (values, time.monotonic() + _TTL_SECONDS)
    return dict(values)


def items(db, values: Dict[str, Optional[Dict[str, str]]]) -> list[Dict[str, Any]]:
    """API rows for the admin: each skill's value, the paper title and whether
    it is still open (a starter that closed since it was set is hidden from
    learners and shown here as unavailable)."""
    out = []
    for skill in SKILLS:
        entry = values.get(skill)
        paper = None
        if entry and skill != "writing":
            try:
                paper = open_paper(db, skill, entry)
            except Exception:
                logger.warning("learner_starters: paper read failed for %s", skill)
                out.append({"skill": skill, "value": entry, "title": None, "kind": None, "available": None})
                continue
        out.append({
            "skill": skill, "value": entry,
            "title": (paper or {}).get("title") if paper else None,
            "kind": paper_kind_label(skill, paper) if paper else None,
            "available": None if entry is None else paper is not None,
        })
    return out


# ── learner side (FR-112) ─────────────────────────────────────────────────────

_SPEAKING_ALL = "/speaking?view=all"


def starter_for(db, skill: str, values: Dict[str, Optional[Dict[str, str]]]) -> Optional[Dict[str, Any]]:
    """The hub's `starter` for `skill`, or None when unset or no longer open."""
    from urllib.parse import urlencode

    entry = values.get(skill)
    paper = open_paper(db, skill, entry)
    if paper is None:
        return None
    if skill == "listening":
        kind = paper_kind_label(skill, paper)
        meta = f"Listening · {kind}" if kind else "Listening"
        href = "/core-player/launch?" + urlencode({"surface": "listening_test", "id": str(paper["id"])})
        return {"title": paper.get("title") or "Đề Listening khởi đầu", "meta": meta,
                "uses_credit": False, "href": href}
    if skill == "reading":
        kind = paper_kind_label(skill, paper)
        meta = f"Reading · {kind}" if kind else "Reading"
        href = "/core-player/launch?" + urlencode({"surface": "reading_exam", "test_id": str(paper["test_id"])})
        return {"title": paper.get("title") or "Đề Reading khởi đầu", "meta": meta,
                "uses_credit": False, "href": href}
    part = paper.get("part") if paper.get("part") in (1, 2, 3) else 1
    title = (paper.get("title") or "").strip()
    if not title:
        return None
    return {"title": title, "meta": f"Speaking Part {part}", "uses_credit": True,
            "href": _SPEAKING_ALL,
            "session_params": {"mode": "practice", "part": part, "topic": title}}
