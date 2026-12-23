"""Shared PostgREST pagination helper for learner read paths (LEARNER-READ-PAGING-1 / D-212)."""

from __future__ import annotations

import logging
from typing import Any, Callable

logger = logging.getLogger(__name__)


def fetch_all(
    build: Callable[[], Any],
    page: int = 1000,
    max_pages: int = 20,
    *,
    label: str = "",
) -> list[dict]:
    """Execute a Supabase/PostgREST query across pages using ``.range()``.

    ``build`` must return a fresh query with a deterministic ``.order(...)``
    including ``id`` as tie-breaker so rows cannot duplicate or skip across
    page boundaries. Stops once a page returns fewer than ``page`` rows or
    after ``max_pages`` pages (logging a warning when capped).
    """
    if page < 1:
        raise ValueError("page must be >= 1")
    if max_pages < 1:
        raise ValueError("max_pages must be >= 1")

    rows: list[dict] = []
    seen_ids: set[Any] = set()
    start = 0
    for _ in range(max_pages):
        batch = build().range(start, start + page - 1).execute().data or []
        for row in batch:
            row_id = row.get("id") if isinstance(row, dict) else None
            if row_id is not None:
                if row_id in seen_ids:
                    continue
                seen_ids.add(row_id)
            rows.append(row)
        if len(batch) < page:
            return rows
        start += page

    logger.warning(
        "[supabase_paging] fetch_all reached max_pages=%d (page=%d, rows=%d%s); results may be truncated",
        max_pages,
        page,
        len(rows),
        f", label={label}" if label else "",
    )
    return rows


def fetch_keyset_all(
    build: Callable[[], Any],
    *,
    page_size: int = 1000,
    cursor_col: str = "id",
) -> list[dict]:
    """Read a complete PostgREST result using a keyset cursor (no ``.range()``, no cap).

    Mirrors ``_usage_paged`` (``routers/admin/access_codes.py``): every page is
    ordered ascending by ``cursor_col`` and resumes strictly after the last row's
    cursor value. Raises ``RuntimeError`` when a full page lacks a progressing
    cursor so callers fail loudly instead of looping or returning partial data.
    """
    if page_size < 1:
        raise ValueError("page_size must be >= 1")
    if not cursor_col:
        raise ValueError("cursor_col must be non-empty")

    rows: list[dict] = []
    cursor: Any = None
    seen_cursors: set[Any] = set()
    while True:
        query = build().order(cursor_col).limit(page_size)
        if cursor is not None:
            query = query.gt(cursor_col, cursor)
        page = query.execute().data or []
        rows.extend(page)
        if len(page) < page_size:
            return rows
        last_row = page[-1] if isinstance(page[-1], dict) else {}
        next_cursor = last_row.get(cursor_col)
        if (
            next_cursor is None
            or (isinstance(next_cursor, str) and not next_cursor)
            or next_cursor == cursor
            or next_cursor in seen_cursors
        ):
            raise RuntimeError(f"keyset pagination requires a progressing {cursor_col} cursor")
        seen_cursors.add(next_cursor)
        cursor = next_cursor


def fetch_in_chunks(
    build_for_chunk: Callable[[list[str]], Any],
    ids: list[Any] | tuple[Any, ...] | set[Any],
    *,
    chunk_size: int = 100,
    page_size: int = 1000,
    cursor_col: str = "id",
) -> list[dict]:
    """Deduplicate ``ids``, query in ``chunk_size`` batches, and page each batch via keyset.

    No ``.range()`` and no hidden page cap: every exception in any chunk or page
    propagates so callers never silently return partial results.
    """
    if chunk_size < 1:
        raise ValueError("chunk_size must be >= 1")
    if page_size < 1:
        raise ValueError("page_size must be >= 1")

    unique_ids = list(dict.fromkeys(str(raw) for raw in ids if raw is not None and str(raw)))
    if not unique_ids:
        return []

    rows: list[dict] = []
    for start in range(0, len(unique_ids), chunk_size):
        chunk = unique_ids[start : start + chunk_size]
        rows.extend(
            fetch_keyset_all(
                lambda c=chunk: build_for_chunk(c),
                page_size=page_size,
                cursor_col=cursor_col,
            )
        )
    return rows
