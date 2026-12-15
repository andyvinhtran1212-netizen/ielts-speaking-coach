"""D-235 / LEARNER-BAND-DROP-1 step 1: Speaking & Writing band drop attention rule."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_attention as attention_mod
from routers import admin_learners as mod
from services import admin_learner_directory as directory
from services import learner_attention, learner_care_notes, ops_thresholds, staff_attention, staff_scope, test_data_visibility
from tests.test_admin_learners import (
    C_A,
    DEFAULTS,
    NOW,
    S_LAN,
    U_ADMIN,
    U_LAN,
    U_MINH,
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
    for module in (directory, learner_attention, staff_scope, learner_care_notes, staff_attention):
        monkeypatch.setattr(module, "supabase_admin", fake)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
    monkeypatch.setattr(attention_mod, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.test"}))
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
