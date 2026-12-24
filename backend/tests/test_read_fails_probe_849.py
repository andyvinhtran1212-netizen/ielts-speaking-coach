"""Self-tests for Mục 849 Nhánh 3 (F-5) read-failure silent-swallow probe."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import probe_read_fails_849 as probe  # noqa: E402


def test_catches_silent_swallow_and_allows_flagged_error():
    swallow = probe.classify_fault_result(
        base1={"count": 5, "server_time": "t1"},
        base2={"count": 5, "server_time": "t2"},
        fault_status=200,
        fault_body={"count": 0, "server_time": "t3"},
        fault_hit=True,
    )
    assert swallow["verdict"] == "silent_swallow"
    assert swallow["diff_paths"] == ["$.count"]

    flagged = probe.classify_fault_result(
        base1={"count": 5, "server_time": "t1"},
        base2={"count": 5, "server_time": "t2"},
        fault_status=200,
        fault_body={"count": None, "count_failed": True, "server_time": "t3"},
        fault_hit=True,
    )
    assert flagged["verdict"] == "flagged_error"
    assert any("count_failed" in s for s in flagged["signals"])


def test_null_only_counts_as_signal_when_baseline_was_non_null():
    null_from_value = probe.classify_fault_result(
        base1={"count": 5},
        base2={"count": 5},
        fault_status=200,
        fault_body={"count": None},
        fault_hit=True,
    )
    assert null_from_value["verdict"] == "flagged_error"
    assert null_from_value["signals"] == ["null:$.count"]

    # When baseline was already null and a sibling field changed silently -> swallow!
    unchanged_null = probe.classify_fault_result(
        base1={"note": None, "count": 5},
        base2={"note": None, "count": 5},
        fault_status=200,
        fault_body={"note": None, "count": 0},
        fault_hit=True,
    )
    assert unchanged_null["verdict"] == "silent_swallow"


def test_unreached_target_is_unmeasured_not_pass():
    res = probe.classify_fault_result(
        base1={"count": 5},
        base2={"count": 5},
        fault_status=200,
        fault_body={"count": 5},
        fault_hit=False,
    )
    assert res["verdict"] == "unmeasured"
    assert res["reason"] == "fault_target_not_hit"


def test_empty_sample_table_is_unmeasured():
    res = probe.classify_fault_result(
        base1={"items": []},
        base2={"items": []},
        fault_status=200,
        fault_body={"items": []},
        fault_hit=True,
        target_empty_in_base=True,
    )
    assert res["verdict"] == "unmeasured"
    assert res["reason"] == "empty_sample_table"


def test_stale_flag_only_counts_when_flipped_to_true():
    flagged_stale = probe.classify_fault_result(
        base1={"stale": False, "rows": [1]},
        base2={"stale": False, "rows": [1]},
        fault_status=200,
        fault_body={"stale": True, "rows": []},
        fault_hit=True,
    )
    assert flagged_stale["verdict"] == "flagged_error"
    assert flagged_stale["signals"] == ["stale:$.stale=True"]

    flagged_hw = probe.classify_fault_result(
        base1={"students": [1]},
        base2={"students": [1]},
        fault_status=200,
        fault_body={"students": [], "homework_stale": True},
        fault_hit=True,
    )
    assert flagged_hw["verdict"] == "flagged_error"
    assert flagged_hw["signals"] == ["stale:$.homework_stale=True"]

    # Turning stale from True -> False is NOT an error signal.
    cleared_stale = probe.classify_fault_result(
        base1={"stale": True, "count": 5},
        base2={"stale": True, "count": 5},
        fault_status=200,
        fault_body={"stale": False, "count": 0},
        fault_hit=True,
    )
    assert cleared_stale["verdict"] == "silent_swallow"


def _verdict(base, fault):
    return probe.classify_fault_result(
        base1=base, base2=base, fault_status=200, fault_body=fault, fault_hit=True,
    )["verdict"]


def test_a_dropped_row_with_a_status_field_is_not_an_error_signal():
    base = {"items": [{"id": "a", "status": "published"}], "count": 1}
    assert _verdict(base, {"items": [], "count": 0}) == "silent_swallow"


def test_null_counts_only_in_place_of_a_number_and_error_flags_count():
    assert _verdict({"total": 1}, {"total": None}) == "flagged_error"
    assert _verdict({"draft": {"id": "d"}}, {"draft": None}) == "silent_swallow"
    assert _verdict({"n": 1, "n_error": False}, {"n": 0, "n_error": True}) == "flagged_error"


def test_null_beside_a_number_turned_zero_is_still_a_swallow():
    assert _verdict({"avg": 7.0, "total": 3}, {"avg": None, "total": 0}) == "silent_swallow"


def test_report_lists_every_unmeasured_route():
    report = {"measured_200_count": 0, "unmeasured_count": 90, "out_of_scope_count": 0, "findings": [],
              "unchanged": [], "unmeasured": [(f"/r{i}", "baseline HTTP 404") for i in range(90)]}
    assert "`/r89`" in probe.render_markdown(report, "x")
