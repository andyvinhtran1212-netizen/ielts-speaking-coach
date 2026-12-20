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
