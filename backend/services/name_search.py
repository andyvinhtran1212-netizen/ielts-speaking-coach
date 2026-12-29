"""Accent-insensitive substring search across paged Supabase tables (mục 658 / D-793)."""

from __future__ import annotations

import unicodedata
from typing import Any, Callable

_PAGE_SIZE = 1000
USER_BATCH_SIZE = 100


def fold(text: Any) -> str:
    """Lower case without Vietnamese accents, for search and sorting."""
    value = unicodedata.normalize("NFD", str(text or "")).replace("đ", "d").replace("Đ", "D")
    return "".join(ch for ch in value if not unicodedata.combining(ch)).lower().strip()


def match_folded_rows(
    build_query: Callable[[], Any],
    *,
    columns: tuple[str, ...],
    term: str | None,
    page_size: int = _PAGE_SIZE,
) -> list[dict] | None:
    """Read ``build_query()`` in pages ordered by ``id`` and return rows matching ``term``.

    Returns ``None`` when ``term`` is empty/whitespace after accent folding (no filter).
    Each column is checked independently (never concatenated) using literal
    accent-insensitive substring matching (``%`` and ``_`` are ordinary characters).
    Any error on any page propagates so callers never return partial results.
    """
    needle = fold(term)
    if not needle:
        return None
    matched: list[dict] = []
    offset = 0
    while True:
        page = build_query().order("id").range(offset, offset + page_size - 1).execute().data or []
        for row in page:
            if any(needle in fold(row.get(col)) for col in columns):
                matched.append(row)
        if len(page) < page_size:
            return matched
        offset += page_size


def matching_ids(
    build_query: Callable[[], Any],
    *,
    columns: tuple[str, ...],
    term: str | None,
    page_size: int = _PAGE_SIZE,
) -> list[str] | None:
    """Return deduplicated matching row ``id`` values, or ``None`` if term is blank."""
    rows = match_folded_rows(build_query, columns=columns, term=term, page_size=page_size)
    if rows is None:
        return None
    return list(dict.fromkeys(str(r["id"]) for r in rows if r.get("id")))


def id_batches(ids: list[Any], batch_size: int = USER_BATCH_SIZE) -> list[list[str]]:
    """Deduplicate ``ids`` while preserving order and split into bounded ``in_()`` batches."""
    unique = list(dict.fromkeys(str(raw) for raw in ids if raw is not None and str(raw)))
    return [unique[i:i + batch_size] for i in range(0, len(unique), batch_size)]


def fetch_ordered_rows_for_user_batches(
    build_for_batch: Callable[[list[str]], Any],
    user_ids: list[Any],
    candidate_limit: int,
    *,
    batch_size: int = USER_BATCH_SIZE,
    page_size: int = _PAGE_SIZE,
) -> tuple[list[dict], int]:
    """Read top ``candidate_limit`` rows per disjoint user batch and sum exact totals.

    Deduplicates user ids before batching and deduplicates returned rows by ``id``
    after merging (prevents duplicates when ``candidate_limit > page_size`` and new
    rows arrive mid-read). Returns merged rows sorted by ``(created_at, id)`` desc.
    """
    rows: list[dict] = []
    seen_row_ids: set[str] = set()
    total = 0
    for user_batch in id_batches(user_ids, batch_size=batch_size):
        offset = 0
        remaining = candidate_limit
        batch_total: int | None = None
        while remaining > 0:
            take = min(page_size, remaining)
            response = (
                build_for_batch(user_batch)
                .order("created_at", desc=True)
                .order("id", desc=True)
                .range(offset, offset + take - 1)
                .execute()
            )
            page = response.data or []
            if batch_total is None:
                batch_total = getattr(response, "count", None) or 0
                total += batch_total
            for row in page:
                rid = row.get("id")
                if rid is not None:
                    rid_key = str(rid)
                    if rid_key in seen_row_ids:
                        continue
                    seen_row_ids.add(rid_key)
                rows.append(row)
            if len(page) < take:
                break
            offset += take
            remaining -= take
    rows.sort(
        key=lambda row: (str(row.get("created_at") or ""), str(row.get("id") or "")),
        reverse=True,
    )
    return rows, total
