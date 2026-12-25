"""Comprehensive offline tests for Mục 1008 · D-1292 (STT-AB-HARNESS-1)."""

from __future__ import annotations

import asyncio
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from eval.stt_ab import __main__ as cli_main
from eval.stt_ab import (
    SampleSpec,
    build_no_retry_client,
    compute_filler_retention,
    compute_pooled_wer,
    ensure_outside_repo,
    ensure_private_dir,
    evaluate_ab_report,
    load_manifest,
    recompute_report,
    render_report_markdown,
    run_regrade,
    run_stt_ab,
    stt_price_usd,
    validate_local_audio_path,
)
from eval.stt_ab.ledger import read_jsonl
from services import ai_model_overrides, ai_usage_logger, provider_fixtures, whisper


def _make_sample(tmp_path: Path, sid: str, *, ref: str | None = None, bad: bool = False) -> SampleSpec:
    audio = tmp_path / f"secret-student-name-{sid}.webm"
    audio.write_bytes(f"audio-bytes-{sid}".encode("utf-8"))
    return SampleSpec(sample_id=sid, audio_path=audio, part=2, bad_audio=bad, reference=ref, question="Describe a park")


class _FakeSTTClient:
    """In-memory AsyncOpenAI stand-in (zero network, zero real AI)."""

    def __init__(self, fn):
        self._fn = fn
        self.calls: list[tuple[str, str]] = []
        self.audio = SimpleNamespace(transcriptions=SimpleNamespace(create=self._create))

    async def _create(self, **kwargs):
        file_tuple = kwargs["file"]
        fname = file_tuple[0] if isinstance(file_tuple, tuple) else str(file_tuple)
        model = kwargs["model"]
        self.calls.append((model, fname))
        return await self._fn(model, fname, kwargs)


def _fake_resp(text: str, duration: float = 10.0):
    return SimpleNamespace(
        text=text,
        duration=duration,
        language="en",
        segments=[{"start": 0.0, "end": duration, "text": text, "avg_logprob": -0.2, "no_speech_prob": 0.02}],
    )


def _synthetic_ledger_rows(
    n_samples: int,
    *,
    base_text: str,
    cand_text: str,
    base_lat: int = 1000,
    cand_lat: int = 1000,
    bad_count: int = 10,
    ref_count: int = 30,
) -> tuple[list[dict], list[dict]]:
    samples = [
        {
            "sample_id": f"S{i:03d}",
            "part": 2,
            "bad_audio": i < bad_count,
            "reference": base_text if i < ref_count else None,
        }
        for i in range(n_samples)
    ]
    rows: list[dict] = []
    for r in range(3):
        for s in samples:
            for model, txt, lat in (
                ("whisper-1", base_text, base_lat),
                ("gpt-transcribe", cand_text, cand_lat),
            ):
                rows.append(
                    {
                        "sample_id": s["sample_id"],
                        "audio_hash": f"h-{s['sample_id']}",
                        "model": model,
                        "round_idx": r,
                        "status": "success",
                        "latency_ms": lat,
                        "duration_seconds": 10.0,
                        "charged_usd": 0.001,
                        "transcript": txt,
                        "reliability_label": "low" if s["bad_audio"] else "high",
                    }
                )
    return samples, rows


def test_wer_normalization_raw_and_empty_reference():
    wer = compute_pooled_wer([("One two three four five six seven eight nine ten", "One, two three! FOUR five six seven eight nine eleven.")])
    assert wer["wer_pct"] == pytest.approx(10.0)
    assert wer["wer_raw_pct"] > wer["wer_pct"]

    # Numbers, hyphens, and contractions normalize equally.
    same = compute_pooled_wer([("Twenty well-known people don't wait", "20 well known people do not wait")])
    assert same["wer_pct"] == pytest.approx(0.0)

    # Empty reference excluded from denominator and reports added words.
    empty = compute_pooled_wer([("", "hello there world"), ("cat dog", "cat dog")])
    assert empty["empty_ref_count"] == 1
    assert empty["empty_ref_added_words"] == 3
    assert empty["wer_pct"] == pytest.approx(0.0)


def test_filler_retention_variants_alignment_and_marked_like():
    # Variants um/umm/uhm and uh/er/erm match by aligned position; unmarked 'like' ignored.
    res = compute_filler_retention([
        ("I um like coffee and er [like] tea", "I uhm like coffee and erm like tea"),
    ])
    assert res["ref_fillers"] == 3
    assert res["kept_fillers"] == 3
    assert res["retention_pct"] == pytest.approx(100.0)

    # Total count equal (1 'um') but wrong position -> must NOT count as kept.
    misaligned = compute_filler_retention([
        ("um alpha beta gamma delta epsilon", "alpha beta gamma delta epsilon um"),
    ])
    assert misaligned["ref_fillers"] == 1
    assert misaligned["kept_fillers"] == 0


def test_criteria_identical_pass_wer_boundary_59_samples_and_pending_calibration():
    # 60 identical samples -> comparison criteria PASS, both reliability criteria CHỜ HIỆU CHỈNH.
    ref100 = " ".join(f"w{i}" for i in range(100))
    samples, rows = _synthetic_ledger_rows(60, base_text=ref100, cand_text=ref100)
    regrade_rows = []
    for s in samples:
        for stt_m, r in (("whisper-1", 0), ("whisper-1", 1), ("gpt-transcribe", 0)):
            regrade_rows.append(
                {
                    "sample_id": s["sample_id"],
                    "stt_model": stt_m,
                    "round_idx": r,
                    "status": "success",
                    "overall_band": 6.5,
                    "grader_model": "claude-sonnet-test",
                }
            )
    rep = evaluate_ab_report(samples=samples, stt_rows=rows, regrade_rows=regrade_rows)
    by_id = {c["id"]: c["status"] for c in rep["criteria"]}
    assert by_id["wer_delta"] == "ĐẠT"
    assert by_id["band_mae"] == "ĐẠT"
    assert by_id["band_within_half"] == "ĐẠT"
    assert by_id["band_boundary_6_7"] == "ĐẠT"
    assert by_id["duration_unknown"] == "ĐẠT"
    assert by_id["latency_p50"] == "ĐẠT"
    assert by_id["latency_p95"] == "ĐẠT"
    assert by_id["provider_errors"] == "ĐẠT"
    assert by_id["bad_audio_low"] == "CHỜ HIỆU CHỈNH"
    assert by_id["reliability_dist_drift"] == "CHỜ HIỆU CHỈNH"

    # Boundary: 1000 words -> 10 wrong = 1.0 pp (ĐẠT), 11 wrong = 1.1 pp (KHÔNG ĐẠT).
    ref1000 = " ".join(f"word{i}" for i in range(1000))
    cand_10 = " ".join("wrong" if i < 10 else f"word{i}" for i in range(1000))
    cand_11 = " ".join("wrong" if i < 11 else f"word{i}" for i in range(1000))
    s1, r1 = _synthetic_ledger_rows(60, base_text=ref1000, cand_text=cand_10, ref_count=30)
    rep_10 = evaluate_ab_report(samples=s1, stt_rows=r1)
    assert {c["id"]: c["status"] for c in rep_10["criteria"]}["wer_delta"] == "ĐẠT"

    s2, r2 = _synthetic_ledger_rows(60, base_text=ref1000, cand_text=cand_11, ref_count=30)
    rep_11 = evaluate_ab_report(samples=s2, stt_rows=r2)
    assert {c["id"]: c["status"] for c in rep_11["criteria"]}["wer_delta"] == "KHÔNG ĐẠT"

    # 59 samples -> CHƯA ĐỦ MẪU (never ĐẠT).
    s59, r59 = _synthetic_ledger_rows(59, base_text=ref100, cand_text=ref100)
    rep_59 = evaluate_ab_report(samples=s59, stt_rows=r59)
    st59 = {c["id"]: c["status"] for c in rep_59["criteria"]}
    assert st59["duration_unknown"] == "CHƯA ĐỦ MẪU"
    assert st59["latency_p50"] == "CHƯA ĐỦ MẪU"
    assert st59["provider_errors"] == "CHƯA ĐỦ MẪU"


def test_condition_1_fixture_mode_refused_sample_id_filename_and_interleaving(monkeypatch, tmp_path: Path):
    out_dir = tmp_path / "out"
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    sample = _make_sample(tmp_path, "M001", ref="hello world")

    # Fixture mode enabled -> MUST refuse immediately with 0 calls.
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: True)
    with pytest.raises(RuntimeError, match="Fixture mode"):
        asyncio.run(
            run_stt_ab(
                samples=[sample],
                out_dir=out_dir,
                max_usd=1.0,
                probe_duration_fn=lambda _b, _m: 60.0,
                repo_root=repo_root,
            )
        )

    # Fixture mode off -> filename sent is strictly M001.webm, fallback forced empty, interleaved order.
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    fake = _FakeSTTClient(lambda _m, _f, _kw: asyncio.sleep(0, result=_fake_resp("hello world", 60.0)))
    rep = asyncio.run(
        run_stt_ab(
            samples=[sample],
            out_dir=out_dir,
            max_usd=1.0,
            rounds=2,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: fake,
            repo_root=repo_root,
        )
    )
    assert [m for m, _ in fake.calls] == [
        "whisper-1", "gpt-transcribe",  # round 0
        "gpt-transcribe", "whisper-1",  # round 1 (interleaved!)
    ]
    assert all(f == "M001.webm" for _, f in fake.calls)
    assert "secret-student-name" not in render_report_markdown(rep)
    assert "hello world" not in render_report_markdown(rep)


def test_condition_2_no_retry_client_sets_max_retries_zero():
    client = build_no_retry_client(api_key="test-key-not-used")
    assert client.max_retries == 0
    assert float(client.timeout) == pytest.approx(120.0)


def test_condition_3_cumulative_cap_truncated_tail_retry_timeout_cost_and_duration_guard(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    out_dir = tmp_path / "out"
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    s1 = _make_sample(tmp_path, "C1", ref="hello world")
    s2 = _make_sample(tmp_path, "C2", ref="hello world")

    # Unmeasurable duration rejected BEFORE any provider call.
    fake_zero = _FakeSTTClient(lambda *_a: asyncio.sleep(0, result=_fake_resp("x")))
    with pytest.raises(ValueError, match="duration"):
        asyncio.run(
            run_stt_ab(
                samples=[s1],
                out_dir=out_dir,
                max_usd=1.0,
                probe_duration_fn=lambda _b, _m: 0.0,
                client_factory=lambda: fake_zero,
                repo_root=repo_root,
            )
        )
    assert fake_zero.calls == []

    # Unpriced model rejected.
    with pytest.raises(ValueError, match="Unpriced"):
        stt_price_usd("not-a-priced-stt", 10.0)

    # Cap 0.01 USD with 60s audio ($0.006 whisper-1 + $0.0045 gpt-transcribe = $0.0105 > $0.01)
    # stops cleanly after the first call ($0.006), writes report with "dừng vì chạm trần".
    fake_cap = _FakeSTTClient(lambda *_a: asyncio.sleep(0, result=_fake_resp("hello world", 60.0)))
    rep1 = asyncio.run(
        run_stt_ab(
            samples=[s1, s2],
            out_dir=out_dir,
            max_usd=0.01,
            rounds=1,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: fake_cap,
            repo_root=repo_root,
        )
    )
    assert len(fake_cap.calls) == 1
    assert rep1["stopped_reason"] == "dừng vì chạm trần"

    # Re-running with SAME $0.01 cap MUST remember $0.006 spent and make 0 additional calls!
    fake_cap2 = _FakeSTTClient(lambda *_a: asyncio.sleep(0, result=_fake_resp("hello world", 60.0)))
    rep2 = asyncio.run(
        run_stt_ab(
            samples=[s1, s2],
            out_dir=out_dir,
            max_usd=0.01,
            rounds=1,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: fake_cap2,
            repo_root=repo_root,
        )
    )
    assert len(fake_cap2.calls) == 0
    assert rep2["stopped_reason"] == "dừng vì chạm trần"

    # Truncated final JSONL line is tolerated without crashing.
    ledger_path = out_dir / "stt_ab_ledger.jsonl"
    with ledger_path.open("a", encoding="utf-8") as fh:
        fh.write('{"sample_id":"CRASH')
    assert len(read_jsonl(ledger_path)) == 1

    # Timeout charges full estimated cost; failed row stays in report AND retries on resume.
    out_retry = tmp_path / "out_retry"
    attempts = {"n": 0}

    async def _fail_once(_m, _f, _kw):
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise TimeoutError("secret-provider-error-text")
        return _fake_resp("hello world", 10.0)

    fake_retry = _FakeSTTClient(_fail_once)
    asyncio.run(
        run_stt_ab(
            samples=[s1],
            out_dir=out_retry,
            max_usd=1.0,
            rounds=1,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: fake_retry,
            repo_root=repo_root,
        )
    )
    # Run 2 retries ONLY the failed whisper-1 turn; gpt-transcribe is NOT called again!
    fake_retry2 = _FakeSTTClient(_fail_once)
    rep_after = asyncio.run(
        run_stt_ab(
            samples=[s1],
            out_dir=out_retry,
            max_usd=1.0,
            rounds=1,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: fake_retry2,
            repo_root=repo_root,
        )
    )
    assert [m for m, _ in fake_retry2.calls] == ["whisper-1"]
    assert rep_after["models"]["whisper-1"]["error_count"] == 1
    expected_timeout_cost = stt_price_usd("whisper-1", 60.0)
    retry_rows = read_jsonl(out_retry / "stt_ab_ledger.jsonl")
    assert retry_rows[0]["charged_usd"] == pytest.approx(expected_timeout_cost)

    # Condition 4: recompute_report uses 0 provider calls.
    recomp = recompute_report(samples=[s1], out_dir=out_retry, repo_root=repo_root)
    assert recomp["models"]["whisper-1"]["success_turns"] == 1


def test_condition_6_regrade_zero_supabase_mismatch_exclusion_and_self_noise(monkeypatch, tmp_path: Path):
    import database

    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    out_dir = tmp_path / "out_rg"
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    s1 = _make_sample(tmp_path, "R1", ref="hello world")
    s2 = _make_sample(tmp_path, "R2", ref="hello world")

    fake_stt = _FakeSTTClient(lambda _m, _f, _kw: asyncio.sleep(0, result=_fake_resp("hello world", 10.0)))
    asyncio.run(
        run_stt_ab(
            samples=[s1, s2],
            out_dir=out_dir,
            max_usd=1.0,
            rounds=2,
            probe_duration_fn=lambda _b, _m: 10.0,
            client_factory=lambda: fake_stt,
            repo_root=repo_root,
        )
    )

    # Poison Supabase client to prove --regrade never touches DB.
    class _PoisonDB:
        def table(self, *_a):
            raise AssertionError("Supabase MUST NOT be called during stt_ab --regrade!")

    monkeypatch.setattr(database, "supabase_admin", _PoisonDB())
    grade_calls: list[tuple[str, int]] = []

    async def _fake_grader(*, question, transcript, part, mode):
        # Touch ai_model_overrides & ai_usage_logger exactly as ai_router does.
        assert ai_model_overrides.get_override("speaking_grading") is None
        ai_usage_logger._write({"feature": "speaking_grading", "cost_usd_est": 0.01})
        idx = len(grade_calls)
        grade_calls.append((question, part))
        # For R2 candidate (idx == 5), return a DIFFERENT grader_model to test exclusion!
        if idx == 5:
            return {"overall_band": 8.0, "model_used": "other-grader-model"}
        # For R1 whisper round 1 (idx == 1), return 7.0 to produce measurable self-noise!
        return {"overall_band": 7.0 if idx == 1 else 6.5, "model_used": "claude-sonnet-test"}

    rep = asyncio.run(
        run_regrade(
            samples=[s1, s2],
            out_dir=out_dir,
            grader_fn=_fake_grader,
            repo_root=repo_root,
        )
    )
    assert len(grade_calls) == 6  # 2 samples * (2 whisper-1 + 1 gpt-transcribe)
    assert rep["in_memory_usage_count"] == 6
    assert rep["regrade"]["excluded_model_mismatch_count"] == 1
    assert rep["regrade"]["candidate_vs_baseline"]["n"] == 1
    assert rep["regrade"]["baseline_self_noise"]["n"] == 2
    assert rep["regrade"]["baseline_self_noise"]["mae"] == pytest.approx(0.25)


def test_condition_7_privacy_0700_symlink_url_and_cli_exit_codes(tmp_path: Path):
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    inside_dir = repo_root / "leak"
    inside_dir.mkdir()
    symlink_to_inside = tmp_path / "link_to_repo"
    os.symlink(inside_dir, symlink_to_inside)

    with pytest.raises(ValueError, match="outside"):
        ensure_outside_repo(symlink_to_inside, repo_root=repo_root)

    private_dir = ensure_private_dir(tmp_path / "priv", repo_root=repo_root)
    mode = stat.S_IMODE(os.stat(private_dir).st_mode)
    assert mode == 0o700

    with pytest.raises(ValueError, match="URL"):
        validate_local_audio_path("https://example.com/audio.webm")

    manifest_url = tmp_path / "bad.jsonl"
    manifest_url.write_text(json.dumps({"sample_id": "U1", "audio_path": "https://x/a.webm"}) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="URL"):
        load_manifest(manifest_url)

    # CLI exits non-zero when --out-dir is inside repo.
    good_audio = tmp_path / "a.webm"
    good_audio.write_bytes(b"abc")
    good_manifest = tmp_path / "ok.jsonl"
    good_manifest.write_text(
        json.dumps({"sample_id": "M1", "audio_path": str(good_audio), "part": 1, "bad_audio": False}) + "\n",
        encoding="utf-8",
    )
    in_repo_out = Path(__file__).resolve().parents[2] / "_forbidden_993_test_out"
    assert cli_main.main(["run", "--manifest", str(good_manifest), "--out-dir", str(in_repo_out), "--max-usd", "0.5"]) != 0
    assert not in_repo_out.exists()

    # Retention delete date is present (30 days).
    s, r = _synthetic_ledger_rows(1, base_text="hi", cand_text="hi")
    rep = evaluate_ab_report(samples=s, stt_rows=r)
    assert len(rep["delete_after"]) == 10
    assert rep["delete_after"] in render_report_markdown(rep)
