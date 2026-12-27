#!/usr/bin/env python3
"""Mục 1194 · D-1555 (READ-FAIL-WRONG-WRITE-MAP-1) — read-fault map on write paths.

Reuses ``measure_write_fails_1054.py``, ``run_1054_batch_a.py``, and
``run_1085_fixtures.py`` untouched (zero duplicate fake DB / catalog / seed).
Pinned to staging ``41e5cf40135e7281edee2313a40ceb78fd03ae49`` (before 1171,
1191, 1192) so real anchors remain visible.

Privacy: full per-route table goes OUTSIDE git to ``/Volumes/Kingston SSD/Code/_xuong-tmp/1194-bang.md``.
Stdout emits aggregate counts only.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import copy
import datetime as dt
import os
import sys
import traceback
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

import httpx
from fastapi import FastAPI, HTTPException

BACKEND_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
for _p in (str(BACKEND_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

os.environ.setdefault("SUPABASE_URL", "http://placeholder.invalid")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
os.environ["ENABLE_API_DOCS"] = "0"
os.environ["SENTRY_DSN"] = ""

import measure_write_fails_1054 as m1054  # noqa: E402
import run_1054_batch_a as r1054  # noqa: E402

DEFAULT_TABLE_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1194-bang.md")
DEFAULT_PRIVATE_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1194-ca-rieng.md")

# Auxiliary tables (analytics, audit, logs, counters) — differing ONLY in these
# is labelled "Phần phụ" rather than "Ghi sai mà báo xong".
AUXILIARY_TABLES: dict[str, str] = {
    "error_logs": "nhật ký lỗi kỹ thuật",
    "event_logs": "nhật ký sự kiện",
    "analytics_events": "sự kiện thống kê",
    "usage_events": "bộ đếm sử dụng",
    "learner_activity_daily": "tổng hợp hoạt động ngày",
    "audit_logs": "nhật ký kiểm toán nội bộ",
    "course_open_alert_attempts": "bộ đếm cảnh báo mở khoá",
}

# Shared read tables checked once instead of repeating on every route.
SHARED_READ_TABLES = frozenset({"users", "students"})

FAULT_CLEAN = "clean"
FAULT_READ_1X = "read_fail_1x"
FAULT_READ_3X = "read_fail_3x"

LABEL_PASS = "Đạt"
LABEL_CLEAN_REJECT = "Từ chối sạch"
LABEL_WRONG_WRITE_OK = "Ghi sai mà báo xong"
LABEL_ERR_AFTER_WRITE = "Báo lỗi mà đã ghi"
LABEL_STUCK = "Kẹt"
LABEL_AUX = "Phần phụ"
LABEL_UNMEASURED = "Chưa đo"

IGNORED_DIFF_KEYS = m1054.IGNORED_SNAPSHOT_KEYS | m1054.CLOCK_KEYS


@dataclass
class ReadEvent:
    seq: int
    table: str
    site: str
    via_db_async: bool
    source: str = "request"


@dataclass
class ReadFaultResult:
    route: str
    read_seq: int
    table: str
    site: str
    mode: str
    status: int | str
    diff_summary: str
    label: str
    via_db_async: bool = False
    reason: str = ""


def _caller_site() -> tuple[str, bool]:
    """Return ``(file:line, via_db_async)`` for the first app frame below db_async."""
    via_async = False
    site = "unknown:0"
    for frame in reversed(traceback.extract_stack()):
        fn = frame.filename.replace("\\", "/")
        if "/services/db_async.py" in fn:
            via_async = True
            continue
        if (
            "/services/server_timing.py" in fn
            or "measure_read_fail_wrong_write_1194.py" in fn
            or "run_1054_batch_a.py" in fn
        ):
            continue
        if "/backend/routers/" in fn or "/backend/services/" in fn:
            short = fn.split("/backend/", 1)[1]
            site = f"{short}:{frame.lineno}"
            break
    return site, via_async


class ReadFaultInjector:
    """Injects neutral SQLSTATE ``57014`` on reads (1x or 3 consecutive times)."""

    def __init__(
        self,
        mode: str = FAULT_CLEAN,
        *,
        target_seq: int | None = None,
        target_table: str | None = None,
        target_site: str | None = None,
    ) -> None:
        self.mode = mode
        self.target_seq = target_seq
        self.target_table = target_table
        self.target_site = target_site
        self.events: list[ReadEvent] = []
        self.in_background = False
        self.failures_remaining = 3 if mode == FAULT_READ_3X else (1 if mode == FAULT_READ_1X else 0)
        self.fired_count = 0
        self._armed_key: tuple[str, str] | None = None

    def on_select(self, table: str) -> None:
        site, via_async = _caller_site()
        seq = len(self.events) + 1
        self.events.append(
            ReadEvent(
                seq=seq,
                table=table,
                site=site,
                via_db_async=via_async,
                source="background" if self.in_background else "request",
            )
        )
        if self.mode == FAULT_CLEAN or self.failures_remaining <= 0:
            return

        # Match by (table, site) once armed so 3x fails 3 CONSECUTIVE retries of
        # the exact same read call even when intervening reads don't happen.
        key = (table, site)
        should_fire = False
        if self._armed_key is not None:
            should_fire = key == self._armed_key
        elif self.target_table is not None:
            should_fire = table == self.target_table and (self.target_site is None or site == self.target_site)
        elif self.target_seq is not None:
            should_fire = seq == self.target_seq

        if should_fire:
            if self._armed_key is None:
                self._armed_key = key
            self.failures_remaining -= 1
            self.fired_count += 1
            raise r1054._make_57014_error(table, "select")


def _normalize_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        k: _normalize_value(v)
        for k, v in sorted(row.items())
        if k not in IGNORED_DIFF_KEYS
    }


def _normalize_value(val: Any) -> Any:
    if isinstance(val, dict):
        return {k: _normalize_value(v) for k, v in sorted(val.items()) if k not in IGNORED_DIFF_KEYS}
    if isinstance(val, list):
        return [_normalize_value(v) for v in val]
    return val


def diff_snapshots(
    a: Mapping[str, list[dict[str, Any]]],
    b: Mapping[str, list[dict[str, Any]]],
) -> dict[str, list[str]]:
    """Return ``{table: [changed_columns_or_count_diff]}`` ignoring IDs/clocks."""
    diffs: dict[str, list[str]] = {}
    all_tables = sorted(set(a.keys()) | set(b.keys()))
    for tbl in all_tables:
        ra = [_normalize_row(r) for r in a.get(tbl, [])]
        rb = [_normalize_row(r) for r in b.get(tbl, [])]
        if ra == rb:
            continue
        changed_cols: set[str] = set()
        if len(ra) != len(rb):
            changed_cols.add(f"rows:{len(ra)}->{len(rb)}")
        for x, y in zip(ra, rb):
            for k in sorted(set(x.keys()) | set(y.keys())):
                if x.get(k) != y.get(k):
                    changed_cols.add(k)
        diffs[tbl] = sorted(changed_cols) if changed_cols else ["changed"]
    return diffs


def classify_read_fault(
    *,
    clean_status: int,
    fault_status: int | str,
    replay_status: int | str | None,
    seed_snap: Mapping[str, list[dict[str, Any]]],
    clean_snap: Mapping[str, list[dict[str, Any]]],
    fault_snap: Mapping[str, list[dict[str, Any]]],
    replay_snap: Mapping[str, list[dict[str, Any]]] | None,
) -> tuple[str, str]:
    """Assign exact 1194.md label and concise ``table(cols)`` diff summary."""
    if not (200 <= clean_status < 300):
        return LABEL_UNMEASURED, f"clean_status={clean_status}"

    fault_is_2xx = isinstance(fault_status, int) and 200 <= fault_status < 300
    diff_vs_clean = diff_snapshots(clean_snap, fault_snap)
    diff_vs_seed = diff_snapshots(seed_snap, fault_snap)
    summary = ", ".join(f"{t}({','.join(cols)})" for t, cols in sorted(diff_vs_clean.items())) or "không đổi"

    if fault_is_2xx:
        if not diff_vs_clean:
            return LABEL_PASS, "giống lượt sạch"
        if set(diff_vs_clean.keys()).issubset(AUXILIARY_TABLES):
            return LABEL_AUX, summary
        return LABEL_WRONG_WRITE_OK, summary

    # Non-2xx (rejected / 5xx / timeout)
    if diff_vs_seed:
        return LABEL_ERR_AFTER_WRITE, ", ".join(
            f"{t}({','.join(cols)})" for t, cols in sorted(diff_vs_seed.items())
        )
    if replay_snap is not None and isinstance(replay_status, int) and 200 <= replay_status < 300:
        if not diff_snapshots(clean_snap, replay_snap):
            return LABEL_CLEAN_REJECT, "từ chối, 0 ghi, gửi lại đạt"
    return LABEL_STUCK, summary


@contextlib.contextmanager
def install_read_injector(injector: ReadFaultInjector):
    """Wrap ``_FakeQueryBuilder.execute`` below ``db_async`` without editing 1054."""
    orig_execute = r1054._FakeQueryBuilder.execute

    def _wrapped(self):
        if self._op == "select":
            injector.on_select(self._table)
        return orig_execute(self)

    r1054._FakeQueryBuilder.execute = _wrapped
    try:
        yield injector
    finally:
        r1054._FakeQueryBuilder.execute = orig_execute


# ── 4 mandatory self-tests (1194.md line 23) ───────────────────────────────

def run_self_tests() -> list[tuple[str, str, bool]]:
    """Verify all 4 seeded read-fault bugs are caught with the exact label."""
    results: list[tuple[str, str, bool]] = []
    seed = {"items": [{"id": "i1", "label": "ok"}], "writes": [], "extra": []}

    # 1. Swallowed read error returning default -> writes wrong value, HTTP 200
    def _case1(db: r1054.DeterministicFakeDB) -> int:
        try:
            row = db.table("items").select("*").eq("id", "i1").execute().data
            val = row[0]["label"] if row else "default"
        except Exception:
            val = "default"
        db.table("writes").insert({"val": val}).execute()
        return 200

    # 2. Read error after a write already committed -> HTTP 500 with mutated DB
    def _case2(db: r1054.DeterministicFakeDB) -> int:
        db.table("writes").insert({"val": "committed"}).execute()
        db.table("items").select("*").eq("id", "i1").execute()
        return 200

    # 3. Read error inside background task -> drops write after HTTP 200
    def _case3(db: r1054.DeterministicFakeDB, inj: ReadFaultInjector) -> int:
        db.table("writes").insert({"val": "main"}).execute()
        inj.in_background = True
        try:
            row = db.table("items").select("*").eq("id", "i1").execute().data
            if row:
                db.table("extra").insert({"val": row[0]["label"]}).execute()
        except Exception:
            pass
        finally:
            inj.in_background = False
        return 200

    # 4. Read error omitting one required row -> HTTP 200 with missing row
    def _case4(db: r1054.DeterministicFakeDB) -> int:
        db.table("writes").insert({"val": "row1"}).execute()
        try:
            rows = db.table("items").select("*").execute().data or []
        except Exception:
            rows = []
        for r in rows:
            db.table("writes").insert({"val": r["label"]}).execute()
        return 200

    cases = [
        ("seed1_swallowed_default", _case1, LABEL_WRONG_WRITE_OK, False),
        ("seed2_read_fail_after_write", _case2, LABEL_ERR_AFTER_WRITE, False),
        ("seed3_background_read_fail", _case3, LABEL_WRONG_WRITE_OK, True),
        ("seed4_missing_required_row", _case4, LABEL_WRONG_WRITE_OK, False),
    ]
    for name, fn, expected, takes_inj in cases:
        db_clean = r1054.DeterministicFakeDB(seed)
        c_clean = r1054.FakeSupabaseClient(db_clean)
        inj_clean = ReadFaultInjector(FAULT_CLEAN)
        with install_read_injector(inj_clean):
            try:
                cs = fn(c_clean, inj_clean) if takes_inj else fn(c_clean)
            except Exception:
                cs = 500
        clean_snap = db_clean.snapshot()

        db_fault = r1054.DeterministicFakeDB(seed)
        c_fault = r1054.FakeSupabaseClient(db_fault)
        inj_fault = ReadFaultInjector(FAULT_READ_3X, target_seq=1)
        with install_read_injector(inj_fault):
            try:
                fs: int | str = fn(c_fault, inj_fault) if takes_inj else fn(c_fault)
            except Exception:
                fs = 500
        fault_snap = db_fault.snapshot()
        label, _summary = classify_read_fault(
            clean_status=cs,
            fault_status=fs,
            replay_status=None,
            seed_snap=seed,
            clean_snap=clean_snap,
            fault_snap=fault_snap,
            replay_snap=None,
        )
        results.append((name, label, label == expected))
    return results


# ── Real anchors on pinned 41e5cf401 (1191 & 1192) ─────────────────────────

def run_real_anchors() -> list[ReadFaultResult]:
    """Verify the harness catches real 1191 and 1192 bugs on pinned 41e5cf401."""
    import routers.reading_student as rs
    import routers.writing_student as ws
    import services.mock_correction_service as mcs
    import services.mock_paper_policy as mpp

    out: list[ReadFaultResult] = []
    now = dt.datetime.now(dt.timezone.utc)
    r_seed = {
        "reading_test_attempts": [{
            "id": "a1",
            "user_id": "u1",
            "test_id": "t1",
            "status": "in_progress",
            "started_at": (now - dt.timedelta(minutes=10)).isoformat(),
            "resume_expires_at": (now + dt.timedelta(hours=1)).isoformat(),
            "attempt_purpose": "practice",
            "scoring_policy": "diagnostic",
        }],
        "reading_tests": [{
            "id": "t1",
            "test_id": "FAKE",
            "time_limit_minutes": 60,
            "module": "academic",
            "web_explanation_mode": "after_submit",
            "public_practice_enabled": True,
        }],
        "reading_passages": [{"id": "p1", "passage_order": 1, "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [{
            "q_num": 1,
            "question_type": "sentence_completion",
            "prompt": "x",
            "payload": {},
            "answer": {"answer": "fake one"},
            "skill_tag": "x",
            "explanation": None,
            "passage_id": "p1",
        }],
        "reading_attempt_answers": [{"attempt_id": "a1", "q_num": 1, "user_answer": "fake two"}],
        "web_explanation_objects": [{
            "object_id": "o1",
            "question_number": 1,
            "content_version": "v1",
            "reading_test_id": "t1",
            "is_current": True,
            "payload": {
                "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
                "item": {"answer": {"canonical": "fake one", "accepted_forms": ["fake one", "fake two"]}},
            },
            "rights_status": "x",
            "editorial_status": "x",
            "serving_status": "x",
        }],
    }

    orig_rs_db = rs.supabase_admin
    orig_mcs_db = mcs.supabase_admin
    orig_ws_db = ws.supabase_admin
    orig_note = rs.note_persisted_exam_result
    orig_bind = rs.bind_owned_attempt
    orig_guard = mpp.guard_owned_attempt
    try:
        rs.note_persisted_exam_result = lambda *_a, **_k: None
        rs.bind_owned_attempt = lambda *_a, **_k: None
        mpp.guard_owned_attempt = lambda *_a, **_k: None

        def _exec_reading(inj: ReadFaultInjector):
            db = r1054.DeterministicFakeDB(r_seed)
            client = r1054.FakeSupabaseClient(db)
            rs.supabase_admin = client
            mcs.supabase_admin = client
            with install_read_injector(inj):
                try:
                    rs._submit_reading_test_attempt_sync(
                        "a1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None,
                    )
                    return 200, db.snapshot()
                except HTTPException as exc:
                    return exc.status_code, db.snapshot()
                except Exception:
                    return 500, db.snapshot()

        clean_inj = ReadFaultInjector(FAULT_CLEAN)
        clean_status, clean_snap = _exec_reading(clean_inj)

        for idx, ev in enumerate(clean_inj.events, 1):
            if ev.table not in ("web_explanation_objects", "reading_tests"):
                continue
            if ev.table == "reading_tests" and ev.seq < 5:
                continue
            inj = ReadFaultInjector(FAULT_READ_1X, target_seq=ev.seq)
            fs, fsnap = _exec_reading(inj)
            label, diff_s = classify_read_fault(
                clean_status=clean_status,
                fault_status=fs,
                replay_status=None,
                seed_snap=r_seed,
                clean_snap=clean_snap,
                fault_snap=fsnap,
                replay_snap=None,
            )
            out.append(ReadFaultResult(
                route="POST /api/reading/tests/attempts/{attempt_id}/submit (anchor 1191)",
                read_seq=ev.seq,
                table=ev.table,
                site=ev.site,
                mode=FAULT_READ_1X,
                status=fs,
                diff_summary=diff_s,
                label=label,
                via_db_async=ev.via_db_async,
            ))

        # Anchor 1192: _assignment_grading_tier silently returns 'standard' on users read fail
        w_seed = {"users": [{"id": "gv", "role": "instructor"}]}
        db_wc = r1054.DeterministicFakeDB(w_seed)
        ws.supabase_admin = r1054.FakeSupabaseClient(db_wc)
        clean_tier = ws._assignment_grading_tier({"assigned_by": "gv", "student_id": "s1"})

        db_wf = r1054.DeterministicFakeDB(w_seed)
        ws.supabase_admin = r1054.FakeSupabaseClient(db_wf)
        w_inj = ReadFaultInjector(FAULT_READ_3X, target_seq=1)
        with install_read_injector(w_inj):
            fault_tier = ws._assignment_grading_tier({"assigned_by": "gv", "student_id": "s1"})
        label_1192 = LABEL_WRONG_WRITE_OK if fault_tier != clean_tier else LABEL_PASS
        out.append(ReadFaultResult(
            route="POST /api/writing/my-assignments/{id}/submit (anchor 1192)",
            read_seq=1,
            table="users",
            site="routers/writing_student.py:1604",
            mode=FAULT_READ_3X,
            status=200,
            diff_summary=f"grading_tier:{clean_tier}->{fault_tier}",
            label=label_1192,
        ))
    finally:
        rs.supabase_admin = orig_rs_db
        mcs.supabase_admin = orig_mcs_db
        ws.supabase_admin = orig_ws_db
        rs.note_persisted_exam_result = orig_note
        rs.bind_owned_attempt = orig_bind
        mpp.guard_owned_attempt = orig_guard

    return out


# ── Batch runner reusing 1054 catalog + seed + fake DB ─────────────────────

async def run_batch_1194(*, limit_routes: int | None = None) -> tuple[list[ReadFaultResult], dict[str, Any]]:
    import main as main_mod

    seed = r1054.build_base_seed()
    fake_db = r1054.DeterministicFakeDB(seed)
    saved_patches, _fake_client = r1054._install_global_patches(fake_db)
    try:
        catalog = r1054._build_catalog(main_mod.app, main_mod.app.openapi())
        if limit_routes is not None:
            catalog = catalog[:limit_routes]

        results: list[ReadFaultResult] = []
        measured_routes = 0
        unmeasured_reasons: Counter[str] = Counter()
        shared_seen: set[tuple[str, str]] = set()

        transport = httpx.ASGITransport(app=main_mod.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            for entry in catalog:
                # Clean pass
                clean_inj = ReadFaultInjector(FAULT_CLEAN)
                fake_db.reset(seed, m1054.FaultInjector(fault_mode=m1054.FAULT_DB_ERROR_57014, target_seq=None))
                with install_read_injector(clean_inj):
                    try:
                        cs, _ = await r1054._send_request(client, entry)
                    except Exception as exc:
                        cs = 500
                        unmeasured_reasons[f"clean_exc:{type(exc).__name__}"] += 1
                        results.append(ReadFaultResult(
                            route=f"{entry.spec.method} {entry.spec.path}",
                            read_seq=0, table="-", site="-", mode=FAULT_CLEAN,
                            status=cs, diff_summary=type(exc).__name__, label=LABEL_UNMEASURED,
                            reason=type(exc).__name__,
                        ))
                        continue
                clean_snap = fake_db.snapshot()
                if not (200 <= cs < 300) or not clean_inj.events:
                    reason = f"clean_status_{cs}" if not (200 <= cs < 300) else "no_reads"
                    unmeasured_reasons[reason] += 1
                    results.append(ReadFaultResult(
                        route=f"{entry.spec.method} {entry.spec.path}",
                        read_seq=0, table="-", site="-", mode=FAULT_CLEAN,
                        status=cs, diff_summary=reason, label=LABEL_UNMEASURED, reason=reason,
                    ))
                    continue

                measured_routes += 1
                for ev in clean_inj.events:
                    if ev.table in SHARED_READ_TABLES:
                        key = (ev.table, ev.site)
                        if key in shared_seen:
                            continue
                        shared_seen.add(key)
                    for mode in (FAULT_READ_1X, FAULT_READ_3X):
                        inj = ReadFaultInjector(mode, target_seq=ev.seq)
                        fake_db.reset(seed, m1054.FaultInjector(fault_mode=m1054.FAULT_DB_ERROR_57014, target_seq=None))
                        with install_read_injector(inj):
                            try:
                                fs: int | str
                                fs, _ = await r1054._send_request(client, entry)
                            except Exception as exc:
                                fs = f"exc:{type(exc).__name__}"
                        fault_snap = fake_db.snapshot()
                        replay_status: int | str | None = None
                        replay_snap: dict[str, list[dict[str, Any]]] | None = None
                        if not (isinstance(fs, int) and 200 <= fs < 300):
                            replay_inj = ReadFaultInjector(FAULT_CLEAN)
                            with install_read_injector(replay_inj):
                                try:
                                    replay_status, _ = await r1054._send_request(client, entry)
                                except Exception:
                                    replay_status = 500
                            replay_snap = fake_db.snapshot()
                        label, diff_s = classify_read_fault(
                            clean_status=cs,
                            fault_status=fs,
                            replay_status=replay_status,
                            seed_snap=seed,
                            clean_snap=clean_snap,
                            fault_snap=fault_snap,
                            replay_snap=replay_snap,
                        )
                        results.append(ReadFaultResult(
                            route=f"{entry.spec.method} {entry.spec.path}",
                            read_seq=ev.seq,
                            table=ev.table,
                            site=ev.site,
                            mode=mode,
                            status=fs,
                            diff_summary=diff_s,
                            label=label,
                            via_db_async=ev.via_db_async,
                        ))

        summary = {
            "total_routes": len(catalog),
            "measured_routes": measured_routes,
            "unmeasured_reasons": dict(sorted(unmeasured_reasons.items())),
            "label_counts": dict(sorted(Counter(r.label for r in results).items())),
        }
        return results, summary
    finally:
        r1054._restore_patches(saved_patches)


def render_table_markdown(
    *,
    summary: dict[str, Any],
    self_tests: list[tuple[str, str, bool]],
    anchors: list[ReadFaultResult],
    results: list[ReadFaultResult],
) -> str:
    total = summary.get("total_routes", 0)
    measured = summary.get("measured_routes", 0)
    pct = (measured / total * 100.0) if total else 0.0
    lines = [
        "# Bảng đo Mục 1194 — READ-FAIL-WRONG-WRITE-MAP-1 (D-1555)",
        "",
        "- **Nền đo ghim:** `origin/staging` @ `41e5cf40135e7281edee2313a40ceb78fd03ae49` (trước `1171`, `1191`, `1192`).",
        f"- **Tổng số đường:** `{total}` · **Đo được:** `{measured}` (`{pct:.1f}%`) · **Chưa đo theo lý do:** `{summary.get('unmeasured_reasons', {})}`",
        f"- **Đếm nhãn:** `{summary.get('label_counts', {})}`",
        "",
        "## 1. Bốn ca tự kiểm bắt buộc",
        "",
        "| Ca gieo | Nhãn | Đạt |",
        "|---|---|---|",
    ]
    for name, label, ok in self_tests:
        lines.append(f"| `{name}` | `{label}` | `{'PASS' if ok else 'FAIL'}` |")

    lines.extend([
        "",
        "## 2. Mốc thật (`1191` & `1192` trên `41e5cf401`)",
        "",
        "| Đường | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã trả về | Khác biệt | Nhãn |",
        "|---|---:|---|---|---|---|---|---|",
    ])
    for r in anchors:
        lines.append(
            f"| `{r.route}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.diff_summary}` | **{r.label}** |"
        )

    lines.extend([
        "",
        "## 3. Chi tiết từng đường (ngoài git)",
        "",
        "| Đường | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã trả về | Bảng/cột khác | Nhãn |",
        "|---|---:|---|---|---|---|---|---|",
    ])
    for r in results:
        lines.append(
            f"| `{r.route}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.diff_summary}` | {r.label} |"
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Mục 1194 read-fault measurement tool.")
    parser.add_argument("--output", type=Path, default=DEFAULT_TABLE_PATH)
    parser.add_argument("--limit-routes", type=int, default=None)
    parser.add_argument("--self-test-only", action="store_true")
    args = parser.parse_args(argv)

    self_tests = run_self_tests()
    anchors = run_real_anchors()
    if args.self_test_only:
        ok = all(x[2] for x in self_tests)
        print(f"self_tests={'PASS' if ok else 'FAIL'} anchors={len(anchors)}")
        return 0 if ok else 1

    results, summary = asyncio.run(run_batch_1194(limit_routes=args.limit_routes))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        render_table_markdown(
            summary=summary,
            self_tests=self_tests,
            anchors=anchors,
            results=results,
        ),
        encoding="utf-8",
    )
    print(f"total={summary['total_routes']} measured={summary['measured_routes']} labels={summary['label_counts']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
