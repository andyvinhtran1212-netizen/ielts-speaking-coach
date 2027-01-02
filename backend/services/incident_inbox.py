"""Incident inbox (ADMINIA-0074 FR-070, FR-071; plan 5.4; G09-T07).

Reads the three sources, groups them (``services.error_log_grouping``) and
overlays the state a person decided (``incident_groups``, migration 451).

* Each source reads at most ``SCAN_LIMIT`` of its newest rows; past that its
  name is in ``truncated``. For ``errors``, the first read is deduplicated by
  ``id``; only when it is truncated does a second read pull up to
  ``SCAN_LIMIT`` newest undismissed rows (``dismissed_at IS NULL``), merged by
  ``id`` and sorted newest-first before grouping. If that second read fails,
  the already-read rows are kept and ``errors`` is added to ``open_truncated``
  (never failing the whole source).
* ``open_truncated`` lists sources that may still be missing open groups:
  ``errors`` when its undismissed second read hit ``SCAN_LIMIT`` or failed, and
  ``grading`` / ``feedback`` whenever their main read hit ``SCAN_LIMIT`` (they
  have no per-row dismiss).
* Accepted edge case past ``SCAN_LIMIT``: an ``in_review`` group (or a closed
  group that reopened because of a newer row) whose rows were all dismissed
  individually on the old pages is dropped from both the count and the list
  because old dismissed rows are no longer read.
* A source whose main read fails is in ``sources_failed`` and its groups are
  absent; the other sources still load.
* Status: the stored one; no stored row → ``new``, except a group whose every
  record was already dismissed/resolved one by one on the old pages, which
  reads as ``resolved``. A stored ``resolved``/``ignored`` group with a record
  newer than its watermark ``last_seen_at`` (the newest record the closing
  request was checked against) reads as ``new`` (auto-reopen; notes kept).
* ``learners`` counts learners only: staff accounts (``users.role`` admin or
  instructor) that hit an error are left out.
* Changes go through ``fn_incident_group_transition`` (state + auto note in
  one transaction). Resolving an ``errors`` group then dismisses its
  undismissed ``error_logs`` rows, 200 ids per update (the checked
  snapshot's rows; when ``errors`` was truncated, every undismissed row up to
  the watermark, past the scan window too); the per-row dismiss
  endpoints of ``routers/error_logs.py`` are unchanged.
* Closing a ``feedback`` group (resolve or ignore) closes its open
  ``user_feedback`` rows of the checked snapshot, because "Việc cần làm"
  counts those rows and not the group. Each row gets exactly the group's
  ``resolved_at``: reopening the group, which is also what "Hoàn tác" does,
  opens only the rows with that time, so a row closed by hand stays closed.
  Changing a closed group from resolved to ignored gives it a new time; its
  rows keep the old one and a later reopen leaves them closed.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional

from database import supabase_admin
from services import error_log_grouping as grouping
from services.error_log_grouping import Group

logger = logging.getLogger(__name__)

SCAN_LIMIT = 5000
PAGE_SIZE = 25
_READ_PAGE = 1000
_ID_CHUNK = 200
OPEN_STATUSES = ("new", "in_review")
STATUSES = ("new", "in_review", "resolved", "ignored")
ACTIONS = ("claim", "resolve", "ignore", "reopen")


@dataclass
class Snapshot:
    groups: dict[tuple[str, str], Group] = field(default_factory=dict)
    sources_failed: list[str] = field(default_factory=list)
    truncated: list[str] = field(default_factory=list)
    open_truncated: list[str] = field(default_factory=list)
    staff_ids: set[str] = field(default_factory=set)
    errors_oldest_first_read: Optional[datetime] = None


_RELEASE_SHA_RE = re.compile(r"^[0-9a-f]{7,64}$")
_ERROR_COLS = "id, occurred_at, level, source, message, url, user_id, dismissed_at, release:extra->>release"


def normalize_release(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().lower()
    if _RELEASE_SHA_RE.fullmatch(cleaned):
        return cleaned
    return None


def backend_release() -> Optional[str]:
    return normalize_release(os.environ.get("RAILWAY_GIT_COMMIT_SHA"))


def releases_match(row_release: str, current_release: str) -> bool:
    if row_release == current_release:
        return True
    if min(len(row_release), len(current_release)) >= 7:
        return row_release.startswith(current_release) or current_release.startswith(row_release)
    return False


def window_stats(group: Group, cutoff: Optional[datetime], staff: set[str]) -> tuple[int, int]:
    """Return ``(event_count, learner_count)`` within ``[cutoff, +inf)``, excluding staff."""
    if cutoff is None:
        return group.count, len(group.learner_ids)
    count = 0
    learners: set[str] = set()
    for ts_str, learner_id in group.timed_events:
        parsed = _parse(ts_str)
        if parsed is None or parsed < cutoff:
            continue
        count += 1
        if learner_id and learner_id not in staff:
            learners.add(learner_id)
    return count, len(learners)


def on_current_release(
    group: Group,
    *,
    backend_sha: Optional[str],
    web_sha: Optional[str],
) -> Optional[int]:
    """Count events on the running release for backend/frontend errors, or None."""
    if group.source != "errors":
        return None
    target = web_sha if group.technical.get("origin") == "frontend" else backend_sha
    if not target:
        return None
    valid = [r for r in (normalize_release(x) for x in group.releases) if r]
    if not valid:
        return None
    return sum(1 for r in valid if releases_match(r, target))


def _paged(make_query, limit: Optional[int] = None) -> tuple[list[dict], bool]:
    """Read up to ``limit`` (default ``SCAN_LIMIT``) rows in pages; ``True`` when more rows exist."""
    limit = SCAN_LIMIT if limit is None else limit
    rows: list[dict] = []
    while len(rows) <= limit:
        start = len(rows)
        end = min(start + _READ_PAGE - 1, limit)   # row ``limit`` (0-based) only probes for more
        batch = make_query().range(start, end).execute().data or []
        rows.extend(batch)
        if len(batch) < end - start + 1:
            break
    return rows[:limit], len(rows) > limit


def _in_chunks(table: str, columns: str, column: str, ids: Iterable[str]) -> list[dict]:
    ids = sorted({str(i) for i in ids if i})
    out: list[dict] = []
    for i in range(0, len(ids), _ID_CHUNK):
        out.extend(supabase_admin.table(table).select(columns).in_(column, ids[i:i + _ID_CHUNK])
                   .execute().data or [])
    return out


_EPOCH_MIN = datetime.min.replace(tzinfo=timezone.utc)


def _dedupe_by_id(rows: list[dict]) -> list[dict]:
    """Deduplicate paged rows by ``id``, keeping the first occurrence seen."""
    seen: dict[str, dict] = {}
    out: list[dict] = []
    for row in rows:
        rid = row.get("id")
        if rid is None:
            out.append(row)
            continue
        key = str(rid)
        if key not in seen:
            seen[key] = row
            out.append(row)
    return out


def _read_errors_with_oldest() -> tuple[dict, bool, bool, Optional[datetime]]:
    rows, more = _paged(lambda: supabase_admin.table("error_logs")
                        .select(_ERROR_COLS)
                        .order("occurred_at", desc=True).order("id", desc=True))
    first_read_times = [t for t in (_parse(r.get("occurred_at")) for r in rows) if t is not None]
    oldest_first_read = min(first_read_times) if first_read_times else None
    merged = _dedupe_by_id(rows)
    open_more = False
    if more:
        try:
            open_rows, extra_more = _paged(
                lambda: supabase_admin.table("error_logs")
                .select(_ERROR_COLS)
                .is_("dismissed_at", "null")
                .order("occurred_at", desc=True).order("id", desc=True)
            )
            merged = _dedupe_by_id(merged + open_rows)
            open_more = extra_more
        except Exception:
            logger.exception("incident inbox: errors open-rows read failed; keeping newest scan")
            open_more = True
    merged.sort(key=lambda r: (_parse(r.get("occurred_at")) or _EPOCH_MIN, str(r.get("id") or "")), reverse=True)
    return grouping.group_errors(merged), more, open_more, oldest_first_read


def _read_errors() -> tuple[dict, bool, bool]:
    groups, more, open_more, _ = _read_errors_with_oldest()
    return groups, more, open_more


_SESSION_COLS = "id, user_id, mode, part, error_code, failed_step, last_error_at, started_at, status, overall_band"


def _is_recovery_candidate(session: dict) -> bool:
    return (
        session.get("error_code") == "stt_failed"
        and session.get("status") == "completed"
        and session.get("overall_band") is not None
    )


def _recovered_session_ids(sessions: Iterable[dict]) -> set[str]:
    """Return IDs of ``stt_failed`` completed+scored sessions whose every
    question has a completed, scored response (same rule as
    ``_check_all_responses_graded``).

    Reads ``questions`` and ``responses`` via ``_paged`` (ordered by ``id``)
    in chunks of at most ``_ID_CHUNK`` (200) sessions. Any truncation after
    ``SCAN_LIMIT`` (5,000 rows) marks the entire chunk as unrecovered (logged).
    Any exception logs and returns an empty set so the grading source stays intact.
    """
    candidate_ids = sorted({
        str(s["id"]) for s in sessions if s.get("id") and _is_recovery_candidate(s)
    })
    if not candidate_ids:
        return set()
    recovered: set[str] = set()
    try:
        for i in range(0, len(candidate_ids), _ID_CHUNK):
            chunk = candidate_ids[i:i + _ID_CHUNK]
            questions, more_q = _paged(
                lambda c=chunk: supabase_admin.table("questions")
                .select("id, session_id")
                .in_("session_id", c)
                .order("id"),
            )
            responses, more_r = _paged(
                lambda c=chunk: supabase_admin.table("responses")
                .select("id, session_id, question_id, grading_status, overall_band")
                .in_("session_id", c)
                .order("id"),
            )
            if more_q or more_r:
                logger.warning(
                    "incident inbox: speaking recovery read truncated for chunk of %d sessions "
                    "(more_q=%s more_r=%s); treating chunk as unrecovered",
                    len(chunk),
                    more_q,
                    more_r,
                )
                continue
            q_by_session: dict[str, set[str]] = {}
            for row in questions:
                sid, qid = row.get("session_id"), row.get("id")
                if sid and qid:
                    q_by_session.setdefault(str(sid), set()).add(str(qid))
            graded_by_session: dict[str, set[str]] = {}
            for row in responses:
                sid, qid = row.get("session_id"), row.get("question_id")
                if (
                    sid
                    and qid
                    and row.get("grading_status") == "completed"
                    and row.get("overall_band") is not None
                ):
                    graded_by_session.setdefault(str(sid), set()).add(str(qid))
            for sid in chunk:
                question_ids = q_by_session.get(sid)
                if not question_ids:
                    continue
                if question_ids <= graded_by_session.get(sid, set()):
                    recovered.add(sid)
    except Exception:
        logger.exception("incident inbox: speaking recovery lookup failed; keeping all sessions open")
        return set()
    return recovered


def _read_grading() -> tuple[dict, bool, bool]:
    with_code, more_a = _paged(lambda: supabase_admin.table("sessions").select(_SESSION_COLS)
                               .not_.is_("error_code", "null")
                               .order("started_at", desc=True).order("id", desc=True))
    degraded, more_b = _paged(lambda: supabase_admin.table("sessions").select(_SESSION_COLS)
                              .eq("status", "grading_failed")
                              .order("started_at", desc=True).order("id", desc=True))
    unfinalized, more_d = _paged(lambda: supabase_admin.table("sessions").select(_SESSION_COLS)
                                 .eq("status", "analysis_failed")
                                 .order("started_at", desc=True).order("id", desc=True))
    base_sessions = {str(s["id"]): s for s in with_code + degraded}
    responses, more_c = _paged(lambda: supabase_admin.table("responses")
                               .select("id, session_id, stt_status, recorded_at, persisted_at, last_regraded_at")
                               .eq("grading_status", "failed").order("id", desc=True))
    # Like /admin/alerts: a response of a session with error_code or grading_failed is not counted twice.
    pending = [r for r in responses if str(r.get("session_id") or "") not in base_sessions]
    # Mục 744: for analysis_failed sessions without error_code that have a failed response,
    # keep the response row(s) so the existing step/fingerprint/state stay intact.
    failed_response_sids = {str(r.get("session_id")) for r in pending if r.get("session_id")}
    unfinalized_kept = [
        s for s in unfinalized
        if str(s["id"]) not in base_sessions
        and str(s["id"]) not in failed_response_sids
    ]
    sessions = {**base_sessions, **{str(s["id"]): s for s in unfinalized_kept}}
    owners = {str(s["id"]): s for s in _in_chunks("sessions", _SESSION_COLS, "id",
                                                    (r.get("session_id") for r in pending))}
    pairs = [(r, owners.get(str(r.get("session_id")), {})) for r in pending]
    recovered = _recovered_session_ids(sessions.values())
    more = more_a or more_b or more_c or more_d
    return grouping.group_grading(sessions.values(), pairs, recovered_session_ids=recovered), more, more


def _read_feedback() -> tuple[dict, bool, bool]:
    rows, more = _paged(lambda: supabase_admin.table("user_feedback")
                        .select("id, type, skill, test_id, rating_de, rating_audio, status, created_by, created_at")
                        .neq("type", "report")
                        .order("created_at", desc=True).order("id", desc=True))
    return grouping.group_feedback(rows), more, more


_READERS = {"errors": _read_errors, "grading": _read_grading, "feedback": _read_feedback}


STAFF_ROLES = ("admin", "instructor")


def staff_ids() -> set[str]:
    rows, _ = _paged(lambda: supabase_admin.table("users").select("id").in_("role", list(STAFF_ROLES))
                     .order("id"), limit=10 ** 5)
    return {str(r["id"]) for r in rows}


def snapshot(sources: Iterable[str] = grouping.SOURCES) -> Snapshot:
    snap = Snapshot()
    try:
        staff = staff_ids()
    except Exception:
        # Counts then include staff; logged, never hidden as zero learners.
        logger.exception("incident inbox: staff roles read failed; learner counts include staff")
        staff = set()
    snap.staff_ids = staff
    for source in sources:
        try:
            if source == "errors":
                groups, more, open_more, oldest_first = _read_errors_with_oldest()
                snap.errors_oldest_first_read = oldest_first
            else:
                groups, more, open_more = _READERS[source]()
        except Exception:
            logger.exception("incident inbox: source %s failed", source)
            snap.sources_failed.append(source)
            continue
        if more:
            snap.truncated.append(source)
        if open_more:
            snap.open_truncated.append(source)
        for fp, group in groups.items():
            group.learner_ids -= staff
            snap.groups[(source, fp)] = group
    return snap


def stored_states(keys: Optional[Iterable[tuple[str, str]]] = None) -> dict[tuple[str, str], dict]:
    """Stored rows of ``incident_groups`` (all of them, or those of ``keys``)."""
    rows: list[dict] = []
    if keys is None:
        rows, _ = _paged(lambda: supabase_admin.table("incident_groups").select("*")
                         .order("source").order("fingerprint"), limit=10 ** 6)
    else:
        by_source: dict[str, list[str]] = {}
        for source, fp in keys:
            by_source.setdefault(source, []).append(fp)
        for source, fps in by_source.items():
            for i in range(0, len(fps), _ID_CHUNK):
                rows.extend(supabase_admin.table("incident_groups").select("*").eq("source", source)
                            .in_("fingerprint", fps[i:i + _ID_CHUNK]).execute().data or [])
    return {(r["source"], r["fingerprint"]): r for r in rows}


def _parse(ts: Any) -> Optional[datetime]:
    if not ts:
        return None
    try:
        value = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def watermark(stored: Optional[dict]) -> Optional[datetime]:
    """The newest record a closed group was checked against (migration 451)."""
    return _parse((stored or {}).get("last_seen_at"))


def _active_times(group: Group) -> list[str]:
    return group.unrecovered_times if group.recovered_count else (group.unrecovered_times or group.times)


def effective_status(group: Optional[Group], stored: Optional[dict]) -> tuple[str, bool]:
    """(status, reopened) of a group, as described in the module docstring."""
    if not stored:
        return ("resolved" if group is not None and group.all_closed else "new"), False
    status = stored.get("status") or "new"
    if status in ("resolved", "ignored") and group is not None:
        seen = watermark(stored)
        last_values = [t for t in (_parse(x) for x in _active_times(group)) if t]
        last = max(last_values) if last_values else None
        if seen and last and last > seen:
            return "new", True
    return status, False


def opened_at(group: Group, stored: Optional[dict], reopened: bool) -> Optional[datetime]:
    """When the group's current open period began: its first unrecovered record,
    or the first unrecovered record after it was closed when it reopened."""
    times = [t for t in (_parse(x) for x in _active_times(group)) if t]
    if reopened and stored:
        seen = watermark(stored)
        times = [t for t in times if seen is None or t > seen]
    return min(times) if times else None


def is_overdue(group: Group, stored: Optional[dict], status: str, reopened: bool,
               thresholds: Optional[dict], now: datetime) -> bool:
    """Plan 5.6: ``incident_unclaimed_hours`` for an unclaimed (``new``) error or
    grading group; ``feedback_unanswered_hours`` for an open feedback group."""
    if not thresholds:
        return False
    if group.source == "feedback":
        hours, applies = thresholds.get("feedback_unanswered_hours"), status in OPEN_STATUSES
    else:
        hours, applies = thresholds.get("incident_unclaimed_hours"), status == "new"
    start = opened_at(group, stored, reopened)
    if not applies or hours is None or start is None:
        return False
    return now - start > timedelta(hours=int(hours))


def review_items_open() -> int:
    """Open answer reports, shown as a count only (they live in Câu cần kiểm, T36)."""
    res = (supabase_admin.table("user_feedback").select("id", count="exact", head=True)
           .eq("type", "report").eq("status", "new").execute())
    return int(res.count or 0)


def user_names(ids: Iterable[Any]) -> dict[str, str]:
    rows = _in_chunks("users", "id, display_name, email", "id", ids)
    return {str(r["id"]): (r.get("display_name") or "").strip() or (r.get("email") or "") for r in rows}


def notes(source: str, fp: str) -> list[dict]:
    return (supabase_admin.table("incident_group_notes")
            .select("id, body, auto, actor_id, created_at")
            .eq("source", source).eq("fingerprint", fp)
            .order("created_at", desc=True).order("id", desc=True).limit(200).execute().data or [])


def transition(source: str, fp: str, action: str, actor: str, last_seen: Optional[str],
               note: Optional[str], closed_before: bool = False) -> dict:
    res = supabase_admin.rpc("fn_incident_group_transition", {
        "p_source": source, "p_fingerprint": fp, "p_action": action, "p_actor": actor,
        "p_last_seen": last_seen, "p_note": note, "p_closed_before": closed_before,
    }).execute()
    data = res.data
    if isinstance(data, list):
        data = data[0] if data else None
    if not isinstance(data, dict) or "changed" not in data:
        raise RuntimeError("fn_incident_group_transition returned no result")
    return data


def open_error_ids(fp: str, last_seen: str) -> list[str]:
    """Every undismissed ``error_logs`` row of group ``fp`` up to the watermark
    ``last_seen``, past the scan window too (used when ``errors`` was
    truncated). A row after the watermark was not checked: it stays open and
    reopens the group."""
    rows, _ = _paged(lambda: supabase_admin.table("error_logs")
                     .select("id, occurred_at, level, source, message, url, user_id, dismissed_at")
                     .is_("dismissed_at", "null").lte("occurred_at", last_seen)
                     .order("occurred_at", desc=True).order("id", desc=True), limit=10 ** 6)
    group = grouping.group_errors(rows).get(fp)
    return group.open_record_ids if group else []


def dismiss_error_rows(record_ids: list[str], actor: str) -> None:
    """Dismiss the still-undismissed ``error_logs`` rows of a resolved group."""
    now = datetime.now(timezone.utc).isoformat()
    for i in range(0, len(record_ids), _ID_CHUNK):
        (supabase_admin.table("error_logs")
         .update({"dismissed_at": now, "dismissed_by": actor})
         .in_("id", record_ids[i:i + _ID_CHUNK])
         .is_("dismissed_at", "null")
         .execute())


def _reopen_feedback_ids(ids: list[str], closed_at: str) -> None:
    """Reopen only ``user_feedback`` rows still stamped ``resolved_at == closed_at``."""
    for i in range(0, len(ids), _ID_CHUNK):
        (supabase_admin.table("user_feedback")
         .update({"status": "new", "resolved_at": None, "resolved_by": None})
         .in_("id", ids[i:i + _ID_CHUNK])
         .eq("status", "resolved").eq("resolved_at", closed_at)
         .execute())


def close_feedback_rows(fp: str, record_ids: list[str], actor: str) -> None:
    """Close the still-open ``user_feedback`` rows of a group that was just
    closed, stamped with the group's own ``resolved_at`` (module docstring).

    Mục 1275 (D-1671): after writing the chunks (or failing on one), re-read the group state; if
    it is no longer closed with the same ``resolved_at`` (``T``), reopen only
    the rows we just wrote that still carry ``T`` so a concurrent Undo never
    leaves feedback hidden and never touches a newer close (``T2``) or a
    manually closed row.
    """
    if not record_ids:
        return
    stored = stored_states([("feedback", fp)]).get(("feedback", fp)) or {}
    closed_at = stored.get("resolved_at")
    if stored.get("status") not in ("resolved", "ignored") or not closed_at:
        raise RuntimeError("feedback group is not closed")
    written_ids: list[str] = []
    try:
        for i in range(0, len(record_ids), _ID_CHUNK):
            chunk = record_ids[i:i + _ID_CHUNK]
            # Before the write: a write that fails may still have been applied.
            written_ids.extend(chunk)
            (supabase_admin.table("user_feedback")
             .update({"status": "resolved", "resolved_at": closed_at, "resolved_by": actor})
             .in_("id", chunk)
             .eq("status", "new")
             .execute())
    finally:
        # Also after a failed chunk: an Undo that already finished will not
        # come back for the chunks written after it.
        try:
            _reopen_if_group_reopened(fp, written_ids, closed_at)
        except Exception:
            logger.warning("incident inbox: check after closing feedback rows failed, retrying fp=%s",
                           fp, exc_info=True)
            _reopen_if_group_reopened(fp, written_ids, closed_at)


def _reopen_if_group_reopened(fp: str, ids: list[str], closed_at: str) -> None:
    """Reopen the rows this closing wrote when its group is no longer closed at ``closed_at``."""
    after = stored_states([("feedback", fp)]).get(("feedback", fp)) or {}
    if after.get("status") not in ("resolved", "ignored") or after.get("resolved_at") != closed_at:
        _reopen_feedback_ids(ids, closed_at)


def reopen_feedback_rows(group: Optional[Group], stored: Optional[dict]) -> None:
    """Open the rows that closing this group closed. Called both before the
    group's transition (which clears ``resolved_at``) and again right after
    using the pre-transition ``stored`` snapshot (Mục 1275 · D-1671)."""
    status, _ = effective_status(group, stored)
    closed_at = (stored or {}).get("resolved_at")
    if group is None or status not in ("resolved", "ignored") or not closed_at:
        return
    _reopen_feedback_ids(list(group.record_ids), closed_at)
