"""routers/error_logs.py — Sprint 12.3 (DEBT-ADMIN-IA-REFACTOR 3/8).

Custom error-log capture surface. Three jobs:

  1. POST /api/error-logs — receive frontend exception reports
     (window.onerror, unhandledrejection, manual window.aver.reportError).
     Anonymous reporting is allowed; logged-in users get user_id populated.
  2. GET /admin/error-logs — admin list with filters (level, source,
     dismissed, user_id) + cursor-style limit/offset pagination.
  3. POST /admin/error-logs/{id}/dismiss + .../undismiss — admin triage.

Backend's OWN unhandled exceptions are captured by the global handler in
main.py — that path inserts directly via `supabase_admin` (fire-and-
forget, fail-soft) and does NOT go through this router.

Fail-soft contract — logging must NEVER escalate:
  - POST /api/error-logs: if validation fails, return 422 (no INSERT)
    but never return 500; if Supabase INSERT fails, log to stderr and
    return 503 — the frontend reporter silently swallows non-2xx.
  - Admin GET: standard 4xx/5xx; admin UI surfaces the failure.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import unquote, urlsplit

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from config import settings
from database import supabase_admin
from services.cors_policy import resolve_tier
from services.error_log_grouping import normalize_path
from routers.admin import require_admin
from routers.auth import get_supabase_user

logger = logging.getLogger(__name__)

router = APIRouter(tags=["error-logs"])


# ── Models ─────────────────────────────────────────────────────────────


class ErrorReportRequest(BaseModel):
    """Anonymous ingress (F10): reject unknown top-level fields and keep every
    value bounded, the same envelope discipline as /api/analytics/events."""

    model_config = ConfigDict(extra="forbid")

    level: str = Field(default="error", max_length=16)
    source: str = Field(default="frontend", max_length=16)
    message: str = Field(min_length=1, max_length=2000)
    stack: str | None = Field(default=None, max_length=10000)
    url: str | None = Field(default=None, max_length=1000)
    user_agent: str | None = Field(default=None, max_length=500)
    request_id: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$")
    extra: dict | None = None

    @field_validator('extra')
    @classmethod
    def bounded_extra(cls, value):
        if value is None:
            return None
        # Bound structure before serialization; never log the rejected value.
        nodes = 0
        sensitive = {'authorization', 'cookie', 'password', 'access_token',
                     'refresh_token', 'api_key', 'secret', 'transcript', 'audio'}

        def visit(item, depth=0):
            nonlocal nodes
            nodes += 1
            if depth > 6 or nodes > 256:
                raise ValueError('extra exceeds structural limits')
            if isinstance(item, dict):
                if any(len(str(key)) > 64 for key in item):
                    raise ValueError('extra key is too long')
                return {key: '[redacted]' if str(key).lower() in sensitive else visit(child, depth + 1)
                        for key, child in item.items()}
            if isinstance(item, list):
                return [visit(child, depth + 1) for child in item]
            if isinstance(item, float) and not math.isfinite(item):
                raise ValueError('extra number must be finite')
            return item

        clean = visit(value)
        try:
            encoded_size = len(json.dumps(clean, ensure_ascii=False).encode('utf-8'))
        except UnicodeError as exc:
            raise ValueError('extra contains invalid Unicode') from exc
        if encoded_size > 8192:
            raise ValueError('extra exceeds 8 KB')
        return clean


# ── Helpers ────────────────────────────────────────────────────────────


_ALLOWED_LEVELS = ("error", "warning", "info")

# Fixed vocabularies: a value that merely has the right shape is still client text.
_LISTENING_EVENT_TYPES = frozenset({
    "auth_signout_revoke_failed",
    "core_player_legacy_retired",
    "learner_frame_profile_failed",
    "review_notes_load_failed",
    "review_v2_profile_failed",
    "route_script_load_failed",
    "supabase_runtime_bootstrap_failed",
    "unhandled_promise_rejection",
})
_LISTENING_ERROR_NAMES = frozenset({
    "AbortError", "AggregateError", "ChunkLoadError", "DOMException", "DataCloneError",
    "EvalError", "HydrationError", "InvalidStateError", "NetworkError", "NotAllowedError",
    "NotFoundError", "NotReadableError", "NotSupportedError", "QuotaExceededError",
    "RangeError", "ReferenceError", "SecurityError", "SyntaxError", "TimeoutError",
    "TypeError", "URIError",
})
# Messages written by our own code, matched whole and stored as a constant.
_LISTENING_KNOWN_MESSAGES = {
    "MOCK/LISTENING: no answer save has reached the server": "no_answer_save_reached_server",
}
_LISTENING_FILENAME_GROUP = "next_static_script"
_LISTENING_HEX_SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
_LISTENING_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
_LISTENING_FB_REQ_RE = re.compile(r"^fb-[0-9]{10,16}-[a-z0-9]{1,10}$")
_LISTENING_DIGEST_RE = re.compile(r"^[0-9]{1,20}$")
_LISTENING_FILENAME_RE = re.compile(r"^/_next/static/[A-Za-z0-9/_.-]+\.js$")
_LISTENING_SEG_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_LISTENING_ERROR_NAME_RE = re.compile(
    r"^(?:Uncaught (?:\(in promise\) )?)?([A-Z][A-Za-z]{1,39})(?=:|\s|$)"
)
_LISTENING_IMPLEMENTATIONS = frozenset({"next", "legacy"})
_LISTENING_ENVIRONMENTS = frozenset({"production", "staging", "preview", "development"})
_LISTENING_INT_KEYS = frozenset({"age_ms", "loaded_at", "line", "col"})
_LISTENING_MAX_FILENAME_LEN = 256

# Mirrored from frontend/lib/route-registry.mjs (27 /listening routes).
_LISTENING_ROUTE_PATTERNS: tuple[str, ...] = (
    "/listening/exercise-book",
    "/listening/exercise-book/tests/[testId]",
    "/listening/exercise-book/attempts/[attemptId]/review",
    "/listening",
    "/listening/analytics",
    "/listening/browse",
    "/listening/dictation",
    "/listening/general",
    "/listening/gist",
    "/listening/ielts",
    "/listening/mcq",
    "/listening/mini-test",
    "/listening/practice",
    "/listening/skills",
    "/listening/tests",
    "/listening/tf",
    "/listening/general/[lessonId]",
    "/listening/ielts/[lessonId]",
    "/listening/ielts/80-days",
    "/listening/ielts/80-days/[day]",
    "/listening/lessons/[lessonId]",
    "/listening/dictation/session",
    "/listening/practice-run",
    "/listening/test/session",
    "/listening/review",
    "/listening/programmes/form/[testId]",
    "/listening/programmes/result/[attemptId]",
)


def _compiled_route_sort_key(pattern: str) -> tuple[int, int, str]:
    parts = pattern.strip("/").split("/")
    dynamic_count = sum(1 for seg in parts if seg.startswith("[") and seg.endswith("]"))
    return (dynamic_count, len(parts), pattern)


_LISTENING_COMPILED_ROUTES: tuple[tuple[tuple[str, ...], str], ...] = tuple(
    (tuple(p.strip("/").split("/")), p)
    for p in sorted(_LISTENING_ROUTE_PATTERNS, key=_compiled_route_sort_key)
)


def _is_strict_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _unquote_bounded(value: str, passes: int = 3) -> str:
    cur = value
    for _ in range(passes):
        nxt = unquote(cur)
        if nxt == cur:
            break
        cur = nxt
    return cur


def _is_safe_listening_request_id(value: object) -> bool:
    return isinstance(value, str) and bool(
        _LISTENING_UUID_RE.fullmatch(value) or _LISTENING_FB_REQ_RE.fullmatch(value)
    )


def _clean_next_static_filename(value: str) -> str | None:
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    try:
        raw_path = urlsplit(value).path
    except ValueError:
        return None
    path = _unquote_bounded(raw_path)
    if (
        len(path) > _LISTENING_MAX_FILENAME_LEN
        or ".." in path
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in path)
        or not _LISTENING_FILENAME_RE.fullmatch(path)
    ):
        return None
    return path


def _listening_safe_extra(extra: object) -> dict[str, str | int] | None:
    """Allowlist safe str/int diagnostic tags for Listening client error logs (F11)."""
    if not isinstance(extra, dict):
        return None
    safe: dict[str, str | int] = {}
    for key, value in extra.items():
        if key == "type":
            if isinstance(value, str) and value in _LISTENING_EVENT_TYPES:
                safe[key] = value
        elif key == "implementation":
            if isinstance(value, str) and value in _LISTENING_IMPLEMENTATIONS:
                safe[key] = value
        elif key == "environment":
            if isinstance(value, str) and value in _LISTENING_ENVIRONMENTS:
                safe[key] = value
        elif key in ("release", "doc_release"):
            if isinstance(value, str) and _LISTENING_HEX_SHA_RE.fullmatch(value):
                safe[key] = value
        elif key in _LISTENING_INT_KEYS:
            if _is_strict_int(value) and value >= 0:
                safe[key] = value
        elif key in ("api_request_id", "api_ref"):
            if _is_safe_listening_request_id(value):
                safe[key] = value
        elif key == "digest":
            if isinstance(value, str) and _LISTENING_DIGEST_RE.fullmatch(value):
                safe[key] = value
        elif key == "filename":
            if isinstance(value, str):
                if _clean_next_static_filename(value) is not None:
                    safe[key] = _LISTENING_FILENAME_GROUP
    return safe or None


def _listening_route_pattern(url: str | None) -> str:
    """Map Listening paths to parameterized route-registry templates; fallback private."""
    try:
        raw_path = urlsplit(url or "").path
    except ValueError:
        return "/listening/[private]"
    path = _unquote_bounded(raw_path).rstrip("/") or "/"
    if path != "/listening" and not path.startswith("/listening/"):
        return "/listening/[private]"
    parts = tuple(path.strip("/").split("/"))
    for pattern_parts, pattern in _LISTENING_COMPILED_ROUTES:
        if len(parts) != len(pattern_parts):
            continue
        matched = True
        for seg, pat in zip(parts, pattern_parts):
            if pat.startswith("[") and pat.endswith("]"):
                if not _LISTENING_SEG_RE.fullmatch(seg):
                    matched = False
                    break
            elif seg != pat:
                matched = False
                break
        if matched:
            return pattern
    return "/listening/[private]"


def _listening_safe_message(message: str | None) -> str:
    known = _LISTENING_KNOWN_MESSAGES.get(message or "")
    if known:
        return f"Listening client error: {known}"
    match = _LISTENING_ERROR_NAME_RE.match(message or "")
    if match and match.group(1) in _LISTENING_ERROR_NAMES:
        return f"Listening client error: {match.group(1)}"
    return "Listening client error"


async def _get_user_optional(authorization: str | None) -> dict | None:
    """Resolve current user if a valid token is sent; return None otherwise.

    Anonymous reports are allowed — a broken token must not block the
    POST. `get_supabase_user` raises 401 on missing/invalid auth, so we
    swallow that here.
    """
    if not authorization:
        return None
    try:
        return await get_supabase_user(authorization)
    except HTTPException:
        return None
    except Exception as exc:  # network blip etc.
        logger.warning("[error_logs] optional auth lookup failed: %s", exc)
        return None


# ── POST /api/error-logs (frontend → backend) ────────────────────────


@router.post("/api/error-logs")
async def report_frontend_error(
    body: ErrorReportRequest,
    authorization: str | None = Header(default=None),
):
    """Validate + persist a frontend-reported error.

    Auth: optional. Anonymous reports get user_id=NULL.
    """
    if body.level not in _ALLOWED_LEVELS:
        raise HTTPException(422, f"level must be one of {_ALLOWED_LEVELS}")
    if body.source != "frontend":
        # /api/error-logs is the frontend ingress only — backend errors
        # land via the global exception handler in main.py.
        raise HTTPException(422, "source must be 'frontend' for this endpoint")

    user_id: str | None = None
    user = await _get_user_optional(authorization)
    if user:
        user_id = user.get("id")

    payload = {
        "level":      body.level,
        "source":     "frontend",
        "message":    body.message[:1000],
        "stack":      (body.stack or None) and body.stack[:5000],
        "user_id":    user_id,
        "url":        body.url[:500] if body.url else None,
        "user_agent": body.user_agent[:500] if body.user_agent else None,
        "request_id": body.request_id,
        "extra":      body.extra,
    }

    # Free-text Listening diagnostics can contain answers, names or transcripts.
    # Retain only shape-allowlisted metadata + parameterized route templates (SA-2280-F11).
    if "/listening" in _unquote_bounded(body.url or "").lower():
        payload.update(
            message=_listening_safe_message(body.message),
            stack=None,
            url=_listening_route_pattern(body.url),
            request_id=body.request_id if _is_safe_listening_request_id(body.request_id) else None,
            extra=_listening_safe_extra(body.extra),
            user_agent=None,
        )

    try:
        await asyncio.to_thread(lambda: supabase_admin.table("error_logs").insert(payload).execute())
    except Exception as exc:
        logger.error("[error_logs] frontend INSERT failed: %s", exc)
        raise HTTPException(503, "Logging temporarily unavailable")

    return {"received": True}


# ── Admin endpoints ────────────────────────────────────────────────────


_admin_router = APIRouter(prefix="/admin/error-logs", tags=["admin", "error-logs"])


@_admin_router.get("")
async def list_error_logs(
    authorization: str | None = Header(default=None),
    level: str | None = None,
    source: str | None = None,
    dismissed: bool | None = None,
    user_id: str | None = None,
    limit: int = 50,
    offset: int = 0,
):
    """List error logs with filters. Admin only."""
    await require_admin(authorization)

    if limit < 1 or limit > 200:
        raise HTTPException(422, "limit must be between 1 and 200")
    if offset < 0:
        raise HTTPException(422, "offset must be ≥ 0")
    if level is not None and level not in _ALLOWED_LEVELS:
        raise HTTPException(422, f"level must be one of {_ALLOWED_LEVELS}")
    if source is not None and source not in ("frontend", "backend"):
        raise HTTPException(422, "source must be 'frontend' or 'backend'")

    def _load():
        q = supabase_admin.table("error_logs").select("*")
        if level:
            q = q.eq("level", level)
        if source:
            q = q.eq("source", source)
        if dismissed is True:
            q = q.not_.is_("dismissed_at", "null")
        elif dismissed is False:
            q = q.is_("dismissed_at", "null")
        if user_id:
            q = q.eq("user_id", user_id)

        try:
            r = q.order("occurred_at", desc=True).order("id", desc=True).range(offset, offset + limit - 1).execute()
        except Exception as exc:
            logger.error("[error_logs] list failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi khi tải báo lỗi. Vui lòng thử lại.") from None

        return {
            "items":  r.data or [],
            "limit":  limit,
            "offset": offset,
        }

    return await asyncio.to_thread(_load)


@_admin_router.get("/migration-stats")
async def error_log_migration_stats(
    days: int = 7,
    authorization: str | None = Header(default=None),
):
    """ADR-012 cutover dashboard: error counts by (implementation, release).

    The FE-migration pilots run legacy and Next side by side; the Pilot Entry
    checklist requires a dashboard that can compare error rates per
    `implementation` tag (error-reporter rides them in `extra` — additive,
    no schema change). Rows without tags (reports from before the tagging
    change, or non-browser sources) group under "untagged".

    Pagination is explicit: a bare select is capped at 1000 rows by PostgREST
    (the admin-stats lesson, PR #688) — we page until exhausted with a hard
    safety ceiling and report truncation honestly instead of undercounting.
    """
    await require_admin(authorization)
    days = max(1, min(30, days))

    def _load():
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()

        PAGE = 1000
        MAX_ROWS = 20_000  # safety ceiling ≫ current table size; never silent
        rows: list[dict] = []
        truncated = False
        try:
            offset = 0
            while True:
                r = (
                    supabase_admin.table("error_logs")
                    .select("level, extra, dismissed_at")
                    .gte("occurred_at", cutoff)
                    # Stable total order — offset pagination WITHOUT one lets
                    # Postgres return pages in different physical orders between
                    # reads (concurrent inserts / plan changes), double-counting
                    # or skipping rows (review #746). id tie-breaks equal
                    # timestamps.
                    .order("occurred_at", desc=True)
                    .order("id", desc=True)
                    .range(offset, offset + PAGE - 1)
                    .execute()
                )
                batch = r.data or []
                rows.extend(batch)
                if len(batch) < PAGE:
                    break
                offset += PAGE
                if offset >= MAX_ROWS:
                    truncated = True
                    break
        except Exception as exc:
            logger.error("[error_logs] migration-stats aggregation failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi khi tổng hợp migration-stats. Vui lòng thử lại.") from None

        groups: dict[tuple[str, str], dict] = {}
        for row in rows:
            extra = row.get("extra") or {}
            if not isinstance(extra, dict):
                extra = {}
            key = (
                str(extra.get("implementation") or "untagged"),
                str(extra.get("release") or "untagged")[:12],
            )
            g = groups.setdefault(
                key,
                {"implementation": key[0], "release": key[1],
                 "total": 0, "undismissed": 0, "by_level": {}},
            )
            g["total"] += 1
            if not row.get("dismissed_at"):
                g["undismissed"] += 1
            level = str(row.get("level") or "error")
            g["by_level"][level] = g["by_level"].get(level, 0) + 1

        ordered = sorted(
            groups.values(), key=lambda g: (g["implementation"], -g["total"])
        )
        return {
            "window_days": days,
            "rows": ordered,
            "scanned": len(rows),
            "truncated": truncated,
        }

    return await asyncio.to_thread(_load)


# ── Rollback-trigger metrics (AUDIT F1, 2026-07-14) ────────────────────
# The Pilot Entry checklist §4 FREEZES two rollback triggers:
#   1. error-rate on a cutover route > 2× the legacy baseline for the SAME
#      route, over a 30-minute window;
#   2. LCP p75 on the route > 1.5× baseline, over 24h.
# migration-stats above only counts raw errors by (implementation, release) —
# it has no denominator (page views), no route filter, no windows shorter
# than a day, and no baseline delta, so NEITHER frozen trigger was actually
# computable from the dashboard. This endpoint computes them:
#   - denominator: `page_view` analytics_events (event_data.path +
#     .implementation — both stacks already beacon them);
#   - numerator: error_logs rows on the route (url = pathname; implementation
#     from extra);
#   - Web Vitals: `web_vitals` analytics_events (rum-vitals.js collector),
#     p75 by nearest-rank;
#   - verdicts against the FROZEN thresholds, with explicit sample-
#     sufficiency and baseline-availability statuses instead of a silent
#     number (a rate over 3 views must not look like a rate over 3000).

ROLLBACK_ERROR_RATE_MULT = 2.0     # frozen: > 2× legacy baseline = breach
ROLLBACK_LCP_MULT = 1.5            # frozen: LCP p75 > 1.5× baseline = breach
ROLLBACK_ABS_ERROR_RATE_MAX = 0.05  # no-baseline guard (pilot 1: legacy no
ROLLBACK_ABS_LCP_MAX_MS = 4000.0    # longer serves `/`): absolute ceilings —
#                                     5% of views erroring / LCP p75 at the
#                                     CWV "poor" boundary is a breach even
#                                     without a relative baseline.
ROLLBACK_MIN_VIEWS = 20    # below this the rate is noise, not a verdict
ROLLBACK_MIN_VITALS = 10   # below this p75 is noise, not a verdict
# Review #761: the two triggers have DIFFERENT frozen windows — error-rate
# over 30 minutes, LCP p75 over 24h. Each verdict is always computed at its
# own window; `window_minutes` only scopes the per-implementation table.
ROLLBACK_ERROR_WINDOW_MIN = 30
ROLLBACK_VITALS_WINDOW_MIN = 1440
# DEBT-2026-07-22-F: the table half used to be clamped to 1440 as well, which
# was correct for the frozen verdicts (nothing above needs more than 24h) but
# silently wrong for the OTHER thing this endpoint is used for — the cumulative
# exposure count a cutover gate reads. A caller asking for 30 days got a 24-hour
# number under the same field name. Measured 2026-07-22: 2880 / 6833 / 11531 /
# 43200 all returned the identical "14 views", which reads as near-zero traffic
# across the whole window and nearly produced a false "exposure floor missed"
# conclusion; the real count over the same span was 108. The table half now
# reaches 90 days; the verdict windows above stay pinned exactly as they were.
ROLLBACK_TABLE_MAX_WINDOW_MIN = 129_600   # 90 days
ROLLBACK_TABLE_MIN_WINDOW_MIN = 5
LEGACY_RETIREMENT_EVENT_NAME = "legacy_retirement_page_view"

# Gate F stateful-player drain inventory. These tables are the canonical
# persistence sources for the core players that can keep an implementation-
# specific URL alive across deployments.
GATE_F_STATEFUL_PLAYER_TABLES = (
    ("speaking", "sessions"),
    ("reading_exam", "reading_test_attempts"),
    ("listening_test", "listening_test_attempts"),
    ("listening_dictation", "dictation_attempts"),
)

# Writing claims its renderer before ``/start`` so a failed start can leave a
# still-pending assignment pinned to Legacy. Count the canonical affinity
# directly instead of inferring renderer ownership from ``started_at``.
GATE_F_AFFINITY_PLAYER_TABLES = (
    ("writing_assignment", "writing_assignments"),
)


def _p75(values: list[float]) -> float | None:
    """Nearest-rank 75th percentile — deterministic, no interpolation."""
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, -(-3 * len(ordered) // 4) - 1)  # ceil(0.75*n) - 1
    return round(ordered[idx], 3)


def _rollback_error_verdict(next_views, next_errors, legacy_views, legacy_errors,
                            param_baseline_rate):
    """Verdict for the frozen error-rate trigger. Baseline preference:
    legacy traffic on the same route in the same window (needs enough views)
    → explicit query-param baseline (a pre-cutover measurement) → absolute
    ceiling. Never returns a bare number without its basis."""
    v = {
        "threshold_x": ROLLBACK_ERROR_RATE_MULT,
        "absolute_max": ROLLBACK_ABS_ERROR_RATE_MAX,
        "baseline_rate": None,
        "baseline_source": "none",
        "delta_x": None,
        "basis": None,
        "status": None,
    }
    if next_views < ROLLBACK_MIN_VIEWS:
        v["status"] = "insufficient-sample"
        return v
    next_rate = next_errors / next_views
    # Review #761: verdict math runs on the RAW baseline — rounding first
    # can hide a real regression (legacy 1/30000 rounds to 0.0 → the true 3×
    # delta silently falls through to the absolute guard) or flip a
    # just-over-threshold delta to ok. Rounding is display-only.
    baseline_raw = None
    if legacy_views >= ROLLBACK_MIN_VIEWS:
        baseline_raw = legacy_errors / legacy_views
        v["baseline_rate"] = round(baseline_raw, 6)
        v["baseline_source"] = "legacy-window"
    elif param_baseline_rate is not None:
        baseline_raw = param_baseline_rate
        v["baseline_rate"] = param_baseline_rate
        v["baseline_source"] = "param"
    if baseline_raw:  # a zero baseline gives no meaningful multiplier
        v["basis"] = "relative"
        delta_raw = next_rate / baseline_raw
        v["delta_x"] = round(delta_raw, 2)
        v["status"] = "breach" if delta_raw > ROLLBACK_ERROR_RATE_MULT else "ok"
    else:
        v["basis"] = "absolute"
        if next_rate > ROLLBACK_ABS_ERROR_RATE_MAX:
            v["status"] = "breach"
        else:
            v["status"] = "ok" if v["baseline_source"] != "none" else "no-baseline"
    return v


def _rollback_vitals_verdict(next_p75, next_samples, legacy_p75, legacy_samples,
                             param_baseline_lcp_ms):
    """Verdict for the frozen LCP trigger — same shape/preference as errors."""
    v = {
        "threshold_x": ROLLBACK_LCP_MULT,
        "absolute_max_ms": ROLLBACK_ABS_LCP_MAX_MS,
        "baseline_lcp_ms": None,
        "baseline_source": "none",
        "delta_x": None,
        "basis": None,
        "status": None,
    }
    if next_p75 is None or next_samples < ROLLBACK_MIN_VITALS:
        v["status"] = "insufficient-sample"
        return v
    if legacy_p75 is not None and legacy_samples >= ROLLBACK_MIN_VITALS:
        v["baseline_lcp_ms"] = legacy_p75
        v["baseline_source"] = "legacy-window"
    elif param_baseline_lcp_ms is not None:
        v["baseline_lcp_ms"] = param_baseline_lcp_ms
        v["baseline_source"] = "param"
    if v["baseline_lcp_ms"]:
        v["basis"] = "relative"
        v["delta_x"] = round(next_p75 / v["baseline_lcp_ms"], 2)
        v["status"] = "breach" if v["delta_x"] > ROLLBACK_LCP_MULT else "ok"
    else:
        v["basis"] = "absolute"
        if next_p75 > ROLLBACK_ABS_LCP_MAX_MS:
            v["status"] = "breach"
        else:
            v["status"] = "ok" if v["baseline_source"] != "none" else "no-baseline"
    return v


@_admin_router.get("/rollback-metrics")
async def error_log_rollback_metrics(
    route: str = "/",
    window_minutes: int = 30,
    match: str = "exact",
    baseline_error_rate: float | None = None,
    baseline_lcp_ms: float | None = None,
    authorization: str | None = Header(default=None),
):
    """Compute the FROZEN rollback triggers for one route (see block comment
    above). The verdicts ALWAYS use their frozen windows — error-rate over
    30 minutes, LCP p75 over 24h (review #761: one shared cutoff meant the
    displayed verdicts were not the frozen triggers unless the admin happened
    to pick the matching window). `window_minutes` scopes only the
    per-implementation table. Filters ride in event_data/extra JSON, so
    matching happens in Python over the window's rows — same explicit
    pagination + stable ordering as migration-stats (PostgREST 1000-cap +
    review #746)."""
    await require_admin(authorization)
    # DEBT-2026-07-29-L — `route` matched the recorded path EXACTLY, which made
    # every parameterised route unmeasurable: asking for `/grammar` during the
    # pilot-2 observation window returned 0 views / 0 errors because the paths
    # actually recorded are `/grammar/:category/:slug`. A panel that answers
    # "zero" for a live route is worse than one that refuses — it reads as "no
    # traffic, nothing to see". `match=prefix` counts the route AND everything
    # below it (`/grammar` + `/grammar/...`), which is the unit a cutover gate
    # actually owns. Default stays `exact` so every number measured before this
    # change is still reproducible; the mode is echoed in the response so a
    # logged measurement says which rule produced it.
    match = match if match in ("exact", "prefix") else "exact"
    # Review #879 — `/` is the one route where the prefix rule degenerates:
    # `"/".rstrip("/") + "/"` is `/`, which every pathname on the site starts
    # with, so a PER-ROUTE trigger would quietly become a site-wide one and the
    # verdict would be attributed to the landing page. Coerce to exact rather
    # than 4xx (the panel would just say "không tải được") and SAY SO in the
    # response — a coercion the caller cannot see is the same silent-wrong-
    # number failure as DEBT-F.
    match_coerced_from = None
    if match == "prefix" and route.rstrip("/") == "":
        match, match_coerced_from = "exact", "prefix"
    route_prefix = (route.rstrip("/") + "/") if match == "prefix" else None

    def _route_matches(path) -> bool:
        if not isinstance(path, str):
            return False
        if path == route:
            return True
        return route_prefix is not None and path.startswith(route_prefix)

    # DEBT-2026-07-22-F — clamp the table half to a documented ceiling and TELL
    # the caller when it bit. Silently returning a 24h number for a 30-day
    # request is what made the volume half of the §12.3 exposure floor
    # unmeasurable for five days of the Pilot-1 soak.
    requested_window_minutes = window_minutes
    window_minutes = max(
        ROLLBACK_TABLE_MIN_WINDOW_MIN,
        min(ROLLBACK_TABLE_MAX_WINDOW_MIN, window_minutes),
    )
    window_clamped = window_minutes != requested_window_minutes
    now = datetime.now(timezone.utc)
    # One fetch covers the widest window needed; narrower windows filter by
    # row timestamp in Python.
    fetch_minutes = max(window_minutes, ROLLBACK_VITALS_WINDOW_MIN)
    cutoff = (now - timedelta(minutes=fetch_minutes)).isoformat()

    def _load():
        PAGE = 1000
        MAX_ROWS = 50_000
        truncated = False

        def _fetch_all(table, select, ts_col):
            nonlocal truncated
            out: list[dict] = []
            offset = 0
            while True:
                r = (
                    supabase_admin.table(table)
                    .select(select)
                    .gte(ts_col, cutoff)
                    .order(ts_col, desc=True)
                    .order("id", desc=True)
                    .range(offset, offset + PAGE - 1)
                    .execute()
                )
                batch = r.data or []
                out.extend(batch)
                if len(batch) < PAGE:
                    return out
                offset += PAGE
                if offset >= MAX_ROWS:
                    truncated = True
                    return out

        try:
            analytics_rows = _fetch_all(
                "analytics_events", "event_name, event_data, created_at", "created_at"
            )
            error_rows = _fetch_all("error_logs", "url, extra, occurred_at", "occurred_at")
        except Exception as exc:
            logger.error("[error_logs] rollback-metrics aggregation failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Lỗi khi tổng hợp rollback-metrics. Vui lòng thử lại.") from None

        def _impl_bucket(tag) -> str:
            return tag if tag in ("next", "legacy") else "untagged"

        def _within(row_ts, window_cutoff: datetime) -> bool:
            """Row-level window filter. Missing/unparseable timestamps count as
            IN-window — inclusive is the safe direction for the error numerator,
            and rows the DB already filtered by the fetch cutoff can't be older
            than the widest window anyway."""
            if not row_ts:
                return True
            try:
                ts = datetime.fromisoformat(str(row_ts).replace("Z", "+00:00"))
            except ValueError:
                return True
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=timezone.utc)
            return ts >= window_cutoff

        def _bucketize(minutes: int) -> dict:
            window_cutoff = now - timedelta(minutes=minutes)
            buckets = {
                impl: {"page_views": 0, "errors": 0,
                       "vitals_raw": {"lcp": [], "cls": [], "inp": []}}
                for impl in ("next", "legacy", "untagged")
            }
            for row in analytics_rows:
                ed = row.get("event_data") or {}
                if not isinstance(ed, dict) or not _route_matches(ed.get("path")):
                    continue
                if not _within(row.get("created_at"), window_cutoff):
                    continue
                b = buckets[_impl_bucket(ed.get("implementation"))]
                name = row.get("event_name")
                if name == "page_view":
                    b["page_views"] += 1
                elif name == "web_vitals":
                    for metric in ("lcp", "cls", "inp"):
                        val = ed.get(metric)
                        if isinstance(val, (int, float)):
                            b["vitals_raw"][metric].append(float(val))
            for row in error_rows:
                if not _route_matches(row.get("url")):
                    continue
                if not _within(row.get("occurred_at"), window_cutoff):
                    continue
                extra = row.get("extra") or {}
                if not isinstance(extra, dict):
                    extra = {}
                buckets[_impl_bucket(extra.get("implementation"))]["errors"] += 1
            return buckets

        # Three windows: the table shows what the admin asked for; each verdict
        # is pinned to ITS frozen trigger window (review #761).
        table_buckets = _bucketize(window_minutes)
        error_buckets = (
            table_buckets if window_minutes == ROLLBACK_ERROR_WINDOW_MIN
            else _bucketize(ROLLBACK_ERROR_WINDOW_MIN)
        )
        vitals_buckets = (
            table_buckets if window_minutes == ROLLBACK_VITALS_WINDOW_MIN
            else _bucketize(ROLLBACK_VITALS_WINDOW_MIN)
        )

        implementations = {}
        for impl, b in table_buckets.items():
            views = b["page_views"]
            errors = b["errors"]
            lcp_vals = b["vitals_raw"]["lcp"]
            implementations[impl] = {
                "page_views": views,
                "errors": errors,
                "error_rate": round(errors / views, 4) if views else None,
                "vitals": {
                    "lcp_p75": _p75(lcp_vals),
                    "cls_p75": _p75(b["vitals_raw"]["cls"]),
                    "inp_p75": _p75(b["vitals_raw"]["inp"]),
                    "samples": len(lcp_vals),
                },
            }

        nxt, leg = error_buckets["next"], error_buckets["legacy"]
        error_verdict = _rollback_error_verdict(
            nxt["page_views"], nxt["errors"],
            leg["page_views"], leg["errors"],
            baseline_error_rate,
        )
        error_verdict["window_minutes"] = ROLLBACK_ERROR_WINDOW_MIN
        vn, vl = vitals_buckets["next"], vitals_buckets["legacy"]
        vitals_verdict = _rollback_vitals_verdict(
            _p75(vn["vitals_raw"]["lcp"]), len(vn["vitals_raw"]["lcp"]),
            _p75(vl["vitals_raw"]["lcp"]), len(vl["vitals_raw"]["lcp"]),
            baseline_lcp_ms,
        )
        vitals_verdict["window_minutes"] = ROLLBACK_VITALS_WINDOW_MIN

        # ── Exposure (the §12.3 volume half) ────────────────────────────────
        # Review #823 raised two defects in the first cut of this number, both of
        # which made it a plausible-looking value with the wrong meaning — exactly
        # the class DEBT-F exists to kill:
        #
        #   1. It summed next + legacy + untagged. A window that spans a cutover
        #      therefore let traffic the OLD implementation served satisfy the
        #      exposure floor of the code being evaluated.
        #   2. It was summed over `analytics_rows`, which `_fetch_all` caps at
        #      MAX_ROWS across EVERY route and event type (no route/event filter on
        #      that fetch). Raising the table window to 90 days made that cap far
        #      easier to reach — 20,179 rows already sit in the last 90 days against
        #      a 50,000 ceiling — and past it, older qualifying page views are
        #      dropped while the total still presents itself as cumulative.
        #
        # So the count is taken with scoped EXACT-count queries instead: filtered at
        # the database on event_name + route + window (+ implementation), which is
        # immune to the scan ceiling and is per-cohort by construction. Verified
        # against production that PostgREST filters the JSON path — the `_Query`
        # test stub answers any chain, so it cannot prove this syntax works.
        exposure_cutoff = (now - timedelta(minutes=window_minutes)).isoformat()

        def _exposure_count_one(
            impl: str | None,
            *,
            prefix: bool,
            event_name: str = "page_view",
        ) -> int | None:
            q = (
                supabase_admin.table("analytics_events")
                .select("id", count="exact")
                .eq("event_name", event_name)
                .gte("created_at", exposure_cutoff)
            )
            # DEBT-2026-07-29-L — two scoped exact counts (route itself, then the
            # subtree) instead of one `or_` over a JSON path: `or_` filter strings
            # are parsed by PostgREST and the `->>` operator inside them is exactly
            # the kind of syntax the `_Query` test stub answers happily while
            # production rejects it. Two `.eq`/`.like` calls use the same operators
            # this endpoint already proved against production.
            q = (q.like("event_data->>path", route_prefix + "%") if prefix
                 else q.eq("event_data->>path", route))
            if impl is not None:
                q = q.eq("event_data->>implementation", impl)
            return q.limit(1).execute().count

        def _exposure_count(
            impl: str | None,
            *,
            event_name: str = "page_view",
        ) -> int | None:
            if route_prefix is None:
                return _exposure_count_one(impl, prefix=False, event_name=event_name)
            # Review #879 — `%` and `_` are LIKE wildcards. They are also legal path
            # characters, and `_route_matches()` (which produces the TABLE numbers)
            # treats them literally. PostgREST exposes no ESCAPE clause, so a route
            # carrying either would make the exposure count include siblings the
            # table excludes — two numbers on one screen disagreeing, which is the
            # failure mode this whole block exists to prevent. Refuse the exact
            # count instead: returning None drops to the scanned fallback, which is
            # labelled a LOWER BOUND in the response and the panel.
            if any(ch in route_prefix for ch in ("%", "_")):
                return None
            # Review #879 — `LIKE 'x/%'` also matches `x/` itself (`%` matches zero
            # characters), so for a route that ALREADY ends in `/` the subtree query
            # covers the route too. Adding an exact count on top double-counted it
            # against a table that counts it once.
            if route == route_prefix:
                return _exposure_count_one(impl, prefix=True, event_name=event_name)
            own = _exposure_count_one(impl, prefix=False, event_name=event_name)
            if own is None:
                return None
            below = _exposure_count_one(impl, prefix=True, event_name=event_name)
            return None if below is None else own + below

        try:
            exp_total = _exposure_count(None)
            exp_next = _exposure_count("next")
            exp_legacy = _exposure_count("legacy")
            exposure_exact = None not in (exp_total, exp_next, exp_legacy)
        except Exception as exc:
            logger.warning("rollback-metrics: exact exposure count failed: %s", exc)
            exposure_exact = False
            exp_total = exp_next = exp_legacy = None

        if not exposure_exact:
            # Fall back to the scanned table, but say plainly that the number is a
            # LOWER BOUND. A capped scan reported as a cumulative total is the
            # second defect above; degrading to "at least N" keeps it honest.
            exp_next = table_buckets["next"]["page_views"]
            exp_legacy = table_buckets["legacy"]["page_views"]
            exp_total = sum(b["page_views"] for b in table_buckets.values())

        exposure = {
            # `evaluated` is the number a cutover gate reads: the cohort under test.
            "evaluated_implementation": "next",
            "evaluated_views": exp_next,
            "by_implementation": {
                "next": exp_next,
                "legacy": exp_legacy,
                "untagged": (max(0, exp_total - exp_next - exp_legacy)
                             if exposure_exact else table_buckets["untagged"]["page_views"]),
            },
            "all_views": exp_total,
            # False → treat every number above as "at least this many".
            "exact": bool(exposure_exact),
            "window_minutes": window_minutes,
        }

        # Gate F retirement uses its own event namespace. It must never increase
        # product foot-traffic, error-rate denominators or their legacy baseline.
        # Keep the count exact and fail closed: unlike the operational rollback
        # table, a lower bound cannot prove zero legitimate fallback traffic.
        try:
            retirement_legacy_views = _exposure_count(
                "legacy",
                event_name=LEGACY_RETIREMENT_EVENT_NAME,
            )
            retirement_exact = retirement_legacy_views is not None
        except Exception as exc:
            logger.warning("rollback-metrics: exact retirement count failed: %s", exc)
            retirement_legacy_views = None
            retirement_exact = False
        retirement_exposure = {
            "event_name": LEGACY_RETIREMENT_EVENT_NAME,
            "legacy_views": retirement_legacy_views,
            "exact": retirement_exact,
            "window_minutes": window_minutes,
        }

        return {
            "route": route,
            # DEBT-2026-07-29-L — say which matching rule produced these numbers, so
            # a logged measurement is reproducible after the default ever changes.
            # `match_coerced_from` is set when the requested mode could not be
            # honoured (review #879: prefix on `/` would match the whole site).
            "match": match,
            "match_coerced_from": match_coerced_from,
            "window_minutes": window_minutes,
            # DEBT-2026-07-22-F — `window_minutes` alone is ambiguous: it is the
            # EFFECTIVE window, so a caller cannot tell a granted request from a
            # clamped one without remembering what it sent. These two make it
            # unmistakable at the point the number is read.
            "window_minutes_requested": requested_window_minutes,
            "window_clamped": window_clamped,
            "windows": {
                "table": window_minutes,
                "table_max": ROLLBACK_TABLE_MAX_WINDOW_MIN,
                "error_trigger": ROLLBACK_ERROR_WINDOW_MIN,
                "vitals_trigger": ROLLBACK_VITALS_WINDOW_MIN,
            },
            # DEBT-2026-07-22-F — the "≥N interactions" half of the §12.3 gate. No
            # field used to carry it, so the soak day-log tracked the elapsed-days
            # half and never this one. See _exposure() for why it is NOT a sum over
            # the scanned table.
            "exposure": exposure,
            "legacy_retirement_exposure": retirement_exposure,
            "implementations": implementations,
            "error_verdict": error_verdict,
            "vitals_verdict": vitals_verdict,
            "min_sample": {"views": ROLLBACK_MIN_VIEWS, "vitals": ROLLBACK_MIN_VITALS},
            "scanned": {"analytics": len(analytics_rows), "errors": len(error_rows)},
            "truncated": truncated,
        }

    return await asyncio.to_thread(_load)


def _gate_f_cutover_at(value: str) -> datetime:
    """Parse a reproducible, timezone-aware Gate F admission cutoff."""
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        raise HTTPException(422, "cutover_at phải là ISO-8601 có múi giờ") from None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise HTTPException(422, "cutover_at phải là ISO-8601 có múi giờ")
    normalized = parsed.astimezone(timezone.utc)
    if normalized > datetime.now(timezone.utc):
        raise HTTPException(422, "cutover_at không được nằm trong tương lai")
    return normalized


def _gate_f_exact_active_count(
    table: str,
    *,
    affinity: str | None | object = ...,
    resume_after: str | None = None,
    missing_resume_expiry: bool = False,
) -> int:
    """Return one exact active-player count; never use a scanned lower bound."""
    query = (
        supabase_admin.table(table)
        .select("id", count="exact")
        .eq("status", "in_progress")
    )
    if affinity is not ...:
        query = (
            query.is_("renderer_affinity", "null")
            if affinity is None else query.eq("renderer_affinity", affinity)
        )
    if resume_after is not None:
        query = query.gt("resume_expires_at", resume_after)
    if missing_resume_expiry:
        query = query.is_("resume_expires_at", "null")
    result = query.limit(1).execute()
    if result.count is None:
        raise RuntimeError(f"{table}: exact count unavailable")
    return int(result.count)


def _gate_f_exact_affinity_count(
    table: str,
    *,
    status: str,
    affinity: str | None,
    lease_after: str | None = None,
    missing_lease_expiry: bool = False,
) -> int:
    """Return an exact affinity-pinned count for one active workflow state."""
    query = (
        supabase_admin.table(table)
        .select("id", count="exact")
        .eq("status", status)
    )
    if affinity is None:
        query = query.is_("renderer_affinity", "null")
    else:
        query = query.eq("renderer_affinity", affinity)
    if lease_after is not None:
        query = query.gt("renderer_affinity_expires_at", lease_after)
    if missing_lease_expiry:
        query = query.is_("renderer_affinity_expires_at", "null")
    result = query.limit(1).execute()
    if result.count is None:
        raise RuntimeError(f"{table}: exact affinity count unavailable")
    return int(result.count)


@_admin_router.get("/legacy-active-session-drain")
async def gate_f_legacy_active_session_drain(
    cutover_at: str,
    authorization: str | None = Header(default=None),
):
    """Gate F exact inventory of still-resumable Legacy player state.

    Renderer affinity is canonical after migrations 215–221. Migration 224
    adds a hard resume/lease deadline, so an ancient audit row is not mistaken
    for a live browser dependency. A Legacy or unclaimed row blocks only while
    its canonical deadline is still in the future. Missing deadlines fail
    closed. The cutoff remains the versioned release timestamp, but post-cutover
    Legacy admissions also block — silently allowing one would hide a routing
    regression.

    The result deliberately does not claim that Gate F passed. Zero stateful
    rows is only one retirement prerequisite; the 14-day/full-cycle telemetry,
    rollback health and deletion audit remain separate evidence.
    """
    await require_admin(authorization)
    cutoff = _gate_f_cutover_at(cutover_at)
    cutoff_iso = cutoff.isoformat()
    observed_at = datetime.now(timezone.utc).isoformat()

    def _load():
        surfaces: dict[str, dict] = {}
        try:
            for surface, table in GATE_F_STATEFUL_PLAYER_TABLES:
                active_total = _gate_f_exact_active_count(table)
                legacy_live = _gate_f_exact_active_count(
                    table, affinity="legacy", resume_after=observed_at,
                )
                unclaimed_live = _gate_f_exact_active_count(
                    table, affinity=None, resume_after=observed_at,
                )
                next_live = _gate_f_exact_active_count(
                    table, affinity="next", resume_after=observed_at,
                )
                missing_expiry = _gate_f_exact_active_count(
                    table, missing_resume_expiry=True,
                )
                blockers = legacy_live + unclaimed_live + missing_expiry
                expired_audit_rows = active_total - (
                    legacy_live + unclaimed_live + next_live + missing_expiry
                )
                if expired_audit_rows < 0:
                    raise RuntimeError(f"{table}: inconsistent exact counts")
                surfaces[surface] = {
                    "table": table,
                    "active_status": "in_progress",
                    "active_total": active_total,
                    "legacy_unexpired": legacy_live,
                    "unclaimed_unexpired": unclaimed_live,
                    "next_unexpired": next_live,
                    "missing_resume_expires_at": missing_expiry,
                    "expired_audit_rows": expired_audit_rows,
                    "legacy_blocking": blockers,
                    "exact": True,
                }
            for surface, table in GATE_F_AFFINITY_PLAYER_TABLES:
                legacy_pending = _gate_f_exact_affinity_count(
                    table,
                    status="pending",
                    affinity="legacy",
                    lease_after=observed_at,
                )
                legacy_in_progress = _gate_f_exact_affinity_count(
                    table,
                    status="in_progress",
                    affinity="legacy",
                    lease_after=observed_at,
                )
                unclaimed_in_progress = _gate_f_exact_affinity_count(
                    table,
                    status="in_progress",
                    affinity=None,
                    lease_after=observed_at,
                )
                missing_lease = sum(
                    _gate_f_exact_affinity_count(
                        table,
                        status=status,
                        affinity=affinity,
                        missing_lease_expiry=True,
                    )
                    for status, affinity in (
                        ("pending", "legacy"),
                        ("in_progress", "legacy"),
                        ("in_progress", None),
                        ("pending", "next"),
                        ("in_progress", "next"),
                    )
                )
                blockers = (
                    legacy_pending + legacy_in_progress
                    + unclaimed_in_progress + missing_lease
                )
                surfaces[surface] = {
                    "table": table,
                    "blocking_renderer_affinities": ["legacy", None],
                    "active_statuses": ["pending", "in_progress"],
                    "legacy_pending": legacy_pending,
                    "legacy_in_progress": legacy_in_progress,
                    "unclaimed_in_progress": unclaimed_in_progress,
                    "missing_renderer_lease": missing_lease,
                    "legacy_blocking": blockers,
                    "exact": True,
                }
        except Exception as exc:
            logger.warning("Gate F active-session drain query failed: %s", exc)
            raise HTTPException(
                500,
                "Không thể xác minh exact active-session drain cho Gate F",
            ) from exc

        legacy_blocking_total = sum(row["legacy_blocking"] for row in surfaces.values())
        return {
            "schema_version": 4,
            "cutover_at": cutoff_iso,
            "observed_at": observed_at,
            "exact": True,
            "stateful_legacy_drain_zero": legacy_blocking_total == 0,
            "legacy_blocking_total": legacy_blocking_total,
            "surfaces": surfaces,
            "retirement_decision": "pending-additional-gate-f-evidence",
        }

    return await asyncio.to_thread(_load)


_BACKEND_5XX_PAGE_SIZE = 1000
_BACKEND_5XX_MAX_PAGES = 5
_BACKEND_5XX_MAX_ROWS = _BACKEND_5XX_PAGE_SIZE * _BACKEND_5XX_MAX_PAGES
_UNMATCHED_ROUTE = "<unmatched-route>"
_NON_LEARNER_PREFIXES = (
    "/admin",
    "/instructor",
    "/api/admin",
    "/internal",
    "/health",
)


def is_learner_route(url: str | None) -> bool:
    """Return True when a backend route template is classified as learner-facing.

    Uses exclusion-based classification: every non-empty URL template EXCEPT
    ``<unmatched-route>`` and routes under ``/admin``, ``/instructor``,
    ``/api/admin``, ``/internal``, or ``/health`` is treated as a learner route.
    Note: this intentionally classifies ``/api/error-logs`` and public routes as
    learner routes, biasing toward over-reporting rather than missing a learner
    outage.
    """
    if not isinstance(url, str):
        return False
    cleaned = url.strip().split("?", 1)[0]
    if not cleaned or cleaned == _UNMATCHED_ROUTE:
        return False
    for prefix in _NON_LEARNER_PREFIXES:
        if cleaned == prefix or cleaned.startswith(f"{prefix}/"):
            return False
    return True


def _parse_iso_utc(raw: object) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = f"{text[:-1]}+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _compute_backend_5xx_24h(now: datetime) -> dict:
    iso_24h = (now - timedelta(hours=24)).isoformat()
    cutoff_1h = now - timedelta(hours=1)
    sampled_rows: list[dict] = []
    total_matching: int | None = None
    truncated = False

    try:
        for page_idx in range(_BACKEND_5XX_MAX_PAGES):
            start = page_idx * _BACKEND_5XX_PAGE_SIZE
            end = start + _BACKEND_5XX_PAGE_SIZE - 1
            select_kw = {"count": "exact"} if page_idx == 0 else {}
            res = (
                supabase_admin.table("error_logs")
                .select("url, extra, occurred_at, level", **select_kw)
                .eq("source", "backend")
                .eq("level", "error")
                .gte("occurred_at", iso_24h)
                .order("occurred_at", desc=True)
                .order("id", desc=True)
                .range(start, end)
                .execute()
            )
            if page_idx == 0 and res.count is not None:
                total_matching = int(res.count)
            page_data = res.data or []
            sampled_rows.extend(page_data)
            if len(page_data) < _BACKEND_5XX_PAGE_SIZE:
                break

        if total_matching is not None:
            truncated = total_matching > _BACKEND_5XX_MAX_ROWS
        elif len(sampled_rows) >= _BACKEND_5XX_MAX_ROWS:
            probe = (
                supabase_admin.table("error_logs")
                .select("url")
                .eq("source", "backend")
                .eq("level", "error")
                .gte("occurred_at", iso_24h)
                .order("occurred_at", desc=True)
                .order("id", desc=True)
                .range(_BACKEND_5XX_MAX_ROWS, _BACKEND_5XX_MAX_ROWS)
                .execute()
            )
            truncated = bool(probe.data)
    except Exception as exc:
        logger.warning("Failed to aggregate backend_5xx_24h stats: %s", exc)
        return {
            "routes_affected": None,
            "severity": "none",
            "top_routes": [],
            "truncated": False,
            "lookup_failed": True,
        }

    groups: dict[tuple[str, str], dict] = {}
    route_minutes: dict[str, set[tuple[int, int, int, int, int]]] = {}
    route_minutes_1h: dict[str, set[tuple[int, int, int, int, int]]] = {}

    for row in sampled_rows:
        if not isinstance(row, dict) or row.get("level") != "error":
            continue
        raw_url = row.get("url")
        normalized = normalize_path(raw_url) if isinstance(raw_url, str) and raw_url.strip() else ""
        url = normalized or _UNMATCHED_ROUTE
        extra = row.get("extra") if isinstance(row.get("extra"), dict) else {}
        raw_code = extra.get("error_code")
        error_code = (
            raw_code.strip()
            if isinstance(raw_code, str) and raw_code.strip()
            else "unhandled"
        )
        raw_status = extra.get("status_code")
        status_code = (
            int(raw_status)
            if isinstance(raw_status, int) and not isinstance(raw_status, bool)
            else (500 if error_code == "unhandled" else None)
        )
        if status_code is not None and status_code < 500:
            continue

        occurred_raw = row.get("occurred_at")
        occurred_str = occurred_raw if isinstance(occurred_raw, str) and occurred_raw else None
        dt_utc = _parse_iso_utc(occurred_str)
        minute_key = (
            (dt_utc.year, dt_utc.month, dt_utc.day, dt_utc.hour, dt_utc.minute)
            if dt_utc is not None
            else None
        )

        key = (url, error_code)
        group = groups.get(key)
        if group is None:
            group = {
                "url": url,
                "error_code": error_code,
                "status_code": status_code,
                "is_learner": is_learner_route(url),
                "rows": 0,
                "minute_buckets": set(),
                "first_at": occurred_str,
                "last_at": occurred_str,
                "_first_dt": dt_utc,
                "_last_dt": dt_utc,
            }
            groups[key] = group
        group["rows"] += 1
        if group["status_code"] is None and status_code is not None:
            group["status_code"] = status_code
        if minute_key is not None:
            group["minute_buckets"].add(minute_key)
            route_minutes.setdefault(url, set()).add(minute_key)
            if dt_utc is not None and dt_utc >= cutoff_1h:
                route_minutes_1h.setdefault(url, set()).add(minute_key)
        else:
            route_minutes.setdefault(url, set())

        if dt_utc is not None:
            if group["_first_dt"] is None or dt_utc < group["_first_dt"]:
                group["_first_dt"] = dt_utc
                group["first_at"] = occurred_str
            if group["_last_dt"] is None or dt_utc > group["_last_dt"]:
                group["_last_dt"] = dt_utc
                group["last_at"] = occurred_str
                if status_code is not None:
                    group["status_code"] = status_code

    routes_affected = len(route_minutes)
    learner_danger_single = any(
        is_learner_route(url) and len(mins) >= 10
        for url, mins in route_minutes.items()
    )
    learner_routes_last_1h = sum(
        1
        for url, mins in route_minutes_1h.items()
        if mins and is_learner_route(url)
    )
    any_warning_route = any(
        len(mins) >= 3
        for mins in route_minutes.values()
    )

    if learner_danger_single or learner_routes_last_1h >= 3:
        severity = "danger"
    elif any_warning_route:
        severity = "warning"
    else:
        severity = "none"

    ranked_groups = sorted(
        groups.values(),
        key=lambda g: (
            -len(g["minute_buckets"]),
            -int(g["is_learner"]),
            -g["rows"],
            g["url"],
            g["error_code"],
        ),
    )
    top_routes = [
        {
            "url": g["url"],
            "error_code": g["error_code"],
            "status_code": g["status_code"],
            "is_learner": g["is_learner"],
            "rows": g["rows"],
            "minutes": len(g["minute_buckets"]),
            "first_at": g["first_at"],
            "last_at": g["last_at"],
        }
        for g in ranked_groups[:5]
    ]

    return {
        "routes_affected": routes_affected,
        "severity": severity,
        "top_routes": top_routes,
        "truncated": truncated,
        "lookup_failed": False,
    }


@_admin_router.get("/stats")
async def error_log_stats(authorization: str | None = Header(default=None)):
    """Counts for the Tổng quan dashboard cards.

    Returns 4 numbers: total, undismissed, last 24h, last 7d.
    Single roundtrip per metric (cheap; error_logs is small).
    """
    await require_admin(authorization)

    now = datetime.now(timezone.utc)
    iso_24h = (now - timedelta(hours=24)).isoformat()
    iso_7d  = (now - timedelta(days=7)).isoformat()

        # Use PostgREST's exact count (Content-Range), NOT len(res.data): a bare
        # select is capped at 1000 rows by default, so len() silently maxed the
        # cards at 1000 once error_logs grew past that (prod showed "1000" for a
        # 1549-row table). head=True returns only the count, no row payload.
    def _load():
        def _count(q) -> int:
            try:
                res = q.execute()
                return res.count or 0
            except Exception:
                return 0

        total = _count(supabase_admin.table("error_logs").select("id", count="exact", head=True))
        undismissed = _count(
            supabase_admin.table("error_logs").select("id", count="exact", head=True).is_("dismissed_at", "null")
        )
        last_24h = _count(
            supabase_admin.table("error_logs").select("id", count="exact", head=True).gte("occurred_at", iso_24h)
        )
        last_7d = _count(
            supabase_admin.table("error_logs").select("id", count="exact", head=True).gte("occurred_at", iso_7d)
        )
        backend_5xx_24h = _compute_backend_5xx_24h(now)

        return {
            "total":           total,
            "undismissed":     undismissed,
            "last_24h":        last_24h,
            "last_7d":         last_7d,
            "backend_5xx_24h": backend_5xx_24h,
        }

    return await asyncio.to_thread(_load)


@_admin_router.post("/{log_id}/dismiss")
async def dismiss_error_log(
    log_id: str,
    authorization: str | None = Header(default=None),
):
    """Mark an error log dismissed. Idempotent (re-dismiss is a no-op)."""
    admin_user = await require_admin(authorization)
    update = {
        "dismissed_at": datetime.now(timezone.utc).isoformat(),
        "dismissed_by": admin_user["id"],
    }
    try:
        r = await asyncio.to_thread(
            lambda: supabase_admin.table("error_logs").update(update).eq("id", log_id).execute()
        )
    except Exception as exc:
        logger.error("[error_logs] dismiss failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi xử lý báo lỗi. Vui lòng thử lại.") from None
    if not r.data:
        raise HTTPException(404, "Không tìm thấy báo lỗi")
    return {"dismissed": True}


@_admin_router.post("/{log_id}/undismiss")
async def undismiss_error_log(
    log_id: str,
    authorization: str | None = Header(default=None),
):
    """Reset the dismissed state. Useful when an error returns."""
    await require_admin(authorization)
    try:
        r = await asyncio.to_thread(
            lambda: (
                supabase_admin.table("error_logs")
                .update({"dismissed_at": None, "dismissed_by": None})
                .eq("id", log_id)
                .execute()
            )
        )
    except Exception as exc:
        logger.error("[error_logs] undismiss failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi reset báo lỗi. Vui lòng thử lại.") from None
    if not r.data:
        raise HTTPException(404, "Không tìm thấy báo lỗi")
    return {"undismissed": True}


@_admin_router.post("/test")
async def generate_test_error(
    authorization: str | None = Header(default=None),
    error_type: str = "exception",
):
    """Dogfood helper — generate a test error for verifying the pipeline.

    error_type:
      - 'exception': raises ValueError so the global handler captures it
        (verifies the backend handler + middleware end-to-end).
      - 'warning' / 'info': direct INSERT, bypasses the exception path
        (verifies only the table + admin list, not the handler).
    """
    await require_admin(authorization)

    # ADMINIA-0074 FR-073: the button lives on /admin/qa-tools outside
    # Production only, and the server refuses it too, so a test row can never
    # land in the Production inbox from a stale tab or a direct call. Railway
    # production sets no ENVIRONMENT, so the tier also reads
    # RAILWAY_ENVIRONMENT_NAME (same rule as CORS and Sentry). Fail closed:
    # only staging and development may create one; production and an unknown
    # tier are refused.
    tier = resolve_tier(settings.ENVIRONMENT, os.environ.get("RAILWAY_ENVIRONMENT_NAME"))
    if tier not in ("staging", "development"):
        raise HTTPException(403, "Không tạo lỗi thử trên Production hoặc môi trường chưa xác định.")

    if error_type == "exception":
        raise ValueError("Test exception from /admin/error-logs/test endpoint")

    if error_type not in ("warning", "info"):
        raise HTTPException(422, "error_type phải là exception | warning | info")

    payload = {
        "level":   error_type,
        "source":  "backend",
        "message": f"Test {error_type} from /admin/error-logs/test",
        "url":     "/admin/error-logs/test",
    }
    try:
        await asyncio.to_thread(
            lambda: supabase_admin.table("error_logs").insert(payload).execute()
        )
    except Exception as exc:
        logger.error("[error_logs] test log generation failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Không tạo được log test. Vui lòng thử lại.") from None
    return {"generated": error_type}


router.include_router(_admin_router)
