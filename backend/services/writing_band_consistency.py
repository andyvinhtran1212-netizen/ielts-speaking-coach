"""Align AI-authored overall-band claims after deterministic band rounding."""

import json
import math
import re

from services.gemini_writing_grader import (
    GeminiWritingGrader,
    MISSING_IMAGE_CAVEAT_MARKER,
    summary_flags_missing_image,
)


# Match score language, never a quantity merely equal to an old band.
# Kept in sync with instructor-compose-util.js by shared preview/persist tests.
# Bare "overall" often introduces a count ("Overall 3 main points"), so it is a
# claim only before band/score, ":"/"=" or a score modifier ("is", "là",
# "hiện tại", "của bạn"…), a band written with a decimal ("5.5", "6.0": never
# a count), or an integer band that ends the clause (punctuation, a dash,
# "band"/"điểm", or a "/ 9", "out of 9", "trên 9" denominator).
_BAND_CLAIM = re.compile(
    r"(?:^|[^\w])(?:band(?:\s+score)?|score|điểm|"
    r"overall(?:\s+(?:band|score)|(?=\s*(?:[:=]|(?:hiện tại|tổng|của em|của bạn|bài này|là|is|ở|mức)\s))|"
    r"(?=\s+(?:[0-8][.,][05]|9[.,]0)(?![.,]?\d))|(?=\s+(?:[0-8](?:[.,][05])?|9(?:[.,]0)?)(?![.,]?\d)(?:[ \t]*(?:/|out[ \t]+of|trên)[ \t]*9(?:[.,]0)?(?![.,]?\d)|[ \t]*(?:[.!?;,:()\"'”’\r\n—–]|$)|[ \t]+-(?:\s|$)|[ \t]+(?:band|điểm)(?!\w))))|"
    r"kết\s+quả(?:\s+tổng\s+thể)?|"
    r"your\s+(?:essay|writing)\s+(?:achieves|scores|is\s+at)|"
    r"(?:bài(?:\s+(?:viết|làm))?(?:\s+(?:này|của\s+(?:em|bạn)))?|em|bạn)"
    r"\s+(?:hiện\s+)?(?:đạt|ở(?:\s+mức)?))\s*"
    r"(?:(?:hiện tại|tổng|của em|của bạn|bài này|là|is|ở|mức|band|score)\s+)*"
    r"[:=]?\s*(?P<band>[0-9](?:[.,]\d+)?)"
    r"(?!\w|[.,]\d|\s*(?:phút|câu|từ|đoạn|lần|ý|minutes?|words?|sentences?|paragraphs?|"
    r"ideas?|reasons?|examples?|arguments?|issues?|errors?|mistakes?|"
    r"ý\s+chính|luận\s+điểm|lỗi)\b)",
    re.IGNORECASE,
)
# Accept the "overall" wording _BAND_CLAIM recognises ("target overall is 7.0"),
# so target advice is not mistaken for a wrong attained score.
_TARGET_BAND = re.compile(
    r"(?:^|[^\w])(?:để\s+(?:lên|đạt(?:\s+được)?)|muốn[^.!?;:\n,]*?|"
    r"to\s+(?:reach|achieve|get)|target|aim(?:ing)?\s+(?:for|at)|goal|"
    r"mục\s+tiêu[^.!?;:\n,]*?)"
    r"\s+(?:(?:is|là)\s+)?(?:(?:an?|the)\s+)?"
    r"(?:band(?:\s+score)?|overall(?:\s+band)?(?:\s+score)?)(?:\s+of)?"
    r"\s*(?:(?:is|là)\s+)?[:=]?\s*"
    r"(?P<band>[0-9](?:[.,]\d+)?)(?!\w|[.,]\d)",
    re.IGNORECASE,
)

# "luận điểm 1", "quan điểm 2": numbered points, not scores. When in doubt the
# sentence stays a score: only 1-4 right after the word (no colon), and only
# if nothing else in the sentence could be a band ("luận điểm 1 đạt 6.5").
# Mirrored in instructor-compose-util.js.
_NUMBERED_POINT = re.compile(
    r"(?<!\w)((?:luận|quan|ưu|nhược|khuyết|đặc)\s+)điểm((?:\s+số)?\s+)[1-4]"
    r"(?!\w|[.,]\d|\s*(?:/|trên\s+9|out\s+of|điểm|band))",
    re.IGNORECASE,
)
_SCORE_SUFFIX = r"(?:đ|r|điểm|band)(?!\w)|½"
_COUNT_UNIT = r"phút|câu|từ(?!\s+(?:giám|giáo|thầy|cô|hệ|bài|đầu|người|máy|AI)(?!\w))|đoạn|lần(?!\s+(?:này|trước|sau|đầu|cuối|gần|thi|viết|nữa|thứ)(?!\w))|ý|ví\s+dụ|lỗi|luận\s+điểm"
_OTHER_SCORE_LIKE = re.compile(
    rf"(?<!\d)(?<!\d[.,])(?:"
    rf"[0-9][.,]\d+(?!(?!{_SCORE_SUFFIX})\w|[.,]\d|\s*%)"
    rf"|[0-9](?!(?!{_SCORE_SUFFIX})\w|[.,]\d|\s*(?:%|(?:{_COUNT_UNIT})(?!\w)))"
    rf")|rưỡi",
    re.IGNORECASE,
)


def _mask_numbered_points(sentence: str) -> str:
    """Blank numbered points before score matching; same length, offsets hold."""
    masked = _NUMBERED_POINT.sub(lambda m: f"{m[1]}____{m[2]}_", sentence)
    return sentence if _OTHER_SCORE_LIKE.search(masked) else masked


_SENTENCE_START = re.compile(r"[.!?]\s+|[\r\n]")
_WARNING = "⚠️"
_HIDDEN_SCORE_SUMMARY_FALLBACK = (
    "Hãy dựa vào nhận xét theo từng tiêu chí để chọn điểm cần cải thiện."
)
# Shared attained-band mention detector (used by both student hidden-score
# redaction and mock blind grading so the two paths never drift apart).
# Unit exclusions apply ONLY to bare integer matches in the num2 branch
# ("bài được 4 đoạn"); explicit band/score/điểm (num1), x/9 (num3), and
# any .5/,5 decimal score always match regardless of following words.
_BAND_MENTION_RE = re.compile(
    r"(?:"
    r"\b(?:ielts\s*)?(?:overall\s*)?(?:band(?:\s*điểm)?(?:\s*tổng(?:\s*thể)?)?|score|điểm(?:\s*số|\s*tổng(?:\s*thể)?)?)\s*(?:score\s*)?"
    r"(?:is|are|was|were|around|at|of|là|đạt|khoảng|tầm|=|:|\s){0,3}\s*(?P<num1>[0-9](?:[.,][05])?)(?!\w|[.,]\d)"
    r"|\b(?:bài(?:\s+(?:viết|làm))?(?:\s+(?:này|của\s+(?:em|bạn)))?|em|bạn)\s+(?:hiện\s+)?(?:đạt|được|ở(?:\s+mức)?)\s*(?:khoảng|tầm|band|điểm|mức|:|\s){0,3}\s*"
    r"(?P<num2>[0-9][.,][05](?!\w|[.,]\d)|[0-9](?!\w|[.,]\d|\s*(?:phút|câu|từ|đoạn|lần|ý|ví\s+dụ|minutes?|words?|sentences?|paragraphs?|"
    r"ideas?|reasons?|examples?|arguments?|issues?|errors?|mistakes?|"
    r"ý\s+chính|luận\s+điểm|lỗi)\b))"
    r"|\b(?P<num3>[0-9](?:[.,][05])?)\s*/\s*9(?:[.,]0)?(?!\w|[.,]\d)"
    r")",
    re.IGNORECASE,
)
_HIDDEN_SCORE_ROW_KEYS = (
    "overall_band_score",
    "band_main_criterion",
    "band_coherence_cohesion",
    "band_lexical_resource",
    "band_grammatical_range",
)
_HIDDEN_SCORE_JSON_KEYS = (
    "overallBandScore",
    "bandTrajectoryAnalysis",
)
_HIDDEN_CRITERION_SCORE_KEYS = ("bandScore", "band")


def _targets(sentence: str, overall: float) -> set[int]:
    """End positions of advice targeting a band at or above the final band."""
    return {
        match.end("band") for match in _TARGET_BAND.finditer(sentence)
        if float(match["band"].replace(",", ".")) >= overall
    }


def _claims(sentence: str, overall: float) -> list[float]:
    # Match each target's number, so a later current-band claim in the same
    # sentence cannot hide behind advice ("target band 7, currently band 5.5").
    targets = _targets(sentence, overall)
    sentence = _mask_numbered_points(sentence)
    return [
        float(match["band"].replace(",", "."))
        for match in _BAND_CLAIM.finditer(sentence)
        if match.end("band") not in targets
    ]


def _has_stale_claim(sentence: str, overall: float) -> bool:
    return any(band != overall for band in _claims(sentence, overall))


def _has_current_claim(sentence: str, overall: float) -> bool:
    return overall in _claims(sentence, overall)


def _as_sentence(text: str) -> str:
    text = text.strip()
    text = text[:1].upper() + text[1:]
    return text if re.search(r"[.!?]$", text) else text + "."


def _without_stale_claim(sentence: str, overall: float) -> str | None:
    """Drop a stale-claim sentence, but keep target advice after a ';'.

    Keep only ';' clauses carrying their own target advice: any other clause
    may depend on the dropped score ("thấp hơn mức trung bình 6.0").
    """
    if not _has_stale_claim(sentence, overall):
        return sentence
    advice = [
        clause.strip() for clause in sentence.split(";")
        if _targets(clause, overall) and not _has_stale_claim(clause, overall)
    ]
    return _as_sentence("; ".join(advice)) if advice else None


def _band_mention_end(match: re.Match[str]) -> int:
    for group in ("num1", "num2", "num3"):
        if match.group(group) is not None:
            return match.end(group)
    return match.end()


def _has_band_mention(sentence: str, *, keep_target_advice: bool) -> bool:
    if keep_target_advice:
        if _claims(sentence, 0.0):
            return True
        target_ends = _targets(sentence, 0.0)
        return any(
            _band_mention_end(m) not in target_ends
            for m in _BAND_MENTION_RE.finditer(_mask_numbered_points(sentence))
        )
    return bool(_BAND_MENTION_RE.search(_mask_numbered_points(sentence)))


def _without_attained_claim(sentence: str, *, keep_target_advice: bool = True) -> str | None:
    """Drop any sentence claiming an attained band; keep pure ';' target advice."""
    if not _has_band_mention(sentence, keep_target_advice=keep_target_advice):
        return sentence
    if not keep_target_advice:
        return None
    advice = [
        clause.strip() for clause in sentence.split(";")
        if _targets(clause, 0.0) and not _has_band_mention(clause, keep_target_advice=True)
    ]
    return _as_sentence("; ".join(advice)) if advice else None


def _split_missing_image_caveat(summary: str) -> tuple[str, str]:
    """Separate the canonical missing-image caveat from narrative body text."""
    caveat = (
        GeminiWritingGrader._MISSING_IMAGE_CAVEAT
        if summary_flags_missing_image(summary) else ""
    )
    body = summary
    leading = []
    while summary_flags_missing_image(body):
        body = body.lstrip()[len(_WARNING):]
        marker = body.index(MISSING_IMAGE_CAVEAT_MARKER)
        start = max(
            (match.end() for match in _SENTENCE_START.finditer(body[:marker])), default=0
        )
        if body[:start].strip():
            leading.append(_as_sentence(body[:start]))
        marker_end = marker + len(MISSING_IMAGE_CAVEAT_MARKER)
        end = re.search(r"[.!?](?:\s|$)|[\r\n]", body[marker_end:])
        body = body[marker_end + end.end():].lstrip() if end else ""
    body = " ".join(part for part in [*leading, body] if part)
    return caveat, body


def strip_band_claims_text(
    text: object,
    *,
    empty_fallback: str = "",
    keep_caveat: bool = False,
    keep_target_advice: bool = False,
) -> str:
    """Unified band-claim stripper for both student redaction and blind grading.

    Splits paragraphs on blank lines, lines on ``\\r?\\n``, and sentences on
    sentence-ending punctuation so newline-separated advice is preserved.
    """
    if not isinstance(text, str) or not text.strip():
        return empty_fallback
    caveat, body = _split_missing_image_caveat(text.strip())
    kept_caveat = caveat if keep_caveat else ""

    def _clean_line(line: str) -> str:
        parts = [s for s in re.split(r"(?<=[.!?])[ \t]+", line) if s.strip()]
        kept: list[str] = []
        changed = False
        for sentence in parts:
            if keep_target_advice:
                cleaned = _without_attained_claim(sentence, keep_target_advice=True)
            else:
                cleaned = _without_stale_claim(sentence, -1.0)
                if cleaned is not None and _BAND_MENTION_RE.search(_mask_numbered_points(cleaned)):
                    cleaned = None
            if cleaned is None or not cleaned.strip():
                changed = True
                continue
            if cleaned.strip() != sentence.strip():
                changed = True
            kept.append(cleaned.strip())
        if not changed:
            return line
        return " ".join(kept)

    paragraphs = re.split(r"\r?\n[ \t]*\r?\n", body) if body else []
    cleaned_paragraphs: list[str] = []
    for paragraph in paragraphs:
        lines = re.split(r"\r?\n", paragraph)
        cleaned_lines = [c for c in (_clean_line(ln) for ln in lines) if c.strip()]
        if cleaned_lines:
            cleaned_paragraphs.append("\n".join(cleaned_lines))
    qualitative = "\n\n".join(cleaned_paragraphs)
    if not kept_caveat and qualitative == body and not caveat:
        return text
    return kept_caveat + (qualitative or empty_fallback)


def strip_attained_band_sentences(
    summary: str | None,
    *,
    empty_fallback: str | None = None,
) -> str:
    """Remove attained-band claims from student-facing feedback text at read time.

    Reuses the shared ``strip_band_claims_text`` engine, keeping missing-image
    caveats and pure target advice (e.g. ``"để lên band 7"``). Never mutates input.
    """
    if not summary or not isinstance(summary, str):
        return ""
    fallback = _HIDDEN_SCORE_SUMMARY_FALLBACK if empty_fallback is None else empty_fallback
    return strip_band_claims_text(
        summary,
        empty_fallback=fallback,
        keep_caveat=True,
        keep_target_advice=True,
    )


def strip_prose_tree(
    value: object,
    *,
    strip_fn,
    pop_keys: tuple[str, ...] = (),
    null_keys: tuple[str, ...] = (),
) -> object:
    """Recursively copy nested prose structures while stripping band claims."""
    if isinstance(value, str):
        return strip_fn(value)
    if isinstance(value, list):
        out = []
        for item in value:
            redacted = strip_prose_tree(
                item, strip_fn=strip_fn, pop_keys=pop_keys, null_keys=null_keys,
            )
            if isinstance(redacted, str) and not redacted.strip():
                continue
            out.append(redacted)
        return out
    if isinstance(value, dict):
        cleaned = {}
        for key, val in value.items():
            if key in pop_keys:
                continue
            if key in null_keys:
                cleaned[key] = None
            else:
                cleaned[key] = strip_prose_tree(
                    val, strip_fn=strip_fn, pop_keys=pop_keys, null_keys=null_keys,
                )
        return cleaned
    return value


def _strip_criteria_band_scores(criteria: object) -> object:
    """Copy ``criteriaFeedback`` dropping numeric band fields and prose claims."""
    def _clean_entry(value: dict) -> dict:
        entry = dict(value)
        for score_key in _HIDDEN_CRITERION_SCORE_KEYS:
            entry.pop(score_key, None)
        for prose_key in ("explanation", "feedback"):
            if isinstance(entry.get(prose_key), str):
                entry[prose_key] = strip_attained_band_sentences(
                    entry[prose_key], empty_fallback="",
                )
        return entry

    if isinstance(criteria, dict):
        return {
            key: (_clean_entry(value) if isinstance(value, dict) else value)
            for key, value in criteria.items()
        }
    if isinstance(criteria, list):
        return [
            (_clean_entry(item) if isinstance(item, dict) else item)
            for item in criteria
        ]
    return criteria


def redact_hidden_scores_for_student(
    feedback_row: dict | None,
    *,
    hide_scores: bool,
) -> dict | None:
    """Return a copy of a student feedback row with hidden band data removed.

    Read-time only: never mutates ``feedback_row``, nested dicts, or DB rows.
    Handles ``feedback_json`` stored as either a dict or a JSON string.
    """
    if feedback_row is None or not hide_scores:
        return feedback_row
    out = dict(feedback_row)
    for col in _HIDDEN_SCORE_ROW_KEYS:
        out.pop(col, None)

    fj = out.get("feedback_json")
    was_str = isinstance(fj, str)
    parsed: dict | None = None
    if isinstance(fj, dict):
        parsed = dict(fj)
    elif was_str:
        try:
            loaded = json.loads(fj)
        except Exception:
            loaded = None
        if isinstance(loaded, dict):
            parsed = dict(loaded)

    if parsed is not None:
        for key in _HIDDEN_SCORE_JSON_KEYS:
            parsed.pop(key, None)
        if "keyTakeaways" in parsed and parsed["keyTakeaways"] is not None:
            parsed["keyTakeaways"] = strip_prose_tree(
                parsed["keyTakeaways"],
                strip_fn=lambda s: strip_attained_band_sentences(s, empty_fallback=""),
            )
        if "criteriaFeedback" in parsed:
            parsed["criteriaFeedback"] = _strip_criteria_band_scores(
                parsed["criteriaFeedback"]
            )
        if isinstance(parsed.get("overallBandScoreSummary"), str):
            parsed["overallBandScoreSummary"] = strip_attained_band_sentences(
                parsed["overallBandScoreSummary"]
            )
        out["feedback_json"] = (
            json.dumps(parsed, ensure_ascii=False) if was_str else parsed
        )
    return out


def sanitize_feedback_for_student(
    feedback_row: dict | None,
    *,
    hide_scores: bool = False,
) -> dict | None:
    """gói tải dữ liệu: phần Writing theo trang kết quả (pure, no DB calls)."""
    if feedback_row is None:
        return None
    out = dict(feedback_row)
    fj = out.get("feedback_json")
    if isinstance(fj, dict) and "aiContentAnalysis" in fj:
        stripped = dict(fj)
        stripped.pop("aiContentAnalysis", None)
        out["feedback_json"] = stripped
    elif isinstance(fj, str):
        try:
            parsed_fj = json.loads(fj)
        except Exception:
            parsed_fj = None
        if isinstance(parsed_fj, dict) and "aiContentAnalysis" in parsed_fj:
            parsed_fj.pop("aiContentAnalysis", None)
            out["feedback_json"] = json.dumps(parsed_fj, ensure_ascii=False)
    if hide_scores:
        out = redact_hidden_scores_for_student(out, hide_scores=True)
    return out


def _band(value: object) -> float | None:
    """Trajectory is an untyped model dict; an unusable band is also stale."""
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and 0 <= number <= 9 else None


def align_overall_band_feedback(feedback: dict, overall: float) -> None:
    """Apply forward at grading/edit writes; never rewrite stored source versions.

    Numeric substitution cannot repair comparisons (e.g. 'below average' may
    become false), or distinguish a historical score from this essay's score.
    Rebuild the affected narrative from the final band instead, without AI.
    """
    model_band = feedback["overallBandScore"]
    feedback["overallBandScore"] = overall
    trajectory = feedback.get("bandTrajectoryAnalysis")
    # Composed versions start from a shallow copy of a source version's JSON.
    # Never let trajectory updates mutate that immutable source object.
    if isinstance(trajectory, dict):
        trajectory = dict(trajectory)
        feedback["bandTrajectoryAnalysis"] = trajectory
    trajectory_band = (
        _band(trajectory.get("current_band")) if isinstance(trajectory, dict) else None
    )
    trajectory_stale = (
        isinstance(trajectory, dict)
        and trajectory_band != overall
    )
    changed = model_band != overall or trajectory_stale

    if changed:
        summary = feedback["overallBandScoreSummary"]
        # Replace complete score-bearing sentences, rather than substituting
        # numbers inside historical/target comparisons. Keep qualitative advice.
        caveat, body = _split_missing_image_caveat(summary)
        sentences = re.split(r"(?<=[.!?])\s+", body)
        kept = [
            sentence for sentence in
            (_without_stale_claim(sentence, overall) for sentence in sentences)
            if sentence is not None
        ]
        removed_claim = any(_has_stale_claim(sentence, overall) for sentence in sentences)
        # A kept sentence may already state the final band; never repeat it.
        add_band = removed_claim and not any(
            _has_current_claim(sentence, overall) for sentence in kept
        )
        if removed_claim or caveat:
            qualitative = " ".join(kept)
            feedback["overallBandScoreSummary"] = (
                caveat + (f"Bài viết đạt band {overall:.1f}. " if add_band else "")
                + (qualitative or _HIDDEN_SCORE_SUMMARY_FALLBACK)
            )

    if not isinstance(trajectory, dict):
        return
    trajectory["current_band"] = overall
    if not changed:
        return

    explanation = f"Bài này đạt band {overall:.1f}"
    average = _band(trajectory.get("average_last_5"))
    if average is not None:
        comparison = (
            "cao hơn" if overall > average else
            "thấp hơn" if overall < average else "bằng"
        )
        explanation += f", {comparison} mức trung bình 5 bài gần nhất ({average:g})"
    trajectory["trend_explanation"] = explanation + "."
    trajectory["next_target"] = (
        f"Mục tiêu tiếp theo là band {min(9.0, overall + 0.5):.1f}; "
        "ưu tiên cải thiện theo nhận xét ở từng tiêu chí."
        if overall < 9 else
        "Duy trì band 9.0 và tiếp tục luyện tập để giữ chất lượng ổn định."
    )
