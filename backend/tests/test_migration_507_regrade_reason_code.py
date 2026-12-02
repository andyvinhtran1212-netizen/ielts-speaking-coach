"""Migration 507: essay_regrade_requests reason_code + note (RESULTSHEET-0065 T21).

Static half always runs. PostgreSQL half (TEST_PG_URL, local disposable cluster)
applies 507 twice to a minimal table that already carries the 085 length CHECK
and proves: old rows survive, old-shape and code-shape inserts pass, the shape
CHECK rejects bad combos, the 085 CHECK is gone, and the rollback refuses once a
reason_code row exists but restores 085 on old-only data. Synthetic ids only.
"""
from __future__ import annotations

import os
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "507_essay_regrade_reason_code.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
OLD = "x" * 60


def test_static_shape_and_ledgers():
    assert SQL.lstrip().startswith("-- ") and "\nBEGIN;\n" in SQL and SQL.rstrip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in SQL
    assert "NOT VALID" in SQL and "VALIDATE CONSTRAINT essay_regrade_reason_shape" in SQL
    assert SQL.index("VALIDATE CONSTRAINT") < SQL.index("DROP CONSTRAINT IF EXISTS essay_regrade_reason_length")
    assert "RAISE EXCEPTION" in ROLLBACK and "reason_code IS NOT NULL" in ROLLBACK
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"507\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert any(l.startswith(f"{NAME}\tpending_feature\t") for l in policy.splitlines())


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 507 verification")
        pytest.skip("Local PostgreSQL unavailable")


def _localise(text: str, schema: str) -> str:
    return text.replace("public.", f"{schema}.")


@pytest.fixture
def schema():
    _require_pg()
    name = "m507_" + uuid4().hex
    psql(f"CREATE SCHEMA {name}")
    psql(f"""CREATE TABLE {name}.essay_regrade_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), essay_id uuid NOT NULL,
        reason text NOT NULL, status text NOT NULL DEFAULT 'pending');
        ALTER TABLE {name}.essay_regrade_requests ADD CONSTRAINT essay_regrade_reason_length
            CHECK (char_length(reason) BETWEEN 50 AND 500);
        INSERT INTO {name}.essay_regrade_requests (essay_id, reason) VALUES (gen_random_uuid(), '{OLD}')""")
    migrated = _localise(SQL, name)
    psql(migrated)
    psql(migrated)  # idempotent re-apply
    yield name
    psql(f"DROP SCHEMA {name} CASCADE")


def _ins(schema, reason, code="NULL", note="NULL"):
    return (f"INSERT INTO {schema}.essay_regrade_requests (essay_id, reason, reason_code, note) "
            f"VALUES (gen_random_uuid(), '{reason}', {code}, {note})")


def test_old_row_survives_and_both_shapes_insert(schema):
    assert psql(f"SELECT count(*) FROM {schema}.essay_regrade_requests WHERE reason_code IS NULL AND note IS NULL") == "1"
    psql(_ins(schema, OLD))
    psql(_ins(schema, "Điểm thấp hơn mình nghĩ", "'score_lower'"))
    psql(_ins(schema, "Khác: ghi chú", "'other'", "'ghi chú'"))


def test_shape_check_rejects_bad_rows(schema):
    bad = {
        "short old-shape reason": _ins(schema, "ngắn"),
        "note without code": _ins(schema, OLD, "NULL", "'n'"),
        "unknown code": _ins(schema, "Khác", "'nope'"),
        "other without note": _ins(schema, "Khác", "'other'"),
        "note over 300": _ins(schema, "Khác", "'other'", f"'{'x' * 301}'"),
        "empty note": _ins(schema, "Khác", "'score_lower'", "''"),
    }
    for label, stmt in bad.items():
        with pytest.raises(RuntimeError):
            psql(stmt)
        assert label


def test_085_length_check_is_gone(schema):
    assert psql(f"""SELECT count(*) FROM pg_constraint WHERE conname='essay_regrade_reason_length'
                    AND conrelid='{schema}.essay_regrade_requests'::regclass""") == "0"


def test_rollback_refuses_with_code_rows_and_restores_085_without(schema):
    rb = _localise(ROLLBACK, schema)
    psql(_ins(schema, "Nộp nhầm bài", "'wrong_submission'"))
    with pytest.raises(RuntimeError) as err:
        psql(rb)
    assert "rollback 507 refused" in str(err.value)
    psql(f"DELETE FROM {schema}.essay_regrade_requests WHERE reason_code IS NOT NULL")
    psql(rb)
    assert psql(f"""SELECT count(*) FROM information_schema.columns WHERE table_schema='{schema}'
                    AND table_name='essay_regrade_requests' AND column_name IN ('reason_code','note')""") == "0"
    with pytest.raises(RuntimeError):
        psql(f"INSERT INTO {schema}.essay_regrade_requests (essay_id, reason) VALUES (gen_random_uuid(), 'ngắn')")
