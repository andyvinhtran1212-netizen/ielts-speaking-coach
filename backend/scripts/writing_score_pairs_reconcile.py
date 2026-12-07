"""SCOREPAIR-0102 FR-005 / FR-008 — Reconcile AI score snapshots & score pairs.

Dry-run by default; writes only when ``--execute`` is passed:

    python -m scripts.writing_score_pairs_reconcile --report
    python -m scripts.writing_score_pairs_reconcile --since 2026-11-20 --report
    python -m scripts.writing_score_pairs_reconcile --execute --report

Steps:
  1. Scan live ``writing_feedback`` rows with ``source LIKE 'ai_%'`` or ``NULL``
     (legacy pre-109). Detect any row whose latest ``writing_ai_score_snapshots``
     entry is missing or disagrees on any of the 5 bands (NULL-safe). Orphan
     snapshots left after ``_gc_orphan_versions`` are kept untouched and excluded
     from the missing count. When ``--execute``, insert backfill snapshots with
     ``captured_late=true``.
  2. Scan ``delivered`` essays (optionally filtered by ``--since``) and run
     ``writing_score_pairs.reconstruct_for_essay`` (dry-run or execute), reusing
     the exact ``delivery_key`` convention from live delivery.
  3. Print aggregate counts by month, ``reviewer_role``, and skip reason with
     zero learner names, emails, or essay text.
"""

from __future__ import annotations

import argparse
import re
import sys
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from database import supabase_admin  # noqa: E402
from services import runtime_flags  # noqa: E402
from services.writing_score_pairs import (  # noqa: E402
    FLAG_KEY,
    admin_delivery_key,
    bands_match,
    canonical_delivered_at,
    is_ai_or_legacy_feedback,
    parse_utc_datetime,
    reconstruct_for_essay,
    review_delivery_key,
    strip_prompt_suffix,
)

_PAGE_SIZE = 1000
_IN_CHUNK_SIZE = 200
_DAYS_RE = re.compile(r"^(\d+)d$", re.IGNORECASE)


@dataclass
class ReconcileSummary:
    execute: bool
    since: str | None
    live_ai_feedback_rows: int = 0
    missing_snapshots_before: int = 0
    missing_snapshots_after: int = 0
    snapshots_backfilled: int = 0
    snapshot_backfill_failed: int = 0
    delivered_essays_scanned: int = 0
    pairs_recorded: int = 0
    pairs_would_record: int = 0
    pairs_already_present: int = 0
    pairs_skipped_flag_off: bool = False
    skipped_by_reason: dict[str, int] = field(default_factory=dict)
    pairs_total: int = 0
    pairs_reconstructed_total: int = 0
    pairs_by_month: dict[str, int] = field(default_factory=dict)
    pairs_by_role: dict[str, int] = field(default_factory=dict)


def parse_since(value: str | None, *, now: datetime | None = None) -> datetime | None:
    """Parse ``--since`` (``7d`` relative days or ISO date/datetime) into UTC."""
    if not value:
        return None
    raw = value.strip()
    if not raw:
        return None
    m = _DAYS_RE.match(raw)
    if m:
        ref = now or datetime.now(timezone.utc)
        return (ref - timedelta(days=int(m.group(1)))).astimezone(timezone.utc)
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _fetch_all(build_query) -> list[dict[str, Any]]:
    """Fetch all rows stably ordered by ``id``, paginating via ``.range()``."""
    rows: list[dict[str, Any]] = []
    start = 0
    while True:
        q = build_query()
        if hasattr(q, "order"):
            q = q.order("id")
        if hasattr(q, "range"):
            try:
                page = q.range(start, start + _PAGE_SIZE - 1).execute().data or []
            except (AttributeError, TypeError):
                return (q.execute().data) or []
            rows.extend(page)
            if len(page) < _PAGE_SIZE:
                break
            start += _PAGE_SIZE
        else:
            return (q.execute().data) or []
    return rows


def _fetch_by_in(
    conn: Any,
    table: str,
    cols: str,
    col: str,
    values: list[str],
    *,
    active_only: bool = False,
    eq_filters: tuple[tuple[str, Any], ...] = (),
) -> list[dict[str, Any]]:
    """Chunked ``.in_()`` fetch so ``--since`` stays bounded without full-table scans."""
    if not values:
        return []
    out: list[dict[str, Any]] = []
    for i in range(0, len(values), _IN_CHUNK_SIZE):
        chunk = values[i:i + _IN_CHUNK_SIZE]
        def _q(c: list[str] = chunk):
            q = conn.table(table).select(cols).in_(col, c)
            for fcol, fval in eq_filters:
                q = q.eq(fcol, fval)
            if active_only:
                q = q.is_("deleted_at", "null")
            return q
        out.extend(_fetch_all(_q))
    return out


def _expected_delivery_key(
    essay: dict[str, Any],
    *,
    delivered_reviews: list[dict[str, Any]],
) -> str | None:
    """Resolve the canonical ``delivery_key`` from the essay's active delivery source."""
    eid = str(essay.get("id") or "")
    if not eid:
        return None
    active_reviews = [r for r in delivered_reviews if r.get("delivered_at")]
    if active_reviews:
        latest_rev = max(active_reviews, key=lambda r: canonical_delivered_at(r["delivered_at"]))
        return review_delivery_key(latest_rev["id"], latest_rev["delivered_at"])
    delivered_ts = canonical_delivered_at(essay.get("delivered_at"))
    if delivered_ts:
        return admin_delivery_key(eid, delivered_ts)
    return None


def _reconcile_snapshots(
    db: Any,
    *,
    execute: bool,
    since_dt: datetime | None,
    target_essay_ids: list[str],
    essays_by_id: dict[str, dict[str, Any]],
) -> tuple[int, int, int, int, int]:
    """Return ``(live_ai_count, missing_before, backfilled, failed, missing_after)``."""
    since_iso = since_dt.isoformat() if since_dt is not None else None
    fb_cols = (
        "id, essay_id, version, source, overall_band_score, "
        "band_main_criterion, band_coherence_cohesion, band_lexical_resource, "
        "band_grammatical_range, prompt_version, model_used, created_at"
    )
    fb_rows = _fetch_all(
        lambda: (
            db.table("writing_feedback").select(fb_cols).gte("created_at", since_iso)
            if since_iso is not None
            else db.table("writing_feedback").select(fb_cols)
        )
    )
    if since_iso is not None and target_essay_ids:
        # Also load AI feedback for unpaired essays delivered within --since even
        # when their AI grading happened before the --since cutoff.
        target_fb_rows = _fetch_by_in(
            db, "writing_feedback", fb_cols, "essay_id", target_essay_ids,
        )
        seen_fb_ids = {str(r["id"]) for r in fb_rows if r.get("id") is not None}
        for row in target_fb_rows:
            rid = str(row["id"]) if row.get("id") is not None else None
            if rid is None or rid not in seen_fb_ids:
                fb_rows.append(row)
                if rid is not None:
                    seen_fb_ids.add(rid)

    target_set = set(target_essay_ids)
    live_ai = [r for r in fb_rows if is_ai_or_legacy_feedback(r)]
    if since_dt is not None:
        live_ai = [
            r for r in live_ai
            if str(r.get("essay_id")) in target_set
            or (dt := parse_utc_datetime(r.get("created_at"))) is None
            or dt >= since_dt
        ]

    fb_essay_ids = sorted({str(r["essay_id"]) for r in live_ai if r.get("essay_id")})
    missing_essay_ids = [eid for eid in fb_essay_ids if eid not in essays_by_id]
    if missing_essay_ids:
        extra_essays = _fetch_by_in(
            db, "writing_essays", "id, task_type, deleted_at", "id",
            missing_essay_ids, active_only=True,
        )
        for row in extra_essays:
            if row.get("id") is not None:
                essays_by_id[str(row["id"])] = row

    # Exclude soft-deleted essays and legacy NULL-overall rows that cannot satisfy
    # writing_ai_score_snapshots.overall NOT NULL (so cron never exits 1 perpetually).
    live_ai = [
        r for r in live_ai
        if str(r.get("essay_id")) in essays_by_id and r.get("overall_band_score") is not None
    ]

    if since_dt is not None:
        snap_rows = _fetch_by_in(
            db,
            "writing_ai_score_snapshots",
            "id, writing_feedback_id, overall, band_main, band_cc, band_lr, band_gra",
            "essay_id",
            fb_essay_ids,
        )
    else:
        snap_rows = _fetch_all(
            lambda: db.table("writing_ai_score_snapshots").select(
                "id, writing_feedback_id, overall, band_main, band_cc, band_lr, band_gra",
            )
        )
    latest_by_fb: dict[str, dict[str, Any]] = {}
    for snap in snap_rows:
        fb_id = snap.get("writing_feedback_id")
        if fb_id is None:
            continue
        key = str(fb_id)
        prev = latest_by_fb.get(key)
        if prev is None or int(snap.get("id") or 0) > int(prev.get("id") or 0):
            latest_by_fb[key] = snap

    missing_rows: list[dict[str, Any]] = []
    for fb in live_ai:
        latest = latest_by_fb.get(str(fb["id"]))
        if latest is None or not bands_match(latest, fb):
            missing_rows.append(fb)

    backfilled = 0
    failed = 0
    if execute:
        for fb in missing_rows:
            essay = essays_by_id.get(str(fb["essay_id"]))
            if not essay or fb.get("overall_band_score") is None:
                continue
            row = {
                "essay_id":            str(fb["essay_id"]),
                "writing_feedback_id": str(fb["id"]),
                "feedback_version":    fb["version"],
                "source":              fb.get("source") or "legacy",
                "overall":             fb["overall_band_score"],
                "band_main":           fb.get("band_main_criterion"),
                "band_cc":             fb.get("band_coherence_cohesion"),
                "band_lr":             fb.get("band_lexical_resource"),
                "band_gra":            fb.get("band_grammatical_range"),
                "prompt_version_base": strip_prompt_suffix(fb.get("prompt_version")),
                "model_used":          fb.get("model_used"),
                "task_type":           essay["task_type"],
                "legacy":              fb.get("source") is None,
                "captured_late":       True,
            }
            try:
                db.table("writing_ai_score_snapshots").insert(row).execute()
                backfilled += 1
            except Exception:  # noqa: BLE001
                failed += 1

    missing_after = len(missing_rows) - backfilled if execute else len(missing_rows)
    return len(live_ai), len(missing_rows), backfilled, failed, missing_after


def reconcile(
    *,
    execute: bool = False,
    since: str | None = None,
    force: bool = False,
    db: Any = None,
) -> ReconcileSummary:
    """Run snapshot backfill + delivered-essay score-pair reconciliation."""
    conn = db or supabase_admin
    since_dt = parse_since(since)
    summary = ReconcileSummary(
        execute=execute,
        since=since_dt.isoformat() if since_dt else None,
    )

    since_iso = since_dt.isoformat() if since_dt is not None else None
    if since_iso is not None:
        delivered_essays = _fetch_all(
            lambda: conn.table("writing_essays").select(
                "id, status, current_version, task_type, delivered_at, sitting_id, "
                "review_mode, delivery_method, deleted_at",
            ).eq("status", "delivered").is_("deleted_at", "null").gte("delivered_at", since_iso)
        )
        essays_by_id = {str(e["id"]): e for e in delivered_essays if e.get("id") is not None}
    else:
        essay_rows = _fetch_all(
            lambda: conn.table("writing_essays").select(
                "id, status, current_version, task_type, delivered_at, sitting_id, "
                "review_mode, delivery_method, deleted_at",
            ).is_("deleted_at", "null")
        )
        essays_by_id = {str(e["id"]): e for e in essay_rows if e.get("id") is not None}
        delivered_essays = [e for e in essay_rows if e.get("status") == "delivered"]

    if since_dt is not None:
        delivered_essays = [
            e for e in delivered_essays
            if (dt := parse_utc_datetime(e.get("delivered_at"))) is not None and dt >= since_dt
        ]
    summary.delivered_essays_scanned = len(delivered_essays)

    pair_rows = _fetch_all(
        lambda: conn.table("writing_score_pairs").select(
            "id, essay_id, delivery_key, delivered_at, reviewer_role, reconstructed",
        )
    )
    existing_keys = {str(r["delivery_key"]) for r in pair_rows if r.get("delivery_key")}

    delivered_ids = [str(e["id"]) for e in delivered_essays if e.get("id") is not None]
    active_review_rows = _fetch_by_in(
        conn,
        "instructor_reviews",
        "id, essay_id, claimed_by, delivered_at, status",
        "essay_id",
        delivered_ids,
        eq_filters=(("status", "delivered"),),
    )
    reviews_by_essay: dict[str, list[dict[str, Any]]] = {}
    for rev in active_review_rows:
        if rev.get("essay_id") is not None:
            reviews_by_essay.setdefault(str(rev["essay_id"]), []).append(rev)

    unpaired_essays: list[dict[str, Any]] = []
    for essay in delivered_essays:
        eid = str(essay["id"])
        expected_key = _expected_delivery_key(
            essay, delivered_reviews=reviews_by_essay.get(eid, []),
        )
        if expected_key is not None and expected_key in existing_keys:
            summary.pairs_already_present += 1
        else:
            unpaired_essays.append(essay)

    (
        summary.live_ai_feedback_rows,
        summary.missing_snapshots_before,
        summary.snapshots_backfilled,
        summary.snapshot_backfill_failed,
        summary.missing_snapshots_after,
    ) = _reconcile_snapshots(
        conn,
        execute=execute,
        since_dt=since_dt,
        target_essay_ids=[str(e["id"]) for e in unpaired_essays],
        essays_by_id=essays_by_id,
    )

    allow_pair_writes = (not execute) or force or runtime_flags.is_enabled(
        FLAG_KEY, default=False, on_error=False,
    )
    if execute and not allow_pair_writes:
        summary.pairs_skipped_flag_off = True
        if unpaired_essays:
            summary.skipped_by_reason = {"skipped_flag_off": len(unpaired_essays)}
    else:
        skip_counts: Counter[str] = Counter()
        for essay in unpaired_essays:
            eid = str(essay["id"])
            out = reconstruct_for_essay(
                eid,
                dry_run=not execute,
                reconstructed=True,
                essay_row=essay,
                known_delivery_keys=existing_keys,
                delivered_reviews=reviews_by_essay.get(eid, []),
                db=conn,
            )
            st = out["status"]
            if st == "recorded":
                summary.pairs_recorded += 1
            elif st == "would_record":
                summary.pairs_would_record += 1
            elif st == "duplicate":
                summary.pairs_already_present += 1
            else:
                skip_counts[out.get("reason") or st] += 1
        summary.skipped_by_reason = dict(sorted(skip_counts.items()))

    if summary.pairs_recorded > 0:
        pair_rows = _fetch_all(
            lambda: conn.table("writing_score_pairs").select(
                "id, essay_id, delivery_key, delivered_at, reviewer_role, reconstructed",
            )
        )
    by_month: Counter[str] = Counter()
    by_role: Counter[str] = Counter()
    reconstructed_count = 0
    for row in pair_rows:
        dt = parse_utc_datetime(row.get("delivered_at"))
        month_key = dt.strftime("%Y-%m") if dt else "unknown"
        by_month[month_key] += 1
        by_role[str(row.get("reviewer_role") or "unknown")] += 1
        if row.get("reconstructed"):
            reconstructed_count += 1

    summary.pairs_total = len(pair_rows)
    summary.pairs_reconstructed_total = reconstructed_count
    summary.pairs_by_month = dict(sorted(by_month.items()))
    summary.pairs_by_role = dict(sorted(by_role.items()))
    return summary


def format_report(summary: ReconcileSummary) -> str:
    """Format an aggregate PII-free report (FR-008)."""
    mode = "EXECUTE" if summary.execute else "DRY-RUN"
    lines = [
        f"Writing Score Pairs Reconcile [{mode}] since={summary.since or 'ALL'}",
        f"AI snapshots: live_feedback={summary.live_ai_feedback_rows} "
        f"missing_before={summary.missing_snapshots_before} "
        f"backfilled={summary.snapshots_backfilled} "
        f"failed={summary.snapshot_backfill_failed} "
        f"missing_after={summary.missing_snapshots_after}",
        f"Delivered essays scanned={summary.delivered_essays_scanned} "
        f"recorded={summary.pairs_recorded} "
        f"would_record={summary.pairs_would_record} "
        f"already_present={summary.pairs_already_present}"
        + (" [pair_writes=SKIPPED_FLAG_OFF]" if summary.pairs_skipped_flag_off else ""),
        f"Pairs total={summary.pairs_total} (reconstructed={summary.pairs_reconstructed_total})",
        "Pairs by month: "
        + (", ".join(f"{k}={v}" for k, v in summary.pairs_by_month.items()) or "none"),
        "Pairs by reviewer_role: "
        + (", ".join(f"{k}={v}" for k, v in summary.pairs_by_role.items()) or "none"),
        "Skipped by reason: "
        + (", ".join(f"{k}={v}" for k, v in summary.skipped_by_reason.items()) or "none"),
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Reconcile writing_ai_score_snapshots and writing_score_pairs (dry-run by default).",
    )
    parser.add_argument(
        "--execute",
        action="store_true",
        help="Write missing snapshots (captured_late=true) and missing score pairs.",
    )
    parser.add_argument(
        "--since",
        default=None,
        help="Filter rows from ISO timestamp/date or relative days (e.g. 7d, 2026-11-20).",
    )
    parser.add_argument(
        "--report",
        action="store_true",
        help="Print aggregate counts by month, reviewer_role, and skip reason.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Record score pairs on --execute even when runtime_flags.writing_score_pairs_record is OFF.",
    )
    args = parser.parse_args(argv)

    summary = reconcile(execute=args.execute, since=args.since, force=args.force)
    if args.report or not args.execute:
        print(format_report(summary))
    return 1 if summary.snapshot_backfill_failed > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
