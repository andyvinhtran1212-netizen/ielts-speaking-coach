#!/usr/bin/env python3
"""Mục 1054 đợt (a) — in-process fake-DB fault-injection runner for all 123 write routes.

Runs the real FastAPI ``app`` via ``httpx.ASGITransport`` against a deterministic,
in-memory fake Supabase/PostgREST client (zero network, zero real DB, zero product
code changes). Injects the three 1054.md fault modes:
  - ``db_error_57014``: PostgREST ``APIError`` SQLSTATE ``57014`` before write
  - ``read_timeout_after_write``: commit to fake DB, then raise ``httpx.ReadTimeout``
  - ``update_zero_rows``: conditional UPDATE/DELETE matches 0 rows (no write)

Honesty rules (#11190 / thư Xưởng 1215):
- Never emit a passing label when there is nothing to compare (no clean write,
  clean non-2xx, or non-applicable fault mode) -> ``Chưa đối chiếu``.
- Routes that cannot reach a write operation cleanly with the fake-DB fixture
  are marked ``Chưa đo`` with the exact observed status/reason.
- ``pg_proc.provolatile = 'v'`` is unavailable on macOS (sandbox blocks PG16
  ``initdb``) and is reported honestly as ``chưa chạy``.
- Exploitable learner findings are redacted to ``có ca riêng`` and stored ONLY
  in ``--private-dir`` (default ``/Volumes/Kingston SSD/Code/_xuong-tmp/1054``).
"""

from __future__ import annotations

import argparse
import asyncio
import copy
import datetime as dt
import hashlib
import json
import os
import re
import sys
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping
from unittest.mock import patch

import httpx
from postgrest.exceptions import APIError


@dataclass
class _FakeResponse:
    """Matches PostgREST APIResponse shape while allowing dict/scalar RPC returns."""

    data: Any
    count: int | None = None

BACKEND_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = BACKEND_DIR / "scripts"
for _p in (str(BACKEND_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

# Safe placeholder env vars BEFORE importing main.app (zero network calls).
os.environ.setdefault("SUPABASE_URL", "http://placeholder.invalid")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
os.environ["ENABLE_API_DOCS"] = "0"
os.environ["SENTRY_DSN"] = ""

from scripts import measure_write_fails_1054 as m1054  # noqa: E402

# Deterministic IDs so two independent runs produce byte-identical TSV output.
FIXED_NOW = "2026-12-26T02:00:00+00:00"
FIXED_FUTURE = "2027-12-26T00:00:00+00:00"
FIXED_USER_ID = "11111111-1111-4111-8111-111111111111"
FIXED_OBJ_ID = "22222222-2222-4222-8222-222222222222"
FIXED_OBJ_ID_2 = "33333333-3333-4333-8333-333333333333"
FIXED_COURSE_ID = "44444444-4444-4444-8444-444444444444"
FIXED_ORDER_CODE = "AV-TEST-0001"
FIXED_TOKEN = "Bearer fake-token-1054"


def _make_57014_error(table: str, op: str) -> APIError:
    return APIError(
        {
            "code": "57014",
            "message": f"canceling statement due to statement timeout on {op} {table}",
            "details": None,
            "hint": None,
        }
    )


def _split_top_level_commas(expr: str) -> list[str]:
    parts: list[str] = []
    depth = 0
    buf: list[str] = []
    in_quote = False
    escape = False
    for ch in expr:
        if escape:
            buf.append(ch)
            escape = False
            continue
        if ch == "\\":
            buf.append(ch)
            escape = True
            continue
        if ch == '"':
            in_quote = not in_quote
            buf.append(ch)
            continue
        if not in_quote:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth = max(0, depth - 1)
            elif ch == "," and depth == 0:
                parts.append("".join(buf))
                buf = []
                continue
        buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


def _coerce_cmp(val: Any, target: Any) -> tuple[Any, Any]:
    if isinstance(val, bool):
        if isinstance(target, str):
            return val, target.lower() == "true"
        return val, bool(target)
    if isinstance(val, (int, float)) and isinstance(target, str):
        try:
            return float(val), float(target)
        except ValueError:
            pass
    return str(val) if val is not None else "", str(target) if target is not None else ""


def _parse_in_values(raw: str) -> list[str]:
    s = raw.strip()
    if s.startswith("(") and s.endswith(")"):
        s = s[1:-1]
    out: list[str] = []
    for tok in _split_top_level_commas(s):
        tok = tok.strip()
        if len(tok) >= 2 and tok[0] == '"' and tok[-1] == '"':
            tok = tok[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        out.append(tok)
    return out


def _matches_clause(row: Mapping[str, Any], col: str, op: str, target: Any, negate: bool = False) -> bool:
    val = row.get(col)
    res = False
    if op == "eq":
        if isinstance(val, bool) or isinstance(target, bool):
            res = str(val).lower() == str(target).lower()
        else:
            res = str(val) == str(target) if (val is not None and target is not None) else (val is target)
    elif op == "neq":
        res = str(val) != str(target) if (val is not None and target is not None) else (val is not target)
    elif op == "is":
        t = str(target).lower()
        if t == "null":
            res = val is None
        elif t == "true":
            res = val is True
        elif t == "false":
            res = val is False
        else:
            res = val is None if target is None else str(val).lower() == t
    elif op == "in":
        items = target if isinstance(target, (list, tuple, set)) else _parse_in_values(str(target))
        res = val is not None and any(str(val) == str(it) for it in items)
    elif op in ("gt", "gte", "lt", "lte"):
        if val is not None:
            a, b = _coerce_cmp(val, target)
            try:
                if op == "gt":
                    res = a > b
                elif op == "gte":
                    res = a >= b
                elif op == "lt":
                    res = a < b
                else:
                    res = a <= b
            except TypeError:
                res = False
    elif op == "like":
        if isinstance(val, str):
            pat = "^" + re.escape(str(target)).replace("%", ".*").replace("_", ".") + "$"
            res = re.match(pat, val) is not None
    elif op == "ilike":
        if isinstance(val, str):
            pat = "^" + re.escape(str(target)).replace("%", ".*").replace("_", ".") + "$"
            res = re.match(pat, val, re.IGNORECASE) is not None
    elif op == "cs":
        if isinstance(val, list) and isinstance(target, list):
            res = all(x in val for x in target)
        elif isinstance(val, dict) and isinstance(target, dict):
            res = all(val.get(k) == v for k, v in target.items())
    elif op == "ov":
        if isinstance(val, list) and isinstance(target, list):
            res = any(x in val for x in target)
    else:
        res = True
    return (not res) if negate else res


def _matches_or_atom(row: Mapping[str, Any], atom: str) -> bool:
    atom = atom.strip()
    if atom.startswith("and(") and atom.endswith(")"):
        return all(_matches_or_atom(row, sub) for sub in _split_top_level_commas(atom[4:-1]))
    if atom.startswith("or(") and atom.endswith(")"):
        return any(_matches_or_atom(row, sub) for sub in _split_top_level_commas(atom[3:-1]))
    parts = atom.split(".", 2)
    if len(parts) < 3:
        return True
    col, op, rest = parts
    neg = False
    if op == "not":
        sub = rest.split(".", 1)
        if len(sub) == 2:
            neg = True
            op, rest = sub
    return _matches_clause(row, col, op, rest, negate=neg)


class DeterministicFakeDB:
    """Deterministic in-memory DB supporting reset, snapshotting, and fault injection."""

    def __init__(self, initial: Mapping[str, list[dict[str, Any]]] | None = None) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = copy.deepcopy(dict(initial or {}))
        self.injector: m1054.FaultInjector | None = None
        self.unmodeled_rpcs: set[str] = set()
        self._id_counter = 0

    def reset(self, initial: Mapping[str, list[dict[str, Any]]], injector: m1054.FaultInjector) -> None:
        self.tables = copy.deepcopy(dict(initial))
        self.injector = injector
        self.unmodeled_rpcs = set()
        self._id_counter = 0

    def next_id(self, prefix: str = "gen") -> str:
        self._id_counter += 1
        return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"aver-1054-{prefix}-{self._id_counter}"))

    def snapshot(self) -> dict[str, list[dict[str, Any]]]:
        return copy.deepcopy(self.tables)


class _FakeQueryBuilder:
    def __init__(self, db: DeterministicFakeDB, table_name: str) -> None:
        self._db = db
        self._table = table_name
        self._op = "select"
        self._payload: Any = None
        self._on_conflict: str | None = None
        self._filters: list[tuple[str, str, Any, bool]] = []
        self._or_exprs: list[str] = []
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._single = False
        self._maybe_single = False
        self._count_mode: str | None = None
        self._head = False
        self._negate_next = False

    def select(self, *_cols: Any, count: str | None = None, head: bool = False):
        if self._op == "select":
            self._op = "select"
        if count:
            self._count_mode = count
        if head:
            self._head = True
        return self

    def insert(self, payload: Any, **_kw: Any):
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def upsert(self, payload: Any, on_conflict: str | None = None, **_kw: Any):
        self._op = "upsert"
        self._payload = copy.deepcopy(payload)
        self._on_conflict = on_conflict
        return self

    def update(self, payload: Any, **_kw: Any):
        self._op = "update"
        self._payload = copy.deepcopy(payload)
        return self

    def delete(self, **_kw: Any):
        self._op = "delete"
        return self

    @property
    def not_(self):
        self._negate_next = not self._negate_next
        return self

    def _add_filter(self, op: str, col: str, val: Any):
        neg = self._negate_next
        self._negate_next = False
        self._filters.append((col, op, val, neg))
        return self

    def eq(self, col: str, val: Any):
        return self._add_filter("eq", col, val)

    def neq(self, col: str, val: Any):
        return self._add_filter("neq", col, val)

    def gt(self, col: str, val: Any):
        return self._add_filter("gt", col, val)

    def gte(self, col: str, val: Any):
        return self._add_filter("gte", col, val)

    def lt(self, col: str, val: Any):
        return self._add_filter("lt", col, val)

    def lte(self, col: str, val: Any):
        return self._add_filter("lte", col, val)

    def is_(self, col: str, val: Any):
        return self._add_filter("is", col, val)

    def in_(self, col: str, values: Any):
        return self._add_filter("in", col, list(values))

    def like(self, col: str, pattern: str):
        return self._add_filter("like", col, pattern)

    def ilike(self, col: str, pattern: str):
        return self._add_filter("ilike", col, pattern)

    def contains(self, col: str, val: Any):
        return self._add_filter("cs", col, val)

    def contained_by(self, col: str, val: Any):
        return self

    def overlaps(self, col: str, val: Any):
        return self._add_filter("ov", col, val)

    def filter(self, col: str, operator: str, value: Any):
        neg = self._negate_next
        self._negate_next = False
        if operator.startswith("not."):
            neg = not neg
            operator = operator[4:]
        self._filters.append((col, operator, value, neg))
        return self

    def or_(self, filters: str, **_kw: Any):
        self._or_exprs.append(filters)
        return self

    def order(self, col: str, desc: bool = False, **_kw: Any):
        self._orders.append((col, bool(desc)))
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        return self

    def single(self):
        self._single = True
        return self

    def maybe_single(self):
        self._maybe_single = True
        return self

    def _row_matches(self, row: Mapping[str, Any]) -> bool:
        for col, op, val, neg in self._filters:
            if not _matches_clause(row, col, op, val, negate=neg):
                return False
        for expr in self._or_exprs:
            atoms = _split_top_level_commas(expr)
            if atoms and not any(_matches_or_atom(row, a) for a in atoms):
                return False
        return True

    def _finalize_select(self, rows: list[dict[str, Any]]) -> _FakeResponse:
        out = [copy.deepcopy(r) for r in rows]
        total = len(out)
        for col, desc in reversed(self._orders):
            out.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self._range is not None:
            start, end = self._range
            out = out[start : end + 1]
        if self._limit is not None:
            out = out[: self._limit]
        count = total if self._count_mode else None
        if self._head:
            return _FakeResponse(data=[], count=count)
        if self._single:
            if len(out) != 1:
                raise APIError(
                    {
                        "code": "PGRST116",
                        "message": "JSON object requested, multiple (or no) rows returned",
                        "details": f"The result contains {len(out)} rows",
                        "hint": None,
                    }
                )
            return _FakeResponse(data=out[0], count=count)
        if self._maybe_single:
            return _FakeResponse(data=out[0] if out else None, count=count)
        return _FakeResponse(data=out, count=count)

    def _before_write_check(self, op: str) -> bool:
        inj = self._db.injector
        if inj is None:
            return False
        seq = len(inj.events) + 1
        inj.events.append(
            m1054.WriteEvent(seq=seq, op=op, table=self._table, source="background" if inj.in_background else "request")
        )
        if inj.target_seq != seq or inj.fault_mode is None:
            return False
        if inj.fault_mode == m1054.FAULT_DB_ERROR_57014:
            inj.fired = True
            raise _make_57014_error(self._table, op)
        if inj.fault_mode == m1054.FAULT_UPDATE_ZERO_ROWS and op == "update":
            # 1054-soat-lat-1 point 4: 0-row fault applies ONLY to conditional UPDATE, never DELETE.
            inj.fired = True
            return True
        return False

    def _check_unique_constraint(self, rows: list[dict[str, Any]], candidate: Mapping[str, Any]) -> None:
        """Enforce real UNIQUE constraints from migrations, raising PostgREST APIError(23505)."""
        t = self._table
        if t == "flashcard_cards":
            # mig 026: UNIQUE (stack_id, vocabulary_id)
            key = (candidate.get("stack_id"), candidate.get("vocabulary_id"))
            if all(x is not None for x in key):
                for r in rows:
                    if (r.get("stack_id"), r.get("vocabulary_id")) == key:
                        raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint flashcard_cards_stack_id_vocabulary_id_key", "details": None, "hint": None})
        elif t == "user_vocabulary":
            # mig 019: UNIQUE (user_id, lower(headword)) WHERE NOT is_archived
            if not candidate.get("is_archived", False):
                hw = str(candidate.get("headword") or "").lower()
                uid = candidate.get("user_id")
                if hw and uid:
                    for r in rows:
                        if not r.get("is_archived", False) and r.get("user_id") == uid and str(r.get("headword") or "").lower() == hw:
                            raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint idx_user_vocab_unique", "details": None, "hint": None})
        elif t == "questions":
            # mig 124: UNIQUE (session_id, part, order_num) WHERE session_id IS NOT NULL AND order_num IS NOT NULL
            sid, part, onum = candidate.get("session_id"), candidate.get("part"), candidate.get("order_num")
            if sid is not None and onum is not None:
                for r in rows:
                    if r.get("session_id") == sid and r.get("part") == part and r.get("order_num") == onum:
                        raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint uq_questions_session_part_order", "details": None, "hint": None})
        elif t == "user_d1_questions":
            # mig 052: UNIQUE (user_id, vocabulary_id, context_sentence)
            key = (candidate.get("user_id"), candidate.get("vocabulary_id"), candidate.get("context_sentence"))
            if all(x is not None for x in key):
                for r in rows:
                    if (r.get("user_id"), r.get("vocabulary_id"), r.get("context_sentence")) == key:
                        raise APIError({"code": "23505", "message": "duplicate key value violates unique constraint user_d1_questions_user_id_vocabulary_id_context_senten_key", "details": None, "hint": None})

    def _after_write_check(self, op: str) -> None:
        inj = self._db.injector
        if inj is None:
            return
        inj.after_write(op, self._table)

    def execute(self) -> APIResponse:
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            matched = [r for r in rows if self._row_matches(r)]
            return self._finalize_select(matched)

        if self._op == "insert":
            self._before_write_check("insert")
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted: list[dict[str, Any]] = []
            # Validate UNIQUE constraints across batch before appending (atomic statement semantics).
            batch_preview = list(rows)
            for item in items:
                row = copy.deepcopy(item) if isinstance(item, dict) else {}
                self._check_unique_constraint(batch_preview, row)
                row.setdefault("id", self._db.next_id(self._table))
                row.setdefault("created_at", FIXED_NOW)
                row.setdefault("updated_at", FIXED_NOW)
                batch_preview.append(row)
                inserted.append(copy.deepcopy(row))
            self._db.tables[self._table] = batch_preview
            self._after_write_check("insert")
            return self._finalize_select(inserted)

        if self._op == "upsert":
            self._before_write_check("upsert")
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            conflict_cols = [c.strip() for c in (self._on_conflict or "id").split(",") if c.strip()]
            affected: list[dict[str, Any]] = []
            for item in items:
                row = copy.deepcopy(item) if isinstance(item, dict) else {}
                match = None
                if conflict_cols and all(c in row for c in conflict_cols):
                    for existing in rows:
                        if all(str(existing.get(c)) == str(row.get(c)) for c in conflict_cols):
                            match = existing
                            break
                if match is not None:
                    match.update(row)
                    match["updated_at"] = FIXED_NOW
                    affected.append(copy.deepcopy(match))
                else:
                    row.setdefault("id", self._db.next_id(self._table))
                    row.setdefault("created_at", FIXED_NOW)
                    row.setdefault("updated_at", FIXED_NOW)
                    rows.append(row)
                    affected.append(copy.deepcopy(row))
            self._after_write_check("upsert")
            return self._finalize_select(affected)

        if self._op == "update":
            suppress = self._before_write_check("update")
            if suppress:
                return self._finalize_select([])
            updated: list[dict[str, Any]] = []
            for row in rows:
                if self._row_matches(row):
                    if isinstance(self._payload, dict):
                        row.update(copy.deepcopy(self._payload))
                        row["updated_at"] = FIXED_NOW
                    updated.append(copy.deepcopy(row))
            self._after_write_check("update")
            return self._finalize_select(updated)

        if self._op == "delete":
            suppress = self._before_write_check("delete")
            if suppress:
                return self._finalize_select([])
            kept: list[dict[str, Any]] = []
            deleted: list[dict[str, Any]] = []
            for row in rows:
                if self._row_matches(row):
                    deleted.append(copy.deepcopy(row))
                else:
                    kept.append(row)
            self._db.tables[self._table] = kept
            self._after_write_check("delete")
            return self._finalize_select(deleted)

        return _FakeResponse(data=[], count=0)


class _FakeRpcBuilder:
    def __init__(self, db: DeterministicFakeDB, fn_name: str, params: dict[str, Any] | None) -> None:
        self._db = db
        self._fn_name = fn_name
        self._params = copy.deepcopy(params or {})

    def execute(self) -> _FakeResponse:
        inj = self._db.injector
        fnl = self._fn_name.lower()
        table_key = f"rpc:{self._fn_name}"
        if inj is not None:
            seq = len(inj.events) + 1
            inj.events.append(
                m1054.WriteEvent(
                    seq=seq,
                    op="rpc",
                    table=table_key,
                    source="background" if inj.in_background else "request",
                )
            )
            if inj.target_seq == seq and inj.fault_mode == m1054.FAULT_DB_ERROR_57014:
                inj.fired = True
                raise _make_57014_error(table_key, "rpc")

        # 1054-soat-lat-1 point 2: mutate REAL tables like the PL/pgSQL function,
        # NEVER append synthetic ledger rows to a fake rpc:* table.
        if fnl == "fn_merge_sitting_integrity":
            sid = str(self._params.get("p_sitting_id") or "")
            sittings = self._db.tables.get("mock_exam_sittings", [])
            matched = None
            for s in sittings:
                if str(s.get("id")) == sid and s.get("status") not in ("released", "void"):
                    cur = dict(s.get("integrity") or {})
                    for pkey, ckey in (
                        ("p_blur_count", "blur_count"),
                        ("p_blur_seconds", "blur_seconds"),
                        ("p_resumes", "resumes"),
                        ("p_offline_events", "offline_events"),
                    ):
                        val = self._params.get(pkey)
                        if val is not None:
                            cur[ckey] = max(int(cur.get(ckey) or 0), int(val))
                    cur["reported_at"] = self._params.get("p_reported_at") or FIXED_NOW
                    s["integrity"] = cur
                    matched = copy.deepcopy(cur)
                    break
            if inj is not None:
                inj.after_write("rpc", table_key)
            return _FakeResponse(data=matched, count=None)

        if fnl == "fn_record_mock_item_answer":
            # Analytics append-only event intentionally non-blocking (mock_correction_service.py:340).
            if inj is not None:
                inj.after_write("rpc", table_key)
            return _FakeResponse(data=True, count=None)

        # Unmodeled RPC: do NOT fake a table write (caller marks "Chưa đo").
        self._db.unmodeled_rpcs.add(self._fn_name)
        if inj is not None:
            inj.after_write("rpc", table_key)
        if "renderer_affinity" in fnl:
            return _FakeResponse(
                data=[
                    {
                        "renderer": self._params.get("p_renderer") or "legacy",
                        "renderer_affinity": self._params.get("p_renderer") or "legacy",
                        "renderer_affinity_expires_at": FIXED_FUTURE,
                        "status": "ok",
                        "id": FIXED_OBJ_ID,
                    }
                ],
                count=None,
            )
        return _FakeResponse(data={"status": "ok", "id": FIXED_OBJ_ID}, count=None)


class _FakeAuthAdmin:
    def sign_out(self, *_a: Any, **_kw: Any):
        return None

    def get_user_by_id(self, uid: str):
        class _U:
            user = {"id": uid, "email": "learner@test.local"}

        return _U()


class _FakeAuth:
    def __init__(self) -> None:
        self.admin = _FakeAuthAdmin()

    def get_user(self, *_a: Any, **_kw: Any):
        class _User:
            id = FIXED_USER_ID
            email = "learner@test.local"
            user_metadata = {"full_name": "Test Learner"}

        class _Resp:
            user = _User()

        return _Resp()


class _FakeStorageBucket:
    def __init__(self, name: str) -> None:
        self._name = name

    def upload(self, *_a: Any, **_kw: Any):
        return {"path": "fake/path"}

    def download(self, *_a: Any, **_kw: Any):
        return b"fake-bytes"

    def remove(self, *_a: Any, **_kw: Any):
        return []

    def create_signed_url(self, path: str, *_a: Any, **_kw: Any):
        return {"signedURL": f"https://placeholder.invalid/storage/{self._name}/{path}"}

    def get_public_url(self, path: str):
        return f"https://placeholder.invalid/storage/{self._name}/{path}"


class _FakeStorage:
    def from_(self, name: str):
        return _FakeStorageBucket(name)


class _FakePostgrest:
    def auth(self, _token: str) -> None:
        return None


class FakeSupabaseClient:
    def __init__(self, db: DeterministicFakeDB) -> None:
        self._db = db
        self.postgrest = _FakePostgrest()
        self.auth = _FakeAuth()
        self.storage = _FakeStorage()

    def table(self, name: str) -> _FakeQueryBuilder:
        return _FakeQueryBuilder(self._db, name)

    def from_(self, name: str) -> _FakeQueryBuilder:
        return _FakeQueryBuilder(self._db, name)

    def rpc(self, fn_name: str, params: dict[str, Any] | None = None) -> _FakeRpcBuilder:
        return _FakeRpcBuilder(self._db, fn_name, params)


def build_base_seed() -> dict[str, list[dict[str, Any]]]:
    """Rich, deterministic seed rows so common learner/vocab/flashcard/commerce routes execute writes."""
    return {
        "users": [
            {
                "id": FIXED_USER_ID,
                "email": "learner@test.local",
                "full_name": "Test Learner",
                "role": "student",
                "is_active": True,
                "is_admin": False,
                "onboarding_completed": True,
                "target_band": 6.5,
                "writing_access": True,
                "flashcards_enabled": True,
                "vocab_bank_enabled": True,
                "d1_enabled": True,
                "vocab_curated_pilot": True,
                "created_at": FIXED_NOW,
            }
        ],
        "students": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "email": "learner@test.local",
                "full_name": "Test Learner",
                "class_id": FIXED_OBJ_ID,
                "status": "active",
                "is_active": True,
                "archived_at": None,
                "created_at": FIXED_NOW,
            }
        ],
        "student_cohort_memberships": [
            {
                "id": FIXED_OBJ_ID,
                "student_id": FIXED_OBJ_ID,
                "cohort_id": FIXED_OBJ_ID,
                "course_id": FIXED_COURSE_ID,
                "is_active": True,
                "created_at": FIXED_NOW,
            }
        ],
        "access_codes": [
            {
                "id": FIXED_OBJ_ID,
                "code": "TEST-ALL-1054",
                "used_by": FIXED_USER_ID,
                "permissions": ["all", "speaking", "practice_single", "writing", "reading", "listening"],
                "is_active": True,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_NOW,
            }
        ],
        "user_code_assignments": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "access_code_id": FIXED_OBJ_ID,
                "status": "active",
                "is_active": True,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_NOW,
            }
        ],
        "user_settings": [
            {
                "user_id": FIXED_USER_ID,
                "flashcards_enabled": True,
                "created_at": FIXED_NOW,
            }
        ],
        "runtime_flags": [
            {"key": "single_session_enabled", "enabled": True, "value": True},
            {"key": "vocab_units_read", "enabled": True, "value": True},
            {"key": "vocab_unit_attempts_write", "enabled": True, "value": True},
            {"key": "writing_self_practice_enabled", "enabled": True, "value": True},
            {"key": "mock_exams_enabled", "enabled": True, "value": True},
        ],
        "feature_flags": [
            {"key": "flashcards_enabled", "enabled": True},
            {"key": "enrollment_orders_enabled", "enabled": True},
            {"key": "mock_exams_enabled", "enabled": True},
        ],
        "user_vocabulary": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "headword": "apple",
                "word": "apple",
                "meaning_vi": "quả táo",
                "definition": "a round fruit",
                "status": "active",
                "is_pending": True,
                "is_deleted": False,
                "is_archived": False,
                "mastery_status": "new",
                "deleted_at": None,
                "mastered": False,
                "topic": "food",
                "band": "5.0",
                "source": "manual",
                "due_at": FIXED_NOW,
                "ease_factor": 2.5,
                "interval_days": 1,
                "reps": 0,
                "lapses": 0,
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            },
            {
                "id": FIXED_OBJ_ID_2,
                "user_id": FIXED_USER_ID,
                "headword": "banana",
                "word": "banana",
                "meaning_vi": "quả chuối",
                "definition": "a long yellow fruit",
                "status": "active",
                "is_pending": False,
                "is_deleted": False,
                "is_archived": False,
                "mastery_status": "learning",
                "deleted_at": None,
                "mastered": False,
                "topic": "food",
                "band": "5.0",
                "source": "manual",
                "source_type": "upgrade_suggested",
                "due_at": FIXED_NOW,
                "ease_factor": 2.5,
                "interval_days": 1,
                "reps": 1,
                "lapses": 0,
                "review_state": "flagged",
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            },
            {
                "id": "55555555-5555-4555-8555-555555555555",
                "user_id": FIXED_USER_ID,
                "headword": "cherry",
                "word": "cherry",
                "meaning_vi": "quả anh đào",
                "definition": "a small red fruit",
                "status": "active",
                "is_pending": False,
                "is_deleted": False,
                "is_archived": False,
                "mastery_status": "learning",
                "deleted_at": None,
                "mastered": False,
                "topic": "food",
                "band": "5.0",
                "source": "manual",
                "source_type": "needs_review",
                "due_at": FIXED_NOW,
                "ease_factor": 2.5,
                "interval_days": 1,
                "reps": 1,
                "lapses": 0,
                "review_state": "flagged",
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            },
        ],
        "flashcard_stacks": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "name": "Stack 1",
                "filter_config": {},
                "card_count": 1,
                "is_archived": False,
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            }
        ],
        "flashcard_cards": [
            {
                "id": FIXED_OBJ_ID,
                "stack_id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "vocab_id": FIXED_OBJ_ID,
                "vocabulary_id": FIXED_OBJ_ID,
                "created_at": FIXED_NOW,
            }
        ],
        "library_marks": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "shelf": "writing_sample",
                "kind": "saved",
                "item_id": FIXED_OBJ_ID,
                "item_key": FIXED_OBJ_ID,
                "state": "saved",
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            }
        ],
        "courses": [
            {
                "id": FIXED_COURSE_ID,
                "slug": "ielts-test-course",
                "code": "IELTS-T1",
                "name": "IELTS Test Course",
                "title": "IELTS Test Course",
                "status": "open",
                "is_public": True,
                "created_at": FIXED_NOW,
            }
        ],
        "course_products": [
            {
                "id": FIXED_OBJ_ID,
                "course_id": FIXED_COURSE_ID,
                "slug": "ielts-test-course",
                "kind": "online",
                "title": "IELTS Online",
                "status": "open",
                "is_public": True,
                "tuition_vnd": 1000000,
                "access_days": 90,
                "features": ["writing", "reading", "listening", "speaking"],
                "created_at": FIXED_NOW,
            }
        ],
        "course_open_alerts": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "course_slug": "ielts-test-course",
                "slug": "ielts-test-course",
                "email": "learner@test.local",
                "created_at": FIXED_NOW,
            }
        ],
        "course_lessons": [
            {
                "id": FIXED_OBJ_ID,
                "course_id": FIXED_COURSE_ID,
                "title": "Lesson 1",
                "is_published": True,
                "created_at": FIXED_NOW,
            }
        ],
        "enrollment_orders": [
            {
                "id": FIXED_OBJ_ID,
                "order_code": FIXED_ORDER_CODE,
                "user_id": FIXED_USER_ID,
                "product_id": FIXED_OBJ_ID,
                "course_id": FIXED_COURSE_ID,
                "status": "awaiting_transfer",
                "amount_vnd": 1000000,
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            }
        ],
        "class_assignments": [
            {
                "id": FIXED_OBJ_ID,
                "student_id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "class_id": FIXED_OBJ_ID,
                "bank_id": FIXED_OBJ_ID,
                "status": "assigned",
                "is_active": True,
                "due_at": FIXED_FUTURE,
                "created_at": FIXED_NOW,
                "updated_at": FIXED_NOW,
            }
        ],
        "sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "status": "in_progress",
                "part": 1,
                "mode": "practice",
                "topic": "Hometown",
                "started_at": FIXED_NOW,
                "last_activity_at": FIXED_FUTURE,
                "resume_expires_at": FIXED_FUTURE,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "quiz_banks": [
            {
                "id": FIXED_OBJ_ID,
                "title": "Quiz Bank 1",
                "slug": "quiz-bank-1",
                "skill": "grammar",
                "status": "published",
                "is_published": True,
                "questions": [],
                "created_at": FIXED_NOW,
            }
        ],
        "quiz_sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "bank_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "current_index": 0,
                "answers": {},
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "grammar_diagnostic_sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "status": "in_progress",
                "created_at": FIXED_FUTURE,
            }
        ],
        "exam_tests": [
            {
                "id": FIXED_OBJ_ID,
                "title": "Exam Test 1",
                "status": "published",
                "is_published": True,
                "created_at": FIXED_NOW,
            }
        ],
        "reading_passages": [
            {
                "id": FIXED_OBJ_ID,
                "slug": "ielts-test-course",
                "title": "Reading Passage 1",
                "status": "published",
                "is_published": True,
                "questions": [{"question_number": 1, "answer": "A"}],
                "created_at": FIXED_NOW,
            }
        ],
        "reading_tests": [
            {
                "id": FIXED_OBJ_ID,
                "slug": "test-reading",
                "title": "Reading Test 1",
                "status": "published",
                "is_published": True,
                "published_at": FIXED_NOW,
                "time_limit_minutes": 60,
                "share_token": "share-tok-1",
                "question_count": 1,
                "questions": [{"question_number": 1, "type": "mcq", "answer": "A"}],
                "created_at": FIXED_NOW,
            }
        ],
        "reading_test_attempts": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "test_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "answers": {},
                "review_flags": [],
                "started_at": FIXED_FUTURE,
                "last_activity_at": FIXED_FUTURE,
                "resume_expires_at": FIXED_FUTURE,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "listening_content_packages": [
            {
                "id": FIXED_OBJ_ID,
                "slug": "80-days",
                "collection": "80-days",
                "status": "published",
                "is_published": True,
                "created_at": FIXED_NOW,
            }
        ],
        "listening_tests": [
            {
                "id": FIXED_OBJ_ID,
                "slug": "test-listening",
                "title": "Listening Test 1",
                "status": "published",
                "is_published": True,
                "published_at": FIXED_NOW,
                "time_limit_minutes": 40,
                "question_count": 1,
                "audio_play_policy": "single_play",
                "single_play": True,
                "replay_policy": "once",
                "scoring_policy": "report_only",
                "questions": [{"question_number": 1, "type": "mcq", "answer": "A"}],
                "created_at": FIXED_NOW,
            }
        ],
        "listening_test_attempts": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "test_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "answers": {},
                "review_flags": [],
                "started_at": FIXED_FUTURE,
                "last_activity_at": FIXED_FUTURE,
                "resume_expires_at": FIXED_FUTURE,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "dictation_attempts": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "test_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "started_at": FIXED_FUTURE,
                "last_activity_at": FIXED_FUTURE,
                "resume_expires_at": FIXED_FUTURE,
                "expires_at": FIXED_FUTURE,
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "vocabulary_sets": [
            {
                "id": FIXED_OBJ_ID,
                "slug": "test-set",
                "title": "Vocab Set 1",
                "status": "published",
                "is_published": True,
                "published_revision": 1,
                "items": [{"id": FIXED_OBJ_ID, "word": "apple", "answer": "táo"}],
                "created_at": FIXED_NOW,
            }
        ],
        "vocabulary_set_sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "set_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "answers": {},
                "created_at": FIXED_FUTURE,
            }
        ],
        "writing_assignments": [
            {
                "id": FIXED_OBJ_ID,
                "student_id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "status": "in_progress",
                "task_type": "task2",
                "prompt": "Write an essay.",
                "draft_text": "Initial draft",
                "renderer_affinity": "legacy",
                "renderer_affinity_claimed_at": FIXED_NOW,
                "renderer_affinity_expires_at": FIXED_FUTURE,
                "started_at": FIXED_FUTURE,
                "last_activity_at": FIXED_FUTURE,
                "resume_expires_at": FIXED_FUTURE,
                "expires_at": FIXED_FUTURE,
                "due_at": FIXED_FUTURE,
                "created_at": FIXED_FUTURE,
                "updated_at": FIXED_FUTURE,
            }
        ],
        "questions": [
            {
                "id": FIXED_OBJ_ID,
                "session_id": FIXED_OBJ_ID,
                "part": 1,
                "order_num": 0,
                "question_text": "Where are you from?",
                "created_at": FIXED_NOW,
            }
        ],
        "responses": [
            {
                "id": FIXED_OBJ_ID,
                "session_id": FIXED_OBJ_ID,
                "question_id": FIXED_OBJ_ID,
                "transcript": "I am from Hanoi.",
                "band_score": 6.5,
                "fc_score": 6.5,
                "lr_score": 6.5,
                "gra_score": 6.5,
                "pr_score": 6.5,
                "status": "graded",
                "created_at": FIXED_NOW,
            }
        ],
        "writing_self_practice_sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "status": "in_progress",
                "task_type": "task2",
                "draft_text": "Draft essay",
                "created_at": FIXED_FUTURE,
            }
        ],
        "writing_essays": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "student_id": FIXED_OBJ_ID,
                "status": "graded",
                "content": "Sample essay text for testing.",
                "band": 6.5,
                "created_at": FIXED_NOW,
            }
        ],
        "mock_exams": [
            {
                "id": FIXED_OBJ_ID,
                "code": "MOCK-1",
                "title": "Mock 1",
                "status": "open",
                "is_open": True,
                "is_published": True,
                "created_at": FIXED_NOW,
            }
        ],
        "mock_exam_sittings": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "exam_id": FIXED_OBJ_ID,
                "mock_exam_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "integrity": {
                    "blur_count": 0,
                    "blur_seconds": 0,
                    "resumes": 0,
                    "offline_events": 0,
                },
                "created_at": FIXED_FUTURE,
            }
        ],
        "mock_sittings": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "exam_id": FIXED_OBJ_ID,
                "status": "in_progress",
                "created_at": FIXED_FUTURE,
            }
        ],
        "vocab_tasks": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "vocab_id": FIXED_OBJ_ID,
                "status": "pending",
                "created_at": FIXED_NOW,
            }
        ],
        "vocab_recommendations": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "word": "apple",
                "status": "pending",
                "created_at": FIXED_NOW,
            }
        ],
        "exercise_sessions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "status": "in_progress",
                "created_at": FIXED_FUTURE,
            }
        ],
        "quiz_word_stats": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "bank_id": FIXED_OBJ_ID,
                "word": "apple",
                "correct_count": 3,
                "wrong_count": 1,
                "created_at": FIXED_NOW,
            }
        ],
        "user_d1_questions": [
            {
                "id": FIXED_OBJ_ID,
                "user_id": FIXED_USER_ID,
                "vocabulary_id": FIXED_OBJ_ID,
                "context_sentence": "An apple a day keeps the doctor away.",
                "is_active": True,
                "status": "active",
                "created_at": FIXED_NOW,
            }
        ],
    }


def _resolve_ref(schema: dict[str, Any], root: dict[str, Any]) -> dict[str, Any]:
    ref = schema.get("$ref")
    if not ref:
        return schema
    cur: Any = root
    for part in ref.lstrip("#/").split("/"):
        cur = cur.get(part, {})
    return cur if isinstance(cur, dict) else {}


def _synth_value(schema: dict[str, Any], root: dict[str, Any], name: str = "", depth: int = 0) -> Any:
    if depth > 4:
        return None
    schema = _resolve_ref(schema, root)
    if "default" in schema and schema["default"] is not None:
        return copy.deepcopy(schema["default"])
    if "enum" in schema and schema["enum"]:
        return schema["enum"][0]
    if "anyOf" in schema:
        for opt in schema["anyOf"]:
            opt_r = _resolve_ref(opt, root)
            if opt_r.get("type") != "null":
                return _synth_value(opt_r, root, name, depth + 1)
        return None
    t = schema.get("type")
    if t == "object":
        props = schema.get("properties", {})
        req = schema.get("required", [])
        out: dict[str, Any] = {}
        for k in req:
            if k in props:
                out[k] = _synth_value(props[k], root, k, depth + 1)
        return out
    if t == "array":
        items = schema.get("items", {})
        min_items = schema.get("minItems", 0)
        count = max(1, min_items)
        return [_synth_value(items, root, name, depth + 1) for _ in range(count)]
    if t == "boolean":
        return True
    if t == "integer":
        mn = schema.get("minimum")
        return int(mn) if mn is not None else 1
    if t == "number":
        mn = schema.get("minimum")
        return float(mn) if mn is not None else 1.0
    if t == "string":
        fmt = schema.get("format", "")
        nl = name.lower()
        if fmt == "uuid" or nl.endswith("_id") or nl == "id":
            return FIXED_OBJ_ID
        if fmt == "email" or "email" in nl:
            return "learner@test.local"
        if fmt == "date-time":
            return FIXED_NOW
        if fmt == "date":
            return "2026-12-26"
        if "word" in nl or "headword" in nl:
            return "resilient"
        if "reason" in nl or "note" in nl or "message" in nl or "text" in nl or "content" in nl:
            return "Sample learner input text for 1054 measurement."
        if "name" in nl or "title" in nl:
            return "Test Item"
        min_len = schema.get("minLength", 1)
        val = "sample"
        if len(val) < min_len:
            val = val * ((min_len // len(val)) + 1)
            val = val[:min_len]
        return val
    return {}


def _fill_path_params(path: str) -> str:
    use_non_pending = (
        "/pending/" not in path
        and "/cards/" not in path
        and ("/vocabulary/bank/{vocab_id}" in path or "/flashcards/{vocab_id}/review" in path)
    )

    def _rep(match: re.Match[str]) -> str:
        pname = match.group(1)
        pl = pname.lower()
        if "order_code" in pl:
            return FIXED_ORDER_CODE
        if "slug" in pl:
            return "ielts-test-course"
        if "code" in pl:
            return "MOCK-1"
        if "shelf" in pl:
            return "writing_sample"
        if "kind" in pl:
            return "saved"
        if "section" in pl:
            return "reading"
        if "skill" in pl:
            return "reading"
        if "day_number" in pl or "sentence_idx" in pl or "q_num" in pl or "question_number" in pl:
            return "1"
        if "share_token" in pl:
            return "share-tok-1"
        if "vocab_id" in pl:
            if path.endswith("/mark-fixed"):
                return "55555555-5555-4555-8555-555555555555"
            return FIXED_OBJ_ID_2 if use_non_pending else FIXED_OBJ_ID
        return FIXED_OBJ_ID

    return re.sub(r"\{([^}]+)\}", _rep, path)


# Explicit payload overrides for well-known batch (a) routes so they reach real write calls cleanly.
ROUTE_BODY_OVERRIDES: dict[str, dict[str, Any]] = {
    "POST /api/flashcards/stacks": {"name": "Stack 1054", "filter_config": {}},
    "POST /api/flashcards/stacks/preview": {"filter_config": {}},
    "POST /api/flashcards/stacks/{stack_id}/cards": {"vocabulary_id": FIXED_OBJ_ID_2},
    "POST /api/flashcards/{vocab_id}/review": {"rating": "good"},
    "POST /api/vocabulary/bank/": {
        "headword": "resilient",
        "meaning_vi": "kiên cường",
        "definition": "able to recover quickly",
        "source": "manual",
    },
    "PATCH /api/vocabulary/bank/{vocab_id}": {"mastered": True},
    "POST /api/vocabulary/bank/pending/bulk-confirm": {"ids": [FIXED_OBJ_ID]},
    "POST /api/vocabulary/bank/{vocab_id}/report": {"reason": "sai chính tả"},
    "POST /api/courses/{slug}/open-alerts": {"email": "learner@test.local"},
    "POST /api/enrollment-orders": {
        "product_slug": "ielts-test-course",
        "request_key": FIXED_OBJ_ID,
        "buyer_name": "Test Learner",
        "buyer_phone": "0900000000",
    },
    "POST /api/enrollment-orders/{order_code}/cancel": {"reason": "đổi kế hoạch học"},
    "POST /api/enrollment-orders/{order_code}/report-transfer": {"transfer_note": "da chuyen khoan 1000000"},
    "PATCH /api/library/me/marks/{shelf}/{kind}": {"item_key": FIXED_OBJ_ID, "item_id": FIXED_OBJ_ID, "state": "saved"},
    "PATCH /api/course/lessons/{lesson_id}/progress": {"completed": True},
    "PATCH /api/listening/tests/attempts/{attempt_id}/answers": {"q_num": 1, "user_answer": "A"},
    "PATCH /api/reading/test/attempts/{attempt_id}/answers": {"q_num": 1, "user_answer": "A"},
    "PATCH /api/writing/my-assignments/{assignment_id}/draft": {"draft_text": "Updated draft essay"},
    "PATCH /api/writing/self-practice/sessions/{session_id}/draft": {"draft_text": "Updated self practice draft"},
    "POST /sessions": {"mode": "practice", "part": 1, "topic": "Hometown"},
    "POST /api/listening/attempts": {"content_id": FIXED_OBJ_ID},
    "POST /api/listening/tests/dictation/flag": {"reason": "audio_error", "description": "khong nghe ro"},
}


@dataclass
class RouteCatalogEntry:
    spec: m1054.WriteRouteSpec
    location: str
    url: str
    json_body: Any
    has_body: bool
    is_multipart: bool
    module_name: str
    func_name: str


def _iter_api_routes(routes: Any, prefix: str = ""):
    for r in routes:
        if hasattr(r, "effective_route_contexts"):
            for ctx in r.effective_route_contexts():
                sr = getattr(ctx, "route", None) or getattr(ctx, "original_route", None)
                if sr is not None:
                    yield sr, getattr(ctx, "path", getattr(sr, "path", ""))
        elif hasattr(r, "original_router"):
            p = getattr(getattr(r, "include_context", None), "prefix", "") or ""
            yield from _iter_api_routes(r.original_router.routes, prefix + p)
        elif hasattr(r, "methods") and hasattr(r, "endpoint"):
            yield r, prefix + getattr(r, "path", "")


def _build_catalog(app: Any, openapi_schema: dict[str, Any]) -> list[RouteCatalogEntry]:
    import inspect

    route_map: dict[tuple[str, str], Any] = {}
    for r, full_path in _iter_api_routes(app.routes):
        for meth in (getattr(r, "methods", None) or ()):
            route_map[(meth.lower(), full_path)] = r

    paths_obj = openapi_schema.get("paths", {})
    specs = [s for s in m1054.discover_write_routes(openapi_schema) if s.batch == "a"]
    catalog: list[RouteCatalogEntry] = []
    for spec in specs:
        r = route_map.get((spec.method.lower(), spec.path))
        loc = ""
        mod_name = ""
        func_name = ""
        if r is not None:
            ep = r.endpoint
            mod_name = ep.__module__
            func_name = ep.__name__
            sf = inspect.getsourcefile(ep) or ""
            if "/backend/" in sf:
                sf = "backend/" + sf.split("/backend/", 1)[1]
            lineno = inspect.getsourcelines(ep)[1]
            loc = f"{sf}:{lineno}"

        op = paths_obj.get(spec.path, {}).get(spec.method.lower(), {})
        rb = op.get("requestBody", {}).get("content", {})
        is_multipart = "multipart/form-data" in rb
        has_json = "application/json" in rb
        body: Any = None
        if spec.label in ROUTE_BODY_OVERRIDES:
            body = copy.deepcopy(ROUTE_BODY_OVERRIDES[spec.label])
            has_json = True
        elif has_json:
            schema = rb["application/json"].get("schema", {})
            body = _synth_value(schema, openapi_schema)

        catalog.append(
            RouteCatalogEntry(
                spec=spec,
                location=loc,
                url=_fill_path_params(spec.path),
                json_body=body,
                has_body=has_json,
                is_multipart=is_multipart,
                module_name=mod_name,
                func_name=func_name,
            )
        )
    return catalog


def _install_global_patches(fake_db: DeterministicFakeDB) -> tuple[list[tuple[Any, str, Any]], FakeSupabaseClient]:
    """Patch all loaded supabase_admin, create_client, get_supabase_user, and error-log writers."""
    fake_sb = FakeSupabaseClient(fake_db)
    saved: list[tuple[Any, str, Any]] = []

    def _set(mod: Any, attr: str, new_val: Any) -> None:
        if hasattr(mod, attr):
            saved.append((mod, attr, getattr(mod, attr)))
            setattr(mod, attr, new_val)

    async def _fake_get_user(*_a: Any, **_kw: Any) -> dict[str, Any]:
        return {
            "id": FIXED_USER_ID,
            "email": "learner@test.local",
            "role": "authenticated",
            "user_metadata": {"full_name": "Test Learner"},
        }

    def _fake_create_client(*_a: Any, **_kw: Any) -> FakeSupabaseClient:
        return fake_sb

    def _noop_error_log(*_a: Any, **_kw: Any) -> None:
        return None

    import database  # noqa: PLC0415

    orig_admin = database.supabase_admin
    for mod_name, mod in list(sys.modules.items()):
        if mod is None:
            continue
        if mod_name in ("main", "database", "supabase") or mod_name.startswith(("routers.", "services.")):
            # Replace supabase_admin even when imported under an alias (e.g. `as db`).
            for attr, val in list(vars(mod).items()):
                if val is orig_admin:
                    saved.append((mod, attr, val))
                    setattr(mod, attr, fake_sb)
            if mod_name == "supabase" or hasattr(mod, "create_client"):
                _set(mod, "create_client", _fake_create_client)
            if hasattr(mod, "get_supabase_user"):
                _set(mod, "get_supabase_user", _fake_get_user)
            if hasattr(mod, "_user_sb"):
                _set(mod, "_user_sb", lambda _tok, _sb=fake_sb: _sb)
            if mod_name == "main" and hasattr(mod, "_insert_error_log_safely"):
                _set(mod, "_insert_error_log_safely", _noop_error_log)
            if mod_name == "routers.writing_student" and hasattr(mod, "get_user_access_code_permissions"):
                _set(mod, "get_user_access_code_permissions", lambda _uid: ["all"])
            if mod_name == "routers.flashcards" and hasattr(mod, "is_flashcard_enabled"):
                _set(mod, "is_flashcard_enabled", lambda *_a, **_kw: True)
            if mod_name == "routers.vocabulary_bank" and hasattr(mod, "is_vocab_bank_enabled"):
                _set(mod, "is_vocab_bank_enabled", lambda *_a, **_kw: True)
            if mod_name == "routers.exercises" and hasattr(mod, "is_d1_enabled"):
                _set(mod, "is_d1_enabled", lambda *_a, **_kw: True)
            if mod_name == "services.runtime_flags" and hasattr(mod, "is_enabled"):
                def _flag_enabled(key: str, default: bool = False, *_a: Any, **_kw: Any) -> bool:
                    kl = str(key).lower()
                    if any(b in kl for b in ("maintenance", "kill", "freeze", "pause", "disable", "block", "drain", "readonly")):
                        return False
                    return True

                _set(mod, "is_enabled", _flag_enabled)
            if mod_name == "routers.vocab_units" and hasattr(mod, "_is_pilot_user"):
                _set(mod, "_is_pilot_user", lambda *_a, **_kw: True)
            if mod_name == "services.access_code_permissions" and hasattr(mod, "get_user_access_code_permissions"):
                _set(mod, "get_user_access_code_permissions", lambda *_a, **_kw: ["all"])
            if mod_name == "routers.sessions" and hasattr(mod, "get_user_access_code_permissions"):
                _set(mod, "get_user_access_code_permissions", lambda *_a, **_kw: ["all"])
    # Also enable feature flags on settings object safely for the duration of the run.
    config_mod = sys.modules.get("config")
    if config_mod is not None and hasattr(config_mod, "settings"):
        st = config_mod.settings
        for flag in (
            "FLASHCARD_ENABLED",
            "VOCAB_BANK_FEATURE_FLAG_ENABLED",
            "D1_ENABLED",
            "WRITING_SELF_PRACTICE_ENABLED",
            "SINGLE_SESSION_ENABLED",
        ):
            if hasattr(st, flag):
                saved.append((st, flag, getattr(st, flag)))
                setattr(st, flag, True)
    return saved, fake_sb


def _restore_patches(saved: list[tuple[Any, str, Any]]) -> None:
    for mod, attr, old_val in reversed(saved):
        setattr(mod, attr, old_val)


def _strip_noise_tables(snapshot: dict[str, list[dict[str, Any]]]) -> dict[str, list[dict[str, Any]]]:
    """Drop logging/telemetry tables from equality comparison."""
    return {k: v for k, v in snapshot.items() if k not in m1054.INTENTIONAL_SKIP_TABLES}


async def _send_request(client: httpx.AsyncClient, entry: RouteCatalogEntry) -> tuple[int, str]:
    headers = {"Authorization": FIXED_TOKEN}
    method = entry.spec.method.upper()
    try:
        if entry.is_multipart:
            files = {"file": ("test.txt", b"sample content", "text/plain")}
            resp = await client.request(method, entry.url, headers=headers, files=files)
        elif entry.has_body and entry.json_body is not None:
            resp = await client.request(method, entry.url, headers=headers, json=entry.json_body)
        else:
            resp = await client.request(method, entry.url, headers=headers)
        return resp.status_code, resp.text[:400]
    except httpx.ReadTimeout as exc:
        return 504, f"ReadTimeout: {exc}"
    except Exception as exc:  # noqa: BLE001
        return 500, f"{type(exc).__name__}: {exc}"


async def run_batch_a(
    *,
    limit_routes: int | None = None,
    only_routes: set[str] | None = None,
) -> tuple[list[m1054.EvaluatedWriteRow], dict[str, Any]]:
    from main import app  # noqa: PLC0415

    # Disable FastAPI exception re-raise inside TestClient/ASGITransport so we capture HTTP status honestly.
    openapi_schema = app.openapi()
    catalog = _build_catalog(app, openapi_schema)
    if only_routes is not None:
        catalog = [c for c in catalog if c.spec.label in only_routes]
    if limit_routes is not None:
        catalog = catalog[:limit_routes]

    seed = build_base_seed()
    fake_db = DeterministicFakeDB(seed)
    saved, _ = _install_global_patches(fake_db)
    # Override writing permission & student deps safely.
    old_overrides = dict(app.dependency_overrides)
    try:
        # Override any dependency named require_writing_permission or get_current_student.
        for r, _ in _iter_api_routes(app.routes):
            dep = getattr(r, "dependant", None)
            if not dep:
                continue
            for sub in dep.dependencies:
                if sub.call is None:
                    continue
                nm = getattr(sub.call, "__name__", "")
                if nm == "require_writing_permission":
                    app.dependency_overrides[sub.call] = lambda: {"id": FIXED_USER_ID, "email": "learner@test.local"}
                elif nm == "get_current_student":
                    app.dependency_overrides[sub.call] = lambda: {"id": FIXED_USER_ID, "email": "learner@test.local"}

        rows: list[m1054.EvaluatedWriteRow] = []
        stats = {
            "total_routes_attempted": len(catalog),
            "routes_measured_with_write": 0,
            "routes_uncompared_no_write": 0,
            "routes_unmeasured_clean_err": 0,
        }
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver", timeout=5.0) as client:
            for entry in catalog:
                # 1. Clean run
                clean_inj = m1054.FaultInjector()
                fake_db.reset(seed, clean_inj)
                clean_status, clean_body = await _send_request(client, entry)
                # Let any scheduled tasks finish cleanly.
                await asyncio.sleep(0)
                clean_snap = _strip_noise_tables(fake_db.snapshot())
                clean_unmodeled_rpcs = set(fake_db.unmodeled_rpcs)
                write_events = list(clean_inj.events)

                if clean_status >= 400:
                    stats["routes_unmeasured_clean_err"] += 1
                    rows.append(
                        m1054.EvaluatedWriteRow(
                            route=entry.spec.label,
                            lenh_ghi_thu="",
                            bang="",
                            kieu_hong="",
                            ma_tra_ve=str(clean_status),
                            noi_phan_chua_luu="",
                            cac_bang_thay_doi="",
                            bam_lai_xong="",
                            nhan=m1054.LABEL_UNMEASURED,
                            tep_dong=f"{entry.location} clean_{clean_status}".strip(),
                        )
                    )
                    continue

                if not write_events:
                    stats["routes_uncompared_no_write"] += 1
                    rows.append(
                        m1054.EvaluatedWriteRow(
                            route=entry.spec.label,
                            lenh_ghi_thu="",
                            bang="",
                            kieu_hong="",
                            ma_tra_ve=str(clean_status),
                            noi_phan_chua_luu="",
                            cac_bang_thay_doi="khong",
                            bam_lai_xong="",
                            nhan=m1054.LABEL_UNCOMPARED,
                            tep_dong=f"{entry.location} clean_{clean_status}_khong_co_lenh_ghi".strip(),
                        )
                    )
                    continue

                stats["routes_measured_with_write"] += 1
                base_snap = _strip_noise_tables(seed)

                # Test each recorded write event across all 3 fault modes.
                has_update = any(ev.op == "update" for ev in write_events)
                for ev in write_events:
                    # 1054-soat-lat-1 point 2: unmodeled RPCs without table mutation -> Chưa đo.
                    if ev.op == "rpc" and ev.table.removeprefix("rpc:") in clean_unmodeled_rpcs:
                        rows.append(
                            m1054.EvaluatedWriteRow(
                                route=entry.spec.label,
                                lenh_ghi_thu=str(ev.seq),
                                bang=ev.table,
                                kieu_hong="",
                                ma_tra_ve=str(clean_status),
                                noi_phan_chua_luu="",
                                cac_bang_thay_doi="",
                                bam_lai_xong="",
                                nhan=m1054.LABEL_UNMEASURED,
                                tep_dong=f"{entry.location} rpc_chua_gia_lap_tren_bang_that".strip(),
                            )
                        )
                        continue
                    for mode in m1054.ALL_FAULT_MODES:
                        if mode == m1054.FAULT_UPDATE_ZERO_ROWS and ev.op != "update":
                            continue
                        # Fault run
                        fault_inj = m1054.FaultInjector(target_seq=ev.seq, fault_mode=mode)
                        fake_db.reset(seed, fault_inj)
                        f_status, f_body = await _send_request(client, entry)
                        await asyncio.sleep(0)
                        f_snap = _strip_noise_tables(fake_db.snapshot())

                        if not fault_inj.fired:
                            rows.append(
                                m1054.EvaluatedWriteRow(
                                    route=entry.spec.label,
                                    lenh_ghi_thu=str(ev.seq),
                                    bang=ev.table,
                                    kieu_hong=mode,
                                    ma_tra_ve=str(f_status),
                                    noi_phan_chua_luu="",
                                    cac_bang_thay_doi="",
                                    bam_lai_xong="",
                                    nhan=m1054.LABEL_UNCOMPARED,
                                    tep_dong=f"{entry.location} fault_not_fired_at_seq_{ev.seq}".strip(),
                                )
                            )
                            continue

                        # Retry run (fault cleared, starting from post-fault DB state)
                        retry_inj = m1054.FaultInjector()
                        fake_db.reset(f_snap, retry_inj)
                        await _send_request(client, entry)
                        await asyncio.sleep(0)
                        r_snap = _strip_noise_tables(fake_db.snapshot())

                        obs = m1054.FaultRunOutcome(
                            route=entry.spec.label,
                            write_seq=ev.seq,
                            table=ev.table,
                            fault_mode=mode,
                            status_code=f_status,
                            body_text=f_body,
                            clean_snapshot=clean_snap,
                            after_fault_snapshot=f_snap,
                            after_retry_snapshot=r_snap,
                            in_background=(ev.source == "background"),
                            location=entry.location,
                        )
                        evaluated = m1054.evaluate_fault_outcome(obs, baseline_initial=base_snap)
                        # Clarify bulk-confirm 0-row honesty: server returns confirmed: [] (UI bug).
                        if (
                            entry.spec.label == "POST /api/vocabulary/bank/pending/bulk-confirm"
                            and mode == m1054.FAULT_UPDATE_ZERO_ROWS
                            and '"confirmed":[]' in f_body.replace(" ", "")
                        ):
                            evaluated = m1054.EvaluatedWriteRow(
                                **{
                                    **evaluated.__dict__,
                                    "tep_dong": f"{evaluated.tep_dong} may_chu_tra_confirmed_rong_loi_o_man_goi".strip(),
                                }
                            )
                        rows.append(evaluated)

                # Explicitly note skipped background D1 AI generation for pending confirm routes.
                if entry.spec.label in (
                    "POST /api/vocabulary/bank/pending/{vocab_id}/confirm",
                    "POST /api/vocabulary/bank/pending/bulk-confirm",
                ):
                    rows.append(
                        m1054.EvaluatedWriteRow(
                            route=entry.spec.label,
                            lenh_ghi_thu="bg",
                            bang="user_d1_questions",
                            kieu_hong="",
                            ma_tra_ve="",
                            noi_phan_chua_luu="",
                            cac_bang_thay_doi="",
                            bam_lai_xong="",
                            nhan=m1054.LABEL_UNMEASURED,
                            tep_dong=f"{entry.location} viec_nen_tao_cau_D1_goi_AI_khong_chay_tren_Mac".strip(),
                        )
                    )

                if not has_update:
                    rows.append(
                        m1054.EvaluatedWriteRow(
                            route=entry.spec.label,
                            lenh_ghi_thu="",
                            bang="",
                            kieu_hong=m1054.FAULT_UPDATE_ZERO_ROWS,
                            ma_tra_ve="",
                            noi_phan_chua_luu="",
                            cac_bang_thay_doi="",
                            bam_lai_xong="",
                            nhan=m1054.LABEL_UNCOMPARED,
                            tep_dong=f"{entry.location} chi_co_insert_delete_upsert_rpc".strip(),
                        )
                    )
        return rows, stats
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(old_overrides)
        _restore_patches(saved)


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run 1054 batch (a) fake-DB fault-injection harness.")
    parser.add_argument("--out", type=Path, required=True, help="Output TSV path.")
    parser.add_argument("--private-dir", type=Path, default=m1054.DEFAULT_PRIVATE_DIR)
    parser.add_argument("--limit-routes", type=int, default=None)
    parser.add_argument("--only-routes-file", type=Path, default=None, help="Newline-separated route labels.")
    parser.add_argument("--verify-twice", action="store_true", help="Run twice and assert byte-identical TSV.")
    args = parser.parse_args(argv)

    only: set[str] | None = None
    if args.only_routes_file is not None:
        only = {ln.strip() for ln in args.only_routes_file.read_text(encoding="utf-8").splitlines() if ln.strip()}

    rows1, stats1 = asyncio.run(run_batch_a(limit_routes=args.limit_routes, only_routes=only))
    m1054.write_results_tsv(args.out, rows1, private_dir=args.private_dir)
    h1 = _sha256_file(args.out)

    label_counts: dict[str, int] = {}
    for r in rows1:
        label_counts[r.nhan] = label_counts.get(r.nhan, 0) + 1

    print(f"RUN1 stats={json.dumps(stats1, ensure_ascii=False)}")
    print(f"RUN1 rows={len(rows1)} sha256={h1}")
    print(f"RUN1 labels={json.dumps(label_counts, ensure_ascii=False, sort_keys=True)}")

    if args.verify_twice:
        out2 = args.out.with_suffix(".run2.tsv")
        rows2, stats2 = asyncio.run(run_batch_a(limit_routes=args.limit_routes, only_routes=only))
        m1054.write_results_tsv(out2, rows2, private_dir=args.private_dir)
        h2 = _sha256_file(out2)
        identical = h1 == h2
        print(f"RUN2 stats={json.dumps(stats2, ensure_ascii=False)}")
        print(f"RUN2 rows={len(rows2)} sha256={h2} identical={identical}")
        if not identical:
            print("ERROR: RUN1 and RUN2 TSV outputs differ!", file=sys.stderr)
            return 2
        out2.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
