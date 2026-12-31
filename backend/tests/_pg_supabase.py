"""A supabase-py stand-in that runs on the disposable PostgreSQL schema of
``tests/test_migration_384_credit_ledger_enrollment_rpcs.py`` (``pg``
fixture), so the G04-T04 routes can be driven end to end against the real
383/384 tables, triggers and RPCs.

Only the builder calls the enrollment / learner-mail / entitlement code makes
are supported. Rows come back as JSON (``to_jsonb``), the shape PostgREST
returns. Calls arrive on worker threads and run on the test's event loop,
which stays free because the test awaits ``asyncio.to_thread`` around them.
"""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from datetime import date, datetime

from postgrest.exceptions import APIError

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")


def _value(v):
    if isinstance(v, str):
        if _UUID.match(v):
            return uuid.UUID(v)
        if re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}", v):
            try:
                return datetime.fromisoformat(v.replace("Z", "+00:00"))
            except ValueError:
                return v
        if re.match(r"^\d{4}-\d{2}-\d{2}$", v):  # date column
            try:
                return date.fromisoformat(v)
            except ValueError:
                return v
    if isinstance(v, (list, tuple)):
        return [_value(x) for x in v]
    if isinstance(v, dict):  # jsonb column
        return JsonText(json.dumps(v))
    return v


def _ident(name: str) -> str:
    assert _IDENT.match(name), name
    return name


class _Result:
    def __init__(self, data, count=None):
        self.data, self.count = data, count


class _Not:
    def __init__(self, query):
        self._q = query

    def is_(self, column, value):
        assert value == "null"
        self._q._where.append((f"{_ident(column)} IS NOT NULL", None))
        return self._q

    def in_(self, column, values):
        self._q._where.append((f"NOT ({_ident(column)} = ANY({{}}))", _value(list(values))))
        return self._q


def _split_top_level(text: str) -> list[str]:
    parts, buf, depth = [], [], 0
    for ch in text:
        if ch == "(":
            depth += 1
        elif ch == ")" and depth:
            depth -= 1
        if ch == "," and depth == 0:
            item = "".join(buf).strip()
            if item:
                parts.append(item)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


class JsonText(str):
    """JSON already serialised; any other ``str`` sent to a jsonb column is a JSON string."""


def _sql_param(value):
    if isinstance(value, dict) or (isinstance(value, list) and any(isinstance(x, dict) for x in value)):
        return JsonText(json.dumps(value)), "::jsonb"
    return _value(value), ""


def _select_item(item: str) -> str:
    """``col`` or PostgREST's ``alias:col->key->key``."""
    alias, _, expr = item.rpartition(":")
    column, *keys = re.split(r"->(?!>)", expr)
    sql = _ident(column) + "".join(f"->'{_ident(k)}'" for k in keys)
    return f"{sql} AS {_ident(alias)}" if alias else sql


class _Query:
    def __init__(self, client, table):
        self._c, self._table = client, _ident(table)
        self._cols, self._where, self._order, self._limit = "*", [], [], None
        self._offset = 0
        self._update, self._count = None, None
        self._insert, self._upsert, self._delete = None, None, False
        self._single, self._maybe_single = False, False
        self._inner: dict[str, list] = {}

    def select(self, columns="*", count=None):
        cols = []
        for item in _split_top_level(columns):
            embed = re.fullmatch(r"(\w+)!inner\([\w, *]*\)", item)
            if embed:
                # Chỉ lọc theo bảng nối; khoá của bảng nối không có trong dòng trả về.
                self._inner[_ident(embed[1])] = []
            else:
                cols.append(item)
        self._cols = ", ".join("*" if c == "*" else _select_item(c) for c in cols) or "*"
        self._count = count
        return self

    def insert(self, values):
        self._insert = values
        return self

    def upsert(self, values, on_conflict=None, ignore_duplicates=False):
        self._upsert = (values, on_conflict, bool(ignore_duplicates))
        return self

    def delete(self):
        self._delete = True
        return self

    def update(self, values):
        self._update = {_ident(k): v for k, v in values.items()}
        return self

    def _op(self, column, op, value):
        value = _value(value)
        if isinstance(value, str):
            value = JsonText(value)  # a filter on a jsonb column carries JSON text, as in a PostgREST URL
        embed, _, child_column = column.partition(".")
        if child_column:
            self._inner[embed].append((f"e.{_ident(child_column)} {op} {{}}", value))
            return self
        self._where.append((f"{_ident(column)} {op} {{}}", value))
        return self

    def eq(self, c, v):
        return self._op(c, "=", v)

    def neq(self, c, v):
        return self._op(c, "<>", v)

    def lt(self, c, v):
        return self._op(c, "<", v)

    def gt(self, c, v):
        return self._op(c, ">", v)

    def lte(self, c, v):
        return self._op(c, "<=", v)

    def gte(self, c, v):
        return self._op(c, ">=", v)

    def or_(self, expr: str):
        clauses = []
        group_vals = []
        for raw in _split_top_level(expr):
            negated = False
            parts = raw.split(".", 3)
            if len(parts) == 4 and parts[1] == "not":
                col, op, val = parts[0], parts[2], parts[3]
                negated = True
            elif len(parts) >= 3:
                col, op, val = parts[0], parts[1], ".".join(parts[2:])
            else:
                raise APIError({"code": "XX000", "message": f"Unsupported or_ clause: {raw!r}"})
            col_sql = _select_item(col)  # nhận cả cột->khoá
            if op == "is":
                assert val in ("null", "true", "false"), f"Unsupported is value in or_: {val!r}"
                clauses.append(f"{col_sql} IS {'NOT ' if negated else ''}{val.upper()}")
            elif op == "in":
                assert val.startswith("(") and val.endswith(")"), f"Unsupported in value in or_: {val!r}"
                items = [_value(x.strip().strip('"')) for x in val[1:-1].split(",") if x.strip()]
                clauses.append(f"{'NOT ' if negated else ''}({col_sql} = ANY({{}}))")
                group_vals.append(items)
            else:
                ops = {"eq": "=", "neq": "<>", "lt": "<", "gt": ">", "lte": "<=", "gte": ">=", "ilike": "ILIKE"}
                if op not in ops:
                    raise APIError({"code": "XX000", "message": f"Unsupported or_ op: {op!r}"})
                sql_op = ops[op]
                if negated:
                    clauses.append(f"NOT ({col_sql} {sql_op} {{}})")
                else:
                    clauses.append(f"{col_sql} {sql_op} {{}}")
                group_vals.append(_value(val))
        if clauses:
            self._where.append(("(" + " OR ".join(clauses) + ")", tuple(group_vals)))
        return self

    def like(self, c, v):
        return self._op(c, "LIKE", v)

    def ilike(self, c, v):
        return self._op(c, "ILIKE", v)

    def in_(self, c, values):
        self._where.append((f"{_ident(c)} = ANY({{}})", _value(list(values))))
        return self

    def is_(self, c, value):
        assert value in ("null", "true", "false"), f"Unsupported is_ value: {value!r}"
        self._where.append((f"{_ident(c)} IS {value.upper()}", None))
        return self

    @property
    def not_(self):
        return _Not(self)

    def order(self, column, desc=False, nullsfirst=None):
        clause = f"{_ident(column)} {'DESC' if desc else 'ASC'}"
        if nullsfirst is True:
            clause += " NULLS FIRST"
        elif nullsfirst is False:
            clause += " NULLS LAST"
        self._order.append(clause)
        return self

    def single(self):
        self._single = True
        return self

    def maybe_single(self):
        self._maybe_single = True
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def range(self, start, end):
        self._offset, self._limit = int(start), int(end) - int(start) + 1
        return self

    def _sql_where(self, args):
        parts = []
        for template, value in self._where:
            if "{}" not in template:
                parts.append(template)
            elif isinstance(value, tuple):
                rendered = template
                for item in value:
                    args.append(item)
                    rendered = rendered.replace("{}", f"${len(args)}", 1)
                parts.append(rendered)
            else:
                args.append(value)
                parts.append(template.format(f"${len(args)}"))
        return (" WHERE " + " AND ".join(parts)) if parts else ""

    def _finish_single(self, data, count=None):
        if self._single:
            if len(data) != 1:
                raise APIError({"code": "PGRST116", "message": f"Expected 1 row, got {len(data)}"})
            return _Result(data[0], count)
        if self._maybe_single:
            if len(data) > 1:
                raise APIError({"code": "PGRST116", "message": f"Expected <= 1 row, got {len(data)}"})
            return _Result(data[0] if data else None, count)
        return _Result(data, count)

    def execute(self):
        return self._c.run(self._execute())

    async def _join_inner(self, con):
        """``bảng!inner(...)``: giữ dòng có ít nhất một dòng nối khớp bộ lọc, theo khoá ngoại thật."""
        for embed, filters in self._inner.items():
            link = await con.fetchval(
                "SELECT CASE WHEN c.conrelid = $1::regclass THEN format('e.%I = %I.%I', fa.attname, c.conrelid::regclass, ka.attname) "
                "ELSE format('e.%I = %I.%I', ka.attname, c.confrelid::regclass, fa.attname) END FROM pg_constraint c "
                "JOIN pg_attribute ka ON ka.attrelid = c.conrelid AND ka.attnum = c.conkey[1] "
                "JOIN pg_attribute fa ON fa.attrelid = c.confrelid AND fa.attnum = c.confkey[1] "
                "WHERE c.contype = 'f' AND cardinality(c.conkey) = 1 AND ((c.conrelid = $1::regclass AND c.confrelid = $2::regclass) "
                "OR (c.conrelid = $2::regclass AND c.confrelid = $1::regclass)) LIMIT 1", self._table, embed)
            assert link, f"Không có khoá ngoại giữa {self._table} và {embed}"
            where = " AND ".join([link, *(template for template, _ in filters)])
            self._where.append((f"EXISTS (SELECT 1 FROM {embed} e WHERE {where})", tuple(v for _, v in filters)))
        self._inner = {}

    async def _execute(self):
        con, args = self._c.con, []
        try:
            await self._join_inner(con)
            if self._insert is not None:
                batch = self._insert if isinstance(self._insert, list) else [self._insert]
                if not batch:
                    return _Result([])
                cols = [_ident(k) for k in batch[0].keys()]
                row_sqls = []
                for item in batch:
                    placeholders = []
                    for col in cols:
                        val, cast = _sql_param(item.get(col))
                        args.append(val)
                        placeholders.append(f"${len(args)}{cast}")
                    row_sqls.append("(" + ", ".join(placeholders) + ")")
                rows = await con.fetch(
                    f"INSERT INTO {self._table} ({', '.join(cols)}) VALUES {', '.join(row_sqls)} "
                    f"RETURNING to_jsonb({self._table})::text AS j",
                    *args,
                )
                return self._finish_single([json.loads(r["j"]) for r in rows])
            if self._upsert is not None:
                payload, on_conflict, ignore_duplicates = self._upsert
                batch = payload if isinstance(payload, list) else [payload]
                if not batch:
                    return _Result([])
                cols = [_ident(k) for k in batch[0].keys()]
                row_sqls = []
                for item in batch:
                    placeholders = []
                    for col in cols:
                        val, cast = _sql_param(item.get(col))
                        args.append(val)
                        placeholders.append(f"${len(args)}{cast}")
                    row_sqls.append("(" + ", ".join(placeholders) + ")")
                conflict_cols = [_ident(c.strip()) for c in (on_conflict or "").split(",") if c.strip()]
                if conflict_cols:
                    target = f"({', '.join(conflict_cols)})"
                    if ignore_duplicates:
                        action = "DO NOTHING"
                    else:
                        upd_cols = [c for c in cols if c not in conflict_cols]
                        action = (
                            "DO UPDATE SET " + ", ".join(f"{c} = EXCLUDED.{c}" for c in upd_cols)
                            if upd_cols else "DO NOTHING"
                        )
                    conflict_sql = f" ON CONFLICT {target} {action}"
                else:
                    conflict_sql = ""
                rows = await con.fetch(
                    f"INSERT INTO {self._table} ({', '.join(cols)}) VALUES {', '.join(row_sqls)}"
                    f"{conflict_sql} RETURNING to_jsonb({self._table})::text AS j",
                    *args,
                )
                return self._finish_single([json.loads(r["j"]) for r in rows])
            if self._delete:
                where = self._sql_where(args)
                rows = await con.fetch(
                    f"DELETE FROM {self._table} t{where} RETURNING to_jsonb(t)::text AS j",
                    *args,
                )
                return self._finish_single([json.loads(r["j"]) for r in rows])
            if self._update is not None:
                sets = []
                for column, value in self._update.items():
                    val, cast = _sql_param(value)
                    args.append(val)
                    sets.append(f"{column} = ${len(args)}{cast}")
                where = self._sql_where(args)
                rows = await con.fetch(f"UPDATE {self._table} t SET {', '.join(sets)}{where} "
                                       f"RETURNING to_jsonb(t)::text AS j", *args)
                return self._finish_single([json.loads(r["j"]) for r in rows])
            where = self._sql_where(args)
            order = (" ORDER BY " + ", ".join(self._order)) if self._order else ""
            count = None
            if self._count:
                count = await con.fetchval(f"SELECT count(*) FROM {self._table}{where}", *args)
            limit = f" LIMIT {self._limit}" if self._limit is not None else ""
            if self._offset:
                limit += f" OFFSET {self._offset}"
            rows = await con.fetch(f"SELECT to_jsonb(s)::text AS j FROM (SELECT {self._cols} FROM {self._table}"
                                   f"{where}{order}{limit}) s", *args)
            return self._finish_single([json.loads(r["j"]) for r in rows], count)
        except APIError:
            raise
        except Exception as exc:
            raise APIError({"code": getattr(exc, "sqlstate", None) or "XX000", "message": str(exc)}) from exc


class _Rpc:
    def __init__(self, client, name, params):
        self._c, self._name, self._params = client, _ident(name), dict(params)

    def execute(self):
        return self._c.run(self._execute())

    async def _execute(self):
        self._c.rpcs.append(self._name)
        names = [_ident(k) for k in self._params]
        types = await self._c.con.fetch(
            "SELECT p.proargnames AS names, p.proargtypes::oid[]::regtype[]::text[] AS types FROM pg_proc p "
            "WHERE p.proname = $1 AND pg_function_is_visible(p.oid)", self._name)
        text_args = {n for t in types for n, k in zip(t["names"] or [], t["types"]) if k == "text"}
        # Tham số kiểu text thì giữ nguyên chữ, kể cả khi chữ trông như uuid (fn_void_sitting.p_admin_id).
        args = [v if k in text_args and isinstance(v, str) else _value(v) for k, v in self._params.items()]
        call = ", ".join(f"{n} => ${i}" for i, n in enumerate(names, start=1))
        try:
            is_set = await self._c.con.fetchval(
                "SELECT bool_or(proretset) FROM pg_proc WHERE proname = $1 AND pg_function_is_visible(oid)", self._name)
            raw = await self._c.con.fetchval(
                f"SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]')::text FROM {self._name}({call}) r" if is_set
                else f"SELECT to_jsonb({self._name}({call}))::text", *args)
        except Exception as exc:
            code = getattr(exc, "sqlstate", None) or "XX000"
            raise APIError({"code": code, "message": str(getattr(exc, "message", exc))}) from exc
        return _Result(json.loads(raw) if raw is not None else None)


class PgSupabase:
    def __init__(self, con, loop):
        self.con, self.loop = con, loop
        self.rpcs: list[str] = []
        self._lock = asyncio.Lock()  # one connection; routes may read from several threads at once

    async def _serial(self, coro):
        async with self._lock:
            return await coro

    def run(self, coro):
        return asyncio.run_coroutine_threadsafe(self._serial(coro), self.loop).result(timeout=30)

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        return _Rpc(self, name, params)
