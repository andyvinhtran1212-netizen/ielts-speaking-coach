"""services/writing_prompt_analysis.py — Task 1 chart → verified answer key.

One-time vision extraction of a Task 1 Academic prompt image into static facts
(`PromptImageAnalysis`) that an admin reviews and that later anchor Task
Achievement grading. See docs/WRITING_TASK1_ANALYSIS_SPEC.md.

Reuses the writing grader's Gemini call/parse machinery (`_call_with_retry` +
`_parse_response`) so the retry / JSON-repair behaviour matches grading exactly —
no second copy of that logic to keep in sync.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional

import httpx

from config import settings
from models.writing_feedback import (
    ExtractedPromptImageAnalysis,
    MAX_DATA_LABEL_CHARS,
    MAX_DATA_UNIT_CHARS,
    MAX_DATA_VALUE_CHARS,
    MAX_FEATURE_CHARS,
    MAX_KEY_FEATURES,
    MAX_NOTABLE_DATA,
    PromptImageAnalysis,
    _coerce_to_text,
)
from services.gemini_writing_grader import GeminiWritingGrader, get_grader
from services.writing_prompt_image import detect_format


logger = logging.getLogger(__name__)

_FETCH_TIMEOUT_S = 20.0
_MAX_OVERVIEW_CHARS = 2000
_MAX_AXES_CHARS = 1500
_MAX_GRADING_NOTE_CHARS = 1000
_WARNING_FOOTER = "So lại với hình trước khi duyệt."
STUCK_PENDING_TIMEOUT_SECONDS = 15 * 60
STUCK_PENDING_ERROR_MESSAGE = (
    "Máy chủ khởi động lại khi đang phân tích. Bấm phân tích lại."
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_ts(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _same_revision(stored: str | None, expected: str) -> bool:
    """Compare revision tokens as instants: Postgres drops trailing zeros of the
    fraction (``.123400`` comes back as ``.1234``), so equal tokens can differ as text."""
    if stored == expected:
        return True
    parsed = _parse_ts(stored)
    return parsed is not None and parsed == _parse_ts(expected)


_SYSTEM_PROMPT = (
    "You are an IELTS Academic Writing Task 1 examiner. Read the prompt IMAGE and "
    "extract the answer key: the OBJECTIVE facts a band-9 response must report. "
    "First decide the visual type (chart_type), then apply the matching rules "
    "below.\n\n"
    "== Language ==\n"
    "Write EVERY value in English (overview, key_features, notable_data labels and "
    "units, axes_or_categories, grading_note), even if the prompt text or these "
    "instructions contain another language. Copy labels from the image verbatim.\n\n"
    "== Time frame and tense ==\n"
    "- Take the time frame ONLY from the image and the prompt text. The user "
    "message states today's date; a year up to the current year is past data.\n"
    "- Never call a figure projected, forecast, predicted or estimated because "
    "its year seems late to you. Use those words, or future forms, only when the "
    "image or prompt marks the figures that way (e.g. 'projected', 'forecast', "
    "'(est.)', 'planned', 'proposed', a legend for a projection).\n"
    "- Describe past data in past tense. In grading_note, state the time frame "
    "and the tense a response should use (e.g. 'all figures are past (2015–2025): "
    "past tenses').\n\n"
    "== DATA CHARTS (line/bar/pie/table) ==\n"
    "- overview: the overall trends / biggest differences (1–2 sentences).\n"
    "- key_features: 3–6 trends / comparisons / extremes a response must cover.\n"
    "- notable_data: the checkable figures ({label, value, unit}). For a TABLE, "
    "and for any chart that prints its values, include EVERY printed value: one "
    "entry per cell or data label, labelled '<row> <column>' (e.g. 'Zoo 2015'), "
    "with no row or column skipped. A blank or '–' cell is not a value: leave it "
    "out and say so in grading_note. For values read off an axis, give the "
    "closest reading and prefix it with 'about'. Above 40 values, keep the "
    "start/end points and extremes of every series.\n"
    "- axes_or_categories: axes / units / categories (all rows and columns of a "
    "table).\n\n"
    "== MAPS (usually before/after, or two sites) ==\n"
    "- overview: the OVERALL change + the time frame (e.g. 'the area became more "
    "residential and commercial between 1990 and 2010').\n"
    "- key_features: every discrete change, ONE change per line, in the form "
    "'<location>: <feature> added/removed/moved/extended/reduced/converted "
    "into/unchanged'. Do not merge changes. Cover every change you can see.\n"
    "- Report only features that are labelled or clearly drawn in the image, using "
    "their labels. Take compass directions from the map's north arrow (top = north "
    "if there is none) and describe locations relative to labelled features. If a "
    "location is unclear, leave it out rather than guess. Never add a feature, "
    "name, number or direction that is not in the image.\n"
    "- notable_data: only numbers printed on the map (e.g. 'Car park (120 "
    "spaces)'); otherwise empty.\n"
    "- axes_or_categories: the panels / time frame, or empty.\n\n"
    "== PROCESS DIAGRAMS ==\n"
    "- overview: the NUMBER of stages + whether the process is LINEAR or CYCLICAL "
    "+ where it starts and ends.\n"
    "- key_features: EVERY stage IN ORDER, each line starting 'Stage N:' with the "
    "input→output where shown. The ORDER is mandatory.\n"
    "- notable_data: only numbers printed in the diagram (durations, "
    "quantities); otherwise empty.\n"
    "- axes_or_categories: empty.\n\n"
    "== General ==\n"
    "- chart_type: one of line|bar|pie|table|map|process|mixed.\n"
    "- grading_note: a short note for the grader (time frame and tense, missing "
    "cells, anything that is easy to misread).\n"
    "Describe ONLY what is in the image. NEVER invent figures. Return JSON only."
)


def prompt_analysis_usage_context(
    prompt_id: str,
    *,
    requested_by: Optional[str],
    trigger: str,
) -> dict:
    """ai_usage_logs context for one extraction: the prompt it ran on and the
    admin whose create/PATCH/reanalyze started it (None for the backfill
    script, which has no requesting user)."""
    return {
        "user_id": requested_by,
        "session_id": None,
        "feature": "writing_prompt_analysis",
        "operation": "extract_answer_key",
        "resource_type": "writing_prompt",
        "resource_id": prompt_id,
        "metadata": {"prompt_id": prompt_id, "trigger": trigger},
    }


def _extraction_warnings(raw_text: str) -> list[str]:
    """Count trimmed/dropped items directly from the raw AI JSON before validation."""
    first = raw_text.find("{")
    if first == -1 or raw_text.rfind("}") < first:
        return []
    try:
        data, _ = json.JSONDecoder(strict=False).raw_decode(raw_text, first)
    except (json.JSONDecodeError, ValueError):
        json_slice = raw_text[first:]
        cleaned = GeminiWritingGrader._strip_trailing_json_commas(json_slice)
        if cleaned == json_slice:
            return []
        try:
            data, _ = json.JSONDecoder(strict=False).raw_decode(cleaned, 0)
        except (json.JSONDecodeError, ValueError):
            return []
    if not isinstance(data, dict):
        return []

    warnings: list[str] = []
    overview = _coerce_to_text(data.get("overview"), _MAX_OVERVIEW_CHARS + 1)
    if overview and len(overview) > _MAX_OVERVIEW_CHARS:
        warnings.append(f"Đã rút gọn tổng quan ({_MAX_OVERVIEW_CHARS} ký tự).")
    axes = _coerce_to_text(data.get("axes_or_categories"), _MAX_AXES_CHARS + 1)
    if axes and len(axes) > _MAX_AXES_CHARS:
        warnings.append(f"Đã rút gọn trục/nhóm ({_MAX_AXES_CHARS} ký tự).")
    grading_note = _coerce_to_text(data.get("grading_note"), _MAX_GRADING_NOTE_CHARS + 1)
    if grading_note and len(grading_note) > _MAX_GRADING_NOTE_CHARS:
        warnings.append(f"Đã rút gọn ghi chú chấm ({_MAX_GRADING_NOTE_CHARS} ký tự).")

    raw_features = data.get("key_features")
    if isinstance(raw_features, list):
        non_empty = [
            (str(item).strip() if isinstance(item, str) else (_coerce_to_text(item, MAX_FEATURE_CHARS + 1) or "").strip())
            for item in raw_features
        ]
        kept_candidates = [x for x in non_empty if x]
        if len(kept_candidates) > MAX_KEY_FEATURES:
            warnings.append(
                f"AI đọc được {len(kept_candidates)} ý chính, chỉ giữ {MAX_KEY_FEATURES} ý đầu."
            )
        dropped_empty = len(raw_features) - len(kept_candidates)
        if dropped_empty > 0:
            warnings.append(f"Đã bỏ {dropped_empty} dòng ý chính trống.")
        long_features = sum(1 for x in kept_candidates[:MAX_KEY_FEATURES] if len(x) > MAX_FEATURE_CHARS)
        if long_features > 0:
            warnings.append(
                f"Đã rút gọn {long_features} ý chính quá dài ({MAX_FEATURE_CHARS} ký tự)."
            )

    raw_data = data.get("notable_data")
    if isinstance(raw_data, list):
        valid_rows = []
        dropped_rows = 0
        for row in raw_data:
            if not isinstance(row, dict):
                dropped_rows += 1
                continue
            label = (_coerce_to_text(row.get("label"), MAX_DATA_LABEL_CHARS + 1) or "").strip()
            value = (_coerce_to_text(row.get("value"), MAX_DATA_VALUE_CHARS + 1) or "").strip()
            if not label or not value:
                dropped_rows += 1
                continue
            unit = (_coerce_to_text(row.get("unit"), MAX_DATA_UNIT_CHARS + 1) or "").strip()
            valid_rows.append((label, value, unit))
        if len(valid_rows) > MAX_NOTABLE_DATA:
            warnings.append(
                f"AI đọc được {len(valid_rows)} số liệu, chỉ giữ {MAX_NOTABLE_DATA} số liệu đầu."
            )
        if dropped_rows > 0:
            warnings.append(
                f"Đã bỏ {dropped_rows} dòng số liệu thiếu nhãn hoặc giá trị."
            )
        truncated_units = sum(
            1 for _l, _v, u in valid_rows[:MAX_NOTABLE_DATA] if len(u) > MAX_DATA_UNIT_CHARS
        )
        if truncated_units > 0:
            warnings.append(
                f"Đã rút gọn đơn vị dài ở {truncated_units} dòng số liệu."
            )
        truncated_lv = sum(
            1
            for l, v, _u in valid_rows[:MAX_NOTABLE_DATA]
            if len(l) > MAX_DATA_LABEL_CHARS or len(v) > MAX_DATA_VALUE_CHARS
        )
        if truncated_lv > 0:
            warnings.append(
                f"Đã rút gọn nhãn hoặc giá trị quá dài ở {truncated_lv} dòng số liệu."
            )
    if warnings:
        warnings.append(_WARNING_FOOTER)
    return warnings


async def analyze_prompt_image(
    *,
    image_url: str,
    prompt_text: Optional[str] = None,
    model: Optional[str] = None,
    usage_context: Optional[dict] = None,
    warnings_out: Optional[list[str]] = None,
) -> tuple[PromptImageAnalysis, str]:
    """Download the prompt chart and extract its verified answer key.

    Returns ``(analysis, model_used)``. Raises on fetch / non-image / parse
    failure — the caller (the BG trigger) catches and records status='failed'
    so the admin UI can offer a re-analyze. This function does NOT touch the DB
    (the grader call writes its ai_usage_logs rows with ``usage_context``).
    """
    resolved_model = model or settings.WRITING_ANALYSIS_MODEL

    # `image_url` is the stored ref; a private-bucket path is signed for this
    # fetch only (services/writing_image_access.py).
    from services.writing_image_access import fetchable_image_url
    fetch_url = await asyncio.to_thread(fetchable_image_url, image_url)
    if not fetch_url:
        raise RuntimeError("prompt image is not fetchable (signing unavailable)")
    async with httpx.AsyncClient(timeout=_FETCH_TIMEOUT_S) as client:
        resp = await client.get(fetch_url)
    if resp.status_code != 200 or not resp.content:
        raise RuntimeError(f"prompt image fetch failed: HTTP {resp.status_code}")

    fmt = detect_format(resp.content)
    if fmt is None:
        raise RuntimeError("prompt image is not a supported PNG/JPG/WebP payload")
    mime = "image/jpeg" if fmt == "jpg" else f"image/{fmt}"

    grader = get_grader()
    # Today's date anchors the tense rule: without it the model reads a recent
    # past year (e.g. 2025) as "projected" data.
    user_prompt = (
        f"Today's date: {datetime.now(timezone.utc).date().isoformat()}\n\n"
        f"## Prompt text\n{prompt_text or '(no prompt text)'}\n\n"
        "Extract the answer key from the attached IMAGE. Write it in English."
    )
    text, _usage = await grader._call_with_retry(
        model_name=resolved_model,
        system_prompt=_SYSTEM_PROMPT,
        user_prompt=user_prompt,
        image=(resp.content, mime),
        parse_schema=ExtractedPromptImageAnalysis,
        usage_context=usage_context,
    )
    if warnings_out is not None:
        warnings_out.extend(_extraction_warnings(text))
    analysis = grader._parse_response(text, schema=ExtractedPromptImageAnalysis)
    return analysis, resolved_model


# ── DB-aware orchestration (trigger + BG task) ────────────────────────


def image_needs_analysis(prompt: dict) -> bool:
    """True when a task1_academic prompt has an image whose public_id differs
    from the one the current analysis was derived from — i.e. the chart is new
    or was replaced, so the answer key is missing or stale."""
    if prompt.get("task_type") != "task1_academic" or not prompt.get("prompt_image_url"):
        return False
    return prompt.get("prompt_image_public_id") != prompt.get("prompt_image_analysis_public_id")


def mark_analysis_pending(
    prompt_id: str,
    expected_image_public_id: str,
) -> str | None:
    """Flip the prompt into 'pending' (and un-review) so the UI shows work in
    flight the instant a create/PATCH/reanalyze is accepted, before the BG task
    runs. Un-reviewing here is intentional: a new image must be re-approved."""
    from database import supabase_admin
    pending_token = _now_iso()
    result = supabase_admin.table("writing_prompts").update({
        "prompt_image_analysis_status":   "pending",
        "prompt_image_analysis_reviewed": False,
        "prompt_image_analysis_error":    None,
        # Also serves as the revision token for this extraction request. A
        # slower older task cannot overwrite a later reanalysis of the same
        # storage object.
        "prompt_image_analysis_at":       pending_token,
    }).eq("id", prompt_id).eq(
        "task_type", "task1_academic"
    ).eq(
        "prompt_image_public_id", expected_image_public_id
    ).execute()
    return pending_token if result.data else None


async def run_and_store_analysis(
    prompt_id: str,
    expected_pending_at: str | None = None,
    *,
    requested_by: str | None = None,
    trigger: str = "backfill",
) -> None:
    """BG task: (re)extract the answer key for one prompt and persist it.

    NEVER raises — a failure records status='failed' + the error so the admin UI
    can offer a re-analyze. Stamps `analysis_public_id` with the image it ran on
    so `image_needs_analysis` won't re-trigger until the chart changes again. The
    result lands `reviewed=False` — an admin must approve before it grades."""
    from database import supabase_admin
    try:
        rows = (
            await asyncio.to_thread(
                lambda: (
                    supabase_admin.table("writing_prompts")
                    .select(
                        "id, task_type, prompt_text, prompt_image_url, "
                        "prompt_image_public_id, prompt_image_analysis_at"
                    )
                    .eq("id", prompt_id).limit(1).execute()
                )
            )
        ).data
        if not rows:
            return
        p = rows[0]
        if p.get("task_type") != "task1_academic" or not p.get("prompt_image_url"):
            return
        if (
            expected_pending_at is not None
            and not _same_revision(p.get("prompt_image_analysis_at"), expected_pending_at)
        ):
            logger.info("[prompt-analysis] stale request skipped prompt=%s", prompt_id)
            return

        extraction_warnings: list[str] = []
        analysis, model = await analyze_prompt_image(
            image_url=p["prompt_image_url"], prompt_text=p.get("prompt_text"),
            usage_context=prompt_analysis_usage_context(
                prompt_id, requested_by=requested_by, trigger=trigger,
            ),
            warnings_out=extraction_warnings,
        )
        warning_text = " ".join(extraction_warnings).strip()
        # Compare-and-set on the storage fingerprint. The chart can be replaced
        # while the model is running; an old result must never become the answer
        # key for the new image.
        ready_query = supabase_admin.table("writing_prompts").update({
            "prompt_image_analysis":           analysis.model_dump(),
            "prompt_image_analysis_status":    "ready",
            "prompt_image_analysis_reviewed":  False,
            "prompt_image_analysis_model":     model,
            "prompt_image_analysis_public_id": p.get("prompt_image_public_id"),
            "prompt_image_analysis_error":     warning_text[:500] if warning_text else None,
            "prompt_image_analysis_at":        _now_iso(),
        }).eq("id", prompt_id).eq(
            "prompt_image_public_id", p.get("prompt_image_public_id")
        )
        if expected_pending_at is not None:
            ready_query = ready_query.eq(
                "prompt_image_analysis_at", expected_pending_at
            )
        result = await asyncio.to_thread(ready_query.execute)
        if not result.data:
            logger.info("[prompt-analysis] stale result discarded prompt=%s", prompt_id)
            return
        logger.info("[prompt-analysis] ready prompt=%s model=%s", prompt_id, model)
    except Exception as exc:  # noqa: BLE001 — BG task, must not surface
        logger.warning("[prompt-analysis] failed prompt=%s: %s", prompt_id, exc)
        try:
            failure_query = supabase_admin.table("writing_prompts").update({
                "prompt_image_analysis_status": "failed",
                "prompt_image_analysis_error":  str(exc)[:500],
                "prompt_image_analysis_at":     _now_iso(),
            }).eq("id", prompt_id)
            # `p` is available after the canonical row read. If the failure
            # happened before that read completed, do not risk marking an
            # unrelated/current image failed.
            if "p" in locals():
                failure_query = failure_query.eq(
                    "prompt_image_public_id", p.get("prompt_image_public_id")
                )
                if expected_pending_at is not None:
                    failure_query = failure_query.eq(
                        "prompt_image_analysis_at", expected_pending_at
                    )
                await asyncio.to_thread(failure_query.execute)
        except Exception:  # noqa: BLE001 — best effort
            pass


def reap_stuck_prompt_analyses(
    *,
    now: datetime | None = None,
    timeout_seconds: int = STUCK_PENDING_TIMEOUT_SECONDS,
) -> dict:
    """Flip Task 1 prompt image analyses stuck in 'pending' past timeout to 'failed'.

    Never calls AI. Uses a compare-and-set on both status='pending' and the
    observed ``prompt_image_analysis_at`` token, and writes a NEW token on
    transition so a late AI result from the old run cannot overwrite a manual
    answer key saved after the prompt unlocks.
    """
    from database import supabase_admin

    current = (
        datetime.now(timezone.utc)
        if now is None
        else (now.replace(tzinfo=timezone.utc) if now.tzinfo is None else now.astimezone(timezone.utc))
    )
    cutoff = current - timedelta(seconds=timeout_seconds)
    summary = {"candidates": 0, "failed": 0, "skipped": 0}

    try:
        rows = (
            supabase_admin.table("writing_prompts")
            .select("id, prompt_image_analysis_at")
            .eq("prompt_image_analysis_status", "pending")
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[prompt-analysis-reaper] candidate query failed: %s", exc)
        return {**summary, "read_failed": True}

    summary["candidates"] = len(rows)
    for row in rows:
        prompt_id = row.get("id")
        pending_at = row.get("prompt_image_analysis_at")
        if not prompt_id:
            summary["skipped"] += 1
            continue
        if not pending_at:
            logger.warning(
                "[prompt-analysis-reaper] skipping prompt=%s with missing prompt_image_analysis_at",
                prompt_id,
            )
            summary["skipped"] += 1
            continue
        pending_ts = _parse_ts(pending_at)
        if pending_ts is None:
            logger.warning(
                "[prompt-analysis-reaper] skipping prompt=%s with invalid prompt_image_analysis_at=%r",
                prompt_id, pending_at,
            )
            summary["skipped"] += 1
            continue
        if pending_ts > cutoff:
            summary["skipped"] += 1
            continue
        try:
            new_token = current.isoformat()
            res = (
                supabase_admin.table("writing_prompts")
                .update({
                    "prompt_image_analysis_status": "failed",
                    "prompt_image_analysis_error":  STUCK_PENDING_ERROR_MESSAGE,
                    "prompt_image_analysis_at":     new_token,
                })
                .eq("id", prompt_id)
                .eq("prompt_image_analysis_status", "pending")
                .eq("prompt_image_analysis_at", pending_at)
                .execute()
            )
            if not (res.data or []):
                summary["skipped"] += 1
                continue
            summary["failed"] += 1
            logger.warning(
                "[prompt-analysis-reaper] marked stuck pending prompt=%s failed",
                prompt_id,
            )
        except Exception as exc:  # noqa: BLE001 — one bad row must not stop the sweep
            logger.exception(
                "[prompt-analysis-reaper] recovery failed prompt=%s: %s",
                prompt_id, exc,
            )
            summary["skipped"] += 1

    return summary
