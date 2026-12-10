"""G12-F00r — Read-only weekly grading report for the G12-F00 teacher-grading trial.

Summarizes weekly essay throughput, median hours from ``submitted_at`` to
``delivered_at``, longest-waiting essay (both open queue and delivered turnaround),
on-time SLA / deadline rates, and teacher grading minutes without exposing any
learner PII (no names, emails, student IDs, or essay text) and without writing
to the database or invoking AI models.

Usage (staging or approved operator run):
    python -m scripts.report_g12_f00_grading --cohort-name "G12-F00" --since 28d
    python -m scripts.report_g12_f00_grading --cohort-id <UUID> --since all --json
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts import _script_env  # noqa: E402

# Overridden in tests or lazily populated by _default_conn() so `--help` never
# fails in worktrees without `.env` / SUPABASE_URL.
supabase_admin: Any = None

_PAGE_SIZE = 1000
_IN_CHUNK_SIZE = 200
_DAYS_RE = re.compile(r"^(\d+)d$", re.IGNORECASE)
_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
_MISSING_RELATION_MARKERS = (
    "42p01",
    "42703",
    "pgrst205",
    "pgrst204",
    "does not exist",
    "could not find the table",
)


@dataclass
class WeekStats:
    week: str
    submitted_count: int = 0
    delivered_count: int = 0
    pending_count: int = 0
    turnaround_sample_count: int = 0
    median_turnaround_hours: float | None = None
    max_turnaround_hours: float | None = None
    longest_turnaround_essay_id: str | None = None
    longest_open_wait_hours: float | None = None
    longest_open_wait_essay_id: str | None = None
    sla_on_time_count: int = 0
    sla_on_time_rate: float | None = None
    due_by_cutoff_count: int = 0
    commitment_sla_rate: float | None = None
    overdue_unreturned_count: int = 0
    not_yet_due_count: int = 0
    deadline_on_time_count: int = 0
    deadline_total: int = 0
    timed_essays: int = 0
    total_grading_minutes: float | None = None
    median_grading_minutes: float | None = None
    mean_grading_minutes: float | None = None


_REPORT_NOTES = (
    "Date-only --until uses exclusive Asia/Ho_Chi_Minh next-day 00:00 (UTC-converted); "
    "ALL pending/open-wait stats include pre-window open essays; "
    "48h SLA is the default tool threshold (not an approved G12-F00 commitment); "
    "returned-only SLA denominator is turnaround_sample_count while commitment SLA denominator is due_by_cutoff."
)


@dataclass
class GradingReportSummary:
    cohort_filter: str
    cohorts_matched: int
    since: str | None
    until: str | None
    sla_hours: float
    generated_at: str
    total: WeekStats
    weeks: list[WeekStats] = field(default_factory=list)
    notes: str = _REPORT_NOTES


def _default_conn() -> Any:
    global supabase_admin
    if supabase_admin is None:
        _script_env.load_env()
        from database import supabase_admin as default_db

        supabase_admin = default_db
    return supabase_admin


def _parse_iso_utc(raw: str) -> datetime:
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=_VN_TZ)
    return dt.astimezone(timezone.utc)


def parse_since(value: str | None, *, now: datetime | None = None) -> datetime | None:
    """Parse ``--since`` (``7d``, ``28d``, ``all``, or VN date/ISO datetime) into UTC."""
    if not value:
        return None
    raw = value.strip()
    if not raw or raw.lower() == "all":
        return None
    m = _DAYS_RE.match(raw)
    if m:
        ref = now or datetime.now(timezone.utc)
        return (ref - timedelta(days=int(m.group(1)))).astimezone(timezone.utc)
    if _DATE_ONLY_RE.match(raw):
        d = date.fromisoformat(raw)
        return datetime(d.year, d.month, d.day, tzinfo=_VN_TZ).astimezone(timezone.utc)
    return _parse_iso_utc(raw)


def parse_until(
    value: str | None,
    *,
    now: datetime | None = None,
) -> tuple[datetime | None, bool]:
    """Parse ``--until`` into ``(utc_bound, exclusive)``.

    Date-only ``YYYY-MM-DD`` covers the entire Vietnam day (exclusive ``< next_day 00:00+07:00``).
    """
    if not value:
        return None, False
    raw = value.strip()
    if not raw or raw.lower() == "all":
        return None, False
    m = _DAYS_RE.match(raw)
    if m:
        ref = now or datetime.now(timezone.utc)
        return (ref - timedelta(days=int(m.group(1)))).astimezone(timezone.utc), False
    if _DATE_ONLY_RE.match(raw):
        d = date.fromisoformat(raw) + timedelta(days=1)
        return datetime(d.year, d.month, d.day, tzinfo=_VN_TZ).astimezone(timezone.utc), True
    return _parse_iso_utc(raw), False


def _iso_week_vn(dt: datetime) -> str:
    local = dt.astimezone(_VN_TZ)
    iso_year, iso_week, _ = local.isocalendar()
    return f"{iso_year}-W{iso_week:02d}"


def _fetch_all(build_query, *, order_col: str = "id") -> list[dict[str, Any]]:
    """Read-only paginated fetch stably ordered by ``order_col``."""
    rows: list[dict[str, Any]] = []
    start = 0
    while True:
        q = build_query()
        if hasattr(q, "order"):
            q = q.order(order_col)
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
    order_col: str = "id",
) -> list[dict[str, Any]]:
    """Read-only chunked + paginated ``IN`` lookup without PostgREST URL or page limits."""
    if not values:
        return []
    unique_vals = sorted({str(v) for v in values if v})
    out: list[dict[str, Any]] = []
    for i in range(0, len(unique_vals), _IN_CHUNK_SIZE):
        chunk = unique_vals[i:i + _IN_CHUNK_SIZE]
        out.extend(
            _fetch_all(
                lambda c=chunk: conn.table(table).select(cols).in_(col, c),
                order_col=order_col,
            )
        )
    return out


def _resolve_cohort_ids(
    conn: Any,
    *,
    cohort_ids: list[str] | None,
    cohort_name: str | None,
) -> tuple[list[str] | None, int, str]:
    """Resolve cohort filter to concrete cohort UUIDs (None means all cohorts)."""
    explicit = [c.strip() for c in (cohort_ids or []) if c and c.strip()]
    needle = (cohort_name or "").strip().lower()
    if not explicit and not needle:
        return None, 0, "ALL_COHORTS"
    if explicit and not needle:
        return sorted(set(explicit)), len(set(explicit)), ",".join(sorted(set(explicit)))

    cohorts = _fetch_all(lambda: conn.table("cohorts").select("id, name"))
    matched: list[str] = []
    explicit_set = set(explicit)
    for row in cohorts:
        cid = str(row.get("id") or "")
        if not cid:
            continue
        if explicit_set and cid not in explicit_set:
            continue
        name = str(row.get("name") or "").lower()
        if not needle or needle in name:
            matched.append(cid)
    unique = sorted(set(matched))
    label = f"name~{cohort_name.strip()}" if cohort_name else ",".join(unique)
    return unique, len(unique), label


def _pair_review_seconds(conn: Any, essay_ids: list[str]) -> dict[str, int]:
    """Best-effort lookup of ``writing_score_pairs.review_active_seconds``."""
    if not essay_ids:
        return {}
    try:
        rows = _fetch_by_in(
            conn,
            "writing_score_pairs",
            "essay_id, review_active_seconds, delivered_at",
            "essay_id",
            essay_ids,
        )
    except Exception as exc:  # noqa: BLE001 — score-pairs table optional on older schemas
        msg = str(exc).lower()
        if any(marker in msg for marker in _MISSING_RELATION_MARKERS):
            return {}
        raise
    by_essay: dict[str, tuple[str, int]] = {}
    for row in rows:
        eid = str(row.get("essay_id") or "")
        sec = row.get("review_active_seconds")
        if not eid or not isinstance(sec, int) or isinstance(sec, bool) or sec < 0:
            continue
        ts = str(row.get("delivered_at") or "")
        prev = by_essay.get(eid)
        if prev is None or ts >= prev[0]:
            by_essay[eid] = (ts, min(86400, sec))
    return {eid: pair[1] for eid, pair in by_essay.items()}


def _aggregate_bucket(
    week: str,
    records: list[dict[str, Any]],
    *,
    cutoff_dt: datetime,
    sla_hours: float,
    extra_waiting: list[dict[str, Any]] | None = None,
) -> WeekStats:
    submitted = [r for r in records if r.get("submitted_dt") is not None]
    delivered = [r for r in records if r.get("delivered_dt") is not None]
    waiting = [
        r for r in [*submitted, *(extra_waiting or [])]
        if r.get("submitted_dt") is not None
        and r.get("delivered_dt") is None
        and r.get("essay_status") != "failed"
    ]

    turnarounds: list[tuple[float, str]] = []
    sla_on_time = 0
    for r in delivered:
        sub_dt = r.get("submitted_dt")
        deliv_dt = r["delivered_dt"]
        if sub_dt is None:
            continue
        hrs = max(0.0, (deliv_dt - sub_dt).total_seconds() / 3600.0)
        turnarounds.append((hrs, str(r["essay_id"])))
        if hrs <= sla_hours:
            sla_on_time += 1

    # ``writing_assignments.deadline`` is the student's submission deadline.
    deadline_total = 0
    deadline_on_time = 0
    for r in submitted:
        dl_dt = r.get("deadline_dt")
        if dl_dt is None:
            continue
        deadline_total += 1
        if r["submitted_dt"] <= dl_dt:
            deadline_on_time += 1

    open_waits: list[tuple[float, str]] = []
    overdue_unreturned = 0
    not_yet_due = 0
    for r in waiting:
        hrs = max(0.0, (cutoff_dt - r["submitted_dt"]).total_seconds() / 3600.0)
        ref_id = str(r.get("essay_id") or r["assignment_id"])
        open_waits.append((hrs, ref_id))
        if hrs > sla_hours:
            overdue_unreturned += 1
        else:
            not_yet_due += 1

    timing_secs = [
        r["review_seconds"]
        for r in delivered
        if isinstance(r.get("review_seconds"), int)
    ]

    turnaround_sample_count = len(turnarounds)
    due_by_cutoff_count = turnaround_sample_count + overdue_unreturned
    median_hrs = (
        round(statistics.median(h for h, _ in turnarounds), 2)
        if turnarounds
        else None
    )
    max_turnaround = max(turnarounds, key=lambda item: (item[0], item[1])) if turnarounds else None
    max_open = max(open_waits, key=lambda item: (item[0], item[1])) if open_waits else None
    sla_rate = (
        round((sla_on_time / turnaround_sample_count) * 100.0, 1)
        if turnaround_sample_count
        else None
    )
    commitment_sla_rate = (
        round((sla_on_time / due_by_cutoff_count) * 100.0, 1)
        if due_by_cutoff_count
        else None
    )

    total_min = round(sum(timing_secs) / 60.0, 2) if timing_secs else None
    med_min = round(statistics.median(timing_secs) / 60.0, 2) if timing_secs else None
    mean_min = round(statistics.mean(timing_secs) / 60.0, 2) if timing_secs else None

    return WeekStats(
        week=week,
        submitted_count=len(submitted),
        delivered_count=len(delivered),
        pending_count=len(waiting),
        turnaround_sample_count=turnaround_sample_count,
        median_turnaround_hours=median_hrs,
        max_turnaround_hours=round(max_turnaround[0], 2) if max_turnaround else None,
        longest_turnaround_essay_id=max_turnaround[1] if max_turnaround else None,
        longest_open_wait_hours=round(max_open[0], 2) if max_open else None,
        longest_open_wait_essay_id=max_open[1] if max_open else None,
        sla_on_time_count=sla_on_time,
        sla_on_time_rate=sla_rate,
        due_by_cutoff_count=due_by_cutoff_count,
        commitment_sla_rate=commitment_sla_rate,
        overdue_unreturned_count=overdue_unreturned,
        not_yet_due_count=not_yet_due,
        deadline_on_time_count=deadline_on_time,
        deadline_total=deadline_total,
        timed_essays=len(timing_secs),
        total_grading_minutes=total_min,
        median_grading_minutes=med_min,
        mean_grading_minutes=mean_min,
    )


def _after_until(dt: datetime, until_dt: datetime | None, exclusive: bool) -> bool:
    if until_dt is None:
        return False
    return dt >= until_dt if exclusive else dt > until_dt


def build_report(
    *,
    conn: Any = None,
    cohort_ids: list[str] | None = None,
    cohort_name: str | None = None,
    since: str | None = "28d",
    until: str | None = None,
    sla_hours: float = 48.0,
    now: datetime | None = None,
) -> GradingReportSummary:
    """Compute a read-only, zero-PII weekly grading report."""
    db = conn if conn is not None else _default_conn()
    from services.essay_service import _compute_review_timing
    from services.writing_score_pairs import parse_utc_datetime
    now_dt = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    since_dt = parse_since(since, now=now_dt)
    until_dt, until_exclusive = parse_until(until, now=now_dt)

    resolved_cohorts, cohorts_matched, cohort_label = _resolve_cohort_ids(
        db,
        cohort_ids=cohort_ids,
        cohort_name=cohort_name,
    )
    if resolved_cohorts is not None and len(resolved_cohorts) == 0:
        empty_total = WeekStats(week="ALL")
        return GradingReportSummary(
            cohort_filter=cohort_label,
            cohorts_matched=0,
            since=since_dt.isoformat() if since_dt else None,
            until=until_dt.isoformat() if until_dt else None,
            sla_hours=sla_hours,
            generated_at=now_dt.isoformat(),
            total=empty_total,
            weeks=[],
        )

    assign_cols = (
        "id, cohort_id, essay_id, status, deadline, created_at, submitted_at, delivered_at"
    )
    if resolved_cohorts is not None:
        assignments = _fetch_by_in(
            db, "writing_assignments", assign_cols, "cohort_id", resolved_cohorts,
        )
    else:
        # Fetch full cohort assignment rows (no created_at pre-filter) so assignments
        # created >30d before `--since` but delivered inside `--since` match `--cohort-id`.
        assignments = [
            row
            for row in _fetch_all(lambda: db.table("writing_assignments").select(assign_cols))
            if row.get("cohort_id")
        ]

    essay_ids = sorted({str(a["essay_id"]) for a in assignments if a.get("essay_id")})
    essay_rows = _fetch_by_in(
        db,
        "writing_essays",
        "id, status, sitting_id, current_version, admin_review_started_at, "
        "admin_reviewed_at, created_at, delivered_at, deleted_at",
        "id",
        essay_ids,
    )
    essays_by_id = {
        str(e["id"]): e for e in essay_rows if e.get("id") and e.get("deleted_at") is None
    }

    feedback_rows = _fetch_by_in(
        db,
        "writing_feedback",
        "essay_id, version, provenance, source",
        "essay_id",
        list(essays_by_id),
    )
    feedback_by_essay_ver: dict[tuple[str, int], dict[str, Any]] = {}
    for fb in feedback_rows:
        eid = str(fb.get("essay_id") or "")
        ver = fb.get("version")
        if eid and isinstance(ver, int):
            feedback_by_essay_ver[(eid, ver)] = fb

    pair_seconds = _pair_review_seconds(db, list(essays_by_id))

    cutoff_dt = min(now_dt, until_dt) if until_dt is not None else now_dt

    normalized: list[dict[str, Any]] = []
    pre_window_open: list[dict[str, Any]] = []
    for a in assignments:
        eid = str(a.get("essay_id") or "")
        essay = essays_by_id.get(eid)
        if eid and essay is None:
            # Essay was soft-deleted; skip rather than skewing trial metrics.
            continue
        if essay and essay.get("sitting_id") is not None:
            # Exclude 4-skill mock sitting essays if mixed into a class assignment row.
            continue

        sub_dt = parse_utc_datetime(a.get("submitted_at")) or (
            parse_utc_datetime(essay.get("created_at")) if essay else None
        )
        raw_deliv_dt = (
            parse_utc_datetime(essay.get("delivered_at")) if essay else None
        ) or parse_utc_datetime(a.get("delivered_at"))

        if sub_dt is None:
            if raw_deliv_dt is None or _after_until(raw_deliv_dt, until_dt, until_exclusive):
                # Still pending/in_progress draft (or delivered only after `--until`).
                continue
        elif _after_until(sub_dt, until_dt, until_exclusive):
            continue

        # Split submission vs return events at `--until`: essays submitted <= `--until`
        # and returned > `--until` remain open/waiting in the `--until` snapshot.
        deliv_dt = (
            None
            if (raw_deliv_dt is not None and _after_until(raw_deliv_dt, until_dt, until_exclusive))
            else raw_deliv_dt
        )
        anchor_dt = deliv_dt or sub_dt

        rev_sec: int | None = None
        if deliv_dt is not None and essay is not None:
            cur_ver = essay.get("current_version")
            fb = feedback_by_essay_ver.get((eid, cur_ver)) if isinstance(cur_ver, int) else None
            rev_sec, _ = _compute_review_timing(essay, fb)
            if rev_sec is None:
                rev_sec = pair_seconds.get(eid)

        record = {
            "assignment_id": str(a.get("id") or ""),
            "essay_id": eid,
            "essay_status": str((essay or {}).get("status") or a.get("status") or ""),
            "submitted_dt": sub_dt,
            "delivered_dt": deliv_dt,
            "deadline_dt": parse_utc_datetime(a.get("deadline")),
            "review_seconds": rev_sec,
            "week": _iso_week_vn(anchor_dt),
        }
        if since_dt is not None and anchor_dt < since_dt:
            # Preserve pre-window undelivered open essays in total open-backlog stats
            # so `--since 28d` never hides an essay waiting >28 days.
            if deliv_dt is None and record["essay_status"] != "failed":
                pre_window_open.append(record)
            continue
        normalized.append(record)

    by_week: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for rec in normalized:
        by_week[rec["week"]].append(rec)

    week_stats = [
        _aggregate_bucket(wk, by_week[wk], cutoff_dt=cutoff_dt, sla_hours=sla_hours)
        for wk in sorted(by_week)
    ]
    total_stats = _aggregate_bucket(
        "ALL",
        normalized,
        cutoff_dt=cutoff_dt,
        sla_hours=sla_hours,
        extra_waiting=pre_window_open,
    )

    return GradingReportSummary(
        cohort_filter=cohort_label,
        cohorts_matched=cohorts_matched,
        since=since_dt.isoformat() if since_dt else None,
        until=until_dt.isoformat() if until_dt else None,
        sla_hours=sla_hours,
        generated_at=now_dt.isoformat(),
        total=total_stats,
        weeks=week_stats,
    )


def _fmt_num(val: float | None, suffix: str = "") -> str:
    return f"{val}{suffix}" if val is not None else "n/a"


def _fmt_longest(hrs: float | None, essay_id: str | None) -> str:
    if hrs is None:
        return "none"
    short_id = (essay_id or "")[:8] or "unknown"
    return f"{hrs}h ({short_id})"


def format_report(summary: GradingReportSummary) -> str:
    """Format a PII-free weekly summary table for operator/teacher review."""
    lines = [
        f"G12-F00 Weekly Grading Report (filter={summary.cohort_filter}, "
        f"cohorts={summary.cohorts_matched}, since={summary.since or 'ALL'}, "
        f"until={summary.until or 'NOW'}, threshold<={summary.sla_hours:g}h default [not approved commitment])",
        f"Note: {summary.notes}",
        "Week     | Deliv/Subm/Wait | Median(h) (samp) | Longest Deliv      | "
        "Longest Open       | Ret SLA         | Due SLA (ovd/nyd)             | Grading Min (med/total)",
        "-" * 144,
    ]
    for w in [*summary.weeks, summary.total]:
        if w.week == "ALL" and summary.weeks:
            lines.append("-" * 144)
        counts = f"{w.delivered_count}/{w.submitted_count}/{w.pending_count}"
        median_cell = f"{_fmt_num(w.median_turnaround_hours, 'h')} ({w.turnaround_sample_count}/{w.delivered_count})"
        ret_sla = (
            f"{w.sla_on_time_count}/{w.turnaround_sample_count} ({w.sla_on_time_rate}%)"
            if w.sla_on_time_rate is not None
            else "n/a"
        )
        due_sla = (
            f"{w.sla_on_time_count}/{w.due_by_cutoff_count} ({w.commitment_sla_rate}%)"
            if w.commitment_sla_rate is not None
            else "n/a"
        )
        due_cell = f"{due_sla} [ovd={w.overdue_unreturned_count},nyd={w.not_yet_due_count}]"
        grad = (
            f"{_fmt_num(w.median_grading_minutes)}/{_fmt_num(w.total_grading_minutes)} "
            f"(n={w.timed_essays})"
        )
        lines.append(
            f"{w.week:<8} | {counts:<15} | {median_cell:<16} | "
            f"{_fmt_longest(w.max_turnaround_hours, w.longest_turnaround_essay_id):<18} | "
            f"{_fmt_longest(w.longest_open_wait_hours, w.longest_open_wait_essay_id):<18} | "
            f"{ret_sla:<15} | {due_cell:<29} | {grad}"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only weekly G12-F00 Writing grading summary (zero PII, zero DB writes).",
    )
    parser.add_argument(
        "--cohort-id",
        action="append",
        dest="cohort_ids",
        default=None,
        help="Cohort UUID to include (repeatable).",
    )
    parser.add_argument(
        "--cohort-name",
        default=None,
        help="Case-insensitive substring match against cohorts.name (e.g. G12-F00).",
    )
    parser.add_argument(
        "--since",
        default="28d",
        help=(
            "Window start (e.g. 7d, 28d, 2026-12-01, or 'all'). "
            "ALL.pending_count and longest_open_wait_* also include pre-window open essays. Default: 28d."
        ),
    )
    parser.add_argument(
        "--until",
        default=None,
        help=(
            "Optional window end (ISO datetime inclusive, or YYYY-MM-DD treated as "
            "exclusive Asia/Ho_Chi_Minh next-day 00:00)."
        ),
    )
    parser.add_argument(
        "--sla-hours",
        type=float,
        default=48.0,
        help=(
            "Default tool threshold in hours for turnaround/due-by-cutoff checks "
            "(default: 48; not an approved G12-F00 commitment)."
        ),
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print JSON output instead of the weekly text table.",
    )
    args = parser.parse_args(argv)

    summary = build_report(
        cohort_ids=args.cohort_ids,
        cohort_name=args.cohort_name,
        since=args.since,
        until=args.until,
        sla_hours=args.sla_hours,
    )
    if args.json:
        print(json.dumps(asdict(summary), indent=2, ensure_ascii=False))
    else:
        print(format_report(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
