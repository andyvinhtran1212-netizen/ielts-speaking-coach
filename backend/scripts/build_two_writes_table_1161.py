"""Build the deterministic pair table for Mục 1161 (D-1519) Commit 1.

Reads student write routes from ``main.app`` (using the same filter convention
as Mục 873's ``_is_student_write_route``), walks each endpoint's static AST call
graph inside ``backend/routers/`` and ``backend/services/`` to determine the
Supabase tables read and written (plus ``.rpc()`` calls and ``.eq()`` key
columns), pairs routes that can race on the same row, drops demonstrably
disjoint-key pairs with reasons, and outputs a deterministic Markdown table
capped at 60 prioritized pairs.

Usage:
    cd backend
    python3 scripts/build_two_writes_table_1161.py \
        --out "/Volumes/Kingston SSD/Code/AVER-TIEN-DO/muc-cho-antigravity/1161-bang-cap.md"
"""

from __future__ import annotations

import argparse
import ast
import inspect
import os
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent

# Ensure deterministic offline import of main.app (zero network, zero paid AI).
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("OPENAI_API_KEY", "test-openai-key")
os.environ.setdefault("ANTHROPIC_API_KEY", "test-anthropic-key")
os.environ.setdefault("GEMINI_API_KEY", "test-gemini-key")
os.environ.setdefault("ENVIRONMENT", "test")
os.environ.setdefault("AI_KILL_SWITCH", "true")

if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

MAX_PAIRS = 60
MAX_CALL_DEPTH = 4

READ_ONLY_TABLES = frozenset({
    "error_logs",
    "ai_usage_logs",
    "access_code_audit",
    "audit_logs",
    "analytics_events",
    "client_events",
    "request_logs",
})

RESTRICTED_MARKERS = (
    "mock_exam_service.py",
    "grading.py",
    "access_code_permissions.py",
)

RESTRICTED_PREFIXES = (
    "/auth/",
    "/api/auth/",
)

KEY_COLUMNS = frozenset({
    "id",
    "user_id",
    "student_id",
    "attempt_id",
    "session_id",
    "essay_id",
    "assignment_id",
    "lesson_id",
    "course_id",
    "word_id",
    "card_id",
    "lexeme_id",
    "vocab_id",
    "deck_id",
    "quiz_id",
    "question_id",
    "test_id",
    "mock_test_id",
    "mock_session_id",
    "part_id",
    "section_id",
    "cohort_id",
    "goal_id",
    "order_id",
    "notification_id",
    "item_id",
    "entry_id",
    "record_id",
})

WRITE_METHODS = frozenset({"insert", "update", "upsert", "delete"})
FILTER_METHODS = frozenset({"eq", "match"})


@dataclass
class RouteInfo:
    method: str
    path: str
    module: str
    endpoint_name: str
    source_file: str
    deps: list[str] = field(default_factory=list)
    reads: set[str] = field(default_factory=set)
    writes: set[str] = field(default_factory=set)
    rpcs: set[str] = field(default_factory=set)
    write_keys: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    read_keys: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    touched_files: set[str] = field(default_factory=set)
    restricted_reason: str = ""
    priority: int = 7
    domain_label: str = "Khác"

    @property
    def label(self) -> str:
        return f"{self.method} {self.path}"

    @property
    def key(self) -> tuple[str, str]:
        return (self.method, self.path)


@dataclass
class PairRow:
    priority: int
    domain_label: str
    kind: str  # "W-W" | "W-R" | "SELF"
    table: str
    route_a: RouteInfo
    route_b: RouteInfo
    shared_keys: list[str]
    note: str


@dataclass
class DroppedPair:
    table: str
    route_a: str
    route_b: str
    reason: str


def _is_student_write_route(meth: str, path: str, mod: str, deps: list[str]) -> bool:
    if meth not in ("POST", "PUT", "PATCH", "DELETE"):
        return False
    if path.startswith((
        "/openapi", "/docs", "/redoc", "/health",
        "/webhooks", "/api/webhooks", "/api/internal", "/internal",
    )):
        return False
    if (
        path.startswith(("/api/admin", "/admin"))
        or any("admin" in d.lower() for d in deps)
        or mod.startswith("routers.admin")
    ):
        return False
    if (
        path.startswith(("/api/instructor", "/instructor"))
        or any("instructor" in d.lower() for d in deps)
        or mod.startswith("routers.instructor")
    ):
        return False
    return True


def _collect_dep_names(dependant: Any) -> list[str]:
    names: list[str] = []
    for sub in getattr(dependant, "dependencies", None) or []:
        call = getattr(sub, "call", None)
        if call is not None:
            names.append(getattr(call, "__name__", str(call)))
        names.extend(_collect_dep_names(sub))
    return names


def _classify_priority(path: str, module: str) -> tuple[int, str]:
    p = path.lower()
    m = module.lower()
    # P1: Room save / submit (Reading, Listening, Writing, Mock rooms)
    if any(tok in p or tok in m for tok in (
        "reading", "listening", "writing", "essay", "mock", "exam", "room",
    )) and any(act in p for act in (
        "save", "draft", "submit", "answer", "flush", "collect", "complete",
        "finish", "progress", "start", "resume", "regrade", "section", "attempt",
    )):
        return (1, "Lưu/nộp các phòng")
    # P2: Speaking complete / submit recording
    if "speaking" in p or "speaking" in m or "cuecard" in p or "pronunciation" in p:
        return (2, "Speaking hoàn thành/gửi bản ghi")
    # P3: Course lesson progress
    if "course" in p or "lesson" in p or "course" in m:
        return (3, "Tiến độ bài học khoá")
    # P4: Flashcards, vocab keep / archive / review
    if any(tok in p or tok in m for tok in ("flashcard", "vocab", "srs", "lexeme", "deck", "word")):
        return (4, "Ôn thẻ/giữ từ/lưu trữ từ")
    # P5: Quiz / sentence lab
    if any(tok in p or tok in m for tok in ("quiz", "sentence_lab", "sentence-lab", "placement")):
        return (5, "Quiz")
    # P6: Profile & goals
    if any(tok in p or tok in m for tok in (
        "profile", "goal", "setting", "preference", "onboarding", "account", "student", "me",
    )):
        return (6, "Hồ sơ & mục tiêu")
    return (7, "Khác")


def _extract_chain_calls(node: ast.AST) -> list[tuple[str, list[ast.AST]]]:
    """Flatten a chained attribute call like ``db.table("x").update(...).eq("id", v)``."""
    chain: list[tuple[str, list[ast.AST]]] = []
    cur: ast.AST = node
    while isinstance(cur, ast.Call):
        func = cur.func
        if isinstance(func, ast.Attribute):
            chain.append((func.attr, list(cur.args)))
            cur = func.value
        else:
            break
    chain.reverse()
    return chain


def _str_const(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


@dataclass
class _FuncSummary:
    name: str
    file: str
    reads: set[str] = field(default_factory=set)
    writes: set[str] = field(default_factory=set)
    rpcs: set[str] = field(default_factory=set)
    read_keys: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    write_keys: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))
    calls: set[str] = field(default_factory=set)


def _analyze_function_node(func_node: ast.FunctionDef | ast.AsyncFunctionDef, rel_file: str) -> _FuncSummary:
    summary = _FuncSummary(name=func_node.name, file=rel_file)
    for node in ast.walk(func_node):
        if not isinstance(node, ast.Call):
            continue
        chain = _extract_chain_calls(node)
        if chain:
            table_name: str | None = None
            has_write = False
            has_read = False
            keys: set[str] = set()
            for attr, args in chain:
                if attr == "table" and args:
                    t = _str_const(args[0])
                    if t:
                        table_name = t
                elif attr == "rpc" and args:
                    fn = _str_const(args[0])
                    if fn:
                        summary.rpcs.add(fn)
                elif attr in WRITE_METHODS:
                    has_write = True
                elif attr == "select":
                    has_read = True
                elif attr in FILTER_METHODS and args:
                    if attr == "eq":
                        col = _str_const(args[0])
                        if col and col in KEY_COLUMNS:
                            keys.add(col)
                    elif attr == "match" and isinstance(args[0], ast.Dict):
                        for k in args[0].keys:
                            col = _str_const(k)
                            if col and col in KEY_COLUMNS:
                                keys.add(col)
            if table_name:
                if has_write:
                    summary.writes.add(table_name)
                    summary.write_keys[table_name].update(keys)
                if has_read and not has_write:
                    summary.reads.add(table_name)
                    summary.read_keys[table_name].update(keys)
        # Collect direct callee names for call-graph traversal
        if isinstance(node.func, ast.Name):
            summary.calls.add(node.func.id)
        elif isinstance(node.func, ast.Attribute):
            summary.calls.add(node.func.attr)
    return summary


def _build_symbol_index() -> dict[str, list[_FuncSummary]]:
    index: dict[str, list[_FuncSummary]] = defaultdict(list)
    for sub in ("routers", "services"):
        root = BACKEND_DIR / sub
        if not root.exists():
            continue
        for py in sorted(root.rglob("*.py")):
            rel = py.relative_to(BACKEND_DIR).as_posix()
            try:
                tree = ast.parse(py.read_text(encoding="utf-8"), filename=rel)
            except SyntaxError:
                continue
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    summary = _analyze_function_node(node, rel)
                    index[summary.name].append(summary)
    return index


def _find_restricted_reason(path: str, touched_files: set[str]) -> str:
    reasons: list[str] = []
    if path.startswith(RESTRICTED_PREFIXES):
        reasons.append("/auth/*")
    for marker in RESTRICTED_MARKERS:
        if any(f.endswith(marker) for f in touched_files):
            reasons.append(marker)
    return ", ".join(sorted(set(reasons)))


def _resolve_route_tables(route: RouteInfo, index: dict[str, list[_FuncSummary]]) -> None:
    visited: set[tuple[str, str]] = set()
    frontier: list[tuple[str, str | None, int]] = [(route.endpoint_name, route.source_file, 0)]
    while frontier:
        name, preferred_file, depth = frontier.pop(0)
        candidates = index.get(name, [])
        if preferred_file:
            exact = [c for c in candidates if c.file == preferred_file]
            chosen = exact if exact else candidates[:1]
        else:
            # Avoid ambiguous common names like "get", "update", "save", "execute"
            if len(candidates) > 3:
                continue
            chosen = candidates
        for summ in chosen:
            key = (summ.file, summ.name)
            if key in visited:
                continue
            visited.add(key)
            route.touched_files.add(summ.file)
            route.reads.update(summ.reads)
            route.writes.update(summ.writes)
            route.rpcs.update(summ.rpcs)
            for t, ks in summ.read_keys.items():
                route.read_keys[t].update(ks)
            for t, ks in summ.write_keys.items():
                route.write_keys[t].update(ks)
            if depth < MAX_CALL_DEPTH:
                for callee in sorted(summ.calls):
                    if callee in index and not callee.startswith("__"):
                        frontier.append((callee, None, depth + 1))

    # Drop noise/log tables from business race pairing
    route.reads -= READ_ONLY_TABLES
    route.writes -= READ_ONLY_TABLES
    route.restricted_reason = _find_restricted_reason(route.path, route.touched_files)


def _git_base_sha() -> str:
    try:
        return subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"],
            text=True,
        ).strip()
    except Exception:
        return "unknown"


def _can_disprove_same_row(table: str, a: RouteInfo, b: RouteInfo) -> tuple[bool, str]:
    ka = a.write_keys.get(table) or a.read_keys.get(table) or set()
    kb = b.write_keys.get(table) or b.read_keys.get(table) or set()
    if ka and kb and ka.isdisjoint(kb):
        # If one route filters by `id` and the other by another key column,
        # they can still hit the same row (same PK looked up via FK/owner), so
        # only drop when neither uses `id` nor `user_id`/`student_id`.
        universal = {"id", "user_id", "student_id"}
        if not (ka & universal) and not (kb & universal):
            return (
                True,
                f"khác khoá lọc trên `{table}` ({', '.join(sorted(ka))} vs {', '.join(sorted(kb))})",
            )
    return (False, "")


def _merge_restricted(*reasons: str) -> str:
    parts: set[str] = set()
    for r in reasons:
        for item in r.split(","):
            item = item.strip()
            if item:
                parts.add(item)
    return ", ".join(sorted(parts))


def _build_pairs(routes: list[RouteInfo]) -> tuple[list[PairRow], list[DroppedPair], int]:
    all_pairs: list[PairRow] = []
    dropped: list[DroppedPair] = []
    seen: set[tuple[str, str, str, str]] = set()

    # 1. Self pairs (same route, different payload, read-modify-write on same table)
    for r in routes:
        rmw_tables = sorted(r.reads & r.writes)
        for t in rmw_tables:
            sig = ("SELF", t, r.label, r.label)
            if sig in seen:
                continue
            seen.add(sig)
            note = f"ghi bảng (cấm sửa: {r.restricted_reason})" if r.restricted_reason else "đọc rồi ghi (khác payload)"
            all_pairs.append(PairRow(
                priority=r.priority,
                domain_label=r.domain_label,
                kind="SELF",
                table=t,
                route_a=r,
                route_b=r,
                shared_keys=sorted((r.write_keys.get(t) or r.read_keys.get(t) or set())),
                note=note,
            ))

    # 2. Cross-route pairs (W-W and W-R)
    for i, a in enumerate(routes):
        for b in routes[i + 1:]:
            # Same-table writes
            common_ww = sorted(a.writes & b.writes)
            for t in common_ww:
                drop, reason = _can_disprove_same_row(t, a, b)
                if drop:
                    dropped.append(DroppedPair(t, a.label, b.label, reason))
                    continue
                ra, rb = sorted([a, b], key=lambda x: (x.priority, x.label))
                sig = ("W-W", t, ra.label, rb.label)
                if sig in seen:
                    continue
                seen.add(sig)
                shared = sorted((ra.write_keys.get(t, set()) & rb.write_keys.get(t, set())) or (ra.write_keys.get(t, set()) | rb.write_keys.get(t, set())))
                restr = _merge_restricted(ra.restricted_reason, rb.restricted_reason)
                note = f"ghi bảng (cấm sửa: {restr})" if restr else "hai route cùng ghi bảng"
                all_pairs.append(PairRow(
                    priority=min(ra.priority, rb.priority),
                    domain_label=ra.domain_label if ra.priority <= rb.priority else rb.domain_label,
                    kind="W-W",
                    table=t,
                    route_a=ra,
                    route_b=rb,
                    shared_keys=shared,
                    note=note,
                ))

            # One writes a table that the other reads-then-writes
            a_writes_b_reads = sorted((a.writes & b.reads) - a.writes.intersection(b.writes))
            for t in a_writes_b_reads:
                if not b.writes:
                    continue
                drop, reason = _can_disprove_same_row(t, a, b)
                if drop:
                    dropped.append(DroppedPair(t, a.label, b.label, reason))
                    continue
                sig = ("W-R", t, a.label, b.label)
                if sig in seen:
                    continue
                seen.add(sig)
                shared = sorted((a.write_keys.get(t, set()) & b.read_keys.get(t, set())) or (a.write_keys.get(t, set()) | b.read_keys.get(t, set())))
                restr = _merge_restricted(a.restricted_reason, b.restricted_reason)
                note = f"ghi bảng (cấm sửa: {restr})" if restr else f"{a.label} ghi bảng `{t}` mà {b.label} đọc rồi ghi"
                all_pairs.append(PairRow(
                    priority=min(a.priority, b.priority),
                    domain_label=a.domain_label if a.priority <= b.priority else b.domain_label,
                    kind="W-R",
                    table=t,
                    route_a=a,
                    route_b=b,
                    shared_keys=shared,
                    note=note,
                ))

            b_writes_a_reads = sorted((b.writes & a.reads) - a.writes.intersection(b.writes))
            for t in b_writes_a_reads:
                if not a.writes:
                    continue
                drop, reason = _can_disprove_same_row(t, b, a)
                if drop:
                    dropped.append(DroppedPair(t, b.label, a.label, reason))
                    continue
                sig = ("W-R", t, b.label, a.label)
                if sig in seen:
                    continue
                seen.add(sig)
                shared = sorted((b.write_keys.get(t, set()) & a.read_keys.get(t, set())) or (b.write_keys.get(t, set()) | a.read_keys.get(t, set())))
                restr = _merge_restricted(a.restricted_reason, b.restricted_reason)
                note = f"ghi bảng (cấm sửa: {restr})" if restr else f"{b.label} ghi bảng `{t}` mà {a.label} đọc rồi ghi"
                all_pairs.append(PairRow(
                    priority=min(a.priority, b.priority),
                    domain_label=b.domain_label if b.priority <= a.priority else a.domain_label,
                    kind="W-R",
                    table=t,
                    route_a=b,
                    route_b=a,
                    shared_keys=shared,
                    note=note,
                ))

    kind_rank = {"W-W": 0, "SELF": 1, "W-R": 2}
    all_pairs.sort(key=lambda p: (
        p.priority,
        kind_rank.get(p.kind, 9),
        p.table,
        p.route_a.label,
        p.route_b.label,
    ))
    dropped.sort(key=lambda d: (d.table, d.route_a, d.route_b))

    # Select deterministically across all priority domains (P1..P6) so one
    # high-fanout table does not crowd out Speaking, courses, vocab, quiz, or
    # profile/goals inside the 60-pair cap.
    per_priority_cap = {1: 22, 2: 10, 3: 8, 4: 8, 5: 6, 6: 6, 7: 0}
    per_table_cap = 6
    selected: list[PairRow] = []
    selected_sigs: set[tuple[str, str, str, str]] = set()
    table_counts: dict[str, int] = defaultdict(int)
    prio_counts: dict[int, int] = defaultdict(int)

    for p in all_pairs:
        if len(selected) >= MAX_PAIRS:
            break
        if prio_counts[p.priority] >= per_priority_cap.get(p.priority, 0):
            continue
        if table_counts[p.table] >= per_table_cap:
            continue
        sig = (p.kind, p.table, p.route_a.label, p.route_b.label)
        selected.append(p)
        selected_sigs.add(sig)
        table_counts[p.table] += 1
        prio_counts[p.priority] += 1

    # Backfill remaining slots up to MAX_PAIRS in strict priority order.
    if len(selected) < MAX_PAIRS:
        for p in all_pairs:
            if len(selected) >= MAX_PAIRS:
                break
            sig = (p.kind, p.table, p.route_a.label, p.route_b.label)
            if sig in selected_sigs:
                continue
            selected.append(p)
            selected_sigs.add(sig)

    selected.sort(key=lambda p: (
        p.priority,
        kind_rank.get(p.kind, 9),
        p.table,
        p.route_a.label,
        p.route_b.label,
    ))
    overflow = max(0, len(all_pairs) - len(selected))
    return selected, dropped, overflow


def collect_routes() -> list[RouteInfo]:
    from fastapi.routing import iter_route_contexts  # noqa: PLC0415
    import main  # noqa: PLC0415

    index = _build_symbol_index()
    routes: list[RouteInfo] = []
    seen_keys: set[tuple[str, str]] = set()

    for r in iter_route_contexts(main.app.routes):
        methods = getattr(r, "methods", None)
        path = getattr(r, "path", None)
        endpoint = getattr(r, "endpoint", None)
        if not methods or not path or endpoint is None:
            continue
        mod = getattr(endpoint, "__module__", "") or ""
        deps = _collect_dep_names(getattr(r, "dependant", None))
        src_file = ""
        try:
            abs_src = Path(inspect.getsourcefile(endpoint) or "").resolve()
            if abs_src.is_relative_to(BACKEND_DIR):
                src_file = abs_src.relative_to(BACKEND_DIR).as_posix()
        except Exception:
            src_file = ""

        for meth in sorted(methods):
            if not _is_student_write_route(meth, path, mod, deps):
                continue
            key = (meth, path)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            prio, domain = _classify_priority(path, mod)
            info = RouteInfo(
                method=meth,
                path=path,
                module=mod,
                endpoint_name=getattr(endpoint, "__name__", ""),
                source_file=src_file,
                deps=deps,
                priority=prio,
                domain_label=domain,
            )
            _resolve_route_tables(info, index)
            routes.append(info)

    routes.sort(key=lambda x: (x.priority, x.method, x.path))
    return routes


def render_markdown(
    *,
    base_sha: str,
    routes: list[RouteInfo],
    selected: list[PairRow],
    dropped: list[DroppedPair],
    overflow: int,
) -> str:
    routes_with_writes = [r for r in routes if r.writes]
    lines: list[str] = [
        "# Mục 1161 (D-1519) — Bảng cặp hai lệnh ghi khác nhau (Commit 1)",
        "",
        f"- **SHA nền:** `{base_sha}`",
        "- **Nguồn:** `main.app` (bộ lọc `_is_student_write_route` theo Mục 873) + duyệt AST tĩnh `backend/routers/` & `backend/services/` (`MAX_CALL_DEPTH = 4`).",
        "- **Trạng thái đo:** Commit 1 chỉ lập bảng cặp (chưa đo hai luồng; Commit 2 chờ `768` & `1144` vào staging).",
        "- **Cấm sửa (chỉ ghi bảng):** `mock_exam_service.py`, `grading.py`, `/auth/*`, `access_code_permissions.py`.",
        "",
        "## Tổng hợp",
        "",
        f"- Tổng route ghi học viên từ `main.app`: **{len(routes)}**",
        f"- Route ghi học viên có bảng `.insert/.update/.upsert/.delete` trực tiếp qua AST: **{len(routes_with_writes)}**",
        f"- Cặp chọn vào bảng (trần `{MAX_PAIRS}`): **{len(selected)}**",
        f"- Cặp vượt trần bị để ngoài (ưu tiên thấp hơn): **{overflow}**",
        f"- Cặp bỏ do khác khoá không thể cùng dòng: **{len(dropped)}**",
        "",
        "## Bảng cặp ưu tiên (tối đa 60 cặp)",
        "",
        "| # | Ưu tiên | Loại | Bảng chung | Route A | Route B | Khoá chung | Ghi chú | Trạng thái |",
        "|---:|---|---|---|---|---|---|---|---|",
    ]
    for idx, p in enumerate(selected, start=1):
        keys = ", ".join(f"`{k}`" for k in p.shared_keys) if p.shared_keys else "*(chưa rõ khoá tĩnh)*"
        route_b = "*(tự cặp, khác payload)*" if p.kind == "SELF" else f"`{p.route_b.label}`"
        lines.append(
            f"| {idx} | P{p.priority} {p.domain_label} | `{p.kind}` | `{p.table}` | `{p.route_a.label}` | {route_b} | {keys} | {p.note} | chưa đo |"
        )

    lines.extend([
        "",
        "## Các cặp bỏ (khác khoá, không thể cùng dòng)",
        "",
    ])
    if not dropped:
        lines.append("- *(Không có cặp nào được chứng minh tách khoá tuyệt đối ở mức AST tĩnh; các cặp chỉ tách ở runtime sẽ được phân loại tiếp ở Commit 2.)*")
    else:
        lines.append("| # | Bảng | Route A | Route B | Lý do |")
        lines.append("|---:|---|---|---|---|")
        for idx, d in enumerate(dropped[:100], start=1):
            lines.append(f"| {idx} | `{d.table}` | `{d.route_a}` | `{d.route_b}` | {d.reason} |")
        if len(dropped) > 100:
            lines.append(f"\n*(Còn {len(dropped) - 100} cặp bỏ khác.)*")

    lines.extend([
        "",
        "## Ghi chú tái lập",
        "",
        "```bash",
        "cd backend",
        "python3 scripts/build_two_writes_table_1161.py --out <duong-dan-md>",
        "```",
        "",
    ])
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build deterministic pair table for Mục 1161 Commit 1.")
    parser.add_argument("--out", type=Path, required=True, help="Output Markdown path.")
    args = parser.parse_args()

    base_sha = _git_base_sha()
    routes = collect_routes()
    selected, dropped, overflow = _build_pairs(routes)
    md = render_markdown(
        base_sha=base_sha,
        routes=routes,
        selected=selected,
        dropped=dropped,
        overflow=overflow,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(md, encoding="utf-8")
    print(
        f"base={base_sha[:9]} routes={len(routes)} routes_with_writes={sum(1 for r in routes if r.writes)} "
        f"selected={len(selected)} overflow={overflow} dropped={len(dropped)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
