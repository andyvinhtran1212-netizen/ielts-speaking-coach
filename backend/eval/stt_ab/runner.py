"""STT A/B runner with strict privacy, no-retry client, cumulative cap, and zero-DB regrade."""

from __future__ import annotations

import hashlib
import json
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from eval.stt_ab.ledger import (
    append_jsonl,
    completed_keys,
    cumulative_spent_usd,
    read_jsonl,
    turn_key,
)
from eval.stt_ab.metrics import evaluate_ab_report, render_report_markdown
from eval.stt_ab.privacy import SttAbError, ensure_private_dir, validate_local_audio_path
from services import (
    ai_failure_log,
    ai_model_overrides,
    ai_pricing,
    ai_usage_logger,
    provider_fixtures,
    transcript_reliability,
    whisper,
)

_STT_LEDGER_FILE = "stt_ab_ledger.jsonl"
_REGRADE_LEDGER_FILE = "regrade_ledger.jsonl"
_REPORT_JSON_FILE = "report.json"
_REPORT_MD_FILE = "report.md"
# Reserved for one grading call until the first real cost is known. Deliberately high:
# the plan caps 180 calls at 20 USD, about 0.11 USD each.
_REGRADE_RESERVE_USD = 0.11


@dataclass(frozen=True)
class SampleSpec:
    sample_id: str
    audio_path: Path
    part: int
    bad_audio: bool
    reference: str | None
    question: str = ""

    def to_meta(self) -> dict[str, Any]:
        return {
            "sample_id": self.sample_id,
            "part": self.part,
            "bad_audio": self.bad_audio,
            "reference": self.reference,
        }


def load_manifest(path: Path | str) -> list[SampleSpec]:
    """Load sample manifest (JSONL or JSON list). Rejects URLs; never touches Supabase."""
    src = Path(path)
    raw = src.read_text(encoding="utf-8")
    if src.suffix.lower() == ".json":
        parsed = json.loads(raw)
        if not isinstance(parsed, list):
            raise SttAbError("JSON manifest must be a list of sample objects.")
        items = parsed
    else:
        items = [json.loads(line) for line in raw.splitlines() if line.strip()]

    specs: list[SampleSpec] = []
    seen_ids: set[str] = set()
    for item in items:
        sid = str(item.get("sample_id") or "").strip()
        if not sid:
            raise SttAbError("Manifest entry missing sample_id.")
        if sid in seen_ids:
            raise SttAbError("Duplicate sample_id in manifest.")
        seen_ids.add(sid)
        audio_path = validate_local_audio_path(str(item.get("audio_path") or ""))
        try:
            part = int(item.get("part") or 1)
        except (TypeError, ValueError):
            raise SttAbError("Manifest entry has an invalid part.") from None
        ref_raw = item.get("reference")
        reference = None if ref_raw is None else str(ref_raw)
        specs.append(
            SampleSpec(
                sample_id=sid,
                audio_path=audio_path,
                part=part,
                bad_audio=bool(item.get("bad_audio", False)),
                reference=reference,
                question=str(item.get("question") or ""),
            )
        )
    return specs


def stt_price_usd(model: str, duration_seconds: float) -> float:
    """Compute STT cost strictly from ``services.ai_pricing``; refuse unpriced models."""
    rate = ai_pricing.unit_rate("openai", model, "audio_second")
    if rate is None:
        raise SttAbError("Unpriced STT model in ai_pricing.py.")
    cost, _version = ai_pricing.estimate_unit_cost(
        "openai", model, "audio_second", max(0.0, float(duration_seconds))
    )
    if cost is None:
        raise SttAbError("Could not estimate cost for STT model.")
    return float(cost)


def build_no_retry_client(api_key: str | None = None):
    """Dedicated OpenAI client with ``max_retries=0`` and 120 s timeout (Condition 2)."""
    from openai import AsyncOpenAI

    key = api_key or os.environ.get("OPENAI_API_KEY") or getattr(whisper.settings, "OPENAI_API_KEY", "")
    return AsyncOpenAI(api_key=key, max_retries=0, timeout=120.0)


def _refuse_fixture_mode() -> None:
    """Fixture mode answers every sample the same way, so every criterion would pass."""
    if provider_fixtures.fixture_mode_enabled():
        raise SttAbError("Fixture mode is enabled; refusing to run STT A/B harness.")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _error_code(exc: Exception) -> str:
    if isinstance(exc, (TimeoutError,)):
        return "timeout"
    status = getattr(exc, "status_code", None)
    if status is not None:
        return f"http_{status}"
    return type(exc).__name__


def _may_have_been_billed(exc: Exception) -> bool:
    """Only an HTTP error status proves the provider refused the call without billing it."""
    return getattr(exc, "status_code", None) is None


def _save_report(out_dir: Path, report: dict[str, Any]) -> None:
    (out_dir / _REPORT_JSON_FILE).write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    (out_dir / _REPORT_MD_FILE).write_text(render_report_markdown(report), encoding="utf-8")


async def run_stt_ab(
    *,
    samples: list[SampleSpec],
    out_dir: Path | str,
    max_usd: float | None,
    baseline_model: str = "whisper-1",
    candidate_model: str = "gpt-transcribe",
    rounds: int = 3,
    probe_duration_fn=None,
    client_factory=None,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Run interleaved sequential A/B transcription through ``whisper.transcribe_from_bytes``."""
    if max_usd is None or max_usd <= 0:
        raise SttAbError("--max-usd is required and must be > 0.")
    _refuse_fixture_mode()

    # Verify both models exist in ai_pricing before spending a cent.
    stt_price_usd(baseline_model, 1.0)
    stt_price_usd(candidate_model, 1.0)

    safe_dir = ensure_private_dir(out_dir, repo_root=repo_root)
    ledger_path = safe_dir / _STT_LEDGER_FILE
    existing_rows = read_jsonl(ledger_path)
    done = completed_keys(existing_rows)
    spent = cumulative_spent_usd(existing_rows) + cumulative_spent_usd(
        read_jsonl(safe_dir / _REGRADE_LEDGER_FILE)
    )
    stopped_reason: str | None = None

    prober = probe_duration_fn or (lambda b, m: whisper._probe_duration_seconds(audio_bytes=b, model=m))
    # Pre-validate audio bytes, hashes, and measurable durations before any provider call.
    loaded: list[tuple[SampleSpec, bytes, str, float]] = []
    for sample in samples:
        try:
            audio_bytes = sample.audio_path.read_bytes()
        except OSError:
            raise SttAbError(f"Sample {sample.sample_id}: audio file is not readable.") from None
        audio_hash = _sha256_bytes(audio_bytes)
        dur = float(prober(audio_bytes, baseline_model) or 0.0)
        if dur <= 0.0:
            raise SttAbError(f"Sample {sample.sample_id}: cannot measure audio duration; refusing call.")
        loaded.append((sample, audio_bytes, audio_hash, dur))

    # Build interleaved sequential schedule: alternate (baseline, candidate) vs (candidate, baseline).
    schedule: list[tuple[SampleSpec, bytes, str, float, str, int]] = []
    for r_idx in range(rounds):
        for s_idx, (sample, audio_bytes, audio_hash, dur) in enumerate(loaded):
            pair = (baseline_model, candidate_model) if (s_idx + r_idx) % 2 == 0 else (candidate_model, baseline_model)
            for model in pair:
                schedule.append((sample, audio_bytes, audio_hash, dur, model, r_idx))

    orig_model = whisper.settings.WHISPER_STT_MODEL
    orig_fallback = whisper.settings.STT_FALLBACK_MODEL
    orig_get_client = whisper._get_client
    dedicated_client = (client_factory or build_no_retry_client)()
    whisper._get_client = lambda: dedicated_client
    whisper.settings.STT_FALLBACK_MODEL = ""

    rows = list(existing_rows)
    try:
        for sample, audio_bytes, audio_hash, dur, model, r_idx in schedule:
            key = turn_key(sample.sample_id, audio_hash, model, r_idx)
            if key in done:
                continue
            est_cost = stt_price_usd(model, dur)
            if spent + est_cost > max_usd + 1e-12:
                stopped_reason = "dừng vì chạm trần"
                break

            whisper.settings.WHISPER_STT_MODEL = model
            whisper.settings.STT_FALLBACK_MODEL = ""
            started = time.monotonic()
            try:
                # Always call transcribe_from_bytes with sample_id as logical filename (Condition 1).
                out = await whisper.transcribe_from_bytes(audio_bytes, filename=f"{sample.sample_id}.webm")
                elapsed_ms = int((time.monotonic() - started) * 1000)
                returned_model = str(out.get("transcript_model") or "")
                if returned_model != model:
                    raise RuntimeError(f"model_mismatch:{returned_model}!={model}")
                transcript = str(out.get("transcript") or "")
                segments = list(out.get("segments") or [])
                out_dur = float(out.get("duration_seconds") or 0.0)
                rel = transcript_reliability.classify_reliability(
                    transcript,
                    segments,
                    out_dur if out_dur > 0 else dur,
                )
                row = {
                    "sample_id": sample.sample_id,
                    "audio_hash": audio_hash,
                    "model": model,
                    "round_idx": r_idx,
                    "status": "success",
                    "error_code": None,
                    "latency_ms": elapsed_ms,
                    "duration_seconds": out_dur,
                    "probed_duration_seconds": dur,
                    "charged_usd": est_cost,
                    "transcript": transcript,
                    "reliability_label": rel.get("reliability_label"),
                    "reliability_score": rel.get("reliability_score"),
                    "reliability_reasons": rel.get("reasons", []),
                }
            except Exception as exc:
                elapsed_ms = int((time.monotonic() - started) * 1000)
                code = _error_code(exc)
                # Condition 3: a timeout, a dropped connection or a reply we could not use
                # is charged in full because the provider may have billed it.
                charged = est_cost if _may_have_been_billed(exc) else 0.0
                # Condition 7: print only sample_id and error code, never raw message/transcript.
                print(f"[stt_ab] sample_id={sample.sample_id} model={model} round={r_idx} error_code={code}")
                row = {
                    "sample_id": sample.sample_id,
                    "audio_hash": audio_hash,
                    "model": model,
                    "round_idx": r_idx,
                    "status": "error",
                    "error_code": code,
                    "latency_ms": elapsed_ms,
                    "duration_seconds": 0.0,
                    "probed_duration_seconds": dur,
                    "charged_usd": charged,
                }
            append_jsonl(ledger_path, row)
            rows.append(row)
            spent += float(row["charged_usd"])
            if row["status"] == "success":
                done.add(key)
    finally:
        whisper.settings.WHISPER_STT_MODEL = orig_model
        whisper.settings.STT_FALLBACK_MODEL = orig_fallback
        whisper._get_client = orig_get_client

    regrade_rows = read_jsonl(safe_dir / _REGRADE_LEDGER_FILE)
    report = evaluate_ab_report(
        samples=[s.to_meta() for s in samples],
        stt_rows=rows,
        regrade_rows=regrade_rows,
        baseline_model=baseline_model,
        candidate_model=candidate_model,
        stopped_reason=stopped_reason,
        max_usd=max_usd,
        cumulative_usd=spent,
    )
    _save_report(safe_dir, report)
    return report


async def run_regrade(
    *,
    samples: list[SampleSpec],
    out_dir: Path | str,
    max_usd: float | None,
    baseline_model: str = "whisper-1",
    candidate_model: str = "gpt-transcribe",
    grader_fn=None,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Grade 3 transcripts per sample (2 baseline + 1 candidate) with zero Supabase calls.

    ``max_usd`` covers transcription and grading together, across every run on ``out_dir``.
    """
    if max_usd is None or max_usd <= 0:
        raise SttAbError("--max-usd is required and must be > 0.")
    _refuse_fixture_mode()
    from services import claude_grader

    safe_dir = ensure_private_dir(out_dir, repo_root=repo_root)
    stt_rows = read_jsonl(safe_dir / _STT_LEDGER_FILE)
    regrade_path = safe_dir / _REGRADE_LEDGER_FILE
    existing_regrade = read_jsonl(regrade_path)
    done = {
        (str(r.get("sample_id")), str(r.get("stt_model")), int(r.get("round_idx", 0)))
        for r in existing_regrade
        if r.get("status") == "success"
    }

    # Index latest success transcript per (sample_id, model, round_idx).
    transcripts: dict[tuple[str, str, int], str] = {}
    for row in stt_rows:
        if row.get("status") == "success":
            transcripts[(str(row["sample_id"]), str(row["model"]), int(row["round_idx"]))] = str(
                row.get("transcript") or ""
            )

    in_memory_usage: list[dict[str, Any]] = []
    pending_usage: list[Any] = []
    spent = cumulative_spent_usd(stt_rows) + cumulative_spent_usd(existing_regrade)
    known_costs = [float(r["charged_usd"]) for r in existing_regrade if r.get("charged_usd")]
    stopped_reason: str | None = None
    grade_impl = grader_fn or claude_grader.grade_response

    # Condition 6: replace model overrides + usage logger with in-memory stubs (0 Supabase).
    orig_get_override = ai_model_overrides.get_override
    orig_ovr_client = ai_model_overrides._client
    orig_usage_write = ai_usage_logger._write
    orig_usage_write_async = ai_usage_logger._write_async
    orig_usage_sched = ai_usage_logger.schedule_usage_log
    orig_failure_record = ai_failure_log.record

    ai_model_overrides.get_override = lambda _feature, _s=None: None
    ai_model_overrides._client = lambda: (_ for _ in ()).throw(
        RuntimeError("Supabase client forbidden in stt_ab --regrade")
    )
    ai_usage_logger._write = lambda row: (in_memory_usage.append(dict(row)) or True)

    async def _keep_usage(row: dict[str, Any]) -> bool:
        in_memory_usage.append(dict(row))
        return True

    ai_usage_logger._write_async = _keep_usage
    ai_usage_logger.schedule_usage_log = pending_usage.append  # type: ignore[assignment]
    # ai_failure_log holds its own reference to schedule_usage_log, so stub it by name.
    ai_failure_log.record = lambda **_kwargs: None

    rows = list(existing_regrade)
    try:
        for sample in samples:
            if stopped_reason:
                break
            for stt_model, r_idx in ((baseline_model, 0), (baseline_model, 1), (candidate_model, 0)):
                key = (sample.sample_id, stt_model, r_idx)
                if key in done:
                    continue
                transcript = transcripts.get(key)
                if transcript is None:
                    continue
                reserve = max(known_costs, default=_REGRADE_RESERVE_USD)
                if spent + reserve > max_usd + 1e-12:
                    stopped_reason = "dừng vì chạm trần"
                    break
                usage_before = len(in_memory_usage)
                try:
                    result = await grade_impl(
                        question=sample.question,
                        transcript=transcript,
                        part=sample.part,
                        mode="test",
                    )
                    row = {
                        "sample_id": sample.sample_id,
                        "stt_model": stt_model,
                        "round_idx": r_idx,
                        "status": "success",
                        "overall_band": result.get("overall_band"),
                        "grader_model": str(result.get("model_used") or ""),
                    }
                except Exception as exc:
                    print(f"[stt_ab:regrade] sample_id={sample.sample_id} stt_model={stt_model} error_code={_error_code(exc)}")
                    row = {
                        "sample_id": sample.sample_id,
                        "stt_model": stt_model,
                        "round_idx": r_idx,
                        "status": "error",
                        "error_code": _error_code(exc),
                        "overall_band": None,
                        "grader_model": "",
                    }
                while pending_usage:
                    await pending_usage.pop(0)
                costs = [u.get("cost_usd_est") for u in in_memory_usage[usage_before:]]
                known = sum(float(c) for c in costs if c is not None)
                # No usable price for this call: count the reserve, never zero.
                charged = known if known > 0 else reserve
                if known > 0:
                    known_costs.append(known)
                row["charged_usd"] = charged
                spent += charged
                append_jsonl(regrade_path, row)
                rows.append(row)
                if row["status"] == "success":
                    done.add(key)
    finally:
        ai_model_overrides.get_override = orig_get_override
        ai_model_overrides._client = orig_ovr_client
        ai_usage_logger._write = orig_usage_write
        ai_usage_logger._write_async = orig_usage_write_async
        ai_failure_log.record = orig_failure_record
        for coro in pending_usage:
            coro.close()
        ai_usage_logger.schedule_usage_log = orig_usage_sched

    report = evaluate_ab_report(
        samples=[s.to_meta() for s in samples],
        stt_rows=stt_rows,
        regrade_rows=rows,
        baseline_model=baseline_model,
        candidate_model=candidate_model,
        stopped_reason=stopped_reason,
        max_usd=max_usd,
        cumulative_usd=spent,
    )
    report["in_memory_usage_count"] = len(in_memory_usage)
    _save_report(safe_dir, report)
    return report


def recompute_report(
    *,
    samples: list[SampleSpec],
    out_dir: Path | str,
    baseline_model: str = "whisper-1",
    candidate_model: str = "gpt-transcribe",
    max_usd: float | None = None,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Recompute report.json/report.md from saved ledgers with ZERO provider calls (Condition 4)."""
    safe_dir = ensure_private_dir(out_dir, repo_root=repo_root)
    stt_rows = read_jsonl(safe_dir / _STT_LEDGER_FILE)
    regrade_rows = read_jsonl(safe_dir / _REGRADE_LEDGER_FILE)
    report = evaluate_ab_report(
        samples=[s.to_meta() for s in samples],
        stt_rows=stt_rows,
        regrade_rows=regrade_rows,
        baseline_model=baseline_model,
        candidate_model=candidate_model,
        max_usd=max_usd,
        cumulative_usd=cumulative_spent_usd(stt_rows) + cumulative_spent_usd(regrade_rows),
    )
    _save_report(safe_dir, report)
    return report
