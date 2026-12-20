"""Behavioral fixture tests for backend/scripts/check_schema_refs.py (D-291 / SCHEMA-REFS-CI-CHECK-1).

All tests run the pure ``check_schema_refs`` / ``main`` entry points against
isolated fixture trees (``tests/fixtures/schema_refs`` and ``tmp_path``) in
accordance with TESTPOLICY-0057 (never scanning production repo ``.py`` files
from inside pytest; live HEAD scanning runs as the CI workflow step in
``backend-collect``).
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from scripts import check_schema_refs as csr

FIXTURE_714AAD214 = Path(__file__).resolve().parent / "fixtures" / "schema_refs" / "714aad214_cambridge"


def test_714aad214_students_is_active_fixture_reports_exact_one_violation(capsys):
    migrations_dir = FIXTURE_714AAD214 / "migrations"
    code_dir = FIXTURE_714AAD214 / "code"

    result = csr.check_schema_refs(migrations_dir, code_dir, rel_root=code_dir)
    assert len(result.violations) == 1
    violation = result.violations[0]
    assert violation.file == "cambridge_access_gate.py"
    assert violation.target == "students.is_active"
    assert re.match(r"^cambridge_access_gate\.py:\d+ students\.is_active — ", violation.format())

    exit_code = csr.main([
        "--migrations", str(migrations_dir),
        "--baseline", str(FIXTURE_714AAD214 / "no_baseline.json"),
        "--allowlist", str(FIXTURE_714AAD214 / "no_allowlist.tsv"),
        "--code", str(code_dir),
    ])
    captured = capsys.readouterr()
    assert exit_code == 1
    assert "students.is_active" in captured.err


def test_drop_column_in_later_migration_fails_and_re_add_restores(tmp_path: Path):
    migs = tmp_path / "migrations"
    code = tmp_path / "code"
    migs.mkdir()
    code.mkdir()

    (migs / "001_create_orders.sql").write_text(
        """
        CREATE TABLE public.orders (
            id UUID PRIMARY KEY,
            legacy_memo TEXT,
            status TEXT NOT NULL
        );
        """,
        encoding="utf-8",
    )
    (migs / "002_drop_legacy_memo.sql").write_text(
        "ALTER TABLE public.orders DROP COLUMN IF EXISTS legacy_memo;\n",
        encoding="utf-8",
    )
    (code / "reader.py").write_text(
        """
def load(db):
    q = db.table("orders").select("id, status")
    q = q.eq("legacy_memo", "ABC")
    db.table("orders").update({"legacy_memo": "XYZ", "status": "done"}).eq("id", "1").execute()
    return q.execute()
""",
        encoding="utf-8",
    )

    result = csr.check_schema_refs(migs, code, rel_root=code)
    assert [v.target for v in result.violations] == ["orders.legacy_memo", "orders.legacy_memo"]

    # Numeric replay order: a later migration re-adding the column makes it valid again.
    (migs / "003_readd_legacy_memo.sql").write_text(
        "ALTER TABLE orders ADD COLUMN legacy_memo TEXT;\n",
        encoding="utf-8",
    )
    result_after_readd = csr.check_schema_refs(migs, code, rel_root=code)
    assert result_after_readd.violations == []


def test_rename_column_and_rename_table_reject_old_names_and_accept_new_names(tmp_path: Path):
    migs = tmp_path / "migrations"
    code = tmp_path / "code"
    migs.mkdir()
    code.mkdir()

    (migs / "001_init.sql").write_text(
        """
        CREATE TABLE invoices (
            id UUID PRIMARY KEY,
            total_cents INTEGER NOT NULL
        );
        """,
        encoding="utf-8",
    )
    (migs / "002_rename_col.sql").write_text(
        "ALTER TABLE public.invoices RENAME COLUMN total_cents TO tuition_vnd;\n",
        encoding="utf-8",
    )
    (migs / "003_rename_table.sql").write_text(
        "ALTER TABLE public.invoices RENAME TO enrollment_invoices;\n",
        encoding="utf-8",
    )

    (code / "billing.py").write_text(
        """
def ok_new_names(db):
    db.table("enrollment_invoices").select("id, tuition_vnd").gte("tuition_vnd", 0).execute()
    db.table("enrollment_invoices").insert({"id": "1", "tuition_vnd": 1000}).execute()

def bad_old_column(db):
    db.table("enrollment_invoices").select("id, total_cents").execute()

def bad_old_table(db):
    db.table("invoices").select("id").execute()
""",
        encoding="utf-8",
    )

    result = csr.check_schema_refs(migs, code, rel_root=code)
    assert sorted(v.target for v in result.violations) == [
        "enrollment_invoices.total_cents",
        "invoices",
    ]


def test_drop_table_rejects_subsequent_table_queries(tmp_path: Path):
    migs = tmp_path / "migrations"
    code = tmp_path / "code"
    migs.mkdir()
    code.mkdir()

    (migs / "001_probe.sql").write_text(
        "CREATE TABLE public._temp_probe (id UUID PRIMARY KEY, label TEXT);\n",
        encoding="utf-8",
    )
    (migs / "002_drop_probe.sql").write_text(
        "DROP TABLE IF EXISTS public._temp_probe CASCADE;\n",
        encoding="utf-8",
    )
    (code / "probe.py").write_text(
        """
def read_probe(db):
    return db.table("_temp_probe").select("id").execute()
""",
        encoding="utf-8",
    )

    result = csr.check_schema_refs(migs, code, rel_root=code)
    assert len(result.violations) == 1
    assert result.violations[0].target == "_temp_probe"
    assert re.match(r"^probe\.py:\d+ _temp_probe — ", result.violations[0].format())


def test_embedded_relations_views_unchecked_baseline_and_allowlist_pass_with_zero_errors(tmp_path: Path):
    migs = tmp_path / "migrations"
    code = tmp_path / "code"
    migs.mkdir()
    code.mkdir()

    (migs / "001_schema.sql").write_text(
        """
        CREATE TABLE public.cohorts (
            id UUID PRIMARY KEY,
            name TEXT NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE public.students (
            id UUID PRIMARY KEY,
            user_id UUID NOT NULL,
            cohort_id UUID REFERENCES public.cohorts(id),
            metadata JSONB
        );
        CREATE OR REPLACE VIEW public.student_catalog_view AS
        SELECT id, user_id FROM public.students;
        CREATE OR REPLACE FUNCTION public.fn_existing_rpc(p_id UUID)
        RETURNS BOOLEAN LANGUAGE sql AS $$ SELECT TRUE; $$;
        """,
        encoding="utf-8",
    )

    baseline = tmp_path / "baseline.json"
    baseline.write_text(
        json.dumps({"tables": {"users": {"unchecked": True, "columns": [], "source": "pre-001"}}}),
        encoding="utf-8",
    )

    allowlist = tmp_path / "allow.tsv"
    allowlist.write_text(
        "# Allowed probes\nfn_content_namespace_ready\tIntentional fail-closed capability probe\n",
        encoding="utf-8",
    )

    (code / "queries.py").write_text(
        """
def fetch_with_embedded_relations_and_views(db):
    rows = (
        db.table("students")
        .select("id, metadata->>source, cohorts(id, name, is_active), cohort_alias:cohorts!fk(name)")
        .eq("cohorts.is_active", True)
        .order("name", foreign_table="cohorts")
        .execute()
    )
    view_rows = db.table("student_catalog_view").select("derived_view_col").execute()
    base_rows = db.table("users").select("any_pre_001_col").execute()
    db.rpc("fn_existing_rpc", {"p_id": "1"}).execute()
    db.rpc("fn_content_namespace_ready", {}).execute()
    return rows, view_rows, base_rows
""",
        encoding="utf-8",
    )

    result = csr.check_schema_refs(
        migs,
        code,
        baseline_path=baseline,
        allowlist_path=allowlist,
        rel_root=code,
    )
    assert result.violations == []
    assert "student_catalog_view" in result.unchecked_touches
    assert "users" in result.unchecked_touches

    # Allow-list entries without a reason are rejected loudly.
    bad_allow = tmp_path / "bad_allow.tsv"
    bad_allow.write_text("fn_without_reason\n", encoding="utf-8")
    with pytest.raises(ValueError, match="requires '<target>\\\\t<reason>'"):
        csr.load_allowlist(bad_allow)
