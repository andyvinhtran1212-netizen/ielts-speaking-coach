"""Static PostgREST schema reference check against SQL migrations (D-291 / SCHEMA-REFS-CI-CHECK-1).

Builds ``table -> columns`` (plus views and RPC functions) by replaying
``backend/migrations/*.sql`` in numeric order:
- ``CREATE TABLE``
- ``ALTER TABLE ... ADD [COLUMN] / RENAME [COLUMN] / DROP [COLUMN] / RENAME TO``
- ``DROP TABLE``
- ``CREATE [OR REPLACE] [MATERIALIZED] VIEW`` (recorded as ``unchecked`` warning-only;
  view SELECT lists are intentionally not parsed)
- ``CREATE [OR REPLACE] FUNCTION`` (for ``.rpc("fn_name", ...)`` checks)

Scans Python ASTs for literal PostgREST calls:
- ``.table("t").select("...")``
- filter/order builders (``.eq``, ``.neq``, ``.gt``, ``.gte``, ``.lt``, ``.lte``,
  ``.is_``, ``.in_``, ``.like``, ``.ilike``, ``.contains``, ``.contained_by``,
  ``.overlaps``, ``.text_search``, ``.match``, ``.order``)
- dict literal keys in ``.insert({...})``, ``.update({...})``, ``.upsert({...})``
- ``.rpc("fn_name", ...)``

Intentionally out of scope (documented per D-291):
- f-string / dynamically constructed ``.select(...)`` strings
- raw SQL strings inside operational scripts or migrations
- embedded PostgREST relation selectors (``cohorts(id, name)``, ``cohorts.is_active``, ``users!fk(...)``)
- live ``information_schema`` database reads
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable, Sequence

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MIGRATIONS_DIR = REPO_ROOT / "backend" / "migrations"
DEFAULT_BASELINE_PATH = REPO_ROOT / "backend" / "schema" / "baseline_columns.json"
DEFAULT_ALLOWLIST_PATH = REPO_ROOT / "backend" / "schema" / "schema_refs_allow.tsv"
DEFAULT_CODE_DIRS = (
    REPO_ROOT / "backend" / "routers",
    REPO_ROOT / "backend" / "services",
    REPO_ROOT / "backend" / "models",
    REPO_ROOT / "backend" / "jobs",
    REPO_ROOT / "backend" / "scripts",
    REPO_ROOT / "backend" / "main.py",
    REPO_ROOT / "backend" / "database.py",
    REPO_ROOT / "backend" / "config.py",
    REPO_ROOT / "backend" / "canonical_text_guard.py",
)

_MIG_SORT_RE = re.compile(r"^(\d+)([a-z]?)_")
_IDENT_TOKEN = r'(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)'
_QUAL_IDENT = rf"(?:{_IDENT_TOKEN}\s*\.\s*)?{_IDENT_TOKEN}"
_SIMPLE_COL_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

_TABLE_CONSTRAINT_STARTERS = frozenset({
    "constraint",
    "primary",
    "foreign",
    "unique",
    "check",
    "exclude",
    "like",
})

_ALTER_ADD_NON_COLUMN = frozenset({
    "constraint",
    "primary",
    "foreign",
    "unique",
    "check",
    "exclude",
})

_CREATE_FUNC_RE = re.compile(
    rf"\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+({_QUAL_IDENT})\s*\(",
    re.IGNORECASE,
)
_CREATE_VIEW_RE = re.compile(
    rf"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?({_QUAL_IDENT})\b",
    re.IGNORECASE,
)
_CREATE_TABLE_RE = re.compile(
    rf"\bCREATE\s+(?:(TEMP|TEMPORARY)\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?({_QUAL_IDENT})\s*\(",
    re.IGNORECASE,
)
_DROP_TABLE_RE = re.compile(
    rf"\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?({_QUAL_IDENT}(?:\s*,\s*{_QUAL_IDENT})*)",
    re.IGNORECASE,
)
_ALTER_TABLE_RE = re.compile(
    rf"\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?({_QUAL_IDENT})\s+",
    re.IGNORECASE,
)

_RENAME_TABLE_ACTION_RE = re.compile(
    rf"^RENAME\s+TO\s+({_IDENT_TOKEN})\b",
    re.IGNORECASE,
)
_RENAME_COL_ACTION_RE = re.compile(
    rf"^RENAME\s+(?:(COLUMN|CONSTRAINT)\s+)?({_IDENT_TOKEN})\s+TO\s+({_IDENT_TOKEN})\b",
    re.IGNORECASE,
)
_DROP_COL_ACTION_RE = re.compile(
    rf"^DROP\s+(?:(COLUMN|CONSTRAINT)\s+)?(?:IF\s+EXISTS\s+)?({_IDENT_TOKEN})\b",
    re.IGNORECASE,
)
_ADD_COL_ACTION_RE = re.compile(
    rf"^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?({_IDENT_TOKEN})\b",
    re.IGNORECASE,
)

_FILTER_FIRST_ARG_METHODS = frozenset({
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "is_",
    "in_",
    "like",
    "ilike",
    "contains",
    "contained_by",
    "overlaps",
    "text_search",
})
_WRITE_METHODS = frozenset({"insert", "update", "upsert"})
_PASSTHROUGH_CHAIN_METHODS = frozenset({
    "select",
    "order",
    "limit",
    "range",
    "single",
    "maybe_single",
    "csv",
    "or_",
    "filter",
    "not_",
    "match",
    *_FILTER_FIRST_ARG_METHODS,
    *_WRITE_METHODS,
    "delete",
})


@dataclass
class Schema:
    tables: dict[str, set[str]] = field(default_factory=dict)
    unchecked_tables: set[str] = field(default_factory=set)
    functions: set[str] = field(default_factory=set)


@dataclass(frozen=True)
class SchemaViolation:
    file: str
    line: int
    target: str
    reason: str

    def format(self) -> str:
        return f"{self.file}:{self.line} {self.target} — {self.reason}"


@dataclass
class CheckResult:
    violations: list[SchemaViolation] = field(default_factory=list)
    unchecked_touches: dict[str, int] = field(default_factory=dict)


def _migration_sort_key(path: Path) -> tuple[int, str, str]:
    match = _MIG_SORT_RE.match(path.name)
    if match:
        return (int(match.group(1)), match.group(2), path.name)
    return (10**9, "", path.name)


def _strip_sql_comments(sql: str) -> str:
    """Replace ``-- ...`` and ``/* ... */`` comments with spaces while keeping line breaks and ``'...'`` literals."""
    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch == "'":
            out.append(ch)
            i += 1
            while i < n:
                c = sql[i]
                out.append(c)
                i += 1
                if c == "'":
                    if i < n and sql[i] == "'":
                        out.append(sql[i])
                        i += 1
                    else:
                        break
        elif ch == "-" and i + 1 < n and sql[i + 1] == "-":
            i += 2
            while i < n and sql[i] != "\n":
                i += 1
            out.append(" ")
        elif ch == "/" and i + 1 < n and sql[i + 1] == "*":
            i += 2
            while i < n and not (sql[i] == "*" and i + 1 < n and sql[i + 1] == "/"):
                if sql[i] == "\n":
                    out.append("\n")
                i += 1
            i += 2
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _unquote_ident(token: str) -> str:
    token = token.strip()
    if token.startswith('"') and token.endswith('"') and len(token) >= 2:
        return token[1:-1].lower()
    return token.lower()


def _normalize_object_name(raw: str) -> tuple[str, str]:
    """Return ``(schema_name, object_name)`` lowercased."""
    parts = [p.strip() for p in raw.split(".", 1)]
    if len(parts) == 2:
        return _unquote_ident(parts[0]), _unquote_ident(parts[1])
    return "public", _unquote_ident(parts[0])


def _public_name(raw: str) -> str | None:
    schema_name, obj_name = _normalize_object_name(raw)
    if schema_name != "public" or not obj_name:
        return None
    return obj_name


def _find_matching_paren(text: str, open_idx: int) -> int:
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "'":
            i += 1
            while i < n:
                if text[i] == "'":
                    if i + 1 < n and text[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _find_statement_end(text: str, start_idx: int) -> int:
    depth = 0
    i = start_idx
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "'":
            i += 1
            while i < n:
                if text[i] == "'":
                    if i + 1 < n and text[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif ch == ";" and depth == 0:
            return i
        i += 1
    return n


def _split_top_level_commas(text: str) -> list[str]:
    items: list[str] = []
    buf: list[str] = []
    depth = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch == "'":
            buf.append(ch)
            i += 1
            while i < n:
                c = text[i]
                buf.append(c)
                i += 1
                if c == "'":
                    if i < n and text[i] == "'":
                        buf.append(text[i])
                        i += 1
                    else:
                        break
            continue
        if ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            items.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _parse_create_table_columns(body: str) -> set[str]:
    cols: set[str] = set()
    for item in _split_top_level_commas(body):
        if not item:
            continue
        if item.startswith('"'):
            end_q = item.find('"', 1)
            if end_q > 1:
                cols.add(item[1:end_q].lower())
            continue
        first_match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\b", item)
        if not first_match:
            continue
        word = first_match.group(1).lower()
        if word in _TABLE_CONSTRAINT_STARTERS:
            continue
        cols.add(word)
    return cols


def _apply_alter_table(schema: Schema, table_name: str, actions_sql: str) -> None:
    current_table = table_name
    for action in _split_top_level_commas(actions_sql):
        if not action:
            continue
        rename_tbl = _RENAME_TABLE_ACTION_RE.match(action)
        if rename_tbl:
            new_table = _unquote_ident(rename_tbl.group(1))
            if current_table in schema.tables:
                schema.tables[new_table] = schema.tables.pop(current_table)
            if current_table in schema.unchecked_tables:
                schema.unchecked_tables.discard(current_table)
                schema.unchecked_tables.add(new_table)
            current_table = new_table
            continue

        rename_col = _RENAME_COL_ACTION_RE.match(action)
        if rename_col:
            kind_kw = (rename_col.group(1) or "").lower()
            if kind_kw == "constraint":
                continue
            old_col = _unquote_ident(rename_col.group(2))
            new_col = _unquote_ident(rename_col.group(3))
            if current_table in schema.tables:
                schema.tables[current_table].discard(old_col)
                schema.tables[current_table].add(new_col)
            continue

        drop_col = _DROP_COL_ACTION_RE.match(action)
        if drop_col:
            kind_kw = (drop_col.group(1) or "").lower()
            col = _unquote_ident(drop_col.group(2))
            if kind_kw == "constraint" or col == "constraint":
                continue
            if current_table in schema.tables:
                schema.tables[current_table].discard(col)
            continue

        add_col = _ADD_COL_ACTION_RE.match(action)
        if add_col:
            raw_token = add_col.group(1)
            unquoted = _unquote_ident(raw_token)
            if not raw_token.startswith('"') and unquoted in _ALTER_ADD_NON_COLUMN:
                continue
            if current_table in schema.tables:
                schema.tables[current_table].add(unquoted)


def load_baseline(baseline_path: Path | None) -> Schema:
    schema = Schema()
    if baseline_path is None or not baseline_path.is_file():
        return schema
    raw = json.loads(baseline_path.read_text(encoding="utf-8"))
    tables = raw.get("tables") if isinstance(raw, dict) else {}
    if not isinstance(tables, dict):
        return schema
    for name, meta in tables.items():
        tname = name.strip().lower()
        if not tname or not isinstance(meta, dict):
            continue
        if meta.get("unchecked", True):
            schema.unchecked_tables.add(tname)
        else:
            cols = {str(c).strip().lower() for c in (meta.get("columns") or []) if str(c).strip()}
            schema.tables[tname] = cols
    return schema


def load_allowlist(allowlist_path: Path | None) -> set[str]:
    allowed: set[str] = set()
    if allowlist_path is None or not allowlist_path.is_file():
        return allowed
    for lineno, raw_line in enumerate(allowlist_path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = raw_line.split("\t", 1)
        if len(parts) != 2 or not parts[0].strip() or not parts[1].strip():
            raise ValueError(f"{allowlist_path}:{lineno}: allow-list entry requires '<target>\\t<reason>'")
        allowed.add(parts[0].strip().lower())
    return allowed


def build_schema(migrations_dir: Path, baseline_path: Path | None = None) -> Schema:
    schema = load_baseline(baseline_path)
    migration_files = sorted(migrations_dir.glob("*.sql"), key=_migration_sort_key)
    for mig_path in migration_files:
        cleaned = _strip_sql_comments(mig_path.read_text(encoding="utf-8", errors="replace"))
        for fn_match in _CREATE_FUNC_RE.finditer(cleaned):
            fn_name = _public_name(fn_match.group(1))
            if fn_name:
                schema.functions.add(fn_name)

        events: list[tuple[int, str, re.Match[str]]] = []
        for kind, pattern in (
            ("create_view", _CREATE_VIEW_RE),
            ("create_table", _CREATE_TABLE_RE),
            ("drop_table", _DROP_TABLE_RE),
            ("alter_table", _ALTER_TABLE_RE),
        ):
            for match in pattern.finditer(cleaned):
                events.append((match.start(), kind, match))
        events.sort(key=lambda e: e[0])

        for _pos, kind, match in events:
            if kind == "create_view":
                vname = _public_name(match.group(1))
                if vname:
                    schema.tables.pop(vname, None)
                    schema.unchecked_tables.add(vname)
            elif kind == "create_table":
                if match.group(1):  # TEMP / TEMPORARY
                    continue
                tname = _public_name(match.group(2))
                if not tname:
                    continue
                open_paren = match.end() - 1
                close_paren = _find_matching_paren(cleaned, open_paren)
                if close_paren < 0:
                    continue
                cols = _parse_create_table_columns(cleaned[open_paren + 1 : close_paren])
                if tname in schema.unchecked_tables:
                    continue
                schema.tables.setdefault(tname, set()).update(cols)
            elif kind == "drop_table":
                for raw_tbl in _split_top_level_commas(match.group(1)):
                    cleaned_tbl = re.sub(r"\s+(?:CASCADE|RESTRICT)\s*$", "", raw_tbl, flags=re.IGNORECASE)
                    tname = _public_name(cleaned_tbl)
                    if tname:
                        schema.tables.pop(tname, None)
                        schema.unchecked_tables.discard(tname)
            elif kind == "alter_table":
                tname = _public_name(match.group(1))
                if not tname:
                    continue
                stmt_end = _find_statement_end(cleaned, match.end())
                _apply_alter_table(schema, tname, cleaned[match.end() : stmt_end])
    return schema


def _parse_select_columns(select_str: str) -> list[str]:
    cols: list[str] = []
    for raw_item in _split_top_level_commas(select_str):
        item = raw_item.strip()
        if not item or item == "*":
            continue
        # Skip PostgREST embedded relations: `rel(a,b)`, `rel!fk(a)`, `alias:rel(a)`, `rel.col`, `rel.count()`.
        if "(" in item or ")" in item or "!" in item or "." in item:
            continue
        if "::" in item:
            item = item.split("::", 1)[0].strip()
        if ":" in item:
            item = item.split(":", 1)[1].strip()
        for arrow in ("->>", "->"):
            if arrow in item:
                item = item.split(arrow, 1)[0].strip()
        if item == "*" or not item:
            continue
        if _SIMPLE_COL_RE.match(item):
            cols.append(item.lower())
    return cols


def _extract_filter_column(raw: str) -> str | None:
    col = raw.strip()
    if not col or "." in col or "(" in col or ")" in col or "!" in col:
        return None
    for arrow in ("->>", "->"):
        if arrow in col:
            col = col.split(arrow, 1)[0].strip()
    if _SIMPLE_COL_RE.match(col):
        return col.lower()
    return None


def _str_literal(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _dict_string_keys(node: ast.AST) -> list[tuple[str, int]]:
    out: list[tuple[str, int]] = []
    dicts: list[ast.Dict] = []
    if isinstance(node, ast.Dict):
        dicts.append(node)
    elif isinstance(node, (ast.List, ast.Tuple)):
        dicts.extend(el for el in node.elts if isinstance(el, ast.Dict))
    for d in dicts:
        for k in d.keys:
            s = _str_literal(k)
            if s is not None:
                col = _extract_filter_column(s)
                if col:
                    out.append((col, k.lineno))
    return out


class _FileScanner(ast.NodeVisitor):
    def __init__(
        self,
        rel_file: str,
        schema: Schema,
        allowlist: set[str],
        result: CheckResult,
    ) -> None:
        self.rel_file = rel_file
        self.schema = schema
        self.allowlist = allowlist
        self.result = result
        self.env_stack: list[dict[str, str | None]] = [{}]
        self.seen_violations: set[tuple[int, str]] = set()

    @property
    def env(self) -> dict[str, str | None]:
        return self.env_stack[-1]

    def _is_allowed(self, target: str) -> bool:
        low = target.lower()
        if low in self.allowlist:
            return True
        if low.startswith("rpc.") and low[4:] in self.allowlist:
            return True
        return False

    def _record_violation(self, line: int, target: str, reason: str) -> None:
        if self._is_allowed(target):
            return
        key = (line, target)
        if key in self.seen_violations:
            return
        self.seen_violations.add(key)
        self.result.violations.append(
            SchemaViolation(file=self.rel_file, line=line, target=target, reason=reason)
        )

    def _check_table(self, table: str, line: int) -> bool:
        """Return True when ``table`` is strictly column-checked, False when unchecked or unknown."""
        if table in self.schema.unchecked_tables:
            self.result.unchecked_touches[table] = self.result.unchecked_touches.get(table, 0) + 1
            return False
        if table not in self.schema.tables:
            if table.lower() not in self.allowlist:
                self._record_violation(line, table, "bảng không có trong migrations/baseline")
            return False
        return True

    def _check_column(self, table: str, col: str, line: int) -> None:
        if table in self.schema.unchecked_tables:
            return
        if table not in self.schema.tables:
            return
        if table.lower() in self.allowlist:
            return
        if col not in self.schema.tables[table]:
            self._record_violation(
                line,
                f"{table}.{col}",
                "cột không có trong migrations/baseline",
            )

    def _resolve_query_table(self, expr: ast.AST) -> str | None:
        if isinstance(expr, ast.Name):
            return self.env.get(expr.id)
        if isinstance(expr, ast.Attribute):
            if expr.attr in _PASSTHROUGH_CHAIN_METHODS:
                return self._resolve_query_table(expr.value)
            return None
        if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute):
            method = expr.func.attr
            if method == "table" and expr.args:
                # Reject `storage.from_(...)`; `.table("name")` is PostgREST table root.
                tname = _str_literal(expr.args[0])
                if tname and _SIMPLE_COL_RE.match(tname.strip()):
                    return tname.strip().lower()
                return None
            if method in _PASSTHROUGH_CHAIN_METHODS:
                return self._resolve_query_table(expr.func.value)
        return None

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self.env_stack.append({})
        self.generic_visit(node)
        self.env_stack.pop()

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self.env_stack.append({})
        self.generic_visit(node)
        self.env_stack.pop()

    def visit_Assign(self, node: ast.Assign) -> None:
        self.visit(node.value)
        resolved = self._resolve_query_table(node.value)
        for target in node.targets:
            if isinstance(target, ast.Name):
                self.env[target.id] = resolved
            else:
                self.visit(target)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if node.value is not None:
            self.visit(node.value)
            resolved = self._resolve_query_table(node.value)
            if isinstance(node.target, ast.Name):
                self.env[node.target.id] = resolved

    def visit_If(self, node: ast.If) -> None:
        self.visit(node.test)
        before = dict(self.env)
        for stmt in node.body:
            self.visit(stmt)
        after_body = dict(self.env)
        self.env_stack[-1] = dict(before)
        for stmt in node.orelse:
            self.visit(stmt)
        after_else = dict(self.env)
        merged: dict[str, str | None] = {}
        for key in set(after_body) | set(after_else):
            b_val = after_body.get(key)
            e_val = after_else.get(key)
            merged[key] = b_val if b_val == e_val else None
        self.env_stack[-1] = merged

    def visit_Call(self, node: ast.Call) -> None:
        self.generic_visit(node)
        if not isinstance(node.func, ast.Attribute):
            return
        method = node.func.attr

        if method == "rpc" and node.args:
            fn_raw = _str_literal(node.args[0])
            if fn_raw and _SIMPLE_COL_RE.match(fn_raw.strip()):
                fn_name = fn_raw.strip().lower()
                if fn_name not in self.schema.functions:
                    self._record_violation(
                        node.lineno,
                        f"rpc.{fn_name}",
                        "hàm RPC không có trong migrations",
                    )
            return

        if method == "table" and node.args:
            tname = _str_literal(node.args[0])
            if tname and _SIMPLE_COL_RE.match(tname.strip()):
                self._check_table(tname.strip().lower(), node.lineno)
            return

        table = self._resolve_query_table(node.func.value)
        if not table:
            return
        if not self._check_table(table, node.lineno):
            return

        if method == "select" and node.args:
            sel = _str_literal(node.args[0])
            if sel is not None:
                for col in _parse_select_columns(sel):
                    self._check_column(table, col, node.args[0].lineno)
        elif method in _FILTER_FIRST_ARG_METHODS and node.args:
            raw_col = _str_literal(node.args[0])
            if raw_col is not None:
                col = _extract_filter_column(raw_col)
                if col:
                    self._check_column(table, col, node.args[0].lineno)
        elif method == "order" and node.args:
            has_foreign = any(
                kw.arg in ("foreign_table", "referenced_table") and kw.value is not None
                for kw in node.keywords
            )
            if not has_foreign:
                raw_col = _str_literal(node.args[0])
                if raw_col is not None:
                    col = _extract_filter_column(raw_col)
                    if col:
                        self._check_column(table, col, node.args[0].lineno)
        elif method == "match" and node.args:
            for col, line in _dict_string_keys(node.args[0]):
                self._check_column(table, col, line)
        elif method in _WRITE_METHODS and node.args:
            for col, line in _dict_string_keys(node.args[0]):
                self._check_column(table, col, line)
            if method == "upsert":
                for kw in node.keywords:
                    if kw.arg == "on_conflict":
                        oc = _str_literal(kw.value)
                        if oc:
                            for part in oc.split(","):
                                col = _extract_filter_column(part)
                                if col:
                                    self._check_column(table, col, kw.value.lineno)


def _iter_python_files(paths: Iterable[Path]) -> list[Path]:
    files: set[Path] = set()
    for p in paths:
        if p.is_file() and p.suffix == ".py":
            files.add(p)
        elif p.is_dir():
            for child in p.rglob("*.py"):
                if "__pycache__" in child.parts or "agent-config" in child.parts:
                    continue
                files.add(child)
    return sorted(files)


def check_schema_refs(
    migrations_dir: Path,
    code_paths: Sequence[Path] | Path,
    *,
    baseline_path: Path | None = None,
    allowlist_path: Path | None = None,
    rel_root: Path | None = None,
) -> CheckResult:
    """Pure entry point: build schema from ``migrations_dir`` and scan ``code_paths``."""
    if isinstance(code_paths, Path):
        paths = [code_paths]
    else:
        paths = list(code_paths)
    if rel_root is None:
        rel_root = paths[0] if len(paths) == 1 and paths[0].is_dir() else REPO_ROOT

    schema = build_schema(migrations_dir, baseline_path=baseline_path)
    allowlist = load_allowlist(allowlist_path)
    result = CheckResult()

    for py_file in _iter_python_files(paths):
        source = py_file.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(py_file))
        try:
            rel = str(py_file.relative_to(rel_root))
        except ValueError:
            rel = str(py_file)
        scanner = _FileScanner(rel, schema, allowlist, result)
        scanner.visit(tree)

    result.violations.sort(key=lambda v: (v.file, v.line, v.target))
    return result


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify PostgREST table/column/RPC references against SQL migrations.")
    parser.add_argument("--migrations", type=Path, default=DEFAULT_MIGRATIONS_DIR)
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE_PATH)
    parser.add_argument("--allowlist", type=Path, default=DEFAULT_ALLOWLIST_PATH)
    parser.add_argument("--code", type=Path, nargs="*", default=None)
    args = parser.parse_args(argv)

    start = time.monotonic()
    code_paths = list(args.code) if args.code else list(DEFAULT_CODE_DIRS)
    result = check_schema_refs(
        args.migrations,
        code_paths,
        baseline_path=args.baseline,
        allowlist_path=args.allowlist,
        rel_root=REPO_ROOT,
    )
    elapsed = time.monotonic() - start

    if result.unchecked_touches:
        summary = ", ".join(f"{t} ({n})" for t, n in sorted(result.unchecked_touches.items()))
        print(
            f"[schema-refs] warning: skipped strict column checks on unchecked tables/views: {summary}",
            file=sys.stderr,
        )

    if result.violations:
        for violation in result.violations:
            print(violation.format(), file=sys.stderr)
        print(
            f"[schema-refs] FAILED: {len(result.violations)} violation(s) in {elapsed:.2f}s "
            "(scope note: dynamic f-strings, raw SQL, and unchecked baseline/views are not strictly covered).",
            file=sys.stderr,
        )
        return 1

    print(
        f"[schema-refs] OK: 0 violations in {elapsed:.2f}s "
        "(scope note: dynamic f-strings, raw SQL, and unchecked baseline/views are warning-only / not covered)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
