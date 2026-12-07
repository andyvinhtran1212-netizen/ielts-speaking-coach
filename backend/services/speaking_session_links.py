"""Shared helper for resolving canonical Speaking Full Test result links.

A ``test_full`` session may link to ``/speaking/full-test/result?session_id=<p1_id>``
only when backend confirms all 3 parts (1, 2, 3) exist under the same
``full_test_attempt_id`` for that learner. Legacy sessions without
``full_test_attempt_id`` and partial/backfilled chains fall back to
``/result?id=<session_id>`` so callers never hit 400/409 on ``/full-test-summary``.
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Mapping, Sequence
from urllib.parse import urlencode

_FULL_TEST_EXPECTED_QUESTION_COUNTS = (9, 1, 5)


def resolve_complete_full_test_p1_map(
    db: Any,
    user_id: str,
    rows: Sequence[Mapping[str, Any]],
) -> dict[str, str]:
    """Return ``{full_test_attempt_id: p1_session_id}`` for complete 3-part chains.

    Matches ``get_full_test_summary()`` invariants so callers only link to
    ``/speaking/full-test/result?session_id=<p1_id>`` when all 3 parts exist,
    share one ``sitting_id``, and have saved ``(9, 1, 5)`` questions. Fails
    closed (``{}``) if sibling/question verification fails.
    """
    attempt_rows: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        if row.get("mode") == "test_full" and row.get("full_test_attempt_id"):
            att = str(row["full_test_attempt_id"])
            attempt_rows.setdefault(att, []).append(dict(row))

    if not attempt_rows:
        return {}

    def _valid_attempt_rows(att_rows: list[dict[str, Any]]) -> dict[int, str] | None:
        if len(att_rows) != 3:
            return None
        parts_map: dict[int, str] = {}
        sitting_values: set[Any] = set()
        for entry in att_rows:
            part = entry.get("part")
            sid = entry.get("id")
            if part not in (1, 2, 3) or not sid:
                return None
            parts_map[int(part)] = str(sid)
            sitting_values.add(entry.get("sitting_id") or None)
        if len(parts_map) != 3 or len(sitting_values) != 1:
            return None
        return parts_map

    attempts_to_fetch = sorted({
        att
        for att, att_rows in attempt_rows.items()
        if _valid_attempt_rows(att_rows) is None or any("sitting_id" not in entry for entry in att_rows)
    })
    if attempts_to_fetch:
        try:
            siblings = (
                db.table("sessions")
                .select("id, part, sitting_id, full_test_attempt_id")
                .eq("user_id", user_id)
                .eq("mode", "test_full")
                .in_("full_test_attempt_id", attempts_to_fetch)
                .execute()
            ).data or []
        except Exception:
            return {}
        fetched_by_attempt: dict[str, list[dict[str, Any]]] = {att: [] for att in attempts_to_fetch}
        for sibling in siblings:
            att = sibling.get("full_test_attempt_id")
            if att and str(att) in fetched_by_attempt:
                fetched_by_attempt[str(att)].append(dict(sibling))
        for att, att_rows in fetched_by_attempt.items():
            attempt_rows[att] = att_rows

    candidate_parts: dict[str, dict[int, str]] = {}
    candidate_sids: list[str] = []
    for att, att_rows in attempt_rows.items():
        parts_map = _valid_attempt_rows(att_rows)
        if parts_map is None:
            continue
        candidate_parts[att] = parts_map
        candidate_sids.extend(parts_map[p] for p in (1, 2, 3))

    if not candidate_sids:
        return {}

    try:
        question_rows = (
            db.table("questions")
            .select("session_id")
            .in_("session_id", candidate_sids)
            .execute()
        ).data or []
    except Exception:
        return {}

    counts = Counter(
        str(q["session_id"]) for q in question_rows if q.get("session_id")
    )
    return {
        att: parts_map[1]
        for att, parts_map in candidate_parts.items()
        if tuple(counts.get(parts_map[p], 0) for p in (1, 2, 3)) == _FULL_TEST_EXPECTED_QUESTION_COUNTS
    }


def resolve_speaking_completed_target(
    row: Mapping[str, Any],
    complete_p1_by_attempt: Mapping[str, str],
) -> tuple[str, str]:
    """Return ``(canonical_session_id, canonical_href)`` for a completed row."""
    if row.get("mode") == "test_full" and row.get("full_test_attempt_id"):
        p1_id = complete_p1_by_attempt.get(str(row["full_test_attempt_id"]))
        if p1_id:
            return p1_id, f"/speaking/full-test/result?{urlencode({'session_id': p1_id})}"
    sid = str(row["id"])
    return sid, f"/result?{urlencode({'id': sid})}"
