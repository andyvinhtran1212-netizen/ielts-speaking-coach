"""In-memory stand-in for the supabase-py client used by the G04-T04 tests
(enrollment orders, learner e-mail, sweep). Only the builder calls those
modules make are supported; an unknown call fails loudly."""

from __future__ import annotations

import copy
import re
from datetime import datetime


def _cmp_value(value):
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return value
    return value


class _Result:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Not:
    def __init__(self, query):
        self._query = query

    def is_(self, column, value):
        assert value == "null"
        self._query._filters.append(lambda r: r.get(column) is not None)
        return self._query


class _Query:
    def __init__(self, db, table):
        self._db, self._table = db, table
        self._filters, self._order, self._limit = [], [], None
        self._offset = 0
        self._update = None
        self._insert = None
        self._count = None
        self._json_paths = []

    # ── builder ──
    def select(self, columns, count=None):
        self._count = count
        # PostgREST JSON text paths ``alias:column->>key`` are added to each row
        # under ``alias``; other columns are not projected (rows stay whole).
        self._json_paths = [
            (m.group(1), m.group(2), m.group(3))
            for m in re.finditer(r"(\w+):(\w+)->>(\w+)", columns or "")
        ]
        return self

    def update(self, values):
        self._update = dict(values)
        return self

    def insert(self, row):
        self._insert = dict(row)
        return self

    def eq(self, column, value):
        self._filters.append(lambda r: r.get(column) == value)
        return self

    def neq(self, column, value):
        self._filters.append(lambda r: r.get(column) != value)
        return self

    def in_(self, column, values):
        values = list(values)
        self._filters.append(lambda r: r.get(column) in values)
        return self

    def lt(self, column, value):
        self._filters.append(lambda r: r.get(column) is not None and _cmp_value(r[column]) < _cmp_value(value))
        return self

    def lte(self, column, value):
        self._filters.append(lambda r: r.get(column) is not None and _cmp_value(r[column]) <= _cmp_value(value))
        return self

    def gt(self, column, value):
        self._filters.append(lambda r: r.get(column) is not None and _cmp_value(r[column]) > _cmp_value(value))
        return self

    def gte(self, column, value):
        self._filters.append(lambda r: r.get(column) is not None and _cmp_value(r[column]) >= _cmp_value(value))
        return self

    def is_(self, column, value):
        assert value == "null"
        self._filters.append(lambda r: r.get(column) is None)
        return self

    def like(self, column, value):
        # PostgreSQL LIKE (case-sensitive): % and _ are wildcards, backslash escapes next char.
        out, chars = [], iter(str(value))
        for ch in chars:
            if ch == "\\":
                out.append(re.escape(next(chars, "")))
            elif ch == "%":
                out.append(".*")
            elif ch == "_":
                out.append(".")
            else:
                out.append(re.escape(ch))
        pattern = re.compile("".join(out), re.DOTALL)
        self._filters.append(lambda r: pattern.fullmatch(str(r.get(column) or "")) is not None)
        return self

    def ilike(self, column, value):
        # PostgreSQL ILIKE: % and _ are wildcards, a backslash escapes the next character.
        out, chars = [], iter(str(value))
        for ch in chars:
            if ch == "\\":
                out.append(re.escape(next(chars, "")))
            elif ch == "%":
                out.append(".*")
            elif ch == "_":
                out.append(".")
            else:
                out.append(re.escape(ch))
        pattern = re.compile("".join(out), re.IGNORECASE | re.DOTALL)
        self._filters.append(lambda r: pattern.fullmatch(str(r.get(column) or "")) is not None)
        return self

    def or_(self, filters):
        unscrubbed = re.fullmatch(
            r'payload\.neq\."\{\}",and\(to_email\.not\.is\.null,to_email\.neq\.([^)]+)\)',
            filters,
        )
        if unscrubbed:
            erased = unscrubbed.group(1)
            self._filters.append(
                lambda r: r.get("payload") != {}
                or (r.get("to_email") is not None and r.get("to_email") != erased)
            )
            return self
        match = re.fullmatch(
            r"(\w+)\.gt\.([^,]+),and\(\1\.eq\.([^,]+),id\.gt\.([^)]+)\)",
            filters,
        )
        if not match or match.group(2) != match.group(3):
            raise AssertionError(f"unsupported or_ filter: {filters!r}")
        col, ts_val, id_val = match.group(1), _cmp_value(match.group(2)), match.group(4)

        def _pred(r):
            cur = _cmp_value(r.get(col))
            if cur is None:
                return False
            return cur > ts_val or (cur == ts_val and str(r.get("id")) > id_val)

        self._filters.append(_pred)
        return self

    @property
    def not_(self):
        return _Not(self)

    def order(self, column, desc=False):
        self._order.append((column, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._offset, self._limit = start, end - start + 1
        return self

    def execute(self):
        op = "insert" if self._insert is not None else "update" if self._update is not None else "select"
        self._db.calls.append((self._table, op))
        if self._table in self._db.broken:
            raise RuntimeError(f"{self._table} down")
        if op != "select" and self._table in self._db.write_errors:
            raise self._db.write_errors[self._table]
        if self._insert is not None:
            row = {"id": f"{self._table}-{len(self._db.tables.setdefault(self._table, [])) + 1}", **self._insert}
            self._db.tables[self._table].append(row)
            return _Result([copy.deepcopy(row)])
        rows = [r for r in self._db.tables.setdefault(self._table, []) if all(f(r) for f in self._filters)]
        if self._db.max_rows is not None and self._update is None:
            self._limit = min(self._limit if self._limit is not None else self._db.max_rows, self._db.max_rows)
        if self._update is not None:
            for r in rows:
                r.update(self._update)
            return _Result(copy.deepcopy(rows))
        for column, desc in reversed(self._order):
            rows.sort(key=lambda r: (_cmp_value(r.get(column)) is None, _cmp_value(r.get(column)) or 0),
                      reverse=desc)
        count = len(rows) if self._count else None
        if self._limit is not None:
            rows = rows[self._offset: self._offset + self._limit]
        rows = copy.deepcopy(rows)
        for row in rows:
            for alias, column, key in self._json_paths:
                value = row.get(column).get(key) if isinstance(row.get(column), dict) else None
                row[alias] = None if value is None else str(value)
        return _Result(rows, count)


class _Rpc:
    def __init__(self, db, name, params):
        self._db, self._name, self._params = db, name, dict(params)

    def execute(self):
        self._db.rpcs.append((self._name, self._params))
        handler = self._db.handlers.get(self._name)
        if handler is None:
            raise AssertionError(f"unexpected rpc {self._name}")
        result = handler(self._params)
        if isinstance(result, BaseException):
            raise result
        return _Result(result)


class FakeDB:
    def __init__(self, tables=None, handlers=None):
        self.tables = tables or {}
        self.handlers = handlers or {}
        self.broken: set[str] = set()
        self.write_errors: dict = {}   # table → exception raised by an insert/update
        self.max_rows = None   # PostgREST's response cap (1000 on Supabase) when set
        self.calls: list = []
        self.rpcs: list = []

    def table(self, name):
        return _Query(self, name)

    def rpc(self, name, params):
        return _Rpc(self, name, params)
