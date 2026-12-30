"""FREETRIAL-0047, migration 543: windows, money kept on a returned run, IP and filter limits, client cuts.

Needs TEST_PG_URL; REQUIRE_PG=1 forbids skips (same rules as the 371 tests).
"""
import asyncio
import json
from datetime import datetime
from decimal import Decimal
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

import test_migration_371_free_trial as base

FORWARD = (base.MIGRATIONS / "543_free_trial_limits.sql").read_text(encoding="utf-8")
ROLLBACK = (base.MIGRATIONS / "rollback" / "543_free_trial_limits.sql").read_text(encoding="utf-8")
IP, IP2 = "a" * 64, "b" * 64
# Caps wide enough that only the rule under test can refuse, whatever the hour of the run.
LIMITS = {"day_count": 50, "total_count": 90, "in_flight_hours": 4, "ip_day_count": 15, "ip_in_flight": 3,
          "filtered_day_count": 3, "reserve_anthropic_usd": 0.6, "reserve_openai_usd": 0.012,
          "day_cap_anthropic": 1000, "day_cap_openai": 1000, "day_cap_total": 1000,
          "total_cap_anthropic": 9000, "total_cap_openai": 9000, "total_cap_total": 9000}


class Pg:
    def __init__(self, h):
        self.h, self.con = h, h.con

    async def learner(self):
        uid = await self.h.user()
        await self.h.account(uid)
        return uid

    async def reserve(self, uid, kind="speaking", ip=IP, con=None, key=None, **limits):
        raw = await (con or self.con).fetchval("SELECT fn_trial_reserve($1,$2,$3,$4,$5::jsonb)::text", uid, kind,
                                               key or uuid4(), ip, json.dumps({**LIMITS, **limits}))
        return json.loads(raw)

    async def run(self, uid, outcome, a=None, o=None, **kw):
        r = await self.reserve(uid, **kw)
        assert r["granted"], r
        return await self.h.settle(uid, r["reservation_id"], outcome, a, o)

    async def spent(self, provider="anthropic"):
        return await self.con.fetchval(
            "SELECT coalesce(sum(spent_usd), 0) FROM trial_spend_ledger WHERE provider = $1", provider)


@pytest_asyncio.fixture
async def pg():
    h = await base._prepare()
    try:
        await h.migrate()
        await h.con.execute(h.sql(FORWARD))
        await h.con.execute(h.sql(FORWARD))  # re-runnable
        yield Pg(h)
    finally:
        await base._cleanup(h)


async def _clock(pg, vn: str):
    """Reload the functions against a fixed Vietnam time."""
    s = pg.h.schema
    await pg.con.execute(f"CREATE OR REPLACE FUNCTION {s}.fake_now() RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS "
                         f"$f$ SELECT timestamptz '2026-12-30 {vn}+07' $f$")
    await pg.con.execute(pg.h.sql(FORWARD.replace("pg_catalog.now()", "public.fake_now()")))


@pytest.mark.asyncio
@pytest.mark.parametrize("vn,slot,reopens", [("00:00:00", 1, "2026-12-29T21:00"), ("03:59:59", 1, "2026-12-29T21:00"),
                                             ("04:00:00", 2, "2026-12-30T01:00"), ("12:30:00", 4, "2026-12-30T09:00")])
async def test_each_window_opens_one_sixth_plus_what_is_left(pg, vn, slot, reopens):
    await _clock(pg, vn)
    caps = {"day_cap_anthropic": 6, "reserve_anthropic_usd": 1, "reserve_openai_usd": 0, "in_flight_hours": 0}
    uid = await pg.learner()
    for _ in range(slot):
        assert (await pg.reserve(uid, **caps))["granted"]
    refused = await pg.reserve(uid, **caps)
    assert refused["reason"] == "window_budget"
    await pg.con.execute("SET TIME ZONE 'UTC'")
    again = await pg.reserve(uid, **caps)
    assert datetime.fromisoformat(again["reopens_at"]) == datetime.fromisoformat(reopens + ":00+00:00")


@pytest.mark.asyncio
async def test_the_last_window_reaches_the_day_cap_and_then_says_day_budget(pg):
    await _clock(pg, "23:59:00")
    caps = {"day_cap_anthropic": 6, "reserve_anthropic_usd": 1, "reserve_openai_usd": 0, "in_flight_hours": 0}
    uid = await pg.learner()
    for _ in range(6):
        assert (await pg.reserve(uid, **caps))["granted"]
    assert (await pg.reserve(uid, **caps))["reason"] == "day_budget"


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome,a,o,want_a,want_o", [
    ("released", None, None, "0", "0"), ("released", 0.2, None, "0.2", "0"),
    ("timeout_settled", None, None, "0.6", "0.012"), ("client_disconnected", None, None, "0.6", "0.012"),
    ("client_disconnected", 0, 0, "0", "0"), ("filtered", 0.0005, 0, "0.0005", "0"), ("released", 9, 9, "0.6", "0.012")])
async def test_the_run_comes_back_and_the_money_stays(pg, outcome, a, o, want_a, want_o):
    uid = await pg.learner()
    await pg.run(uid, outcome, a, o, kind="writing", day_count=1, total_count=1)
    assert (await pg.spent(), await pg.spent("openai")) == (Decimal(want_a), Decimal(want_o))
    assert (await pg.reserve(uid, kind="writing", day_count=1, total_count=1))["granted"]


@pytest.mark.asyncio
async def test_a_graded_run_is_still_consumed(pg):
    uid = await pg.learner()
    assert (await pg.run(uid, "settled", 0.1, 0.01))["status"] == "consumed"
    assert (await pg.reserve(uid, day_count=1))["reason"] == "daily_limit"


@pytest.mark.asyncio
async def test_ip_day_limit_spans_accounts_and_ignores_system_failures(pg):
    a, b = await pg.learner(), await pg.learner()
    await pg.run(a, "settled", ip_day_count=2)
    await pg.run(a, "timeout_settled", ip_day_count=2)
    await pg.run(a, "released", ip_day_count=2)
    await pg.run(a, "filtered", 0, 0, ip_day_count=2, kind="writing")
    await pg.run(b, "client_disconnected", ip_day_count=2)
    assert (await pg.reserve(b, ip_day_count=2))["reason"] == "ip_daily_limit"
    assert (await pg.reserve(b, ip_day_count=2, ip=IP2))["granted"]


@pytest.mark.asyncio
async def test_parallel_runs_of_one_ip_never_pass_three(pg):
    users = [await pg.learner() for _ in range(10)]
    cons = [await pg.h.connect() for _ in users]
    out = await asyncio.gather(*(pg.reserve(u, con=c) for u, c in zip(users, cons)))
    assert sum(r["granted"] for r in out) == 3
    assert {r["reason"] for r in out} == {"ok", "ip_in_flight"}


@pytest.mark.asyncio
async def test_a_missing_or_raw_ip_and_missing_new_limits_refuse(pg):
    uid = await pg.learner()
    for bad in (None, "", "1.2.3.4", "A" * 64):
        assert (await pg.reserve(uid, ip=bad))["reason"] == "ip_missing"
    for key in ("ip_day_count", "ip_in_flight", "filtered_day_count"):
        for bad in (None, -1, "x"):
            assert (await pg.reserve(uid, **{key: bad}))["reason"] == "limits_invalid"
    assert await pg.con.fetchval("SELECT count(*) FROM trial_usage") == 0


@pytest.mark.asyncio
async def test_the_fourth_filtered_essay_is_refused_and_no_run_is_lost(pg):
    uid = await pg.learner()
    for _ in range(3):
        await pg.run(uid, "filtered", 0, 0, kind="writing", day_count=1)
    assert (await pg.reserve(uid, kind="writing", day_count=1))["reason"] == "filter_limit"
    assert (await pg.reserve(uid, kind="speaking"))["granted"]


@pytest.mark.asyncio
async def test_seven_client_cuts_close_the_day_and_seven_timeouts_do_not(pg):
    uid, other = await pg.learner(), await pg.learner()
    out = [await pg.run(uid, "client_disconnected", 0, 0) for _ in range(7)]
    assert [r["disconnects_today"] for r in out] == [1, 2, 3, 4, 5, 6, 7]
    assert [r["status"] for r in out] == ["released"] * 6 + ["consumed"]
    assert (await pg.reserve(uid))["reason"] == "disconnect_limit"
    for _ in range(7):
        assert (await pg.run(other, "timeout_settled", ip=IP2))["disconnects_today"] == 0
    assert (await pg.reserve(other, ip=IP2))["granted"]
    await pg.con.execute("UPDATE trial_usage SET vn_day = vn_day - 1")
    assert (await pg.reserve(uid))["granted"]  # open again the next day


@pytest.mark.asyncio
async def test_settle_twice_and_another_users_reservation_change_nothing(pg):
    a, b = await pg.learner(), await pg.learner()
    r = await pg.reserve(a)
    with pytest.raises(asyncpg.PostgresError, match="reservation_not_found"):
        await pg.h.settle(b, r["reservation_id"], "client_disconnected")
    await pg.h.settle(a, r["reservation_id"], "timeout_settled")
    spent = await pg.spent()
    with pytest.raises(asyncpg.PostgresError, match="reservation_not_found"):
        await pg.h.settle(a, r["reservation_id"], "released")
    with pytest.raises(asyncpg.PostgresError, match="trial_invalid_outcome"):
        await pg.h.settle(a, r["reservation_id"], "refunded")
    assert await pg.spent() == spent


@pytest.mark.asyncio
async def test_old_reserve_is_gone_and_only_old_ips_are_forgotten(pg):
    uid = await pg.learner()
    with pytest.raises(asyncpg.UndefinedFunctionError):
        await pg.h.reserve(uid)
    await pg.run(uid, "settled")
    await pg.run(uid, "settled")
    await pg.con.execute("UPDATE trial_usage SET created_at = now() - interval '91 days' "
                         "WHERE id = (SELECT id FROM trial_usage LIMIT 1)")
    assert await pg.con.fetchval("SELECT fn_trial_forget_ip()") == 1
    assert await pg.con.fetchval("SELECT count(*) FROM trial_usage WHERE ip_hash IS NOT NULL") == 1


@pytest.mark.asyncio
async def test_rollback_refuses_with_rows_and_then_restores_371(pg):
    uid = await pg.learner()
    await pg.run(uid, "settled")
    with pytest.raises(asyncpg.PostgresError, match="trial_usage still holds rows"):
        await pg.con.execute(pg.h.sql(ROLLBACK))
    await pg.con.execute("ROLLBACK")
    await pg.con.execute("DELETE FROM trial_usage; DELETE FROM trial_spend_ledger")
    await pg.con.execute(pg.h.sql(ROLLBACK))
    assert (await pg.h.reserve(uid))["granted"]
    bodies = await pg.con.fetchval("SELECT count(*) FROM information_schema.columns WHERE table_schema = $1 "
                                   "AND table_name = 'trial_usage' AND column_name = 'ip_hash'", pg.h.schema)
    assert bodies == 0


@pytest.mark.asyncio
async def test_the_window_also_holds_openai_and_the_total(pg):
    await _clock(pg, "01:00:00")
    uid = await pg.learner()
    assert (await pg.reserve(uid, day_cap_openai=0.06, in_flight_hours=0))["reason"] == "window_budget"
    assert (await pg.reserve(uid, day_cap_total=3.6, in_flight_hours=0))["reason"] == "window_budget"
    assert (await pg.reserve(uid, day_cap_openai=0.072, day_cap_total=3.672, in_flight_hours=0))["granted"]


@pytest.mark.asyncio
async def test_cuts_of_an_earlier_day_do_not_take_todays_run(pg):
    uid = await pg.learner()
    for _ in range(6):
        await pg.run(uid, "client_disconnected", 0, 0)
    await pg.con.execute("UPDATE trial_usage SET vn_day = vn_day - 1")
    out = await pg.run(uid, "client_disconnected", 0, 0)
    assert (out["status"], out["disconnects_today"]) == ("released", 1)


@pytest.mark.asyncio
async def test_a_run_settled_after_midnight_is_booked_on_its_own_day(pg):
    uid = await pg.learner()
    r = await pg.reserve(uid)
    await pg.con.execute("UPDATE trial_usage SET vn_day = vn_day - 1; UPDATE trial_spend_ledger SET vn_day = vn_day - 1")
    await pg.con.execute("INSERT INTO trial_spend_ledger SELECT vn_day + 1, provider, 5 FROM trial_spend_ledger")
    await pg.h.settle(uid, r["reservation_id"], "settled", 0.1, 0)
    rows = await pg.con.fetch("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic' ORDER BY vn_day")
    assert [x["spent_usd"] for x in rows] == [Decimal("0.1"), Decimal("5")]
