"""Tests for Mục 1210 (D-1576) — STAFF-WRITE-FAILS-2 harness & 84-route table."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from scripts import measure_write_fails_1054 as m1054  # noqa: E402
from scripts import staff_cases_people as scp  # noqa: E402


def test_1210_scope_has_exact_84_routes_from_phan_bien_rules():
    nums = [c.row_num for c in scp.STAFF_PEOPLE_CASES_84]
    expected = list(range(46, 78)) + list(range(193, 245))
    assert nums == expected
    assert len(nums) == 84

    by_num = {c.row_num: c for c in scp.STAFF_PEOPLE_CASES_84}
    for n in (48, 61, 77, 202, 227, 235):
        assert by_num[n].disposition == "not_needed"
    for n in (50, 52, 53, 60, 62, 67, 68, 69, 70, 75, 216, 222, 225, 234):
        assert by_num[n].disposition == "measure_no_fix_other_item"
    for n in (54, 55, 56, 57, 195, 226):
        assert by_num[n].disposition == "measure_no_auto_fix_auth"
    assert by_num[242].disposition == "ai_mock"


def test_1210_self_tests_catch_swallowed_write_dropped_write_and_unmodeled_rpc():
    results = scp.run_self_tests()
    assert len(results) == 3
    for name, ok, info in results:
        assert ok, f"self-test {name} failed: {info}"


def test_1210_classify_fault_outcome_never_marks_unmodeled_rpc_or_empty_clean_ok():
    assert scp.classify_fault_outcome(
        clean_changed=("students",),
        unmodeled_rpcs=("fn_archive_student",),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=500,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=True,
    ) == scp.LABEL_NEEDS_PG

    assert scp.classify_fault_outcome(
        clean_changed=(),
        unmodeled_rpcs=(),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=200,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=True,
    ) == scp.LABEL_UNMEASURED

    assert scp.classify_fault_outcome(
        clean_changed=("access_codes",),
        unmodeled_rpcs=(),
        fault_mode=m1054.FAULT_DB_ERROR_57014,
        fault_status=200,
        fault_changed=(),
        retry_status=200,
        retry_changed_matches_clean=False,
    ) == scp.LABEL_FALSE_OK
