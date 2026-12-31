#!/usr/bin/env python3
"""Mục 1054 · D-1370 (WRITE-FAILS-MAP-1) — fault-injection map for write routes (đợt a).

Contract from 1054.md:
- Tool, tests, and TSV tables only; NEVER modifies product code.
- Discovers write routes dynamically from ``app.openapi()`` (POST/PUT/PATCH/DELETE).
- Scope đợt (a): learner save/submit flows, vocabulary/flashcards, and orders/commerce.
- Injects faults at the DB call layer using THREE modes:
  1. ``db_error_57014``: neutral SQLSTATE ``57014`` raised before writing (never 23505/23503/P0001/40001).
  2. ``read_timeout_after_write``: DB write commits, then ``httpx.ReadTimeout`` is raised (reply lost).
  3. ``update_zero_rows``: conditional UPDATE matches 0 rows (nothing written).
- Waits for FastAPI ``BackgroundTasks`` to complete before scoring.
- Excludes read-only RPCs (only RPCs in ``pg_proc.provolatile = 'v'`` set count as writes when provided).
- Privacy guard: learner-exploitable findings (extra time/attempts/score) are redacted
  from public TSV/stdout to ``có ca riêng`` and stored ONLY in ``--private-dir``
  (default ``/Volumes/Kingston SSD/Code/_xuong-tmp/1054``).
- Includes 4 mandatory self-tests (``--self-test``):
  1. swallowed DB error returning 200 -> caught
  2. two-step write failing at step 2 without rollback -> caught
  3. conditional UPDATE matching 0 rows returning 200 -> caught
  4. background-task write failure after 200/202 -> caught
"""

from __future__ import annotations

import argparse
import asyncio
import copy
import csv
import datetime as dt
import json
import os
import re
import sys
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping, Sequence

import httpx

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

DEFAULT_PRIVATE_DIR = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1054")
HTTP_WRITE_METHODS = frozenset({"post", "put", "patch", "delete"})

FAULT_DB_ERROR_57014 = "db_error_57014"
FAULT_TIMEOUT_AFTER_WRITE = "read_timeout_after_write"
FAULT_UPDATE_ZERO_ROWS = "update_zero_rows"
ALL_FAULT_MODES = (
    FAULT_DB_ERROR_57014,
    FAULT_TIMEOUT_AFTER_WRITE,
    FAULT_UPDATE_ZERO_ROWS,
)

# Canonical labels from 1054.md.
LABEL_CLEAN_ERR = "Báo lỗi đúng và không để lại gì"
LABEL_PARTIAL_RETRY_OK = "Báo lỗi nhưng để lại nửa chừng, bấm lại thì xong"
LABEL_PARTIAL_RETRY_BAD = "Để lại nửa chừng, bấm lại không xong"
LABEL_FALSE_OK = "Báo xong mà chưa lưu"
LABEL_ERR_AFTER_SAVE = "Báo lỗi mà đã lưu"
LABEL_DOUBLE_ON_RETRY = "Bấm lại thành hai"
LABEL_INTENTIONAL_SKIP = "Cố ý bỏ qua"
LABEL_UNMEASURED = "Chưa đo"
LABEL_UNCOMPARED = "Chưa đối chiếu"
LABEL_OK_AND_SAVED = "Báo xong và đã lưu đủ"
LABEL_PRIVATE = "có ca riêng"

TSV_COLUMNS: tuple[str, ...] = (
    "route",
    "lenh_ghi_thu",
    "bang",
    "kieu_hong",
    "ma_tra_ve",
    "noi_phan_chua_luu",
    "cac_bang_thay_doi",
    "bam_lai_xong",
    "nhan",
    "tep_dong",
)

IGNORED_SNAPSHOT_KEYS = frozenset({"id", "created_at", "updated_at", "request_key"})

# Values read from the wall clock: two runs never match exactly.
CLOCK_KEYS = frozenset({
    "pending_created_at", "recorded_at", "submitted_at", "last_seen_at", "ended_at",
    "answered_at", "reported_at", "started_at", "reviewed_at", "completed_at",
    "abandoned_at", "deleted_at", "archived_at", "last_activity_at", "claimed_at",
    "renderer_affinity_claimed_at", "playback_started_at", "next_review_at", "last_reviewed_at",
})

NEW_TIME = "<giờ mới>"

UNSAVED_HINT_RE = re.compile(
    r"chưa\s+lưu|chưa\s+tạo|không\s+lưu|failed|error|timeout|lỗi|try\s+again|thử\s+lại|partial|nửa\s+chừng",
    re.IGNORECASE,
)

# Tables that count retry attempts rather than duplicate learner entities (1054-soat-nhan).
ATTEMPT_COUNTER_TABLES = frozenset({
    "course_open_alert_attempts",
})

# Auxiliary/telemetry/stats tables: failures or diffs solely in these tables do
# NOT mean learner work was lost or half-saved (1054-soat-nhan).
AUXILIARY_TABLES = frozenset({
    "error_logs",
    "incident_groups",
    "analytics_events",
    "telemetry_events",
    "usage_logs",
    "ai_usage_logs",
    "api_usage_logs",
    "ai_provider_failures",
    "speaking_event_logs",
    "study_day_events",
    "user_activity_events",
    "learner_login_events",  # sign-in history; the sign-in itself lives in learner_active_sessions
}) | ATTEMPT_COUNTER_TABLES

# Quota/ledger tables where refund+re-debit on retry changes history rows even
# when final learner state matches the clean run (1054-soat-nhan).
LEDGER_CHURN_TABLES = frozenset({
    "credit_ledger",
    "ai_budget_counters",
    "writing_self_practice_quotas",
})

# Known owner references noted in 1054.md (don't re-report as brand new findings).
INTENTIONAL_SKIP_TABLES = frozenset({
    "error_logs",
    "incident_groups",
    "analytics_events",
    "telemetry_events",
    "usage_logs",
    "ai_provider_failures",
    "question_cache",  # saved AI questions; when missing, the next call asks the AI again
    "rpc:fn_record_mock_item_answer",
})


class NeutralDbTimeoutError(RuntimeError):
    """Neutral SQLSTATE 57014 error (never 23505/23503/P0001/40001)."""

    code = "57014"

    def __init__(self, table: str, op: str) -> None:
        super().__init__(f"canceling statement due to statement timeout (57014) on {op} {table}")
        self.table = table
        self.op = op


@dataclass(frozen=True)
class WriteRouteSpec:
    method: str
    path: str
    batch: str  # 'a' | 'b' | 'c'
    summary: str

    @property
    def label(self) -> str:
        return f"{self.method.upper()} {self.path}"


@dataclass(frozen=True)
class WriteEvent:
    seq: int
    op: str  # insert | update | upsert | delete | rpc
    table: str
    source: str = "request"  # request | background


@dataclass(frozen=True)
class FaultRunOutcome:
    route: str
    write_seq: int
    table: str
    fault_mode: str
    status_code: int
    body_text: str
    clean_snapshot: Mapping[str, list[dict[str, Any]]]
    after_fault_snapshot: Mapping[str, list[dict[str, Any]]]
    after_retry_snapshot: Mapping[str, list[dict[str, Any]]] | None = None
    in_background: bool = False
    is_intentional_skip: bool = False
    skip_reason: str = ""
    learner_exploitable: bool = False
    location: str = ""
    related_item: str = ""


@dataclass(frozen=True)
class EvaluatedWriteRow:
    route: str
    lenh_ghi_thu: str
    bang: str
    kieu_hong: str
    ma_tra_ve: str
    noi_phan_chua_luu: str
    cac_bang_thay_doi: str
    bam_lai_xong: str
    nhan: str
    tep_dong: str
    redacted: bool = False
    private_detail: dict[str, Any] = field(default_factory=dict)

    def as_tsv_dict(self) -> dict[str, str]:
        return {
            "route": self.route,
            "lenh_ghi_thu": self.lenh_ghi_thu,
            "bang": self.bang,
            "kieu_hong": self.kieu_hong,
            "ma_tra_ve": self.ma_tra_ve,
            "noi_phan_chua_luu": self.noi_phan_chua_luu,
            "cac_bang_thay_doi": self.cac_bang_thay_doi,
            "bam_lai_xong": self.bam_lai_xong,
            "nhan": self.nhan,
            "tep_dong": self.tep_dong,
        }


def classify_write_batch(path: str) -> str:
    """Classify write route into đợt (a) vs deferred batches (b)/(c)."""
    p = path.lower()
    # Skip admin/instructor management routes from đợt (a) (except learner orders/vocab/attempts).
    if "/admin/" in p or p.startswith("/admin") or "/instructor/" in p or p.startswith("/instructor"):
        return "b"
    # Đợt (a): learner save/submit, vocabulary/flashcards, orders/enrollment.
    if any(
        tok in p
        for tok in (
            "/sessions",
            "/questions",
            "/writing",
            "/reading",
            "/listening",
            "/dictation",
            "/quiz",
            "/speaking",
            "/mock",
            "/vocab",
            "/flashcard",
            "/order",
            "/enroll",
            "/checkout",
            "/payment",
            "/course",
            "/me/",
            "/class/my-assignments",
            "/homework",
            "/attempts",
            "/responses",
        )
    ):
        return "a"
    return "c"


def discover_write_routes(openapi_schema: Mapping[str, Any]) -> list[WriteRouteSpec]:
    """Extract all POST/PUT/PATCH/DELETE routes dynamically from ``app.openapi()``."""
    paths_obj = openapi_schema.get("paths", {})
    specs: list[WriteRouteSpec] = []
    for path in sorted(paths_obj.keys()):
        item = paths_obj[path]
        if not isinstance(item, Mapping):
            continue
        for method in sorted(HTTP_WRITE_METHODS):
            if method not in item:
                continue
            op = item[method] if isinstance(item[method], Mapping) else {}
            summary = str(op.get("summary") or op.get("operationId") or "").strip()
            specs.append(
                WriteRouteSpec(
                    method=method,
                    path=path,
                    batch=classify_write_batch(path),
                    summary=summary,
                )
            )
    return specs


def normalize_table_snapshot(
    snapshot: Mapping[str, Sequence[Mapping[str, Any]]],
) -> dict[str, list[dict[str, Any]]]:
    """Normalize table rows for deterministic comparison, ignoring generated IDs & timestamps."""
    out: dict[str, list[dict[str, Any]]] = {}
    for table in sorted(snapshot.keys()):
        cleaned_rows: list[dict[str, Any]] = []
        for row in snapshot[table]:
            cleaned = {k: copy.deepcopy(v) for k, v in row.items() if k not in IGNORED_SNAPSHOT_KEYS and k not in CLOCK_KEYS}
            # Keep "null -> has a time" visible; only the exact clock value is ignored.
            # A runner that knows the times stored beforehand (1085) marks the others NEW_TIME.
            cleaned.update({
                k: "gio_moi" if row[k] == NEW_TIME else "co_gio" for k in CLOCK_KEYS if row.get(k) is not None
            })
            cleaned_rows.append(cleaned)
        cleaned_rows.sort(key=lambda r: json.dumps(r, sort_keys=True, ensure_ascii=False, default=str))
        if cleaned_rows:
            out[table] = cleaned_rows
    return out


def diff_table_changes(
    before: Mapping[str, Sequence[Mapping[str, Any]]],
    after: Mapping[str, Sequence[Mapping[str, Any]]],
) -> dict[str, int]:
    """Return ``{table: row_count_delta}`` for tables whose normalized contents differ."""
    nb = normalize_table_snapshot(before)
    na = normalize_table_snapshot(after)
    all_tables = sorted(set(nb) | set(na))
    changes: dict[str, int] = {}
    for t in all_tables:
        rb = nb.get(t, [])
        ra = na.get(t, [])
        if rb != ra:
            changes[t] = len(ra) - len(rb)
    return changes


def is_clean_empty_snapshot(snapshot: Mapping[str, Sequence[Mapping[str, Any]]]) -> bool:
    return all(len(rows) == 0 for rows in snapshot.values())


def _primary_snapshot(
    norm: Mapping[str, list[dict[str, Any]]],
    *,
    exclude_ledger_churn: bool = False,
) -> dict[str, list[dict[str, Any]]]:
    skip = AUXILIARY_TABLES | (LEDGER_CHURN_TABLES if exclude_ledger_churn else frozenset())
    return {t: rows for t, rows in norm.items() if t not in skip}


def _ledger_net_value(rows: Sequence[Mapping[str, Any]]) -> Decimal | None:
    """Compute net numeric delta/counter for ledger/quota tables so -1,-1 != -1.

    Supports ``Decimal`` (returned by asyncpg for Postgres ``numeric``). Returns
    ``None`` safely when rows lack any recognized numeric column.
    """
    if not rows:
        return Decimal("0")
    total = Decimal("0")
    matched_any = False
    for r in rows:
        for key in ("delta", "amount", "used", "used_count", "count", "spent"):
            if key not in r:
                continue
            val = r.get(key)
            if isinstance(val, bool) or val is None:
                continue
            if isinstance(val, (int, float, Decimal)):
                dec = Decimal(str(val))
                if not dec.is_finite():
                    continue
                total += dec
                matched_any = True
                break
            if isinstance(val, str):
                try:
                    dec = Decimal(val.strip())
                    if not dec.is_finite():
                        continue
                    total += dec
                    matched_any = True
                    break
                except InvalidOperation:
                    continue
    return total if matched_any else None


def has_duplicate_rows(
    clean_snapshot: Mapping[str, Sequence[Mapping[str, Any]]],
    retry_snapshot: Mapping[str, Sequence[Mapping[str, Any]]],
    baseline_snapshot: Mapping[str, Sequence[Mapping[str, Any]]] | None = None,
) -> bool:
    """Return True if retrying produced strictly more rows in any primary table
    OR an over-charge / extra delta in any ledger/quota table relative to baseline
    (abs(retry_net - base_net) > abs(clean_net - base_net)).

    Under-charge (e.g. 0 vs -1) is NOT flagged as duplicate. When a ledger table
    has no recognized numeric column, falls through to the row-count check.
    """
    nc = normalize_table_snapshot(clean_snapshot)
    nr = normalize_table_snapshot(retry_snapshot)
    base = baseline_snapshot or {}
    for table, retry_rows in nr.items():
        if table in ATTEMPT_COUNTER_TABLES or table in AUXILIARY_TABLES:
            continue
        if table in LEDGER_CHURN_TABLES:
            clean_net = _ledger_net_value(clean_snapshot.get(table, ()))
            retry_net = _ledger_net_value(retry_snapshot.get(table, ()))
            base_net = _ledger_net_value(base.get(table, ()))
            if clean_net is not None and retry_net is not None and base_net is not None:
                if abs(retry_net - base_net) > abs(clean_net - base_net):
                    return True
                continue
        if len(retry_rows) > len(nc.get(table, [])):
            return True
    return False


def evaluate_fault_outcome(
    outcome: FaultRunOutcome,
    *,
    baseline_initial: Mapping[str, Sequence[Mapping[str, Any]]] | None = None,
) -> EvaluatedWriteRow:
    """Assign exact 1054.md label and enforce privacy redaction for exploitable cases."""
    if outcome.learner_exploitable:
        return EvaluatedWriteRow(
            route="(ẩn — ca riêng)",
            lenh_ghi_thu="",
            bang="",
            kieu_hong="",
            ma_tra_ve="",
            noi_phan_chua_luu="",
            cac_bang_thay_doi="",
            bam_lai_xong="",
            nhan=LABEL_PRIVATE,
            tep_dong="",
            redacted=True,
            private_detail={
                "route": outcome.route,
                "write_seq": outcome.write_seq,
                "table": outcome.table,
                "fault_mode": outcome.fault_mode,
                "status_code": outcome.status_code,
                "location": outcome.location,
            },
        )

    base = baseline_initial if baseline_initial is not None else {}
    changes = diff_table_changes(base, outcome.after_fault_snapshot)
    changes_txt = ", ".join(f"{t}:{d:+d}" for t, d in changes.items()) if changes else "khong"
    norm_clean = normalize_table_snapshot(outcome.clean_snapshot)
    norm_fault = normalize_table_snapshot(outcome.after_fault_snapshot)
    norm_base = normalize_table_snapshot(base)
    mentions_unsaved = bool(UNSAVED_HINT_RE.search(outcome.body_text)) or outcome.status_code >= 400
    is_success = 200 <= outcome.status_code < 300

    saved_matches_clean = norm_fault == norm_clean
    nothing_left = norm_fault == norm_base
    primary_clean = _primary_snapshot(norm_clean)
    primary_fault = _primary_snapshot(norm_fault)
    primary_base = _primary_snapshot(norm_base)
    primary_saved_matches_clean = primary_clean != primary_base and primary_fault == primary_clean
    primary_nothing_left = primary_fault == primary_base

    retry_label = "chua_thu"
    retry_matches_clean = False
    retry_duplicated = False
    retry_note = ""
    if outcome.after_retry_snapshot is not None:
        norm_retry = normalize_table_snapshot(outcome.after_retry_snapshot)
        retry_matches_clean = norm_retry == norm_clean
        retry_duplicated = has_duplicate_rows(outcome.clean_snapshot, outcome.after_retry_snapshot, baseline_snapshot=base)
        if not retry_matches_clean and not retry_duplicated:
            p_clean_nl = _primary_snapshot(norm_clean, exclude_ledger_churn=True)
            p_retry_nl = _primary_snapshot(norm_retry, exclude_ledger_churn=True)
            p_base_nl = _primary_snapshot(norm_base, exclude_ledger_churn=True)
            if p_clean_nl != p_base_nl and p_retry_nl == p_clean_nl:
                # M-F: Require exact net equality for every ledger/churn table so -1 vs 0 is NOT recovered.
                ledger_tables = set(LEDGER_CHURN_TABLES) & (set(outcome.clean_snapshot) | set(outcome.after_retry_snapshot))
                net_matches = True
                for lt in ledger_tables:
                    c_net = _ledger_net_value(outcome.clean_snapshot.get(lt, ()))
                    r_net = _ledger_net_value(outcome.after_retry_snapshot.get(lt, ()))
                    if c_net is None or r_net is None or c_net != r_net:
                        net_matches = False
                        break
                if net_matches:
                    retry_matches_clean = True
                    retry_note = "chi_khac_han_muc_hoan_tru"
        retry_label = "co" if retry_matches_clean else ("nhan_doi" if retry_duplicated else "khong")

    note_loc = outcome.location
    if outcome.related_item:
        note_loc = f"{note_loc} (muc {outcome.related_item})".strip()
    if retry_note:
        note_loc = f"{note_loc} {retry_note}".strip()

    if outcome.is_intentional_skip or outcome.table in INTENTIONAL_SKIP_TABLES:
        return EvaluatedWriteRow(
            route=outcome.route,
            lenh_ghi_thu=str(outcome.write_seq),
            bang=outcome.table,
            kieu_hong=outcome.fault_mode,
            ma_tra_ve=str(outcome.status_code),
            noi_phan_chua_luu="co" if mentions_unsaved else "khong",
            cac_bang_thay_doi=changes_txt,
            bam_lai_xong=retry_label,
            nhan=LABEL_INTENTIONAL_SKIP,
            tep_dong=f"{note_loc} {outcome.skip_reason}".strip(),
        )

    # 1054-soat-lat-1 point 5 & 1054-soat-nhan: if the clean run left no net DB
    # change (e.g. read-only / auth-grant RPC), mark honestly as "Chưa đo".
    if norm_clean == norm_base:
        return EvaluatedWriteRow(
            route=outcome.route,
            lenh_ghi_thu=str(outcome.write_seq),
            bang=outcome.table,
            kieu_hong=outcome.fault_mode,
            ma_tra_ve=str(outcome.status_code),
            noi_phan_chua_luu="co" if mentions_unsaved else "khong",
            cac_bang_thay_doi=changes_txt,
            bam_lai_xong=retry_label,
            nhan=LABEL_UNMEASURED,
            tep_dong=f"{note_loc} rpc_chi_doc_hoac_khong_doi_du_lieu".strip(),
        )

    if is_success and not saved_matches_clean:
        if primary_saved_matches_clean:
            # Only auxiliary/telemetry tables differed: learner work is intact (1054-soat-nhan, 1085 M2).
            label = LABEL_INTENTIONAL_SKIP
            note_loc = f"{note_loc} chi_khac_bang_phu".strip()
        else:
            # Covers swallowed 57014, 0-row conditional update returning 200, AND failed background write!
            label = LABEL_FALSE_OK
    elif retry_duplicated and not is_success:
        # A caller that was told "done" has no reason to press again.
        label = LABEL_DOUBLE_ON_RETRY
    elif outcome.fault_mode == FAULT_TIMEOUT_AFTER_WRITE and not is_success and (saved_matches_clean or primary_saved_matches_clean):
        label = LABEL_ERR_AFTER_SAVE
        if not saved_matches_clean:
            note_loc = f"{note_loc} chi_hong_bang_phu".strip()
    elif not is_success and primary_saved_matches_clean:
        # Primary write succeeded; only an auxiliary/stats write failed (1054-soat-nhan).
        label = LABEL_ERR_AFTER_SAVE
        note_loc = f"{note_loc} chi_hong_bang_phu".strip()
    elif not is_success and (nothing_left or primary_nothing_left):
        label = LABEL_CLEAN_ERR
    elif not is_success and not saved_matches_clean:
        label = LABEL_PARTIAL_RETRY_OK if retry_matches_clean else LABEL_PARTIAL_RETRY_BAD
    elif is_success and not retry_duplicated:
        # The route absorbed the fault: same data as a clean run, and the learner was told "done".
        label = LABEL_OK_AND_SAVED
    elif is_success:
        # 2xx must NEVER receive "Báo lỗi đúng và không để lại gì" (1054-soat-lat-1 point 5).
        label = LABEL_UNCOMPARED
    else:
        label = LABEL_ERR_AFTER_SAVE

    return EvaluatedWriteRow(
        route=outcome.route,
        lenh_ghi_thu=str(outcome.write_seq),
        bang=outcome.table,
        kieu_hong=outcome.fault_mode,
        ma_tra_ve=str(outcome.status_code),
        noi_phan_chua_luu="co" if mentions_unsaved else "khong",
        cac_bang_thay_doi=changes_txt,
        bam_lai_xong=retry_label,
        nhan=label,
        tep_dong=note_loc,
    )


class FaultInjector:
    """Tracks write-operation order and injects one deterministic fault per run."""

    def __init__(
        self,
        *,
        target_seq: int | None = None,
        fault_mode: str | None = None,
        volatile_rpcs: set[str] | None = None,
    ) -> None:
        self.target_seq = target_seq
        self.fault_mode = fault_mode
        self.volatile_rpcs = volatile_rpcs
        self.events: list[WriteEvent] = []
        self.fired = False
        self.in_background = False

    def is_write_rpc(self, fn_name: str) -> bool:
        """If ``volatile_rpcs`` is loaded from ``pg_proc.provolatile = 'v'``, exclude read-only RPCs."""
        if self.volatile_rpcs is None:
            return True
        return fn_name in self.volatile_rpcs

    def before_write(self, op: str, table: str) -> bool:
        """Record a write op. Returns True if caller should suppress the write (0-row update)."""
        seq = len(self.events) + 1
        self.events.append(
            WriteEvent(seq=seq, op=op, table=table, source="background" if self.in_background else "request")
        )
        if self.target_seq != seq or self.fault_mode is None:
            return False
        if self.fault_mode == FAULT_DB_ERROR_57014:
            self.fired = True
            raise NeutralDbTimeoutError(table, op)
        if self.fault_mode == FAULT_UPDATE_ZERO_ROWS and op == "update":
            self.fired = True
            return True
        return False

    def after_write(self, op: str, table: str) -> None:
        """Called AFTER a DB write commits; raises ``httpx.ReadTimeout`` for lost-reply mode."""
        seq = len(self.events)
        if self.target_seq == seq and self.fault_mode == FAULT_TIMEOUT_AFTER_WRITE:
            self.fired = True
            raise httpx.ReadTimeout(f"simulated lost reply after {op} on {table}")


def write_results_tsv(
    out_path: Path,
    rows: Sequence[EvaluatedWriteRow],
    *,
    private_dir: Path = DEFAULT_PRIVATE_DIR,
) -> Path | None:
    """Write deterministic TSV and route redacted findings strictly to ``private_dir``."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ordered = sorted(rows, key=lambda r: (r.route, r.lenh_ghi_thu, r.kieu_hong, r.bang, r.nhan))
    with out_path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(TSV_COLUMNS), delimiter="\t", lineterminator="\n")
        writer.writeheader()
        for row in ordered:
            writer.writerow(row.as_tsv_dict())

    private_items = [r.private_detail for r in ordered if r.redacted and r.private_detail]
    if not private_items:
        return None
    private_dir.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    priv_path = private_dir / f"ca-rieng-{stamp}.jsonl"
    with priv_path.open("w", encoding="utf-8") as fh:
        for item in private_items:
            fh.write(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n")
    return priv_path


async def _run_scenario(
    handler: Callable[[FaultInjector, dict[str, list[dict[str, Any]]]], Awaitable[tuple[int, str, list[Callable[[], Awaitable[None]]]]]],
    *,
    route: str,
    fault_mode: str,
    target_seq: int,
    table: str,
    initial_state: Mapping[str, list[dict[str, Any]]],
    location: str,
) -> EvaluatedWriteRow:
    # 1. Clean run
    clean_db = copy.deepcopy(dict(initial_state))
    clean_inj = FaultInjector()
    _, _, clean_bgs = await handler(clean_inj, clean_db)
    clean_inj.in_background = True
    for bg in clean_bgs:
        await bg()

    # 2. Fault run
    fault_db = copy.deepcopy(dict(initial_state))
    fault_inj = FaultInjector(target_seq=target_seq, fault_mode=fault_mode)
    status_code, body_text, fault_bgs = await handler(fault_inj, fault_db)
    in_bg = False
    fault_inj.in_background = True
    for bg in fault_bgs:
        before_fired = fault_inj.fired
        await bg()
        if not before_fired and fault_inj.fired:
            in_bg = True

    # 3. Retry run (same payload, fault cleared, starting from post-fault DB state)
    retry_db = copy.deepcopy(fault_db)
    retry_inj = FaultInjector()
    _, _, retry_bgs = await handler(retry_inj, retry_db)
    retry_inj.in_background = True
    for bg in retry_bgs:
        await bg()

    obs = FaultRunOutcome(
        route=route,
        write_seq=target_seq,
        table=table,
        fault_mode=fault_mode,
        status_code=status_code,
        body_text=body_text,
        clean_snapshot=clean_db,
        after_fault_snapshot=fault_db,
        after_retry_snapshot=retry_db,
        in_background=in_bg,
        location=location,
    )
    return evaluate_fault_outcome(obs, baseline_initial=initial_state)


async def _run_self_tests_async() -> tuple[bool, list[str]]:
    """Run all 4 mandatory 1054 defect-detection self-tests."""
    messages: list[str] = []
    ok = True

    # 1. Route swallows DB 57014 error and returns 200 -> MUST catch LABEL_FALSE_OK.
    async def _swallow_200(inj: FaultInjector, db: dict[str, list[dict[str, Any]]]):
        try:
            inj.before_write("insert", "user_vocabulary")
            db["user_vocabulary"].append({"headword": "apple"})
        except NeutralDbTimeoutError:
            pass
        return 200, '{"ok": true}', []

    r1 = await _run_scenario(
        _swallow_200,
        route="POST /selftest/swallow-200",
        fault_mode=FAULT_DB_ERROR_57014,
        target_seq=1,
        table="user_vocabulary",
        initial_state={"user_vocabulary": []},
        location="selftest:1",
    )
    if r1.nhan != LABEL_FALSE_OK:
        ok = False
        messages.append(f"FAIL self-test 1 (swallow 200): got {r1.nhan!r}")
    else:
        messages.append(f"PASS self-test 1 (swallow 200): {r1.nhan}")

    # 2. Two-step write fails at step 2 without rolling back step 1 -> MUST catch partial write.
    async def _partial_two_step(inj: FaultInjector, db: dict[str, list[dict[str, Any]]]):
        try:
            inj.before_write("insert", "flashcard_stacks")
            db["flashcard_stacks"].append({"name": "S1"})
            inj.before_write("insert", "flashcard_cards")
            db["flashcard_cards"].append({"word": "apple"})
            return 201, '{"ok": true}', []
        except NeutralDbTimeoutError:
            return 500, '{"error": "chưa lưu thẻ"}', []

    r2 = await _run_scenario(
        _partial_two_step,
        route="POST /selftest/two-step-no-rollback",
        fault_mode=FAULT_DB_ERROR_57014,
        target_seq=2,
        table="flashcard_cards",
        initial_state={"flashcard_stacks": [], "flashcard_cards": []},
        location="selftest:2",
    )
    if r2.nhan not in (LABEL_PARTIAL_RETRY_OK, LABEL_PARTIAL_RETRY_BAD, LABEL_DOUBLE_ON_RETRY):
        ok = False
        messages.append(f"FAIL self-test 2 (two-step partial): got {r2.nhan!r}")
    else:
        messages.append(f"PASS self-test 2 (two-step partial): {r2.nhan}")

    # 3. Conditional UPDATE hits 0 rows yet still returns 200 -> MUST catch LABEL_FALSE_OK.
    async def _zero_row_update(inj: FaultInjector, db: dict[str, list[dict[str, Any]]]):
        suppress = inj.before_write("update", "user_vocabulary")
        if not suppress:
            db["user_vocabulary"][0]["is_pending"] = False
        return 200, '{"ok": true}', []

    r3 = await _run_scenario(
        _zero_row_update,
        route="POST /selftest/zero-row-update",
        fault_mode=FAULT_UPDATE_ZERO_ROWS,
        target_seq=1,
        table="user_vocabulary",
        initial_state={"user_vocabulary": [{"headword": "apple", "is_pending": True}]},
        location="selftest:3",
    )
    if r3.nhan != LABEL_FALSE_OK:
        ok = False
        messages.append(f"FAIL self-test 3 (0-row update): got {r3.nhan!r}")
    else:
        messages.append(f"PASS self-test 3 (0-row update): {r3.nhan}")

    # 4. Background task write fails after HTTP 202 -> MUST catch LABEL_FALSE_OK.
    async def _bg_task_fail(inj: FaultInjector, db: dict[str, list[dict[str, Any]]]):
        inj.before_write("insert", "orders")
        db["orders"].append({"status": "pending"})

        async def _bg():
            try:
                inj.before_write("insert", "order_receipts")
                db["order_receipts"].append({"sent": True})
            except NeutralDbTimeoutError:
                pass

        return 202, '{"accepted": true}', [_bg]

    r4 = await _run_scenario(
        _bg_task_fail,
        route="POST /selftest/bg-write-fail",
        fault_mode=FAULT_DB_ERROR_57014,
        target_seq=2,
        table="order_receipts",
        initial_state={"orders": [], "order_receipts": []},
        location="selftest:4",
    )
    if r4.nhan != LABEL_FALSE_OK:
        ok = False
        messages.append(f"FAIL self-test 4 (bg write fail): got {r4.nhan!r}")
    else:
        messages.append(f"PASS self-test 4 (bg write fail): {r4.nhan}")

    return ok, messages


def run_self_tests() -> tuple[bool, list[str]]:
    return asyncio.run(_run_self_tests_async())


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Write-failure injection mapper (Mục 1054 · D-1370).")
    parser.add_argument("--batch", choices=("a", "b", "c", "all"), default="a")
    parser.add_argument("--out", type=Path, default=None, help="Output TSV path.")
    parser.add_argument("--private-dir", type=Path, default=DEFAULT_PRIVATE_DIR)
    parser.add_argument("--self-test", action="store_true", help="Run the 4 mandatory 1054 self-tests.")
    parser.add_argument("--inventory-only", action="store_true", help="Emit honest Chưa đo inventory TSV from app.openapi().")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.self_test:
        ok, msgs = run_self_tests()
        for msg in msgs:
            print(msg)
        return 0 if ok else 1

    from main import app  # noqa: PLC0415

    all_specs = discover_write_routes(app.openapi())
    selected = all_specs if args.batch == "all" else [s for s in all_specs if s.batch == args.batch]
    print(f"discovered_write_total={len(all_specs)} selected_batch_{args.batch}={len(selected)}")

    rows = [
        EvaluatedWriteRow(
            route=s.label,
            lenh_ghi_thu="",
            bang="",
            kieu_hong="",
            ma_tra_ve="",
            noi_phan_chua_luu="",
            cac_bang_thay_doi="",
            bam_lai_xong="",
            nhan=LABEL_UNMEASURED,
            tep_dong="chưa chạy kịch bản ghi thật trên DB/PostgREST (sandbox macOS)",
        )
        for s in selected
    ]
    if args.out:
        write_results_tsv(args.out, rows, private_dir=args.private_dir)
        print(f"wrote_inventory={args.out} rows={len(rows)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
