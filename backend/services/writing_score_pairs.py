"""services/writing_score_pairs.py — SCOREPAIR-0102 immutable AI/teacher score pairs.

Records one append-only row in ``writing_score_pairs`` whenever an in-scope
class Writing essay is returned via:
  - ``services.instructor_workflow.deliver`` (covers ``/instructor/reviews/{id}/deliver``
    and ``/admin/instructor/reviews/{id}/deliver``)
  - ``routers.admin_writing._deliver_essay`` (covers ``mark-delivered`` and
    ``bulk-mark-delivered``)

Design invariants (SCOREPAIR-0102):
  - Feature-flagged behind ``runtime_flags.writing_score_pairs_record``
    (``default=False``, ``on_error=False``). When off or unreadable, returns
    ``skipped_flag_off`` without failing delivery.
  - Non-blocking (FR-004): ``record_delivery`` catches all errors, logs
    ``[score-pair] failed essay=<id>`` without PII/content, and lets the
    reconciliation script backfill later.
  - Scope-strict (FR-002 / Open questions 1 & 5): only essays linked to a cohort
    via ``writing_assignments.cohort_id`` (standard cohort fan-out) or, when
    NULL, ``writing_assignments -> class_assignment_items(artifact_kind='writing_assignment')
    -> class_assignments.cohort_id`` are recorded. Mock exams (``sitting_id``),
    ``ai_instant`` releases, individual gives (``cohort_id IS NULL``), and
    unlinked/self-practice essays return ``out_of_scope``.
  - Snapshot pairing uses ``writing_feedback_id`` along the live ancestor chain
    (FR-002, orphan-safe after ``_gc_orphan_versions``), preferring non-legacy
    snapshots for ``ai_first_snapshot_id`` and taking the newest snapshot of the
    most recent AI ancestor for ``ai_before_edit_snapshot_id``.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any
from uuid import UUID

from database import supabase_admin
from services import runtime_flags

logger = logging.getLogger(__name__)

FLAG_KEY = "writing_score_pairs_record"
INSTRUCTOR_CAN_EDIT_BANDS = False

DELIVERY_PATH_INSTRUCTOR_REVIEW = "instructor_review"
DELIVERY_PATH_ADMIN_MARK_DELIVERED = "admin_mark_delivered"
DELIVERY_PATH_RECONCILE = "reconcile"

_ALLOWED_ROLES = frozenset({"admin", "instructor", "unknown"})
_PROMPT_SUFFIX_RE = re.compile(r"(-instructor-pending|-instructor|-composed)+$")


def strip_prompt_suffix(prompt_version: str | None) -> str:
    """Mirror migration 480's prompt_version_base suffix stripping."""
    return _PROMPT_SUFFIX_RE.sub("", prompt_version or "")


def canonical_delivered_at(value: Any) -> str:
    """Normalize a delivery timestamp to canonical UTC ISO-8601 so live
    delivery and reconciliation derive identical ``delivery_key`` values."""
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    raw = str(value or "").strip()
    if not raw:
        return ""
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return raw
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def parse_utc_datetime(value: Any) -> datetime | None:
    """Parse an ISO timestamp or ``datetime`` into UTC ``datetime``."""
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def review_delivery_key(review_id: UUID | str, delivered_at: Any) -> str:
    """Canonical key for an ``instructor_workflow.deliver`` release."""
    return f"review:{review_id}:{canonical_delivered_at(delivered_at)}"


def admin_delivery_key(essay_id: UUID | str, delivered_at: Any) -> str:
    """Canonical key for an admin ``mark-delivered`` / ``bulk-mark-delivered`` release."""
    return f"essay:{essay_id}:{canonical_delivered_at(delivered_at)}"


def resolve_reviewer_role(reviewer_id: UUID | str | None, *, db: Any = None) -> str:
    """Look up ``users.role`` for the reviewer; falls back to ``unknown``."""
    if reviewer_id is None:
        return "unknown"
    conn = db or supabase_admin
    try:
        res = (
            conn.table("users")
            .select("role")
            .eq("id", str(reviewer_id))
            .limit(1)
            .execute()
        )
        rows = res.data or []
        role = str(rows[0].get("role") or "").strip().lower() if rows else ""
        return role if role in ("admin", "instructor") else "unknown"
    except Exception:  # noqa: BLE001 — role lookup never breaks delivery
        return "unknown"


def _normalize_role(role: str | None) -> str:
    value = str(role or "").strip().lower()
    return value if value in _ALLOWED_ROLES else "unknown"


def _valid_uuid_str(value: Any) -> str | None:
    raw = str(value or "").strip()
    if not raw:
        return None
    try:
        return str(UUID(raw))
    except ValueError:
        return None


def _resolve_class_context(
    essay_id: str, essay_row: dict[str, Any], *, db: Any,
) -> tuple[str, str | None, str | None]:
    """Return ``(context, cohort_id, skip_reason)`` for an essay."""
    if essay_row.get("sitting_id") is not None:
        return "", None, "mock"
    if essay_row.get("review_mode") == "ai_instant":
        return "", None, "ai_instant"

    wa_rows = (
        db.table("writing_assignments")
        .select("id, cohort_id")
        .eq("essay_id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    if not wa_rows or not wa_rows[0].get("id"):
        return "", None, "no_class_assignment"

    wa_row = wa_rows[0]
    direct_raw = str(wa_row.get("cohort_id") or "").strip()
    if direct_raw:
        valid_cohort = _valid_uuid_str(direct_raw)
        if not valid_cohort:
            return "", None, "missing_cohort_link"
        return "class_assignment", valid_cohort, None

    wa_id = str(wa_row["id"])
    item_rows = (
        db.table("class_assignment_items")
        .select("assignment_id")
        .eq("artifact_kind", "writing_assignment")
        .eq("artifact_id", wa_id)
        .limit(1)
        .execute()
    ).data or []
    if not item_rows or not item_rows[0].get("assignment_id"):
        return "", None, "missing_cohort_link"

    ca_rows = (
        db.table("class_assignments")
        .select("cohort_id")
        .eq("id", str(item_rows[0]["assignment_id"]))
        .limit(1)
        .execute()
    ).data or []
    cohort_id = _valid_uuid_str(ca_rows[0].get("cohort_id") if ca_rows else None)
    if not cohort_id:
        return "", None, "missing_cohort_link"
    return "class_assignment", cohort_id, None


def _feedback_ancestor_chain(
    essay_id: str, current_version: int | None, *, db: Any,
) -> list[dict[str, Any]]:
    """Return live feedback rows ordered newest-to-oldest along ``parent_version``."""
    if current_version is None:
        return []
    # version-management: ancestor chain must read ALL versions from the base
    # writing_feedback table, not just the current-only view (SCOREPAIR-0102 FR-002).
    rows = (
        db.table("writing_feedback")
        .select(
            "id, version, parent_version, source, overall_band_score, "
            "band_main_criterion, band_coherence_cohesion, band_lexical_resource, "
            "band_grammatical_range",
        )
        .eq("essay_id", essay_id)
        .execute()
    ).data or []
    if not rows:
        return []

    by_version = {r["version"]: r for r in rows if r.get("version") is not None}
    chain: list[dict[str, Any]] = []
    seen: set[int] = set()
    v: int | None = current_version
    while v is not None and v in by_version and v not in seen:
        row = by_version[v]
        chain.append(row)
        seen.add(v)
        v = row.get("parent_version")
    return chain


def is_ai_or_legacy_feedback(row: dict[str, Any]) -> bool:
    """Return True for AI-graded rows (``ai_*``) and pre-109 legacy rows (``NULL``)."""
    source = row.get("source")
    return source is None or str(source).startswith("ai_")


def _norm_band(value: Any) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value)).quantize(Decimal("0.1"))
    except (InvalidOperation, ValueError):
        return None


def bands_match(snapshot: dict[str, Any], feedback: dict[str, Any]) -> bool:
    """NULL-safe 5-band equality between a snapshot and a ``writing_feedback`` row."""
    return (
        _norm_band(snapshot.get("overall")) == _norm_band(feedback.get("overall_band_score"))
        and _norm_band(snapshot.get("band_main")) == _norm_band(feedback.get("band_main_criterion"))
        and _norm_band(snapshot.get("band_cc")) == _norm_band(feedback.get("band_coherence_cohesion"))
        and _norm_band(snapshot.get("band_lr")) == _norm_band(feedback.get("band_lexical_resource"))
        and _norm_band(snapshot.get("band_gra")) == _norm_band(feedback.get("band_grammatical_range"))
    )


def _match_snapshots(
    essay_id: str, chain: list[dict[str, Any]], *, db: Any,
) -> tuple[int | None, int | None, str | None]:
    """Identify the target ``ai_first`` and ``ai_before_edit`` feedback rows from
    ``chain`` BEFORE looking up snapshots, and verify both target snapshots exist
    and reflect current bands. Never falls back to an older ancestor when the
    target AI row's snapshot is missing or stale.

    Returns ``(ai_first_snapshot_id, ai_before_edit_snapshot_id, missing_reason)``.
    """
    ai_rows = [row for row in reversed(chain) if is_ai_or_legacy_feedback(row)]
    if not ai_rows:
        return None, None, "no_ai_feedback"

    non_legacy_ai = [row for row in ai_rows if row.get("source") is not None]
    target_first = non_legacy_ai[0] if non_legacy_ai else ai_rows[0]
    target_before_edit = ai_rows[-1]

    snaps = (
        db.table("writing_ai_score_snapshots")
        .select("id, writing_feedback_id, legacy, overall, band_main, band_cc, band_lr, band_gra")
        .eq("essay_id", essay_id)
        .execute()
    ).data or []
    if not snaps:
        return None, None, "no_ai_snapshot"

    snaps_sorted = sorted(snaps, key=lambda s: int(s["id"]))
    by_fb: dict[str, list[dict[str, Any]]] = {}
    for snap in snaps_sorted:
        fb_id = snap.get("writing_feedback_id")
        if fb_id is not None:
            by_fb.setdefault(str(fb_id), []).append(snap)

    first_snaps = by_fb.get(str(target_first.get("id")), [])
    if target_first.get("source") is not None:
        first_snaps = [s for s in first_snaps if not s.get("legacy")]
    if not first_snaps:
        return None, None, "no_ai_snapshot"

    before_snaps = by_fb.get(str(target_before_edit.get("id")), [])
    if not before_snaps:
        return None, None, "no_ai_snapshot"
    latest_before = before_snaps[-1]
    if not bands_match(latest_before, target_before_edit):
        return None, None, "stale_ai_snapshot"

    return int(first_snaps[0]["id"]), int(latest_before["id"]), None


def _load_essay_row(essay_id: str, *, db: Any) -> dict[str, Any] | None:
    rows = (
        db.table("writing_essays")
        .select("id, status, current_version, task_type, delivered_at, sitting_id, review_mode, delivery_method")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    return rows[0] if rows else None


def _insert_pair(
    *,
    essay_id: str,
    essay_row: dict[str, Any],
    chain: list[dict[str, Any]],
    ai_first_id: int | None,
    ai_before_edit_id: int | None,
    delivered_ts: str,
    delivery_key: str,
    reviewer_id: UUID | str | None,
    reviewer_role: str,
    delivery_path: str,
    context: str,
    cohort_id: str | None,
    reconstructed: bool,
    extra: dict[str, Any] | None,
    db: Any,
) -> dict[str, Any]:
    current = chain[0]
    payload: dict[str, Any] = {
        "essay_id":                   essay_id,
        "delivered_at":               delivered_ts,
        "delivery_key":               delivery_key,
        "ai_first_snapshot_id":       ai_first_id,
        "ai_before_edit_snapshot_id": ai_before_edit_id,
        "teacher_overall":            current.get("overall_band_score"),
        "teacher_main":               current.get("band_main_criterion"),
        "teacher_cc":                 current.get("band_coherence_cohesion"),
        "teacher_lr":                 current.get("band_lexical_resource"),
        "teacher_gra":                current.get("band_grammatical_range"),
        "current_version":            current["version"],
        "current_source":             current.get("source"),
        "reviewer_id":                str(reviewer_id) if reviewer_id is not None else None,
        "reviewer_role":              reviewer_role,
        "reviewer_can_edit_bands":    (reviewer_role == "admin") or INSTRUCTOR_CAN_EDIT_BANDS,
        "delivery_path":              delivery_path,
        "context":                    context,
        "cohort_id":                  cohort_id,
        "task_type":                  essay_row["task_type"],
        "reconstructed":              bool(reconstructed),
    }
    if extra:
        for field in (
            "change_reason",
            "comments_kept",
            "comments_removed",
            "comments_added",
            "review_active_seconds",
        ):
            if field in extra:
                payload[field] = extra[field]

    res = (
        db.table("writing_score_pairs")
        .upsert(payload, on_conflict="delivery_key", ignore_duplicates=True)
        .execute()
    )
    rows = res.data or []
    if not rows:
        return {"status": "duplicate", "pair_id": None}
    return {"status": "recorded", "pair_id": rows[0].get("id")}


def record_delivery(
    essay_id: UUID | str,
    *,
    reviewer_id: UUID | str | None,
    reviewer_role: str | None,
    delivery_path: str,
    delivery_key: str | None = None,
    delivered_at: str | datetime | None = None,
    extra: dict[str, Any] | None = None,
    db: Any = None,
) -> dict[str, Any]:
    """Record one immutable score-pair row on essay delivery.

    Returns ``{"status": ..., "pair_id": int | None}`` and never raises.
    """
    try:
        if not runtime_flags.is_enabled(FLAG_KEY, default=False, on_error=False):
            return {"status": "skipped_flag_off", "pair_id": None}

        conn = db or supabase_admin
        eid = str(essay_id)
        essay_row = _load_essay_row(eid, db=conn)
        if not essay_row:
            return {"status": "out_of_scope", "pair_id": None}

        context, cohort_id, skip_reason = _resolve_class_context(eid, essay_row, db=conn)
        if skip_reason is not None:
            return {"status": "out_of_scope", "pair_id": None}

        delivered_ts = canonical_delivered_at(delivered_at or essay_row.get("delivered_at"))
        if not delivered_ts:
            raise ValueError("missing delivered_at")

        resolved_key = delivery_key
        if not resolved_key:
            if delivery_path == DELIVERY_PATH_ADMIN_MARK_DELIVERED:
                resolved_key = admin_delivery_key(eid, delivered_ts)
            else:
                raise ValueError("missing delivery_key")

        chain = _feedback_ancestor_chain(eid, essay_row.get("current_version"), db=conn)
        if not chain:
            return {"status": "no_feedback", "pair_id": None}

        ai_first_id, ai_before_edit_id, missing_reason = _match_snapshots(eid, chain, db=conn)
        if missing_reason is not None:
            # FR-009: never write a pair with missing/stale snapshot pointers;
            # defer to reconciliation once missing snapshots are backfilled.
            logger.info("[score-pair] deferred (%s) essay=%s", missing_reason, essay_id)
            return {"status": "no_feedback", "pair_id": None}
        role = (
            resolve_reviewer_role(reviewer_id, db=conn)
            if reviewer_role is None
            else _normalize_role(reviewer_role)
        )
        return _insert_pair(
            essay_id=eid,
            essay_row=essay_row,
            chain=chain,
            ai_first_id=ai_first_id,
            ai_before_edit_id=ai_before_edit_id,
            delivered_ts=delivered_ts,
            delivery_key=resolved_key,
            reviewer_id=reviewer_id,
            reviewer_role=role,
            delivery_path=delivery_path,
            context=context,
            cohort_id=cohort_id,
            reconstructed=False,
            extra=extra,
            db=conn,
        )
    except Exception as exc:  # noqa: BLE001 — FR-004: never fail or alter delivery
        logger.warning("[score-pair] failed essay=%s: %s", essay_id, exc)
        return {"status": "failed", "pair_id": None}


def reconstruct_for_essay(
    essay_id: UUID | str,
    *,
    dry_run: bool = False,
    reconstructed: bool = True,
    essay_row: dict[str, Any] | None = None,
    known_delivery_keys: set[str] | None = None,
    delivered_reviews: list[dict[str, Any]] | None = None,
    db: Any = None,
) -> dict[str, Any]:
    """Reconstruct / backfill a score pair for a delivered class essay (FR-005, FR-008).

    Returns ``{"status", "reason", "pair_id"}`` where ``status`` is one of
    ``recorded | would_record | duplicate | out_of_scope | no_feedback | skipped | failed``.
    """
    conn = db or supabase_admin
    eid = str(essay_id)
    try:
        essay = essay_row or _load_essay_row(eid, db=conn)
        if not essay or essay.get("status") != "delivered":
            return {"status": "skipped", "reason": "not_delivered", "pair_id": None}

        context, cohort_id, skip_reason = _resolve_class_context(eid, essay, db=conn)
        if skip_reason is not None:
            return {"status": "out_of_scope", "reason": skip_reason, "pair_id": None}

        if delivered_reviews is None:
            reviews = (
                conn.table("instructor_reviews")
                .select("id, essay_id, claimed_by, delivered_at, status")
                .eq("essay_id", eid)
                .eq("status", "delivered")
                .execute()
            ).data or []
        else:
            reviews = delivered_reviews
        active_reviews = [r for r in reviews if r.get("delivered_at")]

        # Resolve delivery_key from the actual active delivery source without
        # timestamp thresholds: revoke clears instructor_reviews.status='delivered',
        # whereas redelivering an already-delivered essay preserves
        # instructor_reviews.delivered_at (and keeps essay.delivered_at too when
        # writing_feedback_current.created_at is not newer — D-1177).
        use_review = (
            max(active_reviews, key=lambda r: canonical_delivered_at(r["delivered_at"]))
            if active_reviews
            else None
        )

        if use_review is not None:
            delivered_ts = canonical_delivered_at(use_review["delivered_at"])
            key = review_delivery_key(use_review["id"], delivered_ts)
            reviewer_id = use_review.get("claimed_by")
        elif essay.get("delivered_at"):
            delivered_ts = canonical_delivered_at(essay["delivered_at"])
            key = admin_delivery_key(eid, delivered_ts)
            reviewer_id = None
        else:
            return {"status": "skipped", "reason": "missing_delivery_timestamp", "pair_id": None}

        if known_delivery_keys is not None and key in known_delivery_keys:
            return {"status": "duplicate", "reason": "already_recorded", "pair_id": None}

        existing = (
            conn.table("writing_score_pairs")
            .select("id")
            .eq("delivery_key", key)
            .limit(1)
            .execute()
        ).data or []
        if existing:
            return {"status": "duplicate", "reason": "already_recorded", "pair_id": existing[0].get("id")}

        chain = _feedback_ancestor_chain(eid, essay.get("current_version"), db=conn)
        if not chain:
            return {"status": "no_feedback", "reason": "no_feedback", "pair_id": None}

        ai_first_id, ai_before_edit_id, missing_reason = _match_snapshots(eid, chain, db=conn)
        if missing_reason is not None:
            return {"status": "skipped", "reason": missing_reason, "pair_id": None}

        if use_review is not None:
            reviewer_role = resolve_reviewer_role(reviewer_id, db=conn)
        else:
            reviewer_role = "admin" if essay.get("delivery_method") else "unknown"

        if dry_run:
            return {"status": "would_record", "reason": None, "pair_id": None}

        out = _insert_pair(
            essay_id=eid,
            essay_row=essay,
            chain=chain,
            ai_first_id=ai_first_id,
            ai_before_edit_id=ai_before_edit_id,
            delivered_ts=delivered_ts,
            delivery_key=key,
            reviewer_id=reviewer_id,
            reviewer_role=reviewer_role,
            delivery_path=DELIVERY_PATH_RECONCILE,
            context=context,
            cohort_id=cohort_id,
            reconstructed=reconstructed,
            extra=None,
            db=conn,
        )
        return {"status": out["status"], "reason": None, "pair_id": out["pair_id"]}
    except Exception as exc:  # noqa: BLE001
        logger.warning("[score-pair] reconstruct failed essay=%s: %s", essay_id, exc)
        return {"status": "failed", "reason": "error", "pair_id": None}
