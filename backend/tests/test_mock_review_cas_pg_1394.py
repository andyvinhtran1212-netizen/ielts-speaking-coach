"""Mục 1394 (D-1855): real Postgres 2-connection updated_at CAS test.

Creates a throwaway schema mirroring migration 147's mock_exam_reviews
``updated_at`` column + trigger, opens two independent asyncpg connections,
and asserts:
  - Passing the exact raw ``updated_at`` read by conn1 matches and updates once.
  - A concurrent writer (conn2) committing first advances ``updated_at`` via
    the trigger so conn1's stale UPDATE affects 0 rows (no lost update).
  - Re-reading and retrying with conn2's new ``updated_at`` preserves both keys.

Set TEST_PG_URL to run against a disposable Postgres cluster; REQUIRE_PG=1
fails closed instead of skipping.
"""
from __future__ import annotations

import asyncio
import json
import os
from uuid import uuid4

import pytest


def _pg_url() -> str:
    url = os.environ.get("TEST_PG_URL", "").strip()
    if not url:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("REQUIRE_PG=1 requires TEST_PG_URL for 1394 2-connection CAS test")
        pytest.skip("TEST_PG_URL not set")
    return url


def test_two_connection_updated_at_cas_prevents_lost_update():
    asyncpg = pytest.importorskip("asyncpg")
    url = _pg_url()
    schema = f"cas_1394_{uuid4().hex[:12]}"
    review_id = str(uuid4())
    sitting_id = str(uuid4())

    async def _run() -> None:
        conn1 = await asyncpg.connect(url)
        conn2 = await asyncpg.connect(url)
        try:
            await conn1.execute(f"CREATE SCHEMA {schema}")
            await conn1.execute(f"""
                CREATE TABLE {schema}.mock_exam_reviews (
                    id uuid PRIMARY KEY,
                    sitting_id uuid NOT NULL,
                    ai_draft jsonb NOT NULL DEFAULT '{{}}'::jsonb,
                    per_skill_notes jsonb NOT NULL DEFAULT '{{}}'::jsonb,
                    updated_at timestamptz NOT NULL DEFAULT NOW()
                );
                CREATE FUNCTION {schema}.touch_updated_at()
                RETURNS TRIGGER LANGUAGE plpgsql AS $$
                BEGIN
                    NEW.updated_at = clock_timestamp();
                    RETURN NEW;
                END;
                $$;
                CREATE TRIGGER trg_touch_updated_at
                    BEFORE UPDATE ON {schema}.mock_exam_reviews
                    FOR EACH ROW EXECUTE FUNCTION {schema}.touch_updated_at();
            """)
            await conn1.execute(
                f"INSERT INTO {schema}.mock_exam_reviews (id, sitting_id, ai_draft, per_skill_notes) "
                "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4::jsonb)",
                review_id, sitting_id, json.dumps({"listening": {"band": 6.0}}), json.dumps({}),
            )

            # Both connections read the exact same snapshot & updated_at.
            r1 = await conn1.fetchrow(
                f"SELECT ai_draft, per_skill_notes, updated_at FROM {schema}.mock_exam_reviews WHERE id = $1::uuid",
                review_id,
            )
            r2 = await conn2.fetchrow(
                f"SELECT ai_draft, per_skill_notes, updated_at FROM {schema}.mock_exam_reviews WHERE id = $1::uuid",
                review_id,
            )
            assert r1["updated_at"] == r2["updated_at"]

            # Connection 2 (draft sync) writes ai_draft.writing first and commits.
            draft2 = json.loads(r2["ai_draft"])
            draft2["writing"] = {"band": 6.5}
            won2 = await conn2.fetchrow(
                f"UPDATE {schema}.mock_exam_reviews SET ai_draft = $1::jsonb "
                "WHERE id = $2::uuid AND updated_at = $3 RETURNING updated_at",
                json.dumps(draft2), review_id, r2["updated_at"],
            )
            assert won2 is not None
            assert won2["updated_at"] != r1["updated_at"]

            # Connection 1 (Speaking save) with stale updated_at MUST update 0 rows.
            draft1 = json.loads(r1["ai_draft"])
            draft1["speaking"] = {"band": 7.0}
            notes1 = json.loads(r1["per_skill_notes"])
            notes1["speaking"] = {"intro": "Clear"}
            stale1 = await conn1.fetchrow(
                f"UPDATE {schema}.mock_exam_reviews SET ai_draft = $1::jsonb, per_skill_notes = $2::jsonb "
                "WHERE id = $3::uuid AND updated_at = $4 RETURNING updated_at",
                json.dumps(draft1), json.dumps(notes1), review_id, r1["updated_at"],
            )
            assert stale1 is None

            # Re-read and merge preserves BOTH writing and speaking.
            fresh = await conn1.fetchrow(
                f"SELECT ai_draft, per_skill_notes, updated_at FROM {schema}.mock_exam_reviews WHERE id = $1::uuid",
                review_id,
            )
            merged_draft = json.loads(fresh["ai_draft"])
            merged_draft["speaking"] = {"band": 7.0}
            merged_notes = json.loads(fresh["per_skill_notes"])
            merged_notes["speaking"] = {"intro": "Clear"}
            won1 = await conn1.fetchrow(
                f"UPDATE {schema}.mock_exam_reviews SET ai_draft = $1::jsonb, per_skill_notes = $2::jsonb "
                "WHERE id = $3::uuid AND updated_at = $4 RETURNING ai_draft, per_skill_notes",
                json.dumps(merged_draft), json.dumps(merged_notes), review_id, fresh["updated_at"],
            )
            assert won1 is not None
            final_draft = json.loads(won1["ai_draft"])
            assert final_draft["listening"] == {"band": 6.0}
            assert final_draft["writing"] == {"band": 6.5}
            assert final_draft["speaking"] == {"band": 7.0}
            assert json.loads(won1["per_skill_notes"])["speaking"] == {"intro": "Clear"}
        finally:
            await conn1.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
            await conn1.close()
            await conn2.close()

    asyncio.run(_run())
