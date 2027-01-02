"""Tests for Mục 1194 (D-1555 / D-1571) — READ-FAIL-WRONG-WRITE-MAP-1."""
from __future__ import annotations

import sys
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
SCRIPTS_DIR = TESTS_DIR.parent / "scripts"
for _p in (str(TESTS_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import measure_read_fail_wrong_write_1194 as m1194  # noqa: E402
import run_1054_batch_a as r1054  # noqa: E402


def test_seven_seeded_self_tests_all_caught():
    results = m1194.run_self_tests()
    assert len(results) == 7
    by_name = {name: (label, ok) for name, label, ok in results}
    assert by_name["seed5_unmodeled_rpc_only"] == (m1194.LABEL_NEEDS_PG, True)
    assert by_name["seed6_missing_submitted_at"] == (m1194.LABEL_WRONG_WRITE_OK, True)
    assert by_name["seed7_nested_json_time_dropped"] == (m1194.LABEL_WRONG_WRITE_OK, True)
    assert all(ok for _name, _label, ok in results), results


def test_created_and_updated_at_presence_changes_diff():
    # Mục 1216 Commit 1 Điều kiện 2: created_at / updated_at MUST NOT be dropped.
    assert "created_at" not in m1194.IGNORED_DIFF_KEYS
    assert "updated_at" not in m1194.IGNORED_DIFF_KEYS
    a = {"rows": [{"created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"}]}
    b = {"rows": [{"created_at": "2026-01-02T00:00:00Z", "updated_at": None}]}
    diff = m1194.diff_snapshots(a, b)
    assert "rows" in diff
    assert "updated_at" in diff["rows"]


def test_read_fail_3x_fails_three_consecutive_times_then_recovers():
    db = r1054.DeterministicFakeDB({"items": [{"id": "i1", "label": "ok"}]})
    client = r1054.FakeSupabaseClient(db)
    inj = m1194.ReadFaultInjector(m1194.FAULT_READ_3X, target_seq=1)
    errors = 0
    with m1194.install_read_injector(inj):
        for _ in range(3):
            try:
                client.table("items").select("*").execute()
            except Exception as exc:
                assert "57014" in str(exc)
                errors += 1
        rows = client.table("items").select("*").execute().data
    assert errors == 3
    assert inj.fired_count == 3
    assert rows == [{"id": "i1", "label": "ok"}]


def test_real_anchors_1191_and_1192_detected_on_41e5cf401():
    anchors = m1194.run_real_anchors()
    assert anchors
    labels_1191 = [r.label for r in anchors if "1191" in r.route]
    labels_1192 = [r.label for r in anchors if "1192" in r.route]
    # 1191 (wrong write / 500 after write) is still caught. 1192 used to downgrade the
    # tier silently; since its fix the failed read is refused and nothing is written.
    assert any(lbl in (m1194.LABEL_WRONG_WRITE_OK, m1194.LABEL_ERR_AFTER_WRITE) for lbl in labels_1191), anchors
    assert labels_1192 == [m1194.LABEL_CLEAN_REJECT], anchors


def test_classifier_covers_auxiliary_clean_reject_stuck_and_needs_pg():
    seed = {"main": [], "error_logs": []}
    clean = {"main": [{"id": "1", "v": "ok"}], "error_logs": [{"id": "e1", "msg": "x"}]}

    assert m1194.classify_read_fault(
        clean_status=200, fault_status=200, replay_status=None,
        seed_snap=seed, clean_snap=clean,
        fault_snap={"main": [{"id": "1", "v": "ok"}], "error_logs": []},
        replay_snap=None,
    )[0] == m1194.LABEL_AUX

    lbl_cr, _d, rdiff = m1194.classify_read_fault(
        clean_status=200, fault_status=503, replay_status=200,
        seed_snap=seed, clean_snap=clean,
        fault_snap=seed,
        replay_snap=clean,
    )
    assert lbl_cr == m1194.LABEL_CLEAN_REJECT
    assert rdiff == "giống lượt sạch"

    assert m1194.classify_read_fault(
        clean_status=200, fault_status=503, replay_status=500,
        seed_snap=seed, clean_snap=clean,
        fault_snap=seed,
        replay_snap=seed,
    )[0] == m1194.LABEL_STUCK

    lbl_pg, diff_pg, _ = m1194.classify_read_fault(
        clean_status=200, fault_status=200, replay_status=None,
        seed_snap=seed, clean_snap=clean,
        fault_snap=clean,
        replay_snap=None,
        unmodeled_rpcs=("fn_unknown_sql",),
    )
    assert lbl_pg == m1194.LABEL_NEEDS_PG
    assert "fn_unknown_sql" in diff_pg


def test_recursive_timestamp_rule_and_self_heal_label():
    """1216 Commit 1: at/*_at equal only when BOTH sides have non-empty values."""
    seed = {"writing_assignments": [{"id": "a1", "renderer_affinity_expires_at": "2026-01-01T00:00:00Z", "meta": {"graded_at": None}}]}
    clean = {"writing_assignments": [{"id": "a1", "renderer_affinity_expires_at": "2026-01-01T00:05:00Z", "meta": {"graded_at": "2026-01-01T00:05:01Z"}}]}
    replay_both_present = {"writing_assignments": [{"id": "a1", "renderer_affinity_expires_at": "2026-01-01T00:05:07Z", "meta": {"graded_at": "2026-01-01T00:09:09Z"}}]}
    replay_missing_nested = {"writing_assignments": [{"id": "a1", "renderer_affinity_expires_at": "2026-01-01T00:05:07Z", "meta": {"graded_at": None}}]}
    replay_missing_at = {"writing_assignments": [{"id": "a1", "renderer_affinity_expires_at": None, "meta": {"graded_at": "2026-01-01T00:09:09Z"}}]}

    lbl_ok, _, rdiff_ok = m1194.classify_read_fault(
        clean_status=200, fault_status=503, replay_status=200,
        seed_snap=seed, clean_snap=clean, fault_snap=seed, replay_snap=replay_both_present,
    )
    assert lbl_ok == m1194.LABEL_CLEAN_REJECT
    assert rdiff_ok == "giống lượt sạch"

    lbl_nested, _, rdiff_nested = m1194.classify_read_fault(
        clean_status=200, fault_status=503, replay_status=200,
        seed_snap=seed, clean_snap=clean, fault_snap=seed, replay_snap=replay_missing_nested,
    )
    assert lbl_nested == m1194.LABEL_STUCK
    assert "meta" in rdiff_nested

    lbl_at, _, rdiff_at = m1194.classify_read_fault(
        clean_status=200, fault_status=503, replay_status=200,
        seed_snap=seed, clean_snap=clean, fault_snap=seed, replay_snap=replay_missing_at,
    )
    assert lbl_at == m1194.LABEL_STUCK
    assert "renderer_affinity_expires_at" in rdiff_at

    # Self-heal step ("lượt sau"): fault writes differently, followup restores exact clean state.
    lbl_healed, _, rdiff_healed = m1194.classify_read_fault(
        clean_status=200, fault_status=200, replay_status=None,
        seed_snap=seed, clean_snap=clean, fault_snap=replay_missing_nested, replay_snap=None,
        followup_status=200, followup_snap=replay_both_present,
    )
    assert lbl_healed == m1194.LABEL_SELF_HEALED
    assert "lượt sau" in rdiff_healed


def test_find_caller_pages_finds_real_and_marks_unused():
    hit = m1194.find_caller_pages("/api/flashcards/{vocab_id}/review")
    assert ":" in hit and hit != m1194.LABEL_NO_CALLER, hit
    miss = m1194.find_caller_pages("/api/nonexistent-route-1194/never-called")
    assert miss == m1194.LABEL_NO_CALLER, miss


def test_self_tests_and_anchors_deterministic_across_two_runs():
    s1 = [(n, lbl) for n, lbl, _ in m1194.run_self_tests()]
    s2 = [(n, lbl) for n, lbl, _ in m1194.run_self_tests()]
    assert s1 == s2
    a1 = [(r.route, r.read_seq, r.table, r.label) for r in m1194.run_real_anchors()]
    a2 = [(r.route, r.read_seq, r.table, r.label) for r in m1194.run_real_anchors()]
    assert a1 == a2
