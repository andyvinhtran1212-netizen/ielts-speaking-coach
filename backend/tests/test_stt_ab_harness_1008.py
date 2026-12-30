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
                    "audio_hash": f"h-{s['sample_id']}",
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
    with pytest.raises(ValueError, match="Fixture mode"):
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
            max_usd=5.0,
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


def _run(samples, out_dir, repo_root, *, max_usd, rounds=1, client=None):
    client = client or _FakeSTTClient(lambda *_a: asyncio.sleep(0, result=_fake_resp("hello world", 60.0)))
    report = asyncio.run(
        run_stt_ab(
            samples=samples,
            out_dir=out_dir,
            max_usd=max_usd,
            rounds=rounds,
            probe_duration_fn=lambda _b, _m: 60.0,
            client_factory=lambda: client,
            repo_root=repo_root,
        )
    )
    return client, report


def test_run_after_truncated_tail_keeps_every_later_row(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    repo_root, out_dir = tmp_path / "repo", tmp_path / "out"
    repo_root.mkdir()
    samples = [_make_sample(tmp_path, f"T{i}", ref="hello world") for i in range(3)]
    ledger = out_dir / "stt_ab_ledger.jsonl"

    first, _ = _run(samples, out_dir, repo_root, max_usd=0.011)
    with ledger.open("a", encoding="utf-8") as fh:
        fh.write('{"sample_id":"CRASH')
    second, _ = _run(samples, out_dir, repo_root, max_usd=0.016)
    third, report = _run(samples, out_dir, repo_root, max_usd=1.0)
    assert len(first.calls) + len(second.calls) + len(third.calls) == 6
    assert len(read_jsonl(ledger)) == 6
    assert report["cumulative_usd"] == pytest.approx(3 * (0.006 + 0.0045))

    # A whole row that only lost its newline is kept, not deleted.
    ledger.write_text(ledger.read_text(encoding="utf-8").rstrip("\n"), encoding="utf-8")
    fourth, _ = _run(samples, out_dir, repo_root, max_usd=1.0, rounds=2)
    assert len(fourth.calls) == 6
    assert len(read_jsonl(ledger)) == 12


def test_report_counts_measured_samples_not_listed_ones():
    ref = " ".join(f"w{i}" for i in range(100))
    samples, rows = _synthetic_ledger_rows(60, base_text=ref, cand_text=ref)
    measured = {f"S{i:03d}" for i in range(5)}
    rep = evaluate_ab_report(samples=samples, stt_rows=[r for r in rows if r["sample_id"] in measured])
    assert rep["sample_counts"]["listed_samples"] == 60
    assert rep["sample_counts"]["total_samples"] == 5
    assert "ĐẠT" not in {c["status"] for c in rep["criteria"]}

    # 60 samples heard once each are not the required three rounds.
    once = evaluate_ab_report(samples=samples, stt_rows=[r for r in rows if r["round_idx"] == 0])
    assert "ĐẠT" not in {c["status"] for c in once["criteria"]}


def test_band_criteria_need_sixty_graded_pairs():
    ref = " ".join(f"w{i}" for i in range(100))
    samples, rows = _synthetic_ledger_rows(60, base_text=ref, cand_text=ref)
    regrade = [
        {"sample_id": s["sample_id"], "audio_hash": f"h-{s['sample_id']}", "stt_model": m, "round_idx": 0,
         "status": "success", "overall_band": 6.5, "grader_model": "g"}
        for s in samples[:3] for m in ("whisper-1", "gpt-transcribe")
    ]
    rep = evaluate_ab_report(samples=samples, stt_rows=rows, regrade_rows=regrade)
    status = {c["id"]: c["status"] for c in rep["criteria"]}
    assert {status[k] for k in ("band_mae", "band_within_half", "band_boundary_6_7")} == {"CHƯA ĐỦ MẪU"}


def test_only_an_http_refusal_is_free(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    repo_root, out_dir = tmp_path / "repo", tmp_path / "out"
    repo_root.mkdir()

    class _Refused(Exception):
        status_code = 429

    async def _fail(model, _f, _kw):
        raise _Refused("no") if model == "whisper-1" else ConnectionError("dropped")

    _, report = _run([_make_sample(tmp_path, "E1")], out_dir, repo_root, max_usd=1.0, client=_FakeSTTClient(_fail))
    assert report["cumulative_usd"] == pytest.approx(stt_price_usd("gpt-transcribe", 60.0))


def test_regrade_refuses_fixture_mode_and_missing_cap(monkeypatch, tmp_path: Path):
    calls: list = []

    async def _grader(**kw):
        calls.append(kw)
        return {"overall_band": 6.0, "model_used": "g"}

    sample = _make_sample(tmp_path, "F1")
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    with pytest.raises(ValueError, match="max-usd"):
        asyncio.run(run_regrade(samples=[sample], out_dir=tmp_path / "o", max_usd=None, grader_fn=_grader))
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: True)
    with pytest.raises(ValueError, match="Fixture mode"):
        asyncio.run(run_regrade(samples=[sample], out_dir=tmp_path / "o", max_usd=1.0, grader_fn=_grader))
    assert calls == []


def test_regrade_cap_covers_transcription_and_survives_restart(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    repo_root, out_dir = tmp_path / "repo", tmp_path / "out"
    repo_root.mkdir()
    samples = [_make_sample(tmp_path, f"G{i}") for i in range(2)]
    _run(samples, out_dir, repo_root, max_usd=1.0, rounds=2)  # 0.042 USD
    calls: list = []

    async def _grader(**kw):
        calls.append(kw)
        # The path claude_grader takes: schedule a coroutine that writes one usage row.
        ai_usage_logger.schedule_usage_log(ai_usage_logger._insert_async({"cost_usd_est": 0.05}))
        return {"overall_band": 6.0, "model_used": "g"}

    def _regrade(cap):
        return asyncio.run(
            run_regrade(samples=samples, out_dir=out_dir, max_usd=cap, grader_fn=_grader, repo_root=repo_root)
        )

    rep = _regrade(0.21)  # 0.042 + 2 * 0.05 fits; the first call reserves 0.11.
    assert len(calls) == 3
    assert rep["in_memory_usage_count"] == 3
    assert rep["stopped_reason"] == "dừng vì chạm trần"
    assert rep["cumulative_usd"] == pytest.approx(0.192)
    _regrade(0.21)
    assert len(calls) == 3
    assert _regrade(1.0)["cumulative_usd"] == pytest.approx(0.342)
    assert len(calls) == 6


def test_regrade_through_real_grader_never_reaches_supabase(monkeypatch, tmp_path: Path):
    """Real grade_response with every provider refusing: usage and failure logs stay in memory."""
    import sys

    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    repo_root, out_dir = tmp_path / "repo", tmp_path / "out"
    repo_root.mkdir()
    sample = _make_sample(tmp_path, "D1")
    _run([sample], out_dir, repo_root, max_usd=1.0, rounds=2)
    touched: list[str] = []

    class _Watch:
        def table(self, name):
            touched.append(name)
            raise RuntimeError("no database here")

        rpc = table

    async def _async_client():
        return _Watch()

    for name, module in list(sys.modules.items()):
        if name.split(".")[0] in {"services", "routers", "database"}:
            for attr, value in (("supabase_admin", _Watch()), ("get_supabase_async", _async_client)):
                if attr in vars(module):
                    monkeypatch.setattr(module, attr, value)

    from services.grading_providers.claude import ClaudeProvider
    from services.grading_providers.gemini import GeminiProvider
    from services import claude_grader

    async def _refuse(*_a, **_k):
        raise RuntimeError("provider refused")

    monkeypatch.setattr(ClaudeProvider, "invoke", _refuse)
    monkeypatch.setattr(GeminiProvider, "invoke", _refuse)

    async def _go():
        report = await run_regrade(
            samples=[sample], out_dir=out_dir, max_usd=5.0,
            grader_fn=claude_grader.grade_response, repo_root=repo_root,
        )
        for task in [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]:
            await asyncio.wait_for(task, 5)
        return report

    asyncio.run(_go())
    rows = read_jsonl(out_dir / "regrade_ledger.jsonl")
    assert [r["status"] for r in rows] == ["error"] * 3
    assert touched == []


def test_cli_never_prints_audio_path(capsys, monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    manifest = tmp_path / "m.jsonl"
    row = {"sample_id": "M9", "audio_path": str(tmp_path / "real-student-name.webm")}
    manifest.write_text(json.dumps(row) + "\n", encoding="utf-8")
    code = cli_main.main(["run", "--manifest", str(manifest), "--out-dir", str(tmp_path / "o"), "--max-usd", "1"])
    out = capsys.readouterr()
    assert code != 0
    assert "M9" in out.err
    assert "real-student-name" not in out.err + out.out
    assert cli_main.main(["report", "--manifest", str(tmp_path / "real-list.jsonl"), "--out-dir", str(tmp_path / "o")]) != 0
    assert "real-list" not in capsys.readouterr().err


@pytest.fixture
def live_mode(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    return repo_root, tmp_path / "out"


def _grade(samples, out_dir, repo_root, grader, max_usd=5.0):
    return asyncio.run(
        run_regrade(samples=samples, out_dir=out_dir, max_usd=max_usd, grader_fn=grader, repo_root=repo_root)
    )


class _Killed(BaseException):
    """The process dies while the provider is working: no ``except Exception`` runs."""


async def _killed(*_a, **_k):
    raise _Killed


@pytest.mark.parametrize("cap", ["nan", "inf", "-inf", "0", "-1"])
def test_cap_must_be_a_finite_positive_number(live_mode, tmp_path: Path, cap):
    repo_root, out_dir = live_mode
    sample = _make_sample(tmp_path, "N1")
    client = _FakeSTTClient(_killed)
    with pytest.raises(ValueError, match="max-usd"):
        _run([sample], out_dir, repo_root, max_usd=float(cap), client=client)
    with pytest.raises(ValueError, match="max-usd"):
        _grade([sample], out_dir, repo_root, _killed, max_usd=float(cap))
    assert client.calls == []


def test_second_run_on_the_same_dir_is_refused_before_any_call(live_mode, tmp_path: Path):
    repo_root, out_dir = live_mode
    samples = [_make_sample(tmp_path, "L1")]
    refused: list[str] = []

    async def _start_others(_model, _f, _kw):
        for start in (
            run_stt_ab(samples=samples, out_dir=out_dir, max_usd=1.0, repo_root=repo_root,
                       probe_duration_fn=lambda _b, _m: 60.0, client_factory=lambda: _FakeSTTClient(_killed)),
            run_regrade(samples=samples, out_dir=out_dir, max_usd=1.0, grader_fn=_killed, repo_root=repo_root),
        ):
            with pytest.raises(ValueError, match="Another run"):
                await start
            refused.append("x")
        return _fake_resp("hello", 60.0)

    _, report = _run(samples, out_dir, repo_root, max_usd=1.0, client=_FakeSTTClient(_start_others))
    assert len(refused) == 4
    assert report["cumulative_usd"] == pytest.approx(0.006 + 0.0045)
    _run(samples, out_dir, repo_root, max_usd=1.0, rounds=2)  # The lock is free again.


def test_a_call_cut_off_by_a_crash_stays_on_the_bill(live_mode, tmp_path: Path):
    repo_root, out_dir = live_mode
    samples = [_make_sample(tmp_path, "K1")]
    with pytest.raises(_Killed):
        _run(samples, out_dir, repo_root, max_usd=1.0, client=_FakeSTTClient(_killed))  # whisper-1: 0.006
    # 0.006 lost + 0.006 again fits 0.013; the candidate call (0.0045) does not.
    client, report = _run(samples, out_dir, repo_root, max_usd=0.013)
    assert [model for model, _ in client.calls] == ["whisper-1"]
    assert report["stopped_reason"] == "dừng vì chạm trần"
    assert report["cumulative_usd"] == pytest.approx(0.012)

    _, report = _run(samples, out_dir, repo_root, max_usd=1.0, rounds=2)
    assert report["cumulative_usd"] == pytest.approx(0.006 + 2 * (0.006 + 0.0045))
    with pytest.raises(_Killed):
        _grade(samples, out_dir, repo_root, _killed)
    rep = recompute_report(samples=samples, out_dir=out_dir, repo_root=repo_root)
    assert rep["cumulative_usd"] == pytest.approx(0.027 + 0.11)
    assert rep["models"]["whisper-1"]["error_count"] == 0


def test_criteria_ignore_samples_removed_from_the_manifest(live_mode, tmp_path: Path):
    ref = " ".join(f"w{i}" for i in range(100))
    samples, rows = _synthetic_ledger_rows(60, base_text=ref, cand_text=ref)
    gone, gone_rows = _synthetic_ledger_rows(80, base_text=ref, cand_text="wrong", cand_lat=9000)
    old = [r for r in gone_rows if r["sample_id"] >= "S060"]
    old.append({**old[-1], "status": "error", "model": "gpt-transcribe"})
    regrade = [
        {"sample_id": s["sample_id"], "audio_hash": f"h-{s['sample_id']}", "stt_model": m, "round_idx": 0,
         "status": "success", "overall_band": 4.0 if (s["sample_id"] >= "S060" and m != "whisper-1") else 6.5,
         "grader_model": "g"}
        for s in gone for m in ("whisper-1", "gpt-transcribe")
    ]
    rep = evaluate_ab_report(samples=samples, stt_rows=old + rows, regrade_rows=regrade, cumulative_usd=9.0)
    clean = evaluate_ab_report(samples=samples, stt_rows=rows, regrade_rows=regrade[:120], cumulative_usd=9.0)
    assert rep == clean
    assert {c["id"]: c["status"] for c in rep["criteria"]}["latency_p95"] == "ĐẠT"


def test_replaced_recording_is_graded_and_reported_afresh(live_mode, tmp_path: Path):
    repo_root, out_dir = live_mode
    sample = _make_sample(tmp_path, "R1")
    seen: list[str] = []

    async def _grader(*, transcript, **_kw):
        seen.append(transcript)
        return {"overall_band": 5.0 if transcript == "old words" else 7.0, "model_used": "g"}

    def _say(text):
        return _FakeSTTClient(lambda *_a: asyncio.sleep(0, result=_fake_resp(text, 60.0)))

    _run([sample], out_dir, repo_root, max_usd=5.0, rounds=2, client=_say("old words"))
    _grade([sample], out_dir, repo_root, _grader)
    before = sample.audio_path.read_bytes()

    sample.audio_path.write_bytes(b"a new recording")
    # Not transcribed yet: the old transcript must not be graded or reported for it.
    assert _grade([sample], out_dir, repo_root, _grader)["regrade"]["candidate_vs_baseline"]["n"] == 0
    assert seen == ["old words"] * 3

    _run([sample], out_dir, repo_root, max_usd=5.0, rounds=2, client=_say("new words"))
    rep = _grade([sample], out_dir, repo_root, _grader)
    assert seen[3:] == ["new words"] * 3
    assert rep["regrade"]["candidate_vs_baseline"]["n"] == 1
    assert rep["models"]["whisper-1"]["success_turns"] == 2

    # Back to the first recording: its grades still stand, nothing is paid for twice.
    sample.audio_path.write_bytes(before)
    _grade([sample], out_dir, repo_root, _grader)
    sample.audio_path.unlink()
    assert recompute_report(samples=[sample], out_dir=out_dir, repo_root=repo_root)["regrade"]["candidate_vs_baseline"]["n"] == 1
    assert len(seen) == 6
