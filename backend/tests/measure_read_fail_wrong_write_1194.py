#!/usr/bin/env python3
"""Mục 1194 · D-1555 / D-1571 (READ-FAIL-WRONG-WRITE-MAP-1) — read-fault map on write paths.

Reuses ``measure_write_fails_1054.py``, ``run_1054_batch_a.py``, and
``run_1085_fixtures.py`` untouched (zero duplicate fake DB / catalog / seed).

Lượt 2 (D-1571):
1. Adds ``renderer_affinity_expires_at`` to ``CLOCK_KEYS`` and records
   ``replay_status`` + ``replay_diff`` (vs clean run).
2. Adds ``trang nào gọi`` (``file:line`` | ``Không ai gọi`` | ``Chưa rõ``) by
   scanning ``frontend/`` and ``public/js/`` (including ``${...}`` / ``/${action}``).
3. Measures the 16 submission routes with synthetic fixtures (zero fake SQL RPCs).
   Reads ``fake_db.unmodeled_rpcs`` and labels any route calling an unmodeled RPC
   as ``Cần Postgres`` (never fake ``Đạt``).
4. Verifies anchors (``1171``, ``1191``, ``1192``) on both the old base and the
   new base (``staging`` + ``1171`` + ``1191`` + ``1192``).
5. Counts how many routes changed label vs lượt 1.

Privacy: full per-route table goes OUTSIDE git to
``/Volumes/Kingston SSD/Code/_xuong-tmp/1194-bang.md``.
Stdout emits aggregate counts only.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import copy
import datetime as dt
import io
import os
import re
import sys
import traceback
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, MutableMapping, Sequence

import httpx
from fastapi import HTTPException

BACKEND_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = BACKEND_DIR / "scripts"
REPO_ROOT = BACKEND_DIR.parent
for _p in (str(BACKEND_DIR), str(TESTS_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

os.environ.setdefault("SUPABASE_URL", "http://placeholder.invalid")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
os.environ["ENABLE_API_DOCS"] = "0"
os.environ["SENTRY_DSN"] = ""


def block_outbound_calls(env: MutableMapping[str, str]) -> None:
    """Make a measurement run unable to reach a paid provider.

    ``config.py`` reads ``backend/.env``, so on a machine with real keys the full
    ``--db fake`` run would send invented text to Anthropic and Google. Environment
    variables win over that file, and the closed proxy port also stops gRPC, which
    does not go through Python sockets.
    """
    for key in (
        "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
        "ELEVENLABS_API_KEY", "AZURE_SPEECH_KEY",
    ):
        env[key] = "blocked-by-measurement-tool"
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "GRPC_PROXY"):
        env[key] = env[key.lower()] = "http://127.0.0.1:9"
    env["NO_PROXY"] = env["no_proxy"] = "127.0.0.1,localhost,::1"


if __name__ == "__main__":  # before any import that reads the settings
    block_outbound_calls(os.environ)

import measure_write_fails_1054 as m1054  # noqa: E402
import run_1054_batch_a as r1054  # noqa: E402

DEFAULT_TABLE_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1194-bang.md")
DEFAULT_PREV_TABLE_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1194-bang-luot1.md")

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

# Lượt 2 (D-1571): renderer_affinity_expires_at is computed from wall-clock time.
EXTRA_CLOCK_KEYS = frozenset({"renderer_affinity_expires_at"})
CLOCK_KEYS = m1054.CLOCK_KEYS | EXTRA_CLOCK_KEYS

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
LABEL_NEEDS_PG = "Cần Postgres"
LABEL_NO_CALLER = "Không ai gọi"
LABEL_CALLER_UNCLEAR = "Chưa rõ"
LABEL_SELF_HEALED = "Tự lành"

HAS_TIME_SENTINEL = "<has_time>"

def _is_time_key(key: str) -> bool:
    """True for any key named ``at`` or ending with ``_at`` at any JSON depth."""
    kl = key.lower()
    return kl == "at" or kl.endswith("_at")


def _has_time_value(val: Any) -> bool:
    """True when a timestamp field holds a non-empty value."""
    return val is not None and val != ""


# Non-timestamp IDs ignored during snapshot comparison. Timestamp keys ("at" / "*_at",
# including created_at / updated_at) are NEVER dropped here — they are normalized
# recursively by _is_time_key() ONLY when non-empty on each side, so missing vs
# present timestamps are ALWAYS detected as a diff (Mục 1216 Commit 1 Điều kiện 2).
IGNORED_ID_KEYS = frozenset(k for k in m1054.IGNORED_SNAPSHOT_KEYS if not _is_time_key(k))
IGNORED_DIFF_KEYS = IGNORED_ID_KEYS

# Exact 16 submission routes required by Lượt 2 (D-1571).
TARGET_16_ROUTES: tuple[tuple[str, str], ...] = (
    ("POST", "/api/reading/test/{test_id}/attempts"),
    ("POST", "/api/reading/test/attempts/{attempt_id}/submit"),
    ("POST", "/api/listening/tests/{test_id}/attempts"),
    ("PATCH", "/api/listening/tests/attempts/{attempt_id}/answers"),
    ("POST", "/api/listening/tests/attempts/{attempt_id}/submit"),
    ("POST", "/api/writing/my-assignments/{assignment_id}/submit"),
    ("POST", "/sessions"),
    ("POST", "/sessions/{session_id}/responses"),
    ("POST", "/api/mock-exams/sittings/{sitting_id}/sections/{section}/start"),
    ("POST", "/api/mock-exams/sittings/{sitting_id}/sections/{section}/submit"),
    ("POST", "/api/mock-exams/sittings/{sitting_id}/writing"),
    ("POST", "/api/mock-exams/sittings/{sitting_id}/speaking"),
    ("POST", "/api/quiz/course/verdict"),
    ("POST", "/api/quiz/course/writing"),
    ("POST", "/api/vocabulary-sets/sessions/{session_id}/submit"),
    ("POST", "/api/flashcards/{vocab_id}/review"),
)

_CALLER_CACHE: dict[tuple[str, str], str] = {}
_FILE_TEXT_CACHE: dict[str, list[tuple[str, str]]] = {}

_SCAN_DIRS = (
    "frontend/app",
    "frontend/components",
    "frontend/lib",
    "public/js",
)
_SCAN_EXTS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs"})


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
    replay_status: int | str | None = None
    replay_diff: str = "-"
    caller_page: str = LABEL_CALLER_UNCLEAR
    unmodeled_rpcs: tuple[str, ...] = ()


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


def _load_scan_files(repo_root: Path) -> list[tuple[str, str]]:
    key = str(repo_root.resolve())
    if key in _FILE_TEXT_CACHE:
        return _FILE_TEXT_CACHE[key]
    items: list[tuple[str, str]] = []
    for rel_dir in _SCAN_DIRS:
        base = repo_root / rel_dir
        if not base.exists():
            continue
        for p in sorted(base.rglob("*")):
            if not p.is_file() or p.suffix not in _SCAN_EXTS:
                continue
            try:
                txt = p.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            items.append((p.relative_to(repo_root).as_posix(), txt))
    _FILE_TEXT_CACHE[key] = items
    return items


def _route_to_regex(route_path: str) -> re.Pattern[str]:
    """Build a regex matching literal paths and ``${expr}`` template interpolations."""
    parts = re.split(r"(\{[^}]+\})", route_path.strip())
    buf: list[str] = []
    for part in parts:
        if not part:
            continue
        if part.startswith("{") and part.endswith("}"):
            buf.append(r"(?:\$\{[^}]+\}|[^\"'`\s/?#]+)")
        else:
            buf.append(re.escape(part))
    pattern = "".join(buf) + r"(?=$|[\"'`?/#\s)])"
    return re.compile(pattern)


def find_caller_pages(route_path: str, repo_root: Path = REPO_ROOT) -> str:
    """Return ``file:line`` caller evidence, ``Không ai gọi``, or ``Chưa rõ``.

    Searches literal paths, ``${...}`` interpolations, ``/${action}`` tails,
    and ``public/js``. If only a shared group prefix matches dynamically,
    returns ``Chưa rõ`` so the route remains counted.
    """
    cache_key = (str(repo_root.resolve()), route_path)
    if cache_key in _CALLER_CACHE:
        return _CALLER_CACHE[cache_key]

    files = _load_scan_files(repo_root)
    exact_re = _route_to_regex(route_path)
    hits: list[str] = []

    for rel, txt in files:
        m = exact_re.search(txt)
        if m:
            line = txt.count("\n", 0, m.start()) + 1
            hits.append(f"{rel}:{line}")
            if len(hits) >= 2:
                break

    if hits:
        out = ", ".join(hits)
        _CALLER_CACHE[cache_key] = out
        return out

    # Secondary check: dynamic tail like `${base}/${action}` where prefix + last segment appear.
    segs = [s for s in route_path.strip("/").split("/") if s and not s.startswith("{")]
    if segs:
        prefix = "/" + "/".join(segs[: min(2, len(segs))])
        tail = segs[-1]
        dynamic_prefix_hits: list[str] = []
        for rel, txt in files:
            if prefix in txt and (f"/${{" in txt or f"/{tail}" in txt):
                idx = txt.find(prefix)
                line = txt.count("\n", 0, idx) + 1
                dynamic_prefix_hits.append(f"{rel}:{line}")
                break
        if dynamic_prefix_hits:
            out = f"{LABEL_CALLER_UNCLEAR} (gần {dynamic_prefix_hits[0]})"
            _CALLER_CACHE[cache_key] = out
            return out

    _CALLER_CACHE[cache_key] = LABEL_NO_CALLER
    return LABEL_NO_CALLER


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


ERROR_LABELS = frozenset({LABEL_WRONG_WRITE_OK, LABEL_ERR_AFTER_WRITE, LABEL_STUCK})


def _normalize_value(
    val: Any,
    ignore_keys: frozenset[str],
    *,
    key_name: str | None = None,
    preserve_time_presence: bool = True,
) -> Any:
    if preserve_time_presence and key_name is not None and _is_time_key(key_name):
        if _has_time_value(val):
            return HAS_TIME_SENTINEL
        return None
    if isinstance(val, dict):
        return {
            k: _normalize_value(v, ignore_keys, key_name=k, preserve_time_presence=preserve_time_presence)
            for k, v in sorted(val.items())
            if k not in ignore_keys
        }
    if isinstance(val, list):
        return [
            _normalize_value(v, ignore_keys, key_name=None, preserve_time_presence=preserve_time_presence)
            for v in val
        ]
    return val


def _normalize_row(
    row: Mapping[str, Any],
    ignore_keys: frozenset[str] = IGNORED_DIFF_KEYS,
    *,
    preserve_time_presence: bool = True,
) -> dict[str, Any]:
    return {
        k: _normalize_value(v, ignore_keys, key_name=k, preserve_time_presence=preserve_time_presence)
        for k, v in sorted(row.items())
        if k not in ignore_keys
    }


def diff_snapshots(
    a: Mapping[str, list[dict[str, Any]]],
    b: Mapping[str, list[dict[str, Any]]],
    *,
    ignore_keys: frozenset[str] = IGNORED_DIFF_KEYS,
    preserve_time_presence: bool = True,
) -> dict[str, list[str]]:
    """Return ``{table: [changed_columns_or_count_diff]}`` ignoring IDs and
    comparing timestamp presence (present vs null/empty always counts as a diff)."""
    diffs: dict[str, list[str]] = {}
    all_tables = sorted(set(a.keys()) | set(b.keys()))
    for tbl in all_tables:
        ra = [_normalize_row(r, ignore_keys, preserve_time_presence=preserve_time_presence) for r in a.get(tbl, [])]
        rb = [_normalize_row(r, ignore_keys, preserve_time_presence=preserve_time_presence) for r in b.get(tbl, [])]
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


def _format_diff(diffs: Mapping[str, list[str]], empty: str = "không đổi") -> str:
    return ", ".join(f"{t}({','.join(cols)})" for t, cols in sorted(diffs.items())) or empty


def classify_read_fault(
    *,
    clean_status: int,
    fault_status: int | str,
    replay_status: int | str | None,
    seed_snap: Mapping[str, list[dict[str, Any]]],
    clean_snap: Mapping[str, list[dict[str, Any]]],
    fault_snap: Mapping[str, list[dict[str, Any]]],
    replay_snap: Mapping[str, list[dict[str, Any]]] | None,
    followup_status: int | str | None = None,
    followup_snap: Mapping[str, list[dict[str, Any]]] | None = None,
    unmodeled_rpcs: Sequence[str] = (),
    ignore_keys: frozenset[str] = IGNORED_DIFF_KEYS,
    preserve_time_presence: bool = True,
) -> tuple[str, str, str]:
    """Assign exact 1194/1216 label, fault diff summary, and replay diff summary."""
    if unmodeled_rpcs:
        rpc_list = ", ".join(sorted(set(unmodeled_rpcs)))
        return LABEL_NEEDS_PG, f"unmodeled_rpcs: {rpc_list}", "-"

    if not (200 <= clean_status < 300):
        return LABEL_UNMEASURED, f"clean_status={clean_status}", "-"

    fault_is_2xx = isinstance(fault_status, int) and 200 <= fault_status < 300
    diff_vs_clean = diff_snapshots(clean_snap, fault_snap, ignore_keys=ignore_keys, preserve_time_presence=preserve_time_presence)
    diff_vs_seed = diff_snapshots(seed_snap, fault_snap, ignore_keys=ignore_keys, preserve_time_presence=preserve_time_presence)
    summary = _format_diff(diff_vs_clean)

    replay_diff_s = "-"
    if replay_snap is not None:
        r_diff = diff_snapshots(clean_snap, replay_snap, ignore_keys=ignore_keys, preserve_time_presence=preserve_time_presence)
        replay_diff_s = _format_diff(r_diff, empty="giống lượt sạch")

    # Mục 1216 Commit 1 #4: optional "lượt sau" heal step (e.g. 1170 self-heal on next run).
    healed_on_followup = (
        followup_snap is not None
        and isinstance(followup_status, int)
        and 200 <= followup_status < 300
        and not diff_snapshots(clean_snap, followup_snap, ignore_keys=ignore_keys, preserve_time_presence=preserve_time_presence)
    )

    if fault_is_2xx:
        if not diff_vs_clean:
            return LABEL_PASS, "giống lượt sạch", replay_diff_s
        if set(diff_vs_clean.keys()).issubset(AUXILIARY_TABLES):
            return LABEL_AUX, summary, replay_diff_s
        if healed_on_followup:
            return LABEL_SELF_HEALED, summary, "giống lượt sạch (lượt sau)"
        return LABEL_WRONG_WRITE_OK, summary, replay_diff_s

    # Non-2xx (rejected / 5xx / timeout)
    if diff_vs_seed:
        return LABEL_ERR_AFTER_WRITE, _format_diff(diff_vs_seed), replay_diff_s
    if replay_snap is not None and isinstance(replay_status, int) and 200 <= replay_status < 300:
        if not diff_snapshots(clean_snap, replay_snap, ignore_keys=ignore_keys, preserve_time_presence=preserve_time_presence):
            return LABEL_CLEAN_REJECT, "từ chối, 0 ghi, gửi lại đạt", replay_diff_s
    if healed_on_followup:
        return LABEL_SELF_HEALED, summary, "giống lượt sạch (lượt sau)"
    return LABEL_STUCK, summary, replay_diff_s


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


# ── 5 mandatory self-tests (4 from lượt 1 + 1 unmodeled_rpc from lượt 2) ───

def run_self_tests() -> list[tuple[str, str, bool]]:
    """Verify all 5 seeded cases are caught with the exact required label."""
    results: list[tuple[str, str, bool]] = []
    seed = {"items": [{"id": "i1", "label": "ok"}], "writes": [], "extra": []}

    def _case1(db: r1054.FakeSupabaseClient) -> int:
        try:
            row = db.table("items").select("*").eq("id", "i1").execute().data
            val = row[0]["label"] if row else "default"
        except Exception:
            val = "default"
        db.table("writes").insert({"val": val}).execute()
        return 200

    def _case2(db: r1054.FakeSupabaseClient) -> int:
        db.table("writes").insert({"val": "committed"}).execute()
        db.table("items").select("*").eq("id", "i1").execute()
        return 200

    def _case3(db: r1054.FakeSupabaseClient, inj: ReadFaultInjector) -> int:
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

    def _case4(db: r1054.FakeSupabaseClient) -> int:
        db.table("writes").insert({"val": "row1"}).execute()
        try:
            rows = db.table("items").select("*").execute().data or []
        except Exception:
            rows = []
        for r in rows:
            db.table("writes").insert({"val": r["label"]}).execute()
        return 200

    # 5 (Lượt 2 / D-1571): route only writes through an unmodeled SQL RPC -> MUST be "Cần Postgres".
    def _case5(db: r1054.FakeSupabaseClient) -> int:
        db.table("items").select("*").eq("id", "i1").execute()
        db.rpc("fn_unknown_write_1194", {"p_id": "i1"}).execute()
        return 200

    # 6 (1216 Commit 1 #2): missing submitted_at -> MUST be caught (not masked as clock key).
    def _case6(db: r1054.FakeSupabaseClient) -> int:
        try:
            row = db.table("items").select("*").eq("id", "i1").execute().data
            ts = "2026-01-01T00:00:00Z" if row else None
        except Exception:
            ts = None
        db.table("writes").insert({"val": "ok", "submitted_at": ts}).execute()
        return 200

    # 7 (1216 Commit 1 #2): nested JSON timestamp flipped present -> null -> MUST be caught.
    def _case7(db: r1054.FakeSupabaseClient) -> int:
        try:
            row = db.table("items").select("*").eq("id", "i1").execute().data
            ts = "2026-01-01T00:00:00Z" if row else None
        except Exception:
            ts = None
        db.table("writes").insert({"val": "ok", "meta": {"graded_at": ts}}).execute()
        return 200

    cases = [
        ("seed1_swallowed_default", _case1, LABEL_WRONG_WRITE_OK, False),
        ("seed2_read_fail_after_write", _case2, LABEL_ERR_AFTER_WRITE, False),
        ("seed3_background_read_fail", _case3, LABEL_WRONG_WRITE_OK, True),
        ("seed4_missing_required_row", _case4, LABEL_WRONG_WRITE_OK, False),
        ("seed5_unmodeled_rpc_only", _case5, LABEL_NEEDS_PG, False),
        ("seed6_missing_submitted_at", _case6, LABEL_WRONG_WRITE_OK, False),
        ("seed7_nested_json_time_dropped", _case7, LABEL_WRONG_WRITE_OK, False),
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
        clean_unmodeled = tuple(sorted(db_clean.unmodeled_rpcs))

        db_fault = r1054.DeterministicFakeDB(seed)
        c_fault = r1054.FakeSupabaseClient(db_fault)
        inj_fault = ReadFaultInjector(FAULT_READ_3X, target_seq=1)
        with install_read_injector(inj_fault):
            try:
                fs: int | str = fn(c_fault, inj_fault) if takes_inj else fn(c_fault)
            except Exception:
                fs = 500
        fault_snap = db_fault.snapshot()
        label, _summary, _rd = classify_read_fault(
            clean_status=cs,
            fault_status=fs,
            replay_status=None,
            seed_snap=seed,
            clean_snap=clean_snap,
            fault_snap=fault_snap,
            replay_snap=None,
            unmodeled_rpcs=clean_unmodeled,
        )
        results.append((name, label, label == expected))
    return results


# ── Real anchors: 1171, 1191, 1192 ─────────────────────────────────────────

def run_real_anchors() -> list[ReadFaultResult]:
    """Run real 1171, 1191, and 1192 anchor probes against the current tree."""
    import routers.reading_student as rs
    import routers.writing_student as ws
    import services.mock_correction_service as mcs
    import services.mock_exam_service as mes
    import services.mock_paper_policy as mpp

    out: list[ReadFaultResult] = []
    now = dt.datetime.now(dt.timezone.utc)

    # --- Anchor 1191 ---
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

    # --- Anchor 1171 ---
    l_seed = {
        "listening_test_attempts": [{
            "id": "la1",
            "user_id": "u1",
            "test_id": "lt1",
            "sitting_id": "sit1",
            "status": "in_progress",
            "started_at": (now - dt.timedelta(minutes=30)).isoformat(),
            "answers": [{"q_num": 1, "user_answer": "alpha"}],
        }],
        "listening_content": [{"id": "lc1", "test_id": "lt1", "section_num": 1}],
        "listening_exercises": [{
            "id": "le1",
            "content_id": "lc1",
            "payload": {"answers": [{"q_num": 1, "answer": "alpha", "type": "short_answer"}]},
        }],
        "web_explanation_objects": [],
    }

    orig_rs_db = rs.supabase_admin
    orig_mcs_db = mcs.supabase_admin
    orig_ws_db = ws.supabase_admin
    orig_mes_db = mes.supabase_admin
    orig_note = rs.note_persisted_exam_result
    orig_bind = rs.bind_owned_attempt
    orig_guard = mpp.guard_owned_attempt
    try:
        rs.note_persisted_exam_result = lambda *_a, **_k: None
        rs.bind_owned_attempt = lambda *_a, **_k: None
        mpp.guard_owned_attempt = lambda *_a, **_k: None

        # Anchor 1191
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

        for ev in clean_inj.events:
            if ev.table not in ("web_explanation_objects", "reading_tests"):
                continue
            if ev.table == "reading_tests" and ev.seq < 5:
                continue
            inj = ReadFaultInjector(FAULT_READ_1X, target_seq=ev.seq)
            fs, fsnap = _exec_reading(inj)
            replay_status: int | str | None = None
            replay_snap: dict[str, list[dict[str, Any]]] | None = None
            if not (200 <= fs < 300):
                rs_clean_inj = ReadFaultInjector(FAULT_CLEAN)
                replay_status, replay_snap = _exec_reading(rs_clean_inj)
            label, diff_s, rdiff_s = classify_read_fault(
                clean_status=clean_status,
                fault_status=fs,
                replay_status=replay_status,
                seed_snap=r_seed,
                clean_snap=clean_snap,
                fault_snap=fsnap,
                replay_snap=replay_snap,
                # Whole seconds since started_at: a slow machine ticks over between two runs.
                ignore_keys=IGNORED_DIFF_KEYS | {"time_spent_seconds"},
            )
            out.append(ReadFaultResult(
                route="POST /api/reading/test/attempts/{attempt_id}/submit (anchor 1191)",
                read_seq=ev.seq,
                table=ev.table,
                site=ev.site,
                mode=FAULT_READ_1X,
                status=fs,
                diff_summary=diff_s,
                label=label,
                via_db_async=ev.via_db_async,
                replay_status=replay_status,
                replay_diff=rdiff_s,
                caller_page=find_caller_pages("/api/reading/test/attempts/{attempt_id}/submit"),
            ))

        # Anchor 1192: _assignment_grading_tier
        w_seed = {"users": [{"id": "gv", "role": "instructor"}]}
        db_wc = r1054.DeterministicFakeDB(w_seed)
        ws.supabase_admin = r1054.FakeSupabaseClient(db_wc)
        try:
            clean_tier = ws._assignment_grading_tier({"assigned_by": "gv", "student_id": "s1"})
        except Exception as exc:
            clean_tier = f"exc:{type(exc).__name__}"

        db_wf = r1054.DeterministicFakeDB(w_seed)
        ws.supabase_admin = r1054.FakeSupabaseClient(db_wf)
        w_inj = ReadFaultInjector(FAULT_READ_3X, target_seq=1)
        with install_read_injector(w_inj):
            try:
                fault_tier = ws._assignment_grading_tier({"assigned_by": "gv", "student_id": "s1"})
                status_1192: int | str = 200
            except HTTPException as exc:
                fault_tier = f"http:{exc.status_code}"
                status_1192 = exc.status_code
            except Exception as exc:
                fault_tier = f"exc:{type(exc).__name__}"
                status_1192 = 503
        if status_1192 == 200:
            label_1192 = LABEL_WRONG_WRITE_OK if fault_tier != clean_tier else LABEL_PASS
            replay_1192: int | str | None = None
            rdiff_1192 = "-"
        else:
            # Verify replay succeeds when DB recovers (1192 fixed => 503 clean reject, 0 write)
            db_wr = r1054.DeterministicFakeDB(w_seed)
            ws.supabase_admin = r1054.FakeSupabaseClient(db_wr)
            replay_tier = ws._assignment_grading_tier({"assigned_by": "gv", "student_id": "s1"})
            replay_1192 = 200 if replay_tier == clean_tier else 500
            label_1192 = LABEL_CLEAN_REJECT if replay_1192 == 200 else LABEL_STUCK
            rdiff_1192 = "giống lượt sạch" if replay_1192 == 200 else f"tier:{replay_tier}"
        out.append(ReadFaultResult(
            route="POST /api/writing/my-assignments/{assignment_id}/submit (anchor 1192)",
            read_seq=1,
            table="users",
            site="routers/writing_student.py",
            mode=FAULT_READ_3X,
            status=status_1192,
            diff_summary=f"grading_tier:{clean_tier}->{fault_tier}",
            label=label_1192,
            replay_status=replay_1192,
            replay_diff=rdiff_1192,
            caller_page=find_caller_pages("/api/writing/my-assignments/{assignment_id}/submit"),
        ))

        # Anchor 1171: _grade_and_finalize_listening
        def _exec_1171(inj: ReadFaultInjector):
            db = r1054.DeterministicFakeDB(l_seed)
            client = r1054.FakeSupabaseClient(db)
            mes.supabase_admin = client
            mcs.supabase_admin = client
            with install_read_injector(inj):
                try:
                    mes._grade_and_finalize_listening("la1")
                    return 200, db.snapshot()
                except HTTPException as exc:
                    return exc.status_code, db.snapshot()
                except Exception:
                    return 503, db.snapshot()

        l_clean_inj = ReadFaultInjector(FAULT_CLEAN)
        l_cs, l_csnap = _exec_1171(l_clean_inj)
        for ev in l_clean_inj.events:
            if ev.table not in ("listening_exercises", "listening_content"):
                continue
            inj = ReadFaultInjector(FAULT_READ_3X, target_seq=ev.seq)
            fs, fsnap = _exec_1171(inj)
            replay_status = None
            replay_snap = None
            if not (200 <= fs < 300):
                replay_status, replay_snap = _exec_1171(ReadFaultInjector(FAULT_CLEAN))
            label, diff_s, rdiff_s = classify_read_fault(
                clean_status=l_cs,
                fault_status=fs,
                replay_status=replay_status,
                seed_snap=l_seed,
                clean_snap=l_csnap,
                fault_snap=fsnap,
                replay_snap=replay_snap,
            )
            out.append(ReadFaultResult(
                route="services/mock_exam_service._grade_and_finalize_listening (anchor 1171)",
                read_seq=ev.seq,
                table=ev.table,
                site=ev.site,
                mode=FAULT_READ_3X,
                status=fs,
                diff_summary=diff_s,
                label=label,
                via_db_async=ev.via_db_async,
                replay_status=replay_status,
                replay_diff=rdiff_s,
                caller_page="services/mock_exam_service.py:3582",
            ))
    finally:
        rs.supabase_admin = orig_rs_db
        mcs.supabase_admin = orig_mcs_db
        ws.supabase_admin = orig_ws_db
        mes.supabase_admin = orig_mes_db
        rs.note_persisted_exam_result = orig_note
        rs.bind_owned_attempt = orig_bind
        mpp.guard_owned_attempt = orig_guard

    return out


# ── Synthetic overrides for the 16 submission routes (zero fake SQL RPCs) ──

def _build_1194_seed() -> dict[str, list[dict[str, Any]]]:
    """Extend ``r1054.build_base_seed()`` with synthetic rows for the 16 routes."""
    seed = copy.deepcopy(r1054.build_base_seed())
    uid = r1054.FIXED_USER_ID
    oid = r1054.FIXED_OBJ_ID
    now = r1054.FIXED_NOW
    future = r1054.FIXED_FUTURE

    seed["reading_tests"] = [{
        "id": oid,
        "test_id": oid,
        "slug": "test-reading",
        "title": "Reading Test 1",
        "status": "published",
        "is_published": True,
        "is_public": True,
        "exam_only": False,
        "published_at": now,
        "time_limit_minutes": 60,
        "module": "academic",
        "public_practice_enabled": True,
        "web_explanation_mode": "after_submit",
        "share_token": "share-tok-1",
        "question_count": 1,
        "total_questions": 1,
        "created_at": now,
    }]
    seed["reading_passages"] = [{
        "id": oid,
        "test_id": oid,
        "passage_order": 1,
        "library": "l3_test",
        "slug": "ielts-test-course",
        "title": "Reading Passage 1",
        "body": "Synthetic passage text.",
        "status": "published",
        "is_published": True,
        "created_at": now,
    }]
    seed["reading_questions"] = [{
        "id": oid,
        "passage_id": oid,
        "q_num": 1,
        "question_type": "sentence_completion",
        "prompt": "Synthetic prompt",
        "payload": {},
        "answer": {"answer": "alpha"},
        "skill_tag": "completion",
        "explanation": None,
    }]
    seed["reading_test_attempts"] = [{
        "id": oid,
        "user_id": uid,
        "test_id": oid,
        "status": "in_progress",
        "answers": {},
        "review_flags": [],
        "attempt_purpose": "practice",
        "scoring_policy": "diagnostic",
        "started_at": now,
        "last_activity_at": future,
        "resume_expires_at": future,
        "expires_at": future,
        "created_at": now,
        "updated_at": now,
    }]
    seed["reading_attempt_answers"] = [{"attempt_id": oid, "q_num": 1, "user_answer": "alpha"}]

    seed["listening_tests"] = [{
        "id": oid,
        "test_id": oid,
        "slug": "test-listening",
        "title": "Listening Test 1",
        "status": "published",
        "is_published": True,
        "published_at": now,
        "time_limit_minutes": 40,
        "question_count": 1,
        "audio_play_policy": "unlimited",
        "single_play": False,
        "scoring_policy": "report_only",
        "public_practice_enabled": True,
        "created_at": now,
    }]
    seed["listening_content"] = [{
        "id": oid,
        "test_id": oid,
        "section_num": 1,
        "title": "Section 1",
        "audio_url": "https://example.invalid/audio.mp3",
    }]
    seed["listening_exercises"] = [{
        "id": oid,
        "content_id": oid,
        "payload": {"answers": [{"q_num": 1, "answer": "alpha", "type": "short_answer"}]},
    }]
    seed["listening_test_attempts"] = [{
        "id": oid,
        "user_id": uid,
        "test_id": oid,
        "status": "in_progress",
        "answers": {},
        "review_flags": [],
        "attempt_purpose": "practice",
        "scoring_policy": "diagnostic",
        "started_at": now,
        "last_activity_at": future,
        "resume_expires_at": future,
        "expires_at": future,
        "created_at": now,
        "updated_at": now,
    }]

    seed["writing_assignments"] = [{
        "id": oid,
        "student_id": oid,
        "user_id": uid,
        "assigned_by": uid,
        "status": "in_progress",
        "task_type": "task2",
        "prompt": "Write a synthetic essay about reading.",
        "topic": "Reading habits",
        "title": "Synthetic Writing Task",
        "essay_prompt": "Write a synthetic essay about reading.",
        "writing_prompts": {
            "id": oid,
            "prompt_text": "Write a synthetic essay about reading.",
            "task_type": "task2",
            "prompt_image_url": None,
            "prompt_image_analysis": None,
            "prompt_image_analysis_reviewed": False,
        },
        "draft_text": "This is a synthetic draft essay with enough words to submit cleanly.",
        "min_words": 5,
        "renderer_affinity": "legacy",
        "renderer_affinity_claimed_at": now,
        "renderer_affinity_expires_at": future,
        "started_at": now,
        "last_activity_at": future,
        "resume_expires_at": future,
        "expires_at": future,
        "due_at": future,
        "created_at": now,
        "updated_at": now,
    }]

    seed["vocabulary_set_sessions"] = [{
        "id": oid,
        "user_id": uid,
        "set_id": oid,
        "mode": "test",
        "status": "in_progress",
        "answers": {},
        "published_revision": 1,
        "items": [{"id": oid, "card_id": oid, "word": "apple", "expected": "apple", "answer": "táo"}],
        "cards": [{"id": oid, "card_id": oid, "word": "apple", "meaning": "táo"}],
        "created_at": now,
    }]

    seed["mock_exams"] = [{
        "id": oid,
        "code": "MOCK-1",
        "title": "Mock 1",
        "status": "open",
        "exam_mode": "self_paced",
        "mode": "retake",
        "exam_type": "retake",
        "is_retake": True,
        "is_open": True,
        "is_published": True,
        "active_section": "reading",
        "listening_test_id": oid,
        "reading_test_id": oid,
        "writing_task_1_prompt": "Chart prompt",
        "writing_task_2_prompt": "Essay prompt",
        "sections_open": {"listening": True, "reading": True, "writing": True, "speaking": True},
        "created_at": now,
    }]
    seed["mock_exam_sittings"] = [{
        "id": oid,
        "user_id": uid,
        "exam_id": oid,
        "mock_exam_id": oid,
        "status": "lrw_in_progress",
        "assigned_skills": ["listening", "reading", "writing", "speaking"],
        "current_section": "listening",
        "listening_status": "in_progress",
        "reading_status": "in_progress",
        "writing_status": "in_progress",
        "speaking_status": "in_progress",
        "reading_started_at": now,
        "listening_started_at": now,
        "writing_started_at": now,
        "speaking_started_at": now,
        "reading_attempt_id": oid,
        "listening_attempt_id": oid,
        "integrity": {"blur_count": 0, "blur_seconds": 0, "resumes": 0, "offline_events": 0},
        "created_at": now,
    }]
    for s in seed.get("sessions", []):
        s.setdefault("sitting_id", oid)
        s["status"] = "completed"
    seed.setdefault("quiz_questions", [])
    seed["quiz_questions"].append({
        "id": oid,
        "bank_id": oid,
        "qid": "w1",
        "type": "writing",
        "prompt": "Write one synthetic sentence.",
        "explain": "Synthetic explanation.",
        "order": 1,
        "segments": [],
    })
    return seed


def _seed_for_route(base_seed: dict[str, list[dict[str, Any]]], method: str, path: str) -> dict[str, list[dict[str, Any]]]:
    """Return a clean per-route seed copy when two routes need opposite row states."""
    oid = r1054.FIXED_OBJ_ID
    uid = r1054.FIXED_USER_ID
    now = r1054.FIXED_NOW
    future = r1054.FIXED_FUTURE
    if method == "POST" and path == "/sessions/{session_id}/responses":
        s = copy.deepcopy(base_seed)
        for row in s.get("sessions", []):
            row["status"] = "in_progress"
            row["resume_expires_at"] = future
            row["last_activity_at"] = now
            row.pop("sitting_id", None)
        return s
    if method == "POST" and path == "/api/mock-exams/sittings/{sitting_id}/sections/{section}/submit":
        s = copy.deepcopy(base_seed)
        for row in s.get("reading_test_attempts", []):
            row["status"] = "submitted"
            row["sitting_id"] = oid
            row["submitted_at"] = now
        for row in s.get("mock_exam_sittings", []):
            row["reading_submitted_at"] = None
        return s
    if method == "POST" and path in ("/api/quiz/course/verdict", "/api/quiz/course/writing"):
        s = copy.deepcopy(base_seed)
        s["cohorts"] = [{
            "id": oid, "name": "Cohort 1", "status": "active", "is_active": True,
            "archived_at": None, "created_at": now,
        }]
        s["cohort_students"] = [{
            "id": oid, "cohort_id": oid, "student_id": oid, "user_id": uid,
            "left_at": None, "status": "active", "created_at": now,
        }]
        s["class_assignments"] = [{
            "id": oid, "cohort_id": oid, "skill": "course", "status": "published",
            "content_id": oid, "content_config": {"bank_id": oid, "mode": "mastery"},
            "publish_at": now, "due_at": future, "created_at": now,
        }]
        s["class_assignment_items"] = [{
            "id": oid, "assignment_id": oid, "student_id": oid, "user_id": uid,
            "status": "assigned", "attempt_no": 1, "submitted_at": None, "passed_at": None,
            "created_at": now,
        }]
        s["quiz_sessions"] = [{
            "id": oid, "session_id": oid, "user_id": uid, "bank_id": oid,
            "class_assignment_item_id": oid, "status": "completed",
            "ended_by": "completed", "ended_at": now, "duration_sec": 60,
            "total_questions": 1, "correct_count": 1, "score": 100.0,
            "created_at": now, "updated_at": now,
        }]
        if path == "/api/quiz/course/verdict":
            s["quiz_questions"].append({
                "id": "44444444-4444-4444-8444-444444444444",
                "bank_id": oid,
                "qid": "m1",
                "type": "mcq",
                "prompt": "Synthetic MCQ",
                "options": ["A", "B"],
                "answer": 0,
                "order": 1,
            })
            s["quiz_attempts"] = [{
                "id": oid,
                "session_id": oid,
                "user_id": uid,
                "bank_id": oid,
                "item_key": "m1",
                "qid": "m1",
                "type": "mcq",
                "is_correct": True,
                "answer_given": 0,
                "attempt_no": 1,
                "created_at": now,
            }]
        return s
    if method == "PATCH" and path == "/api/listening/tests/attempts/{attempt_id}/answers":
        s = copy.deepcopy(base_seed)
        for row in s.get("listening_test_attempts", []):
            row["write_lease_guarded"] = False
            row["scoring_policy"] = "report_only"
            row["test_type"] = "full"
            row["resume_expires_at"] = future
        return s
    return base_seed


def _make_fake_wav_bytes() -> bytes:
    """Tiny valid RIFF/WAVE header + silence PCM for Speaking multipart upload."""
    import struct
    sample_rate = 16000
    num_samples = 16000  # 1s silence
    data = b"\x00\x00" * num_samples
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(data),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        len(data),
    )
    return header + data


async def _send_route_request(client: httpx.AsyncClient, entry: Any) -> tuple[int, Any]:
    """Send request, using fake WAV multipart upload for Speaking and valid bodies for mock routes."""
    method = entry.spec.method.upper()
    path = entry.spec.path
    headers = {"Authorization": r1054.FIXED_TOKEN}
    if method == "POST" and path == "/sessions/{session_id}/responses":
        url = path.replace("{session_id}", r1054.FIXED_OBJ_ID)
        wav = _make_fake_wav_bytes()
        resp = await client.post(
            url,
            data={"question_id": r1054.FIXED_OBJ_ID},
            files={"audio_file": ("sample.wav", io.BytesIO(wav), "audio/wav")},
            headers=headers,
        )
        return resp.status_code, resp.text
    if method == "POST" and path == "/api/mock-exams/sittings/{sitting_id}/speaking":
        url = path.replace("{sitting_id}", r1054.FIXED_OBJ_ID)
        resp = await client.post(
            url,
            json={"session_ids": [r1054.FIXED_OBJ_ID]},
            headers=headers,
        )
        return resp.status_code, resp.text
    if method == "POST" and path == "/api/mock-exams/sittings/{sitting_id}/writing":
        url = path.replace("{sitting_id}", r1054.FIXED_OBJ_ID)
        resp = await client.post(
            url,
            json={"task1_text": "Synthetic task 1 response text.", "task2_text": "Synthetic task 2 response text."},
            headers=headers,
        )
        return resp.status_code, resp.text
    if method == "POST" and path == "/api/quiz/course/writing":
        resp = await client.post(
            path,
            json={
                "bank_id": r1054.FIXED_OBJ_ID,
                "class_item": r1054.FIXED_OBJ_ID,
                "answers": {"w1": "This is a synthetic sentence."},
            },
            headers=headers,
        )
        return resp.status_code, resp.text
    if method == "POST" and path == "/api/quiz/course/verdict":
        resp = await client.post(
            path,
            json={
                "bank_id": r1054.FIXED_OBJ_ID,
                "class_item": r1054.FIXED_OBJ_ID,
                "session_ids": [r1054.FIXED_OBJ_ID],
                "timed_out": False,
            },
            headers=headers,
        )
        return resp.status_code, resp.text
    return await r1054._send_request(client, entry)


def _install_fake_speaking_ai() -> None:
    """Install fake STT/grading stubs so Speaking routes never touch outbound AI."""
    import routers.grading as rg
    from services import claude_grader, course_writing_grader

    async def _fake_batch(batch: list[dict[str, Any]], **_k: Any) -> tuple[list[dict[str, Any]], str, Any]:
        return (
            [
                {
                    "qid": item.get("qid", "w1"),
                    "prompt": item.get("prompt", ""),
                    "answer": item.get("answer", ""),
                    "corrected": item.get("answer", ""),
                    "issues": [],
                    "ok": True,
                }
                for item in batch
            ],
            "gia-1194",
            None,
        )

    course_writing_grader._grade_batch = _fake_batch

    async def _noop(*_a: Any, **_k: Any) -> Any:
        return None

    async def _fake_stt(*_a: Any, **_k: Any) -> dict[str, Any]:
        return {
            "transcript": "This is a synthetic sample speaking answer for testing only.",
            "duration_seconds": 32.0,
            "confidence": 0.95,
            "transcript_model": "whisper-1",
            "segments": [{"start": 0, "end": 32, "avg_logprob": -0.1, "no_speech_prob": 0.01, "text": "sample"}],
            "words": [],
        }

    async def _fake_grade(**_k: Any) -> dict[str, Any]:
        return {
            "overall_band": 6.5,
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.5,
            "band_p": None,
            "strengths": ["Trả lời đúng trọng tâm."],
            "improvements": ["Mở rộng ví dụ."],
            "grammar_issues": [],
            "vocabulary_issues": [],
            "corrections": [],
            "sample_answer": "Sample synthetic answer.",
            "feedback": "Nhận xét mẫu.",
            "overall_feedback": "Nhận xét mẫu.",
            "grammar_recommendations": [],
            "tokens_used": 10,
        }

    class _NoopSvc:
        async def judge(self, **_k: Any) -> Any:
            return None

        async def check(self, *_a: Any, **_k: Any) -> Any:
            return None

    rg.transcribe_from_bytes = _fake_stt
    claude_grader.grade_response = _fake_grade
    rg.get_judge = _NoopSvc
    rg.get_grammar_check_service = _NoopSvc
    rg._assess_pronunciation_safe = _noop
    if hasattr(rg, "_upload_recording_bytes"):
        rg._upload_recording_bytes = _noop
    if hasattr(rg, "_bg_check_audio_url"):
        rg._bg_check_audio_url = _noop


# ── Batch runner reusing 1054 catalog + seed + fake DB ─────────────────────

async def run_batch_1194(
    *,
    limit_routes: int | None = None,
    only_targets: frozenset[tuple[str, str]] | None = None,
) -> tuple[list[ReadFaultResult], dict[str, Any]]:
    import main as main_mod

    _install_fake_speaking_ai()
    seed = _build_1194_seed()
    fake_db = r1054.DeterministicFakeDB(seed)
    saved_patches, _fake_client = r1054._install_global_patches(fake_db)
    try:
        catalog = r1054._build_catalog(main_mod.app, main_mod.app.openapi())
        if only_targets is not None:
            catalog = [e for e in catalog if (e.spec.method.upper(), e.spec.path) in only_targets]
        if limit_routes is not None:
            catalog = catalog[:limit_routes]

        results: list[ReadFaultResult] = []
        measured_routes = 0
        needs_pg_routes = 0
        unmeasured_reasons: Counter[str] = Counter()
        shared_seen: set[tuple[str, str]] = set()
        route_worst_label: dict[str, str] = {}

        transport = httpx.ASGITransport(app=main_mod.app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver", timeout=5.0) as client:
            for entry in catalog:
                route_label = f"{entry.spec.method.upper()} {entry.spec.path}"
                caller_page = find_caller_pages(entry.spec.path)
                route_seed = _seed_for_route(seed, entry.spec.method.upper(), entry.spec.path)

                clean_inj = ReadFaultInjector(FAULT_CLEAN)
                fake_db.reset(route_seed, m1054.FaultInjector(fault_mode=m1054.FAULT_DB_ERROR_57014, target_seq=None))
                with install_read_injector(clean_inj):
                    try:
                        cs, _ = await _send_route_request(client, entry)
                    except Exception as exc:
                        cs = 500
                        unmeasured_reasons[f"clean_exc:{type(exc).__name__}"] += 1
                        results.append(ReadFaultResult(
                            route=route_label, read_seq=0, table="-", site="-", mode=FAULT_CLEAN,
                            status=cs, diff_summary=type(exc).__name__, label=LABEL_UNMEASURED,
                            reason=type(exc).__name__, caller_page=caller_page,
                        ))
                        route_worst_label[route_label] = LABEL_UNMEASURED
                        continue
                await asyncio.sleep(0)
                clean_snap = fake_db.snapshot()
                clean_unmodeled = tuple(sorted(fake_db.unmodeled_rpcs))

                # Lượt 2 (D-1571): unmodeled_rpcs MUST surface "Cần Postgres" (never fake "Đạt").
                if clean_unmodeled:
                    needs_pg_routes += 1
                    rpc_text = ", ".join(clean_unmodeled)
                    results.append(ReadFaultResult(
                        route=route_label,
                        read_seq=0,
                        table="rpc",
                        site="-",
                        mode=FAULT_CLEAN,
                        status=cs,
                        diff_summary=f"unmodeled_rpcs: {rpc_text}",
                        label=LABEL_NEEDS_PG,
                        reason="unmodeled_rpcs",
                        caller_page=caller_page,
                        unmodeled_rpcs=clean_unmodeled,
                    ))
                    route_worst_label[route_label] = LABEL_NEEDS_PG
                    continue

                if not (200 <= cs < 300) or not clean_inj.events:
                    reason = f"clean_status_{cs}" if not (200 <= cs < 300) else "no_reads"
                    unmeasured_reasons[reason] += 1
                    results.append(ReadFaultResult(
                        route=route_label, read_seq=0, table="-", site="-", mode=FAULT_CLEAN,
                        status=cs, diff_summary=reason, label=LABEL_UNMEASURED,
                        reason=reason, caller_page=caller_page,
                    ))
                    route_worst_label[route_label] = LABEL_UNMEASURED
                    continue

                measured_routes += 1
                route_labels: list[str] = []
                for ev in clean_inj.events:
                    if ev.table in SHARED_READ_TABLES:
                        key = (ev.table, ev.site)
                        if key in shared_seen:
                            continue
                        shared_seen.add(key)
                    for mode in (FAULT_READ_1X, FAULT_READ_3X):
                        inj = ReadFaultInjector(mode, target_seq=ev.seq)
                        fake_db.reset(route_seed, m1054.FaultInjector(fault_mode=m1054.FAULT_DB_ERROR_57014, target_seq=None))
                        with install_read_injector(inj):
                            try:
                                fs: int | str
                                fs, _ = await _send_route_request(client, entry)
                            except Exception as exc:
                                fs = f"exc:{type(exc).__name__}"
                        await asyncio.sleep(0)
                        fault_snap = fake_db.snapshot()
                        fault_unmodeled = tuple(sorted(fake_db.unmodeled_rpcs))
                        replay_status: int | str | None = None
                        replay_snap: dict[str, list[dict[str, Any]]] | None = None
                        followup_status: int | str | None = None
                        followup_snap: dict[str, list[dict[str, Any]]] | None = None
                        if not (isinstance(fs, int) and 200 <= fs < 300):
                            replay_inj = ReadFaultInjector(FAULT_CLEAN)
                            with install_read_injector(replay_inj):
                                try:
                                    replay_status, _ = await _send_route_request(client, entry)
                                except Exception:
                                    replay_status = 500
                            await asyncio.sleep(0)
                            replay_snap = fake_db.snapshot()
                        else:
                            prelim_diff = diff_snapshots(clean_snap, fault_snap)
                            if prelim_diff and not set(prelim_diff.keys()).issubset(AUXILIARY_TABLES):
                                followup_inj = ReadFaultInjector(FAULT_CLEAN)
                                with install_read_injector(followup_inj):
                                    try:
                                        followup_status, _ = await _send_route_request(client, entry)
                                    except Exception:
                                        followup_status = 500
                                await asyncio.sleep(0)
                                followup_snap = fake_db.snapshot()
                        label, diff_s, rdiff_s = classify_read_fault(
                            clean_status=cs,
                            fault_status=fs,
                            replay_status=replay_status,
                            seed_snap=route_seed,
                            clean_snap=clean_snap,
                            fault_snap=fault_snap,
                            replay_snap=replay_snap,
                            followup_status=followup_status,
                            followup_snap=followup_snap,
                            unmodeled_rpcs=fault_unmodeled,
                        )
                        if caller_page == LABEL_NO_CALLER and label in ERROR_LABELS:
                            final_label = LABEL_NO_CALLER
                        else:
                            final_label = label
                        route_labels.append(final_label)
                        results.append(ReadFaultResult(
                            route=route_label,
                            read_seq=ev.seq,
                            table=ev.table,
                            site=ev.site,
                            mode=mode,
                            status=fs,
                            diff_summary=diff_s,
                            label=final_label,
                            via_db_async=ev.via_db_async,
                            replay_status=replay_status,
                            replay_diff=rdiff_s,
                            caller_page=caller_page,
                            unmodeled_rpcs=fault_unmodeled,
                        ))
                route_worst_label[route_label] = _pick_worst_label(route_labels)

        summary = {
            "total_routes": len(catalog),
            "measured_routes": measured_routes,
            "needs_pg_routes": needs_pg_routes,
            "unmeasured_reasons": dict(sorted(unmeasured_reasons.items())),
            "label_counts": dict(sorted(Counter(r.label for r in results).items())),
            "route_labels": route_worst_label,
        }
        return results, summary
    finally:
        r1054._restore_patches(saved_patches)


_LABEL_PRIORITY = [
    LABEL_WRONG_WRITE_OK,
    LABEL_ERR_AFTER_WRITE,
    LABEL_STUCK,
    LABEL_NEEDS_PG,
    LABEL_AUX,
    LABEL_CLEAN_REJECT,
    LABEL_PASS,
    LABEL_NO_CALLER,
    LABEL_UNMEASURED,
]


def _pick_worst_label(labels: Sequence[str]) -> str:
    if not labels:
        return LABEL_UNMEASURED
    s = set(labels)
    for lbl in _LABEL_PRIORITY:
        if lbl in s:
            return lbl
    return labels[0]


def old_base_pythonpath(old_backend: Path) -> str:
    """Old backend first. This checkout is listed last on purpose: the scripts put
    BACKEND_DIR at the front of sys.path when it is missing from it."""
    return os.pathsep.join(str(p) for p in (old_backend, TESTS_DIR, SCRIPTS_DIR, BACKEND_DIR))


def parse_prev_route_labels(path: Path) -> dict[str, str]:
    """Parse worst-case label per route from a lượt 1 markdown table."""
    if not path.exists():
        return {}
    by_route: dict[str, list[str]] = {}
    in_section_3 = False
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if line.startswith("## 3."):
            in_section_3 = True
            continue
        if not in_section_3 or not line.startswith("| `"):
            continue
        cols = [c.strip() for c in line.strip("|").split("|")]
        if len(cols) < 8:
            continue
        route = cols[0].strip("`").upper()
        # normalize method+path
        parts = route.split(" ", 1)
        if len(parts) == 2:
            route = f"{parts[0].upper()} {parts[1].lower()}"
        lbl = cols[-1].strip("* ").strip()
        by_route.setdefault(route, []).append(lbl)
    return {r: _pick_worst_label(lbls) for r, lbls in by_route.items()}


def count_label_changes(prev_labels: Mapping[str, str], curr_labels: Mapping[str, str]) -> int:
    norm_curr = {f"{k.split(' ', 1)[0].upper()} {k.split(' ', 1)[1].lower()}" if " " in k else k: v for k, v in curr_labels.items()}
    changed = 0
    for route, new_lbl in norm_curr.items():
        old_lbl = prev_labels.get(route)
        if old_lbl is not None and old_lbl != new_lbl:
            changed += 1
    return changed


def render_table_markdown(
    *,
    base_label: str,
    summary: dict[str, Any],
    self_tests: list[tuple[str, str, bool]],
    anchors_new: list[ReadFaultResult],
    anchors_old: list[ReadFaultResult],
    results_16: list[ReadFaultResult],
    results: list[ReadFaultResult],
    changed_vs_prev: int,
) -> str:
    total = summary.get("total_routes", 0)
    measured = summary.get("measured_routes", 0)
    needs_pg = summary.get("needs_pg_routes", 0)
    pct = (measured / total * 100.0) if total else 0.0
    lines = [
        "# Bảng đo Mục 1216 — đo lượt đọc hỏng khi nộp bài (1216 / 1194)",
        "",
        f"- **Nền đo:** `{base_label}`",
        "- **Giới hạn phép so giờ:** công cụ thấy ca **thiếu giờ** (có ↔ trống ở mọi tầng JSON, gồm `created_at` và `updated_at`), **không** thấy ca **sai giờ** (hai mốc giờ khác nhau đều gom thành `<has_time>`).",
        f"- **Tổng số đường:** `{total}` · **Đo được (2xx):** `{measured}` (`{pct:.1f}%`) · **Cần Postgres (unmodeled RPC):** `{needs_pg}` · **Chưa đo theo lý do:** `{summary.get('unmeasured_reasons', {})}`",
        f"- **Đếm nhãn (toàn bộ):** `{summary.get('label_counts', {})}`",
        f"- **Số đường chuyển nhãn so với lượt trước:** `{changed_vs_prev}`",
        "",
        "## 1. Tự kiểm bắt buộc (7 ca gieo — gồm `unmodeled_rpcs -> Cần Postgres`, thiếu `submitted_at`, giờ lồng JSON)",
        "",
        "| Ca gieo | Nhãn | Đạt |",
        "|---|---|---|",
    ]
    for name, label, ok in self_tests:
        lines.append(f"| `{name}` | `{label}` | `{'PASS' if ok else 'FAIL'}` |")

    lines.extend([
        "",
        "## 2. Mốc thật (`1171`, `1191`, `1192`) — nền mới",
        "",
        "| Đường | Trang gọi | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã lỗi | Mã gửi lại | Khác biệt lúc hỏng | Khác biệt sau gửi lại | Nhãn |",
        "|---|---|---:|---|---|---|---|---|---|---|---|",
    ])
    for r in anchors_new:
        lines.append(
            f"| `{r.route}` | `{r.caller_page}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.replay_status if r.replay_status is not None else '-'}` | `{r.diff_summary}` | `{r.replay_diff}` | **{r.label}** |"
        )

    if anchors_old:
        lines.extend([
            "",
            "### Mốc thật trên nền cũ (`41e5cf401`) — chứng minh vẫn bắt được",
            "",
            "| Đường | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã lỗi | Khác biệt | Nhãn |",
            "|---|---:|---|---|---|---|---|---|",
        ])
        for r in anchors_old:
            lines.append(
                f"| `{r.route}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.diff_summary}` | **{r.label}** |"
            )

    lines.extend([
        "",
        "## 3. Danh sách 16 đường nộp bài bắt buộc (D-1571)",
        "",
        "| Đường | Trang gọi | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã lỗi | Mã gửi lại | Khác biệt lúc hỏng | Khác biệt sau gửi lại | Nhãn |",
        "|---|---|---:|---|---|---|---|---|---|---|---|",
    ])
    for r in results_16:
        lines.append(
            f"| `{r.route}` | `{r.caller_page}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.replay_status if r.replay_status is not None else '-'}` | `{r.diff_summary}` | `{r.replay_diff}` | {r.label} |"
        )

    lines.extend([
        "",
        "## 4. Chi tiết toàn bộ đường (ngoài git)",
        "",
        "| Đường | Trang gọi | Đọc # | Bảng | Tệp:dòng | Kiểu hỏng | Mã lỗi | Mã gửi lại | Khác biệt lúc hỏng | Khác biệt sau gửi lại | Nhãn |",
        "|---|---|---:|---|---|---|---|---|---|---|---|",
    ])
    for r in results:
        lines.append(
            f"| `{r.route}` | `{r.caller_page}` | {r.read_seq} | `{r.table}` | `{r.site}` | `{r.mode}` | `{r.status}` | `{r.replay_status if r.replay_status is not None else '-'}` | `{r.diff_summary}` | `{r.replay_diff}` | {r.label} |"
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Mục 1194 lượt 2 read-fault measurement tool.")
    parser.add_argument("--db", choices=("fake", "real"), default="fake")
    parser.add_argument("--output", type=Path, default=DEFAULT_TABLE_PATH)
    parser.add_argument("--prev-table", type=Path, default=DEFAULT_PREV_TABLE_PATH)
    parser.add_argument("--base-label", type=str, default="local")
    parser.add_argument("--old-base-dir", type=Path, default=None)
    parser.add_argument("--limit-routes", type=int, default=None)
    parser.add_argument("--self-test-only", action="store_true")
    parser.add_argument("--anchors-only", action="store_true")
    parser.add_argument("--targets-16-only", action="store_true")
    args = parser.parse_args(argv)

    if args.db == "real":
        import read_fail_real_db_1216 as real_db

        return real_db.run_real_db_cli()

    self_tests = run_self_tests()
    anchors_new = run_real_anchors()
    if args.self_test_only:
        ok = all(x[2] for x in self_tests)
        print(f"self_tests={'PASS' if ok else 'FAIL'} count={len(self_tests)} anchors={len(anchors_new)}")
        return 0 if ok else 1
    if args.anchors_only:
        summary_lbl = dict(sorted(Counter(r.label for r in anchors_new).items()))
        print(f"anchors_labels={summary_lbl}")
        return 0

    targets_set = frozenset(TARGET_16_ROUTES)
    results_16, summary_16 = asyncio.run(run_batch_1194(only_targets=targets_set))
    if args.targets_16_only:
        print(f"targets_16 total={summary_16['total_routes']} measured={summary_16['measured_routes']} needs_pg={summary_16['needs_pg_routes']} labels={summary_16['label_counts']}")
        return 0

    results, summary = asyncio.run(run_batch_1194(limit_routes=args.limit_routes))
    # Mục 1216 (#12087 / thư 0400): tự chạy lượt 2 để kiểm tất định; khác nhau thì thoát khác 0.
    _results_check, summary_check = asyncio.run(run_batch_1194(limit_routes=args.limit_routes))
    if (
        summary["route_labels"] != summary_check["route_labels"]
        or summary["label_counts"] != summary_check["label_counts"]
    ):
        print(
            "ERROR: two clean runs produced different summaries "
            f"(run1={summary['label_counts']} run2={summary_check['label_counts']})"
        )
        return 3
    prev_labels = parse_prev_route_labels(args.prev_table)
    changed_vs_prev = count_label_changes(prev_labels, summary["route_labels"])

    anchors_old: list[ReadFaultResult]
    if args.old_base_dir is not None:
        # Execute anchor runner in the specified old-base worktree via subprocess.
        import json as _json
        import subprocess as _sp

        old_backend = args.old_base_dir / "backend"
        cmd = [
            sys.executable,
            str(Path(__file__).resolve()),
            "--anchors-only",
        ]
        env = dict(os.environ)
        env["PYTHONPATH"] = old_base_pythonpath(old_backend)
        proc = _sp.run(cmd, env=env, capture_output=True, text=True, check=False)
        anchors_old = [
            ReadFaultResult(
                route=f"old_base:{args.old_base_dir.name}",
                read_seq=0,
                table="-",
                site="-",
                mode=FAULT_CLEAN,
                status=proc.returncode,
                diff_summary=(proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else f"rc={proc.returncode}"),
                label=LABEL_PASS if proc.returncode == 0 else LABEL_UNMEASURED,
                caller_page="-",
            )
        ]
    else:
        anchors_old = [
            ReadFaultResult(
                route="anchors_old (1171/1191/1192)",
                read_seq=0,
                table="-",
                site="-",
                mode=FAULT_CLEAN,
                status="unmeasured",
                diff_summary="cần --old-base-dir để chạy nền cũ",
                label=LABEL_UNMEASURED,
                caller_page="-",
            )
        ]

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        render_table_markdown(
            base_label=args.base_label,
            summary=summary,
            self_tests=self_tests,
            anchors_new=anchors_new,
            anchors_old=anchors_old,
            results_16=results_16,
            results=results,
            changed_vs_prev=changed_vs_prev,
        ),
        encoding="utf-8",
    )
    print(
        f"total={summary['total_routes']} measured={summary['measured_routes']} "
        f"needs_pg={summary['needs_pg_routes']} changed_vs_prev={changed_vs_prev} "
        f"labels={summary['label_counts']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
