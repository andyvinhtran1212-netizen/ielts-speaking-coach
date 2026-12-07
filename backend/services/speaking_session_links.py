"""Shared helper for resolving canonical Speaking Full Test result links.

A ``test_full`` session may link to ``/speaking/full-test/result?session_id=<p1_id>``
only when backend confirms all 3 parts (1, 2, 3) exist under the same
``full_test_attempt_id`` for that learner. Legacy sessions without
``full_test_attempt_id`` and partial/backfilled chains fall back to
``/result?id=<session_id>`` so callers never hit 400/409 on ``/full-test-summary``.
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence
from urllib.parse import urlencode


def resolve_complete_full_test_p1_map(
    db: Any,
    user_id: str,
    rows: Sequence[Mapping[str, Any]],
) -> dict[str, str]:
    """Return ``{full_test_attempt_id: p1_session_id}`` for complete 3-part chains."""
    attempt_parts: dict[str, dict[int, str]] = {}
    for row in rows:
        if row.get("mode") == "test_full" and row.get("full_test_attempt_id"):
            att = str(row["full_test_attempt_id"])
            parts_map = attempt_parts.setdefault(att, {})
            part = row.get("part")
            if part in (1, 2, 3) and row.get("id"):
                parts_map.setdefault(int(part), str(row["id"]))

    incomplete_attempts = sorted({
        att
        for att, parts_map in attempt_parts.items()
        if not all(p in parts_map for p in (1, 2, 3))
    })
    if incomplete_attempts:
        siblings = (
            db.table("sessions")
            .select("id, part, full_test_attempt_id")
            .eq("user_id", user_id)
            .eq("mode", "test_full")
            .in_("full_test_attempt_id", incomplete_attempts)
            .execute()
        ).data or []
        for sibling in siblings:
            att = sibling.get("full_test_attempt_id")
            part = sibling.get("part")
            if att and part in (1, 2, 3) and sibling.get("id"):
                attempt_parts.setdefault(str(att), {}).setdefault(int(part), str(sibling["id"]))

    return {
        att: parts_map[1]
        for att, parts_map in attempt_parts.items()
        if all(p in parts_map for p in (1, 2, 3))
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
