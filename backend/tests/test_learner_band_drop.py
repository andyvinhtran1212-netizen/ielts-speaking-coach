"""D-235 / LEARNER-BAND-DROP-1 step 1: Speaking & Writing band drop attention rule."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_attention as attention_mod
from routers import admin_learner_profile as profile_mod
from routers import admin_learners as mod
from services import admin_learner_directory as directory
from services import admin_learner_profile as profile
from services import learner_attention, learner_care_notes, ops_thresholds, staff_attention, staff_scope, test_data_visibility
from tests.test_admin_learners import (
    C_A,
    C_B,
    DEFAULTS,
    NOW,
    S_LAN,
    U_ADMIN,
    U_LAN,
    U_MINH,
    U_TEACH,
    _DB,
    _ago,
    _by_ref,
    _list,
)


def _seed_speaking_bands(db: _DB, user_id: str, bands_oldest_to_newest: list[float], *, start_days_ago: int = 30, extra: dict | None = None):
    db.rows["sessions"] = [r for r in db.rows["sessions"] if r.get("user_id") != user_id]
    n = len(bands_oldest_to_newest)
    for idx, band in enumerate(bands_oldest_to_newest):
        row = {
            "id": f"spk-{user_id}-{idx}",
            "user_id": user_id,
            "status": "completed",
            "overall_band": band,
            "started_at": _ago(days=start_days_ago - idx),
        }
        if extra:
            row.update(extra)
        db.rows["sessions"].append(row)


def _seed_writing_bands(db: _DB, student_id: str, bands_oldest_to_newest: list[float], *, start_days_ago: int = 30, extra: dict | None = None):
    db.rows["writing_essays"] = [r for r in db.rows["writing_essays"] if r.get("student_id") != student_id]
    for idx, band in enumerate(bands_oldest_to_newest):
        row = {
            "id": f"wrt-{student_id}-{idx}",
            "student_id": student_id,
            "status": "delivered",
            "is_flagged": False,
            "deleted_at": None,
            "delivered_at": _ago(days=start_days_ago - idx),
            "writing_feedback": {"overall_band_score": band},
        }
        if extra:
            row.update(extra)
        db.rows["writing_essays"].append(row)


@pytest.fixture
def db(monkeypatch):
    fake = _DB()
    for module in (directory, learner_attention, staff_scope, learner_care_notes, staff_attention, profile):
        monkeypatch.setattr(module, "supabase_admin", fake)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
    monkeypatch.setattr(attention_mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
    monkeypatch.setattr(profile_mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
    return fake


def test_speaking_6_sessions_drop_triggers_with_vietnamese_numbers(db):
    _seed_speaking_bands(db, U_LAN, [6.5, 6.5, 6.5, 5.5, 5.5, 6.0])
    res = learner_attention.compute(
        [{"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True}],
        dict(DEFAULTS),
        now=NOW,
        history={},
    )
    assert res.reasons[f"u-{U_LAN}"] == [{"code": "band_drop", "text": "Speaking 6,5 → 5,7"}]


def test_5_sessions_or_small_0_3_drop_do_not_trigger(db):
    _seed_speaking_bands(db, U_LAN, [6.5, 6.5, 6.5, 5.5, 5.5])  # only 5
    _seed_speaking_bands(db, U_MINH, [6.5, 6.5, 6.5, 6.2, 6.2, 6.2])  # 0.3 drop < 0.5 default
    res = learner_attention.compute(
        [
            {"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True},
            {"key": f"u-{U_MINH}", "user_id": U_MINH, "has_account": True},
        ],
        dict(DEFAULTS),
        now=NOW,
        history={},
    )
    assert res.reasons[f"u-{U_LAN}"] == []
    assert res.reasons[f"u-{U_MINH}"] == []

    # Lowering threshold to 3 tenths (0.3) triggers Minh.
    res_low = learner_attention.compute(
        [{"key": f"u-{U_MINH}", "user_id": U_MINH, "has_account": True}],
        {**DEFAULTS, "band_drop_tenths": 3},
        now=NOW,
        history={},
    )
    assert res_low.reasons[f"u-{U_MINH}"] == [{"code": "band_drop", "text": "Speaking 6,5 → 6,2"}]


def test_sitting_id_full_test_incomplete_old_and_test_data_excluded_from_speaking(db):
    # Only 3 valid sessions + mock sitting + full_test_attempt_id + incomplete + >90d + QA topic -> < 6 valid
    _seed_speaking_bands(db, U_LAN, [6.5, 6.5, 6.5], start_days_ago=30)
    db.rows["sessions"].extend([
        {"id": "s-mock", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=5), "sitting_id": "sit-1"},
        {"id": "s-ft1", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=4), "full_test_attempt_id": "ft-1"},
        {"id": "s-ft2", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=3), "full_test_attempt_id": "ft-1"},
        {"id": "s-ft3", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=2), "full_test_attempt_id": "ft-1"},
        {"id": "s-inc", "user_id": U_LAN, "status": "in_progress", "overall_band": 4.0, "started_at": _ago(days=1)},
        {"id": "s-old", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=95)},
        {"id": "s-qa", "user_id": U_LAN, "status": "completed", "overall_band": 4.0, "started_at": _ago(days=1), "topic": "QA Synthetic Topic"},
    ])
    res = learner_attention.compute(
        [{"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True}],
        dict(DEFAULTS),
        now=NOW,
        history={},
        hide_test=True,
    )
    assert res.reasons[f"u-{U_LAN}"] == []


def test_writing_delivered_only_and_mock_flagged_excluded(db):
    _seed_writing_bands(db, S_LAN, [7.0, 7.0, 7.0, 6.0, 6.0, 6.5], start_days_ago=20)
    # Newer undelivered/flagged/mock/uncommitted essays must be ignored.
    db.rows["writing_essays"].extend([
        {"id": "e-graded", "student_id": S_LAN, "status": "graded", "is_flagged": False, "deleted_at": None,
         "delivered_at": _ago(days=1), "writing_feedback": {"overall_band_score": 8.5}},
        {"id": "e-mock", "student_id": S_LAN, "status": "delivered", "is_flagged": False, "deleted_at": None,
         "sitting_id": "sit-1", "delivered_at": _ago(days=1), "writing_feedback": {"overall_band_score": 8.5}},
        {"id": "e-flag", "student_id": S_LAN, "status": "delivered", "is_flagged": True, "deleted_at": None,
         "delivered_at": _ago(days=1), "writing_feedback": {"overall_band_score": 8.5}},
        {"id": "e-sp", "student_id": S_LAN, "status": "delivered", "is_flagged": False, "deleted_at": None,
         "self_practice_committed": False, "delivered_at": _ago(days=1), "writing_feedback": {"overall_band_score": 8.5}},
    ])
    res = learner_attention.compute(
        [{"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True}],
        dict(DEFAULTS),
        now=NOW,
        history={},
    )
    assert res.reasons[f"u-{U_LAN}"] == [{"code": "band_drop", "text": "Writing 7,0 → 6,2"}]


def test_threshold_none_disables_band_drop_and_skips_score_queries(db):
    _seed_speaking_bands(db, U_LAN, [7.0, 7.0, 7.0, 5.0, 5.0, 5.0])
    db.fail.add("sessions")
    db.fail.add("writing_essays")
    res = learner_attention.compute(
        [{"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True}],
        {**DEFAULTS, "band_drop_tenths": None},
        now=NOW,
        history={},
    )
    assert res.reasons[f"u-{U_LAN}"] == []
    assert res.sources_failed == []


def test_order_places_band_drop_after_late_streak_and_inactive_and_filter_works(db):
    _seed_speaking_bands(db, U_LAN, [6.5, 6.5, 6.5, 5.5, 5.5, 6.0])
    next(u for u in db.rows["users"] if u["id"] == U_LAN)["last_seen_at"] = _ago(days=12)

    out_band = _list(attention="band_drop")
    assert list(_by_ref(out_band)) == [f"u-{U_LAN}"]
    assert [r["code"] for r in _by_ref(out_band)[f"u-{U_LAN}"]["attention"]] == [
        "late_streak",
        "inactive",
        "band_drop",
    ]
    # status_line keeps at most the two heaviest: late_streak + inactive
    s = asyncio.run(mod.get_learner(f"u-{U_LAN}", "Bearer x"))["summary"]
    assert [r["code"] for r in s["status"]["reasons"]] == ["late_streak", "inactive"]

    att = asyncio.run(attention_mod.admin_attention(authorization="Bearer x"))
    assert [r["code"] for r in att["attention_learners"][0]["reasons"]] == [
        "late_streak",
        "inactive",
        "band_drop",
    ]


def test_failed_score_source_keeps_attention_any_200_and_503_for_band_drop_filter(db, monkeypatch):
    db.fail.add("writing_essays")
    res = learner_attention.compute(
        [{"key": f"u-{U_LAN}", "student_id": S_LAN, "user_id": U_LAN, "has_account": True}],
        dict(DEFAULTS),
        now=NOW,
        history={},
    )
    assert res.unread == []
    assert res.sources_failed == ["writing"]
    assert f"u-{U_LAN}" in res.band_drop_undecided

    out_any = _list(attention="any")
    assert "writing" in out_any["sources_failed"]
    assert f"u-{U_LAN}" in _by_ref(out_any)

    with pytest.raises(HTTPException) as caught:
        _list(attention="band_drop")
    assert caught.value.status_code == 503
    assert caught.value.detail["code"] == "attention_unavailable"

    db.fail.clear()
    monkeypatch.setattr(learner_attention, "_read_speaking_scores", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("spk down")))
    out_any_spk = _list(attention="any")
    assert "speaking" in out_any_spk["sources_failed"]
    with pytest.raises(HTTPException) as caught_spk:
        _list(attention="band_drop")
    assert caught_spk.value.status_code == 503
    assert caught_spk.value.detail["code"] == "attention_unavailable"


def test_score_reads_batch_in_chunks_of_200(db, monkeypatch):
    monkeypatch.setattr(learner_attention, "_ID_CHUNK", 2)
    queried_chunks: list[tuple[str, int]] = []
    orig_table = db.table

    def tracking_table(name):
        q = orig_table(name)
        if name in ("sessions", "writing_essays"):
            orig_in = q.in_

            def tracked_in(col, vs):
                queried_chunks.append((name, len(vs)))
                return orig_in(col, vs)

            q.in_ = tracked_in
        return q

    monkeypatch.setattr(db, "table", tracking_table)
    people = [
        {"key": f"u-{i}", "user_id": f"u{i}", "student_id": f"s{i}", "has_account": True}
        for i in range(5)
    ]
    learner_attention.compute(people, dict(DEFAULTS), now=NOW, history={})
    assert [size for tbl, size in queried_chunks if tbl == "sessions"] == [2, 2, 1]
    assert [size for tbl, size in queried_chunks if tbl == "writing_essays"] == [2, 2, 1]


def test_teacher_scope_hides_private_and_other_class_band_drop(db, monkeypatch):
    # Remove Lan's late assignments so only private practice band drop exists.
    db.rows["class_assignment_items"] = []
    db.rows["student_cohort_memberships"].append({"id": "m4", "cohort_id": C_B, "student_id": S_LAN, "is_active": True})
    _seed_speaking_bands(db, U_LAN, [6.5, 6.5, 6.5, 5.5, 5.5, 6.0])
    _seed_writing_bands(db, S_LAN, [7.0, 7.0, 7.0, 5.5, 5.5, 5.5])

    # Admin sees band_drop across attention, learner detail, and profile overview.
    admin_att = asyncio.run(attention_mod.admin_attention(authorization="Bearer x"))
    assert [r["code"] for r in admin_att["attention_learners"][0]["reasons"]] == ["band_drop"]
    admin_detail = asyncio.run(mod.get_learner(f"u-{U_LAN}", "Bearer x"))
    assert [r["code"] for r in admin_detail["summary"]["status"]["reasons"]] == ["band_drop"]
    admin_overview = asyncio.run(profile_mod.get_learner_overview(f"u-{U_LAN}", "Bearer x"))
    assert [o["code"] for o in admin_overview["alerts"]["open"]] == ["band_drop"]

    # Teacher scoped to C_A must never see private or other-class band drops (FR-102).
    teacher_scope = staff_scope.StaffScope(role="instructor", user_id=U_TEACH, cohort_ids=frozenset({C_A}))
    monkeypatch.setattr(mod, "resolve_staff_scope", AsyncMock(return_value=teacher_scope))
    monkeypatch.setattr(attention_mod, "resolve_staff_scope", AsyncMock(return_value=teacher_scope))

    inst_att = asyncio.run(attention_mod.instructor_attention(
        SimpleNamespace(query_params={}, url=SimpleNamespace(path="/instructor/attention")),
        authorization="Bearer x",
    ))
    assert inst_att["attention_learners"] == []
    inst_detail = asyncio.run(mod.get_instructor_learner(f"u-{U_LAN}", "Bearer x"))
    assert inst_detail["summary"]["status"] == {"level": "ok", "reasons": []}
    inst_summary = asyncio.run(mod.get_learner_summary(f"u-{U_LAN}", "Bearer x"))
    assert inst_summary["status"] == {"level": "ok", "reasons": []}


def test_timestamp_tie_breaking_deterministic_across_paged_boundaries(db, monkeypatch):
    monkeypatch.setattr(learner_attention, "_PAGE", 2)
    same_ts = _ago(days=2)
    older_ts = _ago(days=10)
    db.rows["sessions"] = [
        {"id": "spk-1", "user_id": U_LAN, "status": "completed", "overall_band": 9.0, "started_at": same_ts},
        {"id": "spk-2", "user_id": U_LAN, "status": "completed", "overall_band": 5.0, "started_at": same_ts},
        {"id": "spk-3", "user_id": U_LAN, "status": "completed", "overall_band": 5.0, "started_at": same_ts},
        {"id": "spk-4", "user_id": U_LAN, "status": "completed", "overall_band": 5.0, "started_at": same_ts},
        {"id": "spk-5", "user_id": U_LAN, "status": "completed", "overall_band": 7.0, "started_at": older_ts},
        {"id": "spk-6", "user_id": U_LAN, "status": "completed", "overall_band": 7.0, "started_at": older_ts},
        {"id": "spk-7", "user_id": U_LAN, "status": "completed", "overall_band": 7.0, "started_at": older_ts},
    ]
    db.rows["writing_essays"] = [
        {"id": "wrt-1", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": same_ts, "writing_feedback": {"overall_band_score": 9.0}},
        {"id": "wrt-2", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": same_ts, "writing_feedback": {"overall_band_score": 5.0}},
        {"id": "wrt-3", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": same_ts, "writing_feedback": {"overall_band_score": 5.0}},
        {"id": "wrt-4", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": same_ts, "writing_feedback": {"overall_band_score": 5.0}},
        {"id": "wrt-5", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": older_ts, "writing_feedback": {"overall_band_score": 7.0}},
        {"id": "wrt-6", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": older_ts, "writing_feedback": {"overall_band_score": 7.0}},
        {"id": "wrt-7", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": older_ts, "writing_feedback": {"overall_band_score": 7.0}},
    ]
    orders_seen: dict[str, list[tuple[str, bool]]] = {}
    orig_table = db.table

    def tracking_table(name):
        q = orig_table(name)
        if name in ("sessions", "writing_essays"):
            orig_order = q.order

            def tracked_order(col, desc=False):
                orders_seen.setdefault(name, []).append((col, desc))
                return orig_order(col, desc=desc)

            q.order = tracked_order
        return q

    monkeypatch.setattr(db, "table", tracking_table)

    # Descending (ts, id) picks spk-4, spk-3, spk-2 (5.0), spk-1 (9.0), spk-7, spk-6 (7.0),
    # dropping spk-5 cleanly across 2-row pages (and we also test a tie at the 3/6 cut-off below).
    spk = learner_attention._read_speaking_scores([U_LAN], _ago(days=90))
    wrt = learner_attention._read_writing_scores([S_LAN], _ago(days=90))
    assert spk[U_LAN] == [5.0, 5.0, 5.0, 9.0, 7.0, 7.0]
    assert wrt[S_LAN] == [5.0, 5.0, 5.0, 9.0, 7.0, 7.0]

    # Exact 3-vs-3 tie (slot 2 vs slot 3) AND 6-slot cutoff tie (slot 5 vs 6):
    t_mid = _ago(days=5)
    t_cut = _ago(days=15)
    db.rows["sessions"] = [
        {"id": "spk-a", "user_id": U_LAN, "status": "completed", "overall_band": 5.0, "started_at": _ago(days=1)},
        {"id": "spk-b", "user_id": U_LAN, "status": "completed", "overall_band": 5.0, "started_at": _ago(days=2)},
        {"id": "spk-mid-2", "user_id": U_LAN, "status": "completed", "overall_band": 5.5, "started_at": t_mid},
        {"id": "spk-mid-1", "user_id": U_LAN, "status": "completed", "overall_band": 8.0, "started_at": t_mid},
        {"id": "spk-d", "user_id": U_LAN, "status": "completed", "overall_band": 7.0, "started_at": _ago(days=10)},
        {"id": "spk-cut-2", "user_id": U_LAN, "status": "completed", "overall_band": 7.5, "started_at": t_cut},
        {"id": "spk-cut-1", "user_id": U_LAN, "status": "completed", "overall_band": 9.0, "started_at": t_cut},
    ]
    assert learner_attention._read_speaking_scores([U_LAN], _ago(days=90))[U_LAN] == [5.0, 5.0, 5.5, 8.0, 7.0, 7.5]
    assert ("started_at", True) in orders_seen["sessions"]
    assert ("id", True) in orders_seen["sessions"]
    assert ("delivered_at", True) in orders_seen["writing_essays"]
    assert ("id", True) in orders_seen["writing_essays"]


def test_hide_test_parity_across_directory_summary_overview_and_attention(db, monkeypatch):
    db.rows["class_assignment_items"] = []
    # 3 real prior scores (6.5) + 3 QA-labeled recent scores (4.5) in both Speaking and Writing:
    # hidden when hide_test=True, triggers band_drop when hide_test=False.
    db.rows["sessions"] = [
        {"id": f"spk-real-{i}", "user_id": U_LAN, "status": "completed", "overall_band": 6.5,
         "started_at": _ago(days=20 - i), "topic": "Daily routine"}
        for i in range(3)
    ] + [
        {"id": f"spk-qa-{i}", "user_id": U_LAN, "status": "completed", "overall_band": 4.5,
         "started_at": _ago(days=5 - i), "topic": "QA TEST Cities"}
        for i in range(3)
    ]
    db.rows["writing_prompts"] = [
        {"id": "wp-real", "title": "Urban transport"},
        {"id": "wp-qa", "title": "QA Writing Prompt"},
    ]
    db.rows["writing_essays"] = [
        {"id": f"wrt-real-{i}", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": _ago(days=20 - i), "prompt_text": "Describe transport.",
         "self_practice_prompt_id": "wp-real", "writing_feedback": {"overall_band_score": 6.5}}
        for i in range(3)
    ] + [
        {"id": "wrt-qa-0", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": _ago(days=5), "prompt_text": "Normal prompt text",
         "self_practice_prompt_id": "wp-qa", "writing_feedback": {"overall_band_score": 4.5}},
        {"id": "wrt-qa-1", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": _ago(days=4), "prompt_text": "Normal prompt text",
         "writing_feedback": {"overall_band_score": 4.5}},
        {"id": "wrt-qa-2", "student_id": S_LAN, "status": "delivered", "is_flagged": False,
         "deleted_at": None, "delivered_at": _ago(days=3), "prompt_text": "QA Essay prompt",
         "writing_feedback": {"overall_band_score": 4.5}},
    ]
    db.rows.setdefault("writing_assignments", []).append(
        {"id": "wa-qa", "essay_id": "wrt-qa-1", "student_id": S_LAN, "cohort_id": C_A,
         "prompt_id": "wp-qa", "name": "Normal assignment title", "deadline": _ago(days=2), "status": "published"}
    )

    monkeypatch.setattr(mod, "resolve_staff_scope", AsyncMock(
        return_value=staff_scope.StaffScope(role="admin", user_id=U_ADMIN, cohort_ids=None)
    ))

    # hide_test=True -> all 4 admin surfaces agree: zero band_drop alerts.
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: True)
    assert _list(attention="band_drop")["items"] == []
    assert asyncio.run(mod.get_learner(f"u-{U_LAN}", "Bearer x"))["summary"]["status"]["reasons"] == []
    assert asyncio.run(mod.get_learner_summary(f"u-{U_LAN}", "Bearer x"))["status"]["reasons"] == []
    assert asyncio.run(profile_mod.get_learner_overview(f"u-{U_LAN}", "Bearer x"))["alerts"]["open"] == []
    att_hidden = asyncio.run(attention_mod.admin_attention(authorization="Bearer x"))["attention_learners"]
    assert not any(row["ref"] == f"u-{U_LAN}" for row in att_hidden)

    # hide_test=False -> all 4 admin surfaces agree: Speaking + Writing band_drop fires.
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    dir_items = _list(attention="band_drop")["items"]
    assert len(dir_items) == 1
    assert dir_items[0]["attention"] == [{"code": "band_drop", "text": "Speaking 6,5 → 4,5 · Writing 6,5 → 4,5"}]
    assert asyncio.run(mod.get_learner(f"u-{U_LAN}", "Bearer x"))["summary"]["status"]["reasons"] == dir_items[0]["attention"]
    assert asyncio.run(mod.get_learner_summary(f"u-{U_LAN}", "Bearer x"))["status"]["reasons"] == dir_items[0]["attention"]
    assert [o["code"] for o in asyncio.run(profile_mod.get_learner_overview(f"u-{U_LAN}", "Bearer x"))["alerts"]["open"]] == ["band_drop"]
    att_shown = asyncio.run(attention_mod.admin_attention(authorization="Bearer x"))["attention_learners"]
    lan_att = next(row for row in att_shown if row["ref"] == f"u-{U_LAN}")
    assert lan_att["reasons"] == dir_items[0]["attention"]


def test_pre_515_execute_error_falls_back_cleanly_in_read_writing_scores(db, monkeypatch):
    _seed_writing_bands(db, S_LAN, [7.0, 7.0, 7.0, 5.5, 5.5, 5.5])
    seen_selects: list[str] = []
    orig_table = db.table

    def pre_515_table(name):
        q = orig_table(name)
        if name == "writing_essays":
            selected = [""]
            orig_select = q.select
            orig_execute = q.execute

            def tracked_select(cols, *a, **k):
                selected[0] = cols
                seen_selects.append(cols)
                return orig_select(cols, *a, **k)

            def failing_execute():
                if "self_practice_committed" in selected[0]:
                    raise RuntimeError('column writing_essays.self_practice_committed does not exist (42703)')
                return orig_execute()

            q.select = tracked_select
            q.execute = failing_execute
        return q

    monkeypatch.setattr(db, "table", pre_515_table)
    scores = learner_attention._read_writing_scores([S_LAN], _ago(days=90), hide_test=True)
    assert scores[S_LAN] == [5.5, 5.5, 5.5, 7.0, 7.0, 7.0]
    assert len(seen_selects) == 2
    assert "self_practice_committed" in seen_selects[0]
    assert "self_practice_committed" not in seen_selects[1]
    assert "self_practice_prompt_id" not in seen_selects[1]
