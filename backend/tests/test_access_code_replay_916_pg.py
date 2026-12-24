"""916 (D-1188): two simultaneous sends of one issuance request, on real PostgreSQL.

Runs the real ``generate_and_assign_code`` route against migrations 383, 384 and
511 on a LOCAL disposable cluster (``TEST_PG_URL``; ``REQUIRE_PG=1`` forbids the
skip). The primary key, the grant trigger and their lock order cannot be proved
with an in-memory table.
"""
import asyncio
import json
import threading
from types import SimpleNamespace
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException

import routers.admin as admin_module
import test_migration_384_credit_ledger_enrollment_rpcs as m384
from routers.admin import access_code_admin as aca
from services import entitlements
from test_migration_511_access_code_one_live_grant import pg  # noqa: F401  (fixture)

EXTRA = """
ALTER TABLE users ADD COLUMN access_code_used text, ADD COLUMN permissions text[];
ALTER TABLE access_codes ADD COLUMN permissions text[], ADD COLUMN code_type text,
    ADD COLUMN cohort_id uuid, ADD COLUMN session_limit int;
ALTER TABLE user_code_assignments ADD COLUMN assigned_by uuid, ADD COLUMN reason text,
    ADD COLUMN revoked_at timestamptz;
CREATE UNIQUE INDEX ON user_code_assignments (user_id, code_id);
CREATE TABLE access_code_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id uuid, action text, code_id uuid, target_user_id uuid, before jsonb, after jsonb);
"""


class ApiError(Exception):
    """Same attributes as postgrest.APIError."""

    def __init__(self, exc):
        self.code, self.message, self.details = exc.sqlstate, str(exc.args[0]), exc.detail
        super().__init__({"code": self.code, "message": self.message, "details": self.details})


class Db:
    """The PostgREST calls the route makes, one autocommit connection per call."""

    def __init__(self, schema):
        self.schema = schema

    def table(self, name):
        return Query(self.schema, name)


class Query:
    def __init__(self, schema, name):
        self.schema, self.name, self.where, self.args = schema, name, [], []
        self.verb, self.payload = "select", None

    def select(self, *_a, **_k):
        return self

    def limit(self, _n):
        return self

    def order(self, *_a, **_k):
        return self

    def eq(self, column, value):
        self.args.append(str(value).lower() if isinstance(value, bool) else str(value))
        self.where.append(f"{column}::text = ${len(self.args)}")
        return self

    def in_(self, column, values):
        self.args.append([str(v) for v in values])
        self.where.append(f"{column}::text = ANY(${len(self.args)}::text[])")
        return self

    def insert(self, payload):
        self.verb, self.payload = "insert", payload
        return self

    def update(self, payload):
        self.verb, self.payload = "update", payload
        return self

    async def _run(self):
        con = await asyncpg.connect(m384._url())
        try:
            await con.execute(f"SET search_path = {self.schema}, pg_catalog")
            where = (" WHERE " + " AND ".join(self.where)) if self.where else ""
            if self.verb == "select":
                sql = f"SELECT to_jsonb(t) FROM {self.name} t{where}"
            else:
                self.args.append(json.dumps(self.payload))
                record = f"jsonb_populate_record(NULL::{self.name}, ${len(self.args)}::jsonb)"
                columns = ", ".join(self.payload)
                if self.verb == "insert":
                    sql = (f"INSERT INTO {self.name} ({columns}) SELECT {columns} FROM {record} "
                           f"RETURNING to_jsonb({self.name})")
                else:
                    sets = ", ".join(f"{c} = (SELECT r.{c} FROM {record} r)" for c in self.payload)
                    sql = f"UPDATE {self.name} SET {sets}{where} RETURNING to_jsonb({self.name})"
            return [json.loads(row[0]) for row in await con.fetch(sql, *self.args)]
        except asyncpg.PostgresError as exc:
            raise ApiError(exc) from None
        finally:
            await con.close()

    def execute(self):
        out = {}

        def work():
            try:
                out["data"] = asyncio.run(self._run())
            except Exception as exc:  # noqa: BLE001
                out["error"] = exc

        thread = threading.Thread(target=work)
        thread.start()
        thread.join()
        if "error" in out:
            raise out["error"]
        return SimpleNamespace(data=out["data"])




async def _prepare(pg, monkeypatch):
    await pg.con.execute(EXTRA)
    db = Db(pg.schema)
    admin = str(uuid4())

    async def require_admin(_authorization):
        return {"id": admin}

    for module in (aca, admin_module, entitlements):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(aca, "require_admin", require_admin)
    monkeypatch.setattr(aca, "resolve_product_code_grant", lambda pid, days, credits, cohort: (
        {"product_id": pid, "grant_days": days, "grant_credits": credits,
         "permissions": ["writing"]} if pid else {}))
    monkeypatch.setattr(entitlements, "fetch_products",
                        lambda ids: {pid: {"id": pid, "course_id": str(uuid4())} for pid in ids})


def _body(user, **extra):
    return aca.GenerateAndAssignRequest(user_id=str(user), permissions=["writing"],
                                        client_request_id=uuid4(), **extra)


async def _send_twice_at_once(body, monkeypatch):
    """Both requests pass the id lookup and reach the INSERT together."""
    barrier = threading.Barrier(2, timeout=20)
    real = aca.insert_one_with_unique_code

    def together(table, row):
        barrier.wait()
        return real(table, row)

    monkeypatch.setattr(aca, "insert_one_with_unique_code", together)

    def send():
        try:
            return asyncio.run(aca.generate_and_assign_code(body, authorization="Bearer x"))
        except Exception as exc:  # noqa: BLE001
            return exc

    return await asyncio.gather(asyncio.to_thread(send), asyncio.to_thread(send))


@pytest.mark.asyncio
@pytest.mark.parametrize("active", [True, False])
async def test_two_simultaneous_sends_issue_one_code(pg, monkeypatch, active):  # noqa: F811
    await _prepare(pg, monkeypatch)
    user = await pg.user(active=active)
    a, b = await _send_twice_at_once(_body(user, session_limit=5), monkeypatch)
    assert isinstance(a, dict) and isinstance(b, dict), (a, b)
    assert a["code_id"] == b["code_id"] and a["code"] == b["code"]
    assert sorted([bool(a.get("replayed")), bool(b.get("replayed"))]) == [False, True]
    rows = await pg.con.fetch("SELECT is_revoked, is_active, used_by FROM access_codes")
    assert [tuple(r) for r in rows] == [(False, True, user)]
    assert await pg.con.fetchval("SELECT count(*) FROM user_code_assignments WHERE is_active") == 1
    assert await pg.con.fetchval("SELECT count(*) FROM access_code_audit") == 1
    assert await pg.con.fetchval("SELECT is_active FROM users WHERE id = $1", user) is True


@pytest.mark.asyncio
async def test_two_simultaneous_sends_of_a_product_code_grant_once(pg, monkeypatch):  # noqa: F811
    await _prepare(pg, monkeypatch)
    user = await pg.user()
    (product,) = await pg.class_products(1)
    body = _body(user, product_id=str(product), grant_days=30, grant_credits=5)
    a, b = await _send_twice_at_once(body, monkeypatch)
    assert isinstance(a, dict) and isinstance(b, dict), (a, b)
    assert a["code_id"] == b["code_id"]
    assert await pg.counts(user) == (1, 5)


@pytest.mark.asyncio
async def test_resending_a_revoked_product_code_does_not_grant_again(pg, monkeypatch):  # noqa: F811
    await _prepare(pg, monkeypatch)
    user = await pg.user()
    (product,) = await pg.class_products(1)
    body = _body(user, product_id=str(product), grant_days=30, grant_credits=5)
    first = await aca.generate_and_assign_code(body, authorization="Bearer x")
    await pg.con.execute("UPDATE access_codes SET is_revoked = true, is_active = false")
    before = await pg.counts(user)
    used_at = await pg.con.fetchval("SELECT used_at FROM access_codes")
    with pytest.raises(HTTPException) as refused:
        await aca.generate_and_assign_code(body, authorization="Bearer x")
    assert refused.value.status_code == 409 and first["code"] in str(refused.value.detail)
    assert await pg.counts(user) == before
    assert await pg.con.fetchval("SELECT status FROM entitlements WHERE user_id = $1", user) == "revoked"
    assert await pg.con.fetchval("SELECT used_at FROM access_codes") == used_at


@pytest.mark.asyncio
async def test_first_send_commits_between_lookup_and_course_check(pg, monkeypatch):  # noqa: F811
    """The late request sees the course its own twin has just granted."""
    await _prepare(pg, monkeypatch)
    user = await pg.user()
    (product,) = await pg.class_products(1)
    course = str(await pg.con.fetchval("SELECT course_id FROM course_products WHERE id = $1", product))
    monkeypatch.setattr(entitlements, "fetch_products",
                        lambda ids: {pid: {"id": pid, "course_id": course} for pid in ids})
    body = _body(user, product_id=str(product), grant_days=30, grant_credits=5)
    real, state = entitlements.has_course_entitlement, {"nested": False}

    def twin_lands_first(user_id, course_id, kinds=None):
        if not state["nested"]:
            state["nested"] = True
            state["first"] = asyncio.run(aca.generate_and_assign_code(body, authorization="Bearer x"))
        else:
            return real(user_id, course_id, kinds)
        return real(user_id, course_id, kinds)

    monkeypatch.setattr(entitlements, "has_course_entitlement", twin_lands_first)
    late = await aca.generate_and_assign_code(body, authorization="Bearer x")
    assert late["replayed"] is True and late["code_id"] == state["first"]["code_id"]
    assert await pg.counts(user) == (1, 5)
