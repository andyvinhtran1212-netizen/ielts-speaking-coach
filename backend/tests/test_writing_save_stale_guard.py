"""Tests for WRITING-SAVE-STALE-GUARD-1 (D-241)."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

_ADMIN_AUTH = {"Authorization": "Bearer fake.admin.jwt"}
_ADMIN_USER = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
_ESSAY_ID = "00000000-0000-0000-0000-000000000002"


def _client() -> TestClient:
    from main import app
    return TestClient(app)


def _valid_feedback_edits() -> dict:
    return {
        "overallBandScore": 7.0,
        "overallBandScoreSummary": "Edited summary.",
        "keyTakeaways": {"strengths": ["s"], "areasForImprovement": ["a"]},
        "criteriaFeedback": {
            "mainCriterion":     {"title": "Task Response",        "explanation": "x", "feedback": "y", "bandScore": 7},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "x", "feedback": "y", "bandScore": 7},
            "lexicalResource":   {"title": "Lexical Resource",     "explanation": "x", "feedback": "y", "bandScore": 7},
            "grammaticalRange":  {"title": "Grammatical Range",    "explanation": "x", "feedback": "y", "bandScore": 7},
        },
        "mistakeAnalysis": [],
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Natural"},
        "improvedEssay": "Improved.",
    }


def _fake_db(*, status: str = "graded", current_version: int | None = 2):
    fake = MagicMock()
    select_calls: list[str] = []
    tables_called: list[str] = []

    def _table(name: str):
        tables_called.append(name)
        tbl = MagicMock()
        if name == "writing_essays":
            def _select(cols: str):
                select_calls.append(cols)
                chain = MagicMock()
                chain.eq.return_value.is_.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{
                        "id": _ESSAY_ID,
                        "status": status,
                        "sitting_id": None,
                        "admin_review_started_at": None,
                        "current_version": current_version,
                        "self_practice_committed": True,
                    }]
                )
                return chain

            tbl.select.side_effect = _select
            tbl.update.return_value.eq.return_value.execute.return_value = MagicMock(
                data=[{"id": _ESSAY_ID, "status": "reviewed", "is_manually_edited": True}]
            )
        elif name == "writing_feedback_current":
            tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                data=[{"feedback_json": {**_valid_feedback_edits(), "overallBandScoreSummary": "Older."}}]
            )
        return tbl

    fake.table.side_effect = _table
    fake._select_calls = select_calls
    fake._tables_called = tables_called
    return fake


def test_get_essay_review_meta_selects_current_version_including_fallback():
    from services import essay_service

    # Primary query includes current_version and executes a single read
    db_ok = _fake_db(status="reviewed", current_version=3)
    meta = essay_service.get_essay_review_meta(_ESSAY_ID, db=db_ok)
    assert meta["current_version"] == 3
    assert len(db_ok._select_calls) == 1
    assert "current_version" in db_ok._select_calls[0]
    assert "self_practice_committed" in db_ok._select_calls[0]

    # Fallback when self_practice_committed column is missing still selects current_version
    fallback_selects: list[str] = []

    class _FallbackDB:
        def table(self, _name: str):
            outer = self
            class _Chain:
                def select(self, cols: str):
                    fallback_selects.append(cols)
                    self._cols = cols
                    return self
                def eq(self, *_a): return self
                def is_(self, *_a): return self
                def limit(self, *_a): return self
                def execute(self):
                    if "self_practice_committed" in self._cols:
                        raise RuntimeError("column self_practice_committed does not exist")
                    return MagicMock(data=[{
                        "id": _ESSAY_ID,
                        "status": "graded",
                        "sitting_id": None,
                        "admin_review_started_at": None,
                        "current_version": 2,
                    }])
            return _Chain()

    meta_fb = essay_service.get_essay_review_meta(_ESSAY_ID, db=_FallbackDB())
    assert meta_fb["current_version"] == 2
    assert len(fallback_selects) == 2
    assert all("current_version" in cols for cols in fallback_selects)


def test_patch_feedback_base_version_match_succeeds():
    fake = _fake_db(status="graded", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version", return_value=3) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=2",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 200, res.text
    mock_upsert.assert_called_once()


def test_patch_feedback_stale_base_version_returns_409_without_upsert_or_status_change():
    fake = _fake_db(status="reviewed", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert:
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=1",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 409, res.text
    detail = res.json()["detail"]
    assert detail["error_code"] == "stale_version"
    assert detail["current_version"] == 2
    assert isinstance(detail["message"], str) and detail["message"]
    mock_upsert.assert_not_called()
    # Check happens BEFORE reading writing_feedback_current and BEFORE updating writing_essays
    assert "writing_feedback_current" not in fake._tables_called
    assert fake.table.return_value.update.call_count == 0


def test_patch_feedback_checks_status_before_base_version():
    fake = _fake_db(status="delivered", current_version=2)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version") as mock_upsert:
        res = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=1",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res.status_code == 409
    assert isinstance(res.json()["detail"], str)
    assert "delivered" in res.json()["detail"]
    mock_upsert.assert_not_called()


def test_patch_feedback_omitted_base_version_runs_as_before_and_zero_is_422():
    fake = _fake_db(status="graded", current_version=5)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value=_ADMIN_USER)), \
         patch("routers.admin_writing.supabase_admin", fake), \
         patch("services.essay_service.upsert_composed_version", return_value=6) as mock_upsert, \
         patch("services.mock_review_workflow.sync_writing_band_for_essay"):
        res_ok = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
        res_bad = _client().patch(
            f"/admin/writing/essays/{_ESSAY_ID}/feedback?base_version=0",
            json=_valid_feedback_edits(),
            headers=_ADMIN_AUTH,
        )
    assert res_ok.status_code == 200
    assert mock_upsert.call_count == 1
    assert res_bad.status_code == 422
