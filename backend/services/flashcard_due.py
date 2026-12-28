"""Shared due-flashcard count and card query (mục 457, D-519, D-312).

Single source of truth across ``/due/count``, ``auto:due``, ``/stats``
(``due_now``), Home (``student_home_aggregator``), and the learner dashboard
(``dashboard_aggregator``). ``user_id`` is required and filtered on both
``flashcard_reviews`` and ``user_vocabulary`` because Home queries with a
service-role client (no RLS).
"""

from __future__ import annotations

from services.srs import due_cutoff

_DUE_REVIEW_PAGE = 1000
_VOCAB_ID_CHUNK = 200


def fetch_all_due_reviews(sb, user_id: str, cutoff_iso: str) -> list[dict]:
    """Read every due flashcard_reviews row for ``user_id`` earliest-first without a 1000-row cap."""
    rows: list[dict] = []
    offset = 0
    while True:
        page = (
            sb.table("flashcard_reviews")
            .select("vocabulary_id, next_review_at")
            .eq("user_id", user_id)
            .lte("next_review_at", cutoff_iso)
            .order("next_review_at", desc=False)
            .order("id", desc=False)
            .range(offset, offset + _DUE_REVIEW_PAGE - 1)
            .execute()
        ).data or []
        rows.extend(page)
        if len(page) < _DUE_REVIEW_PAGE:
            return rows
        offset += len(page)


def ordered_due_vocab_ids(review_rows: list[dict]) -> list[str]:
    return list(dict.fromkeys(r["vocabulary_id"] for r in review_rows if r.get("vocabulary_id")))


def fetch_eligible_due_vocab(sb, user_id: str, vocab_ids: list[str], *, fields: str) -> list[dict]:
    rows: list[dict] = []
    for start in range(0, len(vocab_ids), _VOCAB_ID_CHUNK):
        chunk = vocab_ids[start : start + _VOCAB_ID_CHUNK]
        page = (
            sb.table("user_vocabulary")
            .select(fields)
            .eq("user_id", user_id)
            .in_("id", chunk)
            .eq("is_archived", False)
            .eq("is_skipped", False)
            .eq("is_pending", False)
            .neq("source_type", "needs_review")
            .execute()
        ).data or []
        rows.extend(page)
    return rows


def count_due_vocab(sb, user_id: str) -> int:
    """Count eligible due flashcards for ``user_id`` in the current VN study day.

    Raises on DB read errors so each caller enforces its own error contract.
    """
    cutoff_iso = due_cutoff().isoformat()
    due_reviews = fetch_all_due_reviews(sb, user_id, cutoff_iso)
    vocab_ids = ordered_due_vocab_ids(due_reviews)
    if not vocab_ids:
        return 0
    rows = fetch_eligible_due_vocab(sb, user_id, vocab_ids, fields="id")
    return len(rows)
