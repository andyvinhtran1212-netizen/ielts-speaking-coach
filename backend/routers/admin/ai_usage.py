"""routers.admin.ai_usage — AI usage ledger (BACKENDSPLIT-0076 T009).

Split from the former single-file routers/admin.py. Totals come from the
database rollup; only the per-account list reads single ledger rows. The
package re-exports every name; tests patch ``routers.admin``, never this module
(see __init__.py).
"""

import asyncio
from datetime import datetime, timedelta, timezone
from fastapi import Header, HTTPException
from database import supabase_admin
from services import admin_ai_dashboard
from services.ai_pricing import effective_logged_cost

from routers.admin import (  # noqa: E402 — defined above this block in the package
    logger,
    router,
    require_admin,
)
from .access_codes import (  # noqa: E402
    _usage_paged,
    _usage_id_chunks,
    _usage_at_or_after,
    _writing_job_id,
    _writing_feedback_reconcilable,
    _writing_feedback_service,
    _writing_feedback_supplemental_cost,
)


# ── GET /admin/ai-usage ────────────────────────────────────────────────────────

_ALL_TIME_START = datetime(2000, 1, 1, tzinfo=timezone.utc)
# Every rollup page repeats the whole aggregation. Priced calls collapse into a
# few groups; only calls logged before price versions existed come back one by one.
_ROLLUP_MAX_ROWS = 5_000
_PER_USER_MAX_ROWS = 20_000
_LEDGER_PAGE = 1_000

_LEDGER_COLUMNS = (
    "id, user_id, service, model, input_tokens, output_tokens, thinking_tokens, "
    "cache_read_tokens, cache_write_tokens, audio_seconds, text_chars, "
    "cost_usd_est, cost_source, status, pricing_version, created_at"
)


def _newest_ledger_rows(start: str, end: str) -> tuple[list[dict], bool]:
    """Newest ledger rows of ``[start, end)`` and whether older ones were left out.

    ``_usage_paged`` walks random UUIDs, so a capped read there would return an
    arbitrary sample. This one walks (created_at, id) downwards.
    """
    rows: list[dict] = []
    wanted = _PER_USER_MAX_ROWS + 1
    while True:
        size = min(_LEDGER_PAGE, wanted - len(rows))
        query = (
            supabase_admin.table("ai_usage_logs")
            .select(_LEDGER_COLUMNS)
            .gte("created_at", start)
            .lt("created_at", end)
        )
        if rows:
            at, row_id = rows[-1]["created_at"], rows[-1]["id"]
            query = query.or_(f"created_at.lt.{at},and(created_at.eq.{at},id.lt.{row_id})")
        page = (
            query.order("created_at", desc=True).order("id", desc=True).limit(size)
            .execute().data or []
        )
        rows.extend(page)
        if len(page) < size or len(rows) >= wanted:
            return rows[:_PER_USER_MAX_ROWS], len(rows) > _PER_USER_MAX_ROWS


def _supplemental_writing_rows(
    start: str, end: str, *, with_users: bool,
) -> tuple[list[dict], int]:
    """Writing spend that never reached the ledger, shaped like ledger rows.

    Historical Writing usage lived only in writing_feedback. It is merged at
    read time (no history mutation) unless the same essay already has canonical
    ledger rows from the per-call instrumentation. Also returns how many
    writing_feedback rows were read.
    """
    # GV-1a SPEND-analytics exception: dashboard spend includes every feedback
    # version; current-only would understate provider cost.
    feedback = _usage_paged(
        lambda: supabase_admin.table("writing_feedback")
        .select("id, essay_id, model_used, tokens_input, tokens_output, "
                "cost_usd, provenance, created_at")
        .gte("created_at", start)
        .lt("created_at", end)
    )
    # Ledger rows of the same essays, whatever their date: a call made just
    # before the window still accounts for feedback saved inside it.
    first_seen: dict[str, str] = {}
    cost_by_job: dict[str, float] = {}
    candidates = list({str(row["essay_id"]) for row in feedback if row.get("essay_id")})
    for essay_chunk in _usage_id_chunks(candidates):
        for ledger_row in _usage_paged(
            lambda essay_chunk=essay_chunk: supabase_admin.table("ai_usage_logs")
            .select("id, service, model, input_tokens, output_tokens, "
                    "thinking_tokens, cache_read_tokens, cache_write_tokens, "
                    "audio_seconds, text_chars, cost_usd_est, pricing_version, "
                    "resource_id, usage_event_id, created_at")
            .eq("feature", "writing_grading")
            .in_("resource_id", essay_chunk)
        ):
            if job_id := _writing_job_id(ledger_row.get("usage_event_id")):
                ledger_cost, _ = effective_logged_cost(ledger_row)
                cost_by_job[job_id] = cost_by_job.get(job_id, 0.0) + float(ledger_cost or 0)
            essay_id = str(ledger_row.get("resource_id") or "")
            created_at = ledger_row.get("created_at")
            current = first_seen.get(essay_id)
            if essay_id and created_at and (current is None or created_at < current):
                first_seen[essay_id] = created_at

    missing: list[tuple[dict, float]] = []
    for row in feedback:
        if not _writing_feedback_reconcilable(row):
            continue
        cost = _writing_feedback_supplemental_cost(
            row,
            ledger_cost_by_job=cost_by_job,
            ledger_first_seen=first_seen.get(str(row.get("essay_id") or "")),
        )
        if cost > 0:
            missing.append((row, cost))

    essay_user = _essay_users(
        list({str(row["essay_id"]) for row, _ in missing if row.get("essay_id")})
    ) if with_users else {}
    return [{
        "user_id": essay_user.get(str(row.get("essay_id") or "")),
        "service": _writing_feedback_service(row),
        "model": row.get("model_used"),
        "input_tokens": row.get("tokens_input"),
        "output_tokens": row.get("tokens_output"),
        "cost_usd_est": cost,
        "pricing_version": (
            "writing_feedback:legacy" if row.get("cost_usd") is not None else None
        ),
        "status": "success",
        "created_at": row.get("created_at"),
    } for row, cost in missing], len(feedback)


def _essay_users(essay_ids: list[str]) -> dict[str, str | None]:
    essay_student: dict[str, str] = {}
    for chunk in _usage_id_chunks(essay_ids):
        found = (
            supabase_admin.table("writing_essays")
            .select("id, student_id").in_("id", chunk).execute()
        )
        essay_student.update({
            str(row["id"]): str(row["student_id"])
            for row in (found.data or []) if row.get("id") and row.get("student_id")
        })
    student_user: dict[str, str | None] = {}
    for chunk in _usage_id_chunks(list(set(essay_student.values()))):
        found = (
            supabase_admin.table("students")
            .select("id, user_id").in_("id", chunk).execute()
        )
        student_user.update({
            str(row["id"]): row.get("user_id") for row in (found.data or []) if row.get("id")
        })
    return {essay: student_user.get(student) for essay, student in essay_student.items()}


def _user_labels(user_ids: list[str]) -> dict[str, dict]:
    """Names for the list. A failed chunk leaves its accounts shown by id."""
    labels: dict[str, dict] = {}
    for chunk in _usage_id_chunks(user_ids):
        try:
            found = (
                supabase_admin.table("users")
                .select("id, email, display_name").in_("id", chunk).execute()
            )
        except Exception as exc:
            logger.warning("[admin ai-usage] user names failed: %s", exc)
            continue
        labels.update({row["id"]: row for row in (found.data or [])})
    return labels


def _add_supplement(overall: dict, rows: list[dict]) -> None:
    for row in rows:
        cost, version = effective_logged_cost(row)
        service = overall["by_service"].setdefault(row["service"], {
            "calls": 0, "priced_calls": 0, "unpriced_calls": 0, "cost_usd": 0.0,
        })
        for target in (overall, service):
            target["calls"] += 1
            target["priced_calls" if cost is not None else "unpriced_calls"] += 1
            target["cost_usd"] = round(target["cost_usd"] + float(cost or 0), 6)
        if version and not row.get("pricing_version"):
            overall["legacy_repriced_calls"] += 1


def _per_user_usage(rows: list[dict]) -> list[dict]:
    users: dict[str, dict] = {}
    for row in rows:
        cost = float(effective_logged_cost(row)[0] or 0.0)
        user_id = row.get("user_id") or "unknown"
        user = users.setdefault(user_id, {
            "user_id": user_id, "email": "", "display_name": "",
            "calls": 0, "cost_usd": 0.0, "by_service": {},
        })
        service = user["by_service"].setdefault(
            row.get("service") or "unknown", {"calls": 0, "cost_usd": 0.0},
        )
        for target in (user, service):
            target["calls"] += 1
            target["cost_usd"] += cost
    labels = _user_labels([user_id for user_id in users if user_id != "unknown"])
    for user_id, user in users.items():
        label = labels.get(user_id, {})
        user["email"] = label.get("email", "")
        user["display_name"] = label.get("display_name", "")
        for target in (user, *user["by_service"].values()):
            target["cost_usd"] = round(target["cost_usd"], 6)
    return sorted(users.values(), key=lambda user: user["cost_usd"], reverse=True)


@router.get("/ai-usage")
async def get_ai_usage(
    days: int | None = None,
    include_users: bool = True,
    authorization: str | None = Header(default=None),
):
    """
    AI usage totals with cost estimates, and the same usage per account.

    Query params:
        days=N               — restrict to the last N days (default: all time)
        include_users=false  — totals only; no ledger row is read, per_user is []

    Returns:
        {
            "overall":  { calls, cost_usd, by_service: {service: {calls, cost_usd}} },
            "per_user": [ {user_id, email, display_name, calls, cost_usd, by_service} ]
        }

    ``overall`` always covers the whole window. ``per_user`` reads at most
    ``meta.query_limit`` calls, newest first; past that ``meta.per_user_truncated``
    is true and the list starts at ``meta.per_user_from``.
    """
    await require_admin(authorization)

    end_at = datetime.now(timezone.utc)
    start_at = end_at - timedelta(days=days) if days is not None else _ALL_TIME_START
    start, end = start_at.isoformat(), end_at.isoformat()

    ledger_rows: list[dict] = []
    per_user_truncated = False
    try:
        overall = await admin_ai_dashboard.ledger_totals(
            supabase_admin, start_at, end_at, max_rows=_ROLLUP_MAX_ROWS,
        )
        if include_users:
            ledger_rows, per_user_truncated = await asyncio.to_thread(
                _newest_ledger_rows, start, end,
            )
    except admin_ai_dashboard.RollupTooLarge:
        raise HTTPException(
            422, "Khoảng thời gian này có quá nhiều lượt gọi cũ phải tính lại giá. "
                 "Hãy chọn khoảng ngắn hơn.",
        ) from None
    except Exception as exc:
        logger.error("[admin] AI usage load failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải AI usage. Vui lòng thử lại.") from None
    ledger_calls = overall["calls"]

    writing_lookup_failed = False
    supplement: list[dict] = []
    writing_source_rows = 0
    try:
        supplement, writing_source_rows = await asyncio.to_thread(
            _supplemental_writing_rows, start, end, with_users=include_users,
        )
    except Exception as exc:
        writing_lookup_failed = True
        logger.warning("[admin ai-usage] historical Writing merge failed: %s", exc)
    _add_supplement(overall, supplement)

    per_user: list[dict] = []
    per_user_from = ledger_rows[-1]["created_at"] if per_user_truncated else None
    if include_users:
        # Older Writing rows would make Writing accounts look dearer than the
        # others, whose calls before per_user_from are not in the list.
        listed = [
            row for row in supplement
            if per_user_from is None or _usage_at_or_after(row["created_at"], per_user_from)
        ]
        per_user = await asyncio.to_thread(_per_user_usage, ledger_rows + listed)

    return {
        "overall": overall,
        "per_user": per_user,
        "meta": {
            # query_limit and per_user_* describe the account list; every other
            # field describes the totals, which are never cut.
            "query_limit": _PER_USER_MAX_ROWS,
            "per_user_truncated": per_user_truncated,
            "per_user_from": per_user_from,
            "returned_rows": overall["calls"],
            "total_matching_rows": overall["calls"],
            "truncated": False,
            "ledger_returned_rows": ledger_calls,
            "ledger_total_matching_rows": ledger_calls,
            "ledger_truncated": False,
            "ledger_schema_legacy": False,
            "supplemental_writing_rows": len(supplement),
            "writing_source_returned_rows": writing_source_rows,
            "writing_source_total_rows": writing_source_rows,
            "writing_source_truncated": False,
            "writing_lookup_failed": writing_lookup_failed,
        },
    }
