"""K-P10 (D-054): blind grading on mock Writing + per-essay review minutes."""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from tests.test_admin_writing import (
    _ADMIN_AUTH,
    _ADMIN_USER,
    _ESSAY_ID,
    _STUDENT_ID,
    _fake_supabase,
    _valid_feedback_edits,
)


def _client() -> TestClient:
    from main import app
    return TestClient(app)


def _sample_essay_row(*, status: str = "graded", sitting_id: str | None = "sit-1") -> dict:
    return {
        "id": _ESSAY_ID,
        "student_id": _STUDENT_ID,
        "sitting_id": sitting_id,
        "task_type": "task2",
        "prompt_text": "Prompt",
        "essay_text": "Essay text.",
        "word_count": 260,
        "analysis_level": 3,
        "status": status,
        "is_manually_edited": False,
        "created_at": "2026-12-06T00:00:00+00:00",
        "admin_review_started_at": "2026-12-06T01:00:00+00:00" if status == "reviewed" else None,
        "admin_reviewed_at": "2026-12-06T01:07:30+00:00" if status == "reviewed" else None,
    }


def _sample_feedback_row(*, source: str = "ai_pro", version: int = 1) -> dict:
    fj = deepcopy(_valid_feedback_edits())
    fj["overallBandScore"] = 7.0
    fj["bandTrajectoryAnalysis"] = {"summary": "Predicted 7.0"}
    return {
        "id": "fb-1",
        "essay_id": _ESSAY_ID,
        "version": version,
        "source": source,
        "overall_band_score": 7.0,
        "band_main_criterion": 7.0,
        "band_coherence_cohesion": 7.0,
        "band_lexical_resource": 7.0,
        "band_grammatical_range": 7.0,
        "feedback_json": fj,
        "provenance": {"review_active_seconds": 450, "review_minutes": 7.5} if source == "composed" else {},
    }


class _EssayDetailDB:
    def __init__(self, *, essay: dict, current_fb: dict | None, all_fbs: list[dict] | None = None, blind_flag: bool | None = True):
        self._essay = essay
        self._current_fb = current_fb
        self._all_fbs = all_fbs or ([current_fb] if current_fb else [])
        self._blind_flag = blind_flag

    def table(self, name: str):
        db = self

        class _Q:
            def __init__(self):
                self._ops = []

            def select(self, *a, **k):
                return self

            def eq(self, col, val):
                self._ops.append(("eq", col, val))
                return self

            def is_(self, col, val):
                self._ops.append(("is", col, val))
                return self

            def order(self, *a, **k):
                return self

            def limit(self, *a, **k):
                return self

            def execute(self):
                if name == "writing_essays":
                    return MagicMock(data=[deepcopy(db._essay)] if db._essay else [])
                if name == "writing_feedback_current":
                    return MagicMock(data=[deepcopy(db._current_fb)] if db._current_fb else [])
                if name == "writing_feedback":
                    return MagicMock(data=deepcopy(db._all_fbs))
                if name == "students":
                    return MagicMock(data=[{"id": _STUDENT_ID, "student_code": "S1", "full_name": "Hoc vien", "target_band": 7.0}])
                if name == "writing_grade_ratings":
                    return MagicMock(data=[])
                if name == "runtime_flags":
                    if db._blind_flag is None:
                        return MagicMock(data=[])
                    return MagicMock(data=[{"enabled": db._blind_flag}])
                return MagicMock(data=[])

        return _Q()


def test_mock_essay_graded_redacts_ai_scores_when_blind_flag_enabled():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    db = _EssayDetailDB(essay=_sample_essay_row(status="graded", sitting_id="sit-1"), current_fb=_sample_feedback_row())
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)

    assert out["blind_grading_active"] is True
    assert out["track_review_timing"] is True
    assert "ai_original_bands" not in out
    fb = out["feedback"]
    assert fb["overall_band_score"] is None
    assert fb["band_main_criterion"] is None
    fj = fb["feedback_json"]
    assert fj["overallBandScore"] is None
    assert fj["bandTrajectoryAnalysis"] is None
    for slot in ("mainCriterion", "coherenceCohesion", "lexicalResource", "grammaticalRange"):
        assert fj["criteriaFeedback"][slot]["bandScore"] is None
        assert fj["criteriaFeedback"][slot]["feedback"]


def test_mock_essay_scores_visible_when_flag_disabled_or_non_mock():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    db_off = _EssayDetailDB(essay=_sample_essay_row(status="graded", sitting_id="sit-1"), current_fb=_sample_feedback_row(), blind_flag=False)
    with patch.object(essay_service, "supabase_admin", db_off), \
         patch.object(runtime_flags, "supabase_admin", db_off):
        out_off = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out_off["blind_grading_active"] is False
    assert out_off["feedback"]["overall_band_score"] == 7.0

    runtime_flags.clear_cache()
    db_reg = _EssayDetailDB(essay=_sample_essay_row(status="graded", sitting_id=None), current_fb=_sample_feedback_row(), blind_flag=True)
    with patch.object(essay_service, "supabase_admin", db_reg), \
         patch.object(runtime_flags, "supabase_admin", db_reg):
        out_reg = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out_reg["blind_grading_active"] is False
    assert out_reg["feedback"]["overall_band_score"] == 7.0


def test_mock_essay_reviewed_unblinds_and_exposes_timing_and_ai_comparison():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    ai_row = _sample_feedback_row(source="ai_pro", version=1)
    human_row = _sample_feedback_row(source="composed", version=2)
    human_row["overall_band_score"] = 6.5
    db = _EssayDetailDB(
        essay=_sample_essay_row(status="reviewed", sitting_id="sit-1"),
        current_fb=human_row,
        all_fbs=[ai_row, human_row],
    )
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)

    assert out["blind_grading_active"] is False
    assert out["feedback"]["overall_band_score"] == 6.5
    assert out["review_active_seconds"] == 450
    assert out["review_minutes"] == 7.5
    assert out["ai_original_bands"]["overall_band_score"] == 7.0


def test_queue_enrichment_hides_band_for_unreviewed_mock_essays_only():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    rows = [
        {"id": "m-graded", "student_id": _STUDENT_ID, "sitting_id": "sit-1", "status": "graded", "task_type": "task2", "is_self_practice": False},
        {"id": "m-rev", "student_id": _STUDENT_ID, "sitting_id": "sit-1", "status": "reviewed", "task_type": "task2", "is_self_practice": False},
        {"id": "reg", "student_id": _STUDENT_ID, "sitting_id": None, "status": "graded", "task_type": "task2", "is_self_practice": False},
    ]

    class _QueueDB:
        def table(self, name):
            class _Q:
                def select(self, *a, **k): return self
                def in_(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def limit(self, *a, **k): return self
                def execute(self):
                    if name == "writing_feedback_current":
                        return MagicMock(data=[
                            {"essay_id": "m-graded", "overall_band_score": 7.5, "feedback_json": {}},
                            {"essay_id": "m-rev", "overall_band_score": 6.5, "feedback_json": {}},
                            {"essay_id": "reg", "overall_band_score": 6.0, "feedback_json": {}},
                        ])
                    if name == "students":
                        return MagicMock(data=[{"id": _STUDENT_ID, "full_name": "HV", "student_code": "S1"}])
                    if name == "runtime_flags":
                        return MagicMock(data=[{"enabled": True}])
                    return MagicMock(data=[])
            return _Q()

    db = _QueueDB()
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        enriched = essay_service._enrich_essay_queue_rows(rows)

    by_id = {r["id"]: r for r in enriched}
    assert by_id["m-graded"]["band"] is None
    assert by_id["m-rev"]["band"] == 6.5
    assert by_id["reg"]["band"] == 6.0


def test_sync_writing_band_skips_when_other_task_still_graded_under_blind_mode():
    from services import mock_review_workflow as wf, runtime_flags

    runtime_flags.clear_cache()

    class _MockSyncDB:
        def __init__(self):
            self.updated = []

        def table(self, name):
            parent = self

            class _Q:
                def select(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def in_(self, *a, **k): return self
                def limit(self, *a, **k): return self
                def update(self, payload):
                    parent.updated.append((name, payload))
                    return self
                def execute(self):
                    if name == "writing_essays":
                        return MagicMock(data=[
                            {"id": "e1", "sitting_id": "sit-1", "status": "reviewed"},
                            {"id": "e2", "sitting_id": "sit-1", "status": "graded"},
                        ])
                    if name == "mock_exam_sittings":
                        return MagicMock(data=[{"essay_task1_id": "e1", "essay_task2_id": "e2"}])
                    if name == "writing_feedback_current":
                        return MagicMock(data=[
                            {"essay_id": "e1", "overall_band_score": 6.0},
                            {"essay_id": "e2", "overall_band_score": 7.0},
                        ])
                    if name == "runtime_flags":
                        return MagicMock(data=[{"enabled": True}])
                    return MagicMock(data=[])

            return _Q()

    db = _MockSyncDB()
    with patch.object(wf, "supabase_admin", db), patch.object(runtime_flags, "supabase_admin", db):
        wf.sync_writing_band_for_essay("e1")
    assert db.updated == []


def test_review_start_endpoint_requires_auth_and_stamps_timestamp():
    assert _client().post(f"/admin/writing/essays/{_ESSAY_ID}/review-start").status_code == 401

    fake = _fake_supabase(status="graded")
    fake.table.return_value.select.return_value.eq.return_value.is_.return_value.limit.return_value.execute.return_value = MagicMock(
        data=[{"id": _ESSAY_ID, "status": "graded", "admin_review_started_at": None, "self_practice_committed": True}],
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("services.essay_service.supabase_admin", fake):
        r = _client().post(f"/admin/writing/essays/{_ESSAY_ID}/review-start", headers=_ADMIN_AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["essay_id"] == _ESSAY_ID
    assert body["admin_review_started_at"]


def test_patch_feedback_records_active_seconds_and_mock_timing():
    fake = _fake_supabase(status="graded")
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version", return_value=2) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay") as mock_sync, \
         patch("services.mock_review_workflow.record_writing_review_timing") as mock_timing:
        r = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=420",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200, r.text
    assert r.json() == {
        "essay_id": _ESSAY_ID,
        "status": "reviewed",
        "is_manually_edited": True,
        "review_active_seconds": 420,
        "review_minutes": 7.0,
    }
    mock_upsert.assert_called_once()
    prov = mock_upsert.call_args.kwargs["provenance"]
    assert prov["review_active_seconds"] == 420
    assert prov["review_minutes"] == 7.0
    payload = fake.table.return_value.update.call_args.args[0]
    start_dt = datetime.fromisoformat(payload["admin_review_started_at"])
    rev_dt = datetime.fromisoformat(payload["admin_reviewed_at"])
    assert int(round((rev_dt - start_dt).total_seconds())) == 420
    mock_sync.assert_called_once_with(str(_ESSAY_ID))
    mock_timing.assert_called_once_with(str(_ESSAY_ID), active_seconds=420, admin_id=_ADMIN_USER["id"])


def test_patch_feedback_rejects_invalid_review_active_seconds():
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)):
        bad_neg = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=-5",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
        bad_huge = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=999999",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert bad_neg.status_code == 422
    assert bad_huge.status_code == 422


def test_record_writing_review_timing_persists_per_skill_notes():
    from services import mock_review_workflow as wf

    updated_payloads = []

    class _TimingDB:
        def table(self, name):
            class _Q:
                def select(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def limit(self, *a, **k): return self
                def update(self, payload):
                    updated_payloads.append((name, payload))
                    return self
                def execute(self):
                    if name == "writing_essays":
                        return MagicMock(data=[{"sitting_id": "sit-1"}])
                    if name == "mock_exam_sittings":
                        return MagicMock(data=[{"essay_task1_id": _ESSAY_ID, "essay_task2_id": "other"}])
                    if name == "mock_exam_reviews":
                        return MagicMock(data=[{"id": "rv-1", "per_skill_notes": {"speaking": {"band": 6.5}}}])
                    return MagicMock(data=[])
            return _Q()

    with patch.object(wf, "supabase_admin", _TimingDB()):
        wf.record_writing_review_timing(_ESSAY_ID, active_seconds=540, admin_id="adm-1")

    assert len(updated_payloads) == 1
    table, payload = updated_payloads[0]
    assert table == "mock_exam_reviews"
    assert payload["per_skill_notes"]["speaking"] == {"band": 6.5}
    t1 = payload["per_skill_notes"]["writing_timing"]["task1"]
    assert t1["essay_id"] == _ESSAY_ID
    assert t1["active_seconds"] == 540
    assert t1["minutes"] == 9.0
    assert t1["recorded_by"] == "adm-1"
