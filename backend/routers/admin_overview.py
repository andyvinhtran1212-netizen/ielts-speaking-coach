"""routers/admin_overview.py — Sprint 12.4 (DEBT-ADMIN-IA-REFACTOR 4/8).

Cross-module aggregator for the Tổng quan admin landing. Returns a
single JSON blob with everything the dashboard needs in one round trip:
student counts (total + 7d/30d active + by cohort), per-skill activity,
error log counts, access-code totals, and a 20-row recent activity feed.

Cached server-side via `Cache-Control: max-age=300` (5 min) since the
dashboard doesn't need real-time freshness — admin always has a manual
"Tải lại" button.

Schema dependencies (all confirmed against migrations 009, 033, 056,
057, 060-062 in Sprint 12.4 Discovery):
  - students (id, user_id, cohort_id NULLABLE post-12.2)
  - cohorts (id, name, is_active)
  - sessions (id, user_id, mode, status, overall_band, started_at,
    completed_at) — no `created_at` on sessions (migration 078 note);
    `started_at` is the session-age anchor
  - writing_essays (id, student_id, status, delivered_at, created_at)
  - listening_test_attempts (id, user_id, test_id, status, score,
    grading_details, created_at, submitted_at) — audit 2026-07-17: nguồn
    hoạt động listening thật (bảng listening_attempts cũ đã chết)
  - reading_test_attempts (id, user_id, test_id, status, score,
    grading_details, created_at, submitted_at)
  - dictation_sessions (id, user_id, accuracy, completed_at)
  - user_vocabulary (id, user_id, is_archived, created_at); mastery_status was
    dropped in migration 055 — "mastered" comes from flashcard_reviews
    (interval_days, lapse_count, review_count) via services/mastery thresholds
  - error_logs (id, level, dismissed_at, occurred_at)
  - access_codes (id, code_type, is_active, is_revoked)

Sprint 11.5.1 first-attempt rule applied for listening avg_score
aggregation — retries should not inflate quality signals.

A failed read degrades only its own tile, but never silently: it is logged
at ERROR with the PostgREST/Postgres error code and its block name is listed
in `partial_failures`, so an empty tile is distinguishable from real zero
activity (PC-J155: a 42703 on `sessions.created_at` blanked Speaking from
05/2026 behind a WARNING).
"""

from __future__ import annotations

from services import listening_blackeye as blackeye
from services import study_day, supabase_paging

import contextvars
import logging
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, wait as wait_futures
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from database import supabase_admin
from models.admin_overview import AdminOverviewOut
from routers.admin import require_admin
from services.class_membership_service import active_memberships_for_students
from services.mastery import (
    MASTERED_MAX_LAPSE_COUNT,
    MASTERED_MIN_INTERVAL_DAYS,
    MASTERED_MIN_REVIEW_COUNT,
)
from services.listening_test_grader import scored_question_count

logger = logging.getLogger(__name__)

router = APIRouter(tags=["admin", "overview"])


_RECENT_ACTIVITY_LIMIT = 20
_CACHE_MAX_AGE_SECONDS = 300
_READING_ATTEMPT_PAGE = 1000
_OVERVIEW_EXECUTOR_WORKERS = 4
# Shared bounded pool reused across requests so concurrent admins share 4 DB
# worker threads instead of fanning out onto the server's default executor.
# Leaf DB tasks never wait on each other, so waiting from run_in_threadpool
# cannot deadlock.
_OVERVIEW_EXECUTOR = ThreadPoolExecutor(
    max_workers=_OVERVIEW_EXECUTOR_WORKERS,
    thread_name_prefix="admin-overview",
)


def _submit_overview(fn, *args, **kwargs):
    ctx = contextvars.copy_context()
    return _OVERVIEW_EXECUTOR.submit(ctx.run, fn, *args, **kwargs)
# Postgres/PostgREST codes meaning the query does not match the schema
# (undefined column/table, unknown relationship/column in the schema cache):
# a code bug, not a transient outage — retrying will never succeed.
_SCHEMA_ERROR_CODES = frozenset({"42703", "42P01", "PGRST200", "PGRST204", "PGRST205"})


# ── Helpers ───────────────────────────────────────────────────────────


def _record_partial(failures: list[str], block: str, exc: Exception) -> None:
    """Log a failed dashboard read at ERROR and mark its block partial."""
    code = getattr(exc, "code", None)
    logger.error(
        "[admin_overview] partial fetch failed: block=%s code=%s schema_error=%s: %s",
        block, code, code in _SCHEMA_ERROR_CODES, exc,
    )
    failures.append(block)


def _safe_select(q, block: str, failures: list[str]):
    """Run a Supabase query and return rows; on failure return [] and mark
    `block` partial.

    Aggregator failures must NOT escalate to a 500 — a partial dashboard
    with one zero tile is better than a totally blank screen. Each
    individual metric is wrapped so one table outage degrades gracefully,
    and the failure is reported via `failures` instead of looking like zero.
    """
    try:
        res = q.execute()
        return res.data or []
    except Exception as exc:
        _record_partial(failures, block, exc)
        return []


def _safe_count(q, block: str, failures: list[str]) -> int:
    """Return an EXACT row count; on failure return 0 and mark `block` partial.

    Counting with `len(_safe_select(...))` silently caps at PostgREST's
    1000-row default once a table grows past it (prod dashboard showed
    1000 for tables with far more rows). Build the query with
    `.select(col, count="exact", head=True)` and read `res.count` — the
    total comes back via the Content-Range header with no row payload.
    """
    try:
        return q.execute().count or 0
    except Exception as exc:
        _record_partial(failures, block, exc)
        return 0


def _apply_hidden_tests(query, hidden_ids: list[str], *, key: str = "test_id"):
    for offset in range(0, len(hidden_ids), 100):
        query = query.or_(f"{key}.is.null,{key}.not.in.({','.join(hidden_ids[offset:offset + 100])})")
    return query


# Tables the overview already reads in full for its own tiles.
_WINDOWED_ACTIVITY_TABLES = frozenset({
    "sessions", "reading_test_attempts", "listening_test_attempts", "dictation_sessions",
})


def _safe_time_window(
    build_query,
    time_col: str,
    cutoff: str,
    snapshot_to: str,
    block: str,
    failures: list[str],
    *,
    key_col: str = "id",
    tie_col: str | None = None,
    optional: bool = False,
) -> list[dict]:
    """Read a complete frozen time window with a stable ``(time_col, key_col[, tie_col])`` keyset.

    ``optional`` sources whose table is not migrated yet read as empty, not as a failure.

    A bare PostgREST select is capped at roughly 1,000 rows. Offset paging is
    not safe on hot tables because concurrent inserts can shift later pages,
    so freeze the upper bound and advance by ``(time_col, key_col)`` (and
    ``tie_col`` when the primary key is composite, e.g. ``(lesson_id, user_id)``).
    Any page failure discards the partial slice rather than returning a
    plausible-but-incomplete aggregate.
    """
    rows: list[dict] = []
    cursor_time: str | None = None
    cursor_id: str | None = None
    cursor_tie: str | None = None
    try:
        while True:
            query = (
                build_query()
                .gte(time_col, cutoff)
                .lte(time_col, snapshot_to)
            )
            if cursor_time is not None and cursor_id is not None:
                if tie_col is not None and cursor_tie is not None:
                    query = query.or_(
                        f"{time_col}.gt.{cursor_time},"
                        f"and({time_col}.eq.{cursor_time},{key_col}.gt.{cursor_id}),"
                        f"and({time_col}.eq.{cursor_time},{key_col}.eq.{cursor_id},{tie_col}.gt.{cursor_tie})"
                    )
                else:
                    query = query.or_(
                        f"{time_col}.gt.{cursor_time},"
                        f"and({time_col}.eq.{cursor_time},{key_col}.gt.{cursor_id})"
                    )
            query = query.order(time_col).order(key_col)
            if tie_col is not None:
                query = query.order(tie_col)
            batch = query.limit(_READING_ATTEMPT_PAGE).execute().data or []
            if not batch:
                return rows
            rows.extend(batch)
            if len(batch) < _READING_ATTEMPT_PAGE:
                return rows
            next_time = batch[-1].get(time_col)
            next_id = batch[-1].get(key_col)
            next_tie = batch[-1].get(tie_col) if tie_col is not None else None
            stalled = (
                next_time == cursor_time
                and str(next_id) == cursor_id
                and (tie_col is None or str(next_tie) == cursor_tie)
            )
            if not next_time or not next_id or (tie_col is not None and not next_tie) or stalled:
                raise ValueError("pagination cursor did not advance")
            cursor_time = next_time
            cursor_id = str(next_id)
            cursor_tie = str(next_tie) if tie_col is not None else None
    except Exception as exc:
        if optional and study_day.is_missing_relation_error(exc):
            return []
        _record_partial(failures, block, exc)
        return []


def _safe_reading_attempt_window(cutoff: str, snapshot_to: str,
                                 failures: list[str]) -> list[dict]:
    """Read the complete frozen Reading-attempt window via the shared keyset helper."""
    return _safe_time_window(
        lambda: supabase_admin.table("reading_test_attempts")
        .select("id, user_id, anon_src, test_id, status, score, grading_details, "
                "created_at, submitted_at"),
        "created_at",
        cutoff,
        snapshot_to,
        "reading_recent",
        failures,
    )


def _first_attempt_only(rows: list[dict]) -> list[dict]:
    """Sprint 11.5.1 rule, re-keyed cho listening_test_attempts (audit
    2026-07-17): canonical first attempt per (user_id, test_id) — retries
    không được thổi phồng quality signal trên dashboard.
    """
    first_by_key: dict[tuple, dict] = {}
    for r in rows:
        key = (r.get("user_id"), r.get("test_id"))
        prev = first_by_key.get(key)
        if prev is None or (r.get("created_at") or "") < (prev.get("created_at") or ""):
            first_by_key[key] = r
    return list(first_by_key.values())


def _first_reading_attempt_only(rows: list[dict]) -> list[dict]:
    """Canonical first Reading attempt per authenticated user or anonymous
    source and test. Rows missing both identities stay distinct: merging all
    NULL owners would undercount legacy/partially enriched anonymous traffic.
    """
    first_by_key: dict[tuple, dict] = {}
    for index, row in enumerate(rows):
        if row.get("user_id"):
            key = ("user", row["user_id"], row.get("test_id"))
        elif row.get("anon_src"):
            key = ("anon", row["anon_src"], row.get("test_id"))
        else:
            key = ("row", row.get("id") or index)
        previous = first_by_key.get(key)
        if previous is None or (row.get("created_at") or "") < (previous.get("created_at") or ""):
            first_by_key[key] = row
    return list(first_by_key.values())


_ARCHIVED_COHORT_LABEL = "Lớp đã lưu trữ"
_NO_COHORT_LABEL = "Chưa vào lớp"


def _bucket_students_by_cohort(students: list[dict], cohort_name_by_id: dict[str, str],
                               memberships: list[dict] | None = None,
                               *, cohorts_ok: bool = True) -> list[dict]:
    """Bucket learners by active cohort, archived-only cohorts, or no cohort (mục 628).

    When ``cohorts_ok`` is True:
    - Learners in at least one active cohort are counted in each active cohort.
    - Learners belonging only to archived (non-active) cohorts collapse into one
      ``"Lớp đã lưu trữ"`` row (counted once per learner).
    - Learners with no cohort appear under ``"Chưa vào lớp"``.

    When ``cohorts_ok`` is False (``"cohorts" in partial_failures``), do not
    label unknown IDs as archived — keep ``cohort_name: None`` so the caller
    can distinguish a failed cohort read from zero active cohorts.
    """
    active_by_student: dict[str, set[str]] = {}
    if memberships is not None:
        for row in memberships:
            if row.get("student_id") and row.get("cohort_id"):
                active_by_student.setdefault(row["student_id"], set()).add(row["cohort_id"])

    if not cohorts_ok:
        counts: Counter = Counter()
        for student in students:
            if memberships is None:
                counts[student.get("cohort_id")] += 1
            else:
                cohort_ids = active_by_student.get(student["id"])
                if cohort_ids:
                    for cohort_id in cohort_ids:
                        counts[cohort_id] += 1
                else:
                    counts[None] += 1
        out = [{
            "cohort_id":   cid,
            "cohort_name": cohort_name_by_id.get(cid) if cid else _NO_COHORT_LABEL,
            "count":       n,
        } for cid, n in counts.items()]
        out.sort(key=lambda r: (r["cohort_id"] is None, (r["cohort_name"] or "").lower()))
        return out

    active_counts: Counter = Counter()
    archived_only_count = 0
    no_cohort_count = 0
    for student in students:
        if memberships is None:
            raw_cid = student.get("cohort_id")
            cohort_ids = {raw_cid} if raw_cid else set()
        else:
            cohort_ids = active_by_student.get(student["id"]) or set()
        active_ids = {cid for cid in cohort_ids if cid in cohort_name_by_id}
        if active_ids:
            for cohort_id in active_ids:
                active_counts[cohort_id] += 1
        elif cohort_ids:
            archived_only_count += 1
        else:
            no_cohort_count += 1

    out = [{
        "cohort_id":   cid,
        "cohort_name": cohort_name_by_id[cid],
        "count":       n,
    } for cid, n in active_counts.items()]
    out.sort(key=lambda r: ((r["cohort_name"] or "").lower(), str(r["cohort_id"])))
    if archived_only_count:
        out.append({
            "cohort_id":   None,
            "cohort_name": _ARCHIVED_COHORT_LABEL,
            "count":       archived_only_count,
        })
    if no_cohort_count:
        out.append({
            "cohort_id":   None,
            "cohort_name": _NO_COHORT_LABEL,
            "count":       no_cohort_count,
        })
    return out


# ── Endpoint ──────────────────────────────────────────────────────────


def _has_committed_essay_cols_sync() -> bool:
    """Detect migration 515 columns via 1-row GET probe in worker thread
    (avoids pre-515 HEAD empty 400 while preserving sync_in_async counts).
    Returns False only when self-practice columns are absent; transient
    DB/network failures propagate so get_admin_overview fails closed."""
    from services.writing_self_practice import (
        has_committed_essay_columns,
        is_missing_committed_filter_error,
    )

    try:
        return has_committed_essay_columns(supabase_admin)
    except Exception as exc:
        if is_missing_committed_filter_error(exc):
            return False
        raise


def _build_admin_overview() -> JSONResponse:
    """Synchronous body of GET /admin/overview, run on a worker thread.

    Independent read queries execute in parallel on the shared module-level
    4-worker ``_OVERVIEW_EXECUTOR``. Every task writes only to its own local
    failure list; ``partial_failures`` is merged strictly in the legacy
    sequential order after draining all submitted futures.
    """
    now = datetime.now(timezone.utc)
    snapshot_to = now.isoformat()
    iso_7d  = (now - timedelta(days=7)).isoformat()
    iso_24h = (now - timedelta(hours=24)).isoformat()
    iso_30d = (now - timedelta(days=30)).isoformat()
    partial_failures: list[str] = []

    student_sources = [(t, ts, "student_id") for t, ts in study_day.STUDENT_STUDY_SOURCES]
    user_sources = [(t, ts, "user_id") for t, ts in study_day.STUDY_USER_SOURCES
                    if t not in _WINDOWED_ACTIVITY_TABLES]
    all_study_sources = user_sources + student_sources
    optional_tables = {t for t, _ in study_day.OPTIONAL_STUDY_USER_SOURCES}

    submitted: list = []

    def _submit(fn, *args, **kwargs):
        fut = _submit_overview(fn, *args, **kwargs)
        submitted.append(fut)
        return fut

    def _run_safe_select(build_q, block: str):
        local_failures: list[str] = []
        data = _safe_select(build_q(), block, local_failures)
        return data, local_failures

    def _run_safe_count(build_q, block: str):
        local_failures: list[str] = []
        value = _safe_count(build_q(), block, local_failures)
        return value, local_failures

    def _run_time_window(build_q, time_col: str, cutoff: str, block: str,
                         *, key_col: str = "id", tie_col: str | None = None,
                         optional: bool = False):
        local_failures: list[str] = []
        rows = _safe_time_window(
            build_q, time_col, cutoff, snapshot_to, block, local_failures,
            key_col=key_col, tie_col=tie_col, optional=optional,
        )
        return rows, local_failures

    def _run_reading_window():
        local_failures: list[str] = []
        rows = _safe_reading_attempt_window(iso_30d, snapshot_to, local_failures)
        return rows, local_failures

    def _run_access_codes():
        local_failures: list[str] = []
        ac_page = _READING_ATTEMPT_PAGE
        ac_max_pages = 20
        try:
            rows = supabase_paging.fetch_all(
                lambda: (
                    supabase_admin.table("access_codes")
                    .select("id, code_type, is_active, is_revoked")
                    .order("id")
                ),
                page=ac_page,
                max_pages=ac_max_pages,
                label="admin_overview.access_codes",
            )
            if len(rows) >= ac_page * ac_max_pages:
                raise ValueError("access_codes pagination reached cap")
            return rows, local_failures
        except Exception as exc:
            _record_partial(local_failures, "access_codes", exc)
            return [], local_failures

    def _run_study_source(table: str, ts_col: str, owner_col: str, hidden_ids: list[str] | None):
        key_col = study_day.table_key_column(table)

        def _build_study_query():
            q = supabase_admin.table(table).select(f"{k}, {owner_col}, {ts_col}")
            if table == "class_assignment_items":
                q = blackeye.exclude_assignments(
                    supabase_admin, q, key="assignment_id", hidden_ids=hidden_ids,
                )
            return q

        k = key_col
        local_failures: list[str] = []
        rows = _safe_time_window(
            _build_study_query,
            ts_col, iso_30d, snapshot_to, "study_sources", local_failures,
            key_col=key_col,
            tie_col="user_id" if table == "course_lesson_progress" else None,
            optional=table in optional_tables,
        )
        return rows, local_failures

    def _run_hidden_listening():
        try:
            return blackeye.hidden_test_ids(supabase_admin), None
        except Exception as exc:
            return None, exc

    def _run_has_sp_cols():
        try:
            return _has_committed_essay_cols_sync(), None
        except Exception as exc:
            return False, exc

    def _run_memberships(student_rows: list[dict]):
        try:
            return active_memberships_for_students(
                supabase_admin, [student.get("id") for student in student_rows],
            )
        except Exception as exc:
            logger.warning("[admin_overview] membership lookup failed; using legacy primary: %s", exc)
            return None

    try:
        # ── Wave 1: independent reads ────────────────────────────────
        students_fut = _submit(
            _run_safe_select,
            lambda: supabase_admin.table("students").select("id, user_id, cohort_id, created_at"),
            "students",
        )
        cohorts_fut = _submit(
            _run_safe_select,
            lambda: supabase_admin.table("cohorts").select("id, name").eq("is_active", True),
            "cohorts",
        )
        sessions_recent_fut = _submit(
            _run_time_window,
            lambda: supabase_admin.table("sessions").select(
                "id, user_id, overall_band, started_at, completed_at, status"
            ),
            "started_at", iso_30d, "sessions_recent",
        )
        sessions_total_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("sessions").select("id", count="exact", head=True),
            "sessions_total",
        )
        has_sp_cols_fut = _submit(_run_has_sp_cols)
        hidden_listening_fut = _submit(_run_hidden_listening)
        reading_recent_fut = _submit(_run_reading_window)
        reading_total_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("reading_test_attempts").select("id", count="exact", head=True),
            "reading_total",
        )
        dictation_recent_fut = _submit(
            _run_time_window,
            lambda: supabase_admin.table("dictation_sessions").select(
                "id, user_id, accuracy, section_title, test_id_external, completed_at, created_at"
            ),
            "created_at", iso_30d, "dictation_recent",
        )
        dictation_total_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("dictation_sessions").select("id", count="exact", head=True),
            "dictation_total",
        )
        listening_content_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("listening_content")
            .select("id", count="exact", head=True)
            .eq("status", "published"),
            "listening_content_count",
        )
        vocab_total_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("user_vocabulary").select("id", count="exact", head=True),
            "vocab_total",
        )
        vocab_active_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("user_vocabulary")
            .select("id", count="exact", head=True)
            .eq("is_archived", False),
            "vocab_learning",
        )
        vocab_mastered_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("flashcard_reviews")
            .select("id, user_vocabulary!inner(is_archived)", count="exact", head=True)
            .gte("interval_days", MASTERED_MIN_INTERVAL_DAYS)
            .lte("lapse_count", MASTERED_MAX_LAPSE_COUNT)
            .gte("review_count", MASTERED_MIN_REVIEW_COUNT)
            .eq("user_vocabulary.is_archived", False),
            "vocab_learning",
        )
        grammar_recent_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("grammar_recommendations")
            .select("id", count="exact", head=True)
            .gte("created_at", iso_7d),
            "grammar_recent",
        )
        err_undismissed_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("error_logs")
            .select("id", count="exact", head=True)
            .is_("dismissed_at", "null"),
            "errors_undismissed",
        )
        err_24h_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("error_logs")
            .select("id", count="exact", head=True)
            .gte("occurred_at", iso_24h),
            "errors_24h",
        )
        err_7d_fut = _submit(
            _run_safe_count,
            lambda: supabase_admin.table("error_logs")
            .select("id", count="exact", head=True)
            .gte("occurred_at", iso_7d),
            "errors_7d",
        )
        access_codes_fut = _submit(_run_access_codes)

        study_futs: dict[tuple[str, str, str], object] = {}
        for spec in all_study_sources:
            table, ts_col, owner_col = spec
            if table == "class_assignment_items":
                continue
            study_futs[spec] = _submit(_run_study_source, table, ts_col, owner_col, None)

        # ── Wave 2: dependent reads (strictly after prerequisites) ──
        students, students_failures = students_fut.result()
        memberships_fut = _submit(_run_memberships, students)

        has_sp_cols, sp_cols_exc = has_sp_cols_fut.result()
        essays_recent_fut = essays_total_fut = essays_pending_fut = None
        if sp_cols_exc is None:
            from services.writing_self_practice import apply_committed_essay_filter

            def _build_essays_recent_q():
                q = (
                    supabase_admin.table("writing_essays")
                    .select("id, student_id, status, delivered_at, created_at")
                    .is_("deleted_at", "null")          # exclude soft-deleted
                )
                return apply_committed_essay_filter(q) if has_sp_cols else q

            def _build_essays_total_q():
                q = (
                    supabase_admin.table("writing_essays")
                    .select("id", count="exact")
                    .is_("deleted_at", "null")
                    .limit(1)
                )
                return apply_committed_essay_filter(q) if has_sp_cols else q

            def _build_essays_pending_q():
                q = (
                    supabase_admin.table("writing_essays")
                    .select("id", count="exact")
                    .is_("deleted_at", "null")
                    .is_("delivered_at", "null")
                    .limit(1)
                )
                return apply_committed_essay_filter(q) if has_sp_cols else q

            essays_recent_fut = _submit(
                _run_time_window, _build_essays_recent_q, "created_at", iso_30d, "essays_recent",
            )
            essays_total_fut = _submit(_run_safe_count, _build_essays_total_q, "essays_total")
            essays_pending_fut = _submit(_run_safe_count, _build_essays_pending_q, "essays_pending")

        hidden_listening_ids, hidden_listening_exc = hidden_listening_fut.result()
        listening_recent_fut = listening_total_fut = None
        if hidden_listening_ids is not None:
            listening_recent_fut = _submit(
                _run_time_window,
                lambda: _apply_hidden_tests(
                    supabase_admin.table("listening_test_attempts")
                    .select("id, user_id, test_id, status, score, grading_details, "
                            "created_at, submitted_at"),
                    hidden_listening_ids,
                ),
                "created_at", iso_30d, "listening_recent",
            )
            listening_total_fut = _submit(
                _run_safe_count,
                lambda: _apply_hidden_tests(
                    supabase_admin.table("listening_test_attempts")
                    .select("id", count="exact", head=True),
                    hidden_listening_ids,
                ),
                "listening_total",
            )
            for spec in all_study_sources:
                table, ts_col, owner_col = spec
                if table == "class_assignment_items":
                    study_futs[spec] = _submit(
                        _run_study_source, table, ts_col, owner_col, hidden_listening_ids,
                    )

        # ── Collect results & merge failures in fixed legacy order ──
        partial_failures.extend(students_failures)

        cohorts, cohorts_failures = cohorts_fut.result()
        partial_failures.extend(cohorts_failures)

        memberships = memberships_fut.result()
        if not memberships and any(student.get("cohort_id") for student in students):
            memberships = None
        cohort_name_by_id = {c["id"]: c.get("name") or "" for c in cohorts}

        sessions_recent, f_sess_r = sessions_recent_fut.result()
        partial_failures.extend(f_sess_r)
        sessions_total, f_sess_t = sessions_total_fut.result()
        partial_failures.extend(f_sess_t)

        if sp_cols_exc is not None:
            for key in ("essays_recent", "essays_total", "essays_pending"):
                _record_partial(partial_failures, key, sp_cols_exc)
            essays_recent = []
            essays_total = 0
            essays_pending = 0
        else:
            essays_recent, f_ess_r = essays_recent_fut.result()
            partial_failures.extend(f_ess_r)
            essays_total, f_ess_t = essays_total_fut.result()
            partial_failures.extend(f_ess_t)
            essays_pending, f_ess_p = essays_pending_fut.result()
            partial_failures.extend(f_ess_p)

        if hidden_listening_ids is None:
            _record_partial(partial_failures, "listening_recent", hidden_listening_exc)
            _record_partial(partial_failures, "listening_total", hidden_listening_exc)
            listening_recent = []
            listening_total = 0
        else:
            listening_recent, f_lis_r = listening_recent_fut.result()
            partial_failures.extend(f_lis_r)
            listening_total, f_lis_t = listening_total_fut.result()
            partial_failures.extend(f_lis_t)

        reading_recent, f_read_r = reading_recent_fut.result()
        partial_failures.extend(f_read_r)
        reading_total, f_read_t = reading_total_fut.result()
        partial_failures.extend(f_read_t)

        dictation_recent, f_dict_r = dictation_recent_fut.result()
        partial_failures.extend(f_dict_r)
        dictation_total, f_dict_t = dictation_total_fut.result()
        partial_failures.extend(f_dict_t)

        listening_content_count, f_lc = listening_content_fut.result()
        partial_failures.extend(f_lc)

        vocab_total, f_vt = vocab_total_fut.result()
        partial_failures.extend(f_vt)
        vocab_active, f_va = vocab_active_fut.result()
        partial_failures.extend(f_va)
        vocab_mastered, f_vm = vocab_mastered_fut.result()
        partial_failures.extend(f_vm)
        # Rule 6 (1386): decide strictly from the two vocab tasks' own errors,
        # then deduplicate partial_failures at this exact position just like before.
        if "vocab_learning" in f_va or "vocab_learning" in f_vm:
            partial_failures[:] = list(dict.fromkeys(partial_failures))
            vocab_learning = 0
        else:
            vocab_learning = max(vocab_active - vocab_mastered, 0)

        grammar_recent_count, f_gr = grammar_recent_fut.result()
        partial_failures.extend(f_gr)

        err_undismissed, f_eu = err_undismissed_fut.result()
        partial_failures.extend(f_eu)
        err_24h, f_e24 = err_24h_fut.result()
        partial_failures.extend(f_e24)
        err_7d, f_e7 = err_7d_fut.result()
        partial_failures.extend(f_e7)

        ac_rows, f_ac = access_codes_fut.result()
        partial_failures.extend(f_ac)
        ac_active = sum(
            1 for r in ac_rows
            if r.get("is_active") and not r.get("is_revoked")
        )
        ac_by_type: Counter = Counter()
        for r in ac_rows:
            if r.get("is_active") and not r.get("is_revoked"):
                ac_by_type[r.get("code_type") or "mass"] += 1

        study_results: dict[tuple[str, str, str], tuple[list[dict], list[str]]] = {}
        for spec in all_study_sources:
            table, _ts_col, _owner_col = spec
            if table == "class_assignment_items" and hidden_listening_ids is None:
                continue
            study_results[spec] = study_futs[spec].result()
    finally:
        if submitted:
            wait_futures(submitted)

    # ── Compute derived metrics ────────────────────────────────────

    def _user_ids_in(rows: list[dict], since_iso: str, ts_key: str = "created_at") -> set:
        out = set()
        for r in rows:
            ts = r.get(ts_key) or ""
            if ts and ts >= since_iso and r.get("user_id"):
                out.add(r["user_id"])
        return out

    active_7d = (
        _user_ids_in(sessions_recent, iso_7d, "started_at")
        | _user_ids_in(listening_recent, iso_7d)
        | _user_ids_in(reading_recent, iso_7d)
        | _user_ids_in(dictation_recent, iso_7d)
    )
    # Writing essays use student_id — resolve via the students roster.
    student_user_by_id = {s["id"]: s.get("user_id") for s in students}
    for e in essays_recent:
        ts = e.get("created_at") or ""
        if ts >= iso_7d:
            uid = student_user_by_id.get(e.get("student_id"))
            if uid:
                active_7d.add(uid)

    active_30d = (
        _user_ids_in(sessions_recent, iso_30d, "started_at")
        | _user_ids_in(listening_recent, iso_30d)
        | _user_ids_in(reading_recent, iso_30d)
        | _user_ids_in(dictation_recent, iso_30d)
    )
    for e in essays_recent:
        uid = student_user_by_id.get(e.get("student_id"))
        if uid:
            active_30d.add(uid)

    for spec in all_study_sources:
        table, ts_col, owner_col = spec
        if table == "class_assignment_items" and hidden_listening_ids is None:
            _record_partial(
                partial_failures,
                "study_sources",
                hidden_listening_exc or RuntimeError("hidden_test_ids unavailable"),
            )
            continue
        rows, f_study = study_results[spec]
        partial_failures.extend(f_study)
        for row in rows:
            uid = row.get(owner_col)
            if owner_col == "student_id":
                uid = student_user_by_id.get(uid)
            if not uid:
                continue
            active_30d.add(uid)
            if (row.get(ts_col) or "") >= iso_7d:
                active_7d.add(uid)

    # Speaking avg band — only sessions with overall_band populated +
    # status=completed (defensive — pending sessions can carry NULL).
    speaking_bands = [
        s["overall_band"] for s in sessions_recent
        if s.get("overall_band") is not None and s.get("status") == "completed"
        and (s.get("started_at") or "") >= iso_7d
    ]
    speaking_avg_band = (
        round(sum(speaking_bands) / len(speaking_bands), 1)
        if speaking_bands else None
    )

    sessions_7d = sum(
        1 for s in sessions_recent
        if (s.get("started_at") or "") >= iso_7d
    )
    essays_7d = sum(
        1 for e in essays_recent
        if (e.get("created_at") or "") >= iso_7d
    )

    # Listening: % đúng TB 7d — first-attempt per (user, test), submitted only.
    # accuracy = score / số câu (grading_details) — score thô không so được
    # giữa các cỡ đề (full 40 câu vs drill ~10 câu).
    # Dedupe trên các lượt ĐÃ NỘP — lượt bỏ dở/đang làm không được chiếm slot
    # canonical (không có điểm) rồi che mất lượt nộp sau đó của cùng bài.
    listening_first = _first_attempt_only([
        r for r in listening_recent
        if (r.get("created_at") or "") >= iso_7d and r.get("status") == "submitted"
    ])
    listening_accs = []
    for r in listening_first:
        total = scored_question_count(r.get("grading_details") or [])
        if r.get("score") is not None and total:
            listening_accs.append(r["score"] / total)
    listening_avg = (
        round(sum(listening_accs) / len(listening_accs), 4)
        if listening_accs else None
    )
    listening_7d = sum(
        1 for r in listening_recent
        if (r.get("created_at") or "") >= iso_7d
    )
    dictation_7d = sum(
        1 for r in dictation_recent
        if (r.get("created_at") or "") >= iso_7d
    )

    # Reading uses the same canonical first-submitted-attempt rule and stores
    # per-question grading details. Keep the ratio comparable across tests
    # with different question counts instead of averaging raw scores.
    reading_first = _first_reading_attempt_only([
        r for r in reading_recent
        if (r.get("created_at") or "") >= iso_7d and r.get("status") == "submitted"
    ])
    reading_accs = []
    for r in reading_first:
        gd = r.get("grading_details") or []
        if r.get("score") is not None and gd:
            reading_accs.append(r["score"] / len(gd))
    reading_avg = (
        round(sum(reading_accs) / len(reading_accs), 4)
        if reading_accs else None
    )
    reading_7d = sum(
        1 for r in reading_recent
        if (r.get("created_at") or "") >= iso_7d
    )

    # ── Recent activity feed ───────────────────────────────────────
    # Normalize across surfaces, sort by timestamp DESC, cap at 20.

    activity: list[dict] = []
    for s in sessions_recent:
        if not s.get("completed_at"):
            continue
        activity.append({
            "timestamp":  s["completed_at"],
            "user_id":    s.get("user_id"),
            "skill":      "speaking",
            "action":     "Hoàn thành buổi Speaking",
            "score":      s.get("overall_band"),
            "link":       f"/result?session_id={s['id']}",
        })
    for r in listening_recent:
        # Chỉ lượt ĐÃ NỘP mới là "hoàn thành" (in_progress/abandoned vẫn tính
        # active-user + attempts_7d, nhưng không vào feed hoạt động).
        if r.get("status") != "submitted" or not r.get("submitted_at"):
            continue
        total = scored_question_count(r.get("grading_details") or [])
        activity.append({
            "timestamp":  r["submitted_at"],
            "user_id":    r.get("user_id"),
            "skill":      "listening",
            "action":     "Hoàn thành bài Listening",
            "score":      (f"{r['score']}/{total}"
                           if r.get("score") is not None and total else None),
            "link":       "/admin/listening/attempts",
        })
    for r in reading_recent:
        if r.get("status") != "submitted" or not r.get("submitted_at"):
            continue
        gd = r.get("grading_details") or []
        activity.append({
            "timestamp":  r["submitted_at"],
            "user_id":    r.get("user_id"),
            "skill":      "reading",
            "action":     "Hoàn thành bài Reading",
            "score":      (f"{r['score']}/{len(gd)}"
                           if r.get("score") is not None and gd else None),
            "link":       "/admin/dashboard/reading-attempts",
        })
    for r in dictation_recent:
        activity.append({
            "timestamp":  r.get("completed_at") or r.get("created_at"),
            "user_id":    r.get("user_id"),
            "skill":      "listening",
            "action":     "Hoàn thành chép chính tả",
            "score":      (f"{round(float(r['accuracy']) * 100)}%"
                           if r.get("accuracy") is not None else None),
            "link":       "/admin/listening/dictation",
        })
    for e in essays_recent:
        if not e.get("created_at"):
            continue
        uid = student_user_by_id.get(e.get("student_id"))
        activity.append({
            "timestamp":  e["created_at"],
            "user_id":    uid,
            "skill":      "writing",
            "action":     f"Nộp bài Writing ({e.get('status') or 'pending'})",
            "score":      None,
            "link":       f"/admin/writing/grade?essay_id={e['id']}",
        })

    activity = [a for a in activity if a.get("timestamp")]
    activity.sort(key=lambda a: a["timestamp"] or "", reverse=True)
    activity = activity[:_RECENT_ACTIVITY_LIMIT]

    # Email enrichment — single batch lookup over all involved user_ids.
    uids_in_activity = list({a["user_id"] for a in activity if a.get("user_id")})
    email_by_uid: dict[str, str] = {}
    if uids_in_activity:
        urows = _safe_select(
            supabase_admin.table("users")
            .select("id, email")
            .in_("id", uids_in_activity),
            "activity_emails", partial_failures,
        )
        for u in urows:
            email_by_uid[u["id"]] = u.get("email") or ""
    for a in activity:
        a["user_email"] = email_by_uid.get(a.get("user_id"), "")

    # ── Assemble + cache ───────────────────────────────────────────

    body = {
        "students": {
            "total":      len(students),
            "active_7d":  len(active_7d),
            "active_30d": len(active_30d),
            "by_cohort":  _bucket_students_by_cohort(
                students,
                cohort_name_by_id,
                memberships,
                cohorts_ok="cohorts" not in partial_failures,
            ),
        },
        "skills": {
            "speaking": {
                "sessions_total": sessions_total,
                "sessions_7d":    sessions_7d,
                "avg_band_7d":    speaking_avg_band,
            },
            "writing": {
                "essays_total":     essays_total,
                "essays_7d":        essays_7d,
                "feedback_pending": essays_pending,
            },
            "listening": {
                "attempts_total": listening_total,
                "attempts_7d":    listening_7d,
                "content_count":  listening_content_count,
                # 0..1 — % đúng TB (không còn score thô; frontend render %).
                "avg_score_7d":   listening_avg,
                "dictation_total": dictation_total,
                "dictation_7d":    dictation_7d,
            },
            "reading": {
                "attempts_total": reading_total,
                "attempts_7d":    reading_7d,
                "avg_score_7d":   reading_avg,
            },
            "vocab": {
                "words_total":       vocab_total,
                "due_review_today":  vocab_learning,
            },
            "grammar": {
                "articles_viewed_7d": grammar_recent_count,
            },
        },
        "errors": {
            "undismissed": err_undismissed,
            "last_24h":    err_24h,
            "last_7d":     err_7d,
        },
        "access_codes": {
            "active": ac_active,
            "by_type": {
                "mass":   ac_by_type.get("mass", 0),
                "direct": ac_by_type.get("direct", 0),
                "staff":  ac_by_type.get("staff", 0),
            },
        },
        "recent_activity": activity,
        "generated_at":    now.isoformat(),
        "partial_failures": partial_failures,
    }

    response = AdminOverviewOut.model_validate(body)
    return JSONResponse(
        content=response.model_dump(mode="json"),
        headers={"Cache-Control": f"max-age={_CACHE_MAX_AGE_SECONDS}"},
    )


@router.get("/admin/overview", response_model=AdminOverviewOut)
async def get_admin_overview(authorization: str | None = Header(default=None)):
    """Cross-module dashboard aggregator. Admin only. Cache-Control: 300s."""
    await require_admin(authorization)
    return await run_in_threadpool(_build_admin_overview)
