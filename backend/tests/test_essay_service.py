"""Tests for services.essay_service (Sprint W2 Phase 2).

Service-level coverage for ETA lookup, helpers, and the BG grader's
success/failure paths. supabase_admin and the Gemini grader are both
mocked — no DB IO, no network IO. Router-level wiring is covered in
test_admin_writing.py.
"""

from __future__ import annotations

from typing import Optional
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from models.writing_feedback import WritingFeedback
from services.writing_feedback_grounding import UngroundedWritingFeedbackError
from services import essay_service
from services.gemini_writing_grader import (
    AISafetyBlockError,
    APIRetryFailedError,
)


_ADMIN_ID = "00000000-0000-0000-0000-00000000aaaa"
_STUDENT_ID = "00000000-0000-0000-0000-000000000001"
_USER_ID = "00000000-0000-0000-0000-000000000010"
_ESSAY_ID = "00000000-0000-0000-0000-000000000002"
_JOB_ID = "00000000-0000-0000-0000-000000000003"


# ── ETA lookup ───────────────────────────────────────────────────────

@pytest.mark.parametrize("level,model,expected", [
    (1, "gemini-2.5-flash", 15),
    (3, "gemini-2.5-pro",   45),
    (5, "gemini-2.5-pro",   90),
    # Unmapped combos fall back to default
    (2, "gemini-2.5-pro",   60),
    (4, "gemini-2.5-flash", 60),
])
def test_estimate_eta_seconds(level, model, expected):
    assert essay_service.estimate_eta_seconds(
        analysis_level=level, selected_model=model,
    ) == expected


# ── Level-aware default model (P1-A) ─────────────────────────────────

@pytest.mark.parametrize("model", ["gemini-3.8-flash", "gemini-3.5-flash"])
def test_default_grading_model_level_aware(monkeypatch, model):
    """L1–L3 follow the configured Flash model, including rollback; L4–L5 stay Pro."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_LEVEL_AWARE_MODEL", True)
    monkeypatch.setattr(settings, "WRITING_FLASH_MAX_LEVEL", 3)
    monkeypatch.setattr(settings, "WRITING_FLASH_MODEL", model)
    for level in (1, 2, 3):
        assert essay_service.default_grading_model(level) == model
    assert essay_service.default_grading_model(4) == "gemini-2.5-pro"
    assert essay_service.default_grading_model(5) == "gemini-2.5-pro"


def test_writing_flash_default_is_owner_approved_38():
    from config import Settings
    assert Settings.model_fields["WRITING_FLASH_MODEL"].default == "gemini-3.8-flash"


def test_default_grading_model_flag_off_always_pro(monkeypatch):
    """Flag off → every level reverts to Pro (instant kill-switch)."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_LEVEL_AWARE_MODEL", False)
    for lvl in (1, 2, 3, 4, 5):
        assert essay_service.default_grading_model(lvl) == "gemini-2.5-pro"


# ── Word count helper ────────────────────────────────────────────────

def test_word_count_simple():
    assert essay_service._word_count("hello world this is a test") == 6


def test_word_count_handles_extra_whitespace():
    assert essay_service._word_count("  hello   world  ") == 2


def test_word_count_empty():
    assert essay_service._word_count("") == 0


# ── Supabase chain stub helper ───────────────────────────────────────

class _FakeSupabase:
    """Stub mimicking the Supabase fluent client.

    Records every (table, op, payload, filters) tuple so tests can assert
    the exact sequence of writes. Configurable per-table responses.
    """

    def __init__(self, responses: dict | None = None) -> None:
        # responses: {("table", "op"): list_of_data}, defaults to []
        self.responses = responses or {}
        self.calls: list[dict] = []

    def table(self, name: str) -> "_FakeQuery":
        if name == "writing_feedback_current":   # GV-1a: view == base for single-version test data
            name = "writing_feedback"
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict) -> "_FakeRpc":
        return _FakeRpc(self, name, params)


class _FakeRpc:
    def __init__(self, parent: _FakeSupabase, name: str, params: dict) -> None:
        self._parent = parent
        self._name = name
        self._params = params

    def execute(self):
        data = self._parent.responses.get((self._name, "rpc"))
        self._parent.calls.append({
            "table": self._name, "op": "rpc", "payload": self._params,
            "filters": [], "select": None,
        })
        return MagicMock(data=data)


class _FakeQuery:
    def __init__(self, parent: _FakeSupabase, table: str) -> None:
        self._parent = parent
        self._table = table
        self._op: Optional[str] = None  # type: ignore[name-defined]
        self._payload = None
        self._filters: list[tuple] = []
        self._select: Optional[str] = None  # type: ignore[name-defined]

    # Mutations
    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def select(self, cols, **kwargs):
        self._op = "select"
        self._select = cols
        self._select_options = kwargs
        return self

    # Filters & ordering (no-ops for assertions, recorded only)
    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is_", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in_", col, list(vals)))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    @property
    def not_(self):
        return self

    def ilike(self, col, val):
        self._filters.append(("ilike", col, val))
        return self

    def order(self, *a, **kw):
        return self

    def limit(self, *a, **kw):
        return self

    def range(self, *a, **kw):
        self._range = a
        return self

    def execute(self):
        key = (self._table, self._op)
        data = self._parent.responses.get(key, [])
        self._parent.calls.append({
            "table":    self._table,
            "op":       self._op,
            "payload":  self._payload,
            "filters":  list(self._filters),
            "select":   self._select,
        })
        return MagicMock(data=data, count=len(data))


# ── create_essay_with_job ────────────────────────────────────────────

def _valid_create_data() -> dict:
    return {
        "student_id":      _STUDENT_ID,
        "task_type":       "task2",
        "prompt_text":     "Some prompt",
        "essay_text":      "This is a sample essay for testing the word count logic.",
        "analysis_level":  3,
        "form_of_address": "em",
        "selected_model":  "gemini-2.5-pro",
    }


def test_create_essay_with_job_happy_path():
    fake = _FakeSupabase(responses={
        ("students", "select"): [{"id": _STUDENT_ID}],
        ("writing_essays", "insert"): [{"id": _ESSAY_ID}],
        ("writing_jobs", "insert"):   [{"id": _JOB_ID}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.create_essay_with_job(
            data=_valid_create_data(), admin_id=_ADMIN_ID,
        )

    assert out == {"essay_id": _ESSAY_ID, "job_id": _JOB_ID, "eta_seconds": 45}
    # Verify the essay payload carries derived word_count + admin id
    essay_insert = next(c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "insert")
    assert essay_insert["payload"]["submitted_by_admin"] == _ADMIN_ID
    assert essay_insert["payload"]["word_count"] > 0
    assert essay_insert["payload"]["status"] == "pending"


def test_create_essay_with_job_404s_when_student_missing():
    fake = _FakeSupabase(responses={("students", "select"): []})
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.create_essay_with_job(
                data=_valid_create_data(), admin_id=_ADMIN_ID,
            )
    assert exc.value.status_code == 404


def test_create_essay_rolls_back_essay_when_job_insert_returns_no_rows():
    fake = _FakeSupabase(responses={
        ("students", "select"):       [{"id": _STUDENT_ID}],
        ("writing_essays", "insert"): [{"id": _ESSAY_ID}],
        # writing_jobs.insert returns empty → rollback path
        ("writing_jobs", "insert"):   [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.create_essay_with_job(
                data=_valid_create_data(), admin_id=_ADMIN_ID,
            )
    assert exc.value.status_code == 500
    # Rollback issued a delete on writing_essays
    deletes = [c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "delete"]
    assert len(deletes) == 1
    assert ("eq", "id", _ESSAY_ID) in deletes[0]["filters"]


# ── _bg_grade_essay ──────────────────────────────────────────────────

def _valid_feedback_obj() -> WritingFeedback:
    return WritingFeedback(
        overallBandScore=6.5,
        overallBandScoreSummary="OK",
        keyTakeaways={"strengths": ["s"], "areasForImprovement": ["a"]},
        criteriaFeedback={
            "mainCriterion":     {"title": "Task Response", "explanation": "...", "feedback": "...", "bandScore": 6},
            "coherenceCohesion": {"title": "Coherence",     "explanation": "...", "feedback": "...", "bandScore": 6},
            "lexicalResource":   {"title": "Lexical",       "explanation": "...", "feedback": "...", "bandScore": 7},
            "grammaticalRange":  {"title": "Grammar",       "explanation": "...", "feedback": "...", "bandScore": 6},
        },
        mistakeAnalysis=[],
        aiContentAnalysis={"likelihood": 5, "explanation": "Natural"},
        improvedEssay="Improved.",
    )


def _bg_essay_responses() -> dict:
    # student_id added in Phase 1.5a so _bg_grade_essay can fetch
    # recurring-patterns history before constructing GraderConfig.
    return {
        ("students", "select"): [{"user_id": _USER_ID}],
        ("writing_essays", "select"): [{
            "task_type":       "task2",
            "prompt_text":     "P",
            "essay_text":      "E",
            "analysis_level":  3,
            "form_of_address": "em",
            "selected_model":  "gemini-2.5-pro",
            "student_id":      _STUDENT_ID,
        }],
    }


@pytest.mark.asyncio
async def test_bg_grade_essay_does_not_fallback_to_new_chart_for_historical_snapshot():
    responses = _bg_essay_responses()
    responses[("writing_essays", "select")][0].update({
        "task_type": "task1_academic",
        "prompt_image_url": "https://old/chart-a.png",
        "prompt_image_analysis": None,
    })
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(), model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )

    fake_grader.grade_essay = fake_grade
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory", return_value=None), \
         patch.object(essay_service, "get_sentence_structure_history", return_value=None), \
         patch.object(essay_service, "current_prompt_image_for_essay",
                      return_value="https://new/chart-b.png") as fallback:
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert captured["config"].prompt_image_url == "https://old/chart-a.png"
    assert captured["config"].prompt_image_url_fallback is None
    fallback.assert_not_called()


@pytest.mark.asyncio
async def test_bg_grade_essay_happy_path_writes_feedback_and_marks_graded():
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()
    observed = []

    async def observe(essay_id):
        writes = [call for call in fake.calls if call["op"] == "update"]
        assert any(call["table"] == "writing_essays" and "current_version" in call["payload"] for call in writes)
        assert any(call["table"] == "writing_jobs" and call["payload"].get("status") == "completed" for call in writes)
        observed.append(essay_id)

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=3000,
            tokens_output=2000,
            cost_usd=0.025,
            grading_duration_ms=5000,
            prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "observe_writing_background", side_effect=observe), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert observed == [_ESSAY_ID]

    ops = [(c["table"], c["op"]) for c in fake.calls]
    assert ("writing_jobs",     "update") in ops    # → running
    assert ("writing_essays",   "update") in ops    # → grading
    assert ("writing_feedback", "insert") in ops
    # Final updates set status=graded / completed. GV-1b appends a separate
    # writing_essays update {current_version: …} AFTER the status flip (advance
    # LAST), so target the graded update specifically rather than [-1].
    graded_essay = [c for c in fake.calls if c["table"] == "writing_essays"
                    and c["op"] == "update" and c["payload"].get("status") == "graded"][-1]
    assert graded_essay["payload"]["status"] == "graded"
    assert "error_message" in graded_essay["payload"]
    assert graded_essay["payload"]["error_message"] is None
    cv_update = [c for c in fake.calls if c["table"] == "writing_essays"
                 and c["op"] == "update" and "current_version" in c["payload"]]
    assert cv_update, "GV-1b must advance current_version after grading"
    final_job = [c for c in fake.calls if c["table"] == "writing_jobs" and c["op"] == "update"][-1]
    assert final_job["payload"]["status"] == "completed"

    # Feedback row carries the per-criterion bands
    fb_insert = next(c for c in fake.calls if c["table"] == "writing_feedback" and c["op"] == "insert")
    assert fb_insert["payload"]["overall_band_score"] == 6.5
    assert fb_insert["payload"]["band_lexical_resource"] == 7.0
    assert fb_insert["payload"]["model_used"] == "gemini-2.5-pro"


@pytest.mark.asyncio
async def test_bg_grade_essay_safety_block_marks_failed():
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        raise AISafetyBlockError("blocked")
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    final_essay = [c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "update"][-1]
    assert final_essay["payload"]["status"] == "failed"
    assert "AISafetyBlockError" in final_essay["payload"]["error_message"]
    final_job = [c for c in fake.calls if c["table"] == "writing_jobs" and c["op"] == "update"][-1]
    assert final_job["payload"]["status"] == "failed"


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [APIRetryFailedError("3 retries failed"), UngroundedWritingFeedbackError([("criteriaFeedback.lexicalResource.feedback", "subsidies")])])
async def test_bg_grade_essay_retry_failure_requeues_when_attempts_remain(monkeypatch, failure):
    """Sprint W-MM: a transient API failure on a non-final attempt REQUEUES
    (job→queued, schedule a re-run) instead of stranding the essay in 'failed'.
    The essay stays in-flight; no terminal failure is written."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 3)
    # Job read returns attempt_count 0 → this is attempt 1 of 3 → requeue.
    responses = _bg_essay_responses()
    responses[("writing_jobs", "select")] = [{"attempt_count": 0, "max_attempts": 3, "status": "running"}]
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()

    async def fake_grade(_config):
        raise failure
    fake_grader.grade_essay = fake_grade

    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "_schedule_requeue", requeue), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    # Requeue was scheduled; essay was NOT marked failed.
    requeue.assert_called_once()
    essay_updates = [c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "update"]
    assert all(c["payload"].get("status") != "failed" for c in essay_updates)
    # Job was reset to 'queued' for the re-run.
    job_queued = [c for c in fake.calls if c["table"] == "writing_jobs"
                  and c["op"] == "update" and c["payload"].get("status") == "queued"]
    assert job_queued, "requeue must reset the job to 'queued'"
    # The failed attempt was recorded to error_log (per-attempt ledger).
    log_writes = [c for c in fake.calls if c["table"] == "writing_jobs"
                  and c["op"] == "update" and "error_log" in c["payload"]]
    assert log_writes, "the failed attempt must be appended to error_log"

    assert not [c for c in fake.calls if c["table"] == "writing_feedback" and c["op"] in {"insert", "update"}]
    assert log_writes[-1]["payload"]["error_log"][-1]["kind"] == type(failure).__name__


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [APIRetryFailedError("3 retries failed"), UngroundedWritingFeedbackError([("criteriaFeedback.lexicalResource.feedback", "subsidies")])])
async def test_bg_grade_essay_marks_failed_when_attempts_exhausted(monkeypatch, failure):
    """Sprint W-MM: on the FINAL attempt a hard failure is terminal — essay
    'failed' with an error_message so the admin UI stops showing 'đang chấm'."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 3)
    responses = _bg_essay_responses()
    responses[("writing_jobs", "select")] = [{"attempt_count": 2, "max_attempts": 3, "status": "running"}]
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()

    async def fake_grade(_config):
        raise failure
    fake_grader.grade_essay = fake_grade

    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "_schedule_requeue", requeue), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    requeue.assert_not_called()
    final_essay = [c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "update"][-1]
    assert final_essay["payload"]["status"] == "failed"
    assert type(failure).__name__ in final_essay["payload"]["error_message"]

    assert not [c for c in fake.calls if c["table"] == "writing_feedback" and c["op"] in {"insert", "update"}]


@pytest.mark.asyncio
async def test_bg_grade_essay_final_attempt_uses_fallback_model(monkeypatch):
    """Sprint W-MM: the final attempt switches to WRITING_FALLBACK_MODEL so a
    model/region-specific failure can still deliver a result. The grader is
    handed the fallback model, not the primary."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 3)
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", True)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-flash")
    responses = _bg_essay_responses()                                 # primary = gemini-2.5-pro
    responses[("writing_jobs", "select")] = [{"attempt_count": 2, "max_attempts": 3, "status": "running"}]  # → attempt 3
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(), model_used="gemini-2.5-flash",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert captured["config"].selected_model == "gemini-2.5-flash"   # fallback, not pro


@pytest.mark.asyncio
async def test_bg_grade_essay_persists_run_cost_and_model_provenance(monkeypatch):
    """PC-J164: the feedback row keeps the run total in cost_usd and records
    requested vs attempt vs serving model plus every provider call; the essay's
    selected_model (the request) is not rewritten."""
    from config import settings
    from models.writing_feedback import GradingResult
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 3)
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", True)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-flash")
    responses = _bg_essay_responses()                                 # primary = gemini-2.5-pro
    responses[("writing_jobs", "select")] = [{"attempt_count": 2, "max_attempts": 3, "status": "running"}]
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()
    attempts = [
        {"pass": "pass1", "provider": "anthropic", "model": "claude-sonnet-5-5",
         "status": "invalid_response", "error_code": "ungrounded_feedback",
         "input_tokens": 900, "output_tokens": 9000, "cost_usd": 0.132552, "served": False},
        {"pass": "pass1", "provider": "anthropic", "model": "claude-sonnet-5-5",
         "status": "success", "error_code": None,
         "input_tokens": 700, "output_tokens": 6000, "cost_usd": 0.086236, "served": True},
    ]

    async def fake_grade(_config):
        return GradingResult(
            feedback=_valid_feedback_obj(), model_used="claude-sonnet-5-5",
            tokens_input=700, tokens_output=6000, cost_usd=0.218788,
            grading_duration_ms=10, prompt_version="v2.3", grading_attempts=attempts,
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    row = next(c for c in fake.calls if c["table"] == "writing_feedback"
               and c["op"] == "insert")["payload"]
    assert row["model_used"] == "claude-sonnet-5-5"
    assert row["cost_usd"] == pytest.approx(0.218788)
    assert row["provenance"] == {
        "job_id": _JOB_ID,
        "requested_model": "gemini-2.5-pro",
        "attempt_model": "gemini-2.5-flash",
        "model_used": "claude-sonnet-5-5",
        "ai_attempt_count": 2,
        "rejected_attempt_count": 1,
        "ai_attempts": attempts,
    }
    assert not any(c["table"] == "writing_essays" and "selected_model" in c["payload"]
                   for c in fake.calls if c["op"] == "update")


def test_grading_provenance_flags_an_incomplete_run_cost():
    """PC-J218: cost_incomplete + unpriced_models are added only when the run
    total misses a billed call; ai_usage_logs stays the reconciliation source."""
    from models.writing_feedback import GradingResult

    def result(**extra):
        return GradingResult(
            feedback=_valid_feedback_obj(), model_used="gemini-x", cost_usd=0.002,
            grading_duration_ms=1, prompt_version="v2.3", **extra,
        )

    flagged = essay_service._grading_provenance(
        _JOB_ID, "gemini-x", "gemini-x",
        result(cost_incomplete=True, unpriced_models=["gemini-x"]))
    assert (flagged["cost_incomplete"], flagged["unpriced_models"]) == (True, ["gemini-x"])
    plain = essay_service._grading_provenance(_JOB_ID, "gemini-x", "gemini-x", result())
    assert "cost_incomplete" not in plain and "unpriced_models" not in plain


@pytest.mark.asyncio
async def test_bg_grade_essay_increments_attempt_counter(monkeypatch):
    """Sprint W-MM: each BG run bumps writing_jobs.attempt_count (per-essay retry
    ledger). A job previously at attempt 1 runs as attempt 2."""
    responses = _bg_essay_responses()
    responses[("writing_jobs", "select")] = [{"attempt_count": 1, "max_attempts": 3, "status": "running"}]
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(), model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    running = [c for c in fake.calls if c["table"] == "writing_jobs"
               and c["op"] == "update" and "attempt_count" in c["payload"]][0]
    assert running["payload"]["attempt_count"] == 2     # was 1 → now 2


# ── Phase 1.5a: history wiring ───────────────────────────────────────


@pytest.mark.asyncio
async def test_bg_grade_essay_passes_recurring_patterns_to_grader():
    """Phase 1.5a: when the student has ≥5 essays, _bg_grade_essay must
    inject the patterns dict into GraderConfig.history so the grader's
    _build_user_prompt can format it into the Gemini prompt."""
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    patterns = {
        "essays_analyzed": 5,
        "patterns": [
            {"mistakeType": "Grammar - Article", "count": 7,
             "examples": ["the others"], "criterion": "GRA"},
        ],
    }

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns",
                      return_value=patterns) as mock_history, \
         patch.object(essay_service, "get_band_trajectory",
                      return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    # Aggregator was called with the essay's student_id (proves student_id
    # was actually loaded from the row, not hardcoded).
    mock_history.assert_called_once_with(_STUDENT_ID)
    # GraderConfig carries the patterns dict on its `history` field, so
    # the grader's prompt builder can format it into the user message.
    assert captured["config"].history == patterns
    assert captured["config"].usage_user_id == _USER_ID
    assert captured["config"].usage_student_id == _STUDENT_ID


@pytest.mark.asyncio
async def test_bg_grade_essay_passes_authoritative_word_count_to_grader():
    """Bug-2 fix: _bg_grade_essay computes the deterministic body word count
    and puts it on GraderConfig.word_count, so the grader applies Rule 2 caps
    to the real number instead of the LLM's self-count."""
    responses = {
        ("writing_essays", "select"): [{
            "task_type":       "task2",
            "prompt_text":     "P",
            "essay_text":      "one two three four five six seven",   # 7 words
            "analysis_level":  3,
            "form_of_address": "em",
            "selected_model":  "gemini-2.5-pro",
            "student_id":      _STUDENT_ID,
        }],
    }
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert captured["config"].word_count == 7
    assert captured["config"].word_count == essay_service._word_count(
        "one two three four five six seven"
    )


@pytest.mark.asyncio
async def test_bg_grade_essay_history_none_when_student_below_threshold():
    """New students (<5 essays) ⇒ aggregators return None ⇒ GraderConfig
    .history AND .trajectory both stay None so prompt is unchanged
    from Phase-1 behaviour."""
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns",
                      return_value=None), \
         patch.object(essay_service, "get_band_trajectory",
                      return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert captured["config"].history    is None
    assert captured["config"].trajectory is None


# ── Phase 1.5b: trajectory wiring ────────────────────────────────────


@pytest.mark.asyncio
async def test_bg_grade_essay_passes_band_trajectory_to_grader():
    """Phase 1.5b: trajectory aggregator must be called with the same
    student_id that fed the patterns aggregator, and its result must
    flow through to GraderConfig.trajectory so _build_user_prompt
    can format it into the Gemini prompt."""
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()
    captured: dict = {}

    async def fake_grade(config):
        captured["config"] = config
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    trajectory = {
        "essays_analyzed":    5,
        "average_last_5":     6.5,
        "trend":              "improving",
        "trend_delta":        0.5,
        "criteria_breakdown": [
            {"criterion": "Task Response", "average": 7.0, "trend": "improving"},
        ],
    }

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns",
                      return_value=None), \
         patch.object(essay_service, "get_band_trajectory",
                      return_value=trajectory) as mock_traj:
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    mock_traj.assert_called_once_with(_STUDENT_ID)
    assert captured["config"].trajectory == trajectory


# ── Sprint 2.7d.1 — Instructor tier post-grading hook ────────────────


@pytest.mark.asyncio
async def test_bg_grade_essay_instructor_tier_creates_review_row():
    """When grading_tier=instructor, _bg_grade_essay must call
    instructor_workflow.create_review(essay_id) AFTER the feedback
    row is persisted. Idempotency + error-tolerance live in the
    workflow service; this test pins the call site."""
    from models.writing_feedback import GradingTier

    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=3000, tokens_output=2000,
            cost_usd=0.025, grading_duration_ms=5000,
            prompt_version="v2.1-instructor-pending",
            grading_tier=GradingTier.INSTRUCTOR,
            tier_metadata={},
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None), \
         patch("services.instructor_workflow.create_review") as mock_create_review:
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    mock_create_review.assert_called_once()
    # Called with the essay UUID (passed as a UUID object, not str).
    called_arg = mock_create_review.call_args[0][0]
    assert str(called_arg) == _ESSAY_ID


@pytest.mark.asyncio
async def test_bg_grade_essay_standard_tier_does_not_create_review_row():
    """Pin: only Instructor tier triggers the queue creation. A
    Standard-tier grading must not touch the instructor_reviews table."""
    from models.writing_feedback import GradingTier

    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=100, tokens_output=100,
            cost_usd=0.001, grading_duration_ms=3000,
            prompt_version="v2.1",
            grading_tier=GradingTier.STANDARD,
            tier_metadata={},
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None), \
         patch("services.instructor_workflow.create_review") as mock_create_review:
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    mock_create_review.assert_not_called()


@pytest.mark.asyncio
async def test_bg_grade_essay_instructor_review_creation_failure_does_not_fail_grading():
    """If create_review raises (DB hiccup), the grading must still
    succeed — the feedback row is already persisted, the queue row
    is recoverable. Pin so a future change that propagates the
    exception (and loses the AI grade) surfaces here."""
    from models.writing_feedback import GradingTier

    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=100, tokens_output=100,
            cost_usd=0.001, grading_duration_ms=3000,
            prompt_version="v2.1-instructor-pending",
            grading_tier=GradingTier.INSTRUCTOR,
            tier_metadata={},
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None), \
         patch("services.instructor_workflow.create_review",
               side_effect=RuntimeError("simulated DB hiccup")):
        # Must NOT raise — grading completes, queue row create is
        # logged-and-swallowed.
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    # Feedback row still inserted, essay still marked graded. (GV-1b appends a
    # current_version advance after the status flip → target the graded update.)
    ops = [(c["table"], c["op"]) for c in fake.calls]
    assert ("writing_feedback", "insert") in ops
    graded_essay = [c for c in fake.calls if c["table"] == "writing_essays"
                    and c["op"] == "update" and c["payload"].get("status") == "graded"][-1]
    assert graded_essay["payload"]["status"] == "graded"


# ── Read paths ───────────────────────────────────────────────────────

def test_list_essays_rejects_invalid_status():
    with pytest.raises(HTTPException) as exc:
        essay_service.list_essays(status="banana")
    assert exc.value.status_code == 400


def test_get_essay_with_feedback_404_when_missing():
    fake = _FakeSupabase(responses={("writing_essays", "select"): []})
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert exc.value.status_code == 404


def test_get_essay_status_returns_eta_for_pending():
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [{
            "id":               _ESSAY_ID,
            "status":           "pending",
            "error_message":    None,
            "analysis_level":   5,
            "selected_model":   "gemini-2.5-pro",
            "created_at":       "2026-05-01T00:00:00Z",
        }],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_status(_ESSAY_ID)
    assert out["status"] == "pending"
    assert out["eta_seconds"] == 90  # L5+pro → 90s
    assert out["error_message"] is None
    # No job row → retry ledger defaults (Sprint W-MM).
    assert out["attempt_count"] == 0
    assert out["attempt_failures"] == 0
    assert out["last_failure"] is None


def test_get_essay_status_includes_retry_ledger():
    """Sprint W-MM: the status payload surfaces the grading-job retry ledger
    (attempt_count / failures / last failure) so the admin status page can show
    'đã thử lại N lần' and which model failed."""
    failure = {"attempt": 1, "model": "gemini-2.5-pro", "kind": "StuckTimeout",
               "message": "...", "at": "2026-06-29T15:29:00Z"}
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [{
            "id":             _ESSAY_ID,
            "status":         "grading",
            "error_message":  None,
            "analysis_level": 4,
            "selected_model": "gemini-2.5-pro",
            "grading_tier":   "standard",
            "created_at":     "2026-06-29T00:00:00Z",
        }],
        ("writing_jobs", "select"): [{
            "attempt_count": 2, "max_attempts": 3, "error_log": [failure],
        }],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_status(_ESSAY_ID)
    assert out["attempt_count"] == 2
    assert out["max_attempts"] == 3
    assert out["attempt_failures"] == 1
    assert out["last_failure"] == failure


# ── get_essay_render_context (W3 Phase 1) ────────────────────────────

def _valid_feedback_json() -> dict:
    return {
        "overallBandScore": 6.5,
        "overallBandScoreSummary": "OK",
        "keyTakeaways": {"strengths": ["s"], "areasForImprovement": ["a"]},
        "criteriaFeedback": {
            "mainCriterion":     {"title": "Task Response",       "explanation": "x", "feedback": "y", "bandScore": 6},
            "coherenceCohesion": {"title": "Coherence & Cohesion", "explanation": "x", "feedback": "y", "bandScore": 6},
            "lexicalResource":   {"title": "Lexical Resource",     "explanation": "x", "feedback": "y", "bandScore": 7},
            "grammaticalRange":  {"title": "Grammatical Range",    "explanation": "x", "feedback": "y", "bandScore": 6},
        },
        "mistakeAnalysis": [],
        "aiContentAnalysis": {"likelihood": 5, "explanation": "Natural"},
        "improvedEssay": "Improved.",
    }


def test_render_context_reads_current_version_feedback():
    """GV-1c: single source of truth = the CURRENT version (writing_feedback_current
    view). A human edit is a composed version, so the edited band lives in the
    current version's feedback_json — no admin_edits_json overlay."""
    edited = _valid_feedback_json()
    edited["overallBandScore"] = 7.5  # the composed (edited) current version
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [{
            "id":               _ESSAY_ID,
            "student_id":       _STUDENT_ID,
            "task_type":        "task2",
            "prompt_text":      "P",
            "essay_text":       "E",
            "status":           "reviewed",
        }],
        ("writing_feedback", "select"): [{"feedback_json": edited}],
        ("students", "select"): [{"student_code": "S001", "full_name": "Tran A"}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        ctx = essay_service.get_essay_render_context(_ESSAY_ID)

    assert ctx["feedback"].overallBandScore == 7.5  # current version's feedback
    assert ctx["student_name"] == "Tran A"
    assert ctx["student_code"] == "S001"


def test_render_context_falls_back_to_ai_feedback():
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [{
            "id":               _ESSAY_ID,
            "student_id":       _STUDENT_ID,
            "task_type":        "task2",
            "prompt_text":      "P",
            "essay_text":       "E",
            "admin_edits_json": None,  # no edits → use AI output
            "status":           "graded",
        }],
        ("writing_feedback", "select"): [{"feedback_json": _valid_feedback_json()}],
        ("students", "select"): [{"student_code": "S002", "full_name": "B"}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        ctx = essay_service.get_essay_render_context(_ESSAY_ID)

    assert ctx["feedback"].overallBandScore == 6.5  # AI output


def test_render_context_404_when_essay_missing():
    fake = _FakeSupabase(responses={("writing_essays", "select"): []})
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.get_essay_render_context(_ESSAY_ID)
    assert exc.value.status_code == 404


def test_render_context_404_when_feedback_missing():
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [{
            "id":               _ESSAY_ID,
            "student_id":       _STUDENT_ID,
            "task_type":        "task2",
            "prompt_text":      "P",
            "essay_text":       "E",
            "admin_edits_json": None,
            "status":           "pending",
        }],
        ("writing_feedback", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.get_essay_render_context(_ESSAY_ID)
    assert exc.value.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("model_band,bands,final_band", [
    (5.5, (5, 6, 7, 6), 6.0),  # PC-J166: model band differs from final
    (6.0, (6, 6, 7, 6), 6.5),  # IELTS .25 rounds up
    (7.0, (6, 6, 6, 6), 6.0),  # final band can also be lower
])
async def test_bg_grade_essay_overrides_model_overall_with_ielts_round(
    model_band, bands, final_band,
):
    """P-1: the persisted overall is BACKEND-computed (IELTS-round of the 4
    criteria), not the model's self-round. Criteria {6,6,7,6} → mean 6.25 → 6.5,
    even though the model emitted 6.0. The model value is preserved in
    feedback_json.overallBandScoreModel."""
    fb = _valid_feedback_obj()
    fb.overallBandScore = model_band
    for criterion, band in zip((
        fb.criteriaFeedback.mainCriterion, fb.criteriaFeedback.coherenceCohesion,
        fb.criteriaFeedback.lexicalResource, fb.criteriaFeedback.grammaticalRange,
    ), bands):
        criterion.bandScore = band
    fb.overallBandScoreSummary = f"Bài này đạt band {model_band}."
    fb.bandTrajectoryAnalysis = {
        "current_band": model_band, "average_last_5": 6.7,
        "trend_explanation": f"Bài này ở band {model_band}, thấp hơn trung bình.",
        "next_target": f"Từ band {model_band}, hãy lên band 7.0.",
    }

    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=fb,
            model_used="gemini-2.5-pro",
            tokens_input=3000, tokens_output=2000, cost_usd=0.025,
            grading_duration_ms=5000, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    fb_insert = next(c for c in fake.calls
                     if c["table"] == "writing_feedback" and c["op"] == "insert")
    payload = fb_insert["payload"]
    assert payload["overall_band_score"] == final_band
    # feedback_json carries the backend value + preserves the model's emission
    persisted = payload["feedback_json"]
    assert persisted["overallBandScore"] == final_band
    assert persisted["overallBandScoreModel"] == model_band
    assert persisted["bandTrajectoryAnalysis"]["current_band"] == final_band
    assert f"band {final_band:.1f}" in persisted["overallBandScoreSummary"]
    assert f"band {final_band:.1f}" in persisted["bandTrajectoryAnalysis"]["trend_explanation"]
    assert f"band {model_band:.1f}" not in persisted["bandTrajectoryAnalysis"]["next_target"]
    # The normal read path returns the same canonical values after reload.
    fake.responses[("writing_feedback", "select")] = [payload]
    with patch.object(essay_service, "supabase_admin", fake):
        reloaded = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert reloaded["feedback"]["overall_band_score"] == final_band
    assert reloaded["feedback"]["feedback_json"]["bandTrajectoryAnalysis"]["current_band"] == final_band


@pytest.mark.asyncio
async def test_bg_grade_essay_drops_noncorrection_mistakes():
    """P-2a: a mistakeAnalysis entry whose original==suggestion (after norm) is
    dropped before persist; real corrections survive in feedback_json."""
    fb = _valid_feedback_obj()
    from models.writing_feedback import MistakeAnalysis
    fb.mistakeAnalysis = [
        MistakeAnalysis(original="teh", suggestion="The", mistakeType="spelling",
                        explanation="capitalise + fix typo", criterion="GRA"),
        MistakeAnalysis(original="the cat", suggestion="the cat", mistakeType="x",
                        explanation="junk", criterion="LR"),  # junk: original==suggestion
    ]

    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=fb, model_used="gemini-2.5-pro",
            tokens_input=3000, tokens_output=2000, cost_usd=0.025,
            grading_duration_ms=5000, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    fb_insert = next(c for c in fake.calls
                     if c["table"] == "writing_feedback" and c["op"] == "insert")
    mistakes = fb_insert["payload"]["feedback_json"]["mistakeAnalysis"]
    assert [m["original"] for m in mistakes] == ["teh"]   # junk dropped, real kept


# ── Sprint W-MM: model-fallback policy ───────────────────────────────

def test_model_for_attempt_keeps_primary_before_final(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", True)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-flash")
    # attempts 1 & 2 of 3 keep the primary model
    assert essay_service._model_for_attempt("gemini-2.5-pro", 1, 3) == "gemini-2.5-pro"
    assert essay_service._model_for_attempt("gemini-2.5-pro", 2, 3) == "gemini-2.5-pro"


def test_model_for_attempt_switches_on_final(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", True)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-flash")
    # final attempt (3 of 3) switches to the fallback
    assert essay_service._model_for_attempt("gemini-2.5-pro", 3, 3) == "gemini-2.5-flash"


def test_model_for_attempt_disabled_always_primary(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", False)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-flash")
    assert essay_service._model_for_attempt("gemini-2.5-pro", 3, 3) == "gemini-2.5-pro"


def test_model_for_attempt_noop_when_fallback_equals_primary(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_FALLBACK_ENABLED", True)
    monkeypatch.setattr(settings, "WRITING_FALLBACK_MODEL", "gemini-2.5-pro")
    assert essay_service._model_for_attempt("gemini-2.5-pro", 3, 3) == "gemini-2.5-pro"


# ── Sprint W-MM: stuck-job reaper ────────────────────────────────────

from datetime import datetime, timedelta, timezone  # noqa: E402

_FIXED_NOW = datetime(2026, 6, 29, 12, 0, 0, tzinfo=timezone.utc)


def _reaper_responses(job_overrides=None, essay_overrides=None):
    job = {
        "id": _JOB_ID, "essay_id": _ESSAY_ID,
        "created_at": (_FIXED_NOW - timedelta(seconds=500)).isoformat(),  # > std 360s
        "attempt_count": 0, "max_attempts": 3,
    }
    job.update(job_overrides or {})
    essay = {"status": "grading", "grading_tier": "standard", "selected_model": "gemini-2.5-pro"}
    essay.update(essay_overrides or {})
    return {
        ("writing_jobs", "select"):   [job],
        ("writing_essays", "select"): [essay],
    }


@pytest.mark.asyncio
async def test_reap_requeues_stuck_job_with_attempts_remaining():
    fake = _FakeSupabase(responses=_reaper_responses())
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["requeued"] == 1 and summary["failed"] == 0
    requeue.assert_called_once()
    job_queued = [c for c in fake.calls if c["table"] == "writing_jobs"
                  and c["op"] == "update" and c["payload"].get("status") == "queued"]
    assert job_queued


@pytest.mark.asyncio
async def test_reap_terminal_fails_when_attempts_exhausted():
    fake = _FakeSupabase(responses=_reaper_responses(
        job_overrides={"attempt_count": 3, "max_attempts": 3}))
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["failed"] == 1 and summary["requeued"] == 0
    requeue.assert_not_called()
    failed_essay = [c for c in fake.calls if c["table"] == "writing_essays"
                    and c["op"] == "update" and c["payload"].get("status") == "failed"]
    assert failed_essay


@pytest.mark.asyncio
async def test_reap_skips_essay_already_resolved():
    fake = _FakeSupabase(responses=_reaper_responses(
        essay_overrides={"status": "graded"}))   # finished between query and check
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary == {"candidates": 1, "requeued": 0, "failed": 0, "skipped": 1}
    requeue.assert_not_called()


@pytest.mark.asyncio
async def test_reap_skips_deep_tier_within_grace():
    # created 400s ago: past the standard 360s cutoff but inside the deep 600s
    # grace window → a deep grade is not yet stuck.
    fake = _FakeSupabase(responses=_reaper_responses(
        job_overrides={"created_at": (_FIXED_NOW - timedelta(seconds=400)).isoformat()},
        essay_overrides={"grading_tier": "deep"}))
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["skipped"] == 1 and summary["requeued"] == 0 and summary["failed"] == 0
    requeue.assert_not_called()


@pytest.mark.asyncio
async def test_reaper_observes_once_after_all_recovery_writes(monkeypatch):
    from unittest.mock import AsyncMock
    responses = _reaper_responses()
    second = dict(responses[("writing_jobs", "select")][0], id="00000000-0000-0000-0000-000000000004", attempt_count=3)
    responses[("writing_jobs", "select")].append(second)
    fake = _FakeSupabase(responses=responses)
    snapshots = []
    async def observe(ids):
        snapshots.append((ids, list(fake.calls)))
    observer = AsyncMock(side_effect=observe)
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "_schedule_requeue", MagicMock())
    monkeypatch.setattr(essay_service, "observe_writing_batch", observer)
    summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)
    assert summary == {"candidates": 2, "requeued": 1, "failed": 1, "skipped": 0}
    observer.assert_awaited_once_with([_ESSAY_ID])
    ids, calls = snapshots[0]
    statuses = [call["payload"].get("status") for call in calls if call["op"] == "update"]
    assert "queued" in statuses and "failed" in statuses
    assert calls == fake.calls, "no recovery write may be deferred until after observation"


@pytest.mark.asyncio
async def test_reaper_observer_failure_does_not_change_recovery_summary(monkeypatch, caplog):
    from unittest.mock import AsyncMock
    fake = _FakeSupabase(responses=_reaper_responses())
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "_schedule_requeue", MagicMock())
    monkeypatch.setattr(essay_service, "observe_writing_batch", AsyncMock(side_effect=RuntimeError("PRIVATE_OBSERVER_FAILURE")))
    summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)
    assert summary == {"candidates": 1, "requeued": 1, "failed": 0, "skipped": 0}
    assert "core_writing_reaper_observation_unavailable" in caplog.text
    assert "PRIVATE_OBSERVER_FAILURE" not in caplog.text


@pytest.mark.asyncio
async def test_reaper_skipped_candidates_do_not_observe(monkeypatch):
    from unittest.mock import AsyncMock
    fake = _FakeSupabase(responses=_reaper_responses(essay_overrides={"status": "graded"}))
    observer = AsyncMock()
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "observe_writing_batch", observer)
    summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)
    assert summary["skipped"] == 1
    observer.assert_not_called()


@pytest.mark.asyncio
async def test_reaper_observes_committed_requeue_even_if_scheduling_fails(monkeypatch):
    from unittest.mock import AsyncMock
    fake = _FakeSupabase(responses=_reaper_responses())
    observer = AsyncMock()
    monkeypatch.setattr(essay_service, "supabase_admin", fake)
    monkeypatch.setattr(essay_service, "_schedule_requeue", MagicMock(side_effect=RuntimeError("scheduler stopped")))
    monkeypatch.setattr(essay_service, "observe_writing_batch", observer)
    summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)
    assert summary["skipped"] == 1 and summary["requeued"] == 0
    observer.assert_awaited_once_with([_ESSAY_ID])


# ── Sprint W-MM review fixes: max_attempts persist, restore via job_payload,
#    started_at-based reaper staleness ─────────────────────────────────

def test_schedule_grading_job_persists_max_attempts_and_restore(monkeypatch):
    """P2: the env knob must reach the row (DB default no longer silently wins),
    and a regrade's prior good status is persisted for the reaper."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 5)
    fake = _FakeSupabase(responses={("writing_jobs", "insert"): [{"id": _JOB_ID}]})
    with patch.object(essay_service, "supabase_admin", fake):
        essay_service.schedule_grading_job(
            essay_id=_ESSAY_ID, analysis_level=3, restore_status="delivered")
    ins = next(c for c in fake.calls if c["table"] == "writing_jobs" and c["op"] == "insert")
    assert ins["payload"]["max_attempts"] == 5
    assert ins["payload"]["job_payload"] == {"restore_status": "delivered"}


def test_schedule_grading_job_omits_job_payload_without_restore():
    """First-grade path passes no restore_status → no job_payload written (the
    DB default/None holds), but max_attempts is still set."""
    fake = _FakeSupabase(responses={("writing_jobs", "insert"): [{"id": _JOB_ID}]})
    with patch.object(essay_service, "supabase_admin", fake):
        essay_service.schedule_grading_job(essay_id=_ESSAY_ID, analysis_level=3)
    ins = next(c for c in fake.calls if c["table"] == "writing_jobs" and c["op"] == "insert")
    assert "job_payload" not in ins["payload"]
    assert "max_attempts" in ins["payload"]


@pytest.mark.asyncio
async def test_bg_grade_essay_restores_prior_status_from_job_payload(monkeypatch):
    """P2: a reaper-requeued run passes restore_status_on_fail=None, but the
    pre-regrade status persisted on the job must still restore the essay on a
    terminal (attempts-exhausted) failure — not strand it in 'failed'."""
    from config import settings
    monkeypatch.setattr(settings, "WRITING_GRADING_MAX_ATTEMPTS", 3)
    responses = _bg_essay_responses()
    responses[("writing_jobs", "select")] = [{
        "attempt_count": 2, "max_attempts": 3, "status": "running",
        "job_payload": {"restore_status": "delivered"},
    }]
    fake = _FakeSupabase(responses=responses)
    fake_grader = MagicMock()

    async def fake_grade(_config):
        raise APIRetryFailedError("3 retries failed")
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        # restore_status_on_fail omitted (None) → must fall back to job_payload
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    final_essay = [c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "update"][-1]
    assert final_essay["payload"]["status"] == "delivered"   # restored, not 'failed'


@pytest.mark.asyncio
async def test_reap_skips_requeued_job_with_fresh_started_at():
    """P1: a job requeued moments ago (created_at old but started_at fresh) must
    NOT be re-reaped — otherwise the sweep spawns a duplicate grading task while
    the live retry is still running."""
    fake = _FakeSupabase(responses=_reaper_responses(job_overrides={
        "created_at": (_FIXED_NOW - timedelta(seconds=500)).isoformat(),   # old
        "started_at": (_FIXED_NOW - timedelta(seconds=10)).isoformat(),    # just claimed
        "attempt_count": 1,
    }))
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["skipped"] == 1 and summary["requeued"] == 0 and summary["failed"] == 0
    requeue.assert_not_called()


@pytest.mark.asyncio
async def test_reap_terminal_restores_prior_status_from_job_payload():
    """P2: exhausted reaper attempts on a regrade restore the persisted
    pre-regrade status instead of forcing 'failed'."""
    fake = _FakeSupabase(responses=_reaper_responses(job_overrides={
        "attempt_count": 3, "max_attempts": 3,
        "job_payload": {"restore_status": "delivered"},
    }))
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["failed"] == 1
    restored = [c for c in fake.calls if c["table"] == "writing_essays"
                and c["op"] == "update" and c["payload"].get("status") == "delivered"]
    assert restored, "essay must be restored to its prior good status, not 'failed'"


# ── Sprint W-MM review fix P1: lease guard (stale-worker fencing) ─────

def test_owns_job_true_when_running_and_not_superseded():
    fake = _FakeSupabase(responses={
        ("writing_jobs", "select"): [{"attempt_count": 2, "status": "running"}]})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service._owns_job(_JOB_ID, 2) is True   # equal → current
        assert essay_service._owns_job(_JOB_ID, 3) is True   # stored older → current


def test_owns_job_false_when_attempt_superseded():
    """A newer attempt advanced attempt_count past ours → not the lease holder."""
    fake = _FakeSupabase(responses={
        ("writing_jobs", "select"): [{"attempt_count": 3, "status": "running"}]})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service._owns_job(_JOB_ID, 2) is False


def test_owns_job_false_when_reaper_requeued_status():
    """Reaper flipped the job to 'queued' WITHOUT bumping attempt_count — a merely
    timed-out (not dead) worker must still be fenced out in this window."""
    fake = _FakeSupabase(responses={
        ("writing_jobs", "select"): [{"attempt_count": 1, "status": "queued"}]})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service._owns_job(_JOB_ID, 1) is False


def test_owns_job_false_when_reaper_terminal_failed_status():
    """Reaper marked the job 'failed' (attempts exhausted) — a still-running stale
    worker must not resurrect it to graded."""
    fake = _FakeSupabase(responses={
        ("writing_jobs", "select"): [{"attempt_count": 3, "status": "failed"}]})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service._owns_job(_JOB_ID, 3) is False


def test_owns_job_true_when_job_missing():
    """No row / read blip → True (don't drop a fresh grade over a transient read)."""
    with patch.object(essay_service, "supabase_admin", _FakeSupabase(responses={})):
        assert essay_service._owns_job(_JOB_ID, 1) is True


@pytest.mark.asyncio
async def test_bg_grade_essay_superseded_does_not_persist_success():
    """P1: a stale worker (reaper requeued its job mid-grade) must NOT persist its
    feedback or flip the essay to graded — the authoritative retry owns the job."""
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        return MagicMock(
            feedback=_valid_feedback_obj(), model_used="gemini-2.5-pro",
            tokens_input=1, tokens_output=1, cost_usd=0.001,
            grading_duration_ms=10, prompt_version="v1.0",
        )
    fake_grader.grade_essay = fake_grade

    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "_owns_job", return_value=False), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    assert not any(c for c in fake.calls
                   if c["table"] == "writing_feedback" and c["op"] == "insert")
    assert not any(c for c in fake.calls if c["table"] == "writing_essays"
                   and c["op"] == "update" and c["payload"].get("status") == "graded")


@pytest.mark.asyncio
async def test_bg_grade_essay_superseded_does_not_mark_failed():
    """P1: a superseded stale worker that errors must NOT write 'failed' or
    requeue — that would clobber the authoritative retry's outcome."""
    fake = _FakeSupabase(responses=_bg_essay_responses())
    fake_grader = MagicMock()

    async def fake_grade(_config):
        raise APIRetryFailedError("boom")
    fake_grader.grade_essay = fake_grade

    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "get_grader", return_value=fake_grader), \
         patch.object(essay_service, "_owns_job", return_value=False), \
         patch.object(essay_service, "_schedule_requeue", requeue), \
         patch.object(essay_service, "get_recurring_patterns", return_value=None), \
         patch.object(essay_service, "get_band_trajectory",  return_value=None):
        await essay_service._bg_grade_essay(_ESSAY_ID, _JOB_ID)

    requeue.assert_not_called()
    assert not any(c for c in fake.calls if c["table"] == "writing_essays"
                   and c["op"] == "update" and c["payload"].get("status") == "failed")


@pytest.mark.asyncio
async def test_reap_skips_soft_deleted_essay():
    """P2: a job whose essay was soft-deleted (deleted_at set) while in flight
    must NOT be requeued/graded — soft-deleted essays are hidden everywhere."""
    fake = _FakeSupabase(responses=_reaper_responses(
        essay_overrides={"deleted_at": (_FIXED_NOW - timedelta(seconds=30)).isoformat()}))
    requeue = MagicMock()
    with patch.object(essay_service, "supabase_admin", fake), \
         patch.object(essay_service, "_schedule_requeue", requeue):
        summary = await essay_service.reap_stuck_grading_jobs(now=_FIXED_NOW)

    assert summary["skipped"] == 1 and summary["requeued"] == 0 and summary["failed"] == 0
    requeue.assert_not_called()


# ── current_prompt_image_for_essay (stale-snapshot fallback resolver) ──

_PROMPT_ID = "00000000-0000-0000-0000-0000000000aa"
_LIVE_IMG = "https://prompt/live-chart.png"


def test_prompt_image_fallback_resolves_via_assignment():
    fake = _FakeSupabase(responses={
        ("writing_assignments", "select"): [{"prompt_id": _PROMPT_ID}],
        ("writing_prompts", "select"):     [{"prompt_image_url": _LIVE_IMG}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.current_prompt_image_for_essay(_ESSAY_ID) == _LIVE_IMG


def test_prompt_image_fallback_none_when_no_assignment():
    fake = _FakeSupabase(responses={("writing_assignments", "select"): []})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.current_prompt_image_for_essay(_ESSAY_ID) is None


def test_prompt_image_fallback_none_when_assignment_has_no_prompt_id():
    fake = _FakeSupabase(responses={("writing_assignments", "select"): [{"prompt_id": None}]})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.current_prompt_image_for_essay(_ESSAY_ID) is None


def test_prompt_image_fallback_none_when_prompt_has_no_image():
    fake = _FakeSupabase(responses={
        ("writing_assignments", "select"): [{"prompt_id": _PROMPT_ID}],
        ("writing_prompts", "select"):     [{"prompt_image_url": None}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.current_prompt_image_for_essay(_ESSAY_ID) is None


def test_prompt_image_fallback_never_raises():
    boom = MagicMock()
    boom.table.side_effect = RuntimeError("db down")
    with patch.object(essay_service, "supabase_admin", boom):
        assert essay_service.current_prompt_image_for_essay(_ESSAY_ID) is None


# ── get_essay_with_feedback — fallback field exposure ─────────────────

def _detail_responses(task_type, snapshot, live_img):
    return {
        ("writing_essays", "select"): [{
            "id": _ESSAY_ID, "student_id": _STUDENT_ID,
            "task_type": task_type, "prompt_image_url": snapshot,
        }],
        ("writing_feedback_current", "select"): [],   # ungraded → no feedback
        ("students", "select"): [{"id": _STUDENT_ID, "full_name": "X", "student_code": "S1"}],
        ("writing_assignments", "select"): [{"prompt_id": _PROMPT_ID}],
        ("writing_prompts", "select"): [{"prompt_image_url": live_img}],
    }


def test_detail_does_not_replace_historical_snapshot_with_current_prompt_image():
    fake = _FakeSupabase(responses=_detail_responses(
        "task1_academic", snapshot="https://old/dead.png", live_img=_LIVE_IMG))
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert "prompt_image_url_fallback" not in out
    assert not any(c["table"] == "writing_assignments" for c in fake.calls)


def test_detail_omits_fallback_when_snapshot_matches_live():
    fake = _FakeSupabase(responses=_detail_responses(
        "task1_academic", snapshot=_LIVE_IMG, live_img=_LIVE_IMG))
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert "prompt_image_url_fallback" not in out


def test_detail_exposes_current_prompt_image_only_for_legacy_missing_snapshot():
    fake = _FakeSupabase(responses=_detail_responses(
        "task1_academic", snapshot=None, live_img=_LIVE_IMG))
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out["prompt_image_url_fallback"] == _LIVE_IMG


def test_detail_skips_fallback_for_non_task1_academic():
    fake = _FakeSupabase(responses=_detail_responses(
        "task2", snapshot=None, live_img=_LIVE_IMG))
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert "prompt_image_url_fallback" not in out
    # No assignment/prompt lookup for non-Task1Academic essays.
    assert not any(c["table"] == "writing_assignments" for c in fake.calls)


# ── list_essays — Task 1 "graded without image" badge flag ────────────

def _caveat_summary():
    from services.gemini_writing_grader import GeminiWritingGrader
    fb = GeminiWritingGrader._inject_missing_image_caveat(
        WritingFeedback.model_construct(overallBandScoreSummary="Bài khá tốt."))
    return fb.overallBandScoreSummary


def test_list_essays_flags_task1_graded_without_image():
    t1_id, t2_id, t1_ok_id = "e1", "e2", "e3"
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [
            {"id": t1_id,    "student_id": _STUDENT_ID, "task_type": "task1_academic", "status": "graded"},
            {"id": t2_id,    "student_id": _STUDENT_ID, "task_type": "task2",          "status": "graded"},
            {"id": t1_ok_id, "student_id": _STUDENT_ID, "task_type": "task1_academic", "status": "graded"},
        ],
        ("students", "select"): [{"id": _STUDENT_ID, "full_name": "X", "student_code": "S1"}],
        ("writing_feedback", "select"): [
            {"essay_id": t1_id,    "overall_band_score": 7.0, "feedback_json": {"overallBandScoreSummary": _caveat_summary()}},
            {"essay_id": t2_id,    "overall_band_score": 6.5, "feedback_json": {"overallBandScoreSummary": "⚠️ Cảnh báo khác."}},
            {"essay_id": t1_ok_id, "overall_band_score": 8.0, "feedback_json": {"overallBandScoreSummary": "Bài rất tốt."}},
        ],
        ("writing_assignments", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        rows = essay_service.list_essays()
    flags = {r["id"]: r["task1_image_missing"] for r in rows}
    assert flags[t1_id] is True        # task1_academic + caveat → flagged
    assert flags[t2_id] is False       # task2 never flagged (even with a ⚠️ prose)
    assert flags[t1_ok_id] is False    # task1_academic but clean grade


def test_list_essays_flag_handles_json_string_feedback():
    import json as _json
    eid = "e1"
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [
            {"id": eid, "student_id": _STUDENT_ID, "task_type": "task1_academic", "status": "graded"},
        ],
        ("students", "select"): [{"id": _STUDENT_ID, "full_name": "X", "student_code": "S1"}],
        ("writing_feedback", "select"): [
            {"essay_id": eid, "overall_band_score": 7.0,
             "feedback_json": _json.dumps({"overallBandScoreSummary": _caveat_summary()})},
        ],
        ("writing_assignments", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        rows = essay_service.list_essays()
    assert rows[0]["task1_image_missing"] is True


def test_paginated_queue_keeps_composed_large_filters_inside_bounded_rpc():
    """>1000 matches never become an unbounded PostgREST ``in`` payload."""
    essay_ids = [f"essay-{index:02d}" for index in range(25)]
    page_rows = [{
        "id": essay_id, "student_id": f"student-{index:02d}", "task_type": "task2",
        "status": "graded", "analysis_level": 3, "selected_model": "model",
        "word_count": 260, "created_at": "2025-01-01T00:00:00Z",
        "delivered_at": None, "error_message": None, "sitting_id": "sitting-1",
        "grading_skipped_at": None, "student_full_name": f"Nguyen {index}",
        "student_code": f"OLD-{index}", "deadline": "2025-01-02T00:00:00Z",
    } for index, essay_id in enumerate(essay_ids)]
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": essay_ids, "essay_rows": page_rows, "total": 1501,
        },
        ("writing_feedback", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        result = essay_service.list_essays_page(
            status="graded", cohort_id="00000000-0000-0000-0000-0000000000c0",
            mock=True, query="Nguyen", overdue=False, limit=25, offset=1000,
        )

    assert result["total"] == 1501
    assert [row["id"] for row in result["items"]] == essay_ids
    rpc_call = next(call for call in fake.calls if call["op"] == "rpc")
    assert rpc_call["payload"] == {
        "p_status": "graded",
        "p_cohort_id": "00000000-0000-0000-0000-0000000000c0",
        "p_mock": True,
        "p_query": "Nguyen",
        "p_overdue": False,
        "p_limit": 25,
        "p_offset": 1000,
    }
    assert not any(call["table"] in {"writing_essays", "students", "writing_assignments"}
                   for call in fake.calls)
    assert result["items"][0]["deadline"] == "2025-01-02T00:00:00Z"
    assert result["items"][0]["student_full_name"] == "Nguyen 0"
    for call in fake.calls:
        for operation, _column, values in call["filters"]:
            if operation == "in_":
                assert len(values) <= 25


def test_paginated_queue_rejects_unbounded_or_malformed_rpc_receipt():
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": [f"essay-{index}" for index in range(26)], "total": 2000,
        },
    })
    with patch.object(essay_service, "supabase_admin", fake), pytest.raises(
        RuntimeError, match="receipt is malformed",
    ):
        essay_service.list_essays_page(limit=25)


@pytest.mark.parametrize("later_rows", [
    [{"id": "essay-1", "status": "graded"}],
    [],  # soft-deleted after the RPC snapshot
])
def test_paginated_queue_keeps_atomic_scope_when_essay_changes_after_rpc(later_rows):
    snapshot = {
        "id": "essay-1", "student_id": _STUDENT_ID, "task_type": "task2",
        "status": "grading", "analysis_level": 3, "selected_model": "model",
        "word_count": 260, "created_at": "2025-01-01T00:00:00Z",
        "delivered_at": None, "error_message": None, "sitting_id": None,
        "grading_skipped_at": None, "student_full_name": "Snapshot Student",
        "student_code": "S-1", "deadline": "2025-01-02T00:00:00Z",
    }
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["essay-1"], "essay_rows": [snapshot], "total": 1,
        },
        ("writing_essays", "select"): later_rows,
        ("students", "select"): [{"id": _STUDENT_ID, "full_name": "Changed Student"}],
        ("writing_assignments", "select"): [],
        ("writing_feedback", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        result = essay_service.list_essays_page(status="grading", limit=25)

    assert result["total_complete"] is True
    assert result["total"] == 1
    assert [row["status"] for row in result["items"]] == ["grading"]
    assert result["items"][0]["student_full_name"] == "Snapshot Student"
    assert result["items"][0]["deadline"] == "2025-01-02T00:00:00Z"
    assert not any(call["table"] in {"writing_essays", "students", "writing_assignments"}
                   for call in fake.calls)


def test_paginated_queue_rejects_mismatched_row_snapshot():
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["essay-1"], "essay_rows": [{"id": "essay-2"}], "total": 1,
        },
    })
    with patch.object(essay_service, "supabase_admin", fake), pytest.raises(
        RuntimeError, match="receipt is malformed",
    ):
        essay_service.list_essays_page()


def test_paginated_queue_sorts_by_next_lesson_then_wait_and_counts_today_classes():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)  # 13:00 VN (2026-09-15)
    e_later_class = {
        "id": "e-later", "student_id": "stu-later", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 280,
        "created_at": "2026-09-10T00:00:00Z", "delivered_at": None, "error_message": None,
        "sitting_id": None, "grading_skipped_at": None,
    }
    e_today_newer = {
        "id": "e-today-2", "student_id": "stu-today", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 280,
        "created_at": "2026-09-13T00:00:00Z", "delivered_at": None, "error_message": None,
        "sitting_id": None, "grading_skipped_at": None,
    }
    e_today_older = {
        "id": "e-today-1", "student_id": "stu-today", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 280,
        "created_at": "2026-09-12T00:00:00Z", "delivered_at": None, "error_message": None,
        "sitting_id": None, "grading_skipped_at": None,
    }
    e_no_class = {
        "id": "e-none", "student_id": "stu-none", "task_type": "task2", "status": "reviewed",
        "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 280,
        "created_at": "2026-09-11T00:00:00Z", "delivered_at": None, "error_message": None,
        "sitting_id": None, "grading_skipped_at": None,
    }
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [e_later_class, e_today_newer, e_today_older, e_no_class],
        ("students", "select"): [
            {"id": "stu-later", "full_name": "B Later", "student_code": "B1"},
            {"id": "stu-today", "full_name": "A Today", "student_code": "A1"},
            {"id": "stu-none", "full_name": "C None", "student_code": "C1"},
        ],
        ("writing_feedback", "select"): [
            {"essay_id": "e-later", "overall_band_score": 6.5, "feedback_json": {}, "created_at": "2026-09-12T00:00:00Z"},
            {"essay_id": "e-today-2", "overall_band_score": 6.5, "feedback_json": {}, "created_at": "2026-09-14T10:00:00Z"},
            {"essay_id": "e-today-1", "overall_band_score": 7.0, "feedback_json": {}, "created_at": "2026-09-13T01:00:00Z"},
        ],
        ("student_cohort_memberships", "select"): [
            {"student_id": "stu-today", "cohort_id": "c-today", "is_active": True},
            {"student_id": "stu-later", "cohort_id": "c-later", "is_active": True},
        ],
        ("cohorts", "select"): [
            {"id": "c-today", "name": "Lớp Hôm Nay"},
            {"id": "c-later", "name": "Lớp Thứ Bảy"},
        ],
        ("class_lessons", "select"): [
            {"cohort_id": "c-today", "lesson_date": "2026-09-15"},
            {"cohort_id": "c-later", "lesson_date": "2026-09-19"},
        ],
        ("instructor_reviews", "select"): [
            {"id": "rev-1", "essay_id": "e-today-1", "status": "claimed", "claimed_by": "adm-1", "claimed_at": "2026-09-14T00:00:00Z"},
        ],
        ("users", "select"): [{"id": "adm-1", "display_name": "Cô Lan", "email": "lan@aver.test"}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(sort="next_lesson", overdue_hours=48, now=fixed_now)

    assert [row["id"] for row in out["items"]] == ["e-today-1", "e-today-2", "e-later", "e-none"]
    assert out["remaining"] == 4
    assert out["remaining_today_classes"] == 2
    assert out["overdue_hours"] == 48
    assert out["items"][0]["cohort"] == {"id": "c-today", "name": "Lớp Hôm Nay"}
    assert out["items"][0]["next_lesson_date"] == "2026-09-15"
    assert out["items"][0]["waited_from"] == "2026-09-13T01:00:00Z"
    assert out["items"][0]["overdue"] is True
    assert out["items"][1]["overdue"] is False
    assert out["items"][0]["review"]["claimed_by_name"] == "Cô Lan"


def test_paginated_queue_ai_failed_is_filter_not_added_and_uses_created_at_anchor():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    failed_row = {
        "id": "e-fail", "student_id": _STUDENT_ID, "task_type": "task2", "status": "failed",
        "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 200,
        "created_at": "2026-09-12T00:00:00Z", "delivered_at": None, "error_message": "boom",
        "sitting_id": None, "grading_skipped_at": None,
        "student_full_name": "Nguyen Fail", "student_code": "F-1", "deadline": None,
    }
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-fail"], "essay_rows": [failed_row], "total": 1,
        },
        ("writing_feedback", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(ai_failed=True, overdue_hours=48, now=fixed_now)

    rpc_call = next(call for call in fake.calls if call["op"] == "rpc")
    assert rpc_call["payload"]["p_status"] == "failed"
    assert out["total"] == 1
    assert out["remaining"] == 0
    assert out["remaining_today_classes"] == 0
    assert out["items"][0]["waited_from"] == "2026-09-12T00:00:00Z"
    assert out["items"][0]["overdue"] is True


def test_paginated_queue_rejects_invalid_sort():
    with pytest.raises(HTTPException) as exc:
        essay_service.list_essays_page(sort="bogus")
    assert exc.value.status_code == 400


def test_paginated_queue_1200_essays_enriches_only_selected_page_and_bounds_db_calls():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    essays = [
        {
            "id": f"e-{i:04d}",
            "student_id": f"stu-{i:04d}",
            "task_type": "task2",
            "status": "graded",
            "analysis_level": 3,
            "selected_model": "gemini-2.5-pro",
            "word_count": 260,
            "created_at": f"2026-09-{(i % 20) + 1:02d}T00:00:00Z",
            "delivered_at": None,
            "error_message": None,
            "sitting_id": None,
            "grading_skipped_at": None,
        }
        for i in range(1200)
    ]
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): essays,
        ("writing_feedback", "select"): [],
        ("class_lessons", "select"): [{"cohort_id": "c-1", "lesson_date": "2026-09-16"}],
        ("student_cohort_memberships", "select"): [
            {"student_id": f"stu-{i:04d}", "cohort_id": "c-1", "is_active": True}
            for i in range(1200)
        ],
        ("cohorts", "select"): [{"id": "c-1", "name": "Lớp A"}],
        ("students", "select"): [
            {"id": f"stu-{i:04d}", "full_name": f"Student {i}", "student_code": f"S-{i}"}
            for i in range(25, 50)
        ],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(sort="next_lesson", limit=25, offset=25, overdue_hours=48, now=fixed_now)

    assert out["total"] == 1200
    assert len(out["items"]) == 25
    # Enrichment tables are queried once and only for the 25 selected page rows;
    # metadata scans over >200 rows use bounded 200-ID chunks, never full-table scans.
    assert sum(1 for c in fake.calls if c["table"] == "students") == 1
    assert sum(1 for c in fake.calls if c["table"] == "cohorts") == 1
    assert sum(1 for c in fake.calls if c["table"] == "instructor_reviews") == 1
    assert sum(1 for c in fake.calls if c["table"] == "writing_assignments") == 1
    for table in ("writing_feedback", "student_cohort_memberships"):
        tcalls = [c for c in fake.calls if c["table"] == table]
        assert tcalls and all(
            any(op == "in_" and len(vals) <= 200 for op, _col, vals in c["filters"])
            for c in tcalls
        )
    assert len(fake.calls) <= 22


def test_alist_essays_page_pg_projects_feedback_json_only_on_page_and_handles_pg_failure(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    sql_text = essay_service._PG_QUEUE_SQL.text
    filtered_part, paged_part = sql_text.split("paged_enriched AS", 1)
    assert "feedback_json" not in filtered_part
    assert "feedback_json" in paged_part

    conn_ctx = MagicMock()
    conn_ctx.__aenter__ = AsyncMock(side_effect=RuntimeError("pg connection dropped"))
    conn_ctx.__aexit__ = AsyncMock(return_value=False)
    fake_engine = MagicMock(connect=lambda: conn_ctx)

    monkeypatch.setattr(essay_service.settings, "DATABASE_URL", "postgresql://u:p@localhost/db")
    essay_service.set_queue_pg_engine(fake_engine, loop_id=0)
    try:
        with pytest.raises(HTTPException) as exc:
            asyncio.run(essay_service.alist_essays_page_pg(limit=25, offset=0))
        assert exc.value.status_code == 503
    finally:
        essay_service.set_queue_pg_engine(None)


def test_list_essays_page_postgrest_counts_filtered_waiting_and_today_on_multi_page():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    essays = [
        {"id": "e1", "student_id": "s-today", "task_type": "task2", "status": "graded", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T00:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e2", "student_id": "s-today", "task_type": "task2", "status": "delivered", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T00:00:00Z", "delivered_at": "2026-09-14T01:00:00Z", "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e3", "student_id": "s-later", "task_type": "task2", "status": "reviewed", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T00:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e4", "student_id": "s-today", "task_type": "task2", "status": "failed", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T00:00:00Z", "delivered_at": None, "error_message": "err", "sitting_id": None, "grading_skipped_at": None},
    ]
    fake = _FakeSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e1"],
            "essay_rows": [{**essays[0], "student_full_name": "Lan Today", "student_code": "S1", "deadline": None}],
            "total": 4,
        },
        ("writing_essays", "select"): essays,
        ("students", "select"): [
            {"id": "s-today", "full_name": "Lan Today", "student_code": "S1"},
            {"id": "s-later", "full_name": "Lan Later", "student_code": "S2"},
        ],
        ("class_lessons", "select"): [
            {"cohort_id": "c-today", "lesson_date": "2026-09-15"},
            {"cohort_id": "c-later", "lesson_date": "2026-09-19"},
        ],
        ("student_cohort_memberships", "select"): [
            {"student_id": "s-today", "cohort_id": "c-today", "is_active": True},
            {"student_id": "s-later", "cohort_id": "c-later", "is_active": True},
        ],
        ("cohorts", "select"): [{"id": "c-today", "name": "Hôm nay"}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(status=None, query="Lan", limit=1, offset=0, now=fixed_now)
    assert out["total"] == 4
    assert out["remaining"] == 2
    assert out["remaining_today_classes"] == 1


class _PagedPostgrestQuery(_FakeQuery):
    def __init__(self, parent, table, *, project_select: bool = False):
        super().__init__(parent, table)
        self._orders: list[tuple] = []
        self._range = None
        self._project_select = project_select

    def order(self, *a, **kw):
        self._orders.append(a)
        return self

    def execute(self):
        rows = list(self._parent.responses.get((self._table, self._op), []))
        for op, col, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "gte":
                rows = [r for r in rows if str(r.get(col) or "") >= str(val)]
            elif op == "in_":
                allowed = set(val)
                rows = [r for r in rows if r.get(col) in allowed]
            elif op == "is_" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
        if self._orders and self._orders[0]:
            order_col = self._orders[0][0]
            rows.sort(key=lambda r: str(r.get(order_col) or ""))
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        rows = rows[:1000]  # Enforce PostgREST default 1,000-row response cap.
        if self._project_select and self._select and self._select != "*":
            cols = [c.strip() for c in self._select.split(",") if c.strip()]
            rows = [{k: r.get(k) for k in cols if k in r} for r in rows]
        self._parent.calls.append({
            "table": self._table,
            "op": self._op,
            "payload": self._payload,
            "filters": list(self._filters),
            "select": self._select,
            "orders": list(self._orders),
            "range": self._range,
        })
        return MagicMock(data=rows, count=len(rows))


class _PagedPostgrestSupabase(_FakeSupabase):
    def __init__(self, responses=None, *, project_select: bool = False):
        super().__init__(responses=responses)
        self._project_select = project_select

    def table(self, name: str):
        if name == "writing_feedback_current":
            name = "writing_feedback"
        return _PagedPostgrestQuery(self, name, project_select=self._project_select)


def test_list_essays_page_postgrest_paginates_today_class_count_past_1000_row_cap():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    today_essays = [
        {
            "id": f"e-{i:04d}",
            "student_id": "s-today",
            "task_type": "task2",
            "status": "graded",
            "analysis_level": 3,
            "selected_model": "m",
            "word_count": 260,
            "created_at": "2026-09-14T00:00:00Z",
            "delivered_at": None,
            "error_message": None,
            "sitting_id": None,
            "grading_skipped_at": None,
        }
        for i in range(1250)
    ]

    fake = _PagedPostgrestSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-0001"],
            "essay_rows": [{**today_essays[1], "student_full_name": "Lan Today", "student_code": "S1", "deadline": None}],
            "total": 1250,
        },
        ("class_lessons", "select"): [{"id": "l-1", "cohort_id": "c-today", "lesson_date": "2026-09-15"}],
        ("student_cohort_memberships", "select"): [{"id": "m-1", "student_id": "s-today", "cohort_id": "c-today", "is_active": True}],
        ("writing_essays", "select"): today_essays,
        ("writing_feedback", "select"): [],
        ("cohorts", "select"): [{"id": "c-today", "name": "Hôm nay"}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(status="graded", limit=1, offset=1, now=fixed_now)

    assert out["total_complete"] is True
    assert out["total"] == 1250
    assert out["remaining"] == 1250
    assert out["remaining_today_classes"] == 1250
    essay_count_calls = [c for c in fake.calls if c["table"] == "writing_essays"]
    assert [c["range"] for c in essay_count_calls] == [(0, 999), (1000, 1999)]
    assert all(c["orders"] == [("id",)] for c in essay_count_calls)


@pytest.mark.parametrize("status_arg", ["graded", None])
def test_list_essays_page_postgrest_today_class_count_error_raises_503_instead_of_zero(status_arg):
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    sample_essay = {
        "id": "e-1", "student_id": "s-today", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "m", "word_count": 260,
        "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
        "error_message": None, "sitting_id": None, "grading_skipped_at": None,
    }

    class _FailingCountQuery(_FakeQuery):
        def execute(self):
            if self._table == "class_lessons":
                raise RuntimeError("postgrest read timeout")
            return super().execute()

    class _FailingCountSupabase(_FakeSupabase):
        def table(self, name: str):
            if name == "writing_feedback_current":
                name = "writing_feedback"
            return _FailingCountQuery(self, name)

    fake = _FailingCountSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-1"],
            "essay_rows": [{**sample_essay, "student_full_name": "Lan Today", "student_code": "S1", "deadline": None}],
            "total": 2,
        },
        ("writing_essays", "select"): [sample_essay],
        ("writing_feedback", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake), pytest.raises(HTTPException) as exc:
        essay_service.list_essays_page(status=status_arg, limit=1, offset=1, now=fixed_now)
    assert exc.value.status_code == 503


def test_count_today_classes_without_rows_counts_learner_with_lesson_in_other_cohort():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    sample_essay = {
        "id": "e-1", "student_id": "s-multi", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "m", "word_count": 260,
        "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
        "error_message": None, "sitting_id": None, "grading_skipped_at": None,
    }

    class _FilterAwareQuery(_FakeQuery):
        def execute(self):
            rows = list(self._parent.responses.get((self._table, self._op), []))
            for op, col, val in self._filters:
                if op == "eq":
                    rows = [r for r in rows if r.get(col) == val]
                elif op == "in_":
                    allowed = set(val)
                    rows = [r for r in rows if r.get(col) in allowed]
                elif op == "is_" and val == "null":
                    rows = [r for r in rows if r.get(col) is None]
            return MagicMock(data=rows, count=len(rows))

    class _FilterAwareSupabase(_FakeSupabase):
        def table(self, name: str):
            return _FilterAwareQuery(self, name)

    fake = _FilterAwareSupabase(responses={
        ("class_lessons", "select"): [{"id": "l-b", "cohort_id": "cohort-b", "lesson_date": "2026-09-15"}],
        ("student_cohort_memberships", "select"): [
            {"id": "m-a", "student_id": "s-multi", "cohort_id": "cohort-a", "is_active": True},
            {"id": "m-b", "student_id": "s-multi", "cohort_id": "cohort-b", "is_active": True},
        ],
        ("writing_essays", "select"): [sample_essay],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        count = essay_service._count_today_classes_without_rows(
            "2026-09-15", status="graded", cohort_id="cohort-a", now=fixed_now,
        )
    assert count == 1


def test_alist_essays_page_pg_executes_single_bounded_sql_query(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    fake_payload = {
        "total": 1500,
        "remaining": 1400,
        "remaining_today_classes": 120,
        "items": [
            {
                "id": "e-1",
                "student_id": "stu-1",
                "task_type": "task1_academic",
                "status": "graded",
                "analysis_level": 3,
                "selected_model": "gemini-2.5-pro",
                "word_count": 190,
                "created_at": "2026-09-10T00:00:00Z",
                "delivered_at": None,
                "error_message": None,
                "sitting_id": None,
                "grading_skipped_at": None,
                "student_full_name": "Lan",
                "student_code": "L1",
                "deadline": None,
                "band": 6.5,
                "feedback_json": {"overallBandScoreSummary": "⚠️ Chấm không có hình."},
                "waited_from": "2026-09-11T00:00:00Z",
                "next_lesson_date": "2026-09-15",
                "cohort": {"id": "c1", "name": "Lớp T3-T5"},
                "review": None,
            }
        ],
    }
    execute_mock = AsyncMock(return_value=MagicMock(scalar_one=lambda: fake_payload))
    conn_ctx = MagicMock()
    conn_ctx.__aenter__ = AsyncMock(return_value=MagicMock(execute=execute_mock))
    conn_ctx.__aexit__ = AsyncMock(return_value=False)
    fake_engine = MagicMock(connect=lambda: conn_ctx)

    monkeypatch.setattr(essay_service.settings, "DATABASE_URL", "postgresql://u:p@localhost/db")
    essay_service.set_queue_pg_engine(fake_engine, loop_id=0)
    try:
        out = asyncio.run(essay_service.alist_essays_page_pg(
            sort="next_lesson", limit=25, offset=0, overdue_hours=48, now=fixed_now,
        ))
    finally:
        essay_service.set_queue_pg_engine(None)

    assert execute_mock.await_count == 1
    assert out["total"] == 1500
    assert out["remaining"] == 1400
    assert out["remaining_today_classes"] == 120
    assert len(out["items"]) == 1
    assert out["items"][0]["task1_image_missing"] is True
    assert out["items"][0]["overdue"] is True
    assert "feedback_json" not in out["items"][0]


def test_get_essay_with_feedback_attaches_compact_learner_summary():
    fake = _FakeSupabase(responses={
        ("writing_essays", "select"): [
            {"id": _ESSAY_ID, "student_id": _STUDENT_ID, "task_type": "task2", "prompt_image_url": None},
            {"id": "d1", "status": "delivered", "is_flagged": False, "writing_feedback": {"overall_band_score": 6.5}},
            {"id": "d2", "status": "delivered", "is_flagged": True, "writing_feedback": {"overall_band_score": 8.0}},
            {"id": "d3", "status": "delivered", "is_flagged": False, "writing_feedback": {"overall_band_score": 6.0}},
        ],
        ("writing_feedback", "select"): [
            {"essay_id": _ESSAY_ID, "version": 1, "feedback_json": {"mistakeAnalysis": [{"mistakeType": "Article Usage"}]}},
            {"essay_id": "d1", "version": 1, "feedback_json": {"mistakeAnalysis": [{"mistakeType": "Article Usage"}, {"mistakeType": "Tense"}]}},
            {"essay_id": "d3", "version": 1, "feedback_json": {"mistakeAnalysis": [{"mistakeType": "Tense"}]}},
        ],
        ("students", "select"): [{"id": _STUDENT_ID, "user_id": "u-123", "full_name": "Lan", "student_code": "L1", "target_band": 7.5}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.get_essay_with_feedback(_ESSAY_ID)
    assert out["learner_summary"] == {
        "recent_bands": [6.5, 6.0],
        "target_band": 7.5,
        "top_recurring_error": {"mistake_type": "Article Usage", "essays": 2},
        "profile_href": "/admin/learners/u-u-123",
    }


def test_feedback_flags_missing_image_degrades_on_bad_json():
    assert essay_service._feedback_flags_missing_image(None) is False
    assert essay_service._feedback_flags_missing_image("{not json") is False
    assert essay_service._feedback_flags_missing_image(12345) is False


# ── Task 1 answer-key: snapshot + grade-time resolve ──────────────────

_FACTS = {"chart_type": "bar", "overview": "Tổng quan", "key_features": ["A"]}


def test_create_essay_snapshots_prompt_image_analysis_when_present():
    data = _valid_create_data()
    data["task_type"] = "task1_academic"
    data["prompt_image_analysis"] = _FACTS
    fake = _FakeSupabase(responses={
        ("students", "select"): [{"id": _STUDENT_ID}],
        ("writing_essays", "insert"): [{"id": _ESSAY_ID}],
        ("writing_jobs", "insert"):   [{"id": _JOB_ID}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        essay_service.create_essay_with_job(data=data, admin_id=_ADMIN_ID)
    payload = next(c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "insert")["payload"]
    assert payload["prompt_image_analysis"] == _FACTS


def test_create_essay_omits_analysis_when_none():
    data = _valid_create_data()   # task2, no facts key
    fake = _FakeSupabase(responses={
        ("students", "select"): [{"id": _STUDENT_ID}],
        ("writing_essays", "insert"): [{"id": _ESSAY_ID}],
        ("writing_jobs", "insert"):   [{"id": _JOB_ID}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        essay_service.create_essay_with_job(data=data, admin_id=_ADMIN_ID)
    payload = next(c for c in fake.calls if c["table"] == "writing_essays" and c["op"] == "insert")["payload"]
    assert "prompt_image_analysis" not in payload


def test_resolve_facts_flag_off_returns_none(monkeypatch):
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", False)
    essay = {"task_type": "task1_academic", "prompt_image_analysis": _FACTS}
    assert essay_service.resolve_prompt_facts_for_grading(_ESSAY_ID, essay) is None


def test_resolve_facts_non_task1_returns_none(monkeypatch):
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    essay = {"task_type": "task2", "prompt_image_analysis": _FACTS}
    assert essay_service.resolve_prompt_facts_for_grading(_ESSAY_ID, essay) is None


def test_resolve_facts_prefers_snapshot(monkeypatch):
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    essay = {"task_type": "task1_academic", "prompt_image_analysis": _FACTS}
    # No DB access needed — snapshot wins.
    assert essay_service.resolve_prompt_facts_for_grading(_ESSAY_ID, essay) == _FACTS


def test_resolve_facts_falls_back_to_reviewed_prompt(monkeypatch):
    monkeypatch.setattr(essay_service.settings, "WRITING_TASK1_FACTS_ENABLED", True)
    fake = _FakeSupabase(responses={
        ("writing_assignments", "select"): [{"prompt_id": _PROMPT_ID}],
        ("writing_prompts", "select"): [
            {"prompt_image_analysis": _FACTS, "prompt_image_analysis_reviewed": True}],
    })
    essay = {"task_type": "task1_academic", "prompt_image_analysis": None}
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.resolve_prompt_facts_for_grading(_ESSAY_ID, essay) == _FACTS


def test_reviewed_prompt_facts_none_when_unreviewed():
    fake = _FakeSupabase(responses={
        ("writing_assignments", "select"): [{"prompt_id": _PROMPT_ID}],
        ("writing_prompts", "select"): [
            {"prompt_image_analysis": _FACTS, "prompt_image_analysis_reviewed": False}],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.reviewed_prompt_facts_for_essay(_ESSAY_ID) is None


def test_reviewed_prompt_facts_none_when_no_assignment():
    fake = _FakeSupabase(responses={("writing_assignments", "select"): []})
    with patch.object(essay_service, "supabase_admin", fake):
        assert essay_service.reviewed_prompt_facts_for_essay(_ESSAY_ID) is None


def test_list_essays_page_next_lesson_paginates_2500_identical_cohort_lessons_and_memberships():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    essays = [{
        "id": "e-0000", "student_id": "stu-0000", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "m", "word_count": 260,
        "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
        "error_message": None, "sitting_id": None, "grading_skipped_at": None,
    }]
    lessons = [
        {"id": f"l-{i:04d}", "cohort_id": "c-1", "lesson_date": "2026-09-16"}
        for i in range(2500)
    ]
    memberships = [
        {"id": f"m-{i:04d}", "student_id": "stu-0000", "cohort_id": "c-1", "is_active": True, "created_at": "2026-09-01T00:00:00Z"}
        for i in range(1201)
    ]
    fake = _PagedPostgrestSupabase(
        responses={
            ("writing_essays", "select"): essays,
            ("writing_feedback", "select"): [],
            ("class_lessons", "select"): lessons,
            ("student_cohort_memberships", "select"): memberships,
            ("cohorts", "select"): [{"id": "c-1", "name": "Lớp A"}],
            ("students", "select"): [{"id": "stu-0000", "full_name": "Lan", "student_code": "S-0"}],
        },
        project_select=True,
    )
    with patch.object(essay_service, "supabase_admin", fake):
        out = essay_service.list_essays_page(sort="next_lesson", now=fixed_now)

    assert out["total"] == 1
    assert out["items"][0]["next_lesson_date"] == "2026-09-16"
    lesson_ranges = [c["range"] for c in fake.calls if c["table"] == "class_lessons"]
    membership_ranges = [c["range"] for c in fake.calls if c["table"] == "student_cohort_memberships"]
    assert lesson_ranges == [(0, 999), (1000, 1999), (2000, 2999), (0, 999), (1000, 1999), (2000, 2999)]
    assert membership_ranges == [(0, 999), (1000, 1999), (0, 999), (1000, 1999)]


@pytest.mark.parametrize("failing_table", ["student_cohort_memberships", "class_lessons"])
def test_list_essays_page_single_page_cohort_or_lesson_failure_raises_503(failing_table):
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    sample_essay = {
        "id": "e-1", "student_id": "s-1", "task_type": "task2", "status": "graded",
        "analysis_level": 3, "selected_model": "m", "word_count": 260,
        "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
        "error_message": None, "sitting_id": None, "grading_skipped_at": None,
    }

    class _FailingLookupQuery(_FakeQuery):
        def execute(self):
            if self._table == failing_table:
                raise RuntimeError("postgrest timeout")
            return super().execute()

    class _FailingLookupSupabase(_FakeSupabase):
        def table(self, name: str):
            if name == "writing_feedback_current":
                name = "writing_feedback"
            return _FailingLookupQuery(self, name)

    fake = _FailingLookupSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-1"],
            "essay_rows": [{**sample_essay, "student_full_name": "Lan", "student_code": "S1", "deadline": None}],
            "total": 1,
        },
        ("writing_feedback", "select"): [],
        ("student_cohort_memberships", "select"): [
            {"id": "m-1", "student_id": "s-1", "cohort_id": "c-1", "is_active": True, "created_at": "2026-09-01T00:00:00Z"}
        ],
        ("cohorts", "select"): [{"id": "c-1", "name": "Lớp A"}],
    })
    with patch.object(essay_service, "supabase_admin", fake), pytest.raises(HTTPException) as exc:
        essay_service.list_essays_page(status="graded", limit=25, offset=0, now=fixed_now)
    assert exc.value.status_code == 503


def test_paged_guards_reject_non_adjacent_and_overlapping_pages_and_map_scan_errors_to_503():
    from services import class_membership_service

    distinct_2500 = [{"id": f"r-{i:04d}"} for i in range(2500)]

    class _PagedStub:
        def __init__(self, pages):
            self._pages = pages
            self._start = 0

        def order(self, *_a):
            return self

        def range(self, start, _end):
            self._start = start
            return self

        def execute(self):
            return MagicMock(data=self._pages[self._start // 1000])

    # >2500 distinct rows succeed in both helpers.
    p2500 = [distinct_2500[0:1000], distinct_2500[1000:2000], distinct_2500[2000:2500]]
    assert len(essay_service._paged_table_rows(lambda: _PagedStub(p2500))) == 2500
    assert len(class_membership_service._paged(lambda: _PagedStub(p2500))) == 2500

    # Non-adjacent repeat (page 2 == page 0) fails closed.
    non_adjacent = [distinct_2500[0:1000], distinct_2500[1000:2000], distinct_2500[0:1000]]
    with pytest.raises(RuntimeError):
        essay_service._paged_table_rows(lambda: _PagedStub(non_adjacent))
    with pytest.raises(RuntimeError):
        class_membership_service._paged(lambda: _PagedStub(non_adjacent))

    # Partial overlapping IDs fail closed.
    overlap = [distinct_2500[0:1000], distinct_2500[999:1999], []]
    with pytest.raises(RuntimeError):
        essay_service._paged_table_rows(lambda: _PagedStub(overlap))
    with pytest.raises(RuntimeError):
        class_membership_service._paged(lambda: _PagedStub(overlap))

    # Overlapping cohort membership scan inside list_essays_page maps to 503 instead of 500.
    class _OverlapQuery(_FakeQuery):
        def execute(self):
            if self._table == "student_cohort_memberships":
                start = self._range[0] if self._range else 0
                if start == 0:
                    return MagicMock(data=[{"id": f"m-{i:04d}", "student_id": f"s-{i:04d}", "cohort_id": "c-1"} for i in range(1000)])
                return MagicMock(data=[{"id": "m-0000", "student_id": "s-0000", "cohort_id": "c-1"}])
            return super().execute()

    class _OverlapSupabase(_FakeSupabase):
        def table(self, name: str):
            return _OverlapQuery(self, name)

    with patch.object(essay_service, "supabase_admin", _OverlapSupabase(responses={})), pytest.raises(HTTPException) as exc:
        essay_service.list_essays_page(cohort_id="c-1", sort="next_lesson")
    assert exc.value.status_code == 503


def test_list_essays_page_review_view_filters_queued_my_claims_delivered_and_all_active():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    essays = [
        {"id": "e-q", "student_id": "s-1", "task_type": "task2", "status": "graded", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T00:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e-mine", "student_id": "s-2", "task_type": "task2", "status": "reviewed", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T01:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e-other", "student_id": "s-3", "task_type": "task2", "status": "graded", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T02:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e-deliv", "student_id": "s-4", "task_type": "task2", "status": "delivered", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T03:00:00Z", "delivered_at": "2026-09-14T04:00:00Z", "error_message": None, "sitting_id": None, "grading_skipped_at": None},
        {"id": "e-norev", "student_id": "s-5", "task_type": "task2", "status": "graded", "analysis_level": 3, "selected_model": "m", "word_count": 260, "created_at": "2026-09-14T05:00:00Z", "delivered_at": None, "error_message": None, "sitting_id": None, "grading_skipped_at": None},
    ]
    reviews = [
        {"id": "r-q", "essay_id": "e-q", "status": "queued", "claimed_by": None, "claimed_at": None},
        {"id": "r-mine", "essay_id": "e-mine", "status": "edited", "claimed_by": "admin-1", "claimed_at": "2026-09-14T01:10:00Z"},
        {"id": "r-other", "essay_id": "e-other", "status": "claimed", "claimed_by": "admin-2", "claimed_at": "2026-09-14T02:10:00Z"},
        {"id": "r-deliv", "essay_id": "e-deliv", "status": "delivered", "claimed_by": "admin-1", "claimed_at": "2026-09-14T03:10:00Z"},
    ]
    students = [{"id": f"s-{i}", "full_name": f"Student {i}", "student_code": f"S{i}"} for i in range(1, 6)]
    fake = _PagedPostgrestSupabase(
        responses={
            ("writing_essays", "select"): essays,
            ("instructor_reviews", "select"): reviews,
            ("students", "select"): students,
            ("writing_feedback", "select"): [],
            ("writing_assignments", "select"): [],
            ("student_cohort_memberships", "select"): [],
            ("users", "select"): [{"id": "admin-1", "display_name": "GV 1"}, {"id": "admin-2", "display_name": "GV 2"}],
        },
        project_select=True,
    )
    with patch.object(essay_service, "supabase_admin", fake):
        all_active = essay_service.list_essays_page(review_view="all_active", now=fixed_now)
        queued = essay_service.list_essays_page(review_view="queued", now=fixed_now)
        my_claims = essay_service.list_essays_page(review_view="my_claims", claimed_by="admin-1", now=fixed_now)
        delivered = essay_service.list_essays_page(review_view="delivered", now=fixed_now)
        with pytest.raises(HTTPException) as bad_exc:
            essay_service.list_essays_page(review_view="bogus", now=fixed_now)

    assert bad_exc.value.status_code == 400
    assert {r["id"] for r in all_active["items"]} == {"e-q", "e-mine", "e-other"}
    assert [r["id"] for r in queued["items"]] == ["e-q"]
    assert [r["id"] for r in my_claims["items"]] == ["e-mine"]
    assert [r["id"] for r in delivered["items"]] == ["e-deliv"]
    assert delivered["remaining"] == 0


def test_list_essays_page_overdue_fails_closed_without_threshold_and_never_uses_deadline(monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    fake = _PagedPostgrestSupabase(responses={
        ("writing_essays", "select"): [{
            "id": "e-1", "student_id": "s-1", "task_type": "task2", "status": "graded",
            "analysis_level": 3, "selected_model": "m", "word_count": 260,
            "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
            "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        }],
        ("writing_assignments", "select"): [{"id": "a-1", "essay_id": "e-1", "deadline": "2020-01-01T00:00:00Z"}],
        ("writing_feedback", "select"): [],
        ("students", "select"): [{"id": "s-1", "full_name": "Lan", "student_code": "S1"}],
        ("student_cohort_memberships", "select"): [],
        ("class_lessons", "select"): [],
        ("instructor_reviews", "select"): [],
    })
    with patch.object(essay_service, "supabase_admin", fake):
        with pytest.raises(HTTPException) as exc:
            essay_service.list_essays_page(overdue=True, overdue_hours=None, now=fixed_now)
        assert exc.value.status_code == 503
        normal = essay_service.list_essays_page(sort="next_lesson", overdue=False, overdue_hours=None, now=fixed_now)
    assert normal["items"][0]["overdue"] is None

    execute_mock = AsyncMock(return_value=MagicMock(scalar_one=lambda: {"total": 0, "remaining": 0, "remaining_today_classes": 0, "items": []}))
    conn_ctx = MagicMock()
    conn_ctx.__aenter__ = AsyncMock(return_value=MagicMock(execute=execute_mock))
    conn_ctx.__aexit__ = AsyncMock(return_value=False)
    fake_engine = MagicMock(connect=lambda: conn_ctx)
    monkeypatch.setattr(essay_service.settings, "DATABASE_URL", "postgresql://u:p@localhost/db")
    essay_service.set_queue_pg_engine(fake_engine, loop_id=0)
    try:
        with pytest.raises(HTTPException) as pg_exc:
            asyncio.run(essay_service.alist_essays_page_pg(overdue=True, overdue_hours=None, now=fixed_now))
        assert pg_exc.value.status_code == 503
        asyncio.run(essay_service.alist_essays_page_pg(review_view="my_claims", claimed_by="admin-1", overdue_hours=48, now=fixed_now))
        assert execute_mock.await_args.args[1]["review_view"] == "my_claims"
        assert execute_mock.await_args.args[1]["claimed_by"] == "admin-1"
    finally:
        essay_service.set_queue_pg_engine(None)


@pytest.mark.parametrize("failing_table", ["writing_feedback_current", "instructor_reviews"])
def test_list_essays_page_fallback_fails_closed_503_on_enrichment_or_review_read_error(failing_table):
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    base_fake = _PagedPostgrestSupabase(responses={
        ("writing_essays", "select"): [{
            "id": "e-1", "student_id": "s-1", "task_type": "task2", "status": "graded",
            "analysis_level": 3, "selected_model": "m", "word_count": 260,
            "created_at": "2026-09-14T00:00:00Z", "delivered_at": None,
            "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        }],
        ("writing_assignments", "select"): [],
        ("writing_feedback_current", "select"): [],
        ("students", "select"): [{"id": "s-1", "full_name": "Lan", "student_code": "S1"}],
        ("student_cohort_memberships", "select"): [],
        ("class_lessons", "select"): [],
        ("instructor_reviews", "select"): [],
    })

    class _FailingTableWrapper:
        def __init__(self, inner, bad_table):
            self._inner = inner
            self._bad = bad_table

        def table(self, name):
            if name == self._bad:
                raise RuntimeError(f"{name} unreachable")
            return self._inner.table(name)

        def rpc(self, *args, **kwargs):
            return self._inner.rpc(*args, **kwargs)

    with patch.object(essay_service, "supabase_admin", _FailingTableWrapper(base_fake, failing_table)):
        with pytest.raises(HTTPException) as exc:
            essay_service.list_essays_page(sort="next_lesson", overdue=False, overdue_hours=24, now=fixed_now)

    assert exc.value.status_code == 503


@pytest.mark.parametrize("failing_table", ["student_cohort_memberships", "class_lessons"])
def test_list_essays_page_delivered_fallback_fails_closed_503_on_cohort_or_lesson_error(failing_table):
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    base_fake = _PagedPostgrestSupabase(responses={
        ("writing_essays", "select"): [{
            "id": "e-1", "student_id": "s-1", "task_type": "task2", "status": "delivered",
            "analysis_level": 3, "selected_model": "m", "word_count": 260,
            "created_at": "2026-09-14T00:00:00Z", "delivered_at": "2026-09-14T12:00:00Z",
            "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        }],
        ("writing_assignments", "select"): [],
        ("writing_feedback_current", "select"): [],
        ("students", "select"): [{"id": "s-1", "full_name": "Lan", "student_code": "S1"}],
        ("student_cohort_memberships", "select"): [{"id": "m-1", "student_id": "s-1", "cohort_id": "c-1", "created_at": "2026-09-01T00:00:00Z"}],
        ("cohorts", "select"): [{"id": "c-1", "name": "C1"}],
        ("class_lessons", "select"): [],
        ("instructor_reviews", "select"): [],
    })

    class _FailingTableWrapper:
        def __init__(self, inner, bad_table):
            self._inner = inner
            self._bad = bad_table

        def table(self, name):
            if name == self._bad:
                raise RuntimeError(f"{name} unreachable")
            return self._inner.table(name)

        def rpc(self, *args, **kwargs):
            return self._inner.rpc(*args, **kwargs)

    with patch.object(essay_service, "supabase_admin", _FailingTableWrapper(base_fake, failing_table)):
        with pytest.raises(HTTPException) as exc:
            essay_service.list_essays_page(status="delivered", sort="next_lesson", overdue=False, overdue_hours=24, now=fixed_now)
    assert exc.value.status_code == 503


def test_list_essays_page_waited_from_ignores_human_composed_edits_across_paths():
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    ai_done_old = "2026-09-14T00:00:00Z"
    ai_done_new = "2026-09-15T05:30:00Z"
    human_edit_ts = "2026-09-15T05:50:00Z"
    essays = [
        {
            "id": "e-edited", "student_id": "s-1", "task_type": "task2", "status": "reviewed",
            "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 260,
            "created_at": "2026-09-13T23:00:00Z", "delivered_at": None,
            "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        },
        {
            "id": "e-fresh", "student_id": "s-2", "task_type": "task2", "status": "graded",
            "analysis_level": 3, "selected_model": "gemini-2.5-pro", "word_count": 260,
            "created_at": "2026-09-15T05:25:00Z", "delivered_at": None,
            "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        },
    ]
    feedback_rows = [
        {"id": "fb-1-ai", "essay_id": "e-edited", "version": 1, "source": "ai_standard", "model_used": "gemini-2.5-pro", "created_at": ai_done_old, "overall_band_score": 6.5},
        {"id": "fb-1-edit", "essay_id": "e-edited", "version": 2, "source": "composed", "model_used": "composed", "created_at": human_edit_ts, "overall_band_score": 7.0},
        {"id": "fb-2-ai", "essay_id": "e-fresh", "version": 1, "source": "ai_standard", "model_used": "gemini-2.5-pro", "created_at": ai_done_new, "overall_band_score": 6.0},
    ]
    shared_responses = {
        ("writing_essays", "select"): essays,
        ("writing_feedback", "select"): feedback_rows,
        ("writing_assignments", "select"): [],
        ("students", "select"): [{"id": "s-1", "full_name": "Lan", "student_code": "S1"}, {"id": "s-2", "full_name": "Minh", "student_code": "S2"}],
        ("student_cohort_memberships", "select"): [
            {"id": "m-1", "student_id": "s-1", "cohort_id": "c-1", "is_active": True, "created_at": "2026-09-01T00:00:00Z"},
            {"id": "m-2", "student_id": "s-2", "cohort_id": "c-1", "is_active": True, "created_at": "2026-09-01T00:00:00Z"},
        ],
        ("cohorts", "select"): [{"id": "c-1", "name": "C1"}],
        ("class_lessons", "select"): [{"id": "l-1", "cohort_id": "c-1", "lesson_date": "2026-09-16"}],
        ("instructor_reviews", "select"): [],
    }
    fallback_fake = _PagedPostgrestSupabase(responses=shared_responses, project_select=True)
    with patch.object(essay_service, "supabase_admin", fallback_fake):
        fallback_page = essay_service.list_essays_page(sort="next_lesson", overdue=False, overdue_hours=24, now=fixed_now)
        overdue_only = essay_service.list_essays_page(overdue=True, overdue_hours=24, now=fixed_now)

    assert [r["id"] for r in fallback_page["items"]] == ["e-edited", "e-fresh"]
    assert fallback_page["items"][0]["waited_from"] == ai_done_old
    assert fallback_page["items"][0]["overdue"] is True
    assert [r["id"] for r in overdue_only["items"]] == ["e-edited"]

    rpc_fake = _PagedPostgrestSupabase(responses={
        **shared_responses,
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-edited", "e-fresh"],
            "essay_rows": [
                {**essays[0], "student_full_name": "Lan", "student_code": "S1", "deadline": None},
                {**essays[1], "student_full_name": "Minh", "student_code": "S2", "deadline": None},
            ],
            "total": 2,
        },
    })
    with patch.object(essay_service, "supabase_admin", rpc_fake):
        rpc_page = essay_service.list_essays_page(sort="next_lesson", overdue=False, overdue_hours=24, now=fixed_now)
    assert rpc_page["items"][0]["waited_from"] == ai_done_old
    assert rpc_page["items"][0]["overdue"] is True

    pg_sql = essay_service._PG_QUEUE_SQL.text
    assert "FROM public.writing_feedback AS wf" in pg_sql
    assert "COALESCE(wf.source, '') <> 'composed'" in pg_sql
    assert "COALESCE(wf.model_used, '') <> 'composed'" in pg_sql


@pytest.mark.parametrize("sort", ["recent", "next_lesson"])
@pytest.mark.parametrize("failing_table", ["class_lessons", "cohorts"])
def test_list_essays_page_delivered_rpc_fails_closed_503_on_cohort_or_lesson_error(sort, failing_table):
    fixed_now = datetime(2026, 9, 15, 6, 0, tzinfo=timezone.utc)
    delivered_row = {
        "id": "e-deliv-rpc", "student_id": "s-1", "task_type": "task2", "status": "delivered",
        "analysis_level": 3, "selected_model": "m", "word_count": 260,
        "created_at": "2026-09-14T00:00:00Z", "delivered_at": "2026-09-14T12:00:00Z",
        "error_message": None, "sitting_id": None, "grading_skipped_at": None,
        "student_full_name": "Lan", "student_code": "S1", "deadline": None,
    }
    base_fake = _PagedPostgrestSupabase(responses={
        ("fn_admin_writing_queue_page", "rpc"): {
            "essay_ids": ["e-deliv-rpc"],
            "essay_rows": [delivered_row],
            "total": 1,
        },
        ("writing_essays", "select"): [delivered_row],
        ("students", "select"): [{"id": "s-1", "full_name": "Lan", "student_code": "S1"}],
        ("writing_assignments", "select"): [],
        ("writing_feedback", "select"): [],
        ("student_cohort_memberships", "select"): [{"id": "m-1", "student_id": "s-1", "cohort_id": "c-1", "is_active": True, "created_at": "2026-09-01T00:00:00Z"}],
        ("cohorts", "select"): [{"id": "c-1", "name": "C1"}],
        ("class_lessons", "select"): [],
        ("instructor_reviews", "select"): [],
    })

    class _FailingTableWrapper:
        def __init__(self, inner, bad_table):
            self._inner = inner
            self._bad = bad_table

        def table(self, name):
            if name == self._bad:
                raise RuntimeError(f"{name} unreachable")
            return self._inner.table(name)

        def rpc(self, *args, **kwargs):
            return self._inner.rpc(*args, **kwargs)

    with patch.object(essay_service, "supabase_admin", _FailingTableWrapper(base_fake, failing_table)):
        with pytest.raises(HTTPException) as exc:
            essay_service.list_essays_page(status="delivered", sort=sort, overdue=False, overdue_hours=24, now=fixed_now)
    assert exc.value.status_code == 503

    assert exc.value.status_code == 503
