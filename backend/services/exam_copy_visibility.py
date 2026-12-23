"""Shared mock-exam draft copy classifier and PostgREST filter (mục 726 · D-862).

Single source of truth for hiding or isolating cloned exam-specific papers in
admin content lists and exam pickers without dropping rows whose ``metadata``
is ``NULL`` or omits ``mock_draft_copy``.
"""

from __future__ import annotations

import re
from typing import Any

# Two manually cloned cohort mock copies on prod (2026-10-11, mục 726 / D-862).
# Deliberately do NOT match "MOCK0016-*" — those are revised canonical papers,
# not draft exam copies.
MANUAL_EXAM_COPY_TEST_IDS: tuple[str, ...] = (
    "C5-MOCK1-20261011-READING",
    "C5-MOCK1-20261011-LISTENING",
)

# Canonical generated copy pattern: MOCK-<uuid>-(READING|LISTENING).
EXAM_COPY_PG_REGEX = (
    r"^MOCK-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
    r"-(READING|LISTENING)$"
)
EXAM_COPY_TEST_ID_RE = re.compile(EXAM_COPY_PG_REGEX, re.IGNORECASE)


def _has_non_empty_mock_draft_copy(metadata: Any) -> bool:
    if not isinstance(metadata, dict):
        return False
    value = metadata.get("mock_draft_copy")
    return value is not None and value is not False and value not in ("", {}, [])


def is_exam_copy_row(row: dict | None) -> bool:
    """Return True if a reading_tests / listening_tests row is a mock exam copy."""
    if not isinstance(row, dict):
        return False
    if _has_non_empty_mock_draft_copy(row.get("metadata")):
        return True
    test_id = str(row.get("test_id") or "")
    if test_id in MANUAL_EXAM_COPY_TEST_IDS:
        return True
    return bool(EXAM_COPY_TEST_ID_RE.match(test_id))


def apply_exam_copy_filter(
    query: Any,
    *,
    include_exam_copies: bool = True,
    exam_copies_only: bool = False,
) -> Any:
    """Apply NULL-safe PostgREST filtering for mock exam draft copies.

    - ``include_exam_copies=True, exam_copies_only=False`` (default): leaves
      ``query`` untouched so callers omitting the new params behave identically.
    - ``include_exam_copies=False``: excludes rows with non-empty
      ``metadata.mock_draft_copy``, manual copy IDs, or ``MOCK-<uuid>-*`` IDs,
      while explicitly keeping rows where ``metadata`` or ``test_id`` is NULL.
    - ``exam_copies_only=True``: returns only rows matching any of the copy rules.
    """
    if exam_copies_only and not include_exam_copies:
        raise ValueError("exam_copies_only cannot be combined with include_exam_copies=false")
    if exam_copies_only:
        manual_csv = ",".join(MANUAL_EXAM_COPY_TEST_IDS)
        return query.or_(
            f"and(metadata->mock_draft_copy.not.is.null,metadata->>mock_draft_copy.neq.\"\","
            f"metadata->>mock_draft_copy.neq.\"{{}}\"),"
            f"test_id.in.({manual_csv}),"
            f"test_id.imatch.\"{EXAM_COPY_PG_REGEX}\""
        )
    if not include_exam_copies:
        manual_csv = ",".join(MANUAL_EXAM_COPY_TEST_IDS)
        query = query.or_(
            "metadata.is.null,metadata->mock_draft_copy.is.null,"
            "metadata->>mock_draft_copy.eq.\"\",metadata->>mock_draft_copy.eq.\"{}\""
        )
        query = query.or_(f"test_id.is.null,test_id.not.in.({manual_csv})")
        query = query.or_(f"test_id.is.null,test_id.not.imatch.\"{EXAM_COPY_PG_REGEX}\"")
    return query
