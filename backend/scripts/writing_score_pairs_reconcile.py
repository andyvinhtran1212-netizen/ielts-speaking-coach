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
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from database import supabase_admin  # noqa: E402
from services.writing_score_pairs import (  # noqa: E402
    reconstruct_for_essay,
    strip_prompt_suffix,
)

_PAGE_SIZE = 1000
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


def _norm_band(value: Any) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value)).quantize(Decimal("0.1"))
    except (InvalidOperation, ValueError):
        return None


def _bands_match(snapshot: dict[str, Any], feedback: dict[str, Any]) -> bool:
    return (
        _norm_band(snapshot.get("overall")) == _norm_band(feedback.get("overall_band_score"))
        and _norm_band(snapshot.get("band_main")) == _norm_band(feedback.get("band_main_criterion"))
        and _norm_band(snapshot.get("band_cc")) == _norm_band(feedback.get("band_coherence_cohesion"))
        and _norm_band(snapshot.get("band_lr")) == _norm_band(feedback.get("band_lexical_resource"))
        and _norm_band(snapshot.get("band_gra")) == _norm_band(feedback.get("band_grammatical_range"))
    )


def _is_ai_or_legacy_feedback(row: dict[str, Any]) -> bool:
    source = row.get("source")
    return source is None or str(source).startswith("ai_")


def _fetch_all(build_query) -> list[dict[str, Any]]:
    """Fetch all rows, paginating via ``.range()`` when supported."""
    rows: list[dict[str, Any]] = []
    start = 0
    while True:
        q = build_query()
        if hasattr(q, "range"):
            try:
                page = q.range(start, start + _PAGE_SIZE - 1).execute().data or []
            except (AttributeError, TypeError):
                return (build_query().execute().data) or []
            rows.extend(page)
            if len(page) < _PAGE_SIZE:
                break
            start += _PAGE_SIZE
        else:
            return (q.execute().data) or []
    return rows


def _parse_iso_utc(value: Any) -> datetime | None:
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


def _reconcile_snapshots(
    db: Any,
    *,
    execute: bool,
    since_dt: datetime | None,
    essays_by_id: dict[str, dict[str, Any]],
) -> tuple[int, int, int, int, int]:
    """Return ``(live_ai_count, missing_before, backfilled, failed, missing_after)``."""
    fb_rows = _fetch_all(
        lambda: db.table("writing_feedback").select(
            "id, essay_id, version, source, overall_band_score, "
            "band_main_criterion, band_coherence_cohesion, band_lexical_resource, "
            "band_grammatical_range, prompt_version, model_used, created_at",
        )
    )
    live_ai = [r for r in fb_rows if _is_ai_or_legacy_feedback(r)]
    if since_dt is not None:
        live_ai = [
            r for r in live_ai
            if (dt := _parse_iso_utc(r.get("created_at"))) is None or dt >= since_dt
        ]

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
        if latest is None or not _bands_match(latest, fb):
            missing_rows.append(fb)

    backfilled = 0
    failed = 0
    if execute:
        for fb in missing_rows:
            essay = essays_by_id.get(str(fb["essay_id"]))
            if not essay or fb.get("overall_band_score") is None:
                failed += 1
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
    db: Any = None,
) -> ReconcileSummary:
    """Run snapshot backfill + delivered-essay score-pair reconciliation."""
    conn = db or supabase_admin
    since_dt = parse_since(since)
    summary = ReconcileSummary(
        execute=execute,
        since=since_dt.isoformat() if since_dt else None,
    )

    essay_rows = _fetch_all(
        lambda: conn.table("writing_essays").select(
            "id, status, current_version, task_type, delivered_at, sitting_id, "
            "review_mode, delivery_method",
        )
    )
    essays_by_id = {str(e["id"]): e for e in essay_rows if e.get("id") is not None}

    (
        summary.live_ai_feedback_rows,
        summary.missing_snapshots_before,
        summary.snapshots_backfilled,
        summary.snapshot_backfill_failed,
        summary.missing_snapshots_after,
    ) = _reconcile_snapshots(
        conn, execute=execute, since_dt=since_dt, essays_by_id=essays_by_id,
    )

    delivered_essays = [e for e in essay_rows if e.get("status") == "delivered"]
    if since_dt is not None:
        delivered_essays = [
            e for e in delivered_essays
            if (dt := _parse_iso_utc(e.get("delivered_at"))) is not None and dt >= since_dt
        ]
    summary.delivered_essays_scanned = len(delivered_essays)

    skip_counts: Counter[str] = Counter()
    for essay in delivered_essays:
        out = reconstruct_for_essay(
            essay["id"],
            dry_run=not execute,
            reconstructed=True,
            essay_row=essay,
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

    pair_rows = _fetch_all(
        lambda: conn.table("writing_score_pairs").select(
            "delivered_at, reviewer_role, reconstructed",
        )
    )
    by_month: Counter[str] = Counter()
    by_role: Counter[str] = Counter()
    reconstructed_count = 0
    for row in pair_rows:
        dt = _parse_iso_utc(row.get("delivered_at"))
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
        f"already_present={summary.pairs_already_present}",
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
    args = parser.parse_args(argv)

    summary = reconcile(execute=args.execute, since=args.since)
    if args.report or not args.execute:
        print(format_report(summary))
    return 1 if summary.snapshot_backfill_failed > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
