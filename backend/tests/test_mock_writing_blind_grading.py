"""K-P10 (D-054): blind grading on mock Writing + per-essay review minutes."""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from unittest.mock import AsyncMock, MagicMock, patch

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


def _sample_essay_row(
    *,
    status: str = "graded",
    sitting_id: str | None = "sit-1",
    started_at: str | None = None,
) -> dict:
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
        "admin_review_started_at": started_at or (
            "2026-12-06T01:00:00+00:00" if status == "reviewed" else None
        ),
        "admin_reviewed_at": "2026-12-06T01:07:30+00:00" if status == "reviewed" else None,
    }


def _sample_feedback_row(*, source: str = "ai_pro", version: int = 1) -> dict:
    fj = deepcopy(_valid_feedback_edits())
    fj["overallBandScore"] = 6.5
    fj["overallBandScoreSummary"] = "Bài viết đạt band 6.5. Bạn cần cải thiện phần kết bài."
    fj["criteriaFeedback"]["mainCriterion"]["feedback"] = (
        "Giữ được mạch lập luận. Band 6 là phù hợp."
    )
    fj["bandTrajectoryAnalysis"] = {
        "current_band": 6.5,
        "average_last_5": 6.0,
        "trend_explanation": "Bài này đạt band 6.5, cao hơn mức trung bình 5 bài gần nhất (6).",
        "next_target": "Mục tiêu tiếp theo là band 7.0; ưu tiên cải thiện theo nhận xét ở từng tiêu chí.",
    }
    return {
        "id": "fb-1",
        "essay_id": _ESSAY_ID,
        "version": version,
        "source": source,
        "overall_band_score": 6.5,
        "band_main_criterion": 6.0,
        "band_coherence_cohesion": 6.0,
        "band_lexical_resource": 7.0,
        "band_grammatical_range": 7.0,
        "feedback_json": fj,
        "provenance": {"review_active_seconds": 450, "review_minutes": 7.5} if source == "composed" else {},
    }


class _EssayDetailDB:
    def __init__(
        self,
        *,
        essay: dict,
        current_fb: dict | None,
        all_fbs: list[dict] | None = None,
        blind_flag: bool | None = True,
    ):
        self._essay = essay
        self._current_fb = current_fb
        self._all_fbs = all_fbs or ([current_fb] if current_fb else [])
        self._blind_flag = blind_flag
        self.updates: list[tuple[str, dict]] = []

    def table(self, name: str):
        db = self

        class _Q:
            def select(self, *a, **k): return self
            def eq(self, *a, **k): return self
            def is_(self, *a, **k): return self
            def order(self, *a, **k): return self
            def limit(self, *a, **k): return self
            def update(self, payload):
                db.updates.append((name, deepcopy(payload)))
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


def test_blind_trial_defaults_off_when_flag_absent_or_cutoff_missing_and_honors_cutoff(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
    db_absent = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(),
        blind_flag=None,
    )
    with patch.object(essay_service, "supabase_admin", db_absent), \
         patch.object(runtime_flags, "supabase_admin", db_absent):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out["blind_grading_active"] is False
    assert out["feedback"]["overall_band_score"] == 6.5

    runtime_flags.clear_cache()
    db_on = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(),
        blind_flag=True,
    )
    # Flag enabled WITHOUT a configured cutoff must stay False (cannot run indefinitely).
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", None)
    with patch.object(essay_service, "supabase_admin", db_on), \
         patch.object(runtime_flags, "supabase_admin", db_on):
        assert essay_service.is_mock_blind_trial_active(
            now=datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
        ) is False

    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "")
    with patch.object(essay_service, "supabase_admin", db_on), \
         patch.object(runtime_flags, "supabase_admin", db_on):
        assert essay_service.is_mock_blind_trial_active(
            now=datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
        ) is False

    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2026-12-01T00:00:00+00:00")
    with patch.object(essay_service, "supabase_admin", db_on), \
         patch.object(runtime_flags, "supabase_admin", db_on):
        assert essay_service.is_mock_blind_trial_active(
            now=datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc)
        ) is False
        assert essay_service.is_mock_blind_trial_active(
            now=datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc)
        ) is True


def test_mock_essay_graded_redacts_ai_scores_and_summary_and_criterion_claims_when_enabled(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
    fb_row = _sample_feedback_row()
    fb_row["feedback_json"]["keyTakeaways"] = {
        "strengths": ["Band 6 cho Task Response là phù hợp. Lập luận chắc chắn."],
        "areasForImprovement": ["Cần mở rộng ví dụ."],
    }
    fb_row["feedback_json"]["nextSteps"] = [
        "Giữ mức Band 6 hiện tại. Ôn lại cấu trúc câu phức.",
    ]
    fb_row["feedback_json"]["improvedEssay"] = (
        "Intro paragraph.\n\nBand 6 essay note. Improved body text.\n\nConclusion paragraph."
    )
    db = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=fb_row,
        blind_flag=True,
    )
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
    assert "6.5" not in fj["overallBandScoreSummary"]
    assert "cải thiện phần kết bài" in fj["overallBandScoreSummary"]
    assert "Band 6" not in fj["criteriaFeedback"]["mainCriterion"]["feedback"]
    assert "Giữ được mạch lập luận" in fj["criteriaFeedback"]["mainCriterion"]["feedback"]
    for slot in ("mainCriterion", "coherenceCohesion", "lexicalResource", "grammaticalRange"):
        assert fj["criteriaFeedback"][slot]["bandScore"] is None
        assert fj["criteriaFeedback"][slot]["feedback"]


def test_mock_essay_scores_visible_when_flag_disabled_or_non_mock():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    db_off = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(),
        blind_flag=False,
    )
    with patch.object(essay_service, "supabase_admin", db_off), \
         patch.object(runtime_flags, "supabase_admin", db_off):
        out_off = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out_off["blind_grading_active"] is False
    assert out_off["feedback"]["overall_band_score"] == 6.5

    runtime_flags.clear_cache()
    db_reg = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id=None),
        current_fb=_sample_feedback_row(),
        blind_flag=True,
    )
    with patch.object(essay_service, "supabase_admin", db_reg), \
         patch.object(runtime_flags, "supabase_admin", db_reg):
        out_reg = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out_reg["blind_grading_active"] is False
    assert out_reg["track_review_timing"] is False
    assert out_reg["feedback"]["overall_band_score"] == 6.5


def test_mock_essay_reviewed_unblinds_and_exposes_timing_and_ai_comparison():
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    ai_row = _sample_feedback_row(source="ai_pro", version=1)
    human_row = _sample_feedback_row(source="composed", version=2)
    human_row["overall_band_score"] = 7.0
    db = _EssayDetailDB(
        essay=_sample_essay_row(status="reviewed", sitting_id="sit-1"),
        current_fb=human_row,
        all_fbs=[ai_row, human_row],
    )
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)

    assert out["blind_grading_active"] is False
    assert out["track_review_timing"] is False
    assert out["feedback"]["overall_band_score"] == 7.0
    assert out["review_active_seconds"] == 450
    assert out["review_minutes"] == 7.5
    assert out["ai_original_bands"]["overall_band_score"] == 6.5


def test_render_and_export_blocked_while_blind_grading_active(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
    fb_row = _sample_feedback_row()
    fb_row["feedback_json"]["keyTakeaways"] = {
        "strengths": ["Band 6 cho Task Response là phù hợp. Lập luận chắc chắn."],
        "areasForImprovement": ["Cần mở rộng ví dụ."],
    }
    fb_row["feedback_json"]["nextSteps"] = [
        "Giữ mức Band 6 hiện tại. Ôn lại cấu trúc câu phức.",
    ]
    fb_row["feedback_json"]["improvedEssay"] = (
        "Intro paragraph.\n\nBand 6 essay note. Improved body text.\n\nConclusion paragraph."
    )
    db = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=fb_row,
        blind_flag=True,
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        r_render = _client().get(f"/admin/writing/essays/{_ESSAY_ID}/render", headers=_ADMIN_AUTH)
        r_docx = _client().get(f"/admin/writing/essays/{_ESSAY_ID}/export.docx", headers=_ADMIN_AUTH)
    assert r_render.status_code == 409
    assert r_docx.status_code == 409


def test_queue_enrichment_hides_band_for_unreviewed_mock_essays_only(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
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


def test_sync_writing_band_skips_when_other_task_still_graded_under_blind_mode(monkeypatch):
    from config import settings
    from services import mock_review_workflow as wf, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")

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


def test_sync_writing_band_fails_closed_on_missing_or_errored_task_and_allows_when_both_reviewed(monkeypatch):
    from config import settings
    from services import mock_review_workflow as wf, runtime_flags

    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")

    class _SyncStateDB:
        def __init__(self, *, task_rows=None, raise_on_in=False, existing_draft=None):
            self.task_rows = task_rows
            self.raise_on_in = raise_on_in
            self.existing_draft = existing_draft or {}
            self.updated = []

        def table(self, name):
            parent = self

            class _Q:
                def __init__(self):
                    self.used_in = False

                def select(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def is_(self, *a, **k): return self
                def limit(self, *a, **k): return self

                def in_(self, *a, **k):
                    self.used_in = True
                    return self

                def update(self, payload):
                    parent.updated.append((name, payload))
                    return self

                def execute(self):
                    if name == "writing_essays":
                        if self.used_in:
                            if parent.raise_on_in:
                                raise RuntimeError("status query failed")
                            return MagicMock(data=parent.task_rows)
                        return MagicMock(data=[{"sitting_id": "sit-1"}])
                    if name == "mock_exam_sittings":
                        return MagicMock(data=[{
                            "id": "sit-1",
                            "essay_task1_id": "e1",
                            "essay_task2_id": "e2",
                        }])
                    if name == "writing_feedback_current":
                        return MagicMock(data=[
                            {"essay_id": "e1", "overall_band_score": 6.0},
                            {"essay_id": "e2", "overall_band_score": 7.0},
                        ])
                    if name == "mock_exam_reviews":
                        return MagicMock(data=[{
                            "id": "rv-1",
                            "sitting_id": "sit-1",
                            "status": "queued",
                            "ai_draft": deepcopy(parent.existing_draft),
                            "final_bands": {},
                        }])
                    if name == "runtime_flags":
                        return MagicMock(data=[{"enabled": True}])
                    return MagicMock(data=[])

            return _Q()

    # 1. Status query fails -> must NOT write ai_draft.writing.
    runtime_flags.clear_cache()
    db_err = _SyncStateDB(raise_on_in=True)
    with patch.object(wf, "supabase_admin", db_err), patch.object(runtime_flags, "supabase_admin", db_err):
        wf.sync_writing_band_for_essay("e1")
        rv = wf.get_review("rv-1")
    assert db_err.updated == []
    assert rv is not None

    # 2. Missing task row (only e1 returned, e2 missing) -> must NOT write, and stale ai_draft.writing is stripped on read.
    runtime_flags.clear_cache()
    db_missing = _SyncStateDB(
        task_rows=[{"id": "e1", "status": "reviewed"}],
        existing_draft={"writing": {"band": 6.5}},
    )
    with patch.object(wf, "supabase_admin", db_missing), patch.object(runtime_flags, "supabase_admin", db_missing):
        wf.sync_writing_band_for_essay("e1")
        rv_read = wf.get_review("rv-1")
    assert db_missing.updated == []
    assert "writing" not in (rv_read or {}).get("ai_draft", {})

    # 3. Positive control: BOTH essays confirmed reviewed/delivered -> writes ai_draft.writing and exposes it on read.
    runtime_flags.clear_cache()
    db_ok = _SyncStateDB(task_rows=[
        {"id": "e1", "status": "reviewed"},
        {"id": "e2", "status": "delivered"},
    ])
    with patch.object(wf, "supabase_admin", db_ok), patch.object(runtime_flags, "supabase_admin", db_ok):
        wf.sync_writing_band_for_essay("e1")
        rv_ok = wf.get_review("rv-1")
    assert len(db_ok.updated) == 1
    assert db_ok.updated[0][1]["ai_draft"]["writing"]["band"] == 6.5
    # With both reviewed/delivered, stale draft stays readable when existing_draft has it.
    db_ok_read = _SyncStateDB(
        task_rows=[{"id": "e1", "status": "reviewed"}, {"id": "e2", "status": "delivered"}],
        existing_draft={"writing": {"band": 6.5}},
    )
    with patch.object(wf, "supabase_admin", db_ok_read), patch.object(runtime_flags, "supabase_admin", db_ok_read):
        assert wf.get_review("rv-1")["ai_draft"]["writing"]["band"] == 6.5
    assert rv_ok is not None


def test_get_queue_hides_unreviewed_writing_draft_and_shows_when_both_reviewed(monkeypatch):
    from config import settings
    from services import mock_review_workflow as wf, runtime_flags

    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")

    class _QueueDB:
        def __init__(self, task_rows):
            self.task_rows = task_rows

        def table(self, name):
            parent = self

            class _Q:
                def select(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def in_(self, *a, **k): return self
                def is_(self, *a, **k): return self
                def limit(self, *a, **k): return self
                def order(self, *a, **k): return self
                def execute(self):
                    if name == "mock_exam_reviews":
                        return MagicMock(data=[{
                            "id": "rv-1",
                            "sitting_id": "sit-1",
                            "status": "queued",
                            "ai_draft": {"writing": {"band": 6.5}, "listening": {"band": 7.0}},
                            "final_bands": {},
                        }])
                    if name == "mock_exam_sittings":
                        return MagicMock(data=[{
                            "id": "sit-1",
                            "user_id": "u-1",
                            "essay_task1_id": "e1",
                            "essay_task2_id": "e2",
                        }])
                    if name == "writing_essays":
                        return MagicMock(data=parent.task_rows)
                    if name == "users":
                        return MagicMock(data=[{"id": "u-1", "display_name": "Hoc Vien", "email": "hv@example.test"}])
                    if name == "runtime_flags":
                        return MagicMock(data=[{"enabled": True}])
                    return MagicMock(data=[])

            return _Q()

    for mock_exam_id in ("ex-1", None):
        runtime_flags.clear_cache()
        db_unreviewed = _QueueDB([
            {"id": "e1", "status": "reviewed"},
            {"id": "e2", "status": "graded"},
        ])
        with patch.object(wf, "supabase_admin", db_unreviewed), patch.object(runtime_flags, "supabase_admin", db_unreviewed):
            q_hidden = wf.get_queue(mock_exam_id=mock_exam_id)
        assert len(q_hidden) == 1
        assert "writing" not in q_hidden[0]["ai_draft"]
        assert q_hidden[0]["ai_draft"]["listening"]["band"] == 7.0

        runtime_flags.clear_cache()
        db_reviewed = _QueueDB([
            {"id": "e1", "status": "reviewed"},
            {"id": "e2", "status": "delivered"},
        ])
        with patch.object(wf, "supabase_admin", db_reviewed), patch.object(runtime_flags, "supabase_admin", db_reviewed):
            q_shown = wf.get_queue(mock_exam_id=mock_exam_id)
        assert len(q_shown) == 1
        assert q_shown[0]["ai_draft"]["writing"]["band"] == 6.5


def test_blind_save_rejects_incomplete_scores_and_preserves_summary_and_trajectory_on_valid_save(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
    fb_row = _sample_feedback_row()
    fb_row["feedback_json"]["keyTakeaways"] = {
        "strengths": ["Band 6 cho Task Response là phù hợp. Lập luận chắc chắn."],
        "areasForImprovement": ["Cần mở rộng ví dụ."],
    }
    fb_row["feedback_json"]["nextSteps"] = [
        "Giữ mức Band 6 hiện tại. Ôn lại cấu trúc câu phức.",
    ]
    fb_row["feedback_json"]["improvedEssay"] = (
        "Intro paragraph.\n\nBand 6 essay note. Improved body text.\n\nConclusion paragraph."
    )
    db = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=fb_row,
        blind_flag=True,
    )

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        r_get = _client().get(f"/admin/writing/essays/{_ESSAY_ID}", headers=_ADMIN_AUTH)
    assert r_get.status_code == 200
    redacted_fj = r_get.json()["feedback"]["feedback_json"]

    # Missing criterion scores -> rejected with 422 blind_scores_required and no status change.
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        r_bad = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            json=redacted_fj,
            headers=_ADMIN_AUTH,
        )
    assert r_bad.status_code == 422
    assert r_bad.json()["detail"]["error_code"] == "blind_scores_required"
    assert db.updates == []

    # Valid human 4 criteria (7, 7, 7, 7 -> 7.0) -> restores trajectory + updates summary 6.5 -> 7.0.
    human_fj = deepcopy(redacted_fj)
    human_fj["overallBandScore"] = 7.0
    for slot in ("mainCriterion", "coherenceCohesion", "lexicalResource", "grammaticalRange"):
        human_fj["criteriaFeedback"][slot]["bandScore"] = 7

    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db), \
         patch("services.essay_service.upsert_composed_version", return_value=2) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"), \
         patch("services.mock_review_workflow.record_writing_review_timing"):
        r_ok = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=360",
            json=human_fj,
            headers=_ADMIN_AUTH,
        )
    assert r_ok.status_code == 200, r_ok.text
    saved_feedback = mock_upsert.call_args.args[1]
    assert saved_feedback.overallBandScore == 7.0
    assert "7.0" in saved_feedback.overallBandScoreSummary
    assert "6.5" not in saved_feedback.overallBandScoreSummary
    assert saved_feedback.bandTrajectoryAnalysis is not None
    assert saved_feedback.bandTrajectoryAnalysis["current_band"] == 7.0
    assert "Giữ được mạch lập luận." in saved_feedback.criteriaFeedback.mainCriterion.feedback
    assert "Band 6" not in saved_feedback.criteriaFeedback.mainCriterion.feedback
    assert saved_feedback.keyTakeaways.strengths == ["Lập luận chắc chắn."]
    assert saved_feedback.improvedEssay == (
        "Intro paragraph.\n\nImproved body text.\n\nConclusion paragraph."
    )
    assert "Band 6" not in str(saved_feedback.keyTakeaways.strengths)
    assert "Band 6" not in (saved_feedback.improvedEssay or "")

    # Three-paragraph improvedEssay with NO band claims preserves paragraph boundaries verbatim.
    clean_3p = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph."
    fb_clean = _sample_feedback_row()
    fb_clean["feedback_json"]["improvedEssay"] = clean_3p
    db_clean = _EssayDetailDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=fb_clean,
        blind_flag=True,
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db_clean), \
         patch.object(essay_service, "supabase_admin", db_clean), \
         patch.object(runtime_flags, "supabase_admin", db_clean):
        r_clean_get = _client().get(f"/admin/writing/essays/{_ESSAY_ID}", headers=_ADMIN_AUTH)
        assert r_clean_get.status_code == 200
        clean_fj = r_clean_get.json()["feedback"]["feedback_json"]
        assert clean_fj["improvedEssay"] == clean_3p
        clean_fj["overallBandScore"] = 7.0
        for slot in ("mainCriterion", "coherenceCohesion", "lexicalResource", "grammaticalRange"):
            clean_fj["criteriaFeedback"][slot]["bandScore"] = 7
        with patch("services.essay_service.upsert_composed_version", return_value=2) as mock_clean_upsert, \
             patch("services.mock_review_workflow.sync_writing_band_for_essay"), \
             patch("services.mock_review_workflow.record_writing_review_timing"):
            r_clean_ok = _client().patch(
                f"/admin/writing/essays/{_ESSAY_ID}/feedback",
                json=clean_fj,
                headers=_ADMIN_AUTH,
            )
    assert r_clean_ok.status_code == 200, r_clean_ok.text
    assert mock_clean_upsert.call_args.args[1].improvedEssay == clean_3p

    # Direct check on _restore_blind_redacted_prose for nextSteps (when present in raw dict).
    from routers.admin_writing import _restore_blind_redacted_prose
    raw_sub = deepcopy(human_fj)
    raw_orig = deepcopy(fb_row["feedback_json"])
    raw_red = deepcopy(redacted_fj)
    raw_sub["nextSteps"] = raw_red.get("nextSteps", ["Ôn lại cấu trúc câu phức."])
    _restore_blind_redacted_prose(raw_sub, raw_orig, raw_red)
    assert raw_sub["nextSteps"] == ["Ôn lại cấu trúc câu phức."]
    assert "Band 6" not in str(raw_sub["nextSteps"])


def test_blind_save_fails_closed_when_review_meta_unreadable_without_writing():
    from services import essay_service

    fake = _fake_supabase(status="graded")
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch.object(essay_service, "get_essay_review_meta", side_effect=RuntimeError("db down")), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert:
        r = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 503
    assert r.json()["detail"]["error_code"] == "review_meta_unavailable"
    mock_upsert.assert_not_called()
    fake.table.return_value.update.assert_not_called()


def test_review_start_and_resave_preserves_existing_started_at():
    from services import essay_service, runtime_flags

    assert _client().post(f"/admin/writing/essays/{_ESSAY_ID}/review-start").status_code == 401

    fake = _fake_supabase(status="graded")
    fake.table.return_value.select.return_value.eq.return_value.is_.return_value.limit.return_value.execute.return_value = MagicMock(
        data=[{"id": _ESSAY_ID, "status": "graded", "admin_review_started_at": None, "self_practice_committed": True}],
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("services.essay_service.supabase_admin", fake):
        r = _client().post(f"/admin/writing/essays/{_ESSAY_ID}/review-start", headers=_ADMIN_AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["admin_review_started_at"]

    # Re-saving an already-reviewed essay ignores review_active_seconds and never overwrites started_at.
    runtime_flags.clear_cache()
    db_reviewed = _EssayDetailDB(
        essay=_sample_essay_row(status="reviewed", sitting_id="sit-1", started_at="2026-12-06T01:00:00+00:00"),
        current_fb=_sample_feedback_row(source="composed", version=2),
        blind_flag=True,
    )
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db_reviewed), \
         patch.object(essay_service, "supabase_admin", db_reviewed), \
         patch.object(runtime_flags, "supabase_admin", db_reviewed), \
         patch("services.essay_service.upsert_composed_version", return_value=2), \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"), \
         patch("services.mock_review_workflow.record_writing_review_timing") as mock_timing:
        r_resave = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=12",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r_resave.status_code == 200
    assert "review_active_seconds" not in r_resave.json()
    mock_timing.assert_not_called()
    essay_update = next(p for tbl, p in db_reviewed.updates if tbl == "writing_essays")
    assert "admin_review_started_at" not in essay_update


def test_patch_feedback_records_active_seconds_when_started_at_was_null():
    fake = _fake_supabase(status="graded")
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.get_essay_review_meta", return_value={"status": "graded", "sitting_id": None, "admin_review_started_at": None}), \
         patch("services.essay_service.upsert_composed_version", return_value=2) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay") as mock_sync, \
         patch("services.mock_review_workflow.record_writing_review_timing") as mock_timing:
        r = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?review_active_seconds=420",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert r.status_code == 200, r.text
    prov = mock_upsert.call_args.kwargs["provenance"]
    assert r.json() == {
        "essay_id": _ESSAY_ID,
        "status": "reviewed",
        "is_manually_edited": True,
        "current_version": 2,
        "current_revision": prov["edited_at"],
        "review_active_seconds": 420,
        "review_minutes": 7.0,
    }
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


def test_blind_trial_fails_closed_when_runtime_flags_lookup_errors_within_cutoff(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    class _FailingFlagDB(_EssayDetailDB):
        def table(self, name: str):
            if name == "runtime_flags":
                class _FailQ:
                    def select(self, *a, **k): return self
                    def eq(self, *a, **k): return self
                    def limit(self, *a, **k): return self
                    def execute(self):
                        raise RuntimeError("runtime_flags query failed")
                return _FailQ()
            return super().table(name)

    runtime_flags.clear_cache()
    db = _FailingFlagDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(),
        blind_flag=True,
    )
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", db), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        r_get = _client().get(f"/admin/writing/essays/{_ESSAY_ID}", headers=_ADMIN_AUTH)
        assert r_get.status_code == 200
        body = r_get.json()
        assert body["blind_grading_active"] is True
        assert body["feedback"]["overall_band_score"] is None
        r_patch = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            json=body["feedback"]["feedback_json"],
            headers=_ADMIN_AUTH,
        )
    assert r_patch.status_code == 422
    assert r_patch.json()["detail"]["error_code"] == "blind_scores_required"

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", None)
    with patch.object(runtime_flags, "supabase_admin", db):
        assert essay_service.is_mock_blind_trial_active() is False


def test_instructor_versions_and_compose_blocked_while_blind_grading_active(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")

    class _VersionsDB(_EssayDetailDB):
        def table(self, name: str):
            parent = super().table(name)
            if name == "writing_essays":
                row = deepcopy(self._essay)
                row["current_version"] = 2
                class _VQ:
                    def select(self, *a, **k): return self
                    def eq(self, *a, **k): return self
                    def is_(self, *a, **k): return self
                    def limit(self, *a, **k): return self
                    def execute(self):
                        return MagicMock(data=[deepcopy(row)])
                return _VQ()
            if name == "writing_feedback":
                class _FBQ:
                    def select(self, *a, **k): return self
                    def eq(self, *a, **k): return self
                    def in_(self, *a, **k): return self
                    def limit(self, *a, **k): return self
                    def execute(self):
                        fb1 = _sample_feedback_row(source="ai_pro", version=1)
                        fb1["parent_version"] = None
                        fb2 = _sample_feedback_row(source="ai_pro", version=2)
                        fb2["parent_version"] = 1
                        return MagicMock(data=[fb1, fb2])
                return _FBQ()
            return parent

    db_graded = _VersionsDB(
        essay=_sample_essay_row(status="graded", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(),
        blind_flag=True,
    )
    with patch("routers.instructor._me", new=AsyncMock(return_value="inst-1")), \
         patch("routers.instructor.assert_essay_owned"), \
         patch.object(essay_service, "supabase_admin", db_graded), \
         patch.object(runtime_flags, "supabase_admin", db_graded), \
         patch.object(essay_service, "upsert_composed_version") as mock_upsert:
        r_ver = _client().get(f"/instructor/essays/{_ESSAY_ID}/versions", headers=_ADMIN_AUTH)
        r_cmp = _client().post(
            f"/instructor/essays/{_ESSAY_ID}/compose",
            json={
                "base_version": 2,
                "mainCriterion": 2,
                "coherenceCohesion": 2,
                "lexicalResource": 2,
                "grammaticalRange": 1,
            },
            headers=_ADMIN_AUTH,
        )
    assert r_ver.status_code == 409
    assert r_ver.json()["detail"]["error_code"] == "blind_grading_active"
    assert r_cmp.status_code == 409
    assert r_cmp.json()["detail"]["error_code"] == "blind_grading_active"
    mock_upsert.assert_not_called()

    db_reviewed = _VersionsDB(
        essay=_sample_essay_row(status="reviewed", sitting_id="sit-1"),
        current_fb=_sample_feedback_row(source="composed", version=2),
        blind_flag=True,
    )
    with patch("routers.instructor._me", new=AsyncMock(return_value="inst-1")), \
         patch("routers.instructor.assert_essay_owned"), \
         patch.object(essay_service, "supabase_admin", db_reviewed), \
         patch.object(runtime_flags, "supabase_admin", db_reviewed):
        r_ok = _client().get(f"/instructor/essays/{_ESSAY_ID}/versions", headers=_ADMIN_AUTH)
    assert r_ok.status_code == 200
    assert len(r_ok.json()["versions"]) == 2


def test_student_summary_masks_unreviewed_mock_bands_across_admin_and_instructor(monkeypatch):
    from config import settings
    from services import essay_service, runtime_flags

    runtime_flags.clear_cache()
    monkeypatch.setattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", "2099-01-01T00:00:00+00:00")

    essay_rows = [
        {
            "id": "e-blind",
            "student_id": _STUDENT_ID,
            "status": "graded",
            "is_flagged": False,
            "task_type": "task2",
            "sitting_id": "sit-1",
            "is_self_practice": False,
            "self_practice_committed": True,
            "created_at": "2026-12-06T03:00:00+00:00",
            "delivered_at": None,
            "regrade_count": 0,
            "last_regraded_at": None,
            "writing_feedback": [{"overall_band_score": 8.0}],
        },
        {
            "id": "e-reviewed",
            "student_id": _STUDENT_ID,
            "status": "reviewed",
            "is_flagged": False,
            "task_type": "task1_academic",
            "sitting_id": "sit-2",
            "is_self_practice": False,
            "self_practice_committed": True,
            "created_at": "2026-12-06T02:00:00+00:00",
            "delivered_at": None,
            "regrade_count": 0,
            "last_regraded_at": None,
            "writing_feedback": [{"overall_band_score": 7.0}],
        },
        {
            "id": "e-reg",
            "student_id": _STUDENT_ID,
            "status": "delivered",
            "is_flagged": False,
            "task_type": "task2",
            "sitting_id": None,
            "is_self_practice": True,
            "self_practice_committed": True,
            "created_at": "2026-12-06T01:00:00+00:00",
            "delivered_at": "2026-12-06T01:30:00+00:00",
            "regrade_count": 0,
            "last_regraded_at": None,
            "writing_feedback": [{"overall_band_score": 6.0}],
        },
        *[
            {
                "id": f"e-extra-{i}",
                "student_id": _STUDENT_ID,
                "status": "delivered",
                "is_flagged": False,
                "task_type": "task2",
                "sitting_id": None,
                "is_self_practice": True,
                "self_practice_committed": True,
                "created_at": f"2026-12-05T0{i}:00:00+00:00",
                "delivered_at": f"2026-12-05T0{i}:30:00+00:00",
                "regrade_count": 0,
                "last_regraded_at": None,
                "writing_feedback": [{"overall_band_score": 5.5}],
            }
            for i in range(1, 5)
        ],
        {
            "id": "e-blind-tail",
            "student_id": _STUDENT_ID,
            "status": "graded",
            "is_flagged": False,
            "task_type": "task2",
            "sitting_id": "sit-3",
            "is_self_practice": False,
            "self_practice_committed": True,
            "created_at": "2026-12-05T00:00:00+00:00",
            "delivered_at": None,
            "regrade_count": 0,
            "last_regraded_at": None,
            "writing_feedback": [{"overall_band_score": 8.5}],
        },
    ]

    class _SummaryDB:
        def table(self, name: str):
            class _Q:
                def select(self, *a, **k): return self
                def eq(self, *a, **k): return self
                def is_(self, *a, **k): return self
                def order(self, *a, **k): return self
                def limit(self, *a, **k): return self
                def execute(self):
                    if name == "students":
                        return MagicMock(data=[{
                            "id": _STUDENT_ID,
                            "student_code": "S1",
                            "full_name": "Hoc vien",
                            "target_band": 7.0,
                            "current_band_estimate": 6.0,
                            "target_date": None,
                            "persona_notes": None,
                            "flag_count": 0,
                            "is_under_review": False,
                            "last_flagged_at": None,
                        }])
                    if name == "writing_essays":
                        return MagicMock(data=deepcopy(essay_rows))
                    if name == "writing_assignments":
                        return MagicMock(data=[])
                    if name == "runtime_flags":
                        return MagicMock(data=[{"enabled": True}])
                    return MagicMock(data=[])
            return _Q()

    db = _SummaryDB()
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.instructor._me", new=AsyncMock(return_value="inst-1")), \
         patch("routers.instructor.instructor_db", return_value=db), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(runtime_flags, "supabase_admin", db):
        r_adm = _client().get(f"/admin/writing/students/{_STUDENT_ID}/summary", headers=_ADMIN_AUTH)
        r_ins = _client().get(f"/instructor/students/{_STUDENT_ID}/summary", headers=_ADMIN_AUTH)

    for res in (r_adm, r_ins):
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["stats"]["total_essays"] == 8
        # Last 5 valid (skipping blind mock rows): 7.0 + 6.0 + 5.5 + 5.5 + 5.5 = 29.5 -> 5.9
        assert body["stats"]["average_band_last5"] == 5.9
        assert body["stats"]["valid_band_sample"] == 5
        by_id = {row["id"]: row for row in body["recent_essays"]}
        assert by_id["e-blind"]["writing_feedback"] == []
        assert by_id["e-blind-tail"]["writing_feedback"] == []
        assert by_id["e-reviewed"]["writing_feedback"] == [{"overall_band_score": 7.0}]
        assert by_id["e-reg"]["writing_feedback"] == [{"overall_band_score": 6.0}]
