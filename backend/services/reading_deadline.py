"""Shared Reading submit-deadline helper (RESUME-READING-DEADLINE-1, #433 / D-487).

Pure service module (never imports FastAPI routers) shared by:
  - ``routers.reading_student`` (submit guard + payload ``submit_deadline_passed``)
  - ``routers.admin_reading`` (via ``reading_student._submit_deadline_passed``)
  - ``services.student_today.build_resume``
  - ``services.student_skill_hub._resume_for``
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List

# Time-limit grace: how much over the limit we tolerate at submit time
# (clock skew, network latency between countdown-zero and the POST). The
# client's countdown is the primary UX guard; this is just a backstop.
SUBMIT_GRACE_SECONDS = 5 * 60


def submit_deadline_passed(
    attempt: dict,
    test: dict,
    *,
    now: datetime | None = None,
) -> bool:
    """True when ``submit`` would refuse the attempt as expired.

    Uses the exact ``elapsed > time_limit + SUBMIT_GRACE_SECONDS`` comparison,
    skipped for mock-sitting attempts (the sitting's own timer governs). A
    missing or unparseable ``started_at`` or time limit is reported as not
    passed; ``submit`` itself still fails closed on those.
    """
    if attempt.get("sitting_id"):
        return False
    try:
        started = datetime.fromisoformat(str(attempt["started_at"]).replace("Z", "+00:00"))
        limit_seconds = int(test["time_limit_minutes"]) * 60
    except (KeyError, TypeError, ValueError):
        return False
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    elapsed = int(((now or datetime.now(timezone.utc)) - started).total_seconds())
    return elapsed > limit_seconds + SUBMIT_GRACE_SECONDS


def drop_expired_reading(sb, rows: List[Dict[str, Any]], now: datetime) -> List[Dict[str, Any]]:
    """Filter out in-progress Reading attempts whose submit deadline has passed.

    Reads ``time_limit_minutes`` via a separate ``reading_tests`` select so
    ``student_today._reading_codes`` keeps its ``Dict[str, str]`` return type.
    Uses the caller-supplied ``now`` so all resume checks share one instant.
    """
    if not rows:
        return []
    test_ids = sorted({str(r["test_id"]) for r in rows if r.get("test_id")})
    tests_by_id: Dict[str, Dict[str, Any]] = {}
    if test_ids:
        test_rows = (
            sb.table("reading_tests")
            .select("id, time_limit_minutes")
            .in_("id", test_ids)
            .execute()
            .data
            or []
        )
        tests_by_id = {str(t["id"]): t for t in test_rows if t.get("id")}
    return [
        r
        for r in rows
        if not submit_deadline_passed(
            r,
            tests_by_id.get(str(r.get("test_id") or "")) or {},
            now=now,
        )
    ]


def keep_published_attempts(
    rows: List[Dict[str, Any]],
    tests_by_id: Dict[str, Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Keep only attempts whose test row exists and has ``status == 'published'``.

    Reading, Listening and dictation resume routes all require a published test
    (even for class assignments), so draft, archived or missing tests must not
    appear as "Làm tiếp" cards (Mục 710 · D-839).
    """
    return [
        r
        for r in rows
        if (tests_by_id.get(str(r.get("test_id") or "")) or {}).get("status") == "published"
    ]
