"""Shared helper for resolving canonical Speaking Full Test result links.

A ``test_full`` session may link to ``/speaking/full-test/result?session_id=<p1_id>``
only when backend confirms all 3 parts (1, 2, 3) exist under the same
``full_test_attempt_id`` for that learner. Legacy sessions without
``full_test_attempt_id`` and partial/backfilled chains fall back to
``/result?id=<session_id>`` so callers never hit 400/409 on ``/full-test-summary``.
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Any, Mapping, Sequence
from urllib.parse import urlencode

logger = logging.getLogger(__name__)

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
        except Exception as exc:
            logger.warning("[speaking_links] full test parts lookup failed: %s", exc)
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
    except Exception as exc:
        logger.warning("[speaking_links] full test questions lookup failed: %s", exc)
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


_SUMMARY_PAGE_SIZE = 1000
_SUMMARY_ATTEMPT_CHUNK = 100


def is_full_test_with_attempt(row: Mapping[str, Any]) -> bool:
    """True when ``row`` belongs to a 3-part ``test_full`` attempt."""
    return row.get("mode") == "test_full" and bool(row.get("full_test_attempt_id"))


def attempt_complete_band(
    att_rows: Sequence[Mapping[str, Any]],
    sealed: set[str],
) -> float | None:
    """Return ``canonical_average`` only when all 3 parts are completed, banded, and unsealed."""
    from services.speaking_band_math import canonical_average

    if len(att_rows) != 3:
        return None
    parts: set[int] = set()
    for entry in att_rows:
        if entry.get("status") != "completed" or entry.get("overall_band") is None:
            return None
        sid = entry.get("sitting_id")
        if sid and str(sid) in sealed:
            return None
        part = entry.get("part")
        if part not in (1, 2, 3):
            return None
        parts.add(int(part))
    if parts != {1, 2, 3}:
        return None
    avg = canonical_average(att_rows, "overall_band")
    return float(avg) if avg is not None else None


# Backward-compatible private aliases.
_is_full_test_with_attempt = is_full_test_with_attempt
_attempt_complete_band = attempt_complete_band


def learner_speaking_summary(db: Any, user_id: str) -> dict[str, Any]:
    """Canonical Speaking count + latest band for a learner (D-518 / #456).

    - ``attempts_count``: distinct completed attempts across all pages
      (sessions sharing ``full_test_attempt_id`` with ``mode='test_full'``
      count once; legacy sessions without an attempt id count individually).
    - ``latest_band``: newest eligible completed unsealed result. For a
      ``test_full`` attempt with ``full_test_attempt_id``, ALL sibling rows
      for ``user_id`` are read across every status (C2); only when all 3
      parts (1, 2, 3) are ``completed`` with a band and unsealed is
      ``canonical_average`` returned. Otherwise that attempt is skipped and
      older rows are considered. Legacy single-part rows carrying distinct
      ``full_test_attempt_id`` values (mig 200/204) therefore count
      individually and contribute no band (C1).
    """
    from services.mock_exam_service import sealed_sitting_ids

    completed_rows: list[dict[str, Any]] = []
    start = 0
    while True:
        page = (
            db.table("sessions")
            .select("id, started_at, mode, part, status, overall_band, sitting_id, full_test_attempt_id")
            .eq("user_id", user_id)
            .eq("status", "completed")
            .order("started_at", desc=True)
            .order("id")
            .range(start, start + _SUMMARY_PAGE_SIZE - 1)
            .execute()
        ).data or []
        completed_rows.extend(dict(r) for r in page if isinstance(r, Mapping))
        if len(page) < _SUMMARY_PAGE_SIZE:
            break
        start += _SUMMARY_PAGE_SIZE

    attempt_keys: set[tuple[str, str]] = set()
    for row in completed_rows:
        if _is_full_test_with_attempt(row):
            attempt_keys.add(("full_test", str(row["full_test_attempt_id"])))
        elif row.get("id"):
            attempt_keys.add(("session", str(row["id"])))
    attempts_count = len(attempt_keys)

    if not completed_rows:
        return {"attempts_count": 0, "latest_band": None}

    completed_rows.sort(
        key=lambda r: (str(r.get("started_at") or ""), str(r.get("id") or "")),
        reverse=True,
    )

    sitting_ids = sorted({str(r["sitting_id"]) for r in completed_rows if r.get("sitting_id")})
    sealed: set[str] = sealed_sitting_ids(sitting_ids, db=db) if sitting_ids else set()

    candidate_attempts = sorted({
        str(r["full_test_attempt_id"])
        for r in completed_rows
        if r.get("overall_band") is not None
        and _is_full_test_with_attempt(r)
        and not (r.get("sitting_id") and str(r["sitting_id"]) in sealed)
    })

    siblings_by_attempt: dict[str, list[dict[str, Any]]] = {}
    if candidate_attempts:
        extra_sittings: set[str] = set()
        for offset in range(0, len(candidate_attempts), _SUMMARY_ATTEMPT_CHUNK):
            chunk = candidate_attempts[offset:offset + _SUMMARY_ATTEMPT_CHUNK]
            # C2: read ALL statuses for user_id so failed/in-progress parts block averaging.
            sibs = (
                db.table("sessions")
                .select("id, part, status, mode, overall_band, sitting_id, full_test_attempt_id")
                .eq("user_id", user_id)
                .in_("full_test_attempt_id", chunk)
                .execute()
            ).data or []
            for sib in sibs:
                if not isinstance(sib, Mapping):
                    continue
                att = sib.get("full_test_attempt_id")
                if att:
                    siblings_by_attempt.setdefault(str(att), []).append(dict(sib))
                sid = sib.get("sitting_id")
                if sid and str(sid) not in sitting_ids:
                    extra_sittings.add(str(sid))
        if extra_sittings:
            sealed = sealed | sealed_sitting_ids(sorted(extra_sittings), db=db)

    latest_band: float | None = None
    seen_attempts: set[str] = set()
    for row in completed_rows:
        if row.get("overall_band") is None:
            continue
        sid = row.get("sitting_id")
        if sid and str(sid) in sealed:
            continue
        if _is_full_test_with_attempt(row):
            att = str(row["full_test_attempt_id"])
            if att in seen_attempts:
                continue
            seen_attempts.add(att)
            band = _attempt_complete_band(siblings_by_attempt.get(att, ()), sealed)
            if band is not None:
                latest_band = band
                break
            continue
        latest_band = float(row["overall_band"])
        break

    return {"attempts_count": attempts_count, "latest_band": latest_band}
