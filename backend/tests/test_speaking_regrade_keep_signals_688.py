"""Mục 688 Phần A (D-810): SPEAKING-REGRADE-KEEP-SIGNALS-1 tests."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin, grading as grading_mod
from routers.admin import sessions as admin_sessions


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters = []
        self.limit_n = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        vals = set(vals)
        self.filters.append(lambda r: r.get(col) in vals)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        self.db.ops.append((self.table, self.op))
        if (self.table, self.op) in self.db.fail_ops:
            raise RuntimeError(f"boom on {self.table}.{self.op}")
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            matched = [dict(r) for r in rows if all(f(r) for f in self.filters)]
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return _Res(matched)
        if self.op == "insert":
            batch = self.payload if isinstance(self.payload, list) else [self.payload]
            rows.extend(dict(r) for r in batch)
            return _Res(batch)
        if self.op == "update":
            for r in rows:
                if all(f(r) for f in self.filters):
                    r.update(self.payload)
            return _Res([])
        if self.op == "delete":
            self.db.tables[self.table] = [r for r in rows if not all(f(r) for f in self.filters)]
            return _Res([])
        return _Res([])


class _FakeStorageBucket:
    def download(self, _path):
        return b"fake-audio-bytes"


class _FakeStorage:
    def from_(self, _bucket):
        return _FakeStorageBucket()


class _FakeDB:
    def __init__(self, **tables):
        self.tables: dict[str, list[dict]] = {
            "responses": [],
            "grammar_recommendations": [],
        }
        self.tables.update(tables)
        self.ops: list[tuple[str, str]] = []
        self.fail_ops: set[tuple[str, str]] = set()
        self.storage = _FakeStorage()

    def table(self, name: str):
        return _Query(self, name)


def _patch_regrade(monkeypatch, db: _FakeDB, new_grading: dict, *, stt_text=None):
    monkeypatch.setattr(admin_sessions, "supabase_admin", db)
    monkeypatch.setattr(grading_mod, "supabase_admin", db)
    monkeypatch.setattr(admin, "supabase_admin", db)
    grade_mock = AsyncMock(side_effect=lambda **_k: dict(new_grading))
    monkeypatch.setattr(admin_sessions, "_claude_grade", grade_mock)
    monkeypatch.setattr(admin_sessions, "log_fallback_events", lambda **_k: None)
    monkeypatch.setattr(admin_sessions.ai_usage_logger, "schedule_usage_log", lambda *_a, **_k: None)
    monkeypatch.setattr(admin_sessions.ai_usage_logger, "log_whisper_async", lambda **_k: None)
    if stt_text is not None:
        monkeypatch.setattr(
            admin_sessions,
            "transcribe_from_bytes",
            AsyncMock(return_value={"transcript": stt_text, "transcript_model": "whisper-1", "duration_seconds": 12.0}),
        )
    return grade_mock


def _sample_rec(slug="past-simple", issue="Past tense error"):
    return {
        "issue": issue,
        "slug": slug,
        "category": "tenses",
        "title": "Past Simple",
        "score": 0.9,
        "anchor": None,
    }


def _old_feedback(**over):
    fb = {
        "band_fc": 5.5, "band_lr": 5.5, "band_gra": 5.5, "overall_band": 5.5,
        "off_topic_verdict": {"is_on_topic": False, "reasoning": "did not answer prompt"},
        "off_topic_penalty_applied": True,
        "length_warning": True,
        "audio_duration_seconds": 18.4,
        "length_soft_threshold": 40,
        "grammar_check": {"errors": [{"span": "I go yesterday"}]},
        "pronunciation": {"accuracy": 82},
        "vocab_recommendations": [{"word": "commute"}],
        "model_used": "old-model",
        "prompt_version": "v1",
    }
    fb.update(over)
    return fb


def _resp(
    rid="r1",
    *,
    transcript=(
        "I went to work yesterday morning and met many colleagues in the conference room "
        "to discuss our upcoming quarterly plan and share practical ideas about improving "
        "customer communication while keeping every project deadline realistic and clear "
        "for the entire engineering and design teams."
    ),
    mode="practice", recorded_at=None, persisted_at=None, feedback=None,
):
    return {
        "id": rid,
        "session_id": "s1",
        "question_id": "q1",
        "transcript": transcript,
        "audio_storage_path": "u1/s1/q1.webm",
        "audio_url": None,
        "grading_status": "completed",
        "regrade_count": 0,
        "recorded_at": recorded_at,
        "persisted_at": persisted_at,
        "pronunciation_score": None,
        "pronunciation_fluency": None,
        "feedback": json.dumps(feedback) if isinstance(feedback, dict) else feedback,
    }


def _session(mode="practice"):
    return {"id": "s1", "user_id": "u1", "part": 1, "mode": mode}


def test_preserves_signals_applies_off_topic_cap_and_strips_vocab_evidence_while_replacing_recs_in_order(monkeypatch):
    old_ts = (datetime.now(timezone.utc) - timedelta(days=60)).isoformat()
    db = _FakeDB(
        responses=[_resp(recorded_at=old_ts, feedback=_old_feedback())],
        grammar_recommendations=[
            {"id": "old-rec-1", "response_id": "r1", "recommended_slug": "subject-verb-agreement", "created_at": old_ts},
        ],
    )
    new_grading = {
        "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
        "model_used": "new-model", "prompt_version": "v2",
        "vocabulary_evidence": [{"internal": True}],
        "grammar_recommendations": [_sample_rec("past-simple")],
    }
    _patch_regrade(monkeypatch, db, new_grading)

    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    # Mục 753 (D-929 / D-918): practice off-topic caps overall at 5.0 while keeping FC.
    assert out["overall_band"] == 5.0

    saved_fb = json.loads(db.tables["responses"][0]["feedback"])
    assert saved_fb["length_warning"] is True
    assert saved_fb["audio_duration_seconds"] == 18.4
    assert saved_fb["length_soft_threshold"] == 40
    assert saved_fb["grammar_check"] == {"errors": [{"span": "I go yesterday"}]}
    assert saved_fb["pronunciation"] == {"accuracy": 82}
    assert saved_fb["vocab_recommendations"] == [{"word": "commute"}]
    assert saved_fb["off_topic_verdict"] == {"is_on_topic": False, "reasoning": "did not answer prompt"}
    assert saved_fb["off_topic_penalty_applied"] is True
    assert saved_fb["band_fc"] == 6.0
    assert "vocabulary_evidence" not in saved_fb
    assert saved_fb["model_used"] == "new-model"
    assert saved_fb["prompt_version"] == "v2"

    # Grammar recs replaced with original timestamp (60 days ago), rec_id matches feedback blob.
    recs = db.tables["grammar_recommendations"]
    assert len(recs) == 1
    assert recs[0]["recommended_slug"] == "past-simple"
    assert recs[0]["created_at"] == old_ts
    assert saved_fb["grammar_recommendations"][0]["rec_id"] == recs[0]["id"]

    # Exact write ordering: insert new recs -> update responses -> delete old recs.
    assert db.ops.index(("grammar_recommendations", "insert")) < db.ops.index(("responses", "update"))
    assert db.ops.index(("responses", "update")) < db.ops.index(("grammar_recommendations", "delete"))


def test_retranscribed_drops_grammar_check_and_vocab_recs_but_keeps_length_and_pronunciation(monkeypatch):
    db = _FakeDB(
        responses=[_resp(transcript="hi", feedback=_old_feedback())],
    )
    new_grading = {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0}
    _patch_regrade(
        monkeypatch, db, new_grading,
        stt_text="Actually I spoke much longer than two words about my favorite hobby.",
    )

    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert out["re_transcribed"] is True
    saved_fb = json.loads(db.tables["responses"][0]["feedback"])
    assert saved_fb["length_warning"] is True
    assert saved_fb["audio_duration_seconds"] == 18.4
    assert saved_fb["length_soft_threshold"] == 40
    assert saved_fb["pronunciation"] == {"accuracy": 82}
    assert "grammar_check" not in saved_fb
    assert "vocab_recommendations" not in saved_fb
    assert "off_topic_verdict" not in saved_fb


@pytest.mark.parametrize("raw_fb", [None, "{not-valid-json", json.dumps({"_failed": True, "grammar_check": {"x": 1}})])
def test_corrupt_or_failed_old_feedback_does_not_crash_regrade(monkeypatch, raw_fb):
    db = _FakeDB(responses=[_resp(feedback=raw_fb)])
    _patch_regrade(monkeypatch, db, {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0})
    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert out["overall_band"] == 6.0
    saved_fb = json.loads(db.tables["responses"][0]["feedback"])
    assert "grammar_check" not in saved_fb


def test_prior_read_failure_returns_503_with_zero_ai_calls(monkeypatch):
    db = _FakeDB(responses=[_resp(feedback=_old_feedback())])
    db.fail_ops.add(("responses", "select"))
    grade_mock = _patch_regrade(monkeypatch, db, {"overall_band": 6.0})

    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert exc.value.status_code == 503
    assert grade_mock.call_count == 0


def test_responses_update_failure_rolls_back_inserted_recs_and_keeps_old_recs(monkeypatch):
    old_ts = (datetime.now(timezone.utc) - timedelta(days=50)).isoformat()
    db = _FakeDB(
        responses=[_resp(recorded_at=old_ts, feedback=_old_feedback(off_topic_verdict=None))],
        grammar_recommendations=[
            {"id": "old-rec-1", "response_id": "r1", "recommended_slug": "old-slug", "created_at": old_ts},
        ],
    )
    db.fail_ops.add(("responses", "update"))
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("new-slug")]},
    )

    with pytest.raises(RuntimeError):
        asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))

    assert [r["id"] for r in db.tables["grammar_recommendations"]] == ["old-rec-1"]


def test_rollback_delete_failure_logs_and_reraises_original_error(monkeypatch, caplog):
    db = _FakeDB(
        responses=[_resp(recorded_at="2026-10-01T00:00:00+00:00", feedback=_old_feedback())],
    )
    db.fail_ops.add(("responses", "update"))
    db.fail_ops.add(("grammar_recommendations", "delete"))
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("new-slug")]},
    )

    with caplog.at_level("WARNING"), pytest.raises(RuntimeError, match="responses.update"):
        asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert any("could not roll back new grammar_recommendations" in r.message for r in caplog.records)


def test_grammar_recs_insert_failure_keeps_old_rows_and_still_updates_response(monkeypatch):
    old_ts = "2026-10-01T00:00:00+00:00"
    db = _FakeDB(
        responses=[_resp(recorded_at=old_ts, feedback=_old_feedback(off_topic_verdict=None))],
        grammar_recommendations=[
            {"id": "old-rec-1", "response_id": "r1", "recommended_slug": "old-slug", "created_at": old_ts},
        ],
    )
    db.fail_ops.add(("grammar_recommendations", "insert"))
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("new-slug")]},
    )

    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert out["overall_band"] == 6.0
    assert [r["id"] for r in db.tables["grammar_recommendations"]] == ["old-rec-1"]


def test_old_recs_read_failure_keeps_only_the_old_set_and_still_updates_response(monkeypatch):
    old_ts = "2026-10-01T00:00:00+00:00"
    db = _FakeDB(
        responses=[_resp(recorded_at=old_ts, feedback=_old_feedback(off_topic_verdict=None))],
        grammar_recommendations=[
            {"id": "old-rec-1", "response_id": "r1", "recommended_slug": "old-slug", "created_at": old_ts},
        ],
    )
    db.fail_ops.add(("grammar_recommendations", "select"))
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("new-slug")]},
    )

    out = asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert out["overall_band"] == 6.0
    assert db.tables["responses"][0]["overall_band"] == 6.0
    assert [r["id"] for r in db.tables["grammar_recommendations"]] == ["old-rec-1"]


def test_empty_new_recs_still_deletes_old_practice_recs_after_update(monkeypatch):
    db = _FakeDB(
        responses=[_resp(recorded_at="2026-10-01T00:00:00+00:00", feedback=_old_feedback())],
        grammar_recommendations=[
            {"id": "old-rec-1", "response_id": "r1", "recommended_slug": "old-slug", "created_at": "2026-10-01T00:00:00+00:00"},
        ],
    )
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0, "grammar_recommendations": []},
    )
    asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert db.tables["grammar_recommendations"] == []


def test_test_mode_never_touches_grammar_recommendations_table(monkeypatch):
    db = _FakeDB(responses=[_resp(feedback=_old_feedback())])
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("past-simple")]},
    )
    asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("test_full"), "Q?", "a@b.c"))
    assert not any(tbl == "grammar_recommendations" for tbl, _op in db.ops)


def test_new_rec_falls_back_to_recorded_at_then_persisted_at_never_now(monkeypatch):
    persisted_ts = "2026-09-15T08:00:00+00:00"
    db = _FakeDB(responses=[_resp(recorded_at=None, persisted_at=persisted_ts, feedback=_old_feedback())])
    _patch_regrade(
        monkeypatch, db,
        {"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "overall_band": 6.0,
         "grammar_recommendations": [_sample_rec("past-simple")]},
    )
    asyncio.run(admin_sessions._run_regrade_response(db.tables["responses"][0], _session("practice"), "Q?", "a@b.c"))
    assert db.tables["grammar_recommendations"][0]["created_at"] == persisted_ts
