"""Self-tests for Mục 849 Nhánh 3 (F-5) read-failure silent-swallow probe."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import pytest  # noqa: E402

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


@pytest.mark.parametrize("base,fault,verdict", [
    # A zeroed counter or a cleared flag is not an admission of failure.
    ({"calls": 5, "failed_calls": 1}, {"calls": 0, "failed_calls": 0}, "silent_swallow"),
    ({"n": 5, "lookup_failed": True}, {"n": 0, "lookup_failed": False}, "silent_swallow"),
    ({"n": 5}, {"n": 0, "lookup_failed": False}, "silent_swallow"),
    ({"n": 5, "error_code": "x"}, {"n": 0, "error_code": ""}, "silent_swallow"),
    ({"n": 5, "errors": ["x"]}, {"n": 0, "errors": []}, "silent_swallow"),
    ({"n": 5, "status": "completed"}, {"n": 0, "status": "not_started"}, "silent_swallow"),
    # The same names do count when the new value says something failed.
    ({"calls": 5, "failed_calls": 1}, {"calls": 0, "failed_calls": 2}, "flagged_error"),
    ({"n": 5}, {"n": 0, "failures": 1}, "flagged_error"),
    ({"n": 5, "lookup_failed": False}, {"n": 0, "lookup_failed": True}, "flagged_error"),
    ({"n": 5, "sources_failed": []}, {"n": 0, "sources_failed": ["users"]}, "flagged_error"),
    ({"n": 5, "status": "ok"}, {"n": 0, "status": "unavailable"}, "flagged_error"),
])
def test_an_error_named_field_counts_only_when_its_value_says_so(base, fault, verdict):
    assert _verdict(base, fault) == verdict


def test_the_probe_opens_the_real_vocabulary_and_flashcard_gates(monkeypatch):
    """The gates the routes call, on the rows the probe serves."""
    from contextlib import ExitStack

    from config import settings
    from services import feature_flags

    monkeypatch.setattr(settings, "FLASHCARD_ENABLED", False)
    monkeypatch.setattr(settings, "VOCAB_BANK_FEATURE_FLAG_ENABLED", False)
    row = probe._fake_row_for_target("users")
    monkeypatch.setattr(
        feature_flags, "_per_user_flag", lambda _uid, key: row["feature_flags"].get(key) is True,
    )

    with ExitStack() as stack:
        probe._enable_learner_gates(stack)
        assert feature_flags.is_flashcard_enabled("u", settings.FLASHCARD_ENABLED)
        assert feature_flags.is_vocab_bank_enabled("u", settings.VOCAB_BANK_FEATURE_FLAG_ENABLED)
    assert settings.FLASHCARD_ENABLED is False
    assert settings.VOCAB_BANK_FEATURE_FLAG_ENABLED is False


def test_a_real_run_reaches_the_vocabulary_bank_and_flashcard_reads(tmp_path):
    """Own process: the probe patches the app and its environment."""
    script = Path(probe.__file__)
    env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE_")}
    run = subprocess.run(
        [sys.executable, str(script), "--out-md", str(tmp_path / "t.md"),
         "--only", "/api/flashcards/", "/api/vocabulary/bank/"],
        capture_output=True, text=True, timeout=120, env=env,
    )
    assert run.returncode == 0, run.stderr[-2000:]
    measured = set(json.loads(run.stdout[run.stdout.index("{\n"):])["measured_routes"])
    assert {"/api/flashcards/due", "/api/flashcards/stats", "/api/vocabulary/bank/"} <= measured


def test_null_beside_a_number_turned_zero_is_still_a_swallow():
    assert _verdict({"avg": 7.0, "total": 3}, {"avg": None, "total": 0}) == "silent_swallow"


def test_report_lists_every_unmeasured_route():
    report = {"measured_200_count": 0, "unmeasured_count": 90, "out_of_scope_count": 0, "findings": [],
              "unchanged": [], "unmeasured": [(f"/r{i}", "baseline HTTP 404") for i in range(90)]}
    assert "`/r89`" in probe.render_markdown(report, "x")
