"""FREETRIAL-0047 T001 (SA N21, N27): the evidence view, its reviewed snapshot and the
activation-exempt routes stay in step."""
from __future__ import annotations

import re
from pathlib import Path

from services.activation_gate import ACTIVATION_EXEMPT_ROUTES
from services.trial_evidence import (
    EVIDENCE_ALLOWLIST_TABLES, EVIDENCE_EXCLUDED_TABLES, EVIDENCE_FILTERED_TABLES, EXEMPT_ROUTE_WRITES, REVIEWED_EXEMPT_ROUTES)

MIGRATION = (Path(__file__).resolve().parents[1] / "migrations" / "371_free_trial.sql").read_text(encoding="utf-8")


def _view_tables() -> set[str]:
    view = MIGRATION.split("CREATE VIEW trial_private.v_user_activation_evidence", 1)[1].split("REVOKE ALL ON trial_private", 1)[0]
    view = re.sub(r"--[^\n]*", "", view)
    tables = set(re.findall(r"\b(?:FROM|JOIN)\s+public\.([a-z_]+)", view))
    tables.discard("users")  # read by condition; listed in the allowlist below
    return tables


def test_the_view_reads_exactly_the_reviewed_allowlist():
    assert _view_tables() | {"users"} == set(EVIDENCE_ALLOWLIST_TABLES)


def test_every_activation_exempt_route_was_reviewed():
    assert set(ACTIVATION_EXEMPT_ROUTES) == set(REVIEWED_EXEMPT_ROUTES), (
        "an exempt route changed: review which tables it writes (they must not be evidence), "
        "then update services/trial_evidence.py and, if needed, migration 371's view")


def test_no_table_an_exempt_route_writes_is_evidence():
    assert not EVIDENCE_ALLOWLIST_TABLES & EVIDENCE_EXCLUDED_TABLES
    for route, tables in EXEMPT_ROUTE_WRITES.items():
        assert route in ACTIVATION_EXEMPT_ROUTES, route
        assert tables <= EVIDENCE_EXCLUDED_TABLES | set(EVIDENCE_FILTERED_TABLES), (route, tables - EVIDENCE_EXCLUDED_TABLES)
        assert not (tables & EVIDENCE_ALLOWLIST_TABLES) - set(EVIDENCE_FILTERED_TABLES), route


def test_ai_logs_and_trial_tables_are_never_evidence():
    for table in ("ai_usage_logs", "ai_budget_reservations", "grading_attempts", "analytics_events", "error_logs",
                  "user_feedback", "activation_attempts"):
        assert table not in EVIDENCE_ALLOWLIST_TABLES and table not in _view_tables()
    assert not any(t.startswith("trial_") for t in EVIDENCE_ALLOWLIST_TABLES)


def test_filtered_evidence_tables_exclude_exactly_the_reviewed_rejections():
    sql = (Path(__file__).resolve().parents[1] / "migrations" / "371_free_trial.sql").read_text()
    for table, actions in EVIDENCE_FILTERED_TABLES.items():
        assert table in EVIDENCE_ALLOWLIST_TABLES
        for action in actions:
            assert f"'{action}'" in sql
    # a route that writes a filtered table must be listed, so a new one is reviewed
    assert any("access_code_audit" in tables for tables in EXEMPT_ROUTE_WRITES.values())
