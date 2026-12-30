"""Mục 1008 · D-1292 (STT-AB-HARNESS-1) — offline/gated A/B evaluation harness for STT models."""

from eval.stt_ab.ledger import (
    append_jsonl,
    completed_keys,
    cumulative_spent_usd,
    read_jsonl,
    turn_key,
)
from eval.stt_ab.metrics import (
    compute_filler_retention,
    compute_pooled_wer,
    evaluate_ab_report,
    normalize_text,
    percentile,
    render_report_markdown,
)
from eval.stt_ab.privacy import (
    ensure_outside_repo,
    ensure_private_dir,
    retention_delete_date,
    validate_local_audio_path,
)
from eval.stt_ab.runner import (
    SampleSpec,
    build_no_retry_client,
    load_manifest,
    recompute_report,
    run_regrade,
    run_stt_ab,
    stt_price_usd,
)

__all__ = [
    "SampleSpec",
    "append_jsonl",
    "build_no_retry_client",
    "completed_keys",
    "compute_filler_retention",
    "compute_pooled_wer",
    "cumulative_spent_usd",
    "ensure_outside_repo",
    "ensure_private_dir",
    "evaluate_ab_report",
    "load_manifest",
    "normalize_text",
    "percentile",
    "read_jsonl",
    "recompute_report",
    "render_report_markdown",
    "retention_delete_date",
    "run_regrade",
    "run_stt_ab",
    "stt_price_usd",
    "turn_key",
    "validate_local_audio_path",
]
