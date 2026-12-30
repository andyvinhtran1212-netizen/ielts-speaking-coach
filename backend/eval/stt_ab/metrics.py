"""WER, filler retention, latency, and spec 0051 A/B criterion evaluator (Conditions 4 & 5)."""

from __future__ import annotations

import difflib
import math
import re
from collections import Counter
from typing import Any

from eval import metrics as eval_metrics
from eval.stt_ab.privacy import retention_delete_date

# Canonical filler mappings (Condition 5).
_UM_VARIANTS = frozenset({"um", "umm", "uhm"})
_UH_VARIANTS = frozenset({"uh", "er", "erm"})
_FILLER_LIKE_MARKER_RE = re.compile(r"\[like\]|\(like\)|filler:like|\blike\*", re.IGNORECASE)
_MIN_SAMPLES = 60
_REQUIRED_ROUNDS = 3
_FILLER_LIKE_SENTINEL = "__filler_like__"

_CONTRACTIONS: dict[str, str] = {
    "i'm": "i am",
    "i've": "i have",
    "i'll": "i will",
    "i'd": "i would",
    "you're": "you are",
    "you've": "you have",
    "you'll": "you will",
    "you'd": "you would",
    "he's": "he is",
    "she's": "she is",
    "it's": "it is",
    "we're": "we are",
    "we've": "we have",
    "we'll": "we will",
    "they're": "they are",
    "they've": "they have",
    "they'll": "they will",
    "that's": "that is",
    "there's": "there is",
    "what's": "what is",
    "who's": "who is",
    "don't": "do not",
    "doesn't": "does not",
    "didn't": "did not",
    "can't": "can not",
    "cannot": "can not",
    "won't": "will not",
    "wouldn't": "would not",
    "couldn't": "could not",
    "shouldn't": "should not",
    "isn't": "is not",
    "aren't": "are not",
    "wasn't": "was not",
    "weren't": "were not",
    "haven't": "have not",
    "hasn't": "has not",
    "hadn't": "had not",
    "let's": "let us",
}

_ONES = (
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
)
_TENS = ("", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety")


def _int_to_words(n: int) -> list[str]:
    if n < 0:
        return ["minus", *_int_to_words(-n)]
    if n < 20:
        return [_ONES[n]]
    if n < 100:
        q, r = divmod(n, 10)
        return [_TENS[q]] if r == 0 else [_TENS[q], _ONES[r]]
    if n < 1000:
        q, r = divmod(n, 100)
        out = [_ONES[q], "hundred"]
        return out if r == 0 else [*out, *_int_to_words(r)]
    if n < 1_000_000:
        q, r = divmod(n, 1000)
        out = [*_int_to_words(q), "thousand"]
        return out if r == 0 else [*out, *_int_to_words(r)]
    return [str(n)]


def tokenize_raw(text: str) -> list[str]:
    """Raw whitespace tokens (pre-normalization WER)."""
    cleaned = _FILLER_LIKE_MARKER_RE.sub("like", str(text or ""))
    return [tok for tok in cleaned.split() if tok]


def normalize_text(text: str, *, preserve_like_marker: bool = False) -> list[str]:
    """Lowercase, expand contractions/numbers, split hyphens, and strip punctuation."""
    s = str(text or "").replace("\u2019", "'").replace("\u2018", "'")
    if preserve_like_marker:
        s = _FILLER_LIKE_MARKER_RE.sub(f" {_FILLER_LIKE_SENTINEL} ", s)
    else:
        s = _FILLER_LIKE_MARKER_RE.sub(" like ", s)
    s = s.lower()
    s = re.sub(r"[-–—]+", " ", s)
    tokens: list[str] = []
    for raw in s.split():
        # Preserve apostrophe inside contractions and underscore in sentinel.
        if raw == _FILLER_LIKE_SENTINEL:
            tokens.append(_FILLER_LIKE_SENTINEL)
            continue
        tok = re.sub(r"^[^a-z0-9']+|[^a-z0-9']+$", "", raw)
        if not tok:
            continue
        if tok in _CONTRACTIONS:
            tokens.extend(_CONTRACTIONS[tok].split())
            continue
        tok = re.sub(r"[^a-z0-9]+", "", tok)
        if not tok:
            continue
        if tok.isdigit() and len(tok) <= 6:
            tokens.extend(_int_to_words(int(tok)))
        else:
            tokens.append(tok)
    return tokens


def levenshtein_distance(ref: list[str], hyp: list[str]) -> int:
    """Exact token-level Levenshtein edit distance."""
    # Words shared at both ends never change the distance; skipping them keeps long
    # transcripts that mostly agree cheap.
    start = 0
    while start < len(ref) and start < len(hyp) and ref[start] == hyp[start]:
        start += 1
    end_r, end_h = len(ref), len(hyp)
    while end_r > start and end_h > start and ref[end_r - 1] == hyp[end_h - 1]:
        end_r, end_h = end_r - 1, end_h - 1
    ref, hyp = ref[start:end_r], hyp[start:end_h]
    n, m = len(ref), len(hyp)
    if n == 0:
        return m
    if m == 0:
        return n
    prev = list(range(m + 1))
    for i in range(1, n + 1):
        curr = [i] + [0] * m
        r_tok = ref[i - 1]
        for j in range(1, m + 1):
            cost = 0 if r_tok == hyp[j - 1] else 1
            curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        prev = curr
    return prev[m]


def compute_pooled_wer(pairs: list[tuple[str, str]]) -> dict[str, Any]:
    """Compute pooled normalized WER (%) and pre-normalization WER (%).

    Empty references are excluded from the WER denominator and reported via
    ``empty_ref_count`` and ``empty_ref_added_words``.
    """
    edits_norm = 0
    ref_words_norm = 0
    edits_raw = 0
    ref_words_raw = 0
    empty_ref_count = 0
    empty_ref_added_words = 0

    for ref_text, hyp_text in pairs:
        ref_n = normalize_text(ref_text)
        hyp_n = normalize_text(hyp_text)
        if len(ref_n) == 0:
            empty_ref_count += 1
            empty_ref_added_words += len(hyp_n)
            continue
        edits_norm += levenshtein_distance(ref_n, hyp_n)
        ref_words_norm += len(ref_n)

        ref_r = tokenize_raw(ref_text)
        hyp_r = tokenize_raw(hyp_text)
        if ref_r:
            edits_raw += levenshtein_distance(ref_r, hyp_r)
            ref_words_raw += len(ref_r)

    return {
        "ref_pairs": len(pairs) - empty_ref_count,
        "edits_norm": edits_norm,
        "ref_words_norm": ref_words_norm,
        "wer_pct": (edits_norm / ref_words_norm * 100.0) if ref_words_norm > 0 else None,
        "wer_raw_pct": (edits_raw / ref_words_raw * 100.0) if ref_words_raw > 0 else None,
        "empty_ref_count": empty_ref_count,
        "empty_ref_added_words": empty_ref_added_words,
    }


def _canonical_filler(tok: str, *, is_ref: bool) -> str | None:
    if tok in _UM_VARIANTS:
        return "um"
    if tok in _UH_VARIANTS:
        return "uh"
    if tok == _FILLER_LIKE_SENTINEL:
        return "like"
    if not is_ref and tok == "like":
        return "like"
    return None


def compute_filler_retention(pairs: list[tuple[str, str]]) -> dict[str, Any]:
    """Aligned-position filler retention (um/umm/uhm, uh/er/erm, marked like)."""
    ref_fillers = 0
    kept_fillers = 0
    for ref_text, hyp_text in pairs:
        ref_raw = normalize_text(ref_text, preserve_like_marker=True)
        hyp_raw = normalize_text(hyp_text, preserve_like_marker=False)
        ref_cmp = [
            _canonical_filler(t, is_ref=True) or t
            for t in ref_raw
        ]
        hyp_cmp = [
            _canonical_filler(t, is_ref=False) if t in (_UM_VARIANTS | _UH_VARIANTS) else t
            for t in hyp_raw
        ]
        ref_is_filler = [_canonical_filler(t, is_ref=True) is not None for t in ref_raw]
        ref_fillers += sum(1 for flag in ref_is_filler if flag)
        if not any(ref_is_filler):
            continue
        matcher = difflib.SequenceMatcher(a=ref_cmp, b=hyp_cmp, autojunk=False)
        for tag, i1, i2, _j1, _j2 in matcher.get_opcodes():
            if tag == "equal":
                for idx in range(i1, i2):
                    if ref_is_filler[idx]:
                        kept_fillers += 1
    return {
        "ref_fillers": ref_fillers,
        "kept_fillers": kept_fillers,
        "retention_pct": (kept_fillers / ref_fillers * 100.0) if ref_fillers > 0 else None,
    }


def percentile(values: list[float], pct: float) -> float | None:
    """Linear-interpolation percentile over sorted numeric values."""
    if not values:
        return None
    s = sorted(float(v) for v in values)
    if len(s) == 1:
        return s[0]
    rank = (pct / 100.0) * (len(s) - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return s[lo]
    return s[lo] + (s[hi] - s[lo]) * (rank - lo)


def _latest_turn_rows(ledger_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """For metrics, keep the winning success turn per key (else latest error)."""
    by_key: dict[tuple[str, str, str, int], dict[str, Any]] = {}
    for row in ledger_rows:
        key = (
            str(row.get("sample_id", "")),
            str(row.get("audio_hash", "")),
            str(row.get("model", "")),
            int(row.get("round_idx", 0)),
        )
        prev = by_key.get(key)
        if prev is None or row.get("status") == "success" or prev.get("status") != "success":
            by_key[key] = row
    return list(by_key.values())


def _cohort_hashes(samples: list[dict[str, Any]], stt_rows: list[dict[str, Any]]) -> dict[str, str]:
    """The recording each listed sample stands for: its audio now, else the last one heard."""
    last_heard = {str(r.get("sample_id", "")): str(r.get("audio_hash", "")) for r in stt_rows}
    return {
        str(s["sample_id"]): str(s.get("audio_hash") or last_heard.get(str(s["sample_id"]), ""))
        for s in samples
    }


def _cohort_rows(rows: list[dict[str, Any]], hashes: dict[str, str]) -> list[dict[str, Any]]:
    """Drop rows of samples no longer listed and of recordings since replaced."""
    return [r for r in rows if hashes.get(str(r.get("sample_id", ""))) == str(r.get("audio_hash", ""))]


def _measured_sample_ids(
    latest_rows: list[dict[str, Any]],
    samples_by_id: dict[str, dict[str, Any]],
    models: tuple[str, ...],
) -> set[str]:
    """Samples with every required round succeeded on every model."""
    rounds: dict[tuple[str, str], set[int]] = {}
    for row in latest_rows:
        if row.get("status") == "success":
            key = (str(row.get("sample_id", "")), str(row.get("model", "")))
            rounds.setdefault(key, set()).add(int(row.get("round_idx", 0)))
    return {
        sid for sid in samples_by_id
        if all(len(rounds.get((sid, model), ())) >= _REQUIRED_ROUNDS for model in models)
    }


def _model_stats(
    rows: list[dict[str, Any]],
    all_rows_for_errors: list[dict[str, Any]],
    samples_by_id: dict[str, dict[str, Any]],
    model: str,
) -> dict[str, Any]:
    latest = [r for r in rows if r.get("model") == model]
    successes = [r for r in latest if r.get("status") == "success"]
    all_model_attempts = [r for r in all_rows_for_errors if r.get("model") == model]
    error_count = sum(1 for r in all_model_attempts if r.get("status") != "success")
    duration_unknown = sum(1 for r in successes if (r.get("duration_seconds") or 0.0) <= 0.0)
    latencies = [float(r["latency_ms"]) for r in successes if r.get("latency_ms") is not None]

    wer_pairs: list[tuple[str, str]] = []
    for r in successes:
        meta = samples_by_id.get(str(r.get("sample_id", "")), {})
        ref = meta.get("reference")
        if ref is not None:
            wer_pairs.append((str(ref), str(r.get("transcript") or "")))

    wer = compute_pooled_wer(wer_pairs) if wer_pairs else {
        "ref_pairs": 0, "edits_norm": 0, "ref_words_norm": 0,
        "wer_pct": None, "wer_raw_pct": None, "empty_ref_count": 0, "empty_ref_added_words": 0,
    }
    filler = compute_filler_retention(wer_pairs) if wer_pairs else {
        "ref_fillers": 0, "kept_fillers": 0, "retention_pct": None,
    }
    labels = Counter(str(r.get("reliability_label") or "unknown") for r in successes)
    total_ok = len(successes)
    label_dist = {
        lbl: round(labels.get(lbl, 0) / total_ok * 100.0, 2) if total_ok else 0.0
        for lbl in ("high", "medium", "low")
    }
    bad_rows = [
        r for r in successes
        if bool(samples_by_id.get(str(r.get("sample_id", "")), {}).get("bad_audio"))
    ]
    bad_low = sum(1 for r in bad_rows if r.get("reliability_label") == "low")
    return {
        "model": model,
        "attempts": len(all_model_attempts),
        "success_turns": total_ok,
        "error_count": error_count,
        "duration_unknown": duration_unknown,
        "latency_p50_ms": percentile(latencies, 50),
        "latency_p95_ms": percentile(latencies, 95),
        "wer": wer,
        "filler": filler,
        "reliability_counts": dict(labels),
        "reliability_pct": label_dist,
        "bad_audio_turns": len(bad_rows),
        "bad_audio_low_turns": bad_low,
    }


def _regrade_stats(regrade_rows: list[dict[str, Any]], baseline_model: str, candidate_model: str) -> dict[str, Any]:
    """Compare candidate vs baseline bands + whisper self-noise, reusing eval/metrics.py."""
    by_sample: dict[str, dict[tuple[str, int], dict[str, Any]]] = {}
    for row in regrade_rows:
        if row.get("status") != "success":
            continue
        sid = str(row.get("sample_id", ""))
        key = (str(row.get("stt_model", "")), int(row.get("round_idx", 0)))
        by_sample.setdefault(sid, {})[key] = row

    ab_pairs: list[tuple[float, float]] = []
    self_pairs: list[tuple[float, float]] = []
    excluded_mismatch = 0

    for turns in by_sample.values():
        b0 = turns.get((baseline_model, 0))
        b1 = turns.get((baseline_model, 1))
        c0 = turns.get((candidate_model, 0))
        if b0 and c0:
            if b0.get("grader_model") and c0.get("grader_model") and b0["grader_model"] == c0["grader_model"]:
                ab_pairs.append((float(c0["overall_band"]), float(b0["overall_band"])))
            else:
                excluded_mismatch += 1
        if b0 and b1:
            if b0.get("grader_model") and b1.get("grader_model") and b0["grader_model"] == b1["grader_model"]:
                self_pairs.append((float(b1["overall_band"]), float(b0["overall_band"])))
            else:
                excluded_mismatch += 1

    return {
        "excluded_model_mismatch_count": excluded_mismatch,
        "candidate_vs_baseline": eval_metrics.summarize(ab_pairs, boundary=6.5),
        "baseline_self_noise": eval_metrics.summarize(self_pairs, boundary=6.5),
    }


def evaluate_ab_report(
    *,
    samples: list[dict[str, Any]],
    stt_rows: list[dict[str, Any]],
    regrade_rows: list[dict[str, Any]] | None = None,
    baseline_model: str = "whisper-1",
    candidate_model: str = "gpt-transcribe",
    stopped_reason: str | None = None,
    max_usd: float | None = None,
    cumulative_usd: float = 0.0,
) -> dict[str, Any]:
    """Build complete spec 0051 T005 A/B report from saved ledger rows (zero API calls)."""
    samples_by_id = {str(s["sample_id"]): s for s in samples}
    # Every criterion reads the current cohort only; ``cumulative_usd`` keeps the full history.
    hashes = _cohort_hashes(samples, stt_rows)
    stt_rows = _cohort_rows(stt_rows, hashes)
    regrade_rows = _cohort_rows(regrade_rows or [], hashes)
    latest = _latest_turn_rows(stt_rows)
    # Count what was measured, not what the manifest lists: a run stopped by the cap
    # after a few samples must not pass on the strength of the other 50-odd names.
    measured_ids = _measured_sample_ids(latest, samples_by_id, (baseline_model, candidate_model))
    measured = [s for s in samples if str(s["sample_id"]) in measured_ids]
    n_samples = len(measured)
    n_refs = sum(1 for s in measured if s.get("reference") is not None and normalize_text(str(s["reference"])))
    n_bad = sum(1 for s in measured if bool(s.get("bad_audio")))

    base = _model_stats(latest, stt_rows, samples_by_id, baseline_model)
    cand = _model_stats(latest, stt_rows, samples_by_id, candidate_model)
    regrade = _regrade_stats(regrade_rows, baseline_model, candidate_model)

    criteria: list[dict[str, Any]] = []

    # 1. WER delta <= +1.0 pp (1.0 -> ĐẠT, 1.1 -> KHÔNG ĐẠT)
    base_wer = base["wer"]["wer_pct"]
    cand_wer = cand["wer"]["wer_pct"]
    if n_refs < 30 or base_wer is None or cand_wer is None:
        wer_status, wer_val = "CHƯA ĐỦ MẪU", None
    else:
        wer_val = round(cand_wer - base_wer, 4)
        wer_status = "ĐẠT" if wer_val <= 1.0 + 1e-9 else "KHÔNG ĐẠT"
    criteria.append({
        "id": "wer_delta",
        "label": "WER model mới <= WER whisper-1 + 1.0 pp",
        "status": wer_status,
        "value": wer_val,
    })

    # 2. Filler retention >= 80%
    cand_filler = cand["filler"]["retention_pct"]
    if n_refs < 30 or cand_filler is None:
        filler_status = "CHƯA ĐỦ MẪU"
    else:
        filler_status = "ĐẠT" if cand_filler + 1e-9 >= 80.0 else "KHÔNG ĐẠT"
    criteria.append({
        "id": "filler_retention",
        "label": "Tỉ lệ giữ từ đệm >= 80%",
        "status": filler_status,
        "value": round(cand_filler, 2) if cand_filler is not None else None,
    })

    # 3-5. Band agreement (only scored when regrade ran)
    ab_sum = regrade["candidate_vs_baseline"]
    if ab_sum["n"] < _MIN_SAMPLES:
        band_mae_status = "CHƯA ĐỦ MẪU"
        band_half_status = "CHƯA ĐỦ MẪU"
        band_cross_status = "CHƯA ĐỦ MẪU"
    else:
        band_mae_status = "ĐẠT" if (ab_sum["mae"] is not None and ab_sum["mae"] <= 0.25 + 1e-9) else "KHÔNG ĐẠT"
        band_half_status = "ĐẠT" if (ab_sum["within_half_band"] is not None and ab_sum["within_half_band"] + 1e-9 >= 0.90) else "KHÔNG ĐẠT"
        cross_rate = ab_sum["boundary"]["false_cross_rate"]
        band_cross_status = "ĐẠT" if (cross_rate is not None and cross_rate <= 0.05 + 1e-9) else "KHÔNG ĐẠT"
    criteria.extend([
        {"id": "band_mae", "label": "Độ lệch band overall trung bình <= 0.25", "status": band_mae_status, "value": ab_sum["mae"]},
        {"id": "band_within_half", "label": "Tỉ lệ lệch trong ±0.5 >= 90%", "status": band_half_status, "value": ab_sum["within_half_band"]},
        {"id": "band_boundary_6_7", "label": "Đổi phía mốc 6/7 <= 5%", "status": band_cross_status, "value": ab_sum["boundary"]["false_cross_rate"]},
    ])

    # 6-7. Reliability label criteria: ALWAYS CHỜ HIỆU CHỈNH (Condition 4)
    criteria.extend([
        {
            "id": "bad_audio_low",
            "label": "Mẫu audio xấu ra low 100% (sau T003)",
            "status": "CHỜ HIỆU CHỈNH",
            "value": f"{cand['bad_audio_low_turns']}/{cand['bad_audio_turns']} (bad_samples={n_bad})",
        },
        {
            "id": "reliability_dist_drift",
            "label": "Phân bố nhãn độ tin cậy lệch <= 10 pp mỗi nhãn (sau T003)",
            "status": "CHỜ HIỆU CHỈNH",
            "value": cand["reliability_pct"],
        },
    ])

    # 8. Duration unknown == 0
    if n_samples < _MIN_SAMPLES:
        dur_status = "CHƯA ĐỦ MẪU"
    else:
        dur_status = "ĐẠT" if cand["duration_unknown"] == 0 else "KHÔNG ĐẠT"
    criteria.append({
        "id": "duration_unknown",
        "label": "Số lượt duration không biết = 0",
        "status": dur_status,
        "value": cand["duration_unknown"],
    })

    # 9-10. Latency p50 / p95 <= baseline + 20%
    for cid, key, label in (
        ("latency_p50", "latency_p50_ms", "Độ trễ p50 <= whisper-1 + 20%"),
        ("latency_p95", "latency_p95_ms", "Độ trễ p95 <= whisper-1 + 20%"),
    ):
        bp, cp = base[key], cand[key]
        if n_samples < _MIN_SAMPLES or bp is None or cp is None:
            st = "CHƯA ĐỦ MẪU"
        else:
            st = "ĐẠT" if cp <= bp * 1.20 + 1e-9 else "KHÔNG ĐẠT"
        criteria.append({"id": cid, "label": label, "status": st, "value": cp})

    # 11. Provider errors == 0
    if n_samples < _MIN_SAMPLES:
        err_status = "CHƯA ĐỦ MẪU" if cand["error_count"] == 0 else "KHÔNG ĐẠT"
    else:
        err_status = "ĐẠT" if cand["error_count"] == 0 else "KHÔNG ĐẠT"
    criteria.append({
        "id": "provider_errors",
        "label": "Lỗi provider = 0 trên cohort",
        "status": err_status,
        "value": cand["error_count"],
    })

    return {
        "baseline_model": baseline_model,
        "candidate_model": candidate_model,
        "sample_counts": {
            "listed_samples": len(samples),
            "total_samples": n_samples,
            "with_reference": n_refs,
            "bad_audio": n_bad,
        },
        "max_usd": max_usd,
        "cumulative_usd": round(cumulative_usd, 6),
        "stopped_reason": stopped_reason,
        "delete_after": retention_delete_date(days=30),
        "models": {
            baseline_model: base,
            candidate_model: cand,
        },
        "regrade": regrade,
        "criteria": criteria,
        "definitions": {
            "wer": "WER gộp = tổng lỗi từ / tổng từ tham chiếu; chuẩn hoá chữ thường, số (20/twenty), dấu nối, rút gọn; in kèm WER trước chuẩn hoá; tham chiếu rỗng tách riêng.",
            "filler": "Gộp um/umm/uhm -> um, uh/er/erm -> uh; like chỉ tính khi bản tham chiếu đánh dấu ([like]/(like)/like*); so theo vị trí khớp.",
            "reliability": "Hai tiêu chí nhãn độ tin cậy giữ CHỜ HIỆU CHỈNH tới khi T003 hiệu chỉnh (gpt-transcribe tối đa 0.70 < 0.75).",
        },
    }


def render_report_markdown(report: dict[str, Any]) -> str:
    """Render privacy-safe Vietnamese report (sample IDs + numbers only, zero transcripts)."""
    lines: list[str] = [
        "# Báo cáo A/B STT (Mục 1008 · D-1292)",
        "",
        f"- Model mốc: `{report['baseline_model']}`",
        f"- Model mới: `{report['candidate_model']}`",
        f"- Số mẫu đo đủ {_REQUIRED_ROUNDS} lượt ở cả hai model: `{report['sample_counts']['total_samples']}` trên `{report['sample_counts']['listed_samples']}` mẫu trong danh sách (có tham chiếu: `{report['sample_counts']['with_reference']}`, audio xấu: `{report['sample_counts']['bad_audio']}`)",
        f"- Chi phí cộng dồn: `{report['cumulative_usd']:.6f}` USD (trần: `{report['max_usd']}` USD)",
        f"- Ngày phải xoá dữ liệu: `{report['delete_after']}` (30 ngày theo spec 0051)",
    ]
    if report.get("stopped_reason"):
        lines.append(f"- Trạng thái dừng: **{report['stopped_reason']}**")
    lines.extend(["", "## Tiêu chí đạt (spec 0051 plan.md)", "", "| Tiêu chí | Kết quả | Giá trị |", "|---|---|---|"])
    for c in report["criteria"]:
        lines.append(f"| {c['label']} | **{c['status']}** | `{c['value']}` |")
    lines.extend(["", "## Chỉ số theo model", ""])
    for m_name, m in report["models"].items():
        w = m["wer"]
        f = m["filler"]
        lines.append(
            f"- `{m_name}`: turns=`{m['success_turns']}`, errors=`{m['error_count']}`, "
            f"WER=`{w['wer_pct']}` (raw=`{w['wer_raw_pct']}`, empty_ref=`{w['empty_ref_count']}`, added=`{w['empty_ref_added_words']}`), "
            f"filler=`{f['retention_pct']}` (`{f['kept_fillers']}/{f['ref_fillers']}`), "
            f"p50=`{m['latency_p50_ms']}`ms, p95=`{m['latency_p95_ms']}`ms, "
            f"duration_unknown=`{m['duration_unknown']}`, reliability=`{m['reliability_pct']}`"
        )
    rg = report["regrade"]
    lines.extend([
        "",
        "## Lệch band & nhiễu người chấm (`--regrade`)",
        "",
        f"- Cặp loại do khác model chấm: `{rg['excluded_model_mismatch_count']}`",
        f"- Model mới vs mốc: `{rg['candidate_vs_baseline']}`",
        f"- Nhiễu tự thân `whisper-1` (2 lượt): `{rg['baseline_self_noise']}`",
        "",
        "## Định nghĩa phép tính",
        "",
        f"- {report['definitions']['wer']}",
        f"- {report['definitions']['filler']}",
        f"- {report['definitions']['reliability']}",
    ])
    return "\n".join(lines) + "\n"
