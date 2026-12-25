"""Tests for AI-FAIL-TRUTH-1 Phần A (Mục 982 · D-1262): concurrent full-test pronunciation."""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

import routers.pronunciation as pron
from services.rate_limit import PaidAIQuotaRefused


def _sample(part: int, rid: str):
    return SimpleNamespace(
        part=part,
        response_id=rid,
        duration_seconds=10.0,
        audio_start_s=None,
        audio_end_s=None,
        selection_reason="longest",
        low_confidence_sample=False,
    )


def _setup(monkeypatch, *, cached_map=None, assess_impl=None, upsert_log=None):
    cached_map = cached_map or {}
    upsert_log = upsert_log if upsert_log is not None else []
    responses = [
        {
            "id": f"r{p}",
            "session_id": "s1",
            "question_id": f"q{p}",
            "audio_storage_path": f"p/{p}.wav",
            "audio_url": None,
            "transcript": "hello",
            "duration_seconds": 10.0,
            "feedback": {"band_p": 6.0},
            "overall_band": 6.0,
            "transcript_reliability": 1.0,
            "final_band_p": None,
        }
        for p in (1, 2, 3)
    ]
    questions = [
        {"id": f"q{p}", "session_id": "s1", "part": p, "question_text": f"Q{p}"}
        for p in (1, 2, 3)
    ]

    class _Q:
        def __init__(self, table):
            self.table = table

        def select(self, *_a, **_k): return self
        def update(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def in_(self, *_a, **_k): return self
        def order(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self

        def execute(self):
            if self.table == "sessions":
                return SimpleNamespace(data=[{"id": "s1", "user_id": "u1", "overall_band": 6.0}])
            if self.table == "responses":
                return SimpleNamespace(data=responses)
            if self.table == "questions":
                return SimpleNamespace(data=questions)
            return SimpleNamespace(data=[])

    class _DB:
        def table(self, name):
            return _Q(name)

    monkeypatch.setattr(pron, "supabase_admin", _DB())
    monkeypatch.setattr(pron, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(pron, "require_speaking_entitlement", lambda *_a, **_k: None)
    monkeypatch.setattr(pron, "update_session_bands", lambda *_a, **_k: None)
    monkeypatch.setattr(pron, "select_part1_sample", lambda _resps: _sample(1, "r1"))
    monkeypatch.setattr(pron, "select_part2_sample", lambda _resps: _sample(2, "r2"))
    monkeypatch.setattr(pron, "select_part3_sample", lambda _resps: _sample(3, "r3"))
    monkeypatch.setattr(
        pron, "_find_cached_part_row",
        lambda resps: cached_map.get(int(resps[0]["id"][1:])) if resps else None,
    )
    monkeypatch.setattr(
        pron, "_cached_sample_result",
        lambda row: {
            "response_id": row["id"],
            "pronunciation_score": 70.0,
            "fluency_score": 70.0,
            "accuracy_score": 70.0,
            "completeness_score": 70.0,
            "prosody_score": 70.0,
            "short_summary": [],
            "words": [],
            "selection_reason": "cached",
            "duration_seconds": 10.0,
            "audio_start_s": None,
            "audio_end_s": None,
            "low_confidence_sample": False,
        },
    )
    monkeypatch.setattr(
        pron, "_download_audio_bytes",
        AsyncMock(return_value=(b"audio", "audio/wav")),
    )
    monkeypatch.setattr(
        pron, "_prepare_assessment_audio",
        lambda b, ct, _s: (b, ct, 10.0),
    )
    monkeypatch.setattr(
        pron, "_resolve_assessed_window",
        lambda _s, **_k: ("full", None, None, "longest"),
    )
    monkeypatch.setattr(
        pron, "_upsert_pronunciation",
        lambda rid, res, extra=None: upsert_log.append((rid, res["pronunciation_score"], extra)),
    )
    monkeypatch.setattr(pron.azure_pronunciation, "assess_pronunciation", assess_impl)
    return upsert_log


def _call():
    return asyncio.run(
        pron.assess_full_test_pronunciation("s1", body=pron.FullPronRequest(), authorization="Bearer t")
    )


@pytest.mark.parametrize("failing_part", [1, 2, 3])
def test_one_part_http_error_still_assesses_and_saves_siblings(monkeypatch, failing_part):
    called = []

    async def fake_assess(**kw):
        rid = kw["usage_resource_id"]
        called.append(rid)
        if rid == f"r{failing_part}":
            raise httpx.ReadTimeout("azure timeout")
        score = {"r1": 60.0, "r2": 75.0, "r3": 90.0}[rid]
        return {
            "pronunciation_score": score,
            "fluency_score": score,
            "accuracy_score": score,
            "completeness_score": score,
            "prosody_score": score,
            "short_summary": [],
            "words": [],
        }

    saved = _setup(monkeypatch, assess_impl=fake_assess)
    out = _call()

    assert set(called) == {"r1", "r2", "r3"}
    # The parts save from separate threads, so the save order is not fixed.
    assert sorted(r[0] for r in saved) == [f"r{p}" for p in (1, 2, 3) if p != failing_part]
    assert list(out["samples"].keys()) == ["part1", "part2", "part3"]
    assert out["samples"][f"part{failing_part}"] is None
    assert out["samples_assessed"] == 2


def test_all_three_timeouts_run_concurrently_and_return_200_zero_samples(monkeypatch):
    async def slow_timeout(**_kw):
        await asyncio.sleep(0.15)
        raise httpx.ReadTimeout("timeout")

    saved = _setup(monkeypatch, assess_impl=slow_timeout)
    t0 = time.perf_counter()
    out = _call()
    elapsed = time.perf_counter() - t0

    assert saved == []
    assert out["samples_assessed"] == 0
    assert out["overall_pron_score"] is None
    assert list(out["samples"].keys()) == ["part1", "part2", "part3"]
    # Three 0.15s waits concurrently finish far faster than 0.45s sequential.
    assert elapsed < 0.35, f"expected concurrent waits, got {elapsed:.3f}s"


def test_paid_ai_quota_refused_waits_for_siblings_to_save_and_reraises(monkeypatch):
    async def mixed(**kw):
        rid = kw["usage_resource_id"]
        if rid == "r1":
            raise PaidAIQuotaRefused(
                SimpleNamespace(status_code=503, detail="paused"),
                feature="pronunciation",
            )
        await asyncio.sleep(0.05)
        return {
            "pronunciation_score": 80.0,
            "fluency_score": 80.0,
            "accuracy_score": 80.0,
            "completeness_score": 80.0,
            "prosody_score": 80.0,
            "short_summary": [],
            "words": [],
        }

    saved = _setup(monkeypatch, assess_impl=mixed)
    with pytest.raises(PaidAIQuotaRefused):
        _call()
    assert sorted(r[0] for r in saved) == ["r2", "r3"]


def test_unexpected_error_reraises_in_part_order_after_siblings_save(monkeypatch):
    class _Err1(Exception):
        pass

    class _Err2(Exception):
        pass

    async def mixed(**kw):
        rid = kw["usage_resource_id"]
        if rid == "r1":
            await asyncio.sleep(0.05)
            raise _Err1("p1")
        if rid == "r2":
            raise _Err2("p2")
        await asyncio.sleep(0.05)
        return {
            "pronunciation_score": 70.0,
            "fluency_score": 70.0,
            "accuracy_score": 70.0,
            "completeness_score": 70.0,
            "prosody_score": 70.0,
            "short_summary": [],
            "words": [],
        }

    saved = _setup(monkeypatch, assess_impl=mixed)
    with pytest.raises(_Err1):
        _call()
    assert [r[0] for r in saved] == ["r3"]


def test_retry_after_timeout_only_calls_azure_for_missing_part(monkeypatch):
    called = []

    async def only_missing(**kw):
        rid = kw["usage_resource_id"]
        called.append(rid)
        return {
            "pronunciation_score": 82.0,
            "fluency_score": 82.0,
            "accuracy_score": 82.0,
            "completeness_score": 82.0,
            "prosody_score": 82.0,
            "short_summary": [],
            "words": [],
        }

    saved = _setup(
        monkeypatch,
        cached_map={1: {"id": "r1"}, 3: {"id": "r3"}},
        assess_impl=only_missing,
    )
    out = _call()
    assert called == ["r2"]
    assert [r[0] for r in saved] == ["r2"]
    assert out["samples_assessed"] == 3
    assert out["overall_pron_score"] == round((70.0 + 82.0 + 70.0) / 3, 1)
