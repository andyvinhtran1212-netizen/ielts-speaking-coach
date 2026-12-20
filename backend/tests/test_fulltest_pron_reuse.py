"""SPK-FULLTEST-PRON-REUSE-1 (D-391): whole-test P reuses already-graded answers.

A Part with at least one answer whose pronunciation is already graded costs 0
Azure calls; a Part with none costs exactly one. Fake DB + counting fake Azure;
no network.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import AsyncMock

sys.path.insert(0, str(Path(__file__).parent.parent))
sys.path.insert(0, str(Path(__file__).parent))

import pytest

from routers import pronunciation as pron_router
from services.pronunciation_sampling import SelectedSample
from test_k_g4_3a_ai_killswitch_tts_cache import SESSION_ID, USER_ID, _MemPronDB, _run

_FB = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})


def _answer(rid: str, qid: str, duration: float, graded_score: float | None = None) -> dict:
    row = {
        "id": rid, "session_id": SESSION_ID, "question_id": qid,
        "audio_storage_path": f"p/{rid}.webm", "audio_url": None,
        "duration_seconds": duration, "feedback": _FB, "overall_band": 6.0,
        "transcript_reliability": "high",
    }
    if graded_score is not None:
        row.update({
            "pronunciation_status": "completed", "pronunciation_score": graded_score,
            "pronunciation_fluency": graded_score, "pronunciation_accuracy": graded_score,
            "pronunciation_completeness": graded_score,
            "pronunciation_payload": json.dumps({"NBest": [{
                "PronScore": graded_score, "FluencyScore": graded_score,
                "AccuracyScore": graded_score, "CompletenessScore": graded_score, "Words": [],
            }]}),
        })
    return row


def _state(responses: list[dict]) -> dict:
    return {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed",
                      "class_assignment_item_id": None, "overall_band": 6.0, "band_p": 6.0}],
        "questions": [{"id": "q1", "part": 1}, {"id": "q2", "part": 2}, {"id": "q3", "part": 3}],
        "responses": responses,
    }


def _wire(monkeypatch, state: dict) -> list[str]:
    azure_calls: list[str] = []

    async def _assess(**kwargs):
        azure_calls.append(kwargs["usage_resource_id"])
        return {
            "pronunciation_score": 90.0, "fluency_score": 90.0, "accuracy_score": 90.0,
            "completeness_score": 90.0, "prosody_score": 90.0, "short_summary": [], "words": [],
            "raw_payload": {"NBest": [{"PronScore": 90.0, "FluencyScore": 90.0, "AccuracyScore": 90.0,
                                       "CompletenessScore": 90.0, "Words": []}]},
        }

    monkeypatch.setattr(pron_router, "supabase_admin", _MemPronDB(state))
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", AsyncMock(return_value=(b"audio", "audio/webm")))
    monkeypatch.setattr(pron_router, "extract_audio_segment", lambda *_a: b"trimmed-wav")
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _assess)
    monkeypatch.setattr(pron_router, "update_session_bands", lambda *_a: None)
    return azure_calls


def test_every_part_graded_costs_zero_azure_calls(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    state = _state([
        _answer("a1", "q1", 15.0, 70.0),
        _answer("a2", "q2", 90.0, 60.0),
        _answer("a3", "q3", 20.0, 80.0),
    ])
    azure_calls = _wire(monkeypatch, state)

    out = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))

    assert azure_calls == []
    assert out["overall_pron_score"] == 70.0
    assert {k: v["response_id"] for k, v in out["samples"].items()} == {"part1": "a1", "part2": "a2", "part3": "a3"}
    # No fabricated 10–45 s window for the reused Part 2 answer.
    assert out["samples"]["part2"]["audio_start_s"] is None
    assert out["samples"]["part2"]["audio_end_s"] is None


def test_part_without_graded_answer_costs_exactly_one_call(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    state = _state([_answer("a1", "q1", 15.0)])
    azure_calls = _wire(monkeypatch, state)

    out = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))

    assert azure_calls == ["a1"]
    assert out["samples"]["part1"]["pronunciation_score"] == 90.0


def test_mixed_two_graded_parts_one_ungraded_costs_one_call(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    state = _state([
        _answer("a1", "q1", 15.0, 70.0),
        _answer("a2", "q2", 90.0),          # Part 2 never graded for pronunciation
        _answer("a3", "q3", 20.0, 80.0),
    ])
    azure_calls = _wire(monkeypatch, state)

    out = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))

    assert azure_calls == ["a2"]
    assert out["samples"]["part1"]["pronunciation_score"] == 70.0
    assert out["samples"]["part2"]["pronunciation_score"] == 90.0
    assert out["samples"]["part3"]["pronunciation_score"] == 80.0
    assert out["overall_pron_score"] == 80.0


def test_graded_part_is_reused_even_when_random_pick_lands_on_ungraded_answer(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    state = _state([
        _answer("ungraded", "q1", 30.0),
        _answer("graded", "q1", 14.0, 75.0),
    ])
    azure_calls = _wire(monkeypatch, state)
    monkeypatch.setattr(pron_router, "select_part1_sample", lambda rows: SelectedSample(
        response_id="ungraded", part=1, duration_seconds=30.0,
        selection_reason="Random sample from Part 1 answers ≥12 s", audio_start_s=None, audio_end_s=None,
    ))

    out = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))

    assert azure_calls == []
    assert out["samples"]["part1"]["response_id"] == "graded"
    assert out["samples"]["part1"]["pronunciation_score"] == 75.0


def test_kill_switch_still_serves_fully_graded_test(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    state = _state([_answer("a1", "q1", 15.0, 70.0), _answer("a2", "q2", 90.0, 60.0)])
    azure_calls = _wire(monkeypatch, state)

    out = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))

    assert azure_calls == []
    assert out["samples_assessed"] == 2


def test_find_cached_part_row_longest_graded_then_id():
    rows = [
        _answer("u", "q1", 40.0),
        _answer("short", "q1", 5.0, 60.0),
        _answer("b", "q1", 25.0, 65.0),
        _answer("a", "q1", 25.0, 70.0),
    ]
    assert pron_router._find_cached_part_row(rows)["id"] == "a"
    assert pron_router._find_cached_part_row(list(reversed(rows)))["id"] == "a"


def test_find_cached_part_row_prefers_stored_full_test_sample():
    rows = [_answer("s", "q1", 30.0, 65.0), _answer("ft", "q1", 10.0, 80.0)]
    payload = json.loads(rows[1]["pronunciation_payload"])
    payload["sample_meta"] = {"full_test_sample": True, "assessed_scope": "full"}
    rows[1]["pronunciation_payload"] = json.dumps(payload)
    assert pron_router._find_cached_part_row(rows)["id"] == "ft"


def test_find_cached_part_row_none_when_no_answer_graded():
    rows = [_answer("u1", "q1", 20.0), {**_answer("u2", "q1", 30.0), "pronunciation_status": "failed",
                                        "pronunciation_score": None}]
    assert pron_router._find_cached_part_row(rows) is None


def test_repeat_calls_on_graded_test_return_same_sample_and_aggregate(monkeypatch):
    """Andy's HOLD on #3453: Part 1/3 selectors are random; reuse must not follow them."""
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    state = _state([
        _answer("p1a", "q1", 20.0, 60.0),
        _answer("p1b", "q1", 20.0, 90.0),
        _answer("p3a", "q3", 25.0, 50.0),
        _answer("p3b", "q3", 25.0, 85.0),
    ])
    azure_calls = _wire(monkeypatch, state)
    picks = iter(["p1a", "p1b", "p1b", "p1a"])
    picks3 = iter(["p3b", "p3a", "p3a", "p3b"])
    monkeypatch.setattr(pron_router, "select_part1_sample", lambda rows: SelectedSample(
        response_id=next(picks), part=1, duration_seconds=20.0, selection_reason="random",
        audio_start_s=None, audio_end_s=None))
    monkeypatch.setattr(pron_router, "select_part3_sample", lambda rows: SelectedSample(
        response_id=next(picks3), part=3, duration_seconds=25.0, selection_reason="random",
        audio_start_s=None, audio_end_s=None))

    outs = [_run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
            for _ in range(4)]

    assert azure_calls == []
    for out in outs:
        assert out["samples"]["part1"]["response_id"] == "p1a"
        assert out["samples"]["part3"]["response_id"] == "p3a"
        assert out["overall_pron_score"] == outs[0]["overall_pron_score"] == 55.0
        assert out["final_band_p"] == outs[0]["final_band_p"]
