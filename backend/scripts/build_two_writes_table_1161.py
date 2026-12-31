"""Build the deterministic pair table for Mục 1161 (D-1519) Commit 1 (v2).

Fixes all 6 review findings from ``1161-tra-lai.md``:
1. Follows real Python imports and ALL function references (including arguments
   to ``asyncio.to_thread``, ``functools.partial``, ``lambda``) and package
   ``__init__.py`` submodule re-exports — never matches unrelated functions by
   shared name.
2. Parses ``backend/migrations/*.sql`` (latest definition per function name) so
   ``.rpc(...)`` calls contribute their written tables to pairing and are tagged
   ``"cần Postgres"``.
3. Detects raw SQL statements (``INSERT INTO`` / ``UPDATE`` / ``DELETE FROM``)
   executed directly through SQLAlchemy/DB engines.
4. Classifies ``/sessions/...`` under P2 (Speaking) and removes the zero cap on P7.
5. Drops demonstrably disjoint-row pairs (``self-practice`` vs ``assigned`` /
   ``mock`` writing partitions) with explicit reasons in the output table.
   Filtering by different columns proves nothing: one row can match both.
6. Supports isolated unit testing of the AST resolver against synthetic modules.

Known limits, left out on purpose: a table name passed as a function argument, assembled in an f-string or built by
dynamic SQL (``EXECUTE``) inside a database function; rows written by database triggers; and dependencies declared on
a router instead of on the route.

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
import re
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent

if __name__ == "__main__":  # a test that imports this file must not switch AI off for the tests after it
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
MAX_CALL_DEPTH = 9

READ_ONLY_TABLES = frozenset({
    "error_logs",
    "ai_usage_logs",
    "ai_provider_failures",
    "access_code_audit",
    "audit_logs",
    "analytics_events",
    "client_events",
    "request_logs",
    "core_exam_result_proofs",
    "core_operation_correlations",
    "learner_login_events",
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
    "id", "user_id", "student_id", "attempt_id", "session_id", "essay_id",
    "assignment_id", "lesson_id", "course_id", "word_id", "card_id",
    "lexeme_id", "vocab_id", "deck_id", "quiz_id", "question_id", "test_id",
    "mock_test_id", "mock_session_id", "part_id", "section_id", "cohort_id",
    "goal_id", "order_id", "notification_id", "item_id", "entry_id",
    "record_id", "sitting_id", "stack_id", "bank_id",
})

WRITE_METHODS = frozenset({"insert", "update", "upsert", "delete"})
FILTER_METHODS = frozenset({"eq", "match"})

_SQL_WRITE_RE = re.compile(
    r"\b(?:insert\s+into|update(?:\s+only)?|delete\s+from)\s+(?:public\.)?\"?([a-z][a-z0-9_]*)\"?",
    re.IGNORECASE,
)
_SQL_READ_RE = re.compile(
    r"\bfrom\s+(?:public\.)?\"?([a-z][a-z0-9_]*)\"?",
    re.IGNORECASE,
)
_SQL_FUNC_DEF_RE = re.compile(
    r"create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?\"?([a-z_][a-z0-9_]*)\"?\s*\(",
    re.IGNORECASE,
)
_SQL_CALL_RE = re.compile(r"\b(?:public\.)?([a-z_][a-z0-9_]*)\s*\(", re.IGNORECASE)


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
    rpc_writes: set[str] = field(default_factory=set)
    sql_writes: set[str] = field(default_factory=set)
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
    def all_writes(self) -> set[str]:
        return self.writes | self.rpc_writes | self.sql_writes


@dataclass
class PairRow:
    priority: int
    domain_label: str
    kind: str  # "W-W" | "W-R" | "SELF"
    table: str
    route_a: RouteInfo
    route_b: RouteInfo
    shared_keys: list[str]
    needs_postgres: bool
    note: str
    score: int = 0


@dataclass
class DroppedPair:
    table: str
    route_a: str
    route_b: str
    reason: str


@dataclass
class _ModuleInfo:
    name: str
    rel_file: str
    is_pkg: bool
    funcs: dict[str, ast.AST] = field(default_factory=dict)
    consts: dict[str, ast.AST] = field(default_factory=dict)
    imports: dict[str, tuple[str, str | None]] = field(default_factory=dict)


class ImportGraphAnalyzer:
    """Real import-following AST analyzer for Python packages under a backend dir."""

    def __init__(self, root_dir: Path, rpc_table_map: dict[str, set[str]] | None = None):
        self.root_dir = root_dir
        self.modules: dict[str, _ModuleInfo] = {}
        self.rpc_table_map: dict[str, set[str]] = rpc_table_map or {}
        self._known_tables: set[str] = set()
        for ts in self.rpc_table_map.values():
            self._known_tables.update(ts)
        self._memo: dict[tuple[str, str], tuple[dict[str, set[str]], set[str], set[str], set[str], set[tuple[str, str]]]] = {}
        self._load_modules()

    def _load_modules(self) -> None:
        targets: list[Path] = []
        for sub in ("routers", "services"):
            d = self.root_dir / sub
            if d.exists():
                targets.extend(sorted(d.rglob("*.py")))
        targets.extend(sorted(self.root_dir.glob("*.py")))
        seen: set[Path] = set()
        for p in targets:
            if p in seen or "__pycache__" in p.parts:
                continue
            seen.add(p)
            rel = p.relative_to(self.root_dir)
            is_pkg = p.name == "__init__.py"
            parts = list(rel.with_suffix("").parts)
            if is_pkg:
                parts = parts[:-1]
            if not parts:
                continue
            mod_name = ".".join(parts)
            try:
                tree = ast.parse(p.read_text(encoding="utf-8", errors="replace"), filename=rel.as_posix())
            except SyntaxError:
                continue
            info = _ModuleInfo(name=mod_name, rel_file=rel.as_posix(), is_pkg=is_pkg)
            pkg = mod_name if is_pkg else mod_name.rpartition(".")[0]
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom):
                    base = node.module or ""
                    if node.level:
                        pkg_parts = pkg.split(".") if pkg else []
                        keep = max(0, len(pkg_parts) - node.level + 1)
                        base = ".".join(pkg_parts[:keep] + ([base] if base else []))
                    for alias in node.names:
                        info.imports[alias.asname or alias.name] = (base, alias.name)
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.asname:
                            info.imports[alias.asname] = (alias.name, None)
                        else:
                            top = alias.name.split(".")[0]
                            info.imports[top] = (top, None)
            for node in tree.body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    info.funcs[node.name] = node
                elif isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
                    targets_n = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for t in targets_n:
                        if isinstance(t, ast.Name):
                            info.consts[t.id] = node.value
            self.modules[mod_name] = info

    def resolve_symbol(self, mod_name: str, sym: str, depth: int = 0) -> tuple[str, str, str] | None:
        """Return ``('f'|'c'|'m', target_module, target_name)`` following real imports."""
        info = self.modules.get(mod_name)
        if info is None or depth > 6:
            return None
        if sym in info.funcs:
            return ("f", mod_name, sym)
        if sym in info.consts:
            return ("c", mod_name, sym)
        if sym in info.imports:
            base, attr = info.imports[sym]
            if attr is None:
                return ("m", base, "")
            sub_mod = f"{base}.{attr}" if base else attr
            if sub_mod in self.modules:
                return ("m", sub_mod, "")
            found = self.resolve_symbol(base, attr, depth + 1)
            if found is not None:
                return found
        if info.is_pkg:
            prefix = f"{mod_name}."
            for candidate in sorted(self.modules):
                if candidate.startswith(prefix):
                    sub = self.modules[candidate]
                    if sym in sub.funcs:
                        return ("f", candidate, sym)
                    if sym in sub.consts:
                        return ("c", candidate, sym)
        return None

    def _eval_strings(self, mod_name: str, node: ast.AST | None, depth: int = 0) -> set[str]:
        if depth > 5 or node is None:
            return set()
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return {node.value}
        if isinstance(node, ast.Name):
            r = self.resolve_symbol(mod_name, node.id)
            if r and r[0] == "c":
                return self._eval_strings(r[1], self.modules[r[1]].consts[r[2]], depth + 1)
            return set()
        if isinstance(node, ast.Subscript):
            vals = node.value.values if isinstance(node.value, ast.Dict) else [node.value]
            out: set[str] = set()
            for v in vals:
                out.update(self._eval_strings(mod_name, v, depth + 1))
            return out
        if isinstance(node, ast.Dict):
            out = set()
            for v in node.values:
                out.update(self._eval_strings(mod_name, v, depth + 1))
            return out
        if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
            out = set()
            for elt in node.elts:
                out.update(self._eval_strings(mod_name, elt, depth + 1))
            return out
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "get"
                and isinstance(node.func.value, ast.Name)):
            r = self.resolve_symbol(mod_name, node.func.value.id)  # MODULE_DICT.get(key): any of its values
            if r and r[0] == "c" and isinstance(self.modules[r[1]].consts[r[2]], ast.Dict):
                return self._eval_strings(mod_name, node.func.value, depth + 1)
            return set()
        if isinstance(node, ast.IfExp):
            return self._eval_strings(mod_name, node.body, depth + 1) | self._eval_strings(mod_name, node.orelse, depth + 1)
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            r = self.resolve_symbol(mod_name, node.value.id)
            if r and r[0] == "m":
                return self._eval_strings(r[1], ast.Name(id=node.attr), depth + 1)
        return set()

    def _const_literals(self, mod_name: str, name: str, depth: int = 0) -> set[str]:
        """Every string inside a module-level constant, through ``text(...)`` wrappers and constants it is built from."""
        out: set[str] = set()
        if depth > 5:
            return out
        for sub in ast.walk(self.modules[mod_name].consts[name]):
            if isinstance(sub, ast.Constant) and isinstance(sub.value, str):
                out.add(sub.value)
            elif isinstance(sub, ast.Name):
                r = self.resolve_symbol(mod_name, sub.id)
                if r and r[0] == "c":
                    out |= self._const_literals(r[1], r[2], depth + 1)
        return out

    def _analyze_fn(self, mod_name: str, fn_name: str):
        key = (mod_name, fn_name)
        if key in self._memo:
            return self._memo[key]
        info = self.modules[mod_name]
        node = info.funcs[fn_name]

        write_keys: dict[str, set[str]] = defaultdict(set)
        read_keys: dict[str, set[str]] = defaultdict(set)
        reads: set[str] = set()
        sql_writes: set[str] = set()
        rpcs: set[str] = set()
        refs: set[tuple[str, str]] = set()

        local_strs: dict[str, set[str]] = defaultdict(set)
        # Names unpacked from a tuple hold any of its strings; only the ones naming a table count as tables.
        unpacked: set[str] = set()
        for q in ast.walk(node):
            if isinstance(q, ast.Assign):
                s = self._eval_strings(mod_name, q.value)
                if not s and isinstance(q.value, ast.Name):
                    s = set(local_strs.get(q.value.id, ()))
                if s:
                    for tgt in q.targets:
                        if isinstance(tgt, ast.Name):
                            local_strs[tgt.id].update(s)
                        elif isinstance(tgt, ast.Tuple):
                            for elt in tgt.elts:
                                if isinstance(elt, ast.Name):
                                    local_strs[elt.id].update(s)
                                    unpacked.add(elt.id)
            elif isinstance(q, ast.For) and isinstance(q.target, (ast.Name, ast.Tuple)):
                s = self._eval_strings(mod_name, q.iter)
                if s:
                    tgts = [q.target] if isinstance(q.target, ast.Name) else q.target.elts
                    for tgt in tgts:
                        if isinstance(tgt, ast.Name):
                            local_strs[tgt.id].update(s)

        def _strs(expr: ast.AST | None) -> set[str]:
            res = self._eval_strings(mod_name, expr)
            if res:
                return res
            if isinstance(expr, ast.Name):
                return set(local_strs.get(expr.id, ()))
            return set()

        def _tables(expr: ast.AST) -> set[str]:
            found = _strs(expr)
            if isinstance(expr, ast.Name) and expr.id in unpacked:
                return found & self._known_tables
            return found

        # `drafts = client.table("writing_drafts")` followed by `drafts.upsert(...)`
        query_vars: dict[str, set[str]] = defaultdict(set)
        for q in ast.walk(node):
            if isinstance(q, ast.Assign) and isinstance(q.value, ast.Call) and isinstance(q.value.func, ast.Attribute):
                if q.value.func.attr in ("table", "from_") and q.value.args:
                    for tgt in q.targets:
                        if isinstance(tgt, ast.Name):
                            query_vars[tgt.id].update(_tables(q.value.args[0]))

        def _collect_sql(sql_txt: str) -> None:
            # INSERT/UPDATE/DELETE against known tables or unambiguous SQL statements
            if not any(k in sql_txt.upper() for k in ("INSERT INTO ", "UPDATE ", "DELETE FROM ")):
                return
            for m_sql in _SQL_WRITE_RE.finditer(sql_txt):
                tbl = m_sql.group(1).lower()
                if tbl not in ("set", "where", "values", "only", "public", "select"):
                    if not self._known_tables or tbl in self._known_tables or "_" in tbl:
                        sql_writes.add(tbl)
            for m_sql in _SQL_READ_RE.finditer(sql_txt):
                tbl = m_sql.group(1).lower()
                if tbl not in ("set", "where", "values", "only", "public", "select"):
                    if tbl in self._known_tables:
                        reads.add(tbl)

        for q in ast.walk(node):
            # Capture direct RPC string constants anywhere (handles wrapper helpers passing fn name)
            if isinstance(q, ast.Constant) and isinstance(q.value, str):
                if q.value in self.rpc_table_map:
                    rpcs.add(q.value)
                _collect_sql(q.value)

            if isinstance(q, ast.Call) and isinstance(q.func, ast.Attribute):
                attr = q.func.attr
                if attr == "rpc" and q.args:
                    for fn_s in _strs(q.args[0]):
                        rpcs.add(fn_s)
                if attr in WRITE_METHODS or attr == "select":
                    chain_keys: set[str] = set()
                    cur: ast.AST = q.func.value
                    # Also walk up only inside the immediate chained call when calling .eq()
                    while isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute) and cur.func.attr not in ("table", "from_"):
                        if cur.func.attr in FILTER_METHODS and cur.args:
                            if cur.func.attr == "eq":
                                for c_str in _strs(cur.args[0]):
                                    if c_str in KEY_COLUMNS:
                                        chain_keys.add(c_str)
                        cur = cur.func.value
                    chain_tables: set[str] = set()
                    if isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute) and cur.func.attr in ("table", "from_") and cur.args:
                        chain_tables = _tables(cur.args[0])
                    elif isinstance(cur, ast.Name):
                        chain_tables = query_vars.get(cur.id, set())
                    for t in chain_tables:
                        if attr == "select":
                            reads.add(t)
                            read_keys[t].update(chain_keys)
                        else:
                            write_keys.setdefault(t, set()).update(chain_keys)

            # Collect filter keys attached AFTER .insert/.update/.upsert/.delete/.select
            if isinstance(q, ast.Call) and isinstance(q.func, ast.Attribute) and q.func.attr in FILTER_METHODS and q.args:
                if q.func.attr == "eq":
                    col_vals = _strs(q.args[0]) & KEY_COLUMNS
                    if col_vals:
                        cur = q.func.value
                        found_tbls: set[str] = set()
                        found_w = False
                        found_r = False
                        while isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute):
                            ca = cur.func.attr
                            if ca in WRITE_METHODS:
                                found_w = True
                            elif ca == "select":
                                found_r = True
                            elif ca in ("table", "from_") and cur.args:
                                found_tbls.update(_tables(cur.args[0]))
                                break
                            cur = cur.func.value
                        if isinstance(cur, ast.Name):
                            found_tbls.update(query_vars.get(cur.id, ()))
                        for t in found_tbls:
                            if found_w:
                                write_keys.setdefault(t, set()).update(col_vals)
                            elif found_r:
                                read_keys[t].update(col_vals)

            # Follow ALL function references — including asyncio.to_thread(fn), partial(fn), lambda: fn()
            if isinstance(q, ast.Name) and isinstance(q.ctx, ast.Load):
                z = self.resolve_symbol(mod_name, q.id)
                if z and z[0] == "f":
                    refs.add((z[1], z[2]))
                elif z and z[0] == "c":
                    for sql_txt in self._const_literals(z[1], z[2]):
                        _collect_sql(sql_txt)
                    # A dispatch table names functions: HANDLERS = {"a": handle_a}
                    for sub in ast.walk(self.modules[z[1]].consts[z[2]]):
                        held = self.resolve_symbol(z[1], sub.id) if isinstance(sub, ast.Name) else None
                        if held and held[0] == "f":
                            refs.add((held[1], held[2]))
            elif isinstance(q, ast.Attribute) and isinstance(q.value, ast.Name):
                z = self.resolve_symbol(mod_name, q.value.id)
                if z and z[0] == "m":
                    y = self.resolve_symbol(z[1], q.attr)
                    if y and y[0] == "f":
                        refs.add((y[1], y[2]))
                    elif y and y[0] == "c":
                        for sql_txt in self._const_literals(y[1], y[2]):
                            _collect_sql(sql_txt)

        # Check local variable strings matching known RPC names
        for vals in local_strs.values():
            for v in vals:
                if v in self.rpc_table_map:
                    rpcs.add(v)

        res = (dict(write_keys), reads, sql_writes, rpcs, refs)
        self._memo[key] = res
        return res

    def resolve_route(self, route: RouteInfo) -> None:
        visited: set[tuple[str, str]] = set()
        frontier: list[tuple[str, str]] = [(route.module, route.endpoint_name)]
        depth = 0
        while frontier and depth <= MAX_CALL_DEPTH:
            nxt: list[tuple[str, str]] = []
            for mod_name, fn_name in frontier:
                k = (mod_name, fn_name)
                if k in visited:
                    continue
                mod = self.modules.get(mod_name)
                if mod is None or fn_name not in mod.funcs:
                    continue
                visited.add(k)
                route.touched_files.add(mod.rel_file)
                wkeys, reads, sql_writes, rpcs, refs = self._analyze_fn(mod_name, fn_name)
                route.reads.update(reads)
                route.sql_writes.update(sql_writes)
                route.rpcs.update(rpcs)
                for t, ks in wkeys.items():
                    route.writes.add(t)
                    route.write_keys[t].update(ks)
                for ref in refs:
                    if ref not in visited:
                        nxt.append(ref)
            frontier = nxt
            depth += 1

        # Expand RPC written tables
        for fn in route.rpcs:
            for tbl in self.rpc_table_map.get(fn, set()):
                if tbl not in READ_ONLY_TABLES:
                    route.rpc_writes.add(tbl)

        route.reads -= READ_ONLY_TABLES
        route.writes -= READ_ONLY_TABLES
        route.sql_writes -= READ_ONLY_TABLES
        route.rpc_writes -= READ_ONLY_TABLES
        route.restricted_reason = _find_restricted_reason(route.path, route.touched_files)


def build_rpc_table_map_from_migrations(migrations_dir: Path, extra_json: Path | None = None) -> dict[str, set[str]]:
    """Parse latest SQL function bodies in ``migrations/*.sql`` (ascending order)
    and optionally overlay exact Postgres-verified maps from ``duong-ghi-149.json``."""
    fn_bodies: dict[str, str] = {}
    known_tables: set[str] = set()
    create_table_re = re.compile(r"create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?\"?([a-z][a-z0-9_]*)\"?", re.IGNORECASE)
    # sessions, responses, users and access_codes predate the migrations directory:
    # no file creates them, but later files alter them.
    alter_table_re = re.compile(r"alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?\"?([a-z][a-z0-9_]*)\"?", re.IGNORECASE)

    if migrations_dir.exists():
        for sql_file in sorted(migrations_dir.glob("*.sql")):
            text = sql_file.read_text(encoding="utf-8", errors="replace")
            for tm in create_table_re.finditer(text):
                known_tables.add(tm.group(1).lower())
            # Strip single-line SQL comments
            no_comment = re.sub(r"--[^\n]*", "", text)
            known_tables.update(name.lower() for name in alter_table_re.findall(no_comment))
            for m in _SQL_FUNC_DEF_RE.finditer(no_comment):
                fn_name = m.group(1).lower()
                # Extract body delimited by $$, $tag$ or a plain quote
                tail = no_comment[m.end():]
                dm = re.search(r"\bas\s+(\$[A-Za-z0-9_]*\$|')", tail, re.IGNORECASE)
                if not dm:
                    continue
                delim = dm.group(1)
                start = dm.end()
                end = tail.find(delim, start)
                if end != -1:
                    fn_bodies[fn_name] = tail[start:end]

    direct: dict[str, set[str]] = {}
    callees: dict[str, set[str]] = {}
    for fn, body in fn_bodies.items():
        tbls = {
            t.lower()
            for t in _SQL_WRITE_RE.findall(body)
            if t.lower() in known_tables and t.lower() not in READ_ONLY_TABLES
        }
        direct[fn] = tbls
        callees[fn] = {g.lower() for g in _SQL_CALL_RE.findall(body) if g.lower() in fn_bodies and g.lower() != fn}

    # Transitive closure over helper SQL functions
    resolved: dict[str, set[str]] = {}
    for fn in fn_bodies:
        seen: set[str] = set()
        stack = [fn]
        acc: set[str] = set()
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            acc.update(direct.get(cur, ()))
            stack.extend(callees.get(cur, ()))
        resolved[fn] = acc

    # Overlay Postgres-verified RPC mappings from duong-ghi-149.json when present.
    if extra_json and extra_json.exists():
        import json
        for entry in json.loads(extra_json.read_text(encoding="utf-8")):
            for fn, tbls in (entry.get("rpc") or {}).items():
                resolved[fn.lower()] = set(tbls) - READ_ONLY_TABLES
    return resolved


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
    # P2: Speaking (including /sessions/... per 1161-tra-lai.md!)
    if (
        p.startswith("/sessions/")
        or "speaking" in p
        or "speaking" in m
        or "cuecard" in p
        or "pronunciation" in p
    ):
        return (2, "Speaking hoàn thành/gửi bản ghi")
    # P1: Room save / submit (Reading, Listening, Writing, Mock rooms)
    if any(tok in p or tok in m for tok in (
        "reading", "listening", "writing", "essay", "mock", "exam", "room", "dictation",
    )) and any(act in p for act in (
        "save", "draft", "submit", "answer", "flush", "collect", "complete",
        "finish", "progress", "start", "resume", "regrade", "section", "attempt",
        "abandon", "playback", "paste-log", "writing", "score", "check", "sentence",
    )):
        return (1, "Lưu/nộp các phòng")
    # P3: Course lesson progress
    if "course" in p or "lesson" in p or "course" in m:
        return (3, "Tiến độ bài học khoá")
    # P4: Flashcards, vocab keep / archive / review / sets
    if any(tok in p or tok in m for tok in ("flashcard", "vocab", "srs", "lexeme", "deck", "word")):
        return (4, "Ôn thẻ/giữ từ/lưu trữ từ")
    # P5: Quiz / sentence lab / grammar diagnostics
    if any(tok in p or tok in m for tok in ("quiz", "sentence_lab", "sentence-lab", "placement", "grammar")):
        return (5, "Quiz & ngữ pháp")
    # P6: Profile & goals
    if any(tok in p or tok in m for tok in (
        "profile", "goal", "setting", "preference", "onboarding", "account", "student", "me",
    )):
        return (6, "Hồ sơ & mục tiêu")
    return (7, "Khác")


def _find_restricted_reason(path: str, touched_files: set[str]) -> str:
    reasons: list[str] = []
    if path.startswith(RESTRICTED_PREFIXES):
        reasons.append("/auth/*")
    for marker in RESTRICTED_MARKERS:
        if any(f.endswith(marker) for f in touched_files):
            reasons.append(marker)
    return ", ".join(sorted(set(reasons)))


def _merge_restricted(*reasons: str) -> str:
    parts: set[str] = set()
    for r in reasons:
        for item in r.split(","):
            item = item.strip()
            if item:
                parts.add(item)
    return ", ".join(sorted(parts))


def _disjoint_partition_reason(table: str, a: RouteInfo, b: RouteInfo) -> str | None:
    """Catch pairs that share a table name but provably target disjoint row partitions."""
    if table in ("writing_essays", "writing_drafts", "writing_assignments"):
        pa, pb = a.path.lower(), b.path.lower()
        a_self = "/self-practice" in pa
        b_self = "/self-practice" in pb
        a_assign = "/my-assignments" in pa or "/assignments" in pa
        b_assign = "/my-assignments" in pb or "/assignments" in pb
        a_mock = "/mock-exam" in pa
        b_mock = "/mock-exam" in pb
        if (a_self and (b_assign or b_mock)) or (b_self and (a_assign or a_mock)):
            return f"tách miền dòng trên `{table}`: tự luyện vs bài giao/thi thử (`is_self_practice` / `sitting_id`)"
        if (a_assign and b_mock) or (b_assign and a_mock):
            return f"tách miền dòng trên `{table}`: bài giao vs bài thi thử (`sitting_id`)"
    return None


def _can_disprove_same_row(table: str, a: RouteInfo, b: RouteInfo) -> tuple[bool, str]:
    part_reason = _disjoint_partition_reason(table, a, b)
    if part_reason:
        return True, part_reason
    return (False, "")


_HIGH_VALUE_TOKENS = (
    "/answers", "/submit", "/abandon", "/draft", "/paste-log", "/complete",
    "/full-test", "/pronunciation", "/playback", "/flush-ack", "/writing",
    "/progress", "/reset", "/retry", "/review", "/stacks", "/cards",
    "/diagnostics", "/controlled-rewrite", "/rewrite", "/sentences",
    "/start", "/sessions", "/attempts",
)


def _pair_score(p: PairRow) -> int:
    s = 0
    if p.route_a.module == p.route_b.module:
        s += 25
    elif p.route_a.domain_label == p.route_b.domain_label:
        s += 12
    # Downrank cross-cutting auth/session-revoke plumbing so domain races lead
    if p.table == "learner_active_sessions":
        s -= 30
    for lbl in (p.route_a.path, p.route_b.path):
        if any(tok in lbl for tok in _HIGH_VALUE_TOKENS):
            s += 10
    if p.kind == "W-W":
        s += 6
    elif p.kind == "SELF":
        s += 4
    if not p.route_a.restricted_reason and not p.route_b.restricted_reason:
        s += 5
    return s


_R, _L, _D = "/api/reading/test/attempts/{attempt_id}", "/api/listening/tests/attempts/{attempt_id}", "/api/listening/tests"
_W, _WS = "/api/writing/my-assignments/{assignment_id}", "/api/writing/self-practice/sessions"
_S, _MX = "/sessions/{session_id}", "/api/mock-exams/sittings/{sitting_id}"
_Q, _V, _F, _G = "/api/quiz/sessions/{session_id}", "/api/advanced-vocab", "/api/flashcards", "/api/grammar/diagnostics/sessions/{session_id}"
_DICT = f"POST {_D}/dictation/attempts/{{attempt_id}}/sentences/{{sentence_idx}}"

# Pairs the task sheet names as priorities (save/submit, complete/record, …). They take
# their slot before any automatic pick; a pair no table explains is reported, not hidden.
PRIORITY_ROUTE_PAIRS: tuple[tuple[str, str], ...] = (
    (f"PATCH {_R}/answers", f"POST {_R}/submit"),
    (f"PATCH {_R}/answers", f"POST {_R}/abandon"),
    (f"POST {_R}/submit", f"POST {_R}/abandon"),
    (f"PATCH {_R}/answers", f"PATCH {_R}/answers"),
    (f"PATCH {_L}/answers", f"POST {_L}/submit"),
    (f"PATCH {_L}/answers", f"POST {_L}/abandon"),
    (f"POST {_L}/submit", f"POST {_L}/abandon"),
    (f"POST {_L}/playback-started", f"POST {_L}/abandon"),
    (_DICT, f"POST {_D}/dictation/session"),
    (_DICT, _DICT),
    (f"POST {_D}/{{test_id}}/dictation/attempts", f"POST {_D}/dictation/session"),
    (f"PATCH {_W}/draft", f"POST {_W}/submit"),
    (f"POST {_W}/paste-log", f"POST {_W}/submit"),
    (f"PATCH {_W}/draft", f"PATCH {_W}/draft"),
    (f"PATCH {_WS}/{{session_id}}/draft", f"POST {_WS}/{{session_id}}/submit"),
    (f"POST {_WS}", f"PATCH {_WS}/{{session_id}}/draft"),
    (f"PATCH {_S}/complete", f"POST {_S}/responses"),
    (f"PATCH {_S}/complete", "POST /sessions/finalize-full-test"),
    (f"PATCH {_S}/complete", f"POST {_S}/pronunciation/full"),
    (f"POST {_MX}/sections/{{section}}/start", f"POST {_MX}/sections/{{section}}/submit"),
    (f"POST {_MX}/sections/{{section}}/flush-ack", f"POST {_MX}/sections/{{section}}/submit"),
    (f"POST {_MX}/attach", f"POST {_MX}/sections/{{section}}/start"),
    (f"POST {_Q}/progress", f"PATCH {_Q}"),
    (f"POST {_Q}/progress", "POST /api/quiz/banks/{bank_id}/reset"),
    (f"PATCH {_Q}", "POST /api/quiz/banks/{bank_id}/reset"),
    ("POST /api/quiz/course/writing", "POST /api/quiz/course/writing/revise"),
    ("POST /api/quiz/course/verdict", "POST /api/quiz/course/verdict"),
    ("POST /api/quiz/course/reading-solution", "POST /api/quiz/course/listening-solution"),
    ("PATCH /api/vocabulary/bank/{vocab_id}", f"POST {_F}/{{vocab_id}}/review"),
    ("POST /api/vocabulary/bank/{vocab_id}/accept", f"POST {_F}/stacks/{{stack_id}}/cards"),
    (f"DELETE {_F}/stacks/{{stack_id}}", f"POST {_F}/stacks/{{stack_id}}/cards"),
    (f"POST {_F}/{{vocab_id}}/review", f"POST {_F}/{{vocab_id}}/review"),
    (f"POST {_V}/practice/answer", f"POST {_V}/vocabulary/complete"),
    (f"POST {_V}/practice/answer", f"POST {_V}/practice/answer"),
    ("POST /api/vocabulary-sets/sessions/{session_id}/answers", "POST /api/vocabulary-sets/sessions/{session_id}/submit"),
    (f"POST {_G}/next", f"POST {_G}/responses"),
    (f"POST {_G}/responses", f"POST {_G}/complete"),
)
# Page-lease calls: real writes, but they never carry learner work.
_LEASE_SUFFIXES = ("/renderer-affinity", "/write-lease", "/write-lease/renew")


def _merge_by_route_pair(pairs: list[PairRow]) -> list[PairRow]:
    """One row per pair of routes: a run compares every written table at once."""
    merged: dict[tuple[str, ...], PairRow] = {}
    for p in pairs:
        key = tuple(sorted((p.route_a.label, p.route_b.label)))
        first = merged.get(key)
        if first is None:
            merged[key] = replace(p)
            continue
        first.table = ", ".join(sorted(set(first.table.split(", ")) | {p.table}))
        first.shared_keys = sorted(set(first.shared_keys) | set(p.shared_keys))
        if p.needs_postgres and not first.needs_postgres:
            first.needs_postgres = True
            first.note += "; cần Postgres"
    return list(merged.values())


def _build_pairs(routes: list[RouteInfo]) -> tuple[list[PairRow], list[DroppedPair], int]:
    all_pairs: list[PairRow] = []
    dropped: list[DroppedPair] = []
    seen: set[tuple[str, str, str, str]] = set()

    # 1. Self pairs (same route, different payload, read-modify-write on same table)
    for r in routes:
        rmw_tables = sorted(r.reads & r.all_writes)
        for t in rmw_tables:
            sig = ("SELF", t, r.label, r.label)
            if sig in seen:
                continue
            seen.add(sig)
            needs_pg = t in r.rpc_writes and t not in r.writes and t not in r.sql_writes
            parts = []
            if r.restricted_reason:
                parts.append(f"chỉ ghi bảng (cấm sửa: {r.restricted_reason})")
            else:
                parts.append("đọc rồi ghi (khác payload)")
            if needs_pg:
                parts.append("cần Postgres")
            all_pairs.append(PairRow(
                priority=r.priority,
                domain_label=r.domain_label,
                kind="SELF",
                table=t,
                route_a=r,
                route_b=r,
                shared_keys=sorted(r.write_keys.get(t) or r.read_keys.get(t) or set()),
                needs_postgres=needs_pg,
                note="; ".join(parts),
            ))

    # 2. Cross-route W-W and W-R pairs
    for i, a in enumerate(routes):
        aw = a.all_writes
        if not aw and not a.reads:
            continue
        for b in routes[i + 1:]:
            bw = b.all_writes
            common_ww = sorted(aw & bw)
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
                needs_pg = (t in ra.rpc_writes) or (t in rb.rpc_writes)
                parts = [f"chỉ ghi bảng (cấm sửa: {restr})"] if restr else ["hai route cùng ghi bảng"]
                if needs_pg:
                    parts.append("cần Postgres")
                all_pairs.append(PairRow(
                    priority=min(ra.priority, rb.priority),
                    domain_label=ra.domain_label if ra.priority <= rb.priority else rb.domain_label,
                    kind="W-W",
                    table=t,
                    route_a=ra,
                    route_b=rb,
                    shared_keys=shared,
                    needs_postgres=needs_pg,
                    note="; ".join(parts),
                ))

            for writer, reader in ((a, b), (b, a)):
                ww_set = aw & bw
                wr_tables = sorted((writer.all_writes & reader.reads) - ww_set)
                if not reader.all_writes:
                    continue
                for t in wr_tables:
                    drop, reason = _can_disprove_same_row(t, writer, reader)
                    if drop:
                        dropped.append(DroppedPair(t, writer.label, reader.label, reason))
                        continue
                    sig = ("W-R", t, writer.label, reader.label)
                    if sig in seen:
                        continue
                    seen.add(sig)
                    shared = sorted((writer.write_keys.get(t, set()) & reader.read_keys.get(t, set())) or (writer.write_keys.get(t, set()) | reader.read_keys.get(t, set())))
                    restr = _merge_restricted(writer.restricted_reason, reader.restricted_reason)
                    needs_pg = t in writer.rpc_writes
                    parts = [f"chỉ ghi bảng (cấm sửa: {restr})"] if restr else ["ghi bảng mà route kia đọc rồi ghi"]
                    if needs_pg:
                        parts.append("cần Postgres")
                    all_pairs.append(PairRow(
                        priority=min(writer.priority, reader.priority),
                        domain_label=writer.domain_label if writer.priority <= reader.priority else reader.domain_label,
                        kind="W-R",
                        table=t,
                        route_a=writer,
                        route_b=reader,
                        shared_keys=shared,
                        needs_postgres=needs_pg,
                        note="; ".join(parts),
                    ))

    for p in all_pairs:
        p.score = _pair_score(p)

    kind_rank = {"W-W": 0, "SELF": 1, "W-R": 2}
    all_pairs.sort(key=lambda p: (
        p.priority,
        -p.score,
        kind_rank.get(p.kind, 9),
        p.table,
        p.route_a.label,
        p.route_b.label,
    ))
    dropped.sort(key=lambda d: (d.table, d.route_a, d.route_b))

    # P7 no longer capped at 0 (1161-tra-lai.md point 4).
    per_priority_cap = {1: 18, 2: 12, 3: 6, 4: 10, 5: 6, 6: 5, 7: 3}
    per_table_cap = 5
    selected: list[PairRow] = []
    selected_sigs: set[tuple[str, str, str, str]] = set()
    table_counts: dict[str, int] = defaultdict(int)
    prio_counts: dict[int, int] = defaultdict(int)

    all_pairs = _merge_by_route_pair(all_pairs)
    by_routes = {tuple(sorted((p.route_a.label, p.route_b.label))): p for p in all_pairs}
    for named in PRIORITY_ROUTE_PAIRS:
        p = by_routes.get(tuple(sorted(named)))
        if p is None:
            continue
        selected.append(p)
        selected_sigs.add((p.kind, p.table, p.route_a.label, p.route_b.label))
        table_counts[p.table] += 1
        prio_counts[p.priority] += 1
    all_pairs = [p for p in all_pairs if not p.route_a.path.endswith(_LEASE_SUFFIXES)
                 and not p.route_b.path.endswith(_LEASE_SUFFIXES)]

    for p in all_pairs:
        if len(selected) >= MAX_PAIRS:
            break
        if prio_counts[p.priority] >= per_priority_cap.get(p.priority, 3):
            continue
        if table_counts[p.table] >= per_table_cap:
            continue
        sig = (p.kind, p.table, p.route_a.label, p.route_b.label)
        if sig in selected_sigs:
            continue
        selected.append(p)
        selected_sigs.add(sig)
        table_counts[p.table] += 1
        prio_counts[p.priority] += 1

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
    return selected, dropped, max(0, len(all_pairs) - len(selected))


def collect_routes(rpc_overlay_json: Path | None = None) -> list[RouteInfo]:
    from fastapi.routing import iter_route_contexts  # noqa: PLC0415
    import main  # noqa: PLC0415

    rpc_map = build_rpc_table_map_from_migrations(BACKEND_DIR / "migrations", rpc_overlay_json)
    analyzer = ImportGraphAnalyzer(BACKEND_DIR, rpc_map)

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
            analyzer.resolve_route(info)
            routes.append(info)

    routes.sort(key=lambda x: (x.priority, x.method, x.path))
    return routes


def _git_base_sha() -> str:
    try:
        return subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"],
            text=True,
        ).strip()
    except Exception:
        return "unknown"


def render_markdown(
    *,
    base_sha: str,
    routes: list[RouteInfo],
    selected: list[PairRow],
    dropped: list[DroppedPair],
    overflow: int,
) -> str:
    direct_w = sum(1 for r in routes if r.writes)
    rpc_only_w = sum(1 for r in routes if not r.writes and r.rpc_writes)
    sql_only_w = sum(1 for r in routes if not r.writes and not r.rpc_writes and r.sql_writes)
    any_w = sum(1 for r in routes if r.all_writes)
    prio_counts: dict[int, int] = defaultdict(int)
    for p in selected:
        prio_counts[p.priority] += 1

    lines: list[str] = [
        "# Mục 1161 (D-1519) — Bảng cặp hai lệnh ghi khác nhau (Commit 1 · v2)",
        "",
        f"- **SHA nền:** `{base_sha}`",
        "- **Nguồn:** `main.app` (bộ lọc `_is_student_write_route` theo Mục 873) + bộ dò đi theo **import thật**, theo cả đối số của `asyncio.to_thread` / `partial` / `lambda`, tái xuất `__init__.py`, **RPC** (phân tích định nghĩa hàm SQL mới nhất trong `migrations/*.sql`, tuỳ chọn phủ từ `duong-ghi-149.json`) và **SQL thẳng qua engine**.",
        "- **Trạng thái đo:** Commit 1 v2 chỉ lập bảng cặp (chưa đo hai luồng; Commit 2 chờ Xưởng soát bảng này và `768`/`1144` vào staging).",
        "- **Cấm sửa (chỉ ghi bảng):** `mock_exam_service.py`, `grading.py`, `/auth/*`, `access_code_permissions.py`.",
        "",
        "## Tổng hợp",
        "",
        f"- Tổng route ghi học viên từ `main.app`: **{len(routes)}**",
        f"- Route có ghi bảng: **{any_w}** (`.insert/.update/.upsert/.delete` trực tiếp: **{direct_w}**, chỉ qua RPC: **{rpc_only_w}**, chỉ qua SQL thẳng: **{sql_only_w}**)",
        f"- Cặp chọn vào bảng (trần `{MAX_PAIRS}`): **{len(selected)}** (P1: {prio_counts[1]}, P2: {prio_counts[2]}, P3: {prio_counts[3]}, P4: {prio_counts[4]}, P5: {prio_counts[5]}, P6: {prio_counts[6]}, P7: {prio_counts[7]})",
        f"- Cặp dựa vào RPC (`cần Postgres`): **{sum(1 for p in selected if p.needs_postgres)}**",
        f"- Cặp vượt trần để ngoài: **{overflow}**",
        f"- Cặp bỏ (tách miền dòng): **{len(dropped)}**",
        "",
        "## Bảng cặp ưu tiên (tối đa 60 cặp)",
        "",
        "| # | Ưu tiên | Loại | Bảng chung | Route A | Route B | Khoá chung | Ghi chú | Trạng thái |",
        "|---:|---|---|---|---|---|---|---|---|",
    ]
    for idx, p in enumerate(selected, start=1):
        keys = ", ".join(f"`{k}`" for k in p.shared_keys) if p.shared_keys else "*(chưa rõ khoá tĩnh)*"
        route_b = "*(tự cặp, khác payload)*" if p.kind == "SELF" else f"`{p.route_b.label}`"
        status = "cần Postgres" if p.needs_postgres else "chưa đo"
        lines.append(
            f"| {idx} | P{p.priority} {p.domain_label} | `{p.kind}` | `{p.table}` | `{p.route_a.label}` | {route_b} | {keys} | {p.note} | {status} |"
        )

    shown = {frozenset((p.route_a.label, p.route_b.label)) for p in selected}
    unexplained = [pair for pair in PRIORITY_ROUTE_PAIRS if frozenset(pair) not in shown]
    if unexplained:
        lines.extend(["", "## Cặp ưu tiên mà bộ dò không thấy bảng chung (có thể nối nhau bằng khoá ngoại hoặc trigger; cần Postgres)", ""])
        lines.extend(f"- `{a}` với `{b}`" for a, b in unexplained)

    lines.extend([
        "",
        "## Các cặp bỏ (tách miền dòng)",
        "",
    ])
    if not dropped:
        lines.append("- *(Không có cặp nào bị bỏ ở mức phân tích tĩnh.)*")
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
    parser = argparse.ArgumentParser(description="Build deterministic pair table for Mục 1161 Commit 1 (v2).")
    parser.add_argument("--out", type=Path, required=True, help="Output Markdown path.")
    parser.add_argument("--rpc-json", type=Path, default=None, help="Optional Postgres-verified RPC overlay JSON.")
    args = parser.parse_args()

    default_rpc_json = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1161/duong-ghi-149.json")
    rpc_json = args.rpc_json if args.rpc_json is not None else (default_rpc_json if default_rpc_json.exists() else None)

    base_sha = _git_base_sha()
    routes = collect_routes(rpc_overlay_json=rpc_json)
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
        f"base={base_sha[:9]} routes={len(routes)} any_writes={sum(1 for r in routes if r.all_writes)} "
        f"direct={sum(1 for r in routes if r.writes)} rpc_only={sum(1 for r in routes if not r.writes and r.rpc_writes)} "
        f"sql_only={sum(1 for r in routes if not r.writes and not r.rpc_writes and r.sql_writes)} "
        f"selected={len(selected)} overflow={overflow} dropped={len(dropped)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
