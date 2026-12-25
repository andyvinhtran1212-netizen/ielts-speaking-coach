"""Strict relational in-memory fake DB for Mục 909 (D-1181) SAME-FACT-MAP-1.

Enforces Phản biện conditions:
  1. Applies real filters, sorting, pagination, and exact counts.
  2. Raises UnsupportedFakeDBError on any unsupported filter/method/RPC.
  3. Validates queried/written table columns against backend/migrations/*.sql
     (raises UnsupportedColumnError instead of silently returning empty rows).
  4. Tracks every write so auto-reconciling routes are detected objectively.
  5. Provides a deterministic clone() helper and network-block helper.
"""

from __future__ import annotations

import copy
import json
import re
import socket
import subprocess
from contextlib import contextmanager
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from functools import lru_cache
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Iterable, Optional

REPO_ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS_DIR = REPO_ROOT / "backend" / "migrations"


class UnsupportedFakeDBError(AssertionError):
    """Raised when a route uses a filter, modifier, or RPC the fake DB lacks."""


class UnsupportedColumnError(AssertionError):
    """Raised when a query selects, filters, or writes a column absent from migrations."""


def _strip_sql_comments(sql: str) -> str:
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.DOTALL)
    lines = []
    for line in sql.splitlines():
        if "--" in line:
            # Keep '--' only if inside single quotes (simple scan)
            in_q = False
            cut = None
            for i, ch in enumerate(line):
                if ch == "'":
                    in_q = not in_q
                elif ch == "-" and not in_q and i + 1 < len(line) and line[i + 1] == "-":
                    cut = i
                    break
            if cut is not None:
                line = line[:cut]
        lines.append(line)
    return "\n".join(lines)


def _split_top_level_commas(text: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    in_q = False
    for ch in text:
        if ch == "'":
            in_q = not in_q
        elif not in_q:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth = max(0, depth - 1)
            elif ch == "," and depth == 0:
                part = "".join(buf).strip()
                if part:
                    parts.append(part)
                buf = []
                continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _ident(raw: str) -> str:
    tok = raw.strip().strip('"').split(".")[-1].strip('"')
    return tok.lower()


_CONSTRAINT_KEYWORDS = frozenset({
    "constraint", "primary", "foreign", "unique", "check", "exclude", "like",
})


@lru_cache(maxsize=1)
def load_migration_schema() -> dict[str, set[str]]:
    """Parse table columns from backend/migrations/*.sql (CREATE TABLE + ALTER ADD COLUMN)."""
    schema: dict[str, set[str]] = {}
    if not MIGRATIONS_DIR.exists():
        return schema

    create_re = re.compile(
        r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?\"?([a-zA-Z_][a-zA-Z0-9_]*)\"?\s*\(",
        re.IGNORECASE,
    )
    alter_re = re.compile(
        r"ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:public\.)?\"?([a-zA-Z_][a-zA-Z0-9_]*)\"?\s+([^;]+);",
        re.IGNORECASE | re.DOTALL,
    )
    add_col_re = re.compile(
        r"ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?\"?([a-zA-Z_][a-zA-Z0-9_]*)\"?",
        re.IGNORECASE,
    )

    for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
        raw = path.read_text(encoding="utf-8", errors="ignore")
        sql = _strip_sql_comments(raw)

        for m in create_re.finditer(sql):
            tname = m.group(1).lower()
            cols = schema.setdefault(tname, set())
            start = m.end()
            depth = 1
            in_q = False
            end = start
            while end < len(sql) and depth > 0:
                ch = sql[end]
                if ch == "'":
                    in_q = not in_q
                elif not in_q:
                    if ch == "(":
                        depth += 1
                    elif ch == ")":
                        depth -= 1
                end += 1
            body = sql[start:end - 1]
            for item in _split_top_level_commas(body):
                first = item.split()[0].strip('"').lower() if item.split() else ""
                if not first or first in _CONSTRAINT_KEYWORDS:
                    continue
                if re.match(r"^[a-zA-Z_][a-zA-Z0-9_]*$", first):
                    cols.add(first)

        for m in alter_re.finditer(sql):
            tname = m.group(1).lower()
            body = m.group(2)
            for cm in add_col_re.finditer(body):
                schema.setdefault(tname, set()).add(cm.group(1).lower())

    # View aliases verified in migrations (views inherit base table columns).
    if "writing_feedback" in schema:
        schema["writing_feedback_current"] = set(schema["writing_feedback"])
    # Pre-migration Supabase bootstrap tables (created before backend/migrations/001*).
    # Keep column lists minimal and exact; unknown columns still raise UnsupportedColumnError.
    schema.setdefault("sessions", set()).update({
        "id", "user_id", "status", "overall_band", "completed_at", "created_at", "updated_at",
    })
    # Ensure auth/view helpers aren't misflagged when queried directly.
    schema.setdefault("writing_ai_score_snapshots", set())
    return schema


def _parse_iso_dt(value: Any) -> Optional[datetime]:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _compare_values(left: Any, right: Any) -> int:
    if left == right:
        return 0
    ldt, rdt = _parse_iso_dt(left), _parse_iso_dt(right)
    if ldt is not None and rdt is not None:
        return -1 if ldt < rdt else (1 if ldt > rdt else 0)
    try:
        if left < right:
            return -1
        if left > right:
            return 1
        return 0
    except TypeError:
        ls, rs = str(left), str(right)
        return -1 if ls < rs else (1 if ls > rs else 0)


def _like_match(value: Any, pattern: str, *, case_insensitive: bool) -> bool:
    if value is None:
        return False
    text = str(value)
    pat = str(pattern)
    if case_insensitive:
        text = text.lower()
        pat = pat.lower()
    # Translate SQL LIKE wildcards (% and _) to fnmatch glob.
    glob = []
    for ch in pat:
        if ch == "%":
            glob.append("*")
        elif ch == "_":
            glob.append("?")
        elif ch in ("*", "?", "["):
            glob.append(f"[{ch}]")
        else:
            glob.append(ch)
    return fnmatchcase(text, "".join(glob))


def _parse_select_cols(cols: str) -> list[str]:
    """Extract top-level column names from a PostgREST select string.

    Embedded relations like ``students(id, full_name)`` are checked separately
    and skipped as bare column names on the parent table.
    """
    if not cols or cols.strip() == "*":
        return []
    out: list[str] = []
    for part in _split_top_level_commas(cols):
        p = part.strip()
        if not p or p == "*":
            continue
        if "(" in p:
            continue  # read by _parse_embeds, which rejects what it cannot serve
        # Handle alias:col
        if ":" in p:
            p = p.split(":", 1)[1].strip()
        # Handle cast ::type
        if "::" in p:
            p = p.split("::", 1)[0].strip()
        out.append(_ident(p))
    return out


# (parent table, embedded table) -> foreign key on the parent. Anything else is refused.
_EMBED_KEYS = {("writing_assignments", "writing_prompts"): "prompt_id"}


def _parse_embeds(table: str, cols: str) -> list[tuple[str, str, list[str]]]:
    out: list[tuple[str, str, list[str]]] = []
    for part in _split_top_level_commas(cols or ""):
        m = re.fullmatch(r"([a-z_]+)\(([a-z_, ]+)\)", part.strip())
        if m and (table, m.group(1)) in _EMBED_KEYS:
            out.append((m.group(1), _EMBED_KEYS[(table, m.group(1))], [_ident(c) for c in m.group(2).split(",")]))
        elif "(" in part:
            raise UnsupportedFakeDBError(f"PostgREST embedded select not supported: {part!r}")
    return out


def _eval_predicate(row: dict[str, Any], op: str, col: str, val: Any, *, negated: bool = False) -> bool:
    rv = row.get(col)
    if op == "eq":
        if rv is None or val is None:
            res = rv is None and val is None
        else:
            res = _compare_values(rv, val) == 0 if _parse_iso_dt(rv) and _parse_iso_dt(val) else str(rv) == str(val)
    elif op == "neq":
        if rv is None or val is None:
            res = not (rv is None and val is None)
        else:
            res = str(rv) != str(val)
    elif op == "in":
        vals = list(val)
        res = rv in vals or (rv is not None and str(rv) in {str(x) for x in vals})
    elif op == "is":
        if val in (None, "null"):
            res = rv is None
        elif val is True or val == "true":
            res = rv is True
        elif val is False or val == "false":
            res = rv is False
        else:
            raise UnsupportedFakeDBError(f"Unsupported is_() value: {val!r}")
    elif op == "gt":
        res = rv is not None and _compare_values(rv, val) > 0
    elif op == "gte":
        res = rv is not None and _compare_values(rv, val) >= 0
    elif op == "lt":
        res = rv is not None and _compare_values(rv, val) < 0
    elif op == "lte":
        res = rv is not None and _compare_values(rv, val) <= 0
    elif op == "ilike":
        res = _like_match(rv, str(val), case_insensitive=True)
    elif op == "like":
        res = _like_match(rv, str(val), case_insensitive=False)
    else:
        raise UnsupportedFakeDBError(f"Unsupported filter operator: {op!r} on {col!r}")
    return (not res) if negated else res


def _parse_or_clause(clause: str) -> tuple[bool, str, str, Any]:
    """Parse a single PostgREST .or_() clause like ``cohort_id.eq.c1`` or ``due_at.is.null``."""
    parts = clause.strip().split(".", 2)
    if len(parts) != 3:
        raise UnsupportedFakeDBError(f"Unsupported .or_() clause: {clause!r}")
    col, op, raw_val = parts[0].strip(), parts[1].strip().lower(), parts[2].strip()
    if op == "is":
        val: Any = None if raw_val.lower() == "null" else raw_val
    elif op == "in":
        if not (raw_val.startswith("(") and raw_val.endswith(")")):
            raise UnsupportedFakeDBError(f"Unsupported .or_() in clause: {clause!r}")
        inner = raw_val[1:-1].strip()
        val = [x.strip().strip('"') for x in inner.split(",") if x.strip()] if inner else []
    else:
        val = raw_val.strip('"')
    return (False, op, col, val)


class _NotProxy:
    def __init__(self, query: "_StrictQuery"):
        self._q = query

    def is_(self, col: str, val: Any) -> "_StrictQuery":
        return self._q._add_filter("is", col, val, negated=True)

    def eq(self, col: str, val: Any) -> "_StrictQuery":
        return self._q._add_filter("eq", col, val, negated=True)

    def in_(self, col: str, vals: Iterable[Any]) -> "_StrictQuery":
        return self._q._add_filter("in", col, list(vals), negated=True)

    def __getattr__(self, name: str):
        raise UnsupportedFakeDBError(f"Unsupported .not_.{name}() on table {self._q._table!r}")


class _StrictQuery:
    def __init__(self, db: "StrictFakeDB", table: str):
        self._db = db
        self._table = table.lower()
        self._op: Optional[str] = None
        self._select_cols: list[str] = []
        self._embeds: list[tuple[str, str, list[str]]] = []
        self._count_mode: Optional[str] = None
        self._head_only = False
        self._payload: Any = None
        self._on_conflict: Optional[str] = None
        self._ignore_duplicates = False
        self._filters: list[tuple[bool, str, str, Any]] = []
        self._or_groups: list[list[tuple[bool, str, str, Any]]] = []
        self._orders: list[tuple[str, bool, bool]] = []
        self._limit: Optional[int] = None
        self._range: Optional[tuple[int, int]] = None
        self._single = False
        self._maybe_single = False
        self.not_ = _NotProxy(self)

    def _check_col(self, col: str) -> None:
        if self._table in self._db._schema and self._db._schema[self._table]:
            c = _ident(col)
            if c not in self._db._schema[self._table]:
                raise UnsupportedColumnError(
                    f"Column {c!r} not found in migration schema for table {self._table!r}"
                )

    def _add_filter(self, op: str, col: str, val: Any, *, negated: bool = False) -> "_StrictQuery":
        self._check_col(col)
        self._filters.append((negated, op, _ident(col), val))
        return self

    def select(self, columns: str = "*", *, count: Optional[str] = None, head: bool = False) -> "_StrictQuery":
        if self._op is None:
            self._op = "select"
        parsed = _parse_select_cols(columns)
        for col in parsed:
            self._check_col(col)
        self._embeds = _parse_embeds(self._table, columns)
        for child, _key, child_cols in self._embeds:
            for col in child_cols:
                self._db.table(child)._check_col(col)
        self._select_cols = parsed
        self._count_mode = count
        self._head_only = head
        return self

    def insert(self, payload: Any) -> "_StrictQuery":
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def upsert(self, payload: Any, *, on_conflict: str = "", ignore_duplicates: bool = False) -> "_StrictQuery":
        self._op = "upsert"
        self._payload = copy.deepcopy(payload)
        self._on_conflict = on_conflict
        self._ignore_duplicates = ignore_duplicates
        return self

    def update(self, payload: dict[str, Any]) -> "_StrictQuery":
        self._op = "update"
        for col in payload:
            self._check_col(col)
        self._payload = copy.deepcopy(payload)
        return self

    def delete(self) -> "_StrictQuery":
        self._op = "delete"
        return self

    def eq(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("eq", col, val)

    def neq(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("neq", col, val)

    def in_(self, col: str, vals: Iterable[Any]) -> "_StrictQuery":
        return self._add_filter("in", col, list(vals))

    def is_(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("is", col, val)

    def gt(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("gt", col, val)

    def gte(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("gte", col, val)

    def lt(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("lt", col, val)

    def lte(self, col: str, val: Any) -> "_StrictQuery":
        return self._add_filter("lte", col, val)

    def ilike(self, col: str, pattern: str) -> "_StrictQuery":
        return self._add_filter("ilike", col, pattern)

    def like(self, col: str, pattern: str) -> "_StrictQuery":
        return self._add_filter("like", col, pattern)

    def or_(self, expr: str) -> "_StrictQuery":
        clauses = _split_top_level_commas(expr)
        parsed = [_parse_or_clause(c) for c in clauses]
        for _neg, _op, col, _val in parsed:
            self._check_col(col)
        self._or_groups.append(parsed)
        return self

    def order(self, col: str, *, desc: bool = False, nullsfirst: bool = False) -> "_StrictQuery":
        self._check_col(col)
        self._orders.append((_ident(col), desc, nullsfirst))
        return self

    def limit(self, n: int) -> "_StrictQuery":
        self._limit = int(n)
        return self

    def range(self, start: int, end: int) -> "_StrictQuery":
        self._range = (int(start), int(end))
        return self

    def single(self) -> "_StrictQuery":
        self._single = True
        return self

    def maybe_single(self) -> "_StrictQuery":
        self._maybe_single = True
        return self

    def __getattr__(self, name: str):
        raise UnsupportedFakeDBError(f"Unsupported query method .{name}() on table {self._table!r}")

    def _matches(self, row: dict[str, Any]) -> bool:
        for negated, op, col, val in self._filters:
            if not _eval_predicate(row, op, col, val, negated=negated):
                return False
        for group in self._or_groups:
            if not any(_eval_predicate(row, op, col, val, negated=negated) for negated, op, col, val in group):
                return False
        return True

    def _project(self, row: dict[str, Any]) -> dict[str, Any]:
        out = {c: copy.deepcopy(row.get(c)) for c in self._select_cols} if self._select_cols else copy.deepcopy(row)
        for child, key, child_cols in self._embeds:
            hit = next((r for r in self._db.tables.get(child, []) if r.get("id") == row.get(key)), None)
            out[child] = {c: copy.deepcopy(hit.get(c)) for c in child_cols} if hit else None
        return out

    def execute(self):
        if self._table not in self._db._schema and self._table not in self._db.tables:
            raise UnsupportedFakeDBError(f"Unknown table {self._table!r} (not in migrations or seed)")
        rows = self._db.tables.setdefault(self._table, [])

        if self._op == "select":
            self._db.reads.append((self._table, self._select_cols or ["*"]))
            matched = [r for r in rows if self._matches(r)]
            total_count = len(matched) if self._count_mode == "exact" else None
            for col, desc, nullsfirst in reversed(self._orders):
                non_null = [r for r in matched if r.get(col) is not None]
                nulls = [r for r in matched if r.get(col) is None]
                non_null.sort(key=lambda r: (str(r.get(col))), reverse=desc)
                matched = (nulls + non_null) if nullsfirst else (non_null + nulls)
            if self._range is not None:
                start, end = self._range
                matched = matched[start:end + 1]
            if self._limit is not None:
                matched = matched[:self._limit]
            if self._head_only:
                return SimpleNamespace(data=[], count=total_count)
            projected = [self._project(r) for r in matched]
            if self._single:
                if len(projected) != 1:
                    raise RuntimeError(f".single() expected 1 row on {self._table!r}, got {len(projected)}")
                return SimpleNamespace(data=projected[0], count=total_count)
            if self._maybe_single:
                return SimpleNamespace(data=(projected[0] if projected else None), count=total_count)
            return SimpleNamespace(data=projected, count=total_count)

        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(copy.deepcopy(self._payload))
                    updated.append(self._project(r))
            self._db.writes.append((self._table, "update", len(updated), copy.deepcopy(self._payload)))
            return SimpleNamespace(data=updated, count=len(updated))

        if self._op == "insert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in batch:
                for col in item:
                    self._check_col(col)
                row = copy.deepcopy(item)
                rows.append(row)
                inserted.append(self._project(row))
            self._db.writes.append((self._table, "insert", len(inserted), copy.deepcopy(self._payload)))
            return SimpleNamespace(data=inserted, count=len(inserted))

        if self._op == "upsert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            keys = [k.strip() for k in (self._on_conflict or "").split(",") if k.strip()]
            out = []
            for item in batch:
                for col in item:
                    self._check_col(col)
                match = None
                if keys:
                    for existing in rows:
                        if all(existing.get(k) == item.get(k) for k in keys):
                            match = existing
                            break
                if match is not None:
                    if not self._ignore_duplicates:
                        match.update(copy.deepcopy(item))
                    out.append(self._project(match))
                else:
                    row = copy.deepcopy(item)
                    rows.append(row)
                    out.append(self._project(row))
            self._db.writes.append((self._table, "upsert", len(out), copy.deepcopy(self._payload)))
            return SimpleNamespace(data=out, count=len(out))

        if self._op == "delete":
            kept = []
            deleted = []
            for r in rows:
                if self._matches(r):
                    deleted.append(self._project(r))
                else:
                    kept.append(r)
            self._db.tables[self._table] = kept
            self._db.writes.append((self._table, "delete", len(deleted), None))
            return SimpleNamespace(data=deleted, count=len(deleted))

        raise UnsupportedFakeDBError(f"Unsupported op {self._op!r} on table {self._table!r}")


class StrictFakeDB:
    def __init__(
        self,
        tables: dict[str, list[dict[str, Any]]],
        *,
        schema: Optional[dict[str, set[str]]] = None,
        rpcs: Optional[dict[str, Callable[..., Any]]] = None,
    ):
        self.tables = copy.deepcopy(tables)
        self._schema = load_migration_schema() if schema is None else schema
        self._rpcs = rpcs or {}
        self.reads: list[tuple[str, list[str]]] = []
        self.writes: list[tuple[str, str, int, Any]] = []

    def table(self, name: str) -> _StrictQuery:
        return _StrictQuery(self, name)

    def from_(self, name: str) -> _StrictQuery:
        return _StrictQuery(self, name)

    def rpc(self, name: str, params: Optional[dict[str, Any]] = None):
        if name not in self._rpcs:
            raise UnsupportedFakeDBError(f"Unsupported RPC {name!r} (params={params!r})")
        return self._rpcs[name](self, params or {})

    def clone(self) -> "StrictFakeDB":
        return StrictFakeDB(self.tables, schema=self._schema, rpcs=self._rpcs)


@contextmanager
def block_network():
    """Fail immediately if any code tries to open a real outbound TCP socket."""
    orig_create = socket.create_connection

    def _blocked(*args, **kwargs):
        raise RuntimeError(f"Network blocked in Mục 909 harness: {args!r}")

    socket.create_connection = _blocked  # type: ignore[assignment]
    try:
        yield
    finally:
        socket.create_connection = orig_create  # type: ignore[assignment]


def run_frontend_recompute_probe(fixed_now_iso: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Execute the 5 real client-side status/deadline JS helpers at fixed_now_iso via Node."""
    fe_root = str(REPO_ROOT / "frontend")
    script = r"""
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const input = JSON.parse(readFileSync(0, 'utf8'));
const FE = input.feRoot;
const NOW_MS = Date.parse(input.fixedNowIso);

const { isWritingEssayOverdue } = await import(join(FE, 'lib/admin-writing-queue-model.mjs'));
const { isOverdue: cohortIsOverdue } = await import(join(FE, 'lib/admin-writing-cohorts-model.mjs'));
const { assignmentTone } = await import(join(FE, 'lib/instructor-dashboard-model.mjs'));
const { buildAssignmentDeadlineHtml } = await import(join(FE, 'lib/writing-assignment-deadline.mjs'));

// Extract cellFor from legacy frontend/public/js/instructor-app.js with pinned Date.
const appSrc = readFileSync(join(FE, 'public/js/instructor-app.js'), 'utf8');
const start = appSrc.indexOf('function cellFor(a) {');
const end = appSrc.indexOf('\n}\n', start);
const cellForSrc = appSrc.slice(start, end + 2);
const FixedDate = class extends Date {
  constructor(...args) { super(...(args.length ? args : [NOW_MS])); }
  static now() { return NOW_MS; }
};
const ctx = vm.createContext({ Date: FixedDate });
vm.runInContext(cellForSrc, ctx);
const cellFor = ctx.cellFor;

const out = {};
for (const r of input.rows) {
  const html = buildAssignmentDeadlineHtml(r.deadline, NOW_MS);
  const cellHtml = cellFor(r.instructor_row || null);
  const pillMatch = cellHtml.match(/>([^<]+)</);
  out[r.case] = {
    admin_writing_queue_overdue: isWritingEssayOverdue(r.queue_row || {}, NOW_MS),
    admin_writing_cohorts_overdue: cohortIsOverdue(r.cohort_cell || null, NOW_MS),
    instructor_dashboard_tone: assignmentTone(r.instructor_dash_row || null, NOW_MS).label,
    writing_deadline_html_overdue: html.includes('Quá hạn'),
    legacy_instructor_app_cell: pillMatch ? pillMatch[1] : cellHtml,
  };
}
process.stdout.write(JSON.stringify(out));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps({"feRoot": fe_root, "fixedNowIso": fixed_now_iso, "rows": rows}),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)
